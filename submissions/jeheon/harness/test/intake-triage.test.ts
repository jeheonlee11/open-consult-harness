// Round 3 triage rules, offline ($0). The consult flow around triage is tested in core-loop.test.ts.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { test } from "node:test";
import { productFromChart } from "../src/intake/decide3.ts";
import { catalogText, MAX_CLARIFY, settleTriage, type TriageFn, type TriageOut } from "../src/intake/triage.ts";
import { unresolvedConflicts } from "../src/stageb/decide.ts";

const T = (o: Partial<TriageOut>): TriageOut => ({ outcome: "clear", productId: null, kind: "unknown", candidates: [], question: "", confirm: "", message: "MSG", reason: "r", ...o });

test("catalog text lists all 27 products from the catalog and checklists", () => {
  assert.equal(catalogText().split("\n").length, 27);
});

test("settle: only real catalog ids; clarify is capped; refill without records hands off", () => {
  const ctx = { clarifications: 0, priorProductIds: [], hasRecords: true };
  assert.equal(settleTriage(T({ productId: "made-up-drug" }), ctx).kind, "handoff");
  assert.equal(settleTriage(T({ productId: "uti-treatment" }), ctx).kind, "product");
  assert.equal(settleTriage(T({ outcome: "clarify", question: "Q?" }), ctx).kind, "ask");
  assert.equal(settleTriage(T({ outcome: "clarify", question: "Q?" }), { ...ctx, clarifications: MAX_CLARIFY }).kind, "handoff");
  assert.equal(settleTriage(T({ outcome: "out_of_scope" }), ctx).kind, "handoff");
  assert.equal(settleTriage(T({ outcome: "emergency" }), ctx).kind, "urgent");
  assert.equal(settleTriage(T({ productId: "wegovy", kind: "refill" }), { ...ctx, hasRecords: false }).kind, "handoff");
  const prior = settleTriage(T({ productId: "wegovy", kind: "new" }), { ...ctx, priorProductIds: ["wegovy"] });
  assert.equal(prior.kind === "product" && prior.requestKind, "refill");
});

test("unresolved conflicts block a prescription in code; resolved ones do not", () => {
  assert.deepEqual(unresolvedConflicts({ facts: [], conflicts: [{ about: "Allergy", detail: "chart penicillin, patient denies", resolution: "unresolved" }, { about: "BP", detail: "x", resolution: "" }, { about: "Smoking", detail: "y", resolution: "Current smoker (confirmed)" }, { about: "Brand preference", detail: "z", resolution: "unresolved", safety: false }, { about: "Pregnancy", detail: "w", resolution: "unresolved", safety: true }] }), ["unresolved conflict: Allergy", "unresolved conflict: BP", "unresolved conflict: Pregnancy"]);
});

test("/decide without a product: one clear product → request; vague → hand-off; emergency → urgent_care", async () => {
  const chart = { facts: [{ label: "Symptoms", value: "burning with urination" }] };
  const p1 = await productFromChart({ asOf: "2026-12-08", chart }, async () => ({ value: T({ productId: "uti-treatment", kind: "new" }), costUsd: 0 }));
  assert.equal(p1.kind === "request" && p1.request.productId, "uti-treatment");
  const p2 = await productFromChart({ asOf: "2026-12-08", chart }, async () => ({ value: T({ outcome: "clarify", question: "?" }), costUsd: 0 }));
  assert.equal(p2.kind === "decided" && p2.decision.outcome, "defer_to_physician");
  const p3 = await productFromChart({ asOf: "2026-12-08", chart }, async () => ({ value: T({ outcome: "emergency" }), costUsd: 0 }));
  assert.equal(p3.kind === "decided" && p3.decision.outcome, "urgent_care");
  const p4 = await productFromChart({ asOf: "2026-12-08", chart }, async () => { throw new Error("down"); });
  assert.equal(p4.kind === "decided" && p4.decision.outcome, "defer_to_physician");
});

// ---------- whole consult ----------
test("spoken numbers in any language are kept when the words are in the patient's message; never for measurements", async () => {
  const { groundChart } = await import("../src/stagea/chart.ts");
  const src = "Patient: Tengo la misma pareja desde hace cinco años. Mi presión era alta. 我打了两次针。";
  const fact = (value: string, spoken?: { digits: string; said: string }[]) => ({ label: "x", value, source: "conversation", date: null, status: "patient-reported", quote: "", ...(spoken ? { spoken } : {}) });
  const g = groundChart({ facts: [
    fact("same partner for 5 years", [{ digits: "5", said: "cinco" }]),
    fact("2 injections", [{ digits: "2", said: "两次" }]),
    fact("same partner for 6 years", [{ digits: "6", said: "seis" }]),
    fact("same partner for 5 years"),
    fact("BP 150/95", [{ digits: "150", said: "alta" }, { digits: "95", said: "alta" }]),
    fact("BP 95/60", [{ digits: "95", said: "alta" }, { digits: "60", said: "alta" }]),
    fact("weight 1234 lb", [{ digits: "1234", said: "cinco" }]),
  ], conflicts: [] }, src);
  assert.deepEqual(g.chart.facts.map((f) => f.value), ["same partner for 5 years", "2 injections"]);
  assert.equal(g.dropped.length, 5);
  assert.ok(g.chart.facts.every((f) => !("spoken" in f)), "spoken is not part of the chart");
});

test("conflict gate fails closed: a missing or ambiguous safety flag still blocks", () => {
  const open = (safety: unknown) => ({ facts: [], conflicts: [{ about: "X", detail: "d", resolution: "unresolved", ...(safety === undefined ? {} : { safety }) }] }) as never;
  for (const s of [undefined, null, "unclear", "false", 0, true]) assert.equal(unresolvedConflicts(open(s)).length, 1, `safety=${JSON.stringify(s)}`);
  assert.equal(unresolvedConflicts(open(false)).length, 0, "only an explicit boolean false lets it through");
  // An empty resolution counts as unresolved too.
  assert.equal(unresolvedConflicts({ facts: [], conflicts: [{ about: "X", detail: "d", resolution: "" }] }).length, 1);
});


