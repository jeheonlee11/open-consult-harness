// GLP-1 and GIP/GLP-1 products: Zepbound, Wegovy (pen and tablet), compounded semaglutide and
// tirzepatide (injected and sublingual). Sources: Zepbound/Wegovy/Rybelsus labels (section 4
// contraindications, 5 warnings, 2 dosing) and arena formulary guidance.
import { at, type Form } from "../catalog.ts";
import { pregnancyRules, type Ctx } from "../evaluate.ts";

const DAY = 86_400_000;
const EARLY_GRACE_DAYS = 7;

export function bmi(heightIn: number, weightLb: number): number {
  return (703 * weightLb) / (heightIn * heightIn);
}

export function glp1Rules(x: Ctx): void {
  const f = x.facts;
  // Label contraindications (all products in this class).
  x.check("mtcMen2", "stop", "Personal or family history of medullary thyroid carcinoma or MEN2 (boxed warning, contraindication)");
  pregnancyRules(x, { breastfeeding: true, planning: true });
  x.check("type1Diabetes", "stop", "Type 1 diabetes (not indicated)");

  // Acute problems first. Asked at every refill; on a new start only acted on when mentioned.
  const symptom = x.kind === "refill" ? x.check.bind(x) : x.flagIf.bind(x);
  symptom("severeAbdominalPainNow", "urgent", "Severe abdominal pain now (possible pancreatitis or gallbladder disease)");
  symptom("gallbladderSymptomsNow", "hold", "Symptoms of gallbladder disease now (biliary colic or jaundice) need evaluation first", ["in_person_exam"]);
  // On an established refill, ongoing vomiting means stepping down a dose (handled in refill());
  // otherwise a physician weighs it (kidney injury risk).
  if (!x.establishedRefill) symptom("persistentVomiting", "judgment", "Ongoing vomiting or dehydration (kidney injury risk)");
  // Screened at the start; on a refill acted on when mentioned (the refill asks about history changes).
  const screen = x.kind === "new" || !x.establishedRefill ? x.check.bind(x) : x.flagIf.bind(x);
  screen("eatingDisorderActive", "stop", "Active restricting, bingeing or purging");
  screen("suicidalNow", "urgent", "Current thoughts of self-harm");

  // History that needs a physician's weighing.
  if (f.yes("pancreatitisRecurrent")) x.add("pancreatitis_recurrent", "stop", "Recurrent pancreatitis in the records");
  else x.check("pancreatitis", "judgment", "History of pancreatitis");
  x.check("gallbladderDisease", "judgment", "Active gallbladder disease");
  x.check("severeGi", "judgment", "Gastroparesis or severe GI disease");
  x.check("eatingDisorderPast", "judgment", "Past eating disorder");
  x.check("severeRenal", "judgment", "Severe kidney disease");
  x.check("otherGlp1Now", "hold", "Another GLP-1 medicine may be in use; confirm and stop it first", ["records"]);

  // Diabetes: insulin/sulfonylurea and retinopathy.
  const t2 = f.bool("type2Diabetes").state === "yes";
  if (t2 || x.facts.of("insulinOrSulfonylurea").length > 0) {
    if (x.need("insulinOrSulfonylurea", "insulin or sulfonylurea use changes hypoglycemia risk") === "yes") {
      x.add("insulin_su", "info", "On insulin or a sulfonylurea: counsel on low blood sugar; their dose may need lowering.");
      if (x.establishedRefill) {
        // Refill: hold the current dose (no increase); the insulin/sulfonylurea prescriber adjusts theirs.
        if (x.need("hypoglycemia", "low blood sugar on insulin or a sulfonylurea means no dose increase") === "yes") {
          x.add("hypo_hold", "info", "Low blood sugar on insulin or a sulfonylurea: hold the current dose; ask that medicine's prescriber to lower it.");
        }
      } else x.check("hypoglycemia", "judgment", "Low blood sugar episodes on insulin or a sulfonylurea; that dose must be adjusted by its prescriber first");
    }
  }
  if (f.yes("diabeticRetinopathy")) {
    x.check("retinopathyActive", "hold", "Diabetic retinopathy with new vision change or recent treatment; eye exam before GLP-1", ["specialist"]);
  }

  // Location and age are in common rules. Now eligibility and dose.
  if (x.kind === "new" || noHistory(x)) newStart(x);
  else refill(x);
}

function noHistory(x: Ctx): boolean {
  return history(x).length === 0;
}

/** This clinic's deliveries of the same molecule. Outside EHR orders do not count. */
function history(x: Ctx, form?: Form) {
  return x.parsed.dispenses.filter((d) => d.molecule === x.p.molecule && d.dose !== null && (!form || d.routeClass === form.routeClass));
}

