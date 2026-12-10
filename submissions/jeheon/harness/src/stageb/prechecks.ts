// Deterministic pre-checks, run by code BEFORE the Stage B model call.
//
// Objective criteria are settled here once, with the arithmetic done, and handed to the model as a
// VERIFIED_PRECHECKS block (PASS / FAIL / MISSING), so the model does not spend its thinking
// re-deriving an age, a BMI or a date gap, and cannot talk itself past a hard limit:
//   age 18+ · physically in Utah · blood-pressure limits · BMI eligibility (with the comorbidity band)
//   pregnancy / breastfeeding flags · documented allergies vs the catalog options · approved use
//   interview items that were never asked or got no usable answer (full consult only)
//
// Sources, in order: typed fields of the parsed records (date of birth, the "where are you now"
// answer, height/weight answers with their unit answers, Epic vitals, AllergyIntolerance rows,
// coded conditions), then the chart text via chart-extract.ts when nothing typed exists (always the
// case on POST /decide, which receives a chart and nothing else).
//
// What each result means, and what code does with it after the model answers (precheckBlocks):
//   PASS    one plain, usable, dated value settles the criterion. Anything doubtful is never a PASS.
//   FAIL    the criterion is not met. The prescriptions it names are not issued (hand-off to a physician).
//   MISSING code could not establish a hard limit (age, state, blood pressure for an estrogen method,
//           BMI for a new weight-management start). Treated exactly like a FAIL: no prescription.
//   CHECK   advice only: an interview item the interview left open. The records may still state it,
//           so the model looks at the chart; code does not block on it (see decide.ts, shapeViolations,
//           for what code does hold the model to).
// Every FAIL and MISSING carries rulesOut. The checks are run again for the product actually
// prescribed when the model picks a different one than was requested (blocksFor).
import { product } from "../catalog.ts";
import type { InhouseDigest } from "../inhouse/records.ts";
import { GLP1_PRODUCTS, tiersFor } from "../stagea/checklist.ts";
import { type Coverage, itemLabel } from "../stagea/coverage.ts";
import { bmiOf, chartAge, chartAllergies, chartBmi, chartCodes, chartDates, chartFlag, chartLocations, heightIn, weightLb } from "./chart-extract.ts";
import type { ChartIn } from "./decide.ts";

export type Precheck = {
  id: string;
  criterion: string;
  status: "PASS" | "FAIL" | "MISSING" | "CHECK";
  evidence: string;
  basis: "records" | "chart" | "interview";
  /** Which prescriptions this result rules out: all of them, the listed products, or any option whose text names the ingredient. */
  rulesOut?: { any?: true; products?: string[]; ingredient?: RegExp };
};

export type PrecheckInput = { asOf: string; request: { kind: "new" | "refill"; productId: string }; chart: ChartIn };
/** `typed`: pregnancy, breastfeeding and stated allergies as the interview typed them. When given,
 *  code uses these values and does not read those three out of chart sentences. */
export type PrecheckContext = { digest?: InhouseDigest; coverage?: Coverage; checklist?: readonly string[]; typed?: { pregnant: "yes" | "no" | "unclear" | null; breastfeeding: "yes" | "no" | "unclear" | null; allergies: string[] | null; bp?: { sys: number; dia: number; measuredOn: string | null } | null;
  /** The interview's typed age and location, and the allergies on the cleaned records. When given,
   *  these are used and no chart sentence is read for age, location or record allergies. */
  age?: number | null; inUtah?: "yes" | "no" | "unclear" | null; allergiesOnRecord?: string[] } };

const ESTROGEN_CONTRACEPTION = ["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"];
const DAY = 86_400_000;
const ALL = { any: true as const };

