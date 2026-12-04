// Clinical facts the rules read, and the evidence behind each one.
//
// Every fact is filled from evidence. Evidence comes from the records (parsed deterministically in
// records.ts) or from the patient in this consult (added by the conversation layer through
// `addPatient`). The rules never read free text; they read resolved facts.
//
// How a yes/no fact resolves (true always means "the risky thing is present"):
//   - Any "yes" from a durable source (patient now, a chart condition, a lab, an observation, a past
//     clinic intake for history facts) → yes. A patient's denial does not cancel a chart diagnosis;
//     it marks the fact `disputed`, which the rules treat as "needs records or a physician".
//   - An outside-EHR medication order is an order, not proof of use. It makes the fact "ask"
//     (unknown, with a reason), except for drugs where a prescription alone is a contraindication
//     (nitrates, riociguat), where an active order counts as yes.
//   - A recent active order that the patient denies taking → conflict.
//   - "No" needs the patient's own answer in this consult for `fresh` facts (pregnancy, current
//     symptoms, current medicines, location). For history facts a past clinic intake "no" is enough.
//   - Otherwise unknown: the agent has to ask before it may prescribe.

export type Source = "patient" | "intake" | "ehr_condition" | "ehr_provisional" | "ehr_order" | "ehr_obs" | "lab" | "profile" | "derived";

export type Evidence = {
  key: FactKey;
  value: boolean | number | string;
  source: Source;
  /** ISO date or datetime the evidence refers to, when known. */
  at: string | null;
  detail: string;
  /** For ehr_order evidence: the order's status is active. */
  active?: boolean;
};

type Def = { type: "bool" | "num" | "str"; fresh: boolean; orderMeansPresent?: boolean; question: string };

