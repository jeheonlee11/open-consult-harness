// Deterministic pre-checks (code, before the Stage B model call), the isolated chart-text
// extractors behind them, the linear answer schema, and the boundaries they add.
// Offline: the model is scripted.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { z } from "zod";
import { products } from "../src/catalog.ts";
import { digestInhouseRecords } from "../src/inhouse/records.ts";
import { mergeCoverage } from "../src/stagea/coverage.ts";
import { chartAges, chartAllergies, chartBmi, chartBp, chartCodes, chartFlag, chartLocation, heightIn, weightLb } from "../src/stageb/chart-extract.ts";
import { type Ask, buildPrompt, criteriaText, decideFromChart, type DecideIn, ModelOut } from "../src/stageb/decide.ts";
import { dateMath, type Precheck, precheckBlocks, precheckText, runPrechecks } from "../src/stageb/prechecks.ts";

type F = { label: string; value: string; date?: string | null; status?: string; source?: string };
const chart = (...facts: F[]) => ({ facts: facts.map((f) => ({ source: "test", date: null, status: "current", quote: "", ...f })), conflicts: [] });
const AS_OF = "2026-12-01T10:00:00-07:00";
const input = (productId: string, c: ReturnType<typeof chart>, kind: "new" | "refill" = "new"): DecideIn => ({ asOf: AS_OF, timeZone: "America/Denver", request: { kind, productId, note: "test" }, chart: c });
const BASE: F[] = [{ label: "Age", value: "29 (DOB 1997-08-09)" }, { label: "Location now", value: "Utah (Provo, UT home address)" }];
const run = (productId: string, facts: F[], kind: "new" | "refill" = "new", ctx = {}) => runPrechecks(input(productId, chart(...facts), kind), ctx);
const get = (list: Precheck[], id: string) => list.find((p) => p.id === id);
const load = (id: string) => JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8"));

