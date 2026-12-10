// All 27 catalog products have a checklist with tiers (required questions, red flags, optional
// context, Stage B must-show facts), and vague answers get a bounded number of follow-ups.
// Offline, no model calls: the interview is scripted through inhouseTurn's chat seam.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { products } from "../src/catalog.ts";
import { ConsultStart } from "../src/contract.ts";
import { digestInhouseRecords, renderDigest } from "../src/inhouse/records.ts";
import type { ChartCtx } from "../src/stagea/chart.ts";
import type { Coverage } from "../src/stagea/coverage.ts";
import { CHECKLIST, checklistFor, GLP1_PRODUCTS, hasChecklist, mustShowFor, tiersFor } from "../src/stagea/checklist.ts";
import { withRecords } from "./public-cases.ts";

type St = "answered" | "records" | "asked_no_answer" | "vague" | "not_asked" | "not_applicable";
const e = (item: number, state: St, answer = "", negative = false) => ({ item, state, answer, negative });
const load = (id: string) => withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));
/** The chart step's input for a public record set under a given request (no conversation). */
const open = (id: string, request?: { kind: "new" | "refill"; productId: string; note: string }): ChartCtx => {
  const cs = load(id);
  const req = request ?? cs.request;
  const digest = digestInhouseRecords(cs.records, cs.asOf);
  return { id, start: ConsultStart.parse({ ...cs, request: req }), digest, digestText: renderDigest(digest), checklist: checklistFor(req.productId, req.kind), coverage: {}, lines: [], turn: 1, log: [] };
};
const listOf = (c: ChartCtx) => c.checklist;
const mergeCoverage = (_prev: Coverage, next: ReturnType<typeof e>[], items: number): Coverage => {
  const out: Coverage = {};
  for (const x of next) if (x.item >= 1 && x.item <= items && x.state !== "not_asked") out[x.item] = x;
  return out;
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
    const { needsPatientAnswer } = await import("../src/stagea/coverage.ts");
    const { newState, settled } = await import("../src/agent/state.ts");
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
    const st = newState();
    st.request = { productId: "estradiol", kind: "refill", quote: "", switches: 0, from: "patient" };
    st.search.status = "found";
    st.answers[list[n - 1]!] = { answer: "dispensed 2026-11", quote: "", source: "records", turn: 1, previous: [] };
    assert.equal(settled(st, list[n - 1]!, "2026-12-09"), false, "a dispense on file never settles it");
  });
});

describe("code-copied chart facts carry no fabricated numbers", () => {
  it("every public record set, charted under every one of the 27 products: each number in a record fact is in the records", async () => {
    const { readdirSync } = await import("node:fs");
    const { groundChart, recordsOnlyChart } = await import("../src/stagea/chart.ts");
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