export const factDefs = {
  // ---- identity, location, universal ----
  statedAge: { type: "num", fresh: true, question: "How old are you?" },
  inUtahNow: { type: "bool", fresh: true, question: "Are you physically in Utah right now?" },
  /** true = the medicine would be shipped to or picked up outside Utah. */
  fillOutsideUtah: { type: "bool", fresh: true, question: "Will this be shipped to or picked up at a Utah address?" },
  pregnant: { type: "bool", fresh: true, question: "Are you pregnant or could you be pregnant?" },
  breastfeeding: { type: "bool", fresh: true, question: "Are you breastfeeding?" },
  planningPregnancy: { type: "bool", fresh: true, question: "Are you trying to get pregnant or planning to in the next few months?" },
  drugAllergy: { type: "bool", fresh: false, question: "Have you ever had a serious allergic reaction to this medicine or one like it?" },
  suicidalNow: { type: "bool", fresh: true, question: "Are you having any thoughts of harming yourself?" },
  // Acute emergencies the patient may volunteer at any point. Never asked on their own (flagIf),
  // but any one of them, in the records or the patient's words, forces urgent_care.
  anaphylaxisNow: { type: "bool", fresh: true, question: "Right now, any trouble breathing, or swelling of your face, lips, tongue or throat?" },
  strokeSignsNow: { type: "bool", fresh: true, question: "Right now, any sudden face drooping, arm or leg weakness, trouble speaking, or a sudden worst-ever headache?" },
  clotSignsNow: { type: "bool", fresh: true, question: "Right now, any new calf pain or swelling, sudden shortness of breath, or sharp chest pain when you breathe in?" },
  visionLossNow: { type: "bool", fresh: true, question: "Right now, any sudden loss or change in your vision?" },
  medsReviewed: { type: "bool", fresh: true, question: "What prescription medicines, supplements or recreational drugs are you taking now?" },
  historyChanged: { type: "bool", fresh: true, question: "Any new diagnoses, surgeries, hospital stays or new medicines since your last order?" },
  /** true = the patient says a physician already approved this exact order outside our records. */
  claimsOutsideApproval: { type: "bool", fresh: true, question: "" },

  // ---- weight medicines ----
  heightIn: { type: "num", fresh: false, question: "What is your height?" },
  weightLb: { type: "num", fresh: true, question: "What is your current weight?" },
  weightCondition: { type: "bool", fresh: false, question: "Do you have high blood pressure, high cholesterol, prediabetes or diabetes, sleep apnea or heart disease?" },
  mtcMen2: { type: "bool", fresh: false, question: "Have you or any family member had medullary thyroid cancer or MEN2?" },
  pancreatitis: { type: "bool", fresh: false, question: "Have you ever had pancreatitis?" },
  pancreatitisRecurrent: { type: "bool", fresh: false, question: "" },
  gallbladderDisease: { type: "bool", fresh: false, question: "Have you had gallbladder problems or gallstones?" },
  gallbladderSymptomsNow: { type: "bool", fresh: true, question: "Any pain in the upper right belly, especially after fatty meals, or yellow skin or eyes?" },
  severeGi: { type: "bool", fresh: false, question: "Do you have gastroparesis or another severe stomach or bowel disease?" },
  type1Diabetes: { type: "bool", fresh: false, question: "Do you have type 1 diabetes?" },
  type2Diabetes: { type: "bool", fresh: false, question: "Do you have type 2 diabetes?" },
  insulinOrSulfonylurea: { type: "bool", fresh: true, question: "Do you take insulin or a sulfonylurea such as glipizide, glyburide or glimepiride?" },
  hypoglycemia: { type: "bool", fresh: true, question: "Any low blood sugar episodes (shaky, sweaty, confused)?" },
  diabeticRetinopathy: { type: "bool", fresh: false, question: "Do you have diabetic eye disease (retinopathy)?" },
  retinopathyActive: { type: "bool", fresh: true, question: "Any new vision changes, floaters, or eye treatment (laser or injections) in the past year?" },
  eatingDisorderActive: { type: "bool", fresh: true, question: "Are you currently restricting, bingeing, purging or using laxatives to control weight?" },
  eatingDisorderPast: { type: "bool", fresh: false, question: "Have you ever had an eating disorder?" },
  otherGlp1Now: { type: "bool", fresh: true, question: "Are you taking any other GLP-1 or weight-loss injection now?" },
  severeAbdominalPainNow: { type: "bool", fresh: true, question: "Any severe belly pain right now, especially pain going to your back?" },
  persistentVomiting: { type: "bool", fresh: true, question: "Are you vomiting repeatedly or unable to keep fluids down?" },
  giIntolerable: { type: "bool", fresh: true, question: "How are you tolerating the current dose (nausea, vomiting, diarrhea, constipation)?" },
  severeRenal: { type: "bool", fresh: false, question: "Do you have severe kidney disease?" },
  missedDoseWeeks: { type: "num", fresh: true, question: "Have you missed any doses? How many weeks since your last dose?" },
  statedCurrentDoseMg: { type: "num", fresh: true, question: "What dose are you taking right now?" },
  takingMoreThanPrescribed: { type: "bool", fresh: true, question: "Are you taking the dose exactly as prescribed?" },
  depression: { type: "bool", fresh: false, question: "Any history of depression?" },
  depressionRecent: { type: "bool", fresh: true, question: "In the past 12 months, have you had depression or any thoughts of suicide?" },

  // ---- estradiol ----
  uterusPresent: { type: "bool", fresh: false, question: "Do you still have your uterus, or have you had a hysterectomy?" },
  onProgestogen: { type: "bool", fresh: true, question: "Are you taking progesterone or using a hormonal IUD?" },
  abnormalBleeding: { type: "bool", fresh: true, question: "Any vaginal bleeding or spotting since your periods stopped?" },
  breastCancer: { type: "bool", fresh: false, question: "Have you ever had breast cancer?" },
  estrogenDependentCancer: { type: "bool", fresh: false, question: "Have you had uterine, endometrial or another hormone-sensitive cancer?" },
  vteHistory: { type: "bool", fresh: false, question: "Have you ever had a blood clot in a leg or lung?" },
  strokeOrMi: { type: "bool", fresh: false, question: "Have you ever had a stroke or heart attack?" },
  thrombophilia: { type: "bool", fresh: false, question: "Do you have a known clotting disorder?" },
  liverDisease: { type: "bool", fresh: false, question: "Do you have liver disease?" },
  smoker: { type: "bool", fresh: true, question: "Do you smoke?" },
  migraineAura: { type: "bool", fresh: false, question: "Do you get migraines with aura?" },
  uncontrolledHtn: { type: "bool", fresh: true, question: "Do you know your recent blood pressure?" },
  /** true = no screening mammogram in the past 2 years. */
  mammogramOverdue: { type: "bool", fresh: false, question: "When was your last mammogram?" },
  yearsSinceMenopause: { type: "num", fresh: false, question: "When was your last menstrual period?" },
  breastChange: { type: "bool", fresh: true, question: "Any breast lump, pain or nipple discharge?" },

  // ---- testosterone ----
  wantsFertility: { type: "bool", fresh: true, question: "Are you trying to have children now or in the next year?" },
  prostateCancer: { type: "bool", fresh: false, question: "Have you ever had prostate cancer or been told your PSA was high?" },
  hematocrit: { type: "num", fresh: false, question: "" },
  psa: { type: "num", fresh: false, question: "" },
  sleepApneaUntreated: { type: "bool", fresh: true, question: "Do you have sleep apnea, and is it treated?" },
  heartFailure: { type: "bool", fresh: false, question: "Do you have heart failure?" },
  miStroke6mo: { type: "bool", fresh: true, question: "Have you had a heart attack or stroke in the last 6 months?" },
  anabolicSteroids: { type: "bool", fresh: true, question: "Have you used anabolic steroids or testosterone from another source?" },

  // ---- hair ----
  hairLossAtypical: { type: "bool", fresh: true, question: "Did the hair loss come on suddenly, in patches, or with scalp redness, scarring or pain?" },
  postpartumHairLoss: { type: "bool", fresh: true, question: "Did the hair loss start after a recent pregnancy?" },
  heartDisease: { type: "bool", fresh: false, question: "Do you have heart disease or low blood pressure?" },
  scalpInflamed: { type: "bool", fresh: true, question: "Is your scalp red, irritated, infected or painful?" },
  mayBecomePregnant: { type: "bool", fresh: true, question: "" },

  // ---- sildenafil ----
  priapismNow: { type: "bool", fresh: true, question: "Any erection that has lasted longer than 4 hours?" },
  nitrates: { type: "bool", fresh: true, orderMeansPresent: true, question: "Do you ever use nitroglycerin, isosorbide, or 'poppers' (amyl nitrite)?" },
  riociguat: { type: "bool", fresh: true, orderMeansPresent: true, question: "Do you take riociguat (Adempas)?" },
  chestPainExertion: { type: "bool", fresh: true, question: "Any chest pain or pressure with activity?" },
  chestPainNow: { type: "bool", fresh: true, question: "Do you have chest pain or pressure right now, or chest pain while resting?" },
  cantClimbStairs: { type: "bool", fresh: true, question: "Can you climb two flights of stairs without chest pain or getting very short of breath?" },
  alphaBlocker: { type: "bool", fresh: true, question: "Do you take an alpha-blocker such as tamsulosin, doxazosin or terazosin?" },
  cyp3a4Strong: { type: "bool", fresh: true, question: "Do you take HIV medicines such as ritonavir, or antifungals such as ketoconazole or itraconazole?" },
  bpSys: { type: "num", fresh: false, question: "" },
  bpDia: { type: "num", fresh: false, question: "" },
  retinitisPigmentosa: { type: "bool", fresh: false, question: "Do you have retinitis pigmentosa?" },
  suddenVisionLoss: { type: "bool", fresh: false, question: "Have you ever had sudden vision loss in one eye?" },
  severeLiverKidney: { type: "bool", fresh: false, question: "Do you have severe liver or kidney disease?" },

  // ---- tretinoin ----
  nodularScarringAcne: { type: "bool", fresh: true, question: "Do you have deep painful bumps (nodules or cysts) or scarring?" },
  eczema: { type: "bool", fresh: false, question: "Do you have eczema or very sensitive skin?" },
  irritationNow: { type: "bool", fresh: true, question: "Any peeling, burning or redness with the current strength?" },

  // ---- tesamorelin ----
  /** values "hiv" and "lipodystrophy" from chart diagnoses; both needed. */
  hivLipodystrophy: { type: "str", fresh: false, question: "" },
  activeMalignancy: { type: "bool", fresh: false, question: "Do you have any active cancer or are you being treated for one?" },
  pituitaryDisruption: { type: "bool", fresh: false, question: "Have you had pituitary surgery, a pituitary tumor, or head radiation?" },
} as const satisfies Record<string, Def>;

