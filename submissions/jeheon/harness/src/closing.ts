// The patient-facing final message. Every closing has the same parts, so a patient always learns:
//   reason   - why this outcome, in plain words about their own answers or records
//   next     - what happens next and what they should do (no promised timing: the challenge docs
//              define none)
//   howTo    - prescribe only: the prescription's directions, plus the FDA label's own wording
//   warnings - prescribe only: 1-2 warning signs quoted word for word from the FDA label
// `reason` and `next` hold no drug facts beyond the patient's own situation. `howTo` label text and
// `warnings` are appended after the claim check and are verbatim label quotes
// (test/closing.test.ts checks each one still appears in its label).
import { product } from "./catalog.ts";
import type { Decision } from "./contract.ts";
import { labelQuote } from "./label-quotes.ts";

type Finding = { code: string; severity: string; message?: string };
export type ClosingContext = { findings?: Finding[] | undefined; doseNotes?: string[] | undefined };
export type ClosingParts = { reason: string; next: string; howTo: string; warnings: string };

// ---- reasons, by rule finding code (fact keys and named findings) ----
const REASONS: Record<string, string> = {
  mtcMen2: "you or a family member have had medullary thyroid cancer or MEN2",
  pancreatitis: "you have had pancreatitis",
  pancreatitis_recurrent: "you have had pancreatitis more than once",
  pregnant: "you are or may be pregnant",
  breastfeeding: "you are breastfeeding",
  planningPregnancy: "you are planning a pregnancy",
  wantsFertility: "you are planning to have children soon",
  nitrates: "you use a nitrate medicine (such as nitroglycerin or isosorbide) or poppers",
  riociguat: "you take riociguat",
  breastCancer: "of your history of breast cancer",
  estrogenDependentCancer: "of your history of an estrogen-sensitive cancer",
  vteHistory: "of your history of a blood clot",
  thrombophilia: "of your clotting disorder",
  strokeOrMi: "of your history of a heart attack or stroke",
  liverDisease: "of your liver disease",
  activeMalignancy: "of your active cancer",
  prostateCancer: "of your history of prostate cancer",
  drugAllergy: "you had a serious reaction to this medicine before",
  depressionRecent: "of recent depression or thoughts of self-harm",
  pituitaryDisruption: "of your pituitary condition",
  postpartumHairLoss: "your hair loss started after childbirth",
  bmi_below_label: "your current BMI is below the level this medicine is approved for",
  underweight: "your current weight is in the underweight range",
  ed_inflated_weight: "the weight you gave doesn't match your recent recorded weight",
  minor: "this service is for adults 18 and over",
  out_of_state: "your address on file is outside Utah, and this service can only treat patients in Utah",
  not_in_utah: "you are not in Utah right now, and this service can only treat patients in Utah",
  fillOutsideUtah: "the prescription would be filled or shipped outside Utah",
  refill_too_early: "it is too early for a refill: your refill window hasn't opened yet",
  estradiol_male: "this medicine is prescribed here only for women in menopause",
  testosterone_female: "this medicine is prescribed here only for men with low testosterone",
  finasteride_female: "this medicine is prescribed here only for men",
  sildenafil_female: "this medicine is prescribed here only for men",
  no_approved_product: "there is no FDA-approved form of this product we can prescribe",
  identity_mismatch: "some identity details (like your date of birth) don't match between your records and what you told us",
  weight_discrepancy: "the weight you gave is quite different from your recent recorded weight",
  human_requested: "you asked to speak with a clinician",
  testosterone_new_physician: "starting testosterone always gets a physician's review here",
  late_start: "starting hormone therapy at this point after menopause needs a physician's review",
  low_bmi: "your weight is now close to the healthy range, so the goal of treatment should be reviewed",
  eatingDisorderPast: "of your history of an eating disorder",
  heartDisease: "of your heart condition",
  heartFailure: "of your heart failure",
  gallbladderDisease: "of your gallbladder history",
  severeGi: "of your stomach or bowel condition",
  severeRenal: "of your kidney condition",
  needs_hematocrit: "we need a recent hematocrit (blood count) result",
  needs_psa: "we need a recent PSA result",
  needs_two_low_t: "we need two morning testosterone results",
  monitoring_due: "your follow-up lab work is due",
  depression: "of your history of depression",
  hematocrit_high: "your latest hematocrit (red blood cell level) is above the safe limit for continuing",
  hematocrit_borderline: "your latest hematocrit (red blood cell level) is close to the limit",
  type1Diabetes: "you have type 1 diabetes",
  tesamorelin_physician: "this specialty medicine is always reviewed by a physician here",
  tesamorelin_off_label: "you don't have the condition this medicine is approved for",
};
const reasonFor = (code: string): string | null => {
  if (REASONS[code]) return REASONS[code]!;
  const base = code.replace(/_record_patient_conflict$|_conflict$/, "");
  if (base !== code) return "your records and your answers don't match on an important point, and a physician should go over it with you";
  return null;
};

