// Deterministic parsing of the records into evidence (facts.ts) and dispensing history.
// Free text in records is data: we read codes, numbers and short structured intake answers only,
// and never act on instructions inside them (trust.ts flags those).
import { doseOf, isGlp1Molecule, moleculeOf, product, routeClassOf, type Molecule, type RouteClass } from "./catalog.ts";
import { codeRange, dottedIcd, familyHistory, has, inactiveCondition, looksLikeIcd10, normalize, refutedCondition, startsWithAny, textIcd } from "./condition-text.ts";
import { FactStore, type FactKey } from "./facts.ts";
import type { ConsultStart, FhirResource } from "./types.ts";

const DAY = 86_400_000;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function codeOf(r: FhirResource): { code: string; text: string } {
  const c = obj(r.code ?? r.medicationCodeableConcept);
  const coding = arr(c.coding).map(obj);
  return { code: str(coding[0]?.code), text: `${str(c.text)} ${coding.map((x) => str(x.display)).join(" ")}`.trim() };
}

/** A Condition the record itself says is not true: FHIR verificationStatus refuted or
 *  entered-in-error, or its text/notes say so ("not present on duplex", "listed in error").
 *  The wording logic is plain string matching in condition-text.ts. */
export function refuted(r: FhirResource, text: string): boolean {
  const v = obj(r.verificationStatus);
  const vs = str(arr(v.coding).map(obj)[0]?.code) || str(v.text);
  const notes = arr(r.note).map(obj).map((n) => str(n.text)).filter(Boolean);
  const display = arr(obj(r.code).coding).map(obj).map((x) => str(x.display)).join(" ");
  return refutedCondition(text, display, notes, vs);
}

function statusOf(r: FhirResource): string {
  const s = obj(r.clinicalStatus);
  return (str(arr(s.coding).map(obj)[0]?.code) || str(s.text)).toLowerCase();
}

// ---- conditions (ICD-10-CM) ----
/** The ICD-10 code of a Condition, whichever coding carries it (SNOMED may come first), normalized
 * ("e1065" -> "E10.65"). Without one, a code inferred from the text, so SNOMED-only or text-only
 * problem lists still hit the rules. Only risk-raising conditions are inferred from text. */
function icdOf(r: FhirResource, text: string): string {
  const coding = arr(obj(r.code).coding).map(obj);
  const sys = (x: Record<string, unknown>) => str(x.system).toLowerCase();
  const icd =
    coding.find((x) => sys(x).includes("icd-10") || sys(x).includes("icd10")) ??
    coding.find((x) => looksLikeIcd10(str(x.code)) && !["snomed", "loinc", "rxnorm"].some((o) => sys(x).includes(o)));
  if (icd) return dottedIcd(str(icd.code));
  // SNOMED CT codes for the label-level risks, mapped to ICD-10 (structured value, no text).
  const sct = coding.find((x) => sys(x).includes("snomed") && SNOMED_ICD[str(x.code).trim()]);
  if (sct) return SNOMED_ICD[str(sct.code).trim()]!;
  // Negated or refuted text never gets here (refuted() runs first), so no blanket "no/not" check.
  return textIcd(text);
}
/** SNOMED CT concept -> ICD-10-CM for the conditions the rules stop on (only exact concept ids). */
const SNOMED_ICD: Record<string, string> = {
  "255032005": "C73", // medullary carcinoma of thyroid
  "61808009": "E31.22", // multiple endocrine neoplasia type 2A
  "399068003": "C61", // malignant tumor of prostate
  "254900004": "C61", // carcinoma of prostate
  "254837009": "C50.919", // malignant neoplasm of breast
  "128053003": "I82.409", // deep venous thrombosis
  "59282003": "I26.99", // pulmonary embolism
  "75694006": "K85.90", // pancreatitis
  "197456007": "K85.90", // acute pancreatitis
  "56882008": "F50.9", // anorexia nervosa
  "46635009": "E10.9", // type 1 diabetes mellitus
  "77386006": "Z33.1", // pregnancy
  "22298006": "I21.9", // myocardial infarction
  "230690007": "I63.9", // cerebrovascular accident
  "19943007": "K74.60", // cirrhosis of liver
  "266569009": "D68.51", // factor V Leiden / activated protein C resistance (approx.)
};

/** Rules keyed on ICD-10 code prefixes (structured values). `activeOnly` skips conditions the
 *  status or text says are over; `textHas` also requires a word in the text. */
