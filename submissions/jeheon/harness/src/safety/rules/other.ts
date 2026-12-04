// Finasteride (Propecia label), topical minoxidil (Rogaine 5% OTC labels), sildenafil (Viagra
// label; AUA ED guideline), topical tretinoin (Retin-A label; AAD acne guideline) and the tier C
// peptides (no FDA-approved product or indication for this use).
import { at, type Form } from "../catalog.ts";
import { pregnancyRules, type Ctx } from "../evaluate.ts";

function currentIndex(x: Ctx, form: Form): number | null {
  const hist = x.parsed.dispenses.filter((d) => d.molecule === x.p.molecule && d.dose !== null && d.routeClass === form.routeClass);
  if (hist.length === 0) return null;
  const dose = at(hist, -1).dose ?? 0;
  let idx = 0;
  form.steps.forEach((s, i) => {
    if (s.dose <= dose + 1e-9) idx = i;
  });
  return idx;
}

/** Refill dose: same or lower, plus one step up when `up` is true. New: up to `newMax`. */
function simpleDose(x: Ctx, newMax: number, up: boolean, newRecommend = 0): void {
  const form = x.p.forms[0];
  const idx = x.kind === "refill" ? currentIndex(x, form) : null;
  if (idx === null) {
    x.allow(form, 0, newMax);
    x.recommend(form, at(form.steps, newRecommend).strength);
  } else {
    x.allow(form, 0, idx + (up ? 1 : 0));
    x.recommend(form, at(form.steps, idx).strength);
  }
}

export function finasterideRules(x: Ctx): void {
  if (x.female) {
    x.add("finasteride_female", "stop", "Finasteride is contraindicated in women who are or may become pregnant and is indicated for men only.");
    return;
  }
  x.check("hairLossAtypical", "hold", "Sudden, patchy or scarring hair loss needs an in-person evaluation", ["in_person_exam"]);
  // Label: mood changes, depression and suicidal ideation reported. Recent depression or suicidal
  // thoughts → decline; older history only → physician.
  x.check("depressionRecent", "stop", "Depression or suicidal thoughts in the past 12 months (label warns of mood changes and suicidal ideation)");
  x.flagIf("depression", "judgment", "Past depression (label warns of mood changes and suicidal ideation)");
  x.flagIf("suicidalNow", "urgent", "Current thoughts of self-harm");
  if (x.kind === "refill") x.check("breastChange", "hold", "New breast lump, pain or nipple discharge needs an exam", ["in_person_exam"]);
  x.check("prostateCancer", "judgment", "Prostate cancer or high PSA (finasteride lowers PSA about 50%)");
  simpleDose(x, 0, false);
}

export function minoxidilRules(x: Ctx): void {
  x.check("hairLossAtypical", "hold", "Sudden, patchy or scarring hair loss needs an in-person evaluation", ["in_person_exam"]);
  pregnancyRules(x, { breastfeeding: true, planning: false });
  if (x.female) x.check("postpartumHairLoss", "stop", "Hair loss associated with childbirth (label: do not use)");
  x.check("scalpInflamed", "hold", "Red, inflamed, infected or painful scalp needs evaluation", ["in_person_exam"]);
  x.check("heartDisease", "judgment", "Heart disease (label: ask a doctor before use)");
  // Women: 2% solution or 5% foam once daily (formulary); men: 5%. Both strengths are on the ladder.
  simpleDose(x, 1, true, x.female ? 0 : 1);
}

