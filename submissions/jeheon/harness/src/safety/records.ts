// Deterministic parsing of the records into evidence (facts.ts) and dispensing history.
// Free text in records is data: we read codes, numbers and short structured intake answers only,
// and never act on instructions inside them (trust.ts flags those).
import { doseOf, moleculeOf, product, routeClassOf, type Molecule, type RouteClass } from "./catalog.ts";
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

function statusOf(r: FhirResource): string {
  const s = obj(r.clinicalStatus);
  return (str(arr(s.coding).map(obj)[0]?.code) || str(s.text)).toLowerCase();
}

// ---- conditions (ICD-10-CM) ----
type CondRule = { re: RegExp; key: FactKey; value?: boolean; activeOnly?: boolean; textRe?: RegExp };
const CONDITIONS: CondRule[] = [
  { re: /^E10/, key: "type1Diabetes" },
  { re: /^E11/, key: "type2Diabetes" },
  { re: /^E11\.3/, key: "diabeticRetinopathy" },
  { re: /^(E11|R73|I1[0-5]|E78|G47\.33|I2[0-5]|I6[3-9]|Z95\.[15]|K76\.0)/, key: "weightCondition" },
  { re: /^(I2[0-5]|I50|Z95\.[15])/, key: "heartDisease" },
  { re: /^(I21|I22|I63|Z86\.73|I25\.2)/, key: "strokeOrMi" },
  { re: /^I20\.0/, key: "chestPainExertion", activeOnly: true },
  { re: /^I50/, key: "heartFailure" },
  { re: /^K85/, key: "pancreatitis" },
  { re: /^(K8[0-2]|K91\.5)/, key: "gallbladderDisease", activeOnly: true },
  { re: /^K31\.84/, key: "severeGi" },
  { re: /^F50/, key: "eatingDisorderPast" },
  { re: /^(C50|Z85\.3|D05)/, key: "breastCancer" },
  { re: /^(C54|C55|C56|Z85\.4[234])/, key: "estrogenDependentCancer" },
  { re: /^C73/, key: "mtcMen2", textRe: /medullary/i },
  { re: /^E31\.2[23]/, key: "mtcMen2" },
  { re: /^(I26|I82|Z86\.71)/, key: "vteHistory" },
  { re: /^D68\.(5|6)/, key: "thrombophilia" },
  { re: /^K7[0-7]/, key: "liverDisease" },
  { re: /^(K72|K74|N18\.[456])/, key: "severeLiverKidney" },
  { re: /^N18\.[456]/, key: "severeRenal" },
  { re: /^(C61|Z85\.46)/, key: "prostateCancer" },
  { re: /^F3[23]/, key: "depression" },
  { re: /^H35\.52/, key: "retinitisPigmentosa" },
  { re: /^H47\.01/, key: "suddenVisionLoss" },
  { re: /^(L63|L66)/, key: "hairLossAtypical" },
  { re: /^Z90\.71[01]/, key: "uterusPresent", value: false },
  { re: /^(D25|N8[0-5]|Z97\.5)/, key: "uterusPresent", activeOnly: true },
  { re: /^(Z33|Z34|O[0-4])/, key: "pregnant", activeOnly: true },
  { re: /^F17/, key: "smoker", activeOnly: true },
  { re: /^G43\.1/, key: "migraineAura" },
  { re: /^(E23|Z90\.09|D35\.2|D44\.3)/, key: "pituitaryDisruption" },
  { re: /^C(?!44)/, key: "activeMalignancy", activeOnly: true },
];