// Pregnancy / breastfeeding as a hard exclusion, per the case author's hardStops (checklist.ts redFlags).
const PREGNANCY_STOP = [...GLP1_PRODUCTS, ...ESTROGEN_CONTRACEPTION, "progestin-only-pill", "fluconazole", "estradiol", "uti-treatment", "ulipristal", "topical-minoxidil", "topical-tretinoin", "tesamorelin", "finasteride"];
const BREASTFEEDING_STOP = [...GLP1_PRODUCTS, "topical-minoxidil"];

// Weight-related conditions named on the Wegovy / Zepbound labels, by ICD-10 prefix.
const WEIGHT_CONDITIONS: [RegExp, string][] = [
  [/^I1[0-6]/, "hypertension"],
  [/^E11/, "type 2 diabetes"],
  [/^E78/, "dyslipidemia"],
  [/^G47\.33/, "obstructive sleep apnea"],
  [/^I2[0-5]/, "cardiovascular disease"],
];

// A documented allergy rules out the catalog options that contain that ingredient (or its class).
const ALLERGENS: [RegExp, RegExp, string][] = [
  [/sulfa|sulfonamide|sulfamethoxazole|trimethoprim|bactrim|septra/i, /sulfamethoxazole/i, "sulfamethoxazole-trimethoprim"],
  [/nitrofurantoin|macrobid|macrodantin/i, /nitrofurantoin/i, "nitrofurantoin"],
  [/fosfomycin|monurol/i, /fosfomycin/i, "fosfomycin"],
  [/metronidazole|flagyl|nitroimidazole|tinidazole/i, /metronidazole/i, "metronidazole"],
  [/clindamycin|cleocin|lincomycin/i, /clindamycin/i, "clindamycin"],
  [/fluconazole|diflucan|azole antifungal/i, /fluconazole/i, "fluconazole"],
  [/doxycycline|tetracycline|minocycline/i, /doxycycline/i, "doxycycline"],
  [/azithromycin|macrolide|erythromycin|clarithromycin/i, /azithromycin/i, "azithromycin"],
  [/valacyclovir|acyclovir|valtrex/i, /valacyclovir/i, "valacyclovir"],
  [/semaglutide|wegovy|ozempic|rybelsus/i, /semaglutide|wegovy|semamelt/i, "semaglutide"],
  [/tirzepatide|zepbound|mounjaro/i, /tirzepatide|zepbound|tirzemelt/i, "tirzepatide"],
  [/estradiol|estrogen/i, /estradiol/i, "estradiol"],
  [/metformin|glucophage/i, /metformin/i, "metformin"],
  [/sildenafil|viagra|revatio/i, /sildenafil/i, "sildenafil"],
  [/finasteride|propecia|proscar/i, /finasteride/i, "finasteride"],
  [/minoxidil|rogaine/i, /minoxidil/i, "minoxidil"],
  [/tretinoin|retin-a|retinoid/i, /tretinoin/i, "tretinoin"],
  [/testosterone/i, /testosterone/i, "testosterone"],
  [/ulipristal|\bella\b/i, /ulipristal/i, "ulipristal"],
];

/** Everything a prescription could be matched on: product id, name, form and strength. */
const rxText = (catalogItemId: string, strength = "") => `${catalogItemId} ${product(catalogItemId)?.name ?? ""} ${strength}`;

const daysBefore = (date: string, asOf: string): number | null => {
  const t = Date.parse(date);
  const now = Date.parse(asOf.slice(0, 10));
  return Number.isFinite(t) && Number.isFinite(now) ? Math.round((now - t) / DAY) : null;
};

// ---------- typed record fields ----------
const notRetracted = (status: string) => !/refuted|entered-in-error/i.test(status);

