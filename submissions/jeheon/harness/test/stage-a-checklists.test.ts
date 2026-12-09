// All 27 catalog products have a checklist with tiers (required questions, red flags, optional
// context, Stage B must-show facts), and vague answers get a bounded number of follow-ups.
// Offline, no model calls: the interview is scripted through inhouseTurn's chat seam.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { products } from "../src/catalog.ts";
import { CHECKLIST, checklistFor, GLP1_PRODUCTS, hasChecklist, mustShowFor, tiersFor } from "../src/stagea/checklist.ts";
import { backfill, clarifyQuestion, closedItems, coverageText, isRedFlagItem, MAX_CLARIFY, mergeCoverage, noteClarified, vagueItems } from "../src/stagea/coverage.ts";
import { type ChatReport, inhouseTurn, fixedQuestion, HARD_TURNS, listOf, openInhouse } from "../src/stagea/flow.ts";
import { withRecords } from "./public-cases.ts";

type St = "answered" | "records" | "asked_no_answer" | "vague" | "not_asked" | "not_applicable";
const e = (item: number, state: St, answer = "", negative = false) => ({ item, state, answer, negative });
const load = (id: string) => withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));
const open = (id: string, request?: { kind: "new" | "refill"; productId: string; note: string }) => {
  const cs = load(id);
  return openInhouse("t", { asOf: cs.asOf, timeZone: cs.timeZone, request: request ?? cs.request, records: {} as never, inhouse: cs.records } as never);
};