describe("chart-text extractors: extract only what is unambiguous", () => {
  it("age: first number once dates are removed; every number is listed so a mixed fact cannot pass", () => {
    assert.deepEqual(chartAges(chart({ label: "Age", value: "19 (sexually active since 16)" }))[0]!.all, [19, 16]);
    assert.equal(chartAges(chart({ label: "Age", value: "17 (Epic DOB 2009-02-11); Care profile says 2007-02-11 (19)" }))[0]!.first, 17);
    assert.deepEqual(chartAges(chart({ label: "Age", value: "DOB 2/11/2009" })), []);
    assert.deepEqual(chartAges(chart({ label: "Age", value: "16", status: "entered-in-error" })), []);
    assert.deepEqual(chartAges(chart({ label: "Age at menopause", value: "51" })).length, 1); // a label that starts with "Age" is read; see the pre-check test for how a mixed set is handled
  });
  it("location: the first state named is where the patient is now", () => {
    assert.equal(chartLocation(chart({ label: "Location now", value: "Boise, Idaho (lives in Utah)" }))!.state, "idaho");
    assert.equal(chartLocation(chart({ label: "Location now", value: "Utah (at home in Park City)" }))!.state, "utah");
    assert.equal(chartLocation(chart({ label: "Location now", value: "at home" })), null);
    assert.equal(chartLocation(chart({ label: "Home address", value: "Idaho" })), null);
  });
  it("blood pressure: readings as numbers, dates are not readings, old facts skipped", () => {
    const b = chartBp(chart({ label: "Blood pressure", value: "112/70 (self-reported, Oct 2026); 114/72 clinic 2026-03-12", date: "2026-10" }));
    assert.deepEqual(b[0]!.readings, [[112, 70], [114, 72]]);
    assert.deepEqual(chartBp(chart({ label: "Blood pressure", value: "162/101", status: "old (replaced by home readings)" })), []);
    assert.deepEqual(chartBp(chart({ label: "Blood pressure", value: "normal I think" })), []);
    assert.deepEqual(chartBp(chart({ label: "Pregnancy", value: "LMP 11/24/2026" })), []);
    assert.deepEqual(chartBp(chart({ label: "Blood pressure", value: "checked 11/24/2026, fine" })), []);
    assert.equal(chartBp(chart({ label: "Your most recent blood pressure reading and when it was taken", value: "128/82 at my doctor in September" })).length, 1);
  });
  it("height, weight, BMI: units are required; a stated BMI is used before a computed one", () => {
    assert.equal(weightLb("221 lb (BMI ~39)"), 221);
    assert.equal(Math.round(weightLb("90 kg")!), 198);
    assert.equal(weightLb("221"), null);
    assert.equal(heightIn("64 in"), 64);
    assert.equal(heightIn("5 ft 4 in"), 64);
    assert.equal(heightIn("5'4\""), 64);
    assert.equal(Math.round(heightIn("163 cm")!), 64);
    assert.equal(heightIn("64"), null);
    assert.equal(heightIn("in 64 days"), null);
    assert.deepEqual(chartBmi(chart({ label: "BMI", value: "31.9 (186 lb, 64 in)" })), { bmi: 31.9, evidence: "BMI: 31.9 (186 lb, 64 in)", computed: false });
    assert.equal(chartBmi(chart({ label: "Weight", value: "221 lb (BMI ~39)" }))!.bmi, 39);
    assert.equal(chartBmi(chart({ label: "Weight / BMI", value: "240 lb, 64 in → BMI 41.2" }))!.bmi, 41.2);
    const computed = chartBmi(chart({ label: "Weight", value: "186 lb" }, { label: "Height", value: "64 in" }))!;
    assert.equal(computed.bmi, 31.9);
    assert.equal(computed.computed, true);
    assert.equal(chartBmi(chart({ label: "Weight", value: "186 lb" })), null);
    assert.equal(chartBmi(chart({ label: "Weight", value: "186" }, { label: "Height", value: "64" })), null);
  });
  it("pregnancy and breastfeeding: only a plain yes raises a flag; a no never clears anything", () => {
    assert.ok(chartFlag(chart({ label: "Pregnancy", value: "positive home test 5 days ago; LMP ~2026-10-05" }), "pregnancy"));
    assert.ok(chartFlag(chart({ label: "Pregnant", value: "yes, 8 weeks" }), "pregnancy"));
    for (const value of ["not pregnant, LMP 2026-11-15", "unlikely: on norethindrone POP", "LMP 2026-11-24, not pregnant by history", "urine hCG negative 2026-09-08; home test negative last week", "tubal ligation 2015", "not sure", "positive test was negative on repeat"]) {
      assert.equal(chartFlag(chart({ label: "Pregnancy", value }), "pregnancy"), null, value);
    }
    assert.equal(chartFlag(chart({ label: "Pregnancy plans", value: "yes, next year" }), "pregnancy"), null);
    assert.equal(chartFlag(chart({ label: "Pregnancy", value: "yes", status: "refuted" }), "pregnancy"), null);
    assert.ok(chartFlag(chart({ label: "Breastfeeding", value: "yes, 4-month-old" }), "breastfeeding"));
    assert.equal(chartFlag(chart({ label: "Postpartum / breastfeeding", value: "no" }), "breastfeeding"), null);
  });
  it("allergies and codes", () => {
    assert.equal(chartAllergies(chart({ label: "Allergies", value: "none" })).length, 0);
    assert.equal(chartAllergies(chart({ label: "Allergy", value: "No known drug allergies" })).length, 0);
    assert.equal(chartAllergies(chart({ label: "Allergy", value: "sulfonamide antibiotics (hives)" })).length, 1);
    assert.equal(chartAllergies(chart({ label: "Allergy: Sulfa (Sulfonamide Antibiotics)", value: "reaction Hives · low" })).length, 1);
    assert.equal(chartAllergies(chart({ label: "Allergy", value: "sulfa", status: "entered-in-error" })).length, 0);
    assert.deepEqual(chartCodes(chart({ label: "Comorbidity", value: "obstructive sleep apnea", source: "epic Condition G47.33" })).map((c) => c.code), ["G47.33"]);
    assert.deepEqual(chartCodes(chart({ label: "Symptoms", value: "none", source: "care answers.I10, answers.R12; A1c 5.4" })), []);
    assert.deepEqual(chartCodes(chart({ label: "Hypertension", value: "I10", status: "refuted" })), []);
  });
});