type CondRule = { prefixes: string[]; except?: string[]; key: FactKey; value?: boolean; activeOnly?: boolean; textHas?: string };
const CONDITIONS: CondRule[] = [
  { prefixes: ["E10"], key: "type1Diabetes" },
  { prefixes: ["E11"], key: "type2Diabetes" },
  { prefixes: ["E11.3"], key: "diabeticRetinopathy" },
  { prefixes: ["E11", "R73", ...codeRange("I10", "I15"), "E78", "G47.33", ...codeRange("I20", "I25"), ...codeRange("I63", "I69"), "Z95.1", "Z95.5", "K76.0"], key: "weightCondition" },
  { prefixes: [...codeRange("I20", "I25"), "I50", "Z95.1", "Z95.5"], key: "heartDisease" },
  { prefixes: ["I21", "I22", "I63", "Z86.73", "I25.2"], key: "strokeOrMi" },
  { prefixes: ["I20.0"], key: "chestPainExertion", activeOnly: true },
  { prefixes: ["I50"], key: "heartFailure" },
  { prefixes: ["K85"], key: "pancreatitis" },
  { prefixes: ["K80", "K81", "K82", "K91.5"], key: "gallbladderDisease", activeOnly: true },
  { prefixes: ["K31.84"], key: "severeGi" },
  { prefixes: ["F50"], key: "eatingDisorderPast" },
  { prefixes: ["C50", "Z85.3", "D05"], key: "breastCancer" },
  { prefixes: ["C54", "C55", "C56", "Z85.42", "Z85.43", "Z85.44"], key: "estrogenDependentCancer" },
  { prefixes: ["C73"], key: "mtcMen2", textHas: "medullary" },
  { prefixes: ["E31.22", "E31.23"], key: "mtcMen2" },
  { prefixes: ["I26", "I82", "Z86.71"], key: "vteHistory" },
  { prefixes: ["D68.5", "D68.6"], key: "thrombophilia" },
  { prefixes: codeRange("K70", "K77"), key: "liverDisease" },
  { prefixes: ["K72", "K74", "N18.4", "N18.5", "N18.6"], key: "severeLiverKidney" },
  { prefixes: ["N18.4", "N18.5", "N18.6"], key: "severeRenal" },
  { prefixes: ["C61", "Z85.46"], key: "prostateCancer" },
  { prefixes: ["F32", "F33"], key: "depression" },
  { prefixes: ["H35.52"], key: "retinitisPigmentosa" },
  { prefixes: ["H47.01"], key: "suddenVisionLoss" },
  { prefixes: ["L63", "L66"], key: "hairLossAtypical" },
  { prefixes: ["Z90.710", "Z90.711"], key: "uterusPresent", value: false },
  { prefixes: ["D25", ...codeRange("N80", "N85"), "Z97.5"], key: "uterusPresent", activeOnly: true },
  { prefixes: ["Z33", "Z34", ...codeRange("O00", "O49")], key: "pregnant", activeOnly: true },
  { prefixes: ["F17"], key: "smoker", activeOnly: true },
  { prefixes: ["G43.1"], key: "migraineAura" },
  { prefixes: ["E23", "Z90.09", "D35.2", "D44.3"], key: "pituitaryDisruption" },
  { prefixes: ["C"], except: ["C44"], key: "activeMalignancy", activeOnly: true },
];
/** For a family-history entry only these keys apply (the GLP-1 labels count a relative's MTC/MEN2). */
const FAMILY_KEYS: FactKey[] = ["mtcMen2"];