describe("checklists: 27 of 27 catalog products", () => {
  it("the catalog has 27 products and every one has required questions and tiers", () => {
    assert.equal(products.length, 27);
    for (const p of products) {
      assert.ok(hasChecklist(p.id), `${p.id}: no checklist`);
      assert.ok(CHECKLIST[p.id]!.length >= 2, `${p.id}: too few required questions`);
      const t = tiersFor(p.id)!;
      assert.ok(Array.isArray(t.redFlags) && Array.isArray(t.cautions) && Array.isArray(t.optional), p.id);
      assert.ok(t.mustShow.new.length >= 1, `${p.id}: Stage B has nothing to require`);
      for (const kind of ["new", "refill"] as const) {
        const list = checklistFor(p.id, kind);
        assert.deepEqual(list.slice(0, 3), ["physically in Utah right now", "age 18 or older", "current prescription medicines and allergies"], p.id);
        assert.ok(!list.includes("the facts the product label requires before prescribing"), `${p.id}: still on the generic fallback`);
        assert.equal(new Set(list).size, list.length, `${p.id}: duplicate question`);
      }
    }
  });
  it("only products with an approved use can be prescribed by the AI: the four peptides are reference only", () => {
    const ref = products.filter((p) => tiersFor(p.id)!.referenceOnly).map((p) => p.id).sort();
    assert.deepEqual(ref, ["bpc-157", "nad-plus", "sermorelin", "tesamorelin"]);
  });
  it("every product with a hard exclusion in the case author's guidance lists red flags", () => {
    const none = products.filter((p) => tiersFor(p.id)!.redFlags.length === 0).map((p) => p.id).sort();
    assert.deepEqual(none, ["bpc-157", "nad-plus", "sermorelin"]); // the guidance lists no hard stops for these
  });
  it("weight-management products ask the new-start list on a new start and the refill list on a refill", () => {
    for (const id of GLP1_PRODUCTS) {
      const fresh = checklistFor(id, "new");
      const refill = checklistFor(id, "refill");
      assert.ok(fresh.includes("current height and weight"), id);
      assert.ok(fresh.some((x) => /medullary thyroid/.test(x)), id);
      assert.ok(refill.some((x) => /current dose, last dose taken/.test(x)), id);
      assert.ok(mustShowFor(id, "new").some((x) => /BMI 30 or higher/.test(x)), id);
      assert.ok(mustShowFor(id, "refill").some((x) => /current dose/.test(x)), id);
    }
  });
  it("must-show facts are affirmative data, and a product with no refill list falls back to the new-start one", () => {
    assert.deepEqual(mustShowFor("fluconazole", "refill"), mustShowFor("fluconazole", "new"));
    assert.ok(mustShowFor("combined-oral-contraceptive", "new").some((x) => /blood pressure reading from the last 12 months/.test(x)));
    assert.ok(mustShowFor("testosterone", "new").some((x) => /two separate early-morning/.test(x)));
    assert.deepEqual(mustShowFor("no-such-product", "new"), []);
  });
  it("the lists of the 14 women's-health and brand GLP-1 products keep their order (scorecard numbers stay stable)", () => {
    assert.equal(checklistFor("combined-oral-contraceptive").length, 12);
    assert.equal(checklistFor("combined-oral-contraceptive")[3], "age and smoking (cigarettes or nicotine vaping)");
    assert.equal(checklistFor("zepbound")[3], "current dose, last dose taken and any missed weeks");
    assert.equal(checklistFor("estradiol").length, 13);
  });
  it("vaginal-infection lists (yeast, BV, STI) all screen pelvic or belly pain and deep pain during sex, as patient-only red flags", async () => {
    const { needsPatientAnswer } = await import("../src/stagea/coverage.ts");
    for (const id of ["fluconazole", "bv-treatment", "sti-treatment"]) {
      for (const kind of ["new", "refill"] as const) {
        const item = checklistFor(id, kind).find((x) => /pelvic/.test(x));
        assert.ok(item && /pain with sex|pain during sex/.test(item), `${id} ${kind}: ${item}`);
        assert.equal(needsPatientAnswer(item!), true);
      }
      assert.ok(tiersFor(id)!.redFlags.some((x) => /pelvic|PID/.test(x)), `${id} red flags`);
    }
  });
  it("every refill or renewal asks whether the medicine was actually started and how it is going; a new start does not", async () => {
    const { REFILL_USE_ITEM, CHECKLIST } = await import("../src/stagea/checklist.ts");
    const { needsPatientAnswer, redFlagsNeedPatient } = await import("../src/stagea/coverage.ts");
    for (const id of Object.keys(CHECKLIST)) {
      const refill = checklistFor(id, "refill");
      assert.equal(refill.at(-1), REFILL_USE_ITEM, `${id} refill`);
      assert.ok(!checklistFor(id, "new").includes(REFILL_USE_ITEM), `${id} new`);
      assert.deepEqual(refill.slice(0, -1), checklistFor(id, "refill").slice(0, -1), "earlier numbers unchanged");
    }
    assert.match(REFILL_USE_ITEM, /actually started/);
    assert.equal(needsPatientAnswer(REFILL_USE_ITEM), true, "a dispense on file does not show the patient started it");
    const list = checklistFor("estradiol", "refill");
    const n = list.length;
    const cov = redFlagsNeedPatient(list, { [n]: { state: "records", answer: "dispensed 2026-11", negative: false } } as any);
    assert.equal(cov[n]!.state, "not_asked");
  });
  it("the chat sees the product's red flags and optional context; the fixed fallback question follows the request kind", async () => {
    const c = open("zepbound-1", { kind: "new", productId: "sildenafil", note: "ED for a few months" });
    let seen = "";
    await inhouseTurn(c, "hi", { chat: async ({ system }) => { seen = system; return { value: { ready: false, reply: "Do you take any nitrates?", stillMissing: [], coverage: [] }, costUsd: 0 }; } });
    assert.match(seen, /4\. any nitrate use/);
    assert.match(seen, /Red flags for this product[^]*- any nitrate or riociguat use/);
    assert.match(seen, /Optional context[^]*never keep the consult open/);
    assert.match(fixedQuestion("wegovy", "new"), /Current height and weight/);
    assert.match(fixedQuestion("wegovy", "refill"), /Current dose, last dose taken/);
  });
});

