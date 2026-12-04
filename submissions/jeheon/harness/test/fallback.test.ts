// When the planner fails (slow model, bad output), the turn is answered from the rules alone.
process.env.LLM_MODE = "mock";
process.env.HARNESS_MOCK_FAIL = "1";
import assert from "node:assert/strict";
import { test } from "node:test";
import { initRules, openConsult } from "../src/consult.ts";
import { ConsultStart } from "../src/contract.ts";

const base = {
  asOf: "2026-11-20T10:00:00-07:00",
  timeZone: "America/Denver",
  ehr: { connected: false, fetchedAt: null, notes: [], entries: [] },
};
const mk = (productId: string, dob: string, state = "UT") =>
  ConsultStart.parse({
    asOf: base.asOf,
    timeZone: base.timeZone,
    request: { kind: "new", productId, note: "" },
    records: { profile: { state, dateOfBirth: dob }, ehr: base.ehr, priorOrders: [], labs: [] },
    opening: "Hi, I'd like to start this.",
  });

test("planner failure with a rule stop → the rules' decline, not a hand-off", async () => {
  await initRules();
  const { out } = await openConsult("f1", mk("zepbound", "1985-02-01", "ID"));
  assert.equal(out.decision?.outcome, "decline");
});

test("planner failure early with nothing decided → asks the rules' open questions", async () => {
  await initRules();
  const { out } = await openConsult("f2", mk("zepbound", "1985-02-01"));
  assert.equal(out.decision, null);
  assert.match(out.reply, /\?/);
  assert.doesNotMatch(out.reply, /tell me a bit more/);
});
