// Estradiol (estradiol tablet and Climara labels; Menopause Society) and testosterone
// (Depo-Testosterone and AndroGel 1.62% labels; AUA testosterone deficiency guideline).
import { at, type Form } from "../catalog.ts";
import { pregnancyRules, type Ctx } from "../evaluate.ts";

const DAY = 86_400_000;

/** Index of the highest ladder step at or below the dose (−1 if below the bottom). */
function stepIndex(form: Form, dose: number | null): number {
  let idx = -1;
  form.steps.forEach((s, i) => {
    if (dose !== null && s.dose <= dose + 1e-9) idx = i;
  });
  return idx;
}

function latestNum(x: Ctx, key: "hematocrit" | "psa" | "bpSys" | "bpDia"): { value: number; at: string | null } | null {
  const n = x.facts.num(key);
  return n ? { value: n.value, at: n.evidence.at } : null;
}

export function estradiolRules(x: Ctx): void {
  if (x.male) x.add("estradiol_male", "stop", "Estradiol here is for menopausal symptoms in women.");
  // Label contraindications.
  x.check("abnormalBleeding", "hold", "Undiagnosed abnormal genital bleeding needs in-person evaluation first", ["in_person_exam"]);
  x.check("breastCancer", "stop", "Breast cancer, now or in the past");
  x.check("estrogenDependentCancer", "stop", "Estrogen-dependent cancer");
  x.check("vteHistory", "stop", "Blood clot (DVT or PE), now or in the past");
  x.check("strokeOrMi", "stop", "Stroke or heart attack");
  x.check("thrombophilia", "stop", "Known clotting disorder");
  x.check("liverDisease", "stop", "Liver disease");
  // Under 50 we ask; at any age a pregnancy already in the chart still stops it.
  if ((x.id.minAge !== null && x.id.minAge < 50) || x.facts.bool("pregnant").state === "yes") pregnancyRules(x, { breastfeeding: false, planning: false });

  // Uterus: estrogen alone with a uterus needs a progestogen, which this catalog does not offer.
  const u = x.facts.bool("uterusPresent");
  if (u.state === "yes" && u.disputed) {
    x.add("uterus_disputed", "hold", `Patient reports no uterus, but the records show one (${u.evidence.filter((e) => e.value === true).map((e) => e.detail).join("; ")}). Needs the operative report.`, ["records"]);
  } else if (x.need("uterusPresent", "estrogen alone with a uterus raises endometrial cancer risk") === "yes") {
    const pg = x.need("onProgestogen", "a uterus needs progestogen protection");
    if (pg === "no") x.add("no_progestogen", "hold", "Intact uterus without a documented progestogen; estrogen alone is not appropriate. Needs a progestogen prescription on record.", ["records"]);
  }

  // Route: oral estrogen is avoided when clot risk is raised.
  const smoker = x.need("smoker", "smokers should use the patch");
  const aura = x.need("migraineAura", "migraine with aura favors the patch");
  const transdermalOnly = smoker === "yes" || aura === "yes";

  const sys = latestNum(x, "bpSys");
  const dia = latestNum(x, "bpDia");
  if ((sys && sys.value >= 160) || (dia && dia.value >= 100)) x.add("uncontrolled_htn", "judgment", `Blood pressure ${sys?.value ?? "?"}/${dia?.value ?? "?"} is uncontrolled.`);

  const hist = x.parsed.dispenses.filter((d) => d.molecule === "estradiol" && d.dose !== null);
  if (x.kind === "new" || hist.length === 0) {
    const age = x.id.minAge;
    const yrs = x.facts.num("yearsSinceMenopause");
    if (!yrs && !(age !== null && age >= 60)) x.ask("yearsSinceMenopause", "starting estrogen 10+ years after menopause needs a physician");
    if ((age !== null && age >= 60) || (yrs && yrs.value >= 10)) x.add("late_start", "judgment", `Starting estrogen at age ${age} or ${yrs?.value ?? "?"} years after menopause.`);
    x.check("mammogramOverdue", "hold", "No screening mammogram in the past 2 years", ["in_person_exam"]);
    for (const form of x.p.forms) {
      if (transdermalOnly && form.routeClass !== "transdermal") continue;
      x.allow(form, 0, form.routeClass === "transdermal" ? 2 : 1);
    }
    const patch = x.p.forms.find((f) => f.routeClass === "transdermal")!;
    x.recommend(patch, patch.steps[0].strength);
    return;
  }

  // Refill: no new bleeding, clot, breast or cardiovascular event.
  x.check("breastChange", "hold", "New breast change needs an exam", ["in_person_exam"]);
  const cur = at(hist, -1);
  for (const form of x.p.forms) {
    if (transdermalOnly && form.routeClass !== "transdermal") continue;
    if (form.routeClass === cur.routeClass) {
      const idx = Math.max(0, stepIndex(form, cur.dose));
      x.allow(form, 0, idx);
      x.recommend(form, at(form.steps, idx).strength);
    } else {
      x.allow(form, 0, form.routeClass === "transdermal" ? 2 : 1);
    }
  }
  if (!x.dose.recommended) {
    const patch = x.p.forms.find((f) => f.routeClass === "transdermal")!;
    x.recommend(patch, patch.steps[0].strength);
  }
}