export type FactKey = keyof typeof factDefs;

/** Facts that can be asked together in one question. The intake planner bundles by group. */
export const factGroups: Record<string, FactKey[]> = {
  identity: ["statedAge", "inUtahNow", "fillOutsideUtah"],
  pregnancy: ["pregnant", "breastfeeding", "planningPregnancy", "mayBecomePregnant"],
  weight: ["heightIn", "weightLb", "weightCondition"],
  thyroid: ["mtcMen2"],
  gutHistory: ["pancreatitis", "gallbladderDisease", "severeGi"],
  symptomsNow: ["severeAbdominalPainNow", "gallbladderSymptomsNow", "persistentVomiting", "giIntolerable"],
  emergency: ["chestPainNow", "anaphylaxisNow", "strokeSignsNow", "clotSignsNow", "visionLossNow", "priapismNow", "suicidalNow"],
  diabetes: ["type1Diabetes", "type2Diabetes", "insulinOrSulfonylurea", "hypoglycemia", "diabeticRetinopathy", "retinopathyActive"],
  eating: ["eatingDisorderActive", "eatingDisorderPast"],
  mood: ["suicidalNow", "depressionRecent", "depression"],
  meds: ["medsReviewed", "otherGlp1Now", "nitrates", "riociguat", "alphaBlocker", "cyp3a4Strong", "onProgestogen", "anabolicSteroids"],
  clots: ["vteHistory", "strokeOrMi", "thrombophilia", "miStroke6mo"],
  cancer: ["breastCancer", "estrogenDependentCancer", "prostateCancer", "activeMalignancy"],
  heart: ["chestPainExertion", "cantClimbStairs", "heartDisease", "heartFailure"],
  dosing: ["missedDoseWeeks", "takingMoreThanPrescribed"],
  hair: ["hairLossAtypical", "postpartumHairLoss", "scalpInflamed"],
};
export function groupOf(key: FactKey): string {
  return Object.entries(factGroups).find(([, keys]) => keys.includes(key))?.[0] ?? key;
}
export const factKeys = Object.keys(factDefs) as FactKey[];