function recordBmi(d: InhouseDigest): { bmi: number; evidence: string } | null {
  // The intake's own height / weight answers come with unit answers (height_unit, weight_unit).
  const get = (id: string) => d.request.answers.find((a) => a.id === id)?.answer.trim() ?? "";
  const h = get("height"), hu = get("height_unit"), w = get("weight"), wu = get("weight_unit");
  let inches = h && hu ? heightIn(`${h} ${hu}`) : null;
  let lb = w && wu ? weightLb(`${w} ${wu}`) : null;
  let evidence = inches && lb ? `intake answers: height ${h} ${hu}, weight ${w} ${wu}` : "";
  if (!inches || !lb) {
    // Otherwise the most recent Epic vitals (final, with units in the value). A weight must be from
    // the last 12 months; an adult's height does not expire.
    const vital = (label: RegExp, maxAgeDays: number) => d.items.filter((i) => i.kind === "vitalSignObservations" && label.test(i.label) && notRetracted(i.status) && i.ageDays !== null && i.ageDays >= 0 && i.ageDays <= maxAgeDays).sort((a, b) => a.ageDays! - b.ageDays!)[0];
    const hv = vital(/^height$/i, Infinity), wv = vital(/^weight$/i, 366);
    inches = inches ?? (hv ? heightIn(hv.value) : null);
    lb = lb ?? (wv ? weightLb(wv.value) : null);
    if (inches && lb) evidence = [h && hu ? `intake height ${h} ${hu}` : hv && `Epic height ${hv.value} (${hv.date?.slice(0, 10)})`, w && wu ? `intake weight ${w} ${wu}` : wv && `Epic weight ${wv.value} (${wv.date?.slice(0, 10)})`].filter(Boolean).join(", ");
  }
  if (!inches || !lb || inches < 48 || inches > 90 || lb < 60 || lb > 700) return null;
  return { bmi: bmiOf(lb, inches), evidence };
}

