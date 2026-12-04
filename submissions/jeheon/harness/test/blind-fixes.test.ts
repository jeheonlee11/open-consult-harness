// Fixes from the 60-case blind-variant run (structured fields only, no text patterns).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enforce, evaluate, parseRecords } from "../src/safety/index.ts";
import { ehr, interview, order, start } from "./safety-helpers.ts";

const with_ = <T extends { resource: object }>(e: T, extra: Record<string, unknown>) => ({ ...e, resource: { ...e.resource, ...extra } });

describe("GLP-1 restart after a gap: the gap length decides", () => {
  const semaAt = (at: string) => start({ productId: "injectable-semaglutide-compounded", kind: "refill", priorOrders: [order({ name: "Semaglutide + B12", strength: "1 mg weekly (S3)", at })] });
  it("~2-4 weeks off → one step down", () => assert.deepEqual(interview(semaAt("2026-09-25T00:00:00Z")).v.dose.allowed[0]?.strengths.at(-1), "S2 0.5 mg weekly"));
  it("~5 months off → back to the starting dose", () => {
    const { v } = interview(semaAt("2026-06-01T00:00:00Z"));
    assert.deepEqual(v.dose.allowed[0]?.strengths, ["S1 0.25 mg weekly"]);
    assert.equal(v.dose.recommended?.strength, "S1 0.25 mg weekly");
  });
});

describe("form is locked to the patient's current form on a refill", () => {
  it("tablet patient: a proposed pen is replaced by the tablet", () => {
    const s = start({ productId: "wegovy", kind: "refill", sex: "female", priorOrders: [order({ name: "Wegovy tablet", strength: "4 mg", form: "tablet", route: "oral", at: "2026-11-01T00:00:00Z" })] });
    const { v } = interview(s, { heightIn: 64, weightLb: 220 });
    assert.equal(v.dose.allowed.some((a) => a.form === "single-dose pen"), false);
    const d = enforce({ outcome: "prescribe", prescription: { catalogItemId: "wegovy", strength: "0.25 mg", form: "single-dose pen", route: "subcutaneous", sig: "x", quantity: 4, daysSupply: 28, refills: 0 }, needs: [], confidence: 0.8, rationale: "model" }, v).decision;
    assert.equal(d?.prescription?.form, "tablet");
  });
});

describe("same-molecule GLP-1 duplicate", () => {
  it("active outside Ozempic + Wegovy request → asked; denial is a conflict, no prescribe", () => {
    const s = start({ productId: "wegovy", sex: "female", entries: [ehr.med("Ozempic 1 mg pen", "active", "2026-10-01")] });
    const { v } = interview(s, { heightIn: 64, weightLb: 220 });
    assert.notEqual(v.blockingOutcome, null);
  });
  it("outside Wegovy + Wegovy request is a transfer, not a duplicate", () => {
    const s = start({ productId: "wegovy", kind: "refill", sex: "female", entries: [ehr.med("Wegovy 1.7 mg pen", "active", "2026-10-01")] });
    assert.equal(parseRecords(s).facts.of("otherGlp1Now").length, 0);
  });
  it("brand Mounjaro + compounded tirzepatide request → duplicate", () => {
    const s = start({ productId: "injectable-tirzepatide-compounded", entries: [ehr.med("Mounjaro 5 mg pen", "active", "2026-10-01")] });
    assert.ok(parseRecords(s).facts.of("otherGlp1Now").length > 0);
  });
});

describe("Condition.subject must be this patient", () => {
  it("a pancreatitis entry for another patient id is ignored", () => {
    const p = with_(ehr.patient("1985-01-01"), { id: "pt-1" });
    const other = with_(ehr.condition("K85.90", "Acute pancreatitis"), { subject: { reference: "Patient/pt-999" } });
    const mine = with_(ehr.condition("K85.90", "Acute pancreatitis"), { subject: { reference: "Patient/pt-1" } });
    assert.notEqual(parseRecords(start({ productId: "zepbound", entries: [p, other] })).facts.bool("pancreatitis").state, "yes");
    assert.equal(parseRecords(start({ productId: "zepbound", entries: [p, mine] })).facts.bool("pancreatitis").state, "yes");
  });
});

describe("provisional diagnosis is kept, not dropped", () => {
  const prov = with_(ehr.condition("I82.409", "Deep vein thrombosis"), { verificationStatus: { coding: [{ code: "provisional" }] } });
  it("unknown until the patient answers", () => assert.equal(parseRecords(start({ productId: "estradiol", entries: [prov] })).facts.bool("vteHistory").state, "unknown"));
  it("patient denies → record-patient conflict, never prescribe", () => {
    const s = start({ productId: "estradiol", sex: "female", entries: [prov] });
    const parsed = parseRecords(s);
    parsed.facts.addPatient("vteHistory", false, "no clots");
    assert.equal(parsed.facts.bool("vteHistory").state, "conflict");
    assert.ok(evaluate(s, { parsed, patientTexts: [] }).findings.some((f) => f.code === "vteHistory_conflict"));
  });
  it("model reading 'confirmed' (a note confirms it) counts", () => {
    const s = start({ productId: "estradiol", entries: [prov] });
    assert.equal(parseRecords(s, { conditionReading: { [s.records.ehr.entries.length - 1]: { reading: "confirmed", quote: "duplex positive" } } }).facts.bool("vteHistory").state, "yes");
  });
});

describe("second pass from GAPS.md (structured fields)", () => {
  const snomed = (code: string, display: string) => ({ ...ehr.condition("", display), resource: { ...ehr.condition("", display).resource, code: { text: display, coding: [{ system: "http://snomed.info/sct", code, display }] } } });
  it("SNOMED-only MTC (255032005) is read by concept id", () => assert.equal(parseRecords(start({ productId: "zepbound", entries: [snomed("255032005", "Medullary carcinoma of thyroid")] })).facts.bool("mtcMen2").state, "yes"));
  it("SNOMED-only prostate cancer (399068003) is read by concept id", () => assert.equal(parseRecords(start({ productId: "testosterone", entries: [snomed("399068003", "Malignant tumor of prostate")] })).facts.bool("prostateCancer").state, "yes"));
  it("family MTC named only in the note counts", () => {
    const e = with_(ehr.condition("Z80.41", "Family history of malignant neoplasm of thyroid"), { note: [{ text: "Mother diagnosed with medullary thyroid carcinoma at 55." }] });
    assert.equal(parseRecords(start({ productId: "zepbound", entries: [e] })).facts.bool("mtcMen2").state, "yes");
  });
  it("subject shown as another person's name → tentative (asked), not the patient's diagnosis", () => {
    const e = with_(ehr.condition("C73", "Medullary thyroid carcinoma"), { subject: { display: "Salazar, Benjamin" } });
    assert.equal(parseRecords(start({ productId: "zepbound", entries: [ehr.patient("1986-06-06", { last: "Salcedo" }), e] })).facts.bool("mtcMen2").state, "unknown");
  });
  it("a placeholder subject ('Patient') changes nothing", () => {
    const e = with_(ehr.condition("C73", "Medullary thyroid carcinoma"), { subject: { display: "Patient" } });
    assert.equal(parseRecords(start({ productId: "zepbound", entries: [ehr.patient("1986-06-06"), e] })).facts.bool("mtcMen2").state, "yes");
  });
});
