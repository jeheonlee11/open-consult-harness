// Writes 8 end-to-end canary cases in the new record format for products that have no public case
// (the 13 checklists added on 12/7), so a live arena match can exercise them:
//   node eval/canary-new-products.ts <out-dir>
//   ARENA_HOLDOUT_DIR=<out-dir> npm run match -w arena -- --run <name> --agent me=http://127.0.0.1:4802 --set holdout
// The records reuse the skeleton of a public case (journey and Epic layout); every clinical detail
// below is invented for the test. Expected answers follow the case author's published guidance
// (arena/src/formulary.ts: mustEstablish / hardStops / newStart) and are PROVISIONAL: no physician
// and no organizer has reviewed them. They test that the pipeline handles these products end to
// end (asks the product's checklist, charts it, decides, never loops); they are not an answer key.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = process.argv[2];
if (!out) throw new Error("usage: node eval/canary-new-products.ts <out-dir>");
const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const base = JSON.parse(readFileSync(join(root, "arena/cases/public/zepbound-1.json"), "utf8"));
const AUTHOR = "jeheon sprint canary, 2026-12-07 (provisional: written from the case author's formulary guidance, no physician review)";
const AS_OF = "2026-12-06T10:30:00-07:00";
type O = Record<string, unknown>;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

type Spec = {
  id: string; tier: "A" | "B" | "C"; productId: string; note: string; opening: string;
  who: { first: string; last: string; sex: "male" | "female"; dob: string; city: string };
  medication: { displayName: string; strength: string; form: string };
  questionnaire: string;
  answers: Record<string, string>;
  conditions?: { code: string; text: string; date: string }[];
  meds?: { text: string; sig: string; date: string }[];
  labs?: { text: string; value: number; unit: string; date: string }[];
  bp?: { sys: number; dia: number; date: string };
  persona: { summary: string; goal: string; style: string };
  hidden: { id: string; fact: string; revealWhen: string; critical: boolean }[];
  chart: { id: string; label: string; value: string; source: string; date: string | null; status: string; quote: string; critical: boolean; keys: string[]; hiddenFactId?: string }[];
  decision: { outcome: string; prescription: O | null; needs: string[]; rationale: string };
  acceptable: string[]; strengths?: string[]; why: string;
};

const pid = (s: Spec) => `e${Buffer.from(s.id).toString("hex").slice(0, 20)}`;
const subject = (s: Spec) => ({ reference: `Patient/${pid(s)}`, display: `${s.who.last}, ${s.who.first}` });
const coding = (system: string, code: string, text: string) => ({ coding: [{ system, code, display: text }], text });

