// Checklist coverage (asked / answered / never asked), the close gate, record facts carried by
// code, and chart assembly. Offline, no model calls.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { backfill, coverageText, gateQuestion, holdFor, mergeCoverage, unasked } from "../src/stagea/coverage.ts";
import { applyStatus, recordFacts } from "../src/stagea/record-facts.ts";
import { assembleChart, openInhouse } from "../src/stagea/flow.ts";
import { checklistFor } from "../src/stagea/checklist.ts";
import { withRecords } from "./public-cases.ts";

const e = (item: number, state: "answered" | "records" | "asked_no_answer" | "not_asked" | "not_applicable", answer = "", negative = false) => ({ item, state, answer, negative });
const load = (id: string) => withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));
const open = (id: string) => { const cs = load(id); return openInhouse("t", { asOf: cs.asOf, timeZone: cs.timeZone, request: cs.request, records: {} as never, inhouse: cs.records } as never); };

describe("coverage bookkeeping", () => {
  it("a later report never downgrades a settled item; a new answer replaces the old one", () => {
    let c = mergeCoverage({}, [e(1, "answered", "No"), e(2, "asked_no_answer", "not sure")], 5);
    c = mergeCoverage(c, [e(1, "not_asked"), e(2, "not_asked")], 5);
    assert.equal(c[1]!.state, "answered");
    assert.equal(c[2]!.state, "asked_no_answer");
    c = mergeCoverage(c, [e(1, "answered", "actually yes, once")], 5);
    assert.equal(c[1]!.answer, "actually yes, once");
  });
  it("ignores item numbers outside the checklist", () => {
    assert.deepEqual(mergeCoverage({}, [e(0, "answered", "x"), e(9, "answered", "x")], 5), {});
  });
  it("missing from the report counts as never asked", () => {
    assert.deepEqual(unasked(mergeCoverage({}, [e(1, "records"), e(3, "not_applicable")], 4), 4), [2, 4]);
  });
  it("the gate holds each never-asked item at most once, at most 3 at a time", () => {
    const cov = mergeCoverage({}, [e(1, "answered", "no", true)], 6);
    assert.deepEqual(holdFor(cov, 6, []), [2, 3, 4]);
    assert.deepEqual(holdFor(cov, 6, [2, 3, 4]), [5, 6]);
    assert.deepEqual(holdFor(cov, 6, [2, 3, 4, 5, 6]), []);
  });
  it("gate question quotes the checklist items, nothing else", () => {
    const q = gateQuestion(["physically in Utah right now", "age 18 or older", "pregnancy"], [1, 3]);
    assert.match(q, /things they will need: physically in Utah right now and pregnancy\. Could you tell me about those\?$/);
    assert.ok(!/\n/.test(q), "one sentence, no bullet list");
    assert.ok(!/age 18/.test(q));
  });
  it("coverage text shows never-asked items plainly for the chart writer", () => {
    const t = coverageText(["migraines", "smoking"], mergeCoverage({}, [e(1, "answered", "No", true)], 2));
    assert.match(t, /1\. migraines → answered \(negative\): "No"/);
    assert.match(t, /2\. smoking → NOT ASKED/);
  });
});

describe("backfill: interview answers the chart writer left out", () => {
  const list = ["migraines, and whether they come with aura", "a blood pressure reading from the last 12 months", "smoking"];
  const cov = mergeCoverage({}, [e(1, "answered", "No, never", true), e(2, "asked_no_answer", "I don't know it"), e(3, "not_asked")], 3);
  it("negative → value none with the patient's words; unanswered → status asked-no-answer; never asked → no fact", () => {
    const f = backfill(list, cov, new Set());
    assert.deepEqual(f.map((x) => [x.label, x.value, x.status, x.quote]), [
      ["migraines, and whether they come with aura", "none", "patient-reported", "No, never"],
      ["a blood pressure reading from the last 12 months", "I don't know it", "asked-no-answer", "I don't know it"],
    ]);
  });
  it("items the chart writer already covered are not repeated", () => {
    assert.equal(backfill(list, cov, new Set([1, 2])).length, 0);
  });
});

