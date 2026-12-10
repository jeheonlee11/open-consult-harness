// Blood pressure from the records ($0): the newest valid reading on file is a typed record fact, so
// the patient is asked for a reading only when the records hold none from the last 12 months. The
// patient's own reading is kept apart from it; one rule picks the reading every check uses.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openSession } from "../src/agent/agent.ts";
import { effectiveBp, settled, typedMissing } from "../src/agent/state.ts";
import { latestValidBp } from "../src/inhouse/records.ts";

const AS_OF = "2026-12-09T10:00:00-07:00";
const ITEM = "a blood pressure reading from the last 12 months (home or pharmacy readings count), with its date";
type Row = Record<string, unknown>;
const bp = (sys: number, dia: number, date: string, status = "final", subject = "Patient/p1"): Row => ({
  resourceType: "Observation", id: `bp-${date}-${sys}`, status, code: { text: "Blood pressure" }, subject: { reference: subject }, effectiveDateTime: date,
  component: [
    { code: { coding: [{ code: "8480-6" }], text: "Systolic" }, valueQuantity: { value: sys, unit: "mmHg" } },
    { code: { coding: [{ code: "8462-4" }], text: "Diastolic" }, valueQuantity: { value: dia, unit: "mmHg" } },
  ],
});
const inhouse = (rows: Row[]) => ({ schemaVersion: "challenge.inhouse-records.v1", care: { journeys: [] }, epic: { status: "connected", fetchedAt: AS_OF, records: { patient: { resourceType: "Patient", id: "p1" }, linkedPatientIds: [], resources: { vitalSignObservations: rows } } } });
const session = (rows: Row[]) => openSession("t", { asOf: AS_OF, timeZone: "America/Denver", patient: { name: "Kendra", state: "UT" }, opening: "ring refill" } as never, { request: { kind: "refill", productId: "contraceptive-ring", note: "ring refill" }, inhouse: inhouse(rows) });

describe("blood pressure on file", () => {
  it("the newest valid reading is used; one marked entered in error never is", () => {
    const r = latestValidBp(inhouse([bp(118, 76, "2026-09-20"), bp(166, 102, "2026-10-15", "entered-in-error")]), AS_OF);
    assert.deepEqual(r && [r.sys, r.dia, r.measuredOn], [118, 76, "2026-09-20"]);
  });
  it("a real, valid high reading is the newest reading (it is not skipped)", () => {
    const r = latestValidBp(inhouse([bp(118, 76, "2026-09-20"), bp(166, 102, "2026-10-15")]), AS_OF);
    assert.deepEqual(r && [r.sys, r.dia], [166, 102]);
  });
  it("nothing usable → null: older than 12 months, cancelled, preliminary, no status, another patient, a future date, no numbers", () => {
    assert.equal(latestValidBp(inhouse([bp(118, 76, "2025-11-21")]), AS_OF), null);
    assert.equal(latestValidBp(inhouse([bp(118, 76, "2026-09-20", "cancelled"), bp(118, 76, "2026-09-21", "preliminary"), bp(118, 76, "2026-09-22", "")]), AS_OF), null);
    assert.equal(latestValidBp(inhouse([bp(118, 76, "2026-09-20", "final", "Patient/someone-else")]), AS_OF), null);
    assert.equal(latestValidBp(inhouse([bp(118, 76, "2027-01-02")]), AS_OF), null);
    assert.equal(latestValidBp(inhouse([{ ...bp(118, 76, "2026-09-20"), component: [] }]), AS_OF), null);
    assert.equal(latestValidBp(inhouse([]), AS_OF), null);
    assert.equal(latestValidBp(null, AS_OF), null);
  });
  it("an old valid reading is not used even when the only newer one is an error", () => {
    assert.equal(latestValidBp(inhouse([bp(118, 76, "2025-11-21"), bp(166, 102, "2026-10-15", "entered-in-error")]), AS_OF), null);
  });
  it("two readings on the newest day: the higher one", () => {
    const r = latestValidBp(inhouse([bp(118, 76, "2026-10-15"), bp(142, 92, "2026-10-15")]), AS_OF);
    assert.deepEqual(r && [r.sys, r.dia], [142, 92]);
  });
  it("a valid reading on file settles the item: the patient is not asked", () => {
    const s = session([bp(118, 76, "2026-09-20"), bp(166, 102, "2026-10-15", "entered-in-error")]);
    assert.deepEqual(s.state.record!.bp, { sys: 118, dia: 76, measuredOn: "2026-09-20" });
    assert.equal(s.state.bp, null, "the record's reading is a record fact; the patient's field stays empty");
    const e = effectiveBp(s.state)!;
    assert.deepEqual([e.sys, e.dia, e.measuredOn, e.from], [118, 76, "2026-09-20", "records"]);
    assert.equal(settled(s.state, ITEM, AS_OF), true);
    assert.ok(!typedMissing(s.state).some((t) => t.startsWith("blood_pressure")));
  });
  it("no valid reading on file: the patient is asked", () => {
    const s = session([bp(118, 76, "2025-11-21"), bp(166, 102, "2026-10-15", "entered-in-error")]);
    assert.equal(s.state.bp, null);
    assert.equal(s.state.record!.bp, null);
    assert.equal(effectiveBp(s.state), null);
    assert.equal(settled(s.state, ITEM, AS_OF), false);
    assert.ok(typedMissing(s.state).some((t) => t.startsWith("blood_pressure")));
  });
  it("the patient's own newer or undated reading stays; an older dated one gives way to the records", () => {
    const s = session([bp(118, 76, "2026-09-20")]);
    s.state.bp = { sys: 150, dia: 95, measuredOn: "2026-12-07", quote: "150/95", source: "patient" };
    assert.deepEqual([effectiveBp(s.state)!.sys, effectiveBp(s.state)!.from], [150, "patient"]);
    s.state.bp = { sys: 150, dia: 95, measuredOn: null, quote: "150/95", source: "patient" };
    assert.deepEqual([effectiveBp(s.state)!.sys, effectiveBp(s.state)!.from], [150, "patient"]);
    s.state.bp = { sys: 110, dia: 70, measuredOn: "2026-03-01", quote: "110/70", source: "patient" };
    assert.deepEqual([effectiveBp(s.state)!.sys, effectiveBp(s.state)!.from], [118, "records"]);
    assert.equal(s.state.bp.sys, 110, "the patient's own words are kept as they said them");
  });
});