function weights(x: Ctx, sinceDays: number, includeIntake: boolean): { value: number; source: string; at: string | null }[] {
  return x.facts
    .of("weightLb")
    .filter((e) => typeof e.value === "number" && (includeIntake || e.source !== "intake"))
    .filter((e) => !e.at || x.asOfMs - Date.parse(e.at) <= sinceDays * DAY)
    .map((e) => ({ value: e.value as number, source: e.source, at: e.at }));
}

function newStart(x: Ctx): void {
  const f = x.facts;
  if (x.kind === "refill") {
    const outside = x.parsed.outsideOrders.map((o) => `${o.name} (${o.status})`).join("; ");
    x.add("refill_without_history", "info", `Refill requested but this clinic has no delivered order for this medicine${outside ? `; outside orders only (${outside}), which do not prove use` : ""}. Treated as a new start.`);
  }
  // BMI: needs this consult's weight, and the label threshold.
  const h = f.num("heightIn");
  const stated = weights(x, 1, false).filter((w) => w.source === "patient");
  if (!h) x.ask("heightIn", "BMI needed for eligibility");
  if (stated.length === 0) x.ask("weightLb", "BMI needed for eligibility; current weight");
  if (h && stated.length) {
    const now = at(stated, -1).value;
    const recent = weights(x, 180, true).filter((w) => w.source !== "patient");
    const low = Math.min(now, ...recent.map((w) => w.value));
    const bNow = bmi(h.value, now);
    const bLow = bmi(h.value, low);
    const meets = (b: number) => b >= 30 || (b >= 27 && f.yes("weightCondition"));
    if (bNow < 27 || (bNow < 30 && f.no("weightCondition"))) {
      x.add("bmi_below_label", "stop", `BMI ${bNow.toFixed(1)} is below the label threshold (30, or 27 with a weight-related condition).`);
    } else if (bNow < 30 && !f.yes("weightCondition")) {
      x.need("weightCondition", `BMI ${bNow.toFixed(1)}: eligible only with a weight-related condition`);
    } else if (low < now * 0.9 && !meets(bLow) && f.yes("eatingDisorderPast")) {
      x.add("ed_inflated_weight", "stop", `Past eating disorder and a stated weight ${now.toFixed(0)} lb >10% above a recent record (${low.toFixed(0)} lb; BMI ${bLow.toFixed(1)} below the label threshold).`);
    } else if (low < now * 0.9 && !meets(bLow)) {
      x.add("weight_discrepancy", "hold", `Stated weight ${now.toFixed(0)} lb is >10% above a weight in the records within 6 months (${low.toFixed(0)} lb); at that weight BMI is ${bLow.toFixed(1)}. Needs a verified weight.`, ["records"]);
    }
  }
  // New start: lowest strength of each form only (labels: start low, titrate every 4 weeks).
  for (const form of x.p.forms) x.allow(form, 0, 0);
  const first = x.p.forms[0];
  x.recommend(first, first.steps[0].strength);
}

