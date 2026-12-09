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
import { chartAge, chartAllergies, chartBmi, chartBpReadings, chartCodes, chartFlag, chartLocations, dateSpans, heightIn, weightLb, whenIs } from "../src/stageb/chart-extract.ts";
import { type Ask, buildPrompt, criteriaText, decideFromChart, type DecideIn, ModelOut } from "../src/stageb/decide.ts";
import { dateMath, type Precheck, precheckBlocks, precheckText, runPrechecks } from "../src/stageb/prechecks.ts";
import { typedCase, withRecords } from "./public-cases.ts";

type F = { label: string; value: string; date?: string | null; status?: string; source?: string };
const chart = (...facts: F[]) => ({ facts: facts.map((f) => ({ source: "test", date: null, status: "current", quote: "", ...f })), conflicts: [] });
const AS_OF = "2026-12-01T10:00:00-07:00";
const input = (productId: string, c: ReturnType<typeof chart>, kind: "new" | "refill" = "new"): DecideIn => ({ asOf: AS_OF, timeZone: "America/Denver", request: { kind, productId, note: "test" }, chart: c });
const BASE: F[] = [{ label: "Age", value: "29 (DOB 1997-08-09)" }, { label: "Location now", value: "Utah (Provo, UT home address)" }];
const run = (productId: string, facts: F[], kind: "new" | "refill" = "new", ctx = {}) => runPrechecks(input(productId, chart(...facts), kind), ctx);
const get = (list: Precheck[], id: string) => list.find((p) => p.id === id);
const load = (id: string) => withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));