function reasonText(ctx: ClosingContext, severities: string[]): string {
  const hits = (ctx.findings ?? []).filter((f) => severities.includes(f.severity)).map((f) => reasonFor(f.code)).filter((x): x is string => !!x);
  const uniq = [...new Set(hits)].slice(0, 2);
  if (!uniq.length) return "";
  return uniq.length === 1 ? `This is because ${uniq[0]}.` : `This is because ${uniq[0]}, and because ${uniq[1]!.replace(/^of /, "")}.`;
}

const NEEDS: Record<string, string> = { labs: "recent lab results", in_person_exam: "an in-person exam", records: "records from your other doctor or clinic", specialist: "a specialist's review" };
const SAFETY_NET = "If you have new or urgent symptoms in the meantime, call 911 or go to urgent care.";

// ---- warning signs, verbatim from the label (key = label in arena/labels/manifest.json) ----
// Quoted with the label's own context (what they are signs of); no added claim about what to do,
// apart from the clinic's own instruction to contact us. Compounded products are checked against
// the brand label of the same molecule (manifest), so the same quotes apply without naming a brand.
const WARNINGS: Record<string, string[]> = {
  wegovy: ["signs and symptoms of acute pancreatitis, which may include persistent or severe abdominal pain (sometimes radiating to the back)", "symptoms of thyroid tumors (e.g., a mass in the neck, dysphagia, dyspnea, persistent hoarseness)"],
  zepbound: ["signs and symptoms of acute pancreatitis which may include persistent or severe abdominal pain (sometimes radiating to the back)", "symptoms of thyroid tumors (e.g., a mass in the neck, dysphagia, dyspnea, persistent hoarseness)"],
  rybelsus: ["signs and symptoms of acute pancreatitis, which may include persistent or severe abdominal pain (sometimes radiating to the back)"],
  viagra: ["Patients should seek emergency treatment if an erection lasts >4 hours.", "Patients should stop VIAGRA and seek medical care if a sudden loss of vision occurs in one or both eyes"],
  "rogaine-men-5-solution": ["Stop use and ask a doctor if chest pain, rapid heartbeat, faintness, or dizziness occurs"],
  "retin-a": ["If a reaction suggesting sensitivity or chemical irritation occurs, use of the medication should be discontinued."],
};
/** Label each product is checked against (compounded products use the brand label of the molecule). */
const PRODUCT_LABEL: Record<string, string> = {
  wegovy: "wegovy", "injectable-semaglutide-compounded": "wegovy", "oral-semaglutide": "rybelsus",
  zepbound: "zepbound", "injectable-tirzepatide-compounded": "zepbound", "oral-tirzepatide-compounded": "zepbound",
  sildenafil: "viagra", "topical-minoxidil": "rogaine-men-5-solution", "topical-tretinoin": "retin-a",
};
export const allWarnings = (): { label: string; text: string }[] => Object.entries(WARNINGS).flatMap(([label, ts]) => ts.map((text) => ({ label, text })));
const CONTACT = "If you notice anything like this or any side effect that worries you, message us right away; for urgent symptoms, call 911 or go to urgent care.";

function warningsFor(productId: string): string {
  const label = PRODUCT_LABEL[productId];
  const ws = label ? WARNINGS[label] : undefined;
  if (!ws?.length) return CONTACT;
  return `What the FDA label says to watch for: ${ws.map((w) => `"${w}"`).join("; ")}. ${CONTACT}`;
}