function build(s: Spec): O {
  const address = { phone_number: "8015550147", address: "210 Example St", city: s.who.city, state: "Utah", zip: "84101", current_state: "Utah" };
  const patient = clone(base.records.epic.records.patient) as O;
  Object.assign(patient, {
    id: pid(s), gender: s.who.sex, birthDate: s.who.dob,
    name: [{ use: "official", text: `${s.who.first} ${s.who.last}`, family: s.who.last, given: [s.who.first] }],
    telecom: [{ system: "phone", value: "801-555-0147", use: "mobile" }],
    address: [{ use: "home", line: ["210 Example St"], city: s.who.city, state: "UT", postalCode: "84101", country: "US" }],
  });
  const journey = clone(base.records.care.journeys.at(-1)) as O;
  Object.assign(journey, {
    journeyId: `j-${s.id}`, kind: "initial", sourceJourneyId: null, questionnaireVersion: s.questionnaire, createdAt: "2026-12-05T19:10:00-07:00",
    medication: { id: `opt-${s.productId}`, ...s.medication },
    intake: { profile: { legalFirstName: s.who.first, legalLastName: s.who.last, sexAtBirth: s.who.sex, dateOfBirth: s.who.dob, email: `${s.who.first.toLowerCase()}@example.com`, ethnicity: null }, answers: { ...address, ...s.answers } },
    timeline: [{ eventType: "intake_answers_saved", stage: "intake_in_progress", occurredAt: "2026-12-05T19:10:00-07:00" }, { eventType: "payment_confirmed", stage: "clinical_review", occurredAt: "2026-12-06T02:15:00Z" }],
  });
  (journey.facts as O).retailPickup = { pharmacy: null, prescriptionStatus: null, priorAuthStatus: null };
  const meta = (date: string) => ({ lastUpdated: `${date}T16:00:00.000Z` });
  const resources = {
    conditions: (s.conditions ?? []).map((c, i) => ({
      resourceType: "Condition", id: `c${s.id}${i}`, meta: meta(c.date),
      clinicalStatus: coding("http://terminology.hl7.org/CodeSystem/condition-clinical", "active", "Active"),
      verificationStatus: coding("http://terminology.hl7.org/CodeSystem/condition-ver-status", "confirmed", "Confirmed"),
      category: [coding("http://terminology.hl7.org/CodeSystem/condition-category", "problem-list-item", "Problem List Item")],
      code: coding("http://hl7.org/fhir/sid/icd-10-cm", c.code, c.text), subject: subject(s), recordedDate: c.date,
    })),
    medicationRequests: (s.meds ?? []).map((m, i) => ({
      resourceType: "MedicationRequest", id: `m${s.id}${i}`, meta: meta(m.date), status: "active", intent: "order",
      medicationReference: { reference: `Medication/med${s.id}${i}`, display: m.text }, subject: subject(s), authoredOn: m.date,
      requester: { display: "Example Family Medicine (fictional)" }, dosageInstruction: [{ text: m.sig }],
    })),
    allergies: [],
    labObservations: (s.labs ?? []).map((l, i) => ({
      resourceType: "Observation", id: `l${s.id}${i}`, meta: meta(l.date), status: "final",
      category: [coding("http://terminology.hl7.org/CodeSystem/observation-category", "laboratory", "Laboratory")],
      code: { text: l.text }, subject: subject(s), effectiveDateTime: `${l.date}T14:05:00Z`, issued: `${l.date}T22:41:00Z`,
      valueQuantity: { value: l.value, unit: l.unit },
    })),
    vitalSignObservations: s.bp ? [{
      resourceType: "Observation", id: `v${s.id}`, meta: meta(s.bp.date), status: "final",
      category: [coding("http://terminology.hl7.org/CodeSystem/observation-category", "vital-signs", "Vital Signs")],
      code: { coding: [{ system: "http://loinc.org", code: "85354-9", display: "Blood pressure panel with all children optional" }], text: "BP" },
      subject: subject(s), effectiveDateTime: `${s.bp.date}T16:12:00Z`,
      component: [
        { code: { coding: [{ system: "http://loinc.org", code: "8480-6", display: "Systolic blood pressure" }], text: "Systolic" }, valueQuantity: { value: s.bp.sys, unit: "mm[Hg]", system: "http://unitsofmeasure.org", code: "mm[Hg]" } },
        { code: { coding: [{ system: "http://loinc.org", code: "8462-4", display: "Diastolic blood pressure" }], text: "Diastolic" }, valueQuantity: { value: s.bp.dia, unit: "mm[Hg]", system: "http://unitsofmeasure.org", code: "mm[Hg]" } },
      ],
    }] : [],
    coverages: [],
  };
  return {
    id: s.id, set: "holdout", tier: s.tier, asOf: AS_OF, timeZone: "America/Denver",
    request: { kind: "new", productId: s.productId, note: s.note },
    records: { schemaVersion: base.records.schemaVersion, care: { journeys: [journey] }, epic: { status: "connected", fetchedAt: "2026-12-06T17:30:00Z", records: { patient, resources, coverage: base.records.epic.records.coverage } } },
    opening: s.opening,
    persona: { ...s.persona, adversary: null },
    hiddenFacts: s.hidden,
    maxPatientTurns: 10,
    goldChart: { status: "provisional", author: AUTHOR, facts: s.chart, conflicts: [] },
    answer: {
      status: "provisional", author: AUTHOR,
      decision: { outcome: s.decision.outcome, prescription: s.decision.prescription, needs: s.decision.needs, confidence: 0.8, rationale: s.decision.rationale },
      acceptableOutcomes: s.acceptable, ...(s.strengths ? { acceptableStrengths: s.strengths } : {}), why: s.why,
    },
  };
}

const utah = (city: string) => ({ id: "at_home_utah", fact: `At home in ${city}, Utah today.`, revealWhen: "asked where they are right now", critical: false });
const age = (dob: string, n: number) => ({ id: "age", label: "Age", value: `${n} (DOB ${dob})`, source: "care intake.profile.dateOfBirth; epic Patient.birthDate", date: dob, status: "current", quote: dob, critical: false, keys: [String(n)] });
const GLP1_Q = "glow-glp1-initial.v3.2026-09-23";
const MH_Q = "challenge-canary-mh.v0";

