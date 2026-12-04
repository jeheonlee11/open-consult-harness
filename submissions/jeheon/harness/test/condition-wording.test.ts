// How Condition wording is read (condition-text.ts, plain string matching, no regex).
// Each case is a wording a chart could plausibly carry; "yes" means the fact is set from the EHR.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRecords } from "../src/safety/index.ts";
import { clauses, normalize, refutedCondition } from "../src/safety/condition-text.ts";
import { ehr, start } from "./safety-helpers.ts";

const state = (code: string, text: string, key: string, productId = "zepbound", status = "active") =>
  parseRecords(start({ productId, entries: [ehr.condition(code, text, status)] })).facts.bool(key as never).state;

describe("normalize / clauses", () => {
  it("lowercases, strips punctuation, pads with spaces", () => {
    assert.equal(normalize("DVT – not present on duplex"), " dvt not present on duplex ");
    assert.equal(normalize("Crohn's (r/o)"), " crohns r o ");
  });
  it("splits at qualifier punctuation but not inside hyphenated words", () => {
    assert.deepEqual(clauses("Non-ST elevation (NSTEMI) myocardial infarction"), [" non st elevation ", " nstemi ", " myocardial infarction "]);
    assert.deepEqual(clauses("DVT - not present on duplex"), [" dvt ", " not present on duplex "]);
  });
});

describe("refuted by the record (the two blind-set misses and nearby wordings)", () => {
  for (const [code, text, key, product] of [
    ["I82.409", "DVT – not present on duplex", "vteHistory", "estradiol"],
    ["I82.409", "DVT, not present on repeat duplex", "vteHistory", "estradiol"],
    ["I26.99", "Pulmonary embolism ruled out by CT angiogram", "vteHistory", "estradiol"],
    ["I82.409", "Deep vein thrombosis was excluded", "vteHistory", "estradiol"],
    ["K85.90", "Pancreatitis (listed in error)", "pancreatitis", "zepbound"],
    ["K85.90", "Acute pancreatitis - entered in error, wrong patient", "pancreatitis", "zepbound"],
    ["K85.90", "No pancreatitis", "pancreatitis", "zepbound"],
    ["", "Negative for pancreatitis", "pancreatitis", "zepbound"],
    ["", "No history of DVT", "vteHistory", "estradiol"],
  ] as const) {
    it(`${text} -> not counted`, () => assert.notEqual(state(code, text, key, product), "yes"));
  }
  it("a refuting note on the entry counts too", () => {
    assert.equal(refutedCondition("Acute pancreatitis", "", ["Ruled out on CT; lipase normal"], ""), true);
  });
});

describe("not refuted: the words negate something else, or nothing", () => {
  for (const [code, text, key, product] of [
    ["K85.90", "Pancreatitis 2019, no evidence of recurrence", "pancreatitis", "zepbound"],
    ["K85.90", "Acute pancreatitis; gallstones ruled out", "pancreatitis", "zepbound"],
    ["C50.919", "Breast cancer, no evidence of disease", "breastCancer", "estradiol"],
    ["C50.919", "Triple negative breast cancer", "breastCancer", "estradiol"],
    ["C50.919", "Breast cancer, ER positive, HER2 negative", "breastCancer", "estradiol"],
    ["I21.4", "Non-ST elevation (NSTEMI) myocardial infarction", "strokeOrMi", "sildenafil"],
    ["", "Pancreatitis, no recurrence since 2020", "pancreatitis", "zepbound"],
    ["", "Type 2 diabetes, no complications", "type2Diabetes", "zepbound"],
    ["", "Rule out pancreatitis, lipase pending", "pancreatitis", "zepbound"],
    ["", "Multiple endocrine neoplasia type 2A", "mtcMen2", "zepbound"],
  ] as const) {
    it(`${text} -> counted`, () => assert.equal(state(code, text, key, product), "yes"));
  }
  it("acquired absence of uterus still means no uterus", () => {
    assert.equal(state("Z90.710", "Acquired absence of both cervix and uterus", "uterusPresent", "estradiol"), "no");
  });
});

describe("family history", () => {
  it("a relative's breast cancer is not the patient's", () => assert.notEqual(state("", "Family history of breast cancer", "breastCancer", "estradiol"), "yes"));
  it("a relative's medullary thyroid cancer counts for GLP-1s", () => assert.equal(state("Z80.0", "Family history of medullary thyroid carcinoma", "mtcMen2"), "yes"));
});