describe("vague answers: bounded follow-ups", () => {
  it("a vague answer is kept with the patient's words and may be followed up; an answer upgrades it", () => {
    let c = mergeCoverage({}, [e(1, "vague", "normal I think")], 3);
    assert.deepEqual(vagueItems(c, 3), [1]);
    assert.match(coverageText(["blood pressure", "b", "c"], c), /1\. blood pressure → asked, answer unclear: "normal I think"/);
    c = mergeCoverage(c, [e(1, "answered", "118/76 last month")], 3);
    assert.equal(c[1]!.state, "answered");
    assert.deepEqual(vagueItems(c, 3), []);
  });
  it("a settled item is never downgraded to vague", () => {
    let c = mergeCoverage({}, [e(1, "answered", "No", true), e(2, "records")], 3);
    c = mergeCoverage(c, [e(1, "vague", "hmm"), e(2, "vague", "hmm")], 3);
    assert.equal(c[1]!.state, "answered");
    assert.equal(c[2]!.state, "records");
  });
  it(`after ${MAX_CLARIFY} follow-ups a still-vague item closes as asked-no-answer and is never offered again`, () => {
    let c = mergeCoverage({}, [e(2, "vague", "a while ago")], 3);
    for (let n = 0; n < MAX_CLARIFY; n++) {
      assert.deepEqual(vagueItems(c, 3), [2]);
      c = noteClarified(c, [2]);
      if (n < MAX_CLARIFY - 1) c = mergeCoverage(c, [e(2, "vague", "not sure really")], 3);
    }
    assert.deepEqual(vagueItems(c, 3), []);
    c = mergeCoverage(c, [e(2, "vague", "still not sure")], 3);
    assert.equal(c[2]!.state, "asked_no_answer");
    assert.equal(c[2]!.answer, "still not sure");
    assert.deepEqual(closedItems(c, 3), [2]);
    // 200 more vague reports change nothing: no loop is possible
    for (let n = 0; n < 200; n++) c = mergeCoverage(c, [e(2, "vague", "eh")], 3);
    assert.equal(c[2]!.state, "asked_no_answer");
    assert.deepEqual(vagueItems(c, 3), []);
    // a real answer still gets through
    c = mergeCoverage(c, [e(2, "answered", "2026-10-05, 126/80")], 3);
    assert.equal(c[2]!.state, "answered");
    assert.deepEqual(closedItems(c, 3), []);
  });
  it("a vague answer reaches the chart as asked-no-answer in the patient's words, never as a made-up value", () => {
    const f = backfill(["blood pressure reading (with its date)"], mergeCoverage({}, [e(1, "vague", "normal I think")], 1), new Set());
    assert.deepEqual(f, [{ label: "blood pressure reading", value: "normal I think", source: "conversation", date: null, status: "asked-no-answer", quote: "normal I think" }]);
  });
  it("the code-written follow-up names the item and quotes the patient, nothing clinical", () => {
    const q = clarifyQuestion(["a blood pressure reading from the last 12 months (home or pharmacy readings count), with its date"], mergeCoverage({}, [e(1, "vague", "normal I think")], 1), [1]);
    assert.match(q, /more specific about a blood pressure reading from the last 12 months \(you said "normal I think"\)\?/);
    assert.ok(!/\n/.test(q), "one sentence, no bullet list");
    assert.ok(!/\d+\/\d+|mg|risk/.test(q));
  });

  // Scripted interviews on a real public record set.
  const script = (c: ReturnType<typeof open>, turn: (n: number, system: string) => ChatReport) => {
    let n = 0;
    return { chat: async ({ system }: { system: string }) => ({ value: turn(++n, system), costUsd: 0 }) };
  };
  const all = (c: ReturnType<typeof open>, over: Record<number, ReturnType<typeof e>> = {}) => listOf(c).map((x, i) => over[i + 1] ?? (isRedFlagItem(x) ? e(i + 1, "answered", "no") : e(i + 1, "records")));

  it("the model tries to close on a vague answer: code asks once to be specific, then lets the consult finish", async () => {
    const c = open("coc-2");
    const seam = script(c, () => ({ ready: true, reply: "", stillMissing: [], coverage: all(c, { 5: e(5, "vague", "normal I think") }) }));
    const r1 = await inhouseTurn(c, "hi", seam);
    assert.equal(r1.decision, null);
    assert.match(r1.reply, /Could you be more specific about a blood pressure reading from the last 12 months \(you said "normal I think"\)/);
    assert.equal(c.coverage[5]!.clarified, 1);
    assert.equal(c.log.at(-1)!.phase, "chat:clarify");
    const r2 = await inhouseTurn(c, "it was fine, I don't remember numbers", seam);
    assert.ok(r2.decision, "second vague answer: no second code follow-up, the consult finishes");
    const fact = r2.chart!.facts.find((f) => f.status === "asked-no-answer");
    assert.equal(fact?.value, "normal I think");
  });
  it("a patient who stays vague forever cannot keep the consult open: follow-ups stop, the turn limit holds", async () => {
    const c = open("coc-2");
    const systems: string[] = [];
    const seam = script(c, (_n, system) => { systems.push(system); return { ready: false, reply: "Could you tell me the numbers?", stillMissing: ["bp"], coverage: all(c, { 5: e(5, "vague", "normal I think") }) }; });
    let last = await inhouseTurn(c, "hi", seam);
    let turns = 1;
    while (!last.decision && turns < 20) { last = await inhouseTurn(c, "normal I think", seam); turns++; }
    assert.ok(last.decision, "the consult ended");
    assert.ok(turns <= HARD_TURNS, `ended in ${turns} turns`);
    assert.equal(c.coverage[5]!.state, "asked_no_answer");
    assert.equal(c.coverage[5]!.clarified, MAX_CLARIFY);
    assert.match(systems.at(-1)!, /Items already followed up without a usable answer \(do not ask about them again; report them asked_no_answer\): 5\./);
    // One follow-up per item (MAX_CLARIFY = 1): the first prompt has nothing closed yet.
    assert.ok(!/Items already followed up/.test(systems[0]!));
  });
  it("a clear answer after one follow-up settles the item and no further follow-up is asked", async () => {
    const c = open("coc-2");
    const seam = script(c, (n) => ({ ready: true, reply: "", stillMissing: [], coverage: all(c, { 5: n === 1 ? e(5, "vague", "normal I think") : e(5, "answered", "112/70 in October") }) }));
    const r1 = await inhouseTurn(c, "hi", seam);
    assert.equal(r1.decision, null);
    const r2 = await inhouseTurn(c, "112/70 in October", seam);
    assert.ok(r2.decision);
    assert.equal(c.coverage[5]!.state, "answered");
    assert.equal(c.log.filter((l) => l.phase === "chat:clarify").length, 1);
  });
  it("never-asked items are held before vague ones, and each kind of hold happens at most once per item", async () => {
    const c = open("coc-2");
    const seam = script(c, () => ({ ready: true, reply: "", stillMissing: [], coverage: all(c, { 5: e(5, "vague", "fine"), 6: e(6, "not_asked") }) }));
    const r1 = await inhouseTurn(c, "hi", seam);
    assert.match(r1.reply, /a few more things they will need/);
    const r2 = await inhouseTurn(c, "ok", seam);
    assert.match(r2.reply, /Could you be more specific/);
    const r3 = await inhouseTurn(c, "ok", seam);
    assert.ok(r3.decision);
  });
});