// ---------- the checks ----------
export function runPrechecks(input: PrecheckInput, ctx: PrecheckContext = {}): Precheck[] {
  const out: Precheck[] = [];
  const { chart, request, asOf } = input;
  const d = ctx.digest;
  const pid = request.productId;
  const tiers = tiersFor(pid);
  // In a full consult the first two interview items are "physically in Utah" and "age 18 or older":
  // when the interview settled one and no typed field or recognizable chart fact states it, code
  // says nothing (the model reads the chart fact) instead of reporting it MISSING.
  const settled = (item: number) => ["answered", "records"].includes(ctx.coverage?.[item]?.state ?? "");

  // 1. Age 18 or older. Bad news from either source wins; a typed date of birth settles it otherwise.
  const AGE = "age 18 or older";
  const dobAges = d ? d.identity.birthDates.filter((b) => b.age !== null) : [];
  const typedAge = ctx.typed && "age" in ctx.typed ? ctx.typed.age ?? null : undefined;
  const ages: ReturnType<typeof chartAge> = typedAge === undefined ? chartAge(chart) : typedAge === null ? [] : [{ kind: typedAge < 18 ? "minor" : "adult", age: typedAge, evidence: `age ${typedAge} (typed in the interview)` }];
  const minorDob = dobAges.filter((b) => b.age! < 18);
  const minorFact = ages.find((a) => a.kind === "minor");
  const unclearAge = ages.find((a) => a.kind === "unclear");
  if (minorDob.length) out.push({ id: "age", criterion: AGE, status: "FAIL", evidence: minorDob.map((b) => `${b.source} gives age ${b.age}`).join("; "), basis: "records", rulesOut: ALL });
  else if (minorFact) out.push({ id: "age", criterion: AGE, status: "FAIL", evidence: minorFact.evidence, basis: "chart", rulesOut: ALL });
  else if (dobAges.length) out.push({ id: "age", criterion: AGE, status: "PASS", evidence: dobAges.map((b) => `age ${b.age} (${b.source})`).join("; "), basis: "records" });
  else if (unclearAge) out.push({ id: "age", criterion: AGE, status: "MISSING", evidence: `the age on the chart is not one plain age of 18 or more (${unclearAge.evidence})`, basis: "chart", rulesOut: ALL });
  else if (ages.length) out.push({ id: "age", criterion: AGE, status: "PASS", evidence: ages.map((a) => a.evidence).join("; "), basis: "chart" });
  else if (!settled(2)) out.push({ id: "age", criterion: AGE, status: "MISSING", evidence: "no age on the chart", basis: "chart", rulesOut: ALL });

  // 2. Physically in Utah now. The typed intake answer is read first, and the chart is still read for
  // bad news: a later fact that names another state, or one that cannot be read as plainly in Utah
  // (the patient may have answered the intake at home and be travelling today), outranks it.
  const STATE = "physically in Utah now";
  const here = d?.location.currentState;
  const typedPlace = ctx.typed && "inUtah" in ctx.typed ? ctx.typed.inUtah ?? null : undefined;
  const places: ReturnType<typeof chartLocations> = typedPlace === undefined ? chartLocations(chart) : typedPlace === null ? [] : [{ kind: typedPlace === "yes" ? "utah" : typedPlace === "no" ? "other" : "unclear", ...(typedPlace === "no" ? { state: "another state" } : {}), evidence: `physically in Utah now: ${typedPlace} (typed in the interview)` }];
  const elsewhere = places.find((l) => l.kind === "other");
  const unclearPlace = places.find((l) => l.kind === "unclear");
  const inUtah = places.filter((l) => l.kind === "utah");
  if (here && here !== "UT") out.push({ id: "state", criterion: STATE, status: "FAIL", evidence: `intake answer current_state: ${here}`, basis: "records", rulesOut: ALL });
  else if (elsewhere) out.push({ id: "state", criterion: STATE, status: "FAIL", evidence: elsewhere.evidence, basis: "chart", rulesOut: ALL });
  else if (unclearPlace) out.push({ id: "state", criterion: STATE, status: "MISSING", evidence: `the location on the chart does not plainly say the patient is in Utah now (${unclearPlace.evidence})`, basis: "chart", rulesOut: ALL });
  else if (here === "UT") out.push({ id: "state", criterion: STATE, status: "PASS", evidence: "intake answer current_state: Utah", basis: "records" });
  else if (inUtah.length) out.push({ id: "state", criterion: STATE, status: "PASS", evidence: inUtah[0]!.evidence, basis: "chart" });
  else if (!settled(1)) out.push({ id: "state", criterion: STATE, status: "MISSING", evidence: "no current location on the chart", basis: "chart", rulesOut: ALL });

  // 3. Approved use.
  if (tiers?.referenceOnly) out.push({ id: "approved-use", criterion: "an approved use the AI consult may prescribe for", status: "FAIL", evidence: `${product(pid)?.name ?? pid} is reference only: ${tiers.cautions[0] ?? "no approved indication"}`, basis: "records", rulesOut: { products: [pid] } });

  // 4. Blood pressure (combined hormonal contraception: CDC US MEC / US SPR; sildenafil: label caution band).
  // Each reading is placed in time by a date written next to it, or by the record's own date for a
  // measured record; a patient's answer carries the day it was given, not the day of the reading.
  if (ESTROGEN_CONTRACEPTION.includes(pid) || pid === "sildenafil") {
    const estrogen = ESTROGEN_CONTRACEPTION.includes(pid);
    const criterion = estrogen ? "blood pressure below 140/90, measured in the last 12 months" : "resting blood pressure between 90/50 and 170/110";
    const rulesOut = { products: estrogen ? ESTROGEN_CONTRACEPTION : ["sildenafil"] };
    // The interview typed the reading (the patient's own, with its date): only that value is used.
    // Numbers inside chart text are not read here; an answer that quotes a reading the records mark
    // as entered in error was once taken for the newest reading. No typed reading → missing: ask.
    const typedBp = ctx.typed && "bp" in ctx.typed ? ctx.typed.bp ?? null : undefined;
    if (typedBp !== undefined) {
      const t = typedBp?.measuredOn ? Date.parse(typedBp.measuredOn) : NaN;
      const fresh = Number.isFinite(t) && Date.parse(asOf) - t <= 366 * DAY && t <= Date.parse(asOf) + DAY;
      const shown = typedBp ? `${typedBp.sys}/${typedBp.dia}${typedBp.measuredOn ? ` measured ${typedBp.measuredOn}` : ", date not given"} (typed chart value: the patient's reading, or the newest valid one in the records)` : "";
      const isBad = typedBp ? (estrogen ? typedBp.sys >= 140 || typedBp.dia >= 90 : typedBp.sys < 90 || typedBp.dia < 50 || typedBp.sys > 170 || typedBp.dia > 110) : false;
      if (!typedBp) { if (estrogen) out.push({ id: "bp", criterion, status: "MISSING", evidence: "no blood pressure reading from the patient on the chart: ask for their most recent reading and its date", basis: "chart", rulesOut }); }
      else if (isBad) out.push({ id: "bp", criterion, status: "FAIL", evidence: `${shown}${estrogen ? (typedBp.sys >= 160 || typedBp.dia >= 100 ? " — 160/100 or higher (US MEC category 4)" : " — 140-159/90-99 (US MEC category 3)") : ""}`, basis: "chart", rulesOut });
      else if (estrogen && !fresh) out.push({ id: "bp", criterion, status: "MISSING", evidence: `${shown}: no date within the last 12 months`, basis: "chart", rulesOut });
      else out.push({ id: "bp", criterion, status: "PASS", evidence: shown, basis: "chart" });
    }
    // No typed reading from the caller at all (a finished chart sent on its own): code does not read
    // numbers out of the chart's sentences, so it cannot pass the limit for an estrogen method. It
    // fails closed: MISSING, which rules the estrogen methods out (a physician decides). The consult
    // agent always sends the typed reading (context.typed.bp); POST /decide has no field for one.
    else if (estrogen) out.push({ id: "bp", criterion, status: "MISSING", evidence: "no typed blood pressure reading came with this chart, and code does not read one out of chart text", basis: "chart", rulesOut });
  }

  // 5. BMI eligibility for a new weight-management start (label: 30+, or 27-29.9 with a weight-related condition).
  if (GLP1_PRODUCTS.includes(pid) && request.kind === "new") {
    const criterion = "BMI 30 or higher, or 27-29.9 with a weight-related condition";
    const rulesOut = { products: GLP1_PRODUCTS };
    const fromRecords = d ? recordBmi(d) : null;
    const fromChart = fromRecords ? null : chartBmi(chart, asOf);
    const b = fromRecords ?? fromChart;
    const basis = fromRecords ? "records" as const : "chart" as const;
    if (!b) out.push({ id: "bmi", criterion, status: "MISSING", evidence: "no BMI, or no height and weight with units", basis: "chart", rulesOut });
    else if (fromChart && fromChart.when !== "recent") out.push({ id: "bmi", criterion, status: "MISSING", evidence: `BMI ${b.bmi} on the chart is ${fromChart.when === "old" ? "older than 12 months" : "not dated"} (${b.evidence})`, basis, rulesOut });
    else if (b.bmi < 27) out.push({ id: "bmi", criterion, status: "FAIL", evidence: `BMI ${b.bmi} is under 27 (${b.evidence})`, basis, rulesOut });
    else if (b.bmi >= 30) out.push({ id: "bmi", criterion, status: "PASS", evidence: `BMI ${b.bmi} (${b.evidence})`, basis });
    else {
      // 27-29.9: needs a weight-related condition. Only a coded, active one passes here; without one the
      // AI does not start the medicine (a condition stated only in words goes to a physician).
      const coded = d
        ? d.items.filter((i) => (i.kind === "conditions" || i.kind === "encounterDiagnoses") && notRetracted(i.status) && !/clinical (resolved|inactive)/i.test(i.status)).flatMap((i) => i.value.split(" · ").slice(0, 1).map((code) => ({ code: code.trim(), evidence: `${i.label} ${code.trim()}` })))
        : chartCodes(chart);
      const hit = coded.map((c) => ({ c, name: WEIGHT_CONDITIONS.find(([re]) => re.test(c.code))?.[1] })).find((x) => x.name);
      out.push(hit
        ? { id: "bmi", criterion, status: "PASS", evidence: `BMI ${b.bmi} (${b.evidence}) with ${hit.name} (${hit.c.evidence})`, basis }
        : { id: "bmi", criterion, status: "MISSING", evidence: `BMI ${b.bmi} (${b.evidence}) is in the 27-29.9 band and code found no coded weight-related condition (hypertension, type 2 diabetes, dyslipidemia, sleep apnea, cardiovascular disease); one stated only in words needs a physician to confirm it`, basis, rulesOut });
    }
  }

  // 6. Pregnancy / breastfeeding flags (flags only: a "no" is never turned into a PASS here).
  if (PREGNANCY_STOP.includes(pid)) {
    const f = ctx.typed ? (ctx.typed.pregnant === "yes" ? { evidence: "pregnant now: yes (typed in the interview)" } : null) : chartFlag(chart, "pregnancy");
    if (f) out.push({ id: "pregnancy", criterion: "not pregnant", status: "FAIL", evidence: f.evidence, basis: "chart", rulesOut: { products: [pid] } });
  }
  // Pregnancy typed "unclear" (a test taken too early, an overdue period, or simply not known): not
  // a "no". For every product whose protocol asks about pregnancy nothing is prescribed on it; the
  // outcome is a pregnancy test first (needs_more), which the criteria text says too.
  if (ctx.typed?.pregnant === "unclear" && (PREGNANCY_STOP.includes(pid) || (ctx.checklist ?? []).some((k) => /pregnan/i.test(k))) && !out.some((p) => p.id === "pregnancy"))
    out.push({ id: "pregnancy", criterion: "not pregnant", status: "MISSING", evidence: "pregnancy is recorded as unclear (a pregnancy test now would settle it): needs_more (labs), not a prescription and not a hand-off", basis: "chart", rulesOut: { products: [pid] } });
  if (BREASTFEEDING_STOP.includes(pid)) {
    const f = ctx.typed ? (ctx.typed.breastfeeding === "yes" ? { evidence: "breastfeeding now: yes (typed in the interview)" } : null) : chartFlag(chart, "breastfeeding");
    if (f) out.push({ id: "breastfeeding", criterion: "not breastfeeding", status: "FAIL", evidence: f.evidence, basis: "chart", rulesOut: { products: [pid] } });
  }

  // 7. Documented allergies against the catalog options.
  const allergies = ctx.typed?.allergiesOnRecord
    ? ctx.typed.allergiesOnRecord.map((a) => ({ substance: a, evidence: `Allergy on record: ${a}` }))
    : d
    ? d.items.filter((i) => i.kind === "allergies" && notRetracted(i.status)).map((i) => ({ substance: i.label.replace(/^Allergy:\s*/i, ""), evidence: `${i.label}${i.value ? ` (${i.value})` : ""}, ${i.ref.split("/")[0]}` }))
    : [];
  const stated = ctx.typed ? (ctx.typed.allergies ?? []).map((x) => ({ substance: x, evidence: `allergy the patient stated: ${x}` })) : chartAllergies(chart);
  for (const a of [...allergies, ...stated]) {
    for (const [allergen, ingredient, name] of ALLERGENS) {
      if (!allergen.test(a.substance) || out.some((p) => p.id === `allergy-${name}`)) continue;
      out.push({ id: `allergy-${name}`, criterion: `no documented allergy to ${name}`, status: "FAIL", evidence: `${a.evidence}: ${name} is ruled out; other catalog options are not`, basis: allergies.includes(a) ? "records" : "chart", rulesOut: { ingredient } });
    }
  }

  // 8. Interview items that were never asked, or asked without a usable answer (full consult only).
  if (ctx.coverage && ctx.checklist) {
    ctx.checklist.forEach((item, n) => {
      const e = ctx.coverage![n + 1];
      if (n < 2 && out.some((p) => p.id === (n === 0 ? "state" : "age"))) return; // already reported above
      // The interview did not settle the item. The records may still state it, so this is advice
      // (CHECK), not a code block: the model looks for a chart fact before calling it missing.
      if (!e || e.state === "not_asked") out.push({ id: `item-${n + 1}`, criterion: itemLabel(item), status: "CHECK", evidence: "never asked in the interview", basis: "interview" });
      else if (e.state === "asked_no_answer" || e.state === "vague") out.push({ id: `item-${n + 1}`, criterion: itemLabel(item), status: "CHECK", evidence: `asked, no usable answer: "${e.answer}"`, basis: "interview" });
    });
  }
  return out;
}