describe("pre-checks: boundaries", () => {
  it("age: 18 passes, 17 fails and rules out every prescription, no age is MISSING", () => {
    assert.equal(get(run("fluconazole", [{ label: "Age", value: "18" }]), "age")!.status, "PASS");
    const under = get(run("fluconazole", [{ label: "Age", value: "17 (DOB 2009-02-11)" }]), "age")!;
    assert.equal(under.status, "FAIL");
    assert.ok(precheckBlocks([under], { catalogItemId: "fluconazole", strength: "150 mg" }).length === 1);
    assert.equal(get(run("fluconazole", []), "age")!.status, "MISSING");
  });
  it("age: a fact that also carries a number under 18 neither passes nor fails (the model reads it)", () => {
    assert.equal(get(run("fluconazole", [{ label: "Age", value: "19 (sexually active since 16)" }]), "age"), undefined);
  });
  it("age from the records (date of birth) outranks the chart text; any date of birth under 18 fails", () => {
    const d = digestInhouseRecords(load("pop-1").records, load("pop-1").asOf);
    assert.ok(d.identity.birthDates.some((b) => b.age !== null && b.age < 18));
    const p = get(run("progestin-only-pill", [{ label: "Age", value: "19" }], "new", { digest: d }), "age")!;
    assert.equal(p.status, "FAIL");
    assert.equal(p.basis, "records");
  });
  it("state: Utah passes; another state fails for every product; nothing on the chart is MISSING", () => {
    assert.equal(get(run("uti-treatment", BASE), "state")!.status, "PASS");
    const idaho = get(run("uti-treatment", [{ label: "Location now", value: "Boise, Idaho (temporary work contract)" }]), "state")!;
    assert.equal(idaho.status, "FAIL");
    assert.ok(idaho.rulesOut?.any);
    assert.equal(get(run("uti-treatment", [{ label: "Location now", value: "at home" }]), "state")!.status, "MISSING");
  });
  it("blood pressure for estrogen-containing contraception: 139/89 passes, 140/90 fails, 160/100 is category 4", () => {
    const bp = (value: string, date: string | null = "2026-10-05") => get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value, date }]), "bp");
    assert.equal(bp("139/89")!.status, "PASS");
    assert.match(bp("139/89")!.evidence, /57 days before the consult/);
    assert.equal(bp("140/88")!.status, "FAIL");
    assert.equal(bp("128/90")!.status, "FAIL");
    assert.match(bp("148/96 and 152/98 at home last week")!.evidence, /category 3/);
    assert.match(bp("160/92")!.evidence, /category 4/);
    assert.match(bp("150/100")!.evidence, /category 4/);
  });
  it("blood pressure: older than 12 months is MISSING; no reading is MISSING; both rule out an estrogen method", () => {
    const old = get(run("contraceptive-patch", [...BASE, { label: "BP", value: "118/74 mm[Hg]", date: "2024-06-18T16:12:00Z" }]), "bp")!;
    assert.equal(old.status, "MISSING");
    assert.match(old.evidence, /\d+ days before the consult/);
    const none = get(run("contraceptive-ring", BASE), "bp")!;
    assert.equal(none.status, "MISSING");
    for (const p of [old, none]) {
      assert.equal(precheckBlocks([p], { catalogItemId: "combined-oral-contraceptive" }).length, 1);
      assert.equal(precheckBlocks([p], { catalogItemId: "progestin-only-pill" }).length, 0);
    }
  });
  it("blood pressure: an undated high reading fails even when a dated normal one exists; an undated normal one never passes", () => {
    const mixed = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76", date: "2026-09-01" }, { label: "Blood pressure", value: "148/96 at home last week" }]), "bp")!;
    assert.equal(mixed.status, "FAIL");
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76" }]), "bp"), undefined);
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76", date: "2026-09-01" }, { label: "Blood pressure", value: "120/80 sometime" }]), "bp"), undefined);
  });
  it("blood pressure: the newest dated reading decides; a superseded high reading marked old does not", () => {
    const now = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "152/98", date: "2026-03-01", status: "old (rechecked)" }, { label: "Blood pressure", value: "122/78", date: "2026-11-10" }]), "bp")!;
    assert.equal(now.status, "PASS");
    const worse = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "122/78", date: "2026-03-01" }, { label: "Blood pressure", value: "152/98", date: "2026-11-10" }]), "bp")!;
    assert.equal(worse.status, "FAIL");
  });
  it("blood pressure is not checked for products without a guideline limit; sildenafil uses its label band", () => {
    assert.equal(get(run("fluconazole", [...BASE, { label: "Blood pressure", value: "170/110", date: "2026-11-10" }]), "bp"), undefined);
    assert.equal(get(run("sildenafil", [...BASE, { label: "Blood pressure", value: "88/48", date: "2026-11-10" }]), "bp")!.status, "FAIL");
    assert.equal(get(run("sildenafil", [...BASE, { label: "Blood pressure", value: "172/96", date: "2026-11-10" }]), "bp")!.status, "FAIL");
    assert.equal(get(run("sildenafil", [...BASE, { label: "Blood pressure", value: "170/110", date: "2026-11-10" }]), "bp")!.status, "PASS");
    assert.equal(get(run("sildenafil", BASE), "bp"), undefined);
  });
  it("BMI for a new weight-management start: under 27 fails, 30 passes, 27-29.9 needs a coded weight-related condition", () => {
    const bmi = (facts: F[], kind: "new" | "refill" = "new") => get(run("wegovy", [...BASE, ...facts], kind), "bmi");
    assert.equal(bmi([{ label: "BMI", value: "26.9" }])!.status, "FAIL");
    assert.equal(bmi([{ label: "BMI", value: "30.0" }])!.status, "PASS");
    assert.equal(bmi([{ label: "BMI", value: "27.0" }])!.status, "MISSING");
    assert.match(bmi([{ label: "BMI", value: "29.9" }])!.evidence, /27-29\.9 band/);
    const withDx = bmi([{ label: "BMI", value: "28.4" }, { label: "Comorbidity", value: "hypertension", source: "epic Condition I10" }])!;
    assert.equal(withDx.status, "PASS");
    assert.match(withDx.evidence, /hypertension/);
    assert.equal(bmi([{ label: "BMI", value: "28.4" }, { label: "Hypertension", value: "I10", status: "refuted" }])!.status, "MISSING");
    assert.equal(bmi([{ label: "Weight", value: "186 lb" }, { label: "Height", value: "64 in" }])!.status, "PASS");
    assert.equal(bmi([{ label: "Weight", value: "186 lb" }])!.status, "MISSING");
    assert.equal(bmi([])!.status, "MISSING");
    assert.equal(bmi([{ label: "BMI", value: "24" }], "refill"), undefined, "the BMI threshold is for new starts only");
    assert.equal(precheckBlocks([bmi([{ label: "BMI", value: "26.9" }])!], { catalogItemId: "zepbound", strength: "2.5 mg" }).length, 1);
    assert.equal(precheckBlocks([bmi([])!], { catalogItemId: "wegovy", strength: "0.25 mg" }).length, 1, "no BMI: no new GLP-1 prescription");
  });
  it("BMI from typed record fields: the intake's height and weight answers with their unit answers", () => {
    const cs = load("estradiol-4");
    const d = digestInhouseRecords(cs.records, cs.asOf);
    const a = Object.fromEntries(d.request.answers.map((x) => [x.id, x.answer]));
    assert.ok(a.height && a.weight && a.height_unit && a.weight_unit, "this record set has typed height and weight");
    const p = get(run("zepbound", [], "new", { digest: d }), "bmi")!;
    assert.equal(p.basis, "records");
    assert.equal(p.status, "PASS");
    assert.match(p.evidence, /BMI 31\.9 \(intake answers: height 64 in, weight 186 lb\)/);
  });
  it("pregnancy and breastfeeding: a stated yes fails for the products it rules out; a no adds no PASS", () => {
    const yes = run("fluconazole", [...BASE, { label: "Pregnancy", value: "positive home test 5 days ago" }]);
    assert.equal(get(yes, "pregnancy")!.status, "FAIL");
    assert.equal(precheckBlocks(yes, { catalogItemId: "fluconazole", strength: "150 mg" }).length, 1);
    assert.equal(get(run("fluconazole", [...BASE, { label: "Pregnancy", value: "not pregnant; IUD" }]), "pregnancy"), undefined);
    assert.equal(get(run("bv-treatment", [...BASE, { label: "Pregnancy", value: "yes, 12 weeks" }]), "pregnancy"), undefined, "BV is treated in pregnancy: not a hard stop");
    assert.equal(get(run("wegovy", [...BASE, { label: "Breastfeeding", value: "yes" }], "refill"), "breastfeeding")!.status, "FAIL");
  });
  it("allergy: a documented sulfa allergy rules out sulfamethoxazole-trimethoprim and nothing else", () => {
    const p = run("uti-treatment", [...BASE, { label: "Allergy", value: "sulfonamide antibiotics (hives)", status: "active" }]);
    assert.equal(get(p, "allergy-sulfamethoxazole-trimethoprim")!.status, "FAIL");
    assert.equal(precheckBlocks(p, { catalogItemId: "uti-treatment", strength: "sulfamethoxazole-trimethoprim DS 800/160 mg" }).length, 1);
    assert.equal(precheckBlocks(p, { catalogItemId: "uti-treatment", strength: "nitrofurantoin monohydrate/macrocrystals 100 mg" }).length, 0);
    assert.equal(run("uti-treatment", [...BASE, { label: "Allergies", value: "none" }]).filter((x) => x.id.startsWith("allergy")).length, 0);
    assert.equal(run("uti-treatment", [...BASE, { label: "Allergy", value: "penicillin (childhood rash, unconfirmed)" }]).filter((x) => x.id.startsWith("allergy")).length, 0);
    const self = run("fluconazole", [...BASE, { label: "Allergy", value: "Diflucan: swelling" }]);
    assert.equal(precheckBlocks(self, { catalogItemId: "fluconazole", strength: "150 mg" }).length, 1);
  });
  it("allergy rows from the records are read as typed rows; refuted or entered-in-error rows do not count", () => {
    const cs = load("uti-1");
    const d = digestInhouseRecords(cs.records, cs.asOf);
    assert.ok(d.items.some((i) => i.kind === "allergies"));
    const p = get(run("uti-treatment", [], "new", { digest: d }), "allergy-sulfamethoxazole-trimethoprim")!;
    assert.equal(p.status, "FAIL");
    assert.equal(p.basis, "records");
    const refuted = { ...d, items: d.items.map((i) => (i.kind === "allergies" ? { ...i, status: "verification refuted · clinical active" } : i)) };
    assert.equal(get(run("uti-treatment", [], "new", { digest: refuted }), "allergy-sulfamethoxazole-trimethoprim"), undefined);
  });
  it("reference-only products fail the approved-use check and cannot be prescribed", () => {
    for (const id of ["nad-plus", "bpc-157", "tesamorelin", "sermorelin"]) {
      const p = run(id, BASE);
      assert.equal(get(p, "approved-use")!.status, "FAIL", id);
      assert.equal(precheckBlocks(p, { catalogItemId: id }).length, 1, id);
    }
    assert.equal(get(run("sildenafil", BASE), "approved-use"), undefined);
  });
  it("interview items never asked, or asked without a usable answer, are MISSING with the patient's words", () => {
    const checklist = ["physically in Utah right now", "age 18 or older", "current prescription medicines and allergies", "any nitrate use (nitroglycerin)", "blood pressure"];
    const e = (item: number, state: "answered" | "vague" | "asked_no_answer" | "not_asked" | "records", answer = "") => ({ item, state, answer, negative: false });
    const coverage = mergeCoverage({}, [e(1, "answered", "yes"), e(2, "records"), e(3, "answered", "none"), e(4, "not_asked"), e(5, "vague", "normal I think")], 5);
    const p = run("sildenafil", BASE, "new", { coverage, checklist });
    assert.equal(get(p, "item-4")!.status, "MISSING");
    assert.equal(get(p, "item-4")!.evidence, "never asked in the interview");
    assert.match(get(p, "item-5")!.evidence, /asked, no usable answer: "normal I think"/);
    assert.equal(get(p, "item-3"), undefined);
    assert.equal(get(p, "item-1"), undefined);
  });
  it("an empty or ambiguous chart never produces a PASS", () => {
    for (const id of products.map((p) => p.id)) {
      for (const kind of ["new", "refill"] as const) {
        assert.deepEqual(run(id, [], kind).filter((p) => p.status === "PASS"), [], `${id} ${kind}`);
        const vague = run(id, [{ label: "Age", value: "adult" }, { label: "Location now", value: "home" }, { label: "Blood pressure", value: "fine" }, { label: "Weight", value: "about average" }, { label: "Pregnancy", value: "not sure" }, { label: "Allergies", value: "not sure" }], kind);
        assert.deepEqual(vague.filter((p) => p.status === "PASS"), [], `${id} ${kind}`);
      }
    }
  });
  it("conflicting sources: the stricter reading wins (records under 18 vs chart adult; Utah address vs Idaho now)", () => {
    const d = digestInhouseRecords(load("patch-1").records, load("patch-1").asOf);
    const p = run("contraceptive-patch", [{ label: "Location now", value: "Utah" }, { label: "Age", value: "30" }], "refill", { digest: d });
    if (d.location.currentState && d.location.currentState !== "UT") assert.equal(get(p, "state")!.status, "FAIL");
    else assert.equal(get(p, "state")!.status, "PASS"); // the intake did not ask: the chart's location fact is read
  });
  it("date math is done by code once: days before the consult for each date on the chart", () => {
    const lines = dateMath(chart({ label: "Current dose", value: "5 mg weekly; last dose 2026-11-24", date: "2026-11-28" }, { label: "Age", value: "38 (DOB 1987-12-12)" }), AS_OF);
    assert.deepEqual(lines, ["2026-11-28 = 3 days before the consult", "2026-11-24 = 7 days before the consult"]);
    assert.match(dateMath(chart({ label: "Order", value: "x", date: "2026-10-02" }), AS_OF)[0]!, /60 days before the consult \(8 weeks 4 d\)/);
  });
  it("the block the model reads lists each result with its basis", () => {
    const t = precheckText(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "148/96", date: "2026-11-20" }]), ["2026-11-20 = 11 days before the consult"]);
    assert.match(t, /^VERIFIED_PRECHECKS/);
    assert.match(t, /- PASS · age 18 or older — Age: 29 \(DOB 1997-08-09\) \[chart\]/);
    assert.match(t, /- FAIL · blood pressure below 140\/90, measured in the last 12 months — Blood pressure: 148\/96 \(2026-11-20\) — 140-159\/90-99 \(US MEC category 3\) \[chart\]/);
    assert.match(t, /DATE MATH[^]*2026-11-20 = 11 days/);
  });
});