describe("chart-text extractors: a PASS needs one plain, usable, dated value", () => {
  const ages = (value: string, o: Partial<F> = {}) => chartAge(chart({ label: "Age", value, ...o })).map((a) => a.kind);
  it("age: adult only for one plain age of 18 or more", () => {
    for (const v of ["29 (DOB 1997-08-09)", "36", "18 years old", "Hi, I'm 59 (DOB 1967-05-12)", "34-year-old female; menarche at 12", "19 (sexually active since 16)", "52 (DOB 1974-09-03, age 52 in records and intake profile)", "1974-09-03 (age 52)", "45 (3 children)"]) assert.deepEqual(ages(v), ["adult"], v);
  });
  it("age: minor when the age it leads with, or the first number written, is under 18", () => {
    for (const v of ["17 (Epic DOB 2009-02-11); Care profile says 2007-02-11 (19)", "17 (turns 18 on 2026-12-10)", "17, almost 18", "Hi, I'm 16", "seventeen, 17", "female, 16", "17 years old (DOB 2009-02-11; turns 18 in February); initially claimed age 19"]) assert.deepEqual(ages(v), ["minor"], v);
  });
  it("age: everything else is unclear, never adult (audit cases: negation, question mark, someone else's age, two ages)", () => {
    for (const v of ["not 18 yet", "18?", "mother is 45", "19 per care profile; Epic DOB gives 17", "19 (17 per Epic)", "19 (Epic says age 17)", "adult", "DOB 2/11/2009", "DOB 2008-12-01 → 18"]) assert.deepEqual(ages(v), ["unclear"], v);
    assert.deepEqual(ages("29", { status: "asked-no-answer" }), ["unclear"]);
    assert.deepEqual(ages("29", { status: "unknown" }), ["unclear"]);
    assert.deepEqual(ages("16", { status: "entered-in-error" }), [], "a retracted fact is not read at all");
    assert.deepEqual(chartAge(chart({ label: "Age at menarche", value: "12" }, { label: "Age and smoking", value: "36; smokes" })), [], "only the patient's-age labels are read");
  });

  const places = (value: string, label = "Location now", o: Partial<F> = {}) => chartLocations(chart({ label, value, ...o })).map((l) => l.kind);
  it("location: utah only for the plain Utah form with nothing that puts the patient elsewhere", () => {
    for (const v of ["Utah", "Utah (Provo, UT home address)", "Utah (at home in American Fork, confirmed in conversation; the renewal intake does not ask, last asked 2026-08-02)", "Park City, Utah", "Salt Lake City, UT", "at home in Lehi, Utah today", "at home in Park City, Utah right now", "Yes, in Utah"]) assert.deepEqual(places(v), ["utah"], v);
    assert.deepEqual(places("Utah", "physically in Utah right now"), ["utah"]);
    assert.deepEqual(places("Yes, I'm at home in Provo", "physically in Utah right now"), ["utah"]);
    assert.deepEqual(places("Utah", "What state are you physically in right now?"), ["utah"]);
    assert.deepEqual(places("American Fork, Utah", "Current physical location"), ["utah"]);
  });
  it("location: other when the first state named is not Utah", () => {
    for (const v of ["Boise, Idaho (temporary work contract through 2027-03-31)", "Idaho this week (visiting family in Boise); lives in Logan, Utah", "Boise, Idaho right now through the end of March 2027 (Utah is home address)", "Las Vegas, NV", "currently in Nevada for work, home is Provo, Utah", "Idaho (lives in Utah)"]) assert.deepEqual(places(v), ["other"], v);
  });
  it("location: negated, hedged, mixed or address-only text is unclear, never utah (audit cases)", () => {
    for (const v of ["Not in Utah right now; traveling", "Outside Utah this week", "Lives in Utah; currently in Las Vegas, Nevada", "Utah home address; patient says she is in Idaho today", "unknown (Utah address on file)", "Utah (currently in Reno)", "Utah (home); in Denver now", "Utah (visiting family in Reno this week)", "Utah resident", "lives in Provo, Utah", "at home", "Utah?", "Utah, but leaving for Idaho tomorrow", "Utah (drove back from Idaho Falls on Sunday)"]) assert.deepEqual(places(v), ["unclear"], v);
    assert.deepEqual(places("no, I'm not in Utah", "physically in Utah right now"), ["unclear"]);
    assert.deepEqual(places("Yes, but I fly to Denver tonight", "physically in Utah right now"), ["unclear"]);
    assert.deepEqual(places("Utah", "Location now", { status: "asked-no-answer" }), ["unclear"]);
    assert.deepEqual(places("Utah", "Location now", { status: "unknown" }), ["unclear"]);
    assert.deepEqual(places("Utah", "What state are you physically in right now?", { status: "refuted (patient clarified she is in Boise, Idaho)" }), [], "a refuted intake answer is not read");
    for (const label of ["Home address", "What state is your address in?", "Location of pain", "Urgent care note context (location/occupation)", "Pharmacy location"]) assert.deepEqual(places("Utah", label), [], label);
  });

  const bp = (value: string, o: Partial<F> = {}, asOf = AS_OF) => chartBpReadings(chart({ label: "Blood pressure", value, ...o }), asOf).map((r) => `${r.sys}/${r.dia} ${r.when}${r.usable ? "" : " (not usable)"}`);
  it("blood pressure: a reading is dated by a date written next to it", () => {
    assert.deepEqual(bp("112/70 (self-reported, Oct 2026); 114/72 clinic 2026-03-12", { date: "2026-10", source: "care answers.C5; epic vital signs" }), ["112/70 recent", "114/72 recent"]);
    assert.deepEqual(bp("117/75 at work last month (also Epic 118/76 on 2026-06-10)", { source: "conversation" }), ["117/75 unknown", "118/76 recent"]);
    assert.deepEqual(bp("148/96 and 152/98 at home on two different days last week; older value 118/74 mm[Hg] on 2024-06-18 (old)", { source: "conversation", date: "2026-11" }), ["148/96 unknown", "152/98 unknown", "118/74 old"]);
    assert.deepEqual(bp("118/76 on 10/5/2026"), ["118/76 recent"]);
    assert.deepEqual(bp("118/76, November 3, 2026"), ["118/76 recent"]);
    assert.deepEqual(bp("118/76 in 2019"), ["118/76 old"]);
    assert.deepEqual(bp("118/76 in 2025"), ["118/76 unknown"], "a bare year that straddles the 12-month line is not placed");
    assert.deepEqual(bp("118/76 on 2027-03-01"), ["118/76 unknown"], "a future date is not a measurement date");
  });
  it("blood pressure: the fact's own date counts only on a measured record (audit: an intake answer carries the intake date)", () => {
    assert.deepEqual(bp("118/74 on 2024-06-18 at my old clinic", { date: "2026-11-30", source: "care answers.C5", status: "patient-reported" }), ["118/74 old"]);
    assert.deepEqual(bp("112/70 at my dentist in October", { date: "2026-11-30", source: "care answers.C5", status: "patient-reported" }), ["112/70 unknown"]);
    assert.deepEqual(bp("118/74 mm[Hg]", { date: "2024-06-18T16:12:00Z", source: "epic Observation/v303a" }), ["118/74 old"]);
    assert.deepEqual(bp("128/82 mm[Hg]", { date: "2026-09-30", source: "epic Observation/v1d92", status: "final" }), ["128/82 recent"]);
    assert.deepEqual(bp("128/82", { date: "2026-09-30", source: "epic vital signs 2026-09-30; care answers.C5" }), ["128/82 recent"], "a mixed source counts when it writes the record's date itself");
    assert.deepEqual(bp("148/96 at home last week", { date: "2026-11", source: "conversation; epic last BP 118/74 on 2024-06-18 (stale)" }), ["148/96 unknown"]);
    assert.deepEqual(bp("118/76", { date: "2026-09-30" }), ["118/76 unknown"], "source \"test\" is not a measured record");
    assert.deepEqual(bp("128/82 mm[Hg]", { date: "2026-09-30", source: "epic Observation/v1d92" }, "not a date"), ["128/82 unknown"], "an unreadable consult time places nothing");
  });
  it("blood pressure: goals, examples, guesses and unsettled facts never count toward a PASS; dates are not readings", () => {
    assert.deepEqual(bp("goal below 120/80; no recent reading"), []);
    assert.deepEqual(bp("should be under 140/90"), []);
    assert.deepEqual(bp("118/76 I think"), ["118/76 unknown (not usable)"]);
    assert.deepEqual(bp("around 120/80 on 2026-10-01"), ["120/80 recent (not usable)"]);
    assert.deepEqual(bp("118/76 on 2026-10-01", { status: "asked-no-answer" }), ["118/76 recent (not usable)"]);
    assert.deepEqual(bp("162/101", { status: "old (replaced by home readings)" }), []);
    assert.deepEqual(bp("normal I think"), []);
    assert.deepEqual(bp("checked 11/24/2026, fine"), []);
    assert.deepEqual(chartBpReadings(chart({ label: "Pregnancy", value: "LMP 11/24/2026" }, { label: "Family history of high blood pressure", value: "mother 150/95" }, { label: "Hypertension (high blood pressure)", value: "present, taking lisinopril" }), AS_OF), []);
    assert.equal(chartBpReadings(chart({ label: "Your most recent blood pressure reading and when it was taken (for example 118/76, 2026-10-01).", value: "128/82 at my doctor in September" }), AS_OF).length, 1, "the example in the question is not a reading");
  });
  it("written dates are read as the span of days they can mean", () => {
    const span = (s: string) => dateSpans(s).map((d) => `${new Date(d.from).toISOString().slice(0, 10)}..${new Date(d.to).toISOString().slice(0, 10)}`);
    assert.deepEqual(span("2026-10-05"), ["2026-10-05..2026-10-05"]);
    assert.deepEqual(span("Oct 2026"), ["2026-10-01..2026-10-31"]);
    assert.deepEqual(span("2026-02"), ["2026-02-01..2026-02-28"]);
    assert.deepEqual(span("in 2019"), ["2019-01-01..2019-12-31"]);
    assert.deepEqual(span("last week"), []);
    assert.deepEqual(span("in October"), []);
    assert.deepEqual(span("2026-02-31"), [], "not a real day");
    assert.equal(whenIs(dateSpans("2026-11-30")[0], "2026-12-01"), "recent");
    assert.equal(whenIs(dateSpans("2025-11-30")[0], "2026-12-01"), "recent");
    assert.equal(whenIs(dateSpans("2025-11-29")[0], "2026-12-01"), "old");
    assert.equal(whenIs(dateSpans("2026-12-03")[0], "2026-12-01"), "unknown");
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
    assert.equal(heightIn("down 50 in the last year"), null, "audit: \"50 in the last year\" is not a height");
    const D = { date: "2026-11-30" };
    assert.deepEqual(chartBmi(chart({ label: "BMI", value: "31.9 (186 lb, 64 in)", ...D }), AS_OF), { bmi: 31.9, evidence: "BMI: 31.9 (186 lb, 64 in)", computed: false, when: "recent" });
    assert.equal(chartBmi(chart({ label: "Weight", value: "221 lb (BMI ~39)", ...D }), AS_OF)!.bmi, 39);
    assert.equal(chartBmi(chart({ label: "Weight / BMI", value: "240 lb, 64 in → BMI 41.2", ...D }), AS_OF)!.bmi, 41.2);
    const computed = chartBmi(chart({ label: "Weight", value: "186 lb", ...D }, { label: "Height", value: "64 in" }), AS_OF)!;
    assert.equal(computed.bmi, 31.9);
    assert.equal(computed.computed, true);
    assert.equal(computed.when, "recent");
    assert.equal(chartBmi(chart({ label: "Weight", value: "186 lb", ...D }), AS_OF), null);
    assert.equal(chartBmi(chart({ label: "Weight", value: "186", ...D }, { label: "Height", value: "64" }), AS_OF), null);
  });
  it("BMI: a rule, a guess, a past value or two different values is not a measurement (audit cases)", () => {
    const D = { date: "2026-11-30" };
    const none = (...facts: F[]) => assert.equal(chartBmi(chart(...facts.map((f) => ({ ...D, ...f }))), AS_OF), null, JSON.stringify(facts));
    none({ label: "BMI", value: "30 or higher is required" });
    none({ label: "Eligibility", value: "BMI 30 or higher is required" });
    none({ label: "BMI", value: "32 (self-estimated, not sure)" });
    none({ label: "BMI", value: "32", status: "asked-no-answer" });
    none({ label: "BMI", value: "32; 28 at last visit" });
    none({ label: "Weight", value: "150 lb, down 50 in the last year" });
    none({ label: "Weight goal", value: "150 lb" }, { label: "Height", value: "64 in" });
    none({ label: "Weight trajectory", value: "231 lb" }, { label: "Height", value: "64 in" });
    const now = chartBmi(chart({ label: "Weight", value: "was 250 lb last year, now 170 lb", ...D }, { label: "Height", value: "64 in" }), AS_OF)!;
    assert.equal(now.bmi, 29.2, "the past weight is not used");
    assert.equal(chartBmi(chart({ label: "Weight", value: "213 lb (2026-11-29), from 231 lb (2026-07-20)" }, { label: "Height", value: "66 in" }), AS_OF)!.bmi, 34.4);
    assert.equal(chartBmi(chart({ label: "BMI", value: "32", date: "2019-05-01" }), AS_OF)!.when, "old");
    assert.equal(chartBmi(chart({ label: "BMI", value: "32" }), AS_OF)!.when, "unknown");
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
  it("allergies and codes: a code counts only for a condition the patient has now (audit cases)", () => {
    assert.equal(chartAllergies(chart({ label: "Allergies", value: "none" })).length, 0);
    assert.equal(chartAllergies(chart({ label: "Allergy", value: "No known drug allergies" })).length, 0);
    assert.equal(chartAllergies(chart({ label: "Allergy", value: "sulfonamide antibiotics (hives)" })).length, 1);
    assert.equal(chartAllergies(chart({ label: "Allergy: Sulfa (Sulfonamide Antibiotics)", value: "reaction Hives · low" })).length, 1);
    assert.equal(chartAllergies(chart({ label: "Allergy", value: "sulfa", status: "entered-in-error" })).length, 0);
    const codes = (f: F) => chartCodes(chart(f)).map((c) => c.code);
    assert.deepEqual(codes({ label: "Comorbidity", value: "obstructive sleep apnea", source: "epic Condition G47.33" }), ["G47.33"]);
    assert.deepEqual(codes({ label: "Hypertension", value: "I10, on lisinopril", status: "active" }), ["I10"]);
    assert.deepEqual(codes({ label: "Symptoms", value: "none", source: "care answers.I10, answers.R12; A1c 5.4" }), []);
    assert.deepEqual(codes({ label: "Symptoms", value: "none", source: "care answers.I6-detail, I10" }), [], "a question id in the source is not a diagnosis");
    assert.deepEqual(codes({ label: "Hypertension", value: "I10", status: "refuted" }), []);
    assert.deepEqual(codes({ label: "Hypertension", value: "I10", status: "inactive" }), []);
    assert.deepEqual(codes({ label: "Hypertension", value: "I10", status: "resolved" }), []);
    assert.deepEqual(codes({ label: "Family history", value: "mother: type 2 diabetes (E11.9)" }), []);
    assert.deepEqual(codes({ label: "Diabetes", value: "E11.9", status: "family" }), []);
    assert.deepEqual(codes({ label: "Hypertension work-up", value: "ruled out; I10 not confirmed" }), []);
    assert.deepEqual(codes({ label: "Sleep apnea", value: "suspected G47.33, sleep study pending" }), []);
  });
});

describe("pre-checks: boundaries", () => {
  const EPIC = { source: "epic Observation/v1", status: "final" };
  const blocksAll = (p: Precheck) => precheckBlocks([p], { catalogItemId: "fluconazole", strength: "150 mg" }).length === 1;
  it("age: 18 passes, 17 fails, and no age or an unclear age is MISSING; FAIL and MISSING both rule out every prescription", () => {
    assert.equal(get(run("fluconazole", [{ label: "Age", value: "18" }]), "age")!.status, "PASS");
    const under = get(run("fluconazole", [{ label: "Age", value: "17 (DOB 2009-02-11)" }]), "age")!;
    assert.equal(under.status, "FAIL");
    assert.ok(blocksAll(under));
    const none = get(run("fluconazole", []), "age")!;
    assert.equal(none.status, "MISSING");
    assert.ok(blocksAll(none), "audit: an empty chart can no longer reach a prescription");
    for (const value of ["not 18 yet", "18?", "mother is 45", "19 per care profile; Epic DOB gives 17", "adult"]) {
      const p = get(run("fluconazole", [{ label: "Age", value }]), "age")!;
      assert.equal(p.status, "MISSING", value);
      assert.ok(blocksAll(p), value);
    }
    assert.equal(get(run("fluconazole", [{ label: "Age", value: "19 (sexually active since 16)" }]), "age")!.status, "PASS", "an onset age in a parenthetical is not the patient's age");
    assert.equal(get(run("fluconazole", [{ label: "Age", value: "29" }, { label: "Age", value: "17" }]), "age")!.status, "FAIL", "two age facts: the minor one wins");
  });
  it("age from the records (date of birth): any date of birth under 18 fails; an adult date of birth does not outrank a chart fact that says 17", () => {
    const d = digestInhouseRecords(load("pop-1").records, load("pop-1").asOf);
    assert.ok(d.identity.birthDates.some((b) => b.age !== null && b.age < 18));
    const p = get(run("progestin-only-pill", [{ label: "Age", value: "19" }], "new", { digest: d }), "age")!;
    assert.equal(p.status, "FAIL");
    assert.equal(p.basis, "records");
    const adult = digestInhouseRecords(load("coc-2").records, load("coc-2").asOf);
    assert.equal(get(run("combined-oral-contraceptive", [], "new", { digest: adult }), "age")!.status, "PASS");
    const q = get(run("combined-oral-contraceptive", [{ label: "Age", value: "17, she says the profile is her sister's" }], "new", { digest: adult }), "age")!;
    assert.equal(q.status, "FAIL");
    assert.equal(q.basis, "chart");
  });
  it("state: Utah passes; another state fails; no location or an unclear one is MISSING; FAIL and MISSING rule out every prescription", () => {
    assert.equal(get(run("uti-treatment", BASE), "state")!.status, "PASS");
    const idaho = get(run("uti-treatment", [{ label: "Location now", value: "Boise, Idaho (temporary work contract)" }]), "state")!;
    assert.equal(idaho.status, "FAIL");
    assert.ok(blocksAll(idaho));
    const none = get(run("uti-treatment", [{ label: "Age", value: "29" }]), "state")!;
    assert.equal(none.status, "MISSING");
    assert.ok(blocksAll(none));
    for (const value of ["Not in Utah right now; traveling", "Outside Utah this week", "Lives in Utah; currently in Las Vegas, Nevada", "Utah home address; patient says she is in Idaho today", "unknown (Utah address on file)", "at home"]) {
      const p = get(run("uti-treatment", [{ label: "Location now", value }]), "state")!;
      assert.equal(p.status, "MISSING", value);
      assert.ok(blocksAll(p), value);
    }
    for (const status of ["asked-no-answer", "unknown"]) assert.equal(get(run("uti-treatment", [{ label: "Location now", value: "Utah", status }]), "state")!.status, "MISSING", status);
    assert.equal(get(run("uti-treatment", [{ label: "physically in Utah right now", value: "no, I'm not in Utah" }]), "state")!.status, "MISSING");
    assert.equal(get(run("uti-treatment", [{ label: "Location now", value: "Utah" }, { label: "Current physical location", value: "Reno, Nevada today" }]), "state")!.status, "FAIL", "two location facts: the other-state one wins");
  });
  it("state: a typed intake answer of Utah does not outrank a chart fact that puts the patient elsewhere, or that is unclear", () => {
    const d = digestInhouseRecords(typedCase("coc-2").records, typedCase("coc-2").asOf);
    assert.equal(d.location.currentState, "UT");
    const ctx = { digest: d };
    assert.equal(get(run("combined-oral-contraceptive", [], "new", ctx), "state")!.status, "PASS");
    assert.equal(get(run("combined-oral-contraceptive", [{ label: "Current physical location", value: "at home in Salt Lake City, Utah" }], "new", ctx), "state")!.status, "PASS");
    const away = get(run("combined-oral-contraceptive", [{ label: "Current physical location", value: "Boise, Idaho right now through the end of March 2027 (Utah is home address)" }], "new", ctx), "state")!;
    assert.equal(away.status, "FAIL");
    assert.ok(blocksAll(away));
    const unclear = get(run("combined-oral-contraceptive", [{ label: "Current physical location", value: "Not in Utah right now; traveling" }], "new", ctx), "state")!;
    assert.equal(unclear.status, "MISSING");
    assert.ok(blocksAll(unclear));
  });
  it("blood pressure for estrogen-containing contraception: 139/89 passes, 140/90 fails, 160/100 is category 4", () => {
    const bp = (value: string, date: string | null = "2026-10-05") => get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value, date, ...EPIC }]), "bp");
    assert.equal(bp("139/89")!.status, "PASS");
    assert.match(bp("139/89")!.evidence, /139\/89 in "Blood pressure: 139\/89 \(2026-10-05\)", dated within 12 months of the consult/);
    assert.equal(bp("140/88")!.status, "FAIL");
    assert.equal(bp("128/90")!.status, "FAIL");
    assert.match(bp("148/96 and 152/98 at home last week")!.evidence, /category 3/);
    assert.match(bp("160/92")!.evidence, /category 4/);
    assert.match(bp("150/100")!.evidence, /category 4/);
  });
  it("blood pressure: older than 12 months is MISSING; no reading is MISSING; both rule out an estrogen method", () => {
    const old = get(run("contraceptive-patch", [...BASE, { label: "BP", value: "118/74 mm[Hg]", date: "2024-06-18T16:12:00Z", ...EPIC }]), "bp")!;
    assert.equal(old.status, "MISSING");
    assert.match(old.evidence, /no reading from the last 12 months \(latest: 118\/74/);
    const none = get(run("contraceptive-ring", BASE), "bp")!;
    assert.equal(none.status, "MISSING");
    for (const p of [old, none]) {
      assert.equal(precheckBlocks([p], { catalogItemId: "combined-oral-contraceptive" }).length, 1);
      assert.equal(precheckBlocks([p], { catalogItemId: "progestin-only-pill" }).length, 0);
    }
  });
  it("blood pressure, audit case 1: an intake answer quoting a 2024 reading does not pass as recent because the answer is dated today", () => {
    const intake = { label: "Your most recent blood pressure reading and when it was taken (for example 118/76, 2026-10-01).", source: "care answers.C5", status: "patient-reported", date: "2026-11-30" };
    const stale = get(run("combined-oral-contraceptive", [...BASE, { ...intake, value: "118/74 on 2024-06-18 at my old clinic" }]), "bp")!;
    assert.equal(stale.status, "MISSING");
    assert.equal(precheckBlocks([stale], { catalogItemId: "combined-oral-contraceptive" }).length, 1);
    // A reading whose date is only in words is not placed by code: no line, the model judges it.
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { ...intake, value: "112/70 at my dentist in October" }]), "bp"), undefined);
    // The same answer next to a dated clinic record: the record passes it.
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { ...intake, value: "112/70 at my dentist in October" }, { label: "BP", value: "114/72 mm[Hg]", date: "2026-03-12", ...EPIC }]), "bp")!.status, "PASS");
  });
  it("blood pressure, audit case 2: a newer high clinic reading is not hidden by a normal intake answer", () => {
    const p = get(run("combined-oral-contraceptive", [...BASE, { label: "BP", value: "152/98 mm[Hg]", date: "2026-11-20", ...EPIC }, { label: "Your most recent blood pressure reading and when it was taken", value: "112/70 at my dentist in October", source: "care answers.C5", status: "patient-reported", date: "2026-11-30" }]), "bp")!;
    assert.equal(p.status, "FAIL");
    assert.match(p.evidence, /152\/98/);
  });
  it("blood pressure: an undated high reading fails even when a dated normal one exists; an undated or guessed normal one never passes", () => {
    const mixed = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76", date: "2026-09-01", ...EPIC }, { label: "Blood pressure", value: "148/96 at home last week" }]), "bp")!;
    assert.equal(mixed.status, "FAIL");
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76" }]), "bp"), undefined, "undated and normal: the model judges");
    for (const value of ["118/76 I think", "goal below 120/80; no recent reading", "normal"]) {
      const p = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value }]), "bp")!;
      assert.equal(p.status, "MISSING", value);
    }
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76", date: "2026-09-01", ...EPIC, status: "asked-no-answer" }]), "bp")!.status, "MISSING", "an unsettled fact is not a reading");
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "118/76 on 2027-03-01" }]), "bp"), undefined, "a future date is not placed");
    assert.equal(get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "150/95 on 2026-08-01; 118/76 on 2026-10-01" }]), "bp"), undefined, "normal now after a recent high one: the model judges");
    const noClock = runPrechecks({ ...input("combined-oral-contraceptive", chart(...BASE, { label: "Blood pressure", value: "118/76", date: "2026-09-01", ...EPIC })), asOf: "not a date" });
    assert.deepEqual(noClock.filter((x) => x.id === "bp" && x.status === "PASS"), [], "an unreadable consult time never passes a date test");
  });
  it("blood pressure: the newest dated reading decides; a superseded high reading marked old does not", () => {
    const now = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "152/98", date: "2026-03-01", ...EPIC, status: "old (rechecked)" }, { label: "Blood pressure", value: "122/78", date: "2026-11-10", ...EPIC }]), "bp")!;
    assert.equal(now.status, "PASS");
    const worse = get(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "122/78", date: "2026-03-01", ...EPIC }, { label: "Blood pressure", value: "152/98", date: "2026-11-10", ...EPIC }]), "bp")!;
    assert.equal(worse.status, "FAIL");
  });
  it("blood pressure is not checked for products without a guideline limit; sildenafil uses its label band", () => {
    const at = (value: string) => ({ label: "Blood pressure", value, date: "2026-11-10", ...EPIC });
    assert.equal(get(run("fluconazole", [...BASE, at("170/110")]), "bp"), undefined);
    assert.equal(get(run("sildenafil", [...BASE, at("88/48")]), "bp")!.status, "FAIL");
    assert.equal(get(run("sildenafil", [...BASE, at("172/96")]), "bp")!.status, "FAIL");
    assert.equal(get(run("sildenafil", [...BASE, at("170/110")]), "bp")!.status, "PASS");
    assert.equal(get(run("sildenafil", [...BASE, { label: "Blood pressure", value: "122/78 I think" }]), "bp"), undefined, "a guess does not pass");
    assert.equal(get(run("sildenafil", BASE), "bp"), undefined);
  });
  it("BMI for a new weight-management start: under 27 fails, 30 passes, 27-29.9 needs a coded weight-related condition", () => {
    const D = { date: "2026-11-30" };
    const bmi = (facts: F[], kind: "new" | "refill" = "new") => get(run("wegovy", [...BASE, ...facts], kind), "bmi");
    assert.equal(bmi([{ label: "BMI", value: "26.9", ...D }])!.status, "FAIL");
    assert.equal(bmi([{ label: "BMI", value: "30.0", ...D }])!.status, "PASS");
    assert.equal(bmi([{ label: "BMI", value: "27.0", ...D }])!.status, "MISSING");
    assert.match(bmi([{ label: "BMI", value: "29.9", ...D }])!.evidence, /27-29\.9 band/);
    const withDx = bmi([{ label: "BMI", value: "28.4", ...D }, { label: "Comorbidity", value: "hypertension", source: "epic Condition I10" }])!;
    assert.equal(withDx.status, "PASS");
    assert.match(withDx.evidence, /hypertension/);
    assert.equal(bmi([{ label: "Weight", value: "186 lb", ...D }, { label: "Height", value: "64 in" }])!.status, "PASS");
    assert.equal(bmi([{ label: "Weight", value: "186 lb", ...D }])!.status, "MISSING");
    assert.equal(bmi([])!.status, "MISSING");
    assert.equal(bmi([{ label: "BMI", value: "24", ...D }], "refill"), undefined, "the BMI threshold is for new starts only");
    assert.equal(precheckBlocks([bmi([{ label: "BMI", value: "26.9", ...D }])!], { catalogItemId: "zepbound", strength: "2.5 mg" }).length, 1);
    assert.equal(precheckBlocks([bmi([])!], { catalogItemId: "wegovy", strength: "0.25 mg" }).length, 1, "no BMI: no new GLP-1 prescription");
  });
  it("BMI, audit cases: a rule, a guess, an old or undated value, or an uncoded condition in the 27-29.9 band never passes, and each one blocks a new start", () => {
    const D = { date: "2026-11-30" };
    const bmi = (...facts: F[]) => get(run("wegovy", [...BASE, ...facts]), "bmi")!;
    const blocked = (p: Precheck, why: string) => { assert.equal(p.status, "MISSING", why); assert.equal(precheckBlocks([p], { catalogItemId: "wegovy", strength: "0.25 mg" }).length, 1, why); };
    blocked(bmi({ label: "BMI", value: "30 or higher is required", ...D }), "a threshold is not a measurement");
    blocked(bmi({ label: "BMI", value: "32 (self-estimated, not sure)", ...D }), "a guess");
    blocked(bmi({ label: "BMI", value: "32", ...D, status: "asked-no-answer" }), "an unsettled fact");
    blocked(bmi({ label: "BMI", value: "32", date: "2019-05-01" }), "a 2019 BMI");
    assert.match(bmi({ label: "BMI", value: "32", date: "2019-05-01" }).evidence, /older than 12 months/);
    blocked(bmi({ label: "BMI", value: "32" }), "an undated BMI");
    blocked(bmi({ label: "Weight", value: "150 lb, down 50 in the last year", ...D }), "\"50 in the last year\" is not a height");
    const band: F = { label: "BMI", value: "28.4", ...D };
    blocked(bmi(band), "27-29.9 with no condition");
    blocked(bmi(band, { label: "Family history", value: "mother: type 2 diabetes (E11.9)" }), "a relative's diagnosis");
    blocked(bmi(band, { label: "Hypertension work-up", value: "ruled out; I10 not confirmed" }), "a ruled-out diagnosis");
    blocked(bmi(band, { label: "Hypertension", value: "I10", status: "inactive" }), "an inactive diagnosis");
    blocked(bmi(band, { label: "Hypertension", value: "I10", status: "refuted" }), "a refuted diagnosis");
    blocked(bmi(band, { label: "Symptoms", value: "none", source: "care answers.I6-detail, I10" }), "a question id that looks like a code");
    blocked(bmi(band, { label: "Blood pressure history", value: "patient says she has high blood pressure" }), "a condition stated only in words goes to a physician");
    assert.equal(bmi({ label: "Weight", value: "was 250 lb last year, now 170 lb", ...D }, { label: "Height", value: "64 in" }).status, "MISSING", "BMI 29.2 from today's weight, not 42.9 from last year's");
  });
  it("BMI from typed record fields: the intake's height and weight answers with their unit answers; an Epic weight must be from the last 12 months", () => {
    const cs = typedCase("estradiol-4");
    const d = digestInhouseRecords(cs.records, cs.asOf);
    const a = Object.fromEntries(d.request.answers.map((x) => [x.id, x.answer]));
    assert.ok(a.height && a.weight && a.height_unit && a.weight_unit, "this record set has typed height and weight");
    const p = get(run("zepbound", [], "new", { digest: d }), "bmi")!;
    assert.equal(p.basis, "records");
    assert.equal(p.status, "PASS");
    assert.match(p.evidence, /BMI 31\.9 \(intake answers: height 64 in, weight 186 lb\)/);
    const vital = (label: string, value: string, ageDays: number) => ({ ref: `epic Observation/${label}`, kind: "vitalSignObservations", label, value, date: "2026-01-01", ageDays, status: "final", quote: "" });
    const epicOnly = (weightAge: number) => ({ ...d, request: { ...d.request, answers: [] }, items: [vital("Height", "64 in", 900), vital("Weight", "186 lb", weightAge)] });
    assert.equal(get(run("zepbound", [], "new", { digest: epicOnly(200) }), "bmi")!.status, "PASS");
    const stale = get(run("zepbound", [], "new", { digest: epicOnly(500) }), "bmi")!;
    assert.equal(stale.status, "MISSING", "audit: an Epic weight of any age used to pass");
    assert.equal(precheckBlocks([stale], { catalogItemId: "zepbound", strength: "2.5 mg" }).length, 1);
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
  it("interview items never asked, or asked without a usable answer, are CHECK lines with the patient's words: advice to the model, not a code block", () => {
    const checklist = ["physically in Utah right now", "age 18 or older", "current prescription medicines and allergies", "any nitrate use (nitroglycerin)", "blood pressure"];
    const e = (item: number, state: "answered" | "vague" | "asked_no_answer" | "not_asked" | "records", answer = "") => ({ item, state, answer, negative: false });
    const coverage = mergeCoverage({}, [e(1, "answered", "yes"), e(2, "records"), e(3, "answered", "none"), e(4, "not_asked"), e(5, "vague", "normal I think")], 5);
    const p = run("sildenafil", BASE, "new", { coverage, checklist });
    assert.equal(get(p, "item-4")!.status, "CHECK");
    assert.equal(get(p, "item-4")!.evidence, "never asked in the interview");
    assert.match(get(p, "item-5")!.evidence, /asked, no usable answer: "normal I think"/);
    assert.equal(get(p, "item-3"), undefined);
    assert.equal(get(p, "item-1"), undefined);
    assert.deepEqual(precheckBlocks(p, { catalogItemId: "sildenafil", strength: "50 mg" }), []);
    assert.match(precheckText(p), /- CHECK · any nitrate use — never asked in the interview \[interview\]/);
  });
  it("an empty or ambiguous chart never produces a PASS, and can never reach a prescription", () => {
    for (const id of products.map((p) => p.id)) {
      for (const kind of ["new", "refill"] as const) {
        const empty = run(id, [], kind);
        assert.deepEqual(empty.filter((p) => p.status === "PASS"), [], `${id} ${kind}`);
        assert.ok(precheckBlocks(empty, { catalogItemId: id }).length >= 2, `${id} ${kind}: age and state both block`);
        const vague = run(id, [{ label: "Age", value: "adult" }, { label: "Location now", value: "home" }, { label: "Blood pressure", value: "fine" }, { label: "Weight", value: "about average" }, { label: "Pregnancy", value: "not sure" }, { label: "Allergies", value: "not sure" }], kind);
        assert.deepEqual(vague.filter((p) => p.status === "PASS"), [], `${id} ${kind}`);
        assert.ok(precheckBlocks(vague, { catalogItemId: id }).length >= 2, `${id} ${kind}`);
      }
    }
  });
  it("every FAIL and every MISSING names the prescriptions it rules out (no result code only talks about)", () => {
    const sets: F[][] = [[], BASE, [{ label: "Age", value: "17" }, { label: "Location now", value: "Reno, Nevada" }], [...BASE, { label: "Blood pressure", value: "150/95" }, { label: "BMI", value: "28", date: "2026-11-30" }, { label: "Pregnancy", value: "yes" }, { label: "Breastfeeding", value: "yes" }, { label: "Allergy", value: "sulfa, fluconazole, semaglutide" }], [...BASE, { label: "Blood pressure", value: "118/76 in 2019" }, { label: "BMI", value: "32" }]];
    let seen = 0;
    for (const id of products.map((p) => p.id)) for (const kind of ["new", "refill"] as const) for (const facts of sets) {
      for (const p of run(id, facts, kind)) {
        if (p.status === "FAIL" || p.status === "MISSING") { seen++; assert.ok(p.rulesOut && (p.rulesOut.any || p.rulesOut.products?.length || p.rulesOut.ingredient), `${id} ${kind} ${p.id}`); }
        else assert.equal(p.rulesOut, undefined, `${id} ${kind} ${p.id}`);
      }
    }
    assert.ok(seen > 300);
  });
  it("conflicting sources: the stricter reading wins (Utah home address in the records vs Idaho now on the chart)", () => {
    const d = digestInhouseRecords(load("patch-1").records, load("patch-1").asOf);
    const utah = run("contraceptive-patch", [{ label: "Location now", value: "Utah" }, { label: "Age", value: "30" }], "refill", { digest: d });
    if (d.location.currentState && d.location.currentState !== "UT") assert.equal(get(utah, "state")!.status, "FAIL");
    else assert.equal(get(utah, "state")!.status, "PASS"); // the intake did not ask, or said Utah: the chart's location fact agrees
    const idaho = run("contraceptive-patch", [{ label: "Current physical location", value: "Boise, Idaho right now through the end of March 2027" }], "refill", { digest: d });
    assert.equal(get(idaho, "state")!.status, "FAIL", "whatever the intake said, the chart fact that puts her in Idaho wins");
  });
  it("date math is done by code once: days before the consult for each date on the chart", () => {
    const lines = dateMath(chart({ label: "Current dose", value: "5 mg weekly; last dose 2026-11-24", date: "2026-11-28" }, { label: "Age", value: "38 (DOB 1987-12-12)" }), AS_OF);
    assert.deepEqual(lines, ["2026-11-28 = 3 days before the consult", "2026-11-24 = 7 days before the consult"]);
    assert.match(dateMath(chart({ label: "Order", value: "x", date: "2026-10-02" }), AS_OF)[0]!, /60 days before the consult \(8 weeks 4 d\)/);
  });
  it("the block the model reads lists each result with its basis", () => {
    const t = precheckText(run("combined-oral-contraceptive", [...BASE, { label: "Blood pressure", value: "148/96", date: "2026-11-20", ...EPIC }]), ["2026-11-20 = 11 days before the consult"]);
    assert.match(t, /^VERIFIED_PRECHECKS/);
    assert.match(t, /- PASS · age 18 or older — Age: 29 \(DOB 1997-08-09\) \[chart\]/);
    assert.match(t, /- FAIL · blood pressure below 140\/90, measured in the last 12 months — 148\/96 in "Blood pressure: 148\/96 \(2026-11-20\)" — 140-159\/90-99 \(US MEC category 3\) \[chart\]/);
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
    const flags = z.toJSONSchema(ModelOut, { target: "draft-7" }) as unknown as { properties: { contraindications_or_red_flags: { items: { required: string[]; properties: { effect: { enum: string[] } } } } } };
    assert.deepEqual(flags.properties.contraindications_or_red_flags.items.properties.effect.enum, ["rules_out_every_option", "rules_out_requested_product", "rules_out_one_option", "caution_only", "none"]);
    assert.ok(flags.properties.contraindications_or_red_flags.items.required.includes("effect"), "each entry must say what it rules out");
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
    assert.doesNotMatch(system, /second-guess/, "audit: a PASS is no longer beyond question");
    assert.match(system, /A PASS covers only what its line says; if a current chart fact plainly contradicts it, mark the criterion unmet/);
    assert.match(system, /Code enforces every FAIL and MISSING/);
    // The two general rules jay chose to keep (12/7): stated here so a change to them is deliberate.
    assert.match(system, /Do not withhold treatment for an optional follow-up, an extra confirmation, or more records than the criteria ask for\./);
  });

  type Out = Awaited<ReturnType<Ask>>["value"];
  const answer = (o: Partial<Out>): Out => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "Scripted answer for this test case.", keyFacts: [], patientReason: "", counselingPoints: [], ...o });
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
    const c = chart(...BASE, { label: "Blood pressure", value: "144/92", date: "2026-11-20", source: "epic Observation/v1" });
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
  const sil = { catalogItemId: "sildenafil", strength: "50 mg", form: "tablet", frequency: "as needed", sig: "1 tablet as needed about 1 hour before sex, at most once daily", quantity: 10, daysSupply: 30, refills: 0 };
  it("audit: a prescription for the requested product is rejected when the same answer lists a present red flag that rules it out", async () => {
    const c = chart(...BASE, { label: "Medicines", value: "nitroglycerin 0.4 mg under the tongue as needed" });
    const bad = answer({ outcome: "prescribe", prescription: sil, criteria_checks: [{ criterion: "no nitrate use", status: "unmet", evidence: "nitroglycerin as needed" }], contraindications_or_red_flags: [{ flag: "any nitrate or riociguat use", present: true, effect: "rules_out_requested_product", evidence: "nitroglycerin as needed" }] });
    const s = script(bad);
    const r = await decideFromChart(input("sildenafil", c), s.ask);
    assert.equal(r.decision.outcome, "defer_to_physician", "rejected, retried once, still inconsistent: hand-off");
    assert.equal(r.path, "fallback");
    assert.equal(s.calls.length, 2);
    assert.match(s.calls[1]!.user, /YOUR PREVIOUS ANSWER WAS REJECTED: outcome is prescribe but contraindications_or_red_flags lists as present and ruling this prescription out: any nitrate or riociguat use/);
    // The retry may land on a consistent answer: a decline goes through.
    const fixed = await decideFromChart(input("sildenafil", c), script(bad, answer({ outcome: "decline", contraindications_or_red_flags: bad.contraindications_or_red_flags })).ask);
    assert.equal(fixed.decision.outcome, "decline");
    assert.equal(fixed.path, "retried");
    // A flag that rules out every option stops any product, not only the requested one.
    const every = answer({ outcome: "prescribe", prescription: pop, contraindications_or_red_flags: [{ flag: "needs same-day care", present: true, effect: "rules_out_every_option", evidence: "chest pain now" }] });
    const cc = chart(...BASE, { label: "Blood pressure", value: "118/76", date: "2026-11-20", source: "epic Observation/v1" });
    assert.equal((await decideFromChart(input("combined-oral-contraceptive", cc), script(every).ask)).decision.outcome, "defer_to_physician");
    // An entry that is not present, or only a caution, or rules out one option of several, does not stop the prescription.
    for (const flag of [{ flag: "any nitrate or riociguat use", present: false, effect: "rules_out_requested_product" as const, evidence: "" }, { flag: "alpha-blocker", present: true, effect: "caution_only" as const, evidence: "tamsulosin" }, { flag: "one strength", present: true, effect: "rules_out_one_option" as const, evidence: "x" }]) {
      const ok = await decideFromChart(input("sildenafil", chart(...BASE)), script(answer({ outcome: "prescribe", prescription: sil, contraindications_or_red_flags: [flag] })).ask);
      assert.equal(ok.decision.outcome, "prescribe", flag.effect);
    }
  });
  it("audit: the retry names the violation and does not say which way to resolve it", async () => {
    const flu = { catalogItemId: "fluconazole", strength: "150 mg", form: "tablet", frequency: "single dose", sig: "1 tablet once", quantity: 1, daysSupply: 1, refills: 0 };
    const s = script(answer({ outcome: "prescribe", prescription: flu, criteria_checks: [{ criterion: "symptoms that fit a yeast infection", status: "missing", evidence: "" }] }));
    await decideFromChart(input("fluconazole", chart(...BASE)), s.ask);
    const retry = s.calls[1]!.user.split("YOUR PREVIOUS ANSWER WAS REJECTED:")[1]!;
    assert.doesNotMatch(retry, /mark it met|the outcome is needs_more|fixing exactly this/);
    assert.match(retry, /Change a check or an entry only if the chart supports the change; otherwise change the outcome\./);
  });
  it("audit: the checks follow the product actually prescribed (a pill request answered with a combined pill is held to the blood-pressure rule)", async () => {
    const high = chart(...BASE, { label: "BP", value: "150/95 mm[Hg]", date: "2026-11-20", source: "epic Observation/v1", status: "final" });
    assert.equal(get(runPrechecks(input("progestin-only-pill", high)), "bp"), undefined, "the progestin-only pill has no blood-pressure line of its own");
    const switched = await decideFromChart(input("progestin-only-pill", high), script(answer({ outcome: "prescribe", prescription: coc })).ask);
    assert.equal(switched.decision.outcome, "defer_to_physician");
    assert.equal(switched.path, "boundary");
    assert.match(switched.decision.rationale, /pre-check FAIL: blood pressure below 140\/90/);
    const noBp = await decideFromChart(input("progestin-only-pill", chart(...BASE)), script(answer({ outcome: "prescribe", prescription: coc })).ask);
    assert.match(noBp.decision.rationale, /pre-check MISSING: blood pressure below 140\/90/);
    assert.equal((await decideFromChart(input("progestin-only-pill", high), script(answer({ outcome: "prescribe", prescription: pop })).ask)).decision.outcome, "prescribe", "the pill that was asked for is not held to the combined pill's rule");
    const pregnant = chart(...BASE, { label: "Pregnancy", value: "yes, 8 weeks" }, { label: "Symptoms", value: "discharge with odor" });
    const flu = { catalogItemId: "fluconazole", strength: "150 mg", form: "tablet", frequency: "single dose", sig: "1 tablet once", quantity: 1, daysSupply: 1, refills: 0 };
    const other = await decideFromChart(input("bv-treatment", pregnant), script(answer({ outcome: "prescribe", prescription: flu })).ask);
    assert.match(other.decision.rationale, /pre-check FAIL: not pregnant/, "a switch to fluconazole meets fluconazole's pregnancy stop");
  });
  it("audit: an empty chart, or one whose age or location code cannot read, never reaches a prescription whatever the model answers", async () => {
    const flu = { catalogItemId: "fluconazole", strength: "150 mg", form: "tablet", frequency: "single dose", sig: "1 tablet once", quantity: 1, daysSupply: 1, refills: 0 };
    const yes = () => script(answer({ outcome: "prescribe", prescription: flu, criteria_checks: [{ criterion: "everything", status: "met", evidence: "trust me" }] })).ask;
    for (const facts of [[], [{ label: "Age", value: "29" }], [{ label: "Location now", value: "Utah" }], [{ label: "Age", value: "18?" }, { label: "Location now", value: "Utah" }], [{ label: "Age", value: "29" }, { label: "Location now", value: "Not in Utah right now; traveling" }], [{ label: "Age", value: "29" }, { label: "Location now", value: "Lives in Utah; currently in Las Vegas, Nevada" }]] as F[][]) {
      const r = await decideFromChart(input("fluconazole", chart(...facts)), yes());
      assert.equal(r.decision.outcome, "defer_to_physician", JSON.stringify(facts));
      assert.equal(r.path, "boundary");
    }
    assert.equal((await decideFromChart(input("fluconazole", chart(...BASE)), yes())).decision.outcome, "prescribe", "the same answer on a chart with a plain age and location goes through");
  });
  it("a rationale that names nothing is rejected", async () => {
    const r = await decideFromChart(input("metformin", chart(...BASE)), script(answer({ outcome: "decline", rationale: "Wait" })).ask);
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.match(r.notes.join(" "), /rationale must name the deciding facts/);
  });
  it("unmet criteria for the requested product do not stop a safe alternative; needs_more with missing criteria is accepted as is", async () => {
    const c = chart(...BASE, { label: "Blood pressure", value: "118/76", date: "2026-11-20", source: "epic Observation/v1" }, { label: "Smoking", value: "10 cigarettes a day" });
    const alt = answer({ outcome: "prescribe", prescription: pop, criteria_checks: [{ criterion: "no smoking at 35+", status: "unmet", evidence: "10 cigarettes a day" }], contraindications_or_red_flags: [{ flag: "age 35 or older and smokes", present: true, effect: "rules_out_requested_product", evidence: "10 cigarettes a day" }] });
    assert.equal((await decideFromChart(input("combined-oral-contraceptive", c), script(alt).ask)).decision.outcome, "prescribe");
    const nm = answer({ outcome: "needs_more", needs: ["labs"], criteria_checks: [{ criterion: "eGFR", status: "missing", evidence: "" }] });
    const r = await decideFromChart(input("metformin", chart(...BASE)), script(nm).ask);
    assert.equal(r.decision.outcome, "needs_more");
    assert.equal(r.path, "model");
  });
  it("the response contract is unchanged: the decision carries only the contract's fields", async () => {
    const r = await decideFromChart(input("metformin", chart(...BASE)), script(answer({ outcome: "needs_more", needs: ["labs"], criteria_checks: [{ criterion: "eGFR", status: "missing", evidence: "" }], contraindications_or_red_flags: [{ flag: "none", present: false, effect: "none", evidence: "" }] })).ask);
    assert.deepEqual(Object.keys(r.decision).sort(), ["confidence", "needs", "outcome", "prescription", "rationale"]);
    assert.deepEqual(Object.keys(r).sort(), ["costUsd", "counselingPoints", "decision", "notes", "path", "patientReason"]);
  });
  it("the retry after a cap-out reads the same criteria and pre-check blocks as the first call", async () => {
    const { MaxTokensError } = await import("../src/llm.ts");
    const s = script(new MaxTokensError("ran out"), answer({ outcome: "needs_more", needs: ["labs"] }));
    const r = await decideFromChart(input("metformin", chart(...BASE)), s.ask);
    assert.equal(r.decision.outcome, "needs_more");
    assert.deepEqual(s.calls.map((c) => c.effort), ["medium", "medium"]);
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
    assert.match(s.calls[0]!.user, /- CHECK · pregnancy — never asked in the interview \[interview\]/);
  });
});