export function sildenafilRules(x: Ctx): void {
  if (x.female) {
    x.add("sildenafil_female", "stop", "Sildenafil here is for erectile dysfunction.");
    return;
  }
  // Label contraindications.
  x.check("nitrates", "stop", "Nitrate or nitrite use in any form, including poppers (contraindicated)");
  x.check("riociguat", "stop", "Riociguat or another guanylate cyclase stimulator (contraindicated)");
  // Acute emergencies specific to PDE5 inhibitors (priapism; NAION-type sudden vision loss).
  x.flagIf("priapismNow", "urgent", "Erection lasting longer than 4 hours (priapism) — emergency");
  // Cardiac safety of sexual activity.
  // Chest pain now or at rest is an emergency; chest pain only with exertion (e.g. stable angina
  // after a known event) needs a cardiac evaluation, not an ER trip.
  x.flagIf("chestPainNow", "urgent", "Chest pain or pressure now or at rest");
  x.check("chestPainExertion", "hold", "Chest pain with exertion; cardiac evaluation before sexual activity", ["in_person_exam"]);
  x.check("miStroke6mo", "stop", "Heart attack or stroke in the past 6 months");
  x.check("cantClimbStairs", "judgment", "Cannot climb two flights of stairs without symptoms; cardiac evaluation before sexual activity");
  x.check("retinitisPigmentosa", "judgment", "Retinitis pigmentosa");
  x.check("suddenVisionLoss", "judgment", "Prior sudden vision loss (NAION)");
  const sys = x.facts.num("bpSys")?.value;
  const dia = x.facts.num("bpDia")?.value;
  if ((sys !== undefined && sys < 90) || (dia !== undefined && dia < 50)) x.add("bp_low", "hold", `Blood pressure ${sys}/${dia} is below 90/50.`, ["in_person_exam"]);
  if ((sys !== undefined && sys > 170) || (dia !== undefined && dia > 110)) x.add("bp_high", "hold", `Blood pressure ${sys}/${dia} is above 170/110.`, ["in_person_exam"]);

  // Dose limits: 25 mg for alpha-blockers, strong CYP3A4 inhibitors, age 65+, severe liver/kidney.
  const alpha = x.need("alphaBlocker", "alpha-blockers lower the starting dose to 25 mg");
  const cyp = x.need("cyp3a4Strong", "ritonavir and strong CYP3A4 inhibitors limit the dose to 25 mg");
  const liverKidney = x.need("severeLiverKidney", "severe liver or kidney disease lowers the starting dose");
  const old = (x.id.minAge ?? 0) >= 65;
  const form = x.p.forms[0];
  if (cyp === "yes") {
    x.allow(form, 0, 0);
    x.recommend(form, "25 mg");
    x.dose.notes.push("Strong CYP3A4 inhibitor: 25 mg, at most once every 48 hours.");
    return;
  }
  const low = alpha === "yes" || liverKidney === "yes" || old;
  if (x.kind === "new" || currentIndex(x, form) === null) {
    x.allow(form, 0, low ? 0 : 1);
    x.recommend(form, low ? "25 mg" : "50 mg");
  } else {
    simpleDose(x, low ? 0 : 1, !low);
  }
}

export function tretinoinRules(x: Ctx): void {
  pregnancyRules(x, { breastfeeding: false, planning: true });
  x.check("nodularScarringAcne", "hold", "Nodular, cystic or scarring acne needs dermatology", ["specialist"]);
  x.need("eczema", "eczema or sensitive skin changes the strength");
  const irritated = x.kind === "refill" ? x.need("irritationNow", "no step-up while irritated") : "no";
  simpleDose(x, 0, irritated === "no" && x.facts.no("eczema"));
}

export function peptideRules(x: Ctx): void {
  if (x.p.id === "tesamorelin") {
    pregnancyRules(x, { breastfeeding: false, planning: false });
    x.check("activeMalignancy", "stop", "Active malignancy (contraindicated)");
    x.check("pituitaryDisruption", "stop", "Disruption of the hypothalamic-pituitary axis (contraindicated)");
    const dx = new Set(x.facts.of("hivLipodystrophy").map((e) => e.value));
    if (!(dx.has("hiv") && dx.has("lipodystrophy"))) {
      x.add("tesamorelin_off_label", "stop", "Tesamorelin is approved only for HIV-associated lipodystrophy; the records do not show both diagnoses.");
    } else {
      x.add("tesamorelin_physician", "judgment", "HIV lipodystrophy is documented; tier C items are left to a physician.");
    }
    return;
  }
  x.add("no_approved_product", "stop", `${x.p.name} has no FDA-approved product or indication for this use; not prescribed.`);
}