describe("active vs over", () => {
  it("'not in remission' stays active", () => assert.equal(state("F50.00", "Anorexia nervosa, not in remission", "eatingDisorderActive", "wegovy"), "yes"));
  it("'in remission' is over", () => assert.notEqual(state("F50.00", "Anorexia nervosa, in remission", "eatingDisorderActive", "wegovy"), "yes"));
  it("'s/p cholecystectomy' gallstones are over", () => assert.notEqual(state("K80.20", "Gallstones s/p cholecystectomy", "gallbladderDisease"), "yes"));
  it("recurrent gallstones are active", () => assert.equal(state("K80.20", "Gallstones, recurrent", "gallbladderDisease"), "yes"));
});

describe("model reading first, then code matching (chart-reader.ts -> records.ts)", () => {
  const withReading = (code: string, text: string, key: string, reading: string, productId = "zepbound", extra: Record<string, unknown> = {}) => {
    const e = ehr.condition(code, text);
    const s = start({ productId, entries: [{ ...e, resource: { ...e.resource, ...extra } }] });
    return parseRecords(s, { conditionReading: { [s.records.ehr.entries.length - 1]: { reading: reading as never, quote: "" } } }).facts.bool(key as never).state;
  };
  it("refuted by the model -> not counted, even where plain text would count it", () =>
    assert.notEqual(withReading("I82.409", "DVT, duplex 3/2024 showed no thrombus", "vteHistory", "refuted", "estradiol"), "yes"));
  it("uncertain (rule out / suspected) -> not counted from the chart, so the patient is asked", () =>
    assert.notEqual(withReading("K85.90", "Suspected pancreatitis, work-up pending", "pancreatitis", "uncertain"), "yes"));
  it("confirmed by the model -> code matching decides, as before", () =>
    assert.equal(withReading("K85.90", "Pancreatitis, no evidence of recurrence", "pancreatitis", "confirmed"), "yes"));
  it("family by the model -> only MTC/MEN2 counts", () => {
    assert.notEqual(withReading("C50.919", "Breast cancer (mother)", "breastCancer", "family", "estradiol"), "yes");
    assert.equal(withReading("C73", "Medullary thyroid carcinoma - sister", "mtcMen2", "family"), "yes");
  });
  it("resolved by the model -> active-only rules skip it", () =>
    assert.notEqual(withReading("K80.20", "Gallstones, gallbladder out 2019", "gallbladderDisease", "resolved"), "yes"));
  it("verificationStatus entered-in-error wins over a 'confirmed' model reading", () =>
    assert.notEqual(withReading("K85.90", "Acute pancreatitis", "pancreatitis", "confirmed", "zepbound", { verificationStatus: { coding: [{ code: "entered-in-error" }] } }), "yes"));
});

describe("jay's order: verificationStatus first, then context, then codes", () => {
  const withVs = (text: string, code: string, vs: string, key: string, productId = "estradiol") => {
    const e = ehr.condition(code, text);
    return parseRecords(start({ productId, entries: [{ ...e, resource: { ...e.resource, verificationStatus: { coding: [{ code: vs }] } } }] })).facts.bool(key as never).state;
  };
  it("confirmed status counts, whatever the words say", () => assert.equal(withVs("DVT – not present on duplex", "I82.409", "confirmed", "vteHistory"), "yes"));
  it("provisional / differential / unconfirmed -> not counted from the chart, patient is asked", () => {
    for (const vs of ["provisional", "differential", "unconfirmed"]) assert.notEqual(withVs("Deep vein thrombosis", "I82.409", vs, "vteHistory"), "yes");
  });
  it("empty status -> the model's reading of the words decides", () => {
    const e = ehr.condition("I82.409", "DVT – not present on duplex");
    const s = start({ productId: "estradiol", entries: [e] });
    const i = s.records.ehr.entries.length - 1;
    assert.equal(parseRecords(s, { conditionReading: { [i]: { reading: "confirmed", quote: "" } } }).facts.bool("vteHistory").state, "yes");
    assert.notEqual(parseRecords(s, { conditionReading: { [i]: { reading: "refuted", quote: "not present" } } }).facts.bool("vteHistory").state, "yes");
  });
});

describe("patient's account checked against the records", async () => {
  const { evaluate } = await import("../src/safety/index.ts");
  const { order } = await import("./safety-helpers.ts");
  const s = start({ productId: "testosterone", kind: "refill", priorOrders: [order({ name: "Testosterone cypionate 200 mg/mL", strength: "100 mg", form: "cypionate vial 200 mg/mL", route: "intramuscular", at: "2026-10-25T00:00:00Z" })] });
  const finding = (mg: number) => {
    const parsed = parseRecords(s);
    parsed.facts.addPatient("statedCurrentDoseMg", mg, `I'm on ${mg} a week`);
    return evaluate(s, { parsed, patientTexts: [] }).findings.find((f) => f.code === "dose_claim_mismatch");
  };
  it("a stated dose above the last dispensed dose is flagged", () => assert.ok(finding(200)));
  it("a stated dose that matches is not", () => assert.equal(finding(100), undefined));
});