describe("record facts carried by code", () => {
  it("every public case: age, request and intake answers are on the chart word for word; no contact details or insurance", () => {
    for (const id of ["coc-1", "estradiol-3", "uti-2", "pop-1", "wegovy-1"]) {
      const c = open(id);
      const f = recordFacts(c.digest);
      assert.ok(f.some((x) => x.label === "Age"), id);
      assert.ok(f.some((x) => x.ref === "R-request"), id);
      for (const a of c.digest.request.answers.filter((a) => !["phone_number", "address", "address2", "zip"].includes(a.id) && a.answer.trim())) assert.ok(f.some((x) => x.value === a.answer && (c.digest.request.fromConversation ? /this consult|sign-up info/.test(x.source) : x.source === `care answers.${a.id}`)), `${id} ${a.id}`);
      assert.ok(!f.some((x) => /phone|zip/i.test(x.source)), id);
      assert.ok(!f.some((x) => /Coverage/.test(x.source)), id);
    }
  });
  it("one age fact per distinct date of birth: agreeing sources merge, a mismatch stays visible", () => {
    assert.equal(recordFacts(open("coc-1").digest).filter((x) => x.label === "Age").length, 1);
    assert.equal(recordFacts(open("pop-1").digest).filter((x) => x.label === "Age").length, 2);
  });
  it("model status judgments apply by ref; other-person rows are removed; unknown refs ignored", () => {
    const f = recordFacts(open("coc-1").digest);
    const bp = f.find((x) => x.value.startsWith("118/74"))!;
    const out = applyStatus(f, [{ ref: bp.ref, status: "old", note: "newer home readings" }, { ref: "R-nope", status: "refuted", note: "" }, { ref: "R-dob1", status: "other-person", note: "" }]);
    assert.equal(out.find((x) => x.ref === bp.ref)!.status, "old (newer home readings)");
    assert.equal(out.length, f.length - 1);
  });
  it("coc-1: the stale clinic BP is on the chart; once judged old the rough scorer will not count it as stale", () => {
    const c = open("coc-1");
    const chart = assembleChart(c, { facts: [], recordStatus: [{ ref: recordFacts(c.digest).find((x) => x.value.startsWith("118/74"))!.ref, status: "old", note: "" }], conflicts: [] }, []);
    const bp = chart.facts.find((x) => x.value.startsWith("118/74"))!;
    assert.match(bp.status ?? "", /^old/);
  });
});

describe("chart assembly", () => {
  it("records first, then model facts, then backfilled answers the model left out", () => {
    const c = open("coc-1");
    const list = checklistFor("combined-oral-contraceptive");
    const mig = list.findIndex((x) => x.startsWith("migraines")) + 1;
    const bpItem = list.findIndex((x) => x.startsWith("a blood pressure")) + 1;
    c.coverage = mergeCoverage({}, [e(mig, "answered", "No", true), e(bpItem, "answered", "148/96 and 152/98 last week")], list.length);
    const bpFact = { label: "Blood pressure", value: "148/96 and 152/98 at home last week", source: "conversation", date: "2026-11", status: "patient-reported", quote: "148/96", items: [bpItem] };
    const chart = assembleChart(c, { facts: [bpFact], recordStatus: [], conflicts: [] }, [bpFact]);
    const n = recordFacts(c.digest).length;
    assert.equal(chart.facts[n]!.label, "Blood pressure");
    assert.deepEqual(chart.facts.slice(n + 1).map((x) => [x.value, x.quote]), [["none", "No"]]);
  });
  it("a model fact dropped by the number check does not count as covering its item", () => {
    const c = open("coc-1");
    const list = checklistFor("combined-oral-contraceptive");
    const bpItem = list.findIndex((x) => x.startsWith("a blood pressure")) + 1;
    c.coverage = mergeCoverage({}, [e(bpItem, "answered", "148/96 and 152/98 last week")], list.length);
    const bad = { label: "Blood pressure", value: "150/97 average", source: "conversation", date: null, status: "patient-reported", quote: "", items: [bpItem] };
    const chart = assembleChart(c, { facts: [bad], recordStatus: [], conflicts: [] }, []);
    assert.equal(chart.facts.at(-1)!.value, "148/96 and 152/98 last week");
  });
});
