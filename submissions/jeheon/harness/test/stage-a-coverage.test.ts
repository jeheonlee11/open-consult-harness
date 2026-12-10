// Checklist coverage (asked / answered / never asked), the close gate, record facts carried by
// code, and chart assembly. Offline, no model calls.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { backfill, type Coverage, coverageText, unasked } from "../src/stagea/coverage.ts";
import { applyStatus, recordFacts } from "../src/stagea/record-facts.ts";
import { assembleChart, type ChartCtx } from "../src/stagea/chart.ts";
import { digestInhouseRecords, renderDigest } from "../src/inhouse/records.ts";
import { ConsultStart } from "../src/contract.ts";
import { checklistFor } from "../src/stagea/checklist.ts";
import { withRecords } from "./public-cases.ts";

const e = (item: number, state: "answered" | "records" | "asked_no_answer" | "not_asked" | "not_applicable", answer = "", negative = false) => ({ item, state, answer, negative });
const load = (id: string) => withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));
/** The chart step's input for a public case's records, as the turn loop builds it (no conversation). */
const open = (id: string): ChartCtx => {
  const cs = load(id);
  const digest = digestInhouseRecords(cs.records, cs.asOf);
  return { id, start: ConsultStart.parse(cs), digest, digestText: renderDigest(digest), checklist: checklistFor(cs.request.productId, cs.request.kind), coverage: {}, lines: [], turn: 1, log: [] };
};
/** A coverage scorecard from item reports (what the agent's chart hands the chart step). */
const mergeCoverage = (prev: Coverage, next: ReturnType<typeof e>[], items: number): Coverage => {
  const out: Coverage = { ...prev };
  for (const x of next) if (x.item >= 1 && x.item <= items && x.state !== "not_asked") out[x.item] = x;
  return out;
};

describe("coverage bookkeeping", () => {
  it("missing from the report counts as never asked", () => {
    assert.deepEqual(unasked(mergeCoverage({}, [e(1, "records"), e(3, "not_applicable")], 4), 4), [2, 4]);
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