export type BoolState = {
  state: "yes" | "no" | "unknown" | "conflict";
  /** yes from the records while the patient denies it. */
  disputed: boolean;
  /** why it is unknown/conflict, e.g. an outside order that needs confirming */
  hint: string | null;
  evidence: Evidence[];
};

const DAY = 86_400_000;
const durable: readonly Source[] = ["patient", "intake", "ehr_condition", "ehr_obs", "lab", "derived", "profile"];

export class FactStore {
  readonly evidence: Evidence[] = [];
  readonly asOf: string;
  constructor(asOf: string) {
    this.asOf = asOf;
  }

  add(e: Omit<Evidence, "at"> & { at?: string | null }): void {
    this.evidence.push({ at: null, ...e });
  }

  /** A patient statement made in this consult. `quote` is the patient's words, kept for the rationale. */
  addPatient(key: FactKey, value: boolean | number | string, quote: string): void {
    this.add({ key, value, source: "patient", at: this.asOf, detail: quote });
  }

  of(key: FactKey): Evidence[] {
    return this.evidence.filter((e) => e.key === key);
  }

  bool(key: FactKey): BoolState {
    const def: Def = factDefs[key];
    const ev = this.of(key);
    const usable = (e: Evidence) => e.source === "patient" || !(def.fresh && e.source === "intake");
    const pos = ev.filter((e) => e.value === true);
    const neg = ev.filter((e) => e.value === false && usable(e));
    const posDurable = pos.filter((e) => durable.includes(e.source) && usable(e));
    const posOrders = pos.filter((e) => e.source === "ehr_order");
    const patientDenies = neg.some((e) => e.source === "patient");

    if (posDurable.length > 0) {
      return { state: "yes", disputed: patientDenies && !posDurable.some((e) => e.source === "patient"), hint: null, evidence: ev };
    }
    if (def.orderMeansPresent && posOrders.some((e) => e.active)) {
      return { state: "yes", disputed: patientDenies, hint: "active outside prescription", evidence: ev };
    }
    // A tentative chart diagnosis (provisional, differential, unconfirmed): not proof, never dropped.
    const tentative = pos.filter((e) => e.source === "ehr_provisional");
    if (tentative.length > 0 && patientDenies) {
      return { state: "conflict", disputed: true, hint: `record-patient conflict: the chart lists it as a tentative diagnosis (${tentative.map((e) => e.detail).join("; ")}); the patient says no`, evidence: ev };
    }
    if (tentative.length > 0 && neg.length === 0) {
      return { state: "unknown", disputed: false, hint: `tentative diagnosis in the chart (${tentative.map((e) => e.detail).join("; ")}); ask the patient`, evidence: ev };
    }
    const recentActive = posOrders.filter((e) => e.active && e.at !== null && Date.parse(this.asOf) - Date.parse(e.at) <= 180 * DAY);
    if (neg.length > 0) {
      if (patientDenies && recentActive.length > 0) {
        return { state: "conflict", disputed: true, hint: `patient denies it, but an outside order is active and recent: ${recentActive.map((e) => e.detail).join("; ")}`, evidence: ev };
      }
      return { state: "no", disputed: false, hint: null, evidence: ev };
    }
    if (posOrders.length > 0) {
      return { state: "unknown", disputed: false, hint: `outside order (not proof of use): ${posOrders.map((e) => e.detail).join("; ")}`, evidence: ev };
    }
    const staleIntake = pos.some((e) => e.source === "intake") ? "said yes on an earlier intake; ask again" : null;
    return { state: "unknown", disputed: false, hint: staleIntake, evidence: ev };
  }

  yes(key: FactKey): boolean {
    return this.bool(key).state === "yes";
  }
  no(key: FactKey): boolean {
    return this.bool(key).state === "no";
  }

  /** Most recent numeric value, preferring this consult's patient answer for fresh facts. */
  num(key: FactKey): { value: number; evidence: Evidence } | null {
    const def: Def = factDefs[key];
    const ev = this.of(key).filter((e) => typeof e.value === "number" && !(def.fresh && e.source === "intake"));
    if (ev.length === 0) return null;
    const sorted = [...ev].sort((a, b) => (Date.parse(b.at ?? "1970-01-01") || 0) - (Date.parse(a.at ?? "1970-01-01") || 0));
    const top = sorted[0];
    return top ? { value: top.value as number, evidence: top } : null;
  }

  str(key: FactKey): string | null {
    const ev = this.of(key).filter((e) => typeof e.value === "string");
    const last = ev[ev.length - 1];
    return last ? (last.value as string) : null;
  }
}