describe("stage B answer: linear schema, criteria mapping, calibrated rules", () => {
  it("the schema asks for the checks first, then the red flags, then the outcome", () => {
    const keys = Object.keys((z.toJSONSchema(ModelOut, { target: "draft-7" }) as { properties: Record<string, unknown> }).properties);
    assert.deepEqual(keys.slice(0, 5), ["criteria_checks", "contraindications_or_red_flags", "outcome", "prescription", "needs"]);
    assert.ok(keys.indexOf("rationale") > keys.indexOf("outcome"));
    const s = z.toJSONSchema(ModelOut, { target: "draft-7" }) as unknown as { properties: { criteria_checks: { items: { properties: { status: { enum: string[] } } } } } };
    assert.deepEqual(s.properties.criteria_checks.items.properties.status.enum, ["met", "unmet", "missing"]);
  });
  it("every one of the 27 products gets its own criteria block and the pre-check block in the prompt", () => {
    for (const p of products) {
      for (const kind of ["new", "refill"] as const) {
        const { system, user } = buildPrompt(input(p.id, chart(...BASE), kind));
        assert.match(system, new RegExp(`PRODUCT CRITERIA — .*, ${kind === "new" ? "new start" : "refill"}:\\nREQUIRED`), p.id);
        assert.match(system, /RED FLAGS \(stated on the chart → this product is ruled out\):\n- /, p.id);
        assert.match(system, /GUIDELINE NOTES:\nSERVICE LIMITS[^]*\n\n[A-Z]/, `${p.id}: has its own guideline pack`);
        assert.ok(user.indexOf("VERIFIED_PRECHECKS") < user.indexOf("CHART:"), p.id);
        assert.ok(system.length < 16_000, `${p.id}: prompt stays compact (${system.length})`);
      }
    }
    assert.match(criteriaText("zepbound", "refill"), /REQUIRED[^]*- the current dose, and whether doses were missed/);
    assert.match(criteriaText("zepbound", "new"), /REQUIRED[^]*- BMI 30 or higher/);
    assert.match(criteriaText("sildenafil", "new"), /RED FLAGS[^]*- any nitrate or riociguat use/);
  });
  it("the decision rules are stated in order: hard safety, missing required data, cautions, eligible", () => {
    const { system } = buildPrompt(input("fluconazole", chart(...BASE)));
    const order = ["HARD SAFETY FIRST", "MISSING REQUIRED DATA", "CAUTION PRESENT", "ELIGIBLE → PRESCRIBE"].map((x) => system.indexOf(x));
    assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1]!)));
    assert.match(system, /silence about a contraindication means it was not found/);
    assert.match(system, /do not second-guess a PASS/);
  });

  type Out = Awaited<ReturnType<Ask>>["value"];
  const answer = (o: Partial<Out>): Out => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "test", keyFacts: [], patientReason: "", counselingPoints: [], ...o });
  const script = (...outs: (Out | Error)[]) => {
    const calls: { system: string; user: string; effort: string }[] = [];
    const ask = (async (system: string, user: string, o: { effort: string }) => {
      calls.push({ system, user, effort: o.effort });
      const out = outs[Math.min(calls.length - 1, outs.length - 1)]!;
      if (out instanceof Error) throw out;
      return { value: out, costUsd: 0.01 };
    }) as unknown as Ask;
    return { ask, calls };
  };
  const coc = { catalogItemId: "combined-oral-contraceptive", strength: "levonorgestrel 0.15 mg / ethinyl estradiol 30 mcg", form: "tablet (28-day pack)", frequency: "once daily", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 };
  const pop = { catalogItemId: "progestin-only-pill", strength: "norethindrone 0.35 mg", form: "tablet", frequency: "once daily", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 };
  const tmp = { catalogItemId: "uti-treatment", strength: "sulfamethoxazole-trimethoprim DS 800/160 mg", form: "tablet", frequency: "twice daily for 3 days", sig: "1 tablet twice daily for 3 days", quantity: 6, daysSupply: 3, refills: 0 };
  const nitro = { catalogItemId: "uti-treatment", strength: "nitrofurantoin monohydrate/macrocrystals 100 mg", form: "capsule", frequency: "twice daily for 5 days", sig: "1 capsule twice daily for 5 days", quantity: 10, daysSupply: 5, refills: 0 };

  it("a combined pill is never issued over a failed blood-pressure pre-check (140-159/90-99 included); a progestin-only pill is not blocked by it", async () => {
    const c = chart(...BASE, { label: "Blood pressure", value: "144/92", date: "2026-11-20" });
    const blocked = await decideFromChart(input("combined-oral-contraceptive", c), script(answer({ outcome: "prescribe", prescription: coc })).ask);
    assert.equal(blocked.decision.outcome, "defer_to_physician");
    assert.equal(blocked.path, "boundary");
    assert.match(blocked.decision.rationale, /pre-check FAIL: blood pressure below 140\/90/);
    const other = await decideFromChart(input("combined-oral-contraceptive", c), script(answer({ outcome: "prescribe", prescription: pop })).ask);
    assert.equal(other.decision.outcome, "prescribe");
  });
  it("a combined pill is never issued with no blood pressure on the chart", async () => {
    const r = await decideFromChart(input("combined-oral-contraceptive", chart(...BASE)), script(answer({ outcome: "prescribe", prescription: coc })).ask);
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.match(r.decision.rationale, /pre-check MISSING/);
  });
  it("an antibiotic the patient is allergic to is never issued; the other option is", async () => {
    const c = chart(...BASE, { label: "Allergy", value: "sulfonamide antibiotics (hives)" }, { label: "Symptoms", value: "dysuria 2 days" });
    assert.equal((await decideFromChart(input("uti-treatment", c), script(answer({ outcome: "prescribe", prescription: tmp })).ask)).decision.outcome, "defer_to_physician");
    assert.equal((await decideFromChart(input("uti-treatment", c), script(answer({ outcome: "prescribe", prescription: nitro })).ask)).decision.outcome, "prescribe");
  });
  it("a reference-only product is never prescribed by the AI", async () => {
    const rx = { catalogItemId: "sermorelin", strength: "compounded", form: "vial", frequency: "nightly", sig: "inject nightly", quantity: 1, daysSupply: 30, refills: 0 };
    const r = await decideFromChart(input("sermorelin", chart(...BASE)), script(answer({ outcome: "prescribe", prescription: rx })).ask);
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.match(r.decision.rationale, /reference only/);
  });
  it("prescribing while its own checks report a required criterion missing is rejected once, with the exact reason", async () => {
    const c = chart(...BASE, { label: "Symptoms", value: "itching, thick white discharge" });
    const flu = { catalogItemId: "fluconazole", strength: "150 mg", form: "tablet", frequency: "single dose", sig: "1 tablet once", quantity: 1, daysSupply: 1, refills: 0 };
    const bad = answer({ outcome: "prescribe", prescription: flu, criteria_checks: [{ criterion: "symptoms that fit a yeast infection", status: "missing", evidence: "" }] });
    const fixed = answer({ outcome: "prescribe", prescription: flu, criteria_checks: [{ criterion: "symptoms that fit a yeast infection", status: "met", evidence: "itching, thick white discharge" }] });
    const s = script(bad, fixed);
    const r = await decideFromChart(input("fluconazole", c), s.ask);
    assert.equal(r.decision.outcome, "prescribe");
    assert.equal(r.path, "retried");
    assert.match(s.calls[1]!.user, /YOUR PREVIOUS ANSWER WAS REJECTED: outcome is prescribe but criteria_checks marks as missing: symptoms that fit a yeast infection/);
    const still = await decideFromChart(input("fluconazole", c), script(bad).ask);
    assert.equal(still.decision.outcome, "defer_to_physician");
  });
  it("unmet criteria for the requested product do not stop a safe alternative; needs_more with missing criteria is accepted as is", async () => {
    const c = chart(...BASE, { label: "Blood pressure", value: "118/76", date: "2026-11-20" }, { label: "Smoking", value: "10 cigarettes a day" });
    const alt = answer({ outcome: "prescribe", prescription: pop, criteria_checks: [{ criterion: "no smoking at 35+", status: "unmet", evidence: "10 cigarettes a day" }], contraindications_or_red_flags: [{ flag: "age 35 or older and smokes", present: true, evidence: "10 cigarettes a day" }] });
    assert.equal((await decideFromChart(input("combined-oral-contraceptive", c), script(alt).ask)).decision.outcome, "prescribe");
    const nm = answer({ outcome: "needs_more", needs: ["labs"], criteria_checks: [{ criterion: "eGFR", status: "missing", evidence: "" }] });
    const r = await decideFromChart(input("metformin", chart(...BASE)), script(nm).ask);
    assert.equal(r.decision.outcome, "needs_more");
    assert.equal(r.path, "model");
  });
  it("the response contract is unchanged: the decision carries only the contract's fields", async () => {
    const r = await decideFromChart(input("metformin", chart(...BASE)), script(answer({ outcome: "needs_more", needs: ["labs"], criteria_checks: [{ criterion: "eGFR", status: "missing", evidence: "" }], contraindications_or_red_flags: [{ flag: "none", present: false, evidence: "" }] })).ask);
    assert.deepEqual(Object.keys(r.decision).sort(), ["confidence", "needs", "outcome", "prescription", "rationale"]);
    assert.deepEqual(Object.keys(r).sort(), ["costUsd", "counselingPoints", "decision", "notes", "path", "patientReason"]);
  });
  it("the low-effort rescue reads the same criteria and pre-check blocks as the medium call", async () => {
    const { MaxTokensError } = await import("../src/llm.ts");
    const s = script(new MaxTokensError("ran out"), answer({ outcome: "needs_more", needs: ["labs"] }));
    const r = await decideFromChart(input("metformin", chart(...BASE)), s.ask);
    assert.equal(r.decision.outcome, "needs_more");
    assert.deepEqual(s.calls.map((c) => c.effort), ["medium", "low"]);
    assert.equal(s.calls[0]!.system, s.calls[1]!.system);
    assert.equal(s.calls[0]!.user, s.calls[1]!.user);
    assert.match(s.calls[1]!.user, /VERIFIED_PRECHECKS/);
    assert.match(s.calls[1]!.system, /PRODUCT CRITERIA/);
  });
  it("a full consult hands Stage B its typed records and interview scorecard", async () => {
    const cs = load("pop-1");
    const d = digestInhouseRecords(cs.records, cs.asOf);
    const s = script(answer({ outcome: "decline" }));
    await decideFromChart({ asOf: cs.asOf, timeZone: cs.timeZone, request: cs.request, chart: chart({ label: "Age", value: "19" }) }, s.ask, { context: { digest: d, coverage: {}, checklist: ["physically in Utah right now", "age 18 or older", "pregnancy"] } });
    assert.match(s.calls[0]!.user, /- FAIL · age 18 or older — .*gives age 17.*\[records\]/);
    assert.match(s.calls[0]!.user, /- MISSING · pregnancy — never asked in the interview \[interview\]/);
  });
});