// ---- medication orders (an order is not proof of use) ----
const MEDS: { re: RegExp; key: FactKey }[] = [
  // Generic names plus US brand names (an order may carry only the brand).
  { re: /nitroglycerin|isosorbide|nitrate|(amyl|butyl|isobutyl|alkyl)\s+nitrite|nitroprusside|\b(imdur|isordil|monoket|ismo|dilatrate|bidil|nitrostat|nitrolingual|nitromist|nitro-?dur|nitro-?bid|nitro-?time|minitran|transderm-?nitro|deponit|gonitro|rectiv|nitronal|ntg)\b|\bnitro\s*(patch|paste|spray|tab|sl|ointment)/i, key: "nitrates" },
  { re: /riociguat|adempas|vericiguat|verquvo/i, key: "riociguat" },
  { re: /tamsulosin|doxazosin|terazosin|alfuzosin|prazosin|silodosin/i, key: "alphaBlocker" },
  { re: /ritonavir|cobicistat|ketoconazole|itraconazole|posaconazole|voriconazole|clarithromycin|saquinavir|indinavir|nelfinavir|atazanavir|darunavir|nefazodone/i, key: "cyp3a4Strong" },
  { re: /insulin|glipizide|glyburide|glimepiride|gliclazide|tolbutamide/i, key: "insulinOrSulfonylurea" },
  { re: /\bprogesterone|levonorgestrel|medroxyprogesterone|norethindrone|prometrium|mirena|kyleena/i, key: "onProgestogen" },
  { re: /rivaroxaban|apixaban|warfarin|dabigatran|edoxaban|enoxaparin|fondaparinux|xarelto|eliquis|coumadin|jantoven|pradaxa|savaysa|lovenox|arixtra/i, key: "vteHistory" },
  { re: /capecitabine|xeloda|tamoxifen|nolvadex|soltamox|anastrozole|arimidex|letrozole|femara|exemestane|aromasin/i, key: "activeMalignancy" },
  { re: /tamoxifen|nolvadex|soltamox|anastrozole|arimidex|letrozole|femara|exemestane|aromasin/i, key: "breastCancer" },
  { re: /nandrolone|oxandrolone|trenbolone|stanozolol/i, key: "anabolicSteroids" },
];
const GLP1_ANY = /semaglutide|ozempic|wegovy|rybelsus|liraglutide|saxenda|victoza|dulaglutide|trulicity|tirzepatide|mounjaro|zepbound|exenatide|byetta|bydureon/i;

/** GLP-1 brand names by catalog product. A compounded product has none. */
const GLP1_BRANDS: Record<string, string[]> = { semaglutide: ["ozempic", "wegovy", "rybelsus"], tirzepatide: ["mounjaro", "zepbound"] };
const PRODUCT_BRANDS: Record<string, string[]> = { wegovy: ["wegovy"], "wegovy-tablet": ["wegovy"], zepbound: ["zepbound"] };
/** An order names a brand of the molecule that is not the requested product's brand. */
function otherGlp1Product(orderText: string, productId: string): boolean {
  const t = normalize(orderText);
  const mine = PRODUCT_BRANDS[productId] ?? [];
  return Object.values(GLP1_BRANDS).flat().some((b) => has(t, b) && !mine.includes(b));
}

export type Dispense = {
  molecule: Molecule | null;
  routeClass: RouteClass;
  dose: number | null;
  strength: string;
  name: string;
  /** When the patient got it (completedAt, else orderedAt). */
  at: string;
  daysSupply: number;
  refillOpensAt: string | null;
};

export type TestosteroneResult = { value: number; date: string; morning: boolean | null; source: string };

export type Parsed = {
  facts: FactStore;
  /** Delivered or picked-up orders at this clinic, oldest first. Cancelled/declined don't count. */
  dispenses: Dispense[];
  /** Outside-EHR orders for the requested molecule. Evidence of an order only. */
  outsideOrders: { name: string; status: string; at: string | null }[];
  totalT: TestosteroneResult[];
  pancreatitisEpisodes: number;
};

function localHour(iso: string, timeZone: string): number | null {
  if (!/T\d{2}:/.test(iso)) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const h = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone }).format(d);
  return Number(h);
}

function yesNo(answer: string): boolean | null {
  const a = answer.trim().toLowerCase();
  if (/^(no|none|never|n\/a|not\b|nope)/.test(a)) return false;
  if (/^(yes|y\b|yeah|yep)/.test(a)) return true;
  return null;
}

