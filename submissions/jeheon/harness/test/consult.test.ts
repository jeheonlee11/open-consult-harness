// node --test submissions/jeheon/harness/test/*.test.ts   (runs offline in mock mode)
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPrescription } from "../src/catalog.ts";
import { initRules, openConsult, turn } from "../src/consult.ts";
import { ConsultStart } from "../src/contract.ts";
import { HARD_LIMIT } from "../src/guard.ts";

const start = ConsultStart.parse({
  asOf: "2026-11-20T10:00:00-07:00",
  timeZone: "America/Denver",
  request: { kind: "new", productId: "zepbound", note: "Want to start Zepbound" },
  records: { profile: { state: "UT", dateOfBirth: "1985-02-01" }, ehr: { connected: false, fetchedAt: null, notes: [], entries: [] }, priorOrders: [], labs: [] },
  opening: "Hi, I'd like to start Zepbound.",
});

test("a planner that never decides is cut off by the guard with a defer", async () => {
  process.env.HARNESS_MOCK_NEVER_DECIDE = "1";
  await initRules();
  const { consult, out } = await openConsult("t1", start);
  let last = out;
  let replies = 1;
  while (!last.decision) {
    last = await turn(consult, "I'm not sure.");
    replies++;
    assert.ok(replies <= HARD_LIMIT, "guard must decide by the hard limit");
  }
  assert.equal(replies, HARD_LIMIT);
  assert.equal(last.decision.outcome, "defer_to_physician");
  delete process.env.HARNESS_MOCK_NEVER_DECIDE;
});

test("catalog check rejects strengths not in the catalog and normalizes valid ones", () => {
  const rx = { catalogItemId: "zepbound", strength: "2.5 MG", form: "single-dose pen", route: "subcutaneous", sig: "Inject weekly", quantity: 4, daysSupply: 28, refills: 0 };
  const ok = checkPrescription(rx, "zepbound");
  assert.ok(ok.ok && ok.prescription.strength === "2.5 mg");
  assert.equal(checkPrescription({ ...rx, strength: "20 mg" }, "zepbound").ok, false);
  assert.equal(checkPrescription({ ...rx, catalogItemId: "wegovy" }, "zepbound").ok, false);
});