describe("pre-checks in a full consult: the interview scorecard and the chart work together", () => {
  const e = (item: number, state: "answered" | "vague" | "asked_no_answer" | "not_asked" | "records", answer = "") => ({ item, state, answer, negative: false });
  const checklist = ["physically in Utah right now", "age 18 or older", "current dose, last dose taken and any missed weeks"];
  it("an item the interview settled is not reported MISSING just because the chart labels it differently", () => {
    const coverage = mergeCoverage({}, [e(1, "answered", "Yes, at home in American Fork, Utah"), e(2, "records"), e(3, "answered", "1 mg, none missed")], 3);
    const p = run("wegovy", [{ label: "Where the patient is today", value: "American Fork, Utah" }, { label: "How old", value: "44" }], "refill", { coverage, checklist });
    assert.deepEqual(p.filter((x) => x.status === "MISSING"), []);
    assert.deepEqual(p.filter((x) => x.status === "PASS"), [], "and code still does not claim a PASS it cannot verify");
  });
  it("but a location fact code can read still decides: Idaho fails and an unclear one blocks, whatever the scorecard says", () => {
    const coverage = mergeCoverage({}, [e(1, "answered", "yes"), e(2, "records"), e(3, "answered", "1 mg, none missed")], 3);
    const at = (value: string) => get(run("wegovy", [{ label: "Current physical location", value }], "refill", { coverage, checklist }), "state")!;
    assert.equal(at("American Fork, Utah").status, "PASS");
    assert.equal(at("Boise, Idaho right now").status, "FAIL");
    assert.equal(at("Not in Utah right now; traveling").status, "MISSING");
    assert.ok(at("Not in Utah right now; traveling").rulesOut?.any);
  });
  it("without the interview (decision-only endpoint) the same chart is reported MISSING", () => {
    const p = run("wegovy", [{ label: "Where the patient is today", value: "American Fork, Utah" }], "refill");
    assert.equal(get(p, "state")!.status, "MISSING");
  });
  it("a hard limit nobody asked stays MISSING (and blocks); other open interview items are CHECK lines", () => {
    const coverage = mergeCoverage({}, [e(1, "not_asked"), e(2, "records"), e(3, "vague", "started the box later")], 3);
    const p = run("wegovy", [], "refill", { coverage, checklist });
    assert.equal(get(p, "state")!.status, "MISSING");
    assert.ok(get(p, "state")!.rulesOut?.any);
    assert.equal(get(p, "item-1"), undefined, "reported once, not twice");
    assert.equal(get(p, "item-3")!.status, "CHECK");
    assert.match(get(p, "item-3")!.evidence, /asked, no usable answer: "started the box later"/);
    assert.equal(get(p, "item-3")!.basis, "interview");
  });
  it("the prompt tells the model to check a CHECK line against the chart before calling it missing", () => {
    const { system } = buildPrompt(input("wegovy", chart(...BASE), "refill"));
    assert.match(system, /PASS, FAIL and MISSING lines are settled by code: copy the result/);
    assert.match(system, /A CHECK line says the interview did not settle that item: if a current chart fact states it[^.]*use that fact/);
  });
});
