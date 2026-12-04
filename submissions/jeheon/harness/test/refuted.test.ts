// Review feedback (PR 1, blind set): conditions the record itself refutes must not count.
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseRecords } from "../src/safety/index.ts";
import { ehr, start } from "./safety-helpers.ts";

const facts = (entries: ReturnType<typeof ehr.condition>[], productId = "estradiol") => parseRecords(start({ productId, entries })).facts;
const withVerification = (e: ReturnType<typeof ehr.condition>, code: string) => ({ ...e, resource: { ...e.resource, verificationStatus: { coding: [{ code }] } } });

it("coded DVT the text refutes is not a DVT history", () => {
  assert.notEqual(facts([ehr.condition("I82.409", "DVT – not present on duplex")]).bool("vteHistory").state, "yes");
});
it("verificationStatus refuted or entered-in-error is ignored", () => {
  assert.notEqual(facts([withVerification(ehr.condition("K85.90", "Acute pancreatitis"), "refuted")], "zepbound").bool("pancreatitis").state, "yes");
  assert.notEqual(facts([withVerification(ehr.condition("K85.90", "Acute pancreatitis"), "entered-in-error")], "zepbound").bool("pancreatitis").state, "yes");
});
it("pancreatitis 'listed in error' is ignored", () => {
  assert.notEqual(facts([ehr.condition("K85.90", "Pancreatitis (listed in error)")], "zepbound").bool("pancreatitis").state, "yes");
});
it("a confirmed DVT still counts", () => {
  assert.equal(facts([withVerification(ehr.condition("I82.409", "Deep vein thrombosis, left leg"), "confirmed")]).bool("vteHistory").state, "yes");
});
it("'not in remission' stays active", () => {
  assert.equal(facts([ehr.condition("F50.00", "Anorexia nervosa, not in remission")], "wegovy").bool("eatingDisorderActive").state, "yes");
});