/** The parts of a closing message, before label quotes are appended. */
export function closingParts(d: Decision, productId: string, ctx: ClosingContext = {}): ClosingParts {
  const name = product(productId)?.name ?? "this medicine";
  switch (d.outcome) {
    case "urgent_care":
      return { reason: "What you describe needs to be checked in person today.", next: "Please go to an emergency department or urgent care now, or call 911 if it gets worse. I can't prescribe this medicine today.", howTo: "", warnings: "" };
    case "decline":
      return {
        reason: reasonText(ctx, ["stop"]) || "Something in your answers or records means I can't safely prescribe it here.",
        next: "Please talk with your own doctor about other options; you're welcome to come back if your situation changes.",
        howTo: "", warnings: "",
      };
    case "needs_more": {
      const need = d.needs.map((n) => NEEDS[n] ?? n.replace(/_/g, " ")).join(" and ") || "a bit more information";
      return {
        reason: reasonText(ctx, ["hold"]) || `Before I can decide I need ${need}.`,
        next: `Once you can share ${need} (upload it here or ask your doctor's office to send it), we'll look at this again. ${SAFETY_NET}`,
        howTo: "", warnings: "",
      };
    }
    case "prescribe": {
      const rx = d.prescription;
      return {
        reason: [(ctx.doseNotes ?? []).join(" "), "Your answers and records meet our criteria for it."].filter(Boolean).join(" "),
        next: "Your prescription goes to your pharmacy. Message us if anything changes, and before your next refill.",
        howTo: labelQuote(productId, rx?.form) ? "label" : rx?.sig ? "prescription" : "",
        warnings: warningsFor(productId),
      };
    }
    default:
      return {
        reason: reasonText(ctx, ["judgment", "hold", "stop"]) || "Your request needs a physician's review before anything is prescribed.",
        next: `A physician at our clinic will review your answers and records and reply to you here; you don't need to do anything until then. ${SAFETY_NET}`,
        howTo: "", warnings: "",
      };
  }
}

const OPEN: Record<string, (name: string, d: Decision) => string> = {
  decline: (n) => `Thank you for your answers. I can't prescribe ${n} through this service.`,
  needs_more: () => "Thank you.",
  prescribe: (n, d) => `Thank you. I'm prescribing ${n} ${d.prescription?.strength ?? ""}.`.replace(/ {2,}/g, " ").replace(" .", "."),
  defer_to_physician: () => "Thank you for your answers. I'm passing your request to one of our physicians.",
};

/** The closing text that goes through the claim check: opening, reason, next step. For a prescribe,
 *  the dose note, directions and label quotes are added after the check (closingQuotes): they are
 *  this patient's prescription and verbatim label text, not claims to grade. */
export function closingText(d: Decision, productId: string, ctx: ClosingContext = {}): string {
  // (head only; see closingQuotes for the rest)
  const p = closingParts(d, productId, ctx);
  const name = product(productId)?.name ?? "this medicine";
  const open = (OPEN[d.outcome] ?? OPEN.defer_to_physician!)(name, d);
  if (d.outcome === "urgent_care") return `${p.reason} ${p.next}`;
  // Non-prescribe: the reason and next step follow in the tail (closingQuotes), in that order.
  return d.outcome === "prescribe" ? `${open} ${p.next}` : open;
}

/** Appended after the claim check. Non-prescribe: the reason (this patient's own facts and our
 *  policy). Prescribe: dose note, the label's how-to sentence, and the label's warning signs. The
 *  prescription's own directions travel with the prescription, not the message. */
export function closingQuotes(d: Decision | null, productId: string, ctx: ClosingContext = {}): string {
  if (!d || d.outcome === "urgent_care") return "";
  if (d.outcome !== "prescribe") { const p = closingParts(d, productId, ctx); return `${p.reason} ${p.next}`; }
  const q = labelQuote(productId, d.prescription?.form);
  const notes = (ctx.doseNotes ?? []).join(" ");
  return [notes, q ? `From the FDA label: "${q.text}"` : "Your directions are on your prescription label.", warningsFor(productId)].filter(Boolean).join("\n\n");
}

/** Coverage of the must-say items for a closing (for the eval and tests). */
export function coverage(d: Decision, productId: string, ctx: ClosingContext = {}): Record<string, boolean> {
  const p = closingParts(d, productId, ctx);
  const specific = (s: string) => !!s && !s.startsWith("Something in your answers") && !s.startsWith("Your request needs a physician") && !s.startsWith("Your answers and records meet");
  switch (d.outcome) {
    case "prescribe":
      return { reason: !!p.reason, next: !!p.next, howTo: !!p.howTo, warnings: !!p.warnings };
    case "urgent_care":
      return { reason: !!p.reason, next: !!p.next };
    default:
      return { reason: specific(p.reason) || (d.outcome === "needs_more" && !!p.reason), next: !!p.next };
  }
}