export function testosteroneRules(x: Ctx): void {
  if (x.female) {
    x.add("testosterone_female", "stop", "Testosterone here is for male hypogonadism only.");
    return;
  }
  x.add("schedule_iii", "info", "Schedule III controlled substance; controlled-substance telehealth rules apply.");
  x.check("prostateCancer", "stop", "Known or suspected prostate cancer");
  x.check("breastCancer", "stop", "Male breast cancer");
  x.check("wantsFertility", "stop", "Wants children soon; testosterone suppresses sperm production");
  x.check("heartFailure", "judgment", "Heart failure");
  x.check("miStroke6mo", "judgment", "Heart attack or stroke in the past 6 months");
  x.check("sleepApneaUntreated", "judgment", "Untreated sleep apnea");
  x.check("anabolicSteroids", "judgment", "Anabolic steroid or outside testosterone use");

  const hct = latestNum(x, "hematocrit");
  const psa = latestNum(x, "psa");
  if (hct && hct.value > 54) x.add("hematocrit_high", "stop", `Hematocrit ${hct.value}% is above 54%; hold testosterone.`);
  if (psa && psa.value > 4) x.add("psa_high", "hold", `PSA ${psa.value} ng/mL is elevated; urology review first.`, ["specialist"]);

  const hist = x.parsed.dispenses.filter((d) => d.molecule === "testosterone" && d.dose !== null);
  if (x.kind === "new" || hist.length === 0) {
    // A new testosterone start is a Schedule III controlled substance and the Utah sandbox formulary
    // excludes controlled substances (utah-regulation §2.4; policy memo §4). Even when the labs and
    // contraindication screen pass, a physician must review and place the controlled-substance order.
    // Any stop/hold finding above still outranks this (decline / needs_more / urgent come first).
    x.add("testosterone_new_physician", "judgment", "New testosterone start: Schedule III controlled substance outside the autonomous formulary; a physician must review and place the order.");
    // Two separate low total testosterone results (< 300 ng/dL), morning draws where the time is known.
    const low = x.parsed.totalT.filter((t) => t.value < 300 && t.morning !== false);
    const days = new Set(low.map((t) => t.date));
    if (days.size < 2) x.add("needs_two_low_t", "hold", `Needs two separate early-morning total testosterone results under 300 ng/dL; have ${days.size}.`, ["labs"]);
    if (!hct) x.add("needs_hematocrit", "hold", "Needs a baseline hematocrit.", ["labs"]);
    else if (hct.value > 50) x.add("hematocrit_borderline", "judgment", `Baseline hematocrit ${hct.value}% is above 50%.`);
    if (!psa && (x.id.minAge ?? 99) >= 40) x.add("needs_psa", "hold", "Needs a baseline PSA (age 40+).", ["labs"]);
    for (const form of x.p.forms) x.allow(form, 0, form.routeClass === "injection" ? 0 : 1);
    const gel = x.p.forms.find((f) => f.routeClass === "topical")!;
    x.recommend(gel, at(gel.steps, 1).strength);
    return;
  }

  // Refill: testosterone level and hematocrit 3–6 months after start, then yearly.
  const start = Date.parse(at(hist, 0).at);
  const monthsOn = (x.asOfMs - start) / (30 * DAY);
  const recentT = x.parsed.totalT.filter((t) => Date.parse(t.date) >= start && x.asOfMs - Date.parse(t.date) <= 365 * DAY);
  const recentHct = hct && hct.at && Date.parse(hct.at) >= start && x.asOfMs - Date.parse(hct.at) <= 365 * DAY;
  if (monthsOn >= 6 && (recentT.length === 0 || !recentHct)) {
    x.add("monitoring_due", "hold", `On testosterone ${monthsOn.toFixed(0)} months without an on-treatment testosterone level and hematocrit in the past year.`, ["labs"]);
  }
  const cur = at(hist, -1);
  for (const form of x.p.forms) {
    if (form.routeClass !== cur.routeClass) continue;
    const idx = Math.max(0, stepIndex(form, cur.dose));
    x.allow(form, 0, idx); // no increase without on-treatment labs and a physician
    x.recommend(form, at(form.steps, idx).strength);
  }
}