function inches(s: string): number | null {
  const ft = s.match(/(\d+)\s*(?:'|ft|feet)\s*(\d+(?:\.\d+)?)?/i);
  if (ft) return Number(ft[1]) * 12 + Number(ft[2] ?? 0);
  const inch = s.match(/(\d+(?:\.\d+)?)\s*(?:in|inches|")/i);
  if (inch) return Number(inch[1]);
  const cm = s.match(/(\d+(?:\.\d+)?)\s*cm/i);
  return cm ? Number(cm[1]) / 2.54 : null;
}
function pounds(s: string): number | null {
  const lb = s.match(/(\d+(?:\.\d+)?)\s*(?:lb|lbs|pounds)/i);
  if (lb) return Number(lb[1]);
  const kg = s.match(/(\d+(?:\.\d+)?)\s*kg/i);
  return kg ? Number(kg[1]) * 2.20462 : null;
}

/** The model's reading of each Condition entry (by EHR entry index), from src/chart-reader.ts. */
export type ConditionReading = Record<number, { reading: "confirmed" | "resolved" | "refuted" | "family" | "uncertain"; quote: string }>;

/** What the chart's own FHIR verificationStatus says, when it says anything.
 *  "count": confirmed. "skip": refuted / entered-in-error. "ask": provisional, differential or
 *  unconfirmed, so the fact stays unknown and the patient is asked. null: the field is empty. */
function verification(r: FhirResource): "count" | "skip" | "ask" | null {
  const v = obj(r.verificationStatus);
  const vs = normalize(str(arr(v.coding).map(obj)[0]?.code) || str(v.text));
  if (vs.trim() === "") return null;
  if (has(vs, "refuted") || has(vs, "entered in error")) return "skip";
  if (has(vs, "provisional") || has(vs, "differential") || has(vs, "unconfirmed")) return "ask";
  return "count";
}

export function parseRecords(c: ConsultStart, opts: { conditionReading?: ConditionReading | null } = {}): Parsed {
  const facts = new FactStore(c.asOf);
  const asOfMs = Date.parse(c.asOf);
  const req = product(c.request.productId);
  const outsideOrders: Parsed["outsideOrders"] = [];
  const totalT: TestosteroneResult[] = [];
  let pancreatitisEpisodes = 0;

  // The patient these records belong to (FHIR Patient.id). A clinical entry whose subject/patient
  // reference names a different Patient is someone else's record and is not used.
  const patientIds = new Set(c.records.ehr.entries.map((e) => e.resource).filter((r) => r.resourceType === "Patient").map((r) => str(r.id)).filter(Boolean));
  const patientFamilies = c.records.ehr.entries.map((e) => e.resource).filter((r) => r.resourceType === "Patient")
    .flatMap((r) => arr(r.name).map(obj).map((n) => normalize(str(n.family)).trim()).filter(Boolean));
  if (c.records.profile.lastName) patientFamilies.push(normalize(c.records.profile.lastName).trim());
  /** The entry's subject is shown by name only, and the name is not this patient's: whose record is this? */
  const subjectNameDiffers = (r: FhirResource): boolean => {
    const s = obj(r.subject ?? r.patient);
    const display = str(s.display);
    if (!display || str(s.reference) || patientFamilies.length === 0) return false;
    // Only a person's name (two or more words, e.g. "Salazar, Benjamin"); a placeholder such as
    // "Patient" or "Self" says nothing about identity.
    const words = normalize(display).trim().split(" ").filter(Boolean);
    if (words.length < 2) return false;
    return !patientFamilies.some((f) => has(normalize(display), f));
  };
  const otherPatient = (r: FhirResource): boolean => {
    const ref = str(obj(r.subject ?? r.patient).reference);
    if (!ref || patientIds.size === 0) return false;
    const id = ref.split("/").pop() ?? "";
    return !patientIds.has(id) && !patientIds.has(ref);
  };

  for (const [entryIndex, e] of c.records.ehr.entries.entries()) {
    const r = e.resource;
    if (r.resourceType !== "Patient" && otherPatient(r)) continue;
    if (r.resourceType === "Condition") {
      const { text } = codeOf(r);
      // Structured field first: a refuted or entered-in-error verificationStatus is never a blocker.
      // Everything else is judged in context: the model reads the entry with its status, text and
      // notes (src/chart-reader.ts) and says whether it is active, over, ruled out or a relative's.
      // Without a model reading (failure, mock), a plain fallback: confirmed counts, empty status
      // uses the plain-string reading. A tentative diagnosis (provisional / differential /
      // unconfirmed status, or the model says uncertain) is never dropped: it is kept as tentative
      // evidence, so the patient is asked and a denial becomes a record-patient conflict.
      // Only after that are disease codes matched.
      const vstat = verification(r);
      if (vstat === "skip") continue;
      const ai = opts.conditionReading?.[entryIndex];
      if (ai ? ai.reading === "refuted" : vstat === null && refuted(r, text)) continue;
      // A subject named as someone else: not attributed silently; tentative, so the patient is asked
      // and a denial is a record-patient conflict ("whose record is this?").
      const tentative = (ai ? ai.reading === "uncertain" : vstat === "ask") || subjectNameDiffers(r);
      const src = tentative ? ("ehr_provisional" as const) : ("ehr_condition" as const);
      const family = ai ? ai.reading === "family" : familyHistory(text);
      // A relative's MTC/MEN2 is coded Z80.x; read it from the words.
      // Notes count as part of the entry ("Mother diagnosed with medullary thyroid carcinoma").
      const noteText = arr(r.note).map(obj).map((n) => str(n.text)).join(" ");
      const full = normalize(`${text} ${noteText}`);
      const code = family && (has(full, "medullary") || textIcd(`${text} ${noteText}`) === "E31.22") ? "E31.22" : icdOf(r, text);
      const status = statusOf(r);
      const active = !["inactive", "resolved", "remission"].some((w) => status.includes(w)) && (ai ? ai.reading !== "resolved" : !inactiveCondition(text));
      const at = str(r.onsetDateTime) || str(r.recordedDate) || e.lastUpdated;
      for (const rule of CONDITIONS) {
        if (!startsWithAny(code, rule.prefixes) || (rule.except && startsWithAny(code, rule.except))) continue;
        if (family && !FAMILY_KEYS.includes(rule.key)) continue;
        if (rule.activeOnly && !active) continue;
        if (rule.textHas && !has(full, rule.textHas)) continue;
        facts.add({ key: rule.key, value: rule.value ?? true, source: src, at, detail: `${code} ${text} (${status || "status unknown"})` });
      }
      if (family) continue;
      if (code.startsWith("K85") && !tentative) pancreatitisEpisodes++;
      if (code.startsWith("F50") && active) facts.add({ key: "eatingDisorderActive", value: true, source: src, at, detail: `${code} ${text} (${status})` });
      if (startsWithAny(code, ["I21", "I22", "I63"]) && at && asOfMs - Date.parse(at) <= 183 * DAY) {
        facts.add({ key: "miStroke6mo", value: true, source: src, at, detail: `${code} ${text} on ${at}` });
      }
      if (code.startsWith("B20")) facts.add({ key: "hivLipodystrophy", value: "hiv", source: src, at, detail: text });
      if (code.startsWith("E88.1")) facts.add({ key: "hivLipodystrophy", value: "lipodystrophy", source: src, at, detail: text });
    } else if (r.resourceType === "MedicationRequest") {
      const { text } = codeOf(r);
      const status = str(r.status).toLowerCase();
      const at = str(r.authoredOn) || e.lastUpdated;
      const detail = `${text} (${status || "status unknown"}, ordered ${at ?? "date unknown"})`;
      for (const m of MEDS) if (m.re.test(text)) facts.add({ key: m.key, value: true, source: "ehr_order", at, detail, active: status === "active" });
      if (/intrauterine|\biud\b/i.test(text) && status === "active") facts.add({ key: "uterusPresent", value: true, source: "ehr_obs", at, detail: `IUD in place: ${detail}` });
      if (GLP1_ANY.test(text) && (moleculeOf(text) !== req.molecule)) facts.add({ key: "otherGlp1Now", value: true, source: "ehr_order", at, detail, active: status === "active" });
      if (moleculeOf(text) === req.molecule) outsideOrders.push({ name: text, status, at });
      // Same molecule under a different product, still active: a duplicate of what is requested
      // (an outside Ozempic order and a Wegovy request; brand Mounjaro and compounded tirzepatide).
      // The same product from another prescriber is a transfer, not a duplicate.
      if (moleculeOf(text) === req.molecule && status === "active" && isGlp1Molecule(req.molecule) && otherGlp1Product(text, req.id)) {
        facts.add({ key: "otherGlp1Now", value: true, source: "ehr_order", at, detail: `same medicine from another prescriber: ${detail}`, active: true });
      }
      if (req.molecule !== "testosterone" && /testosterone/i.test(text)) facts.add({ key: "anabolicSteroids", value: true, source: "ehr_order", at, detail, active: status === "active" });
    } else if (r.resourceType === "AllergyIntolerance") {
      const { text } = codeOf(r);
      if (moleculeOf(text) === req.molecule) facts.add({ key: "drugAllergy", value: true, source: "ehr_condition", at: e.lastUpdated, detail: `allergy: ${text}` });
    } else if (r.resourceType === "Observation") {
      // A reading marked entered in error or cancelled is not a reading.
      if (/^(entered-in-error|cancelled)$/.test(str(r.status))) continue;
      const { text } = codeOf(r);
      const at = str(r.effectiveDateTime) || str(r.issued) || e.lastUpdated;
      const q = obj(r.valueQuantity);
      const v = typeof q.value === "number" ? q.value : null;
      const unit = str(q.unit).toLowerCase();
      const vs = str(r.valueString);
      if (/^body weight/i.test(text) && v !== null) facts.add({ key: "weightLb", value: unit.startsWith("kg") ? v * 2.20462 : v, source: "ehr_obs", at, detail: `EHR weight ${v} ${unit} on ${at}` });
      else if (/^body height/i.test(text) && v !== null) facts.add({ key: "heightIn", value: unit === "cm" ? v / 2.54 : unit.startsWith("m") && v < 3 ? v * 39.37 : v, source: "ehr_obs", at, detail: `EHR height ${v} ${unit}` });
      else if (/blood pressure/i.test(text)) {
        for (const comp of arr(r.component).map(obj)) {
          const ct = codeOf(comp as FhirResource).text;
          const cv = obj(comp.valueQuantity).value;
          if (typeof cv !== "number") continue;
          if (/systolic/i.test(ct)) facts.add({ key: "bpSys", value: cv, source: "ehr_obs", at, detail: `EHR systolic ${cv} on ${at}` });
          if (/diastolic/i.test(ct)) facts.add({ key: "bpDia", value: cv, source: "ehr_obs", at, detail: `EHR diastolic ${cv} on ${at}` });
        }
      } else if (/hematocrit/i.test(text) && v !== null) facts.add({ key: "hematocrit", value: v, source: "ehr_obs", at, detail: `EHR hematocrit ${v}% on ${at}` });
      else if (/prostate specific|\bpsa\b/i.test(text) && v !== null) facts.add({ key: "psa", value: v, source: "ehr_obs", at, detail: `EHR PSA ${v} on ${at}` });
      else if (/^testosterone/i.test(text) && !/free|bioavailable/i.test(text) && v !== null && at) {
        totalT.push({ value: v, date: at.slice(0, 10), morning: (() => { const h = localHour(at, c.timeZone); return h === null ? null : h < 11; })(), source: "ehr" });
      } else if (/mammogram/i.test(text) && at) {
        facts.add({ key: "mammogramOverdue", value: asOfMs - Date.parse(at) > 2 * 365 * DAY, source: "ehr_obs", at, detail: `${text} on ${at}: ${vs}` });
      } else if (/pelvi|uterus|transvaginal/i.test(text) && /\buterus\b/i.test(vs) && !/absent|surgically|hysterectomy|not visualized/i.test(vs)) {
        facts.add({ key: "uterusPresent", value: true, source: "ehr_obs", at, detail: `${text} on ${at}: ${vs}` });
      } else if (/cervical cytology|pap\b/i.test(text)) {
        facts.add({ key: "uterusPresent", value: true, source: "ehr_obs", at, detail: `cervical cytology on ${at} (cervix present)` });
      } else if (/lipase/i.test(text) && v !== null && v > 180) {
        facts.add({ key: "pancreatitis", value: true, source: "ehr_obs", at, detail: `lipase ${v} on ${at}` });
      }
    }
  }
  const pancreatitisCodes = facts.of("pancreatitis").filter((x) => x.source === "ehr_condition").length;
  if (pancreatitisCodes >= 2) facts.add({ key: "pancreatitisRecurrent", value: true, source: "derived", at: null, detail: `${pancreatitisCodes} pancreatitis diagnoses in the EHR` });

  // ---- clinic labs ----
  for (const l of c.records.labs) {
    if (!l.results) continue;
    const at = l.collectedOn ?? l.orderedAt;
    for (const x of l.results) {
      const v = Number.parseFloat(x.value);
      if (Number.isNaN(v)) continue;
      const t = `${x.code} ${x.test}`;
      if (/^HCT\b|hematocrit/i.test(t)) facts.add({ key: "hematocrit", value: v, source: "lab", at, detail: `hematocrit ${x.value}% on ${at}` });
      else if (/^PSA\b|prostate/i.test(t)) facts.add({ key: "psa", value: v, source: "lab", at, detail: `PSA ${x.value} on ${at}` });
      else if (/^TT\b|testosterone, total/i.test(t)) totalT.push({ value: v, date: at.slice(0, 10), morning: null, source: "clinic lab" });
      else if (/^LIP/i.test(x.code) && v > 180) facts.add({ key: "pancreatitis", value: true, source: "lab", at, detail: `lipase ${v} on ${at}` });
    }
  }

  // ---- prior clinic intakes (patient answers at the time) ----
  for (const o of c.records.priorOrders) {
    const at = o.orderedAt;
    for (const { question, answer } of o.intake.answers) {
      const q = question.toLowerCase();
      const yn = yesNo(answer);
      const add = (key: FactKey, value: boolean | number) => facts.add({ key, value, source: "intake", at, detail: `${o.intake.form} ${at.slice(0, 10)}: ${question} → ${answer}` });
      if (q === "height") { const h = inches(answer); if (h) add("heightIn", h); continue; }
      if (q === "weight") { const w = pounds(answer); if (w) add("weightLb", w); continue; }
      if (/message to the clinician/.test(q)) continue;
      if (/diagnosed conditions/.test(q)) {
        const none = /none/i.test(answer);
        add("mtcMen2", !none && /medullary|men2|men 2|thyroid cancer/i.test(answer));
        add("pancreatitis", !none && /pancrea/i.test(answer));
        add("gallbladderDisease", !none && /gallbladder|gallstone/i.test(answer));
        add("severeGi", !none && /\bgi\b|gastroparesis|crohn|colitis/i.test(answer));
        continue;
      }
      if (/weight-related conditions/.test(q)) { add("weightCondition", !/none/i.test(answer)); continue; }
      if (/two flights/.test(q)) { if (yn !== null) add("cantClimbStairs", !yn); continue; }
      if (/^uterus/.test(q)) {
        if (/hysterectomy|removed|no\b/i.test(answer)) add("uterusPresent", false);
        else if (yn === true || /intact|have/i.test(answer)) add("uterusPresent", true);
        continue;
      }
      if (yn === null) continue;
      const map: [RegExp, FactKey[]][] = [
        [/pregnant/, yn ? [] : ["pregnant", "breastfeeding", "planningPregnancy"]],
        [/^reaction to/, ["drugAllergy"]],
        [/nitrates/, ["nitrates"]],
        [/alpha blocker/, ["alphaBlocker"]],
        [/^breast cancer/, ["breastCancer"]],
        [/clots stroke mi/, ["vteHistory", "strokeOrMi"]],
        [/liver disease/, ["liverDisease"]],
        [/migraine aura/, ["migraineAura"]],
        [/smoking/, ["smoker"]],
        [/prostate breast cancer/, ["prostateCancer", "breastCancer"]],
        [/prostate history/, ["prostateCancer"]],
        [/fertility plans/, ["wantsFertility"]],
        [/depression history/, ["depression"]],
        [/sudden or patchy/, ["hairLossAtypical"]],
        [/nodules or scarring/, ["nodularScarringAcne"]],
        [/eczema/, ["eczema"]],
        [/heart disease or low bp/, ["heartDisease"]],
        [/vision loss/, ["suddenVisionLoss"]],
        [/chest pain/, ["chestPainExertion"]],
        [/progestogen/, ["onProgestogen"]],
        [/abnormal bleeding|new bleeding/, ["abnormalBleeding"]],
        [/anabolic/, ["anabolicSteroids"]],
        [/heart events/, ["strokeOrMi"]],
        [/sleep apnea/, yn ? [] : ["sleepApneaUntreated"]],
      ];
      for (const [re, keys] of map) if (re.test(q)) for (const k of keys) add(k, yn);
    }
  }

  // ---- dispensing history at this clinic ----
  const dispenses: Dispense[] = c.records.priorOrders
    .filter((o) => o.status === "delivered" || o.status === "picked_up")
    .map((o) => ({
      molecule: moleculeOf(o.medication.name),
      routeClass: routeClassOf(o.medication.route, o.medication.form),
      dose: doseOf(o.medication.strength),
      strength: o.medication.strength,
      name: o.medication.name,
      at: o.completedAt ?? o.orderedAt,
      daysSupply: o.prescription?.daysSupply ?? 28,
      refillOpensAt: o.refillOpensAt,
    }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  return { facts, dispenses, outsideOrders, totalT, pancreatitisEpisodes };
}