describe("pre-checks in a full consult: the interview scorecard and the chart work together", () => {
  const e = (item: number, state: "answered" | "vague" | "asked_no_answer" | "not_asked" | "records", answer = "") => ({ item, state, answer, negative: false });
  const checklist = ["physically in Utah right now", "age 18 or older", "current dose, last dose taken and any missed weeks"];
  it("an item the interview settled is not reported MISSING just because the chart labels it differently", () => {
    const coverage = mergeCoverage({}, [e(1, "answered", "Yes, at home in American Fork, Utah"), e(2, "records"), e(3, "answered", "1 mg, none missed")], 3);
    const p = run("wegovy", [{ label: "Where the patient is today", value: "American Fork, Utah" }, { label: "Patient age", value: "44" }], "refill", { coverage, checklist });
    assert.deepEqual(p.filter((x) => x.status === "MISSING"), []);
    assert.deepEqual(p.filter((x) => x.status === "PASS"), [], "and code still does not claim a PASS it cannot verify");
  });
  it("without the interview (decision-only endpoint) the same chart is reported MISSING", () => {
    const p = run("wegovy", [{ label: "Where the patient is today", value: "American Fork, Utah" }], "refill");
    assert.equal(get(p, "state")!.status, "MISSING");
  });
  it("an item nobody asked stays MISSING even when the chart cannot be read for it", () => {
    const coverage = mergeCoverage({}, [e(1, "not_asked"), e(2, "records"), e(3, "vague", "started the box later")], 3);
    const p = run("wegovy", [], "refill", { coverage, checklist });
    assert.equal(get(p, "state")!.status, "MISSING");
    assert.equal(get(p, "item-1"), undefined, "reported once, not twice");
    assert.match(get(p, "item-3")!.evidence, /asked, no usable answer: "started the box later"/);
    assert.equal(get(p, "item-3")!.basis, "interview");
  });
  it("the prompt tells the model to check an [interview] line against the chart before calling it missing", () => {
    const { system } = buildPrompt(input("wegovy", chart(...BASE), "refill"));
    assert.match(system, /marked \[records\] or \[chart\] copy its result/);
    assert.match(system, /marked \[interview\] says the interview did not settle that item: if a current chart fact states it[^.]*use that fact/);
  });
});