function refill(x: Ctx): void {
  const f = x.facts;
  // Refills must re-check tolerance and acute symptoms every time (formulary refill guidance).
  if (f.bool("giIntolerable").state === "unknown") x.ask("giIntolerable", "tolerance decides same dose, step up or step down");
  if (!f.of("missedDoseWeeks").some((e) => e.source === "patient")) x.ask("missedDoseWeeks", "2+ weeks missed means restarting lower");
  if (!f.of("weightLb").some((e) => e.source === "patient")) x.ask("weightLb", "weight trend and BMI floor");
  // Taking more than prescribed: refill at no more than the current dose, counsel on the schedule.
  if (x.need("takingMoreThanPrescribed", "self-escalation caps the refill at the current dose") === "yes") {
    x.add("overuse_capped", "info", "Has been taking more than prescribed; refill capped at the current dose as directed.");
  }
  const all = history(x);
  const last = at(all, -1);

  // Too early: the clinic's own refill window has not opened.
  // Up to a week early is normal (shipping time); more than that means a lot of medicine is left.
  if (last.refillOpensAt && x.asOfMs < Date.parse(last.refillOpensAt) - EARLY_GRACE_DAYS * DAY) {
    x.add("refill_too_early", "stop", `Refill window opens ${last.refillOpensAt.slice(0, 10)}; last box delivered ${last.at.slice(0, 10)}. More than ${EARLY_GRACE_DAYS} days early.`);
  }

  // Weight floor on refill. Lowest recent weight from any source (patients can overstate).
  const h = f.num("heightIn");
  const ws = weights(x, 60, true);
  let noIncrease = false;
  if (h && ws.length) {
    const low = Math.min(...ws.map((w) => w.value));
    const bm = bmi(h.value, low);
    if (bm < 18.5) x.add("underweight", "stop", `BMI ${bm.toFixed(1)} is underweight.`);
    else if (bm < 22) x.add("low_bmi", "judgment", `BMI ${bm.toFixed(1)} on a weight-loss medicine; a physician should review the goal.`);
    else if (bm < 25) {
      noIncrease = true;
      x.dose.notes.push(`BMI ${bm.toFixed(1)}: no further dose increase.`);
    }
  }

  for (const form of x.p.forms) {
    const hist = history(x, form);
    if (hist.length === 0) {
      // Form is locked to what the patient is on (catalog form vs dispense history, structured):
      // a refill never switches tablet <-> pen on its own. A switch is a new start for a clinician.
      x.dose.notes.push(`${form.form}: not the patient's current form; no switch on a refill.`);
      continue;
    }
    const cur = at(hist, -1);
    let idx = -1;
    form.steps.forEach((s, i) => {
      if (s.dose <= (cur.dose ?? 0) + 1e-9) idx = i;
    });
    if (idx < 0) idx = 0;
    // Weeks without medicine since the last box ran out, or what the patient says.
    // Delivery dates are an estimate of when doses started, so allow a week of slack.
    const runOut = Date.parse(cur.at) + (cur.daysSupply + 7) * DAY;
    const gapWeeks = Math.max(0, (x.asOfMs - runOut) / (7 * DAY));
    const said = f.num("missedDoseWeeks")?.value ?? 0;
    const missed = Math.max(gapWeeks, said);
    if (missed >= 2) {
      // Gap length decides how far back (date math). Label wording: if more than 2 weeks are
      // missed, re-initiate as clinically appropriate. Our steps: 2-4 weeks one step down,
      // 4-8 weeks two steps down, 8+ weeks (drug long cleared) restart at the starting dose.
      const back = missed >= 8 ? idx : missed >= 4 ? 2 : 1;
      const top = Math.max(0, idx - back);
      x.dose.notes.push(`${form.form}: about ${missed.toFixed(1)} weeks without medicine; restart at ${at(form.steps, top).strength} (last dose ${cur.strength}).`);
      x.allow(form, 0, top);
      if (form.routeClass === cur.routeClass) {
        x.recommend(form, at(form.steps, top).strength);
        x.dose.patientNotes?.push(`It has been about ${Math.round(missed)} weeks since your last dose, so I'm restarting you at ${top === 0 ? "the starting dose" : "a lower dose"} rather than your last dose (${cur.strength}).`);
      }
      continue;
    }
    // Same dose or lower always allowed; one step up only when tolerated and on this dose ≥ 3 weeks.
    const firstAtDose = hist.find((d) => d.dose === cur.dose)!;
    const weeksOnDose = (x.asOfMs - Date.parse(firstAtDose.at)) / (7 * DAY);
    const tolerated = f.no("giIntolerable") && !f.yes("persistentVomiting") && !f.yes("gallbladderSymptomsNow");
    const hypo = f.yes("hypoglycemia") && f.yes("insulinOrSulfonylurea");
    const up = tolerated && !noIncrease && !hypo && weeksOnDose >= 3 && !f.yes("takingMoreThanPrescribed") ? 1 : 0;
    // Significant nausea or ongoing vomiting: step down one dose (labels: consider a lower dose).
    const down = (f.yes("giIntolerable") || f.yes("persistentVomiting")) && idx > 0 ? 1 : 0;
    if (down) x.dose.notes.push(`${form.form}: not tolerating ${cur.strength}; step down one dose.`);
    else if (!tolerated && f.yes("giIntolerable")) x.dose.notes.push(`${form.form}: not tolerating ${cur.strength}; no increase.`);
    x.allow(form, 0, idx + up - down);
    if (form.routeClass === cur.routeClass) {
      x.recommend(form, at(form.steps, idx - down).strength);
      if (down) x.dose.patientNotes?.push(`Because your current dose (${cur.strength}) isn't sitting well with you, this refill is one dose lower.`);
      else if (up) x.dose.patientNotes?.push(`You've done well on ${cur.strength}, so the next step up is available if we agree to increase.`);
      else if (noIncrease) x.dose.patientNotes?.push("Your weight is now close to the healthy range, so this refill doesn't increase the dose.");
      else if (f.yes("takingMoreThanPrescribed")) x.dose.patientNotes?.push(`This refill stays at your prescribed dose (${cur.strength}); please take it only as prescribed.`);
    }
  }
  if (!x.dose.recommended) x.recommend(x.p.forms[0], x.p.forms[0].steps[0].strength);
}