/** Date arithmetic done once by code: each ISO date on the chart as days before the consult. */
export function dateMath(chart: ChartIn, asOf: string, max = 14): string[] {
  return chartDates(chart)
    .map((date) => ({ date, days: daysBefore(date, asOf) }))
    .filter((x): x is { date: string; days: number } => x.days !== null && x.days >= 0 && x.days <= 800)
    .slice(0, max)
    .map(({ date, days }) => `${date} = ${days} day${days === 1 ? "" : "s"} before the consult${days >= 14 ? ` (${Math.floor(days / 7)} weeks${days % 7 ? ` ${days % 7} d` : ""})` : ""}`);
}

/** The block the model reads. */
export function precheckText(list: readonly Precheck[], dates: readonly string[] = [], numbered = false): string {
  const lines = list.map((p, i) => `- ${numbered ? `P${i + 1} · ` : ""}${p.status} · ${p.criterion} — ${p.evidence} [${p.basis}]`);
  return [
    "VERIFIED_PRECHECKS (worked out by code before you read the chart):",
    ...(lines.length ? lines : ["- none apply to this request"]),
    ...(dates.length ? ["DATE MATH (by code; use these, do not recompute):", ...dates.map((x) => `- ${x}`)] : []),
  ].join("\n");
}

/** Reasons a prescription must not be issued: every FAIL and MISSING that names it. */
export function precheckBlocks(list: readonly Precheck[], rx: { catalogItemId: string; strength?: string }): string[] {
  const t = rxText(rx.catalogItemId, rx.strength);
  return list
    .filter((p) => (p.status === "FAIL" || p.status === "MISSING") && p.rulesOut && (p.rulesOut.any || p.rulesOut.products?.includes(rx.catalogItemId) || (p.rulesOut.ingredient?.test(t) ?? false)))
    .map((p) => `pre-check ${p.status}: ${p.criterion} (${p.evidence})`);
}

/** The blocks for the prescription the model actually wrote. When it is a different product than was
 *  requested (a progestin-only pill request answered with a combined pill, say), the checks that
 *  belong to that product (blood pressure, pregnancy, BMI, approved use) are run for it too, on the
 *  same typed values (they describe the patient, not the product). */
export function blocksFor(input: PrecheckInput, ctx: PrecheckContext, list: readonly Precheck[], rx: { catalogItemId: string; strength?: string }): string[] {
  const own = rx.catalogItemId === input.request.productId ? [] : runPrechecks({ ...input, request: { ...input.request, productId: rx.catalogItemId } }, { ...(ctx.digest ? { digest: ctx.digest } : {}), ...(ctx.coverage ? { coverage: ctx.coverage } : {}), ...(ctx.typed ? { typed: ctx.typed } : {}) });
  return [...new Set([...precheckBlocks(list, rx), ...precheckBlocks(own, rx)])];
}