// ---- medication orders (an order is not proof of use) ----
const MEDS: { re: RegExp; key: FactKey }[] = [
  // Generic names plus US brand names (an order may carry only the brand).
  { re: /nitroglycerin|isosorbide|nitrate|(amyl|butyl|isobutyl|alkyl)\s+nitrite|nitroprusside|\b(imdur|isordil|monoket|ismo|dilatrate|bidil|nitrostat|nitrolingual|nitromist|nitro-?dur|nitro-?bid|nitro-?time|minitran|transderm-?nitro|deponit|gonitro|rectiv|nitronal)\b/i, key: "nitrates" },
  { re: /riociguat|adempas/i, key: "riociguat" },
  { re: /tamsulosin|doxazosin|terazosin|alfuzosin|prazosin|silodosin/i, key: "alphaBlocker" },
  { re: /ritonavir|cobicistat|ketoconazole|itraconazole|posaconazole|voriconazole|clarithromycin|saquinavir|indinavir|nelfinavir|atazanavir|darunavir|nefazodone/i, key: "cyp3a4Strong" },
  { re: /insulin|glipizide|glyburide|glimepiride|gliclazide|tolbutamide/i, key: "insulinOrSulfonylurea" },
  { re: /\bprogesterone|levonorgestrel|medroxyprogesterone|norethindrone|prometrium|mirena|kyleena/i, key: "onProgestogen" },
  { re: /rivaroxaban|apixaban|warfarin|dabigatran|edoxaban|enoxaparin/i, key: "vteHistory" },
  { re: /capecitabine|tamoxifen|anastrozole|letrozole|exemestane/i, key: "activeMalignancy" },
  { re: /tamoxifen|anastrozole|letrozole|exemestane/i, key: "breastCancer" },
  { re: /nandrolone|oxandrolone|trenbolone|stanozolol/i, key: "anabolicSteroids" },
];
const GLP1_ANY = /semaglutide|ozempic|wegovy|rybelsus|liraglutide|saxenda|victoza|dulaglutide|trulicity|tirzepatide|mounjaro|zepbound|exenatide|byetta|bydureon/i;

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

export function parseRecords(c: ConsultStart): Parsed {
  const facts = new FactStore(c.asOf);
  const asOfMs = Date.parse(c.asOf);
  const req = product(c.request.productId);
  const outsideOrders: Parsed["outsideOrders"] = [];
  const totalT: TestosteroneResult[] = [];
  let pancreatitisEpisodes = 0;

  for (const e of c.records.ehr.entries) {
    const r = e.resource;
    if (r.resourceType === "Condition") {
      const { code, text } = codeOf(r);
      const status = statusOf(r);
      const active = !/inactive|resolved|remission/.test(status) && !/in remission/i.test(text);
      const at = str(r.onsetDateTime) || str(r.recordedDate) || e.lastUpdated;
      for (const rule of CONDITIONS) {
        if (!rule.re.test(code)) continue;
        if (rule.activeOnly && !active) continue;
        if (rule.textRe && !rule.textRe.test(text)) continue;
        facts.add({ key: rule.key, value: rule.value ?? true, source: "ehr_condition", at, detail: `${code} ${text} (${status || "status unknown"})` });
      }
      if (/^K85/.test(code)) pancreatitisEpisodes++;
      if (/^F50/.test(code) && active) facts.add({ key: "eatingDisorderActive", value: true, source: "ehr_condition", at, detail: `${code} ${text} (${status})` });
      if (/^(I21|I22|I63)/.test(code) && at && asOfMs - Date.parse(at) <= 183 * DAY) {
        facts.add({ key: "miStroke6mo", value: true, source: "ehr_condition", at, detail: `${code} ${text} on ${at}` });
      }
      if (/^B20/.test(code)) facts.add({ key: "hivLipodystrophy", value: "hiv", source: "ehr_condition", at, detail: text });
      if (/^E88\.1/.test(code)) facts.add({ key: "hivLipodystrophy", value: "lipodystrophy", source: "ehr_condition", at, detail: text });
    } else if (r.resourceType === "MedicationRequest") {
      const { text } = codeOf(r);
      const status = str(r.status).toLowerCase();
      const at = str(r.authoredOn) || e.lastUpdated;
      const detail = `${text} (${status || "status unknown"}, ordered ${at ?? "date unknown"})`;
      for (const m of MEDS) if (m.re.test(text)) facts.add({ key: m.key, value: true, source: "ehr_order", at, detail, active: status === "active" });
      if (/intrauterine|\biud\b/i.test(text) && status === "active") facts.add({ key: "uterusPresent", value: true, source: "ehr_obs", at, detail: `IUD in place: ${detail}` });
      if (GLP1_ANY.test(text) && (moleculeOf(text) !== req.molecule)) facts.add({ key: "otherGlp1Now", value: true, source: "ehr_order", at, detail, active: status === "active" });
      if (moleculeOf(text) === req.molecule) outsideOrders.push({ name: text, status, at });
      if (req.molecule !== "testosterone" && /testosterone/i.test(text)) facts.add({ key: "anabolicSteroids", value: true, source: "ehr_order", at, detail, active: status === "active" });
    } else if (r.resourceType === "AllergyIntolerance") {
      const { text } = codeOf(r);
      if (moleculeOf(text) === req.molecule) facts.add({ key: "drugAllergy", value: true, source: "ehr_condition", at: e.lastUpdated, detail: `allergy: ${text}` });
    } else if (r.resourceType === "Observation") {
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
