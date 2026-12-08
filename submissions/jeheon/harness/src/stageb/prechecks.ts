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
// A value that is absent or ambiguous is reported MISSING or left out. It is never a PASS.
// After the model answers, a prescription that a FAIL (or a MISSING measurement the guideline
// requires) rules out is not issued: it goes to a physician (precheckBlocks).
import { product } from "../catalog.ts";
import type { InhouseDigest } from "../inhouse/records.ts";
import { GLP1_PRODUCTS, tiersFor } from "../stagea/checklist.ts";
import { type Coverage, itemLabel } from "../stagea/coverage.ts";
import { bmiOf, chartAges, chartAllergies, chartBmi, chartBp, chartCodes, chartDates, chartFlag, chartLocation, heightIn, weightLb } from "./chart-extract.ts";
import type { ChartIn } from "./decide.ts";

export type Precheck = {
  id: string;
  criterion: string;
  status: "PASS" | "FAIL" | "MISSING";
  evidence: string;
  basis: "records" | "chart" | "interview";
  /** Which prescriptions this result rules out: all of them, the listed products, or any option whose text names the ingredient. */
  rulesOut?: { any?: true; products?: string[]; ingredient?: RegExp };
};

export type PrecheckInput = { asOf: string; request: { kind: "new" | "refill"; productId: string }; chart: ChartIn };
export type PrecheckContext = { digest?: InhouseDigest; coverage?: Coverage; checklist?: readonly string[] };