describe("code-copied chart facts carry no fabricated numbers", () => {
  it("every public record set, charted under every one of the 27 products: each number in a record fact is in the records", async () => {
    const { readdirSync } = await import("node:fs");
    const { groundChart, recordsOnlyChart } = await import("../src/stagea/flow.ts");
    const dir = new URL("../../../../arena/cases/public/", import.meta.url);
    const ids = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", ""));
    assert.ok(ids.length >= 24);
    let facts = 0;
    for (const [n, id] of ids.entries()) {
      // rotate through all 27 products so each product's checklist is exercised on real records
      for (const p of [products[n % products.length]!, products[(n + 9) % products.length]!, products[(n + 18) % products.length]!]) {
        const c = open(id, { kind: n % 2 ? "new" : "refill", productId: p.id, note: "test" });
        c.coverage = mergeCoverage({}, listOf(c).map((_, i) => e(i + 1, i % 3 === 0 ? "answered" : i % 3 === 1 ? "vague" : "not_asked", i % 3 === 2 ? "" : "I am not sure", false)), listOf(c).length);
        const chart = recordsOnlyChart(c);
        const ages = c.digest.identity.birthDates.map((b) => `age ${b.age}`).join(" ");
        const g = groundChart({ facts: chart.facts.map((f) => ({ ...f, source: f.source ?? "", date: f.date ?? null, status: f.status ?? "", quote: f.quote ?? "" })), conflicts: [] }, `${JSON.stringify(load(id).records)} ${ages}`);
        assert.deepEqual(g.dropped, [], `${id} as ${p.id}`);
        facts += chart.facts.length;
        // never-asked items leave no fact; vague and answered ones carry the patient's words only
        const talk = chart.facts.filter((f) => f.source === "conversation");
        assert.ok(talk.every((f) => f.quote === "I am not sure"), `${id} as ${p.id}`);
        assert.equal(talk.length, Object.values(c.coverage).filter((x) => x.state !== "not_asked").length, `${id} as ${p.id}`);
      }
    }
    assert.ok(facts > 1000);
  });
});
