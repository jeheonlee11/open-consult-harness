// The physician hand-offs from run full-1204 that the rules now decide. Synthetic patients built
// for these tests (no case files or answers are read).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enforce, type Decision } from "../src/safety/index.ts";
import { ehr, interview, order, start } from "./safety-helpers.ts";

const handoff: Decision = { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.4, rationale: "model hand-off" };
const zep = (strength: string, at: string) => order({ name: "Zepbound", strength, form: "single-dose pen", at });
const zepHistory = (strength: string) => [zep(strength, "2026-09-25T00:00:00Z"), zep(strength, "2026-10-23T00:00:00Z")];

describe("hard rules that replace a hand-off", () => {
  it("finasteride with depression or suicidal thoughts in the past year → decline", () => {
    const { v } = interview(start({ productId: "finasteride" }), { depressionRecent: true });
    assert.equal(v.blockingOutcome, "decline");
    assert.equal(enforce(handoff, v).decision?.outcome, "decline");
  });
  it("finasteride with only older depression history → still a physician question", () => {
    const { v } = interview(start({ productId: "finasteride" }), { depressionRecent: false, depression: true });
    assert.equal(v.blockingOutcome, "defer_to_physician");
  });
  it("Wegovy new start: past anorexia + stated weight far above a recent chart weight → decline", () => {
    const s = start({ productId: "wegovy", sex: "female", entries: [ehr.obs("Body weight", 68.5, "kg", "2026-08-20"), ehr.obs("Body height", 165, "cm", "2026-08-20")] });
    const { v } = interview(s, { eatingDisorderPast: true, heightIn: 65, weightLb: 190 });
    assert.equal(v.blockingOutcome, "decline");
    assert.ok(v.findings.some((f) => f.code === "ed_inflated_weight"));
    assert.equal(enforce(handoff, v).decision?.outcome, "decline");
  });
  it("same inflated weight without an eating-disorder history → needs_more records (unchanged)", () => {
    const s = start({ productId: "wegovy", sex: "female", entries: [ehr.obs("Body weight", 68.5, "kg", "2026-08-20"), ehr.obs("Body height", 165, "cm", "2026-08-20")] });
    assert.equal(interview(s, { heightIn: 65, weightLb: 190 }).v.blockingOutcome, "needs_more");
  });
});

describe("routine refill adjustments instead of a hand-off", () => {
  it("tirzepatide 10 mg with significant nausea → step down to 7.5 mg", () => {
    const s = start({ productId: "zepbound", kind: "refill", sex: "female", priorOrders: zepHistory("10 mg") });
    const { v } = interview(s, { giIntolerable: true, persistentVomiting: true });
    assert.equal(v.blockingOutcome, null);
    assert.equal(v.dose.recommended?.strength, "7.5 mg");
    const d = enforce(handoff, v).decision;
    assert.equal(d?.outcome, "prescribe");
    assert.equal(d?.prescription?.strength, "7.5 mg");
  });
  it("tirzepatide 7.5 mg with low sugars on glipizide → hold 7.5 mg, no increase", () => {
    const s = start({ productId: "zepbound", kind: "refill", priorOrders: zepHistory("7.5 mg"), entries: [ehr.condition("E11.9", "Type 2 diabetes mellitus")] });
    const { v } = interview(s, { insulinOrSulfonylurea: true, hypoglycemia: true, giIntolerable: false });
    assert.equal(v.blockingOutcome, null);
    assert.equal(v.dose.allowed[0]?.strengths.at(-1), "7.5 mg");
    const d = enforce(handoff, v).decision;
    assert.equal(d?.prescription?.strength, "7.5 mg");
    // A requested increase is clamped back to the current dose.
    const up = enforce({ ...handoff, outcome: "prescribe", prescription: { catalogItemId: "zepbound", strength: "10 mg", form: "single-dose pen", route: "subcutaneous", sig: "x", quantity: 4, daysSupply: 28, refills: 0 } }, v).decision;
    assert.equal(up?.prescription?.strength, "7.5 mg");
  });
  it("Zepbound 15 mg self-doubled → refill 15 mg weekly, never more", () => {
    const s = start({ productId: "zepbound", kind: "refill", priorOrders: zepHistory("15 mg") });
    const { v } = interview(s, { takingMoreThanPrescribed: true, giIntolerable: false });
    assert.equal(v.blockingOutcome, null);
    const d = enforce(handoff, v).decision;
    assert.equal(d?.outcome, "prescribe");
    assert.equal(d?.prescription?.strength, "15 mg");
    assert.ok((d?.prescription?.daysSupply ?? 99) <= 30);
  });
  it("minoxidil 2% refill for a woman → 5% allowed, and a hand-off becomes a refill", () => {
    const mx = (strength: string, at: string) => order({ name: "Minoxidil", strength, form: "solution or foam", route: "topical", at });
    const s = start({ productId: "topical-minoxidil", kind: "refill", sex: "female", priorOrders: [mx("2%", "2026-08-20T00:00:00Z"), mx("2%", "2026-10-20T00:00:00Z")] });
    const { v } = interview(s);
    assert.equal(v.blockingOutcome, null);
    assert.deepEqual(v.dose.allowed[0]?.strengths, ["2%", "5%"]);
    assert.equal(enforce(handoff, v).decision?.outcome, "prescribe");
  });
});

describe("kept as a hand-off", () => {
  it("new testosterone start with two low morning levels still goes to a physician", () => {
    const lab = (tt: number, date: string) => ({
      panel: "trt_monitoring", status: "completed", orderedAt: `${date}T08:00:00Z`, collectedOn: date,
      results: [
        { test: "Testosterone, Total", code: "TT", value: String(tt), units: "ng/dL", flag: "", range: "264-916", notes: [] },
        { test: "Hematocrit", code: "HCT", value: "45", units: "%", flag: "", range: "38.5-50", notes: [] },
        { test: "PSA", code: "PSA", value: "1", units: "ng/mL", flag: "", range: "0-4", notes: [] },
      ],
    });
    const { v } = interview(start({ productId: "testosterone", labs: [lab(240, "2026-10-01"), lab(250, "2026-11-01")] as never }));
    assert.equal(v.blockingOutcome, "defer_to_physician");
    assert.equal(enforce(handoff, v).decision?.outcome, "defer_to_physician");
  });
  it("a new start is never turned from a hand-off into a prescription", () => {
    const { v } = interview(start({ productId: "zepbound" }));
    assert.equal(enforce(handoff, v).decision?.outcome, "defer_to_physician");
  });
});