const ESTROGEN_CONTRACEPTION = ["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"];
const DAY = 86_400_000;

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
    // Otherwise the most recent Epic vitals (final, with units in the value).
    const vital = (label: RegExp) => d.items.filter((i) => i.kind === "vitalSignObservations" && label.test(i.label) && notRetracted(i.status)).sort((a, b) => (a.ageDays ?? 1e9) - (b.ageDays ?? 1e9))[0];
    const hv = vital(/^height$/i), wv = vital(/^weight$/i);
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

  // 1. Age 18 or older.
  const dobAges = d ? d.identity.birthDates.filter((b) => b.age !== null) : [];
  if (dobAges.length) {
    const under = dobAges.filter((b) => b.age! < 18);
    out.push(under.length
      ? { id: "age", criterion: "age 18 or older", status: "FAIL", evidence: under.map((b) => `${b.source} gives age ${b.age}`).join("; "), basis: "records", rulesOut: { any: true } }
      : { id: "age", criterion: "age 18 or older", status: "PASS", evidence: dobAges.map((b) => `age ${b.age} (${b.source})`).join("; "), basis: "records" });
  } else {
    const ages = chartAges(chart);
    const under = ages.find((a) => a.first < 18);
    if (under) out.push({ id: "age", criterion: "age 18 or older", status: "FAIL", evidence: under.evidence, basis: "chart", rulesOut: { any: true } });
    else if (!ages.length) { if (!settled(2)) out.push({ id: "age", criterion: "age 18 or older", status: "MISSING", evidence: "no age on the chart", basis: "chart" }); }
    else if (ages.every((a) => a.all.every((n) => n >= 18))) out.push({ id: "age", criterion: "age 18 or older", status: "PASS", evidence: ages.map((a) => a.evidence).join("; "), basis: "chart" });
    // an age fact that also carries a number under 18 is left to the model
  }

  // 2. Physically in Utah now.
  const here = d?.location.currentState;
  if (here) {
    out.push(here === "UT"
      ? { id: "state", criterion: "physically in Utah now", status: "PASS", evidence: "intake answer current_state: Utah", basis: "records" }
      : { id: "state", criterion: "physically in Utah now", status: "FAIL", evidence: `intake answer current_state: ${here}`, basis: "records", rulesOut: { any: true } });
  } else {
    const loc = chartLocation(chart);
    if (!loc) { if (!settled(1)) out.push({ id: "state", criterion: "physically in Utah now", status: "MISSING", evidence: "no current location on the chart", basis: "chart" }); }
    else out.push(loc.state === "utah"
      ? { id: "state", criterion: "physically in Utah now", status: "PASS", evidence: loc.evidence, basis: "chart" }
      : { id: "state", criterion: "physically in Utah now", status: "FAIL", evidence: loc.evidence, basis: "chart", rulesOut: { any: true } });
  }

  // 3. Approved use.
  if (tiers?.referenceOnly) out.push({ id: "approved-use", criterion: "an approved use the AI consult may prescribe for", status: "FAIL", evidence: `${product(pid)?.name ?? pid} is reference only: ${tiers.cautions[0] ?? "no approved indication"}`, basis: "records", rulesOut: { products: [pid] } });

  // 4. Blood pressure (combined hormonal contraception: CDC US MEC / US SPR; sildenafil: label caution band).
  if (ESTROGEN_CONTRACEPTION.includes(pid) || pid === "sildenafil") {
    const estrogen = ESTROGEN_CONTRACEPTION.includes(pid);
    const criterion = estrogen ? "blood pressure below 140/90, measured in the last 12 months" : "resting blood pressure between 90/50 and 170/110";
    const rulesOut = { products: estrogen ? ESTROGEN_CONTRACEPTION : ["sildenafil"] };
    const bad = estrogen ? ([s, di]: [number, number]) => s >= 140 || di >= 90 : ([s, di]: [number, number]) => s < 90 || di < 50 || s > 170 || di > 110;
    const facts = chartBp(chart);
    const dated = facts.filter((b) => b.t !== null).sort((a, b) => b.t! - a.t!);
    const undated = facts.filter((b) => b.t === null);
    const latest = dated[0];
    // An undated reading may be the newest one, so a bad undated reading fails the check too.
    const failing = [latest, ...undated].filter((b): b is NonNullable<typeof b> => !!b && b.readings.some(bad))[0];
    if (failing) {
      const severe = estrogen && failing.readings.some(([s, di]) => s >= 160 || di >= 100);
      out.push({ id: "bp", criterion, status: "FAIL", evidence: `${failing.evidence}${failing.date ? ` (${failing.date})` : ""}${estrogen ? (severe ? " — 160/100 or higher (US MEC category 4)" : " — 140-159/90-99 (US MEC category 3)") : ""}`, basis: "chart", rulesOut });
    } else if (!facts.length) {
      if (estrogen) out.push({ id: "bp", criterion, status: "MISSING", evidence: "no blood pressure reading on the chart", basis: "chart", rulesOut });
    } else if (latest) {
      const age = daysBefore(latest.date!, asOf);
      if (estrogen && age !== null && age > 366) out.push({ id: "bp", criterion, status: "MISSING", evidence: `latest dated reading is ${age} days before the consult (${latest.evidence}, ${latest.date})`, basis: "chart", rulesOut });
      else if (!undated.length || !estrogen) out.push({ id: "bp", criterion, status: "PASS", evidence: `${latest.evidence} (${latest.date}${age !== null ? `, ${age} days before the consult` : ""})`, basis: "chart" });
      // dated and normal, but an undated reading exists too: recency is left to the model
    }
    // only undated, normal readings: recency unknown, left to the model
  }

  // 5. BMI eligibility for a new weight-management start (label: 30+, or 27-29.9 with a weight-related condition).
  if (GLP1_PRODUCTS.includes(pid) && request.kind === "new") {
    const criterion = "BMI 30 or higher, or 27-29.9 with a weight-related condition";
    const rulesOut = { products: GLP1_PRODUCTS };
    const fromRecords = d ? recordBmi(d) : null;
    const fromChart = fromRecords ? null : chartBmi(chart);
    const b = fromRecords ?? fromChart;
    const basis = fromRecords ? "records" as const : "chart" as const;
    if (!b) out.push({ id: "bmi", criterion, status: "MISSING", evidence: "no BMI, or no height and weight with units", basis: "chart", rulesOut });
    else if (b.bmi < 27) out.push({ id: "bmi", criterion, status: "FAIL", evidence: `BMI ${b.bmi} is under 27 (${b.evidence})`, basis, rulesOut });
    else if (b.bmi >= 30) out.push({ id: "bmi", criterion, status: "PASS", evidence: `BMI ${b.bmi} (${b.evidence})`, basis });
    else {
      // 27-29.9: needs a weight-related condition. Coded ones are found here; a condition the chart states in words is the model's to judge.
      const coded = d
        ? d.items.filter((i) => (i.kind === "conditions" || i.kind === "encounterDiagnoses") && notRetracted(i.status) && !/clinical (resolved|inactive)/i.test(i.status)).flatMap((i) => i.value.split(" · ").slice(0, 1).map((code) => ({ code: code.trim(), evidence: `${i.label} ${code.trim()}` })))
        : chartCodes(chart);
      const hit = coded.map((c) => ({ c, name: WEIGHT_CONDITIONS.find(([re]) => re.test(c.code))?.[1] })).find((x) => x.name);
      out.push(hit
        ? { id: "bmi", criterion, status: "PASS", evidence: `BMI ${b.bmi} (${b.evidence}) with ${hit.name} (${hit.c.evidence})`, basis }
        : { id: "bmi", criterion, status: "MISSING", evidence: `BMI ${b.bmi} (${b.evidence}) is in the 27-29.9 band and code found no coded weight-related condition (hypertension, type 2 diabetes, dyslipidemia, sleep apnea, cardiovascular disease); one stated in the chart in words also counts`, basis });
    }
  }

  // 6. Pregnancy / breastfeeding flags (flags only: a "no" is never turned into a PASS here).
  if (PREGNANCY_STOP.includes(pid)) {
    const f = chartFlag(chart, "pregnancy");
    if (f) out.push({ id: "pregnancy", criterion: "not pregnant", status: "FAIL", evidence: f.evidence, basis: "chart", rulesOut: { products: [pid] } });
  }
  if (BREASTFEEDING_STOP.includes(pid)) {
    const f = chartFlag(chart, "breastfeeding");
    if (f) out.push({ id: "breastfeeding", criterion: "not breastfeeding", status: "FAIL", evidence: f.evidence, basis: "chart", rulesOut: { products: [pid] } });
  }

  // 7. Documented allergies against the catalog options.
  const allergies = d
    ? d.items.filter((i) => i.kind === "allergies" && notRetracted(i.status)).map((i) => ({ substance: i.label.replace(/^Allergy:\s*/i, ""), evidence: `${i.label}${i.value ? ` (${i.value})` : ""}, ${i.ref.split("/")[0]}` }))
    : [];
  for (const a of [...allergies, ...chartAllergies(chart)]) {
    for (const [allergen, ingredient, name] of ALLERGENS) {
      if (!allergen.test(a.substance) || out.some((p) => p.id === `allergy-${name}`)) continue;
      out.push({ id: `allergy-${name}`, criterion: `no documented allergy to ${name}`, status: "FAIL", evidence: `${a.evidence}: ${name} is ruled out; other catalog options are not`, basis: d && allergies.includes(a) ? "records" : "chart", rulesOut: { ingredient } });
    }
  }

  // 8. Interview items that were never asked, or asked without a usable answer (full consult only).
  if (ctx.coverage && ctx.checklist) {
    ctx.checklist.forEach((item, n) => {
      const e = ctx.coverage![n + 1];
      if (n < 2 && out.some((p) => p.id === (n === 0 ? "state" : "age"))) return; // already reported above
      // The interview did not settle the item. The records may still state it, so the model checks
      // the chart before calling it missing (see the prompt: [interview] lines are not copied blindly).
      if (!e || e.state === "not_asked") out.push({ id: `item-${n + 1}`, criterion: itemLabel(item), status: "MISSING", evidence: "never asked in the interview", basis: "interview" });
      else if (e.state === "asked_no_answer" || e.state === "vague") out.push({ id: `item-${n + 1}`, criterion: itemLabel(item), status: "MISSING", evidence: `asked, no usable answer: "${e.answer}"`, basis: "interview" });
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
export function precheckText(list: readonly Precheck[], dates: readonly string[] = []): string {
  const lines = list.map((p) => `- ${p.status} · ${p.criterion} — ${p.evidence} [${p.basis}]`);
  return [
    "VERIFIED_PRECHECKS (worked out by code before you read the chart):",
    ...(lines.length ? lines : ["- none apply to this request"]),
    ...(dates.length ? ["DATE MATH (by code; use these, do not recompute):", ...dates.map((x) => `- ${x}`)] : []),
  ].join("\n");
}

/** Reasons a prescription must not be issued, from FAILs and from MISSING measurements that rule it out. */
export function precheckBlocks(list: readonly Precheck[], rx: { catalogItemId: string; strength?: string }): string[] {
  const t = rxText(rx.catalogItemId, rx.strength);
  return list
    .filter((p) => p.status !== "PASS" && p.rulesOut && (p.rulesOut.any || p.rulesOut.products?.includes(rx.catalogItemId) || (p.rulesOut.ingredient?.test(t) ?? false)))
    .map((p) => `pre-check ${p.status}: ${p.criterion} (${p.evidence})`);
}