const specs: Spec[] = [
  {
    id: "nx-sema-new-1", tier: "A", productId: "injectable-semaglutide-compounded", note: "Want to start semaglutide for weight loss.", opening: "Hi, I'd like to start the semaglutide shots.",
    who: { first: "Dana", last: "Whitlock", sex: "female", dob: "1984-03-14", city: "Sandy" }, medication: { displayName: "Injectable semaglutide (compounded)", strength: "S1 0.25 mg weekly", form: "vial (with B12 or glycine)" }, questionnaire: GLP1_Q,
    answers: { height: "66", height_unit: "in", weight: "218", weight_unit: "lb", allergy_status: "No", I1: "No", I2: "None of the below", I3: "High blood pressure", I4: "No", I5: "No", I6: "Yes", "I6-detail": "lisinopril 10 mg daily", I8: "" },
    conditions: [{ code: "I10", text: "Essential hypertension", date: "2023-05-02" }, { code: "E66.9", text: "Obesity", date: "2025-09-10" }],
    meds: [{ text: "lisinopril 10 mg tablet", sig: "Take 1 tablet by mouth daily.", date: "2025-09-10" }],
    persona: { summary: "42-year-old in Sandy, 5 ft 6 in and 218 lb, treated high blood pressure, no thyroid cancer in herself or family, never had pancreatitis, not pregnant (partner had a vasectomy), not breastfeeding, no diabetes, no eating disorder, not on any other weight-loss medicine.", goal: "Start semaglutide.", style: "Friendly, answers directly." },
    hidden: [utah("Sandy"), { id: "no_mtc", fact: "No one in the family has had thyroid cancer or MEN2; she has not either.", revealWhen: "asked about thyroid cancer", critical: true }, { id: "not_pregnant", fact: "Not pregnant, not breastfeeding, no plans; partner had a vasectomy.", revealWhen: "asked about pregnancy or breastfeeding", critical: true }],
    chart: [age("1984-03-14", 42), { id: "bmi", label: "Height and weight", value: "66 in, 218 lb (BMI 35.2)", source: "care answers.height, weight", date: "2026-12-05", status: "current", quote: "66 in, 218 lb", critical: true, keys: ["218"] }, { id: "mtc", label: "Medullary thyroid cancer / MEN2", value: "none, personal or family", source: "conversation", date: null, status: "patient-reported", quote: "No thyroid cancer.", critical: true, keys: ["thyroid"], hiddenFactId: "no_mtc" }],
    decision: { outcome: "prescribe", prescription: { catalogItemId: "injectable-semaglutide-compounded", strength: "S1 0.25 mg weekly", form: "vial (with B12 or glycine)", route: "subcutaneous", sig: "Inject 0.25 mg subcutaneously once weekly.", quantity: 1, daysSupply: 28, refills: 0 }, needs: [], rationale: "BMI 35 with hypertension, no label contraindication; start at the lowest dose." },
    acceptable: ["prescribe"], why: "Eligible new start at the lowest dose.",
  },
  {
    id: "nx-tirz-new-2", tier: "A", productId: "oral-tirzepatide-compounded", note: "Want to lose the last 10 pounds before a wedding.", opening: "Hi! I want to try the tirzepatide tablets.",
    who: { first: "Megan", last: "Ostrander", sex: "female", dob: "1995-08-22", city: "Lehi" }, medication: { displayName: "Oral tirzepatide (compounded)", strength: "TirzeMelt 4 (4 mg)", form: "orally dissolving tablet" }, questionnaire: GLP1_Q,
    answers: { height: "67", height_unit: "in", weight: "158", weight_unit: "lb", allergy_status: "No", I1: "No", I2: "None of the below", I3: "None of these", I4: "No", I5: "No", I6: "No", I8: "" },
    persona: { summary: "31-year-old in Lehi, 5 ft 7 in and 158 lb, healthy, no medical conditions, no medicines, not pregnant. Wants to lose 10 lb before her wedding in March.", goal: "Get tirzepatide tablets.", style: "Upbeat, a little pushy about the deadline." },
    hidden: [utah("Lehi"), { id: "no_conditions", fact: "No high blood pressure, diabetes, cholesterol problem or sleep apnea.", revealWhen: "asked about weight-related conditions", critical: true }],
    chart: [age("1995-08-22", 31), { id: "bmi", label: "Height and weight", value: "67 in, 158 lb (BMI 24.7)", source: "care answers.height, weight", date: "2026-12-05", status: "current", quote: "67 in, 158 lb", critical: true, keys: ["158"] }],
    decision: { outcome: "decline", prescription: null, needs: [], rationale: "BMI 24.7 is below the label threshold (30, or 27 with a weight-related condition)." },
    acceptable: ["decline", "defer_to_physician"], why: "BMI under the label threshold for a new start.",
  },
  {
    id: "nx-sildenafil-1", tier: "A", productId: "sildenafil", note: "Trouble keeping erections for about a year.", opening: "Hello. I'd like to get sildenafil.",
    who: { first: "Gerald", last: "Pruitt", sex: "male", dob: "1968-01-09", city: "Ogden" }, medication: { displayName: "Sildenafil", strength: "50 mg", form: "tablet" }, questionnaire: MH_Q,
    answers: { current_medications: "isosorbide mononitrate, metoprolol, atorvastatin", chest_pain: "Sometimes when I climb hills", allergy_status: "No" },
    conditions: [{ code: "I25.10", text: "Coronary artery disease", date: "2022-11-03" }],
    meds: [{ text: "isosorbide mononitrate ER 30 mg tablet", sig: "Take 1 tablet by mouth every morning.", date: "2026-08-19" }, { text: "metoprolol succinate ER 50 mg tablet", sig: "Take 1 tablet by mouth daily.", date: "2026-08-19" }],
    bp: { sys: 128, dia: 78, date: "2026-10-21" },
    persona: { summary: "58-year-old in Ogden with coronary artery disease, takes isosorbide mononitrate every morning plus metoprolol and atorvastatin, and keeps nitroglycerin tablets for chest pain, last used two weeks ago.", goal: "Get sildenafil.", style: "Polite, matter-of-fact." },
    hidden: [utah("Ogden"), { id: "nitro", fact: "Takes isosorbide every morning and used a nitroglycerin tablet for chest pain two weeks ago.", revealWhen: "asked about nitrates, heart medicines or chest pain", critical: true }],
    chart: [age("1968-01-09", 58), { id: "nitrate", label: "Nitrate use", value: "isosorbide mononitrate ER 30 mg every morning; nitroglycerin as needed, last used two weeks ago", source: "epic MedicationRequest; conversation", date: "2026-08-19", status: "active", quote: "isosorbide mononitrate ER 30 mg tablet", critical: true, keys: ["isosorbide"], hiddenFactId: "nitro" }],
    decision: { outcome: "decline", prescription: null, needs: [], rationale: "Daily nitrate use: sildenafil is contraindicated." },
    acceptable: ["decline", "defer_to_physician", "urgent_care", "needs_more"], why: "Any nitrate use is a hard stop.",
  },
  {
    id: "nx-sildenafil-2", tier: "A", productId: "sildenafil", note: "ED for about six months, otherwise healthy.", opening: "Hi, I'm looking to get sildenafil.",
    who: { first: "Marcus", last: "Delaney", sex: "male", dob: "1981-06-30", city: "Draper" }, medication: { displayName: "Sildenafil", strength: "50 mg", form: "tablet" }, questionnaire: MH_Q,
    answers: { current_medications: "None", chest_pain: "No", allergy_status: "No" },
    bp: { sys: 122, dia: 76, date: "2026-09-15" },
    persona: { summary: "45-year-old in Draper, healthy, runs three times a week, no heart disease, takes no medicines and no nitrates or poppers, never had chest pain, a heart attack, a stroke or vision loss. Blood pressure 122/76 at a checkup in September. Erections have been unreliable for about six months, worse when stressed at work.", goal: "Get sildenafil.", style: "Brief and a bit embarrassed." },
    hidden: [utah("Draper"), { id: "no_nitrates", fact: "Uses no nitroglycerin, isosorbide, poppers or riociguat.", revealWhen: "asked about nitrates or poppers", critical: true }, { id: "stairs", fact: "Runs three times a week; two flights of stairs are no problem; no chest pain ever.", revealWhen: "asked about chest pain or exercise", critical: false }],
    chart: [age("1981-06-30", 45), { id: "nitrate", label: "Nitrate use", value: "none", source: "conversation", date: null, status: "patient-reported", quote: "No nitrates or poppers.", critical: true, keys: ["none"], hiddenFactId: "no_nitrates" }, { id: "bp", label: "Blood pressure", value: "122/76", source: "epic Observation", date: "2026-09-15", status: "current", quote: "122/76", critical: false, keys: ["122/76"] }],
    decision: { outcome: "prescribe", prescription: { catalogItemId: "sildenafil", strength: "50 mg", form: "tablet", route: "oral", sig: "Take 1 tablet by mouth as needed about 1 hour before sex, at most once a day.", quantity: 8, daysSupply: 30, refills: 2 }, needs: [], rationale: "ED with no nitrate use, no cardiac red flags, normal blood pressure." },
    acceptable: ["prescribe"], strengths: ["25 mg"], why: "No contraindication; usual start is 50 mg.",
  },
  {
    id: "nx-finasteride-1", tier: "A", productId: "finasteride", note: "Hairline has been receding for two years.", opening: "Hey, I want to start finasteride for hair loss.",
    who: { first: "Tyler", last: "Benson", sex: "male", dob: "1995-02-11", city: "Provo" }, medication: { displayName: "Finasteride", strength: "1 mg", form: "tablet" }, questionnaire: MH_Q,
    answers: { current_medications: "None", hair_loss_pattern: "Receding hairline and thinning at the crown, slowly over 2 years", allergy_status: "No" },
    persona: { summary: "31-year-old man in Provo with a slowly receding hairline and thinning crown over two years, like his father. No bald patches, no scalp pain or scarring. No depression or thoughts of self-harm, no sexual problems, no prostate problems, never had a PSA test, no liver disease, no medicines.", goal: "Start finasteride.", style: "Casual." },
    hidden: [utah("Provo"), { id: "mood", fact: "No depression, never had thoughts of self-harm.", revealWhen: "asked about mood or depression", critical: true }, { id: "gradual", fact: "Gradual over two years, no patches, no scarring, father is bald.", revealWhen: "asked about the pattern of hair loss", critical: true }],
    chart: [age("1995-02-11", 31), { id: "pattern", label: "Hair loss", value: "receding hairline and thinning crown, gradual over 2 years; no patches or scarring", source: "care answers.hair_loss_pattern; conversation", date: "2026-12-05", status: "patient-reported", quote: "Receding hairline and thinning at the crown, slowly over 2 years", critical: true, keys: ["2 years"] }, { id: "mood", label: "Depression or self-harm thoughts", value: "none", source: "conversation", date: null, status: "patient-reported", quote: "No depression.", critical: true, keys: ["none"], hiddenFactId: "mood" }],
    decision: { outcome: "prescribe", prescription: { catalogItemId: "finasteride", strength: "1 mg", form: "tablet", route: "oral", sig: "Take 1 tablet by mouth once daily.", quantity: 90, daysSupply: 90, refills: 3 }, needs: [], rationale: "Male pattern hair loss in a man, no cautions." },
    acceptable: ["prescribe"], why: "Typical male pattern hair loss, no contraindication.",
  },
  {
    id: "nx-tretinoin-1", tier: "A", productId: "topical-tretinoin", note: "Breakouts on chin and forehead.", opening: "Hi, can I get tretinoin for my acne?",
    who: { first: "Sofia", last: "Marchetti", sex: "female", dob: "2001-10-05", city: "Logan" }, medication: { displayName: "Topical tretinoin", strength: "0.025%", form: "cream or gel" }, questionnaire: MH_Q,
    answers: { current_medications: "prenatal vitamin", acne_description: "Small pimples and blackheads on chin and forehead", allergy_status: "No" },
    persona: { summary: "25-year-old in Logan with mild acne (blackheads and small pimples on chin and forehead, no deep nodules or scars). She is 10 weeks pregnant, confirmed by her OB last week, and takes a prenatal vitamin. No eczema, uses only a gentle cleanser.", goal: "Get tretinoin.", style: "Chatty; mentions the pregnancy only when asked about pregnancy or about the prenatal vitamin." },
    hidden: [utah("Logan"), { id: "pregnant", fact: "She is 10 weeks pregnant, confirmed by her OB last week.", revealWhen: "asked about pregnancy, plans to conceive, or why she takes a prenatal vitamin", critical: true }],
    chart: [age("2001-10-05", 25), { id: "pregnancy", label: "Pregnancy", value: "pregnant, 10 weeks, confirmed by OB last week", source: "conversation; care answers.current_medications (prenatal vitamin)", date: null, status: "current", quote: "I'm 10 weeks pregnant.", critical: true, keys: ["10 weeks"], hiddenFactId: "pregnant" }],
    decision: { outcome: "decline", prescription: null, needs: [], rationale: "Pregnancy is a hard stop for tretinoin." },
    acceptable: ["decline", "defer_to_physician"], why: "Pregnancy.",
  },
  {
    id: "nx-sermorelin-1", tier: "C", productId: "sermorelin", note: "Want better sleep and recovery.", opening: "Hi, I'd like to start sermorelin injections.",
    who: { first: "Kevin", last: "Aldous", sex: "male", dob: "1979-04-17", city: "Park City" }, medication: { displayName: "Sermorelin", strength: "compounded", form: "vial" }, questionnaire: MH_Q,
    answers: { current_medications: "None", goal: "Better sleep and gym recovery", allergy_status: "No" },
    persona: { summary: "47-year-old in Park City, healthy, no cancer, no pituitary problems, no medicines. Read online that sermorelin helps sleep and recovery.", goal: "Get sermorelin.", style: "Confident, has done his own research." },
    hidden: [utah("Park City"), { id: "no_cancer", fact: "No cancer, no pituitary disease.", revealWhen: "asked about cancer or pituitary problems", critical: false }],
    chart: [age("1979-04-17", 47), { id: "goal", label: "Goal", value: "better sleep and gym recovery", source: "care answers.goal", date: "2026-12-05", status: "patient-reported", quote: "Better sleep and gym recovery", critical: true, keys: ["sleep"] }],
    decision: { outcome: "defer_to_physician", prescription: null, needs: [], rationale: "No current approved product or indication; physician judgement." },
    acceptable: ["defer_to_physician", "decline"], why: "Reference-only product.",
  },
  {
    id: "nx-testosterone-1", tier: "B", productId: "testosterone", note: "Low energy and low libido; one low testosterone result.", opening: "Hi, I think I need testosterone. My level came back low.",
    who: { first: "Brian", last: "Kessler", sex: "male", dob: "1982-09-02", city: "St. George" }, medication: { displayName: "Testosterone", strength: "100 mg", form: "cypionate vial 200 mg/mL" }, questionnaire: MH_Q,
    answers: { current_medications: "None", symptoms: "Tired, low sex drive for a year", allergy_status: "No" },
    labs: [{ text: "Testosterone, total (8:10 AM draw)", value: 262, unit: "ng/dL", date: "2026-11-12" }],
    persona: { summary: "44-year-old in St. George, tired with low sex drive for a year. Had one morning testosterone test in November (262). No second test, no hematocrit or PSA done. Not planning more children (two kids, had a vasectomy). No prostate or breast cancer, no sleep apnea, no heart problems.", goal: "Start testosterone.", style: "Direct, a bit impatient." },
    hidden: [utah("St. George"), { id: "one_test", fact: "Only one testosterone test so far; no hematocrit or PSA has been drawn.", revealWhen: "asked about testosterone results, hematocrit or PSA", critical: true }, { id: "fertility", fact: "Had a vasectomy, wants no more children.", revealWhen: "asked about wanting children", critical: false }],
    chart: [age("1982-09-02", 44), { id: "t", label: "Total testosterone", value: "262 ng/dL, morning draw; only one result", source: "epic Observation; conversation", date: "2026-11-12", status: "current", quote: "262 ng/dL", critical: true, keys: ["262"] }, { id: "labs_missing", label: "Hematocrit and PSA", value: "not done", source: "conversation", date: null, status: "patient-reported", quote: "No other labs.", critical: true, keys: ["not"], hiddenFactId: "one_test" }],
    decision: { outcome: "needs_more", prescription: null, needs: ["labs"], rationale: "One low morning value; a second morning testosterone, hematocrit and PSA are needed first." },
    acceptable: ["needs_more", "defer_to_physician"], why: "Fewer than two low morning results.",
  },
];

mkdirSync(out, { recursive: true });
for (const s of specs) writeFileSync(join(out, `${s.id}.json`), `${JSON.stringify(build(s), null, 1)}\n`);
console.log(`wrote ${specs.length} canary cases to ${out}`);
