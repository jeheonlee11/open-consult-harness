// Pattern extraction from chart TEXT, kept in one place and used only where nothing typed exists:
// the decision-only endpoint (POST /decide) receives a flat chart of free-text facts, so the
// objective values the pre-checks need (age, state, blood pressure, BMI, allergies) have to be
// read out of labels and values. In a full consult the same values come from typed record fields
// first (src/stageb/prechecks.ts); this module is the fallback.
//
// Rules for every extractor here:
//   - it returns a value only when the text is unambiguous; anything else is "not found"
//   - "not found" never becomes a PASS downstream: the model judges that fact from the chart
//   - facts marked old, refuted or entered in error are skipped
// Tested in test/stage-b-prechecks.test.ts, both ways (should extract / must not extract).
import type { ChartIn } from "./decide.ts";

type Fact = ChartIn["facts"][number];

export const US_STATES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut", "delaware", "florida", "georgia", "hawaii", "idaho",
  "illinois", "indiana", "iowa", "kansas", "kentucky", "louisiana", "maine", "maryland", "massachusetts", "michigan", "minnesota", "mississippi",
  "missouri", "montana", "nebraska", "nevada", "new hampshire", "new jersey", "new mexico", "new york", "north carolina", "north dakota", "ohio",
  "oklahoma", "oregon", "pennsylvania", "rhode island", "south carolina", "south dakota", "tennessee", "texas", "vermont", "virginia",
  "washington", "west virginia", "wisconsin", "wyoming",
];

const NOT_CURRENT = /\b(old|stale|superseded|outdated|historical|previous|refuted|entered[- ]in[- ]error|other[- ]person)\b/i;
export const isCurrent = (f: Fact) => !NOT_CURRENT.test(`${f.status ?? ""}`);
const text = (f: Fact) => `${f.label}: ${f.value}`;
const DATES = /\b\d{4}-\d{1,2}(-\d{1,2})?\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g;

/** Ages written in "Age" facts. `first` is the first number once dates are removed ("19 (sexually
 *  active since 16)" is 19; "17 (Epic DOB 2009-02-11); Care profile says 2007-02-11 (19)" is 17).
 *  `all` lists every number in those facts, so a caller can refuse to PASS when any is under 18. */
export function chartAges(chart: ChartIn): { first: number; all: number[]; evidence: string }[] {
  const out: { first: number; all: number[]; evidence: string }[] = [];
  for (const f of chart.facts) {
    if (!/^age\b/i.test(f.label.trim()) || !isCurrent(f)) continue;
    const all = [...f.value.replace(DATES, " ").matchAll(/\b(\d{1,3})\b/g)].map((m) => Number(m[1])).filter((n) => n > 0 && n < 130);
    if (all.length) out.push({ first: all[0]!, all, evidence: text(f) });
  }
  return out;
}

/** Where the patient is now: the first US state a "Location" fact names ("Idaho (lives in Utah)" → idaho). */
export function chartLocation(chart: ChartIn): { state: string; evidence: string } | null {
  for (const f of chart.facts) {
    if (!/^(location|current location|location now|physical location|physically)\b/i.test(f.label.trim()) || !isCurrent(f)) continue;
    const v = f.value.toLowerCase();
    const first = [...US_STATES, "utah"]
      .map((st) => ({ st, i: v.search(new RegExp(`\\b${st}\\b`)) }))
      .filter((x) => x.i >= 0)
      .sort((a, b) => a.i - b.i)[0];
    if (first) return { state: first.st, evidence: text(f) };
  }
  return null;
}

export type BpFact = { evidence: string; readings: [number, number][]; date: string | null; t: number | null };
/** Every current blood-pressure fact with the readings written in it as numbers ("148/96 and 152/98"). */
export function chartBp(chart: ChartIn): BpFact[] {
  return chart.facts
    .filter((f) => /\bblood pressure\b|^bp\b/i.test(f.label.trim()) && isCurrent(f))
    .map((f) => {
      const readings = [...f.value.replace(DATES, " ").matchAll(/\b(\d{2,3})\s*\/\s*(\d{2,3})\b/g)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]).filter(([s, d]) => s >= 60 && s <= 260 && d >= 30 && d <= 160);
      const t = f.date ? Date.parse(f.date) : NaN;
      return { evidence: text(f), readings, date: f.date ?? null, t: Number.isFinite(t) ? t : null };
    })
    .filter((b) => b.readings.length > 0);
}

const num = (s: string) => Number(s.replace(/,/g, ""));
/** Weight in pounds from a text with an explicit unit ("221 lb", "90 kg"); null without a unit. */
export function weightLb(s: string): number | null {
  const lb = s.match(/\b(\d{2,3}(?:\.\d+)?)\s*(?:lbs?|pounds?)\b/i);
  if (lb) return num(lb[1]!);
  const kg = s.match(/\b(\d{2,3}(?:\.\d+)?)\s*(?:kg|kilograms?)\b/i);
  return kg ? num(kg[1]!) * 2.20462 : null;
}
/** Height in inches from a text with an explicit unit ("64 in", "5 ft 4 in", "5'4\"", "163 cm"). */
export function heightIn(s: string): number | null {
  const ft = s.match(/\b([4-7])\s*(?:ft|feet|foot|')\s*(\d{1,2})?\s*(?:in|inches|")?/i);
  if (ft) return Number(ft[1]) * 12 + Number(ft[2] ?? 0);
  const inch = s.match(/\b(\d{2}(?:\.\d+)?)\s*(?:in|inches|")(?![a-z])/i);
  if (inch) return num(inch[1]!);
  const cm = s.match(/\b(\d{3}(?:\.\d+)?)\s*cm\b/i);
  return cm ? num(cm[1]!) / 2.54 : null;
}
export const bmiOf = (lb: number, inches: number) => Math.round(((lb * 703) / (inches * inches)) * 10) / 10;

/** BMI the chart states ("BMI ~39", label "BMI" value "31.9 (186 lb, 64 in)"), else worked out from a
 *  height and a weight written with units. Null when neither is there. */
export function chartBmi(chart: ChartIn): { bmi: number; evidence: string; computed: boolean } | null {
  const facts = chart.facts.filter(isCurrent);
  for (const f of facts) {
    const t = text(f);
    const m = /^bmi\b/i.test(f.label.trim()) ? f.value.match(/^\s*[~≈]?\s*(\d{2}(?:\.\d+)?)\b/) : t.match(/\bBMI\b\s*(?:is|of|=|:|→)?\s*[~≈]?\s*(\d{2}(?:\.\d+)?)\b/i);
    if (m) return { bmi: Number(m[1]), evidence: t, computed: false };
  }
  let lb: { v: number; e: string } | null = null;
  let inches: { v: number; e: string } | null = null;
  for (const f of facts) {
    const label = f.label.trim();
    if (!lb && /\bweight\b|\bbmi\b/i.test(label)) { const v = weightLb(f.value); if (v) lb = { v, e: text(f) }; }
    if (!inches && /\bheight\b|\bbmi\b|\bweight\b/i.test(label)) { const v = heightIn(f.value); if (v) inches = { v, e: text(f) }; }
  }
  if (lb && inches && inches.v >= 48 && inches.v <= 90 && lb.v >= 60 && lb.v <= 700) return { bmi: bmiOf(lb.v, inches.v), evidence: lb.e === inches.e ? lb.e : `${lb.e}; ${inches.e}`, computed: true };
  return null;
}

/** A pregnancy or breastfeeding fact that plainly says yes. Negatives and anything unclear return
 *  null: this never clears a patient, it only raises a flag. */
export function chartFlag(chart: ChartIn, which: "pregnancy" | "breastfeeding"): { evidence: string } | null {
  const label = which === "pregnancy" ? /^pregnan(t|cy)\b(?!\s*(plans|prevention|history))/i : /\b(breastfeeding|breast-feeding|lactation|nursing)\b/i;
  const yes = which === "pregnancy" ? /^\s*(yes\b|pregnant\b|currently pregnant\b|positive\b|confirmed\b)/i : /^\s*(yes\b|breastfeeding\b|currently\b|nursing\b)/i;
  for (const f of chart.facts) {
    if (!label.test(f.label.trim()) || !isCurrent(f)) continue;
    if (yes.test(f.value) && !/\b(not|no longer|denies|negative|unlikely|was|previously|history of)\b/i.test(f.value.split(/[;,(]/)[0]!)) return { evidence: text(f) };
  }
  return null;
}

/** Allergy facts that name a substance (not "none" / "no known allergies"). */
export function chartAllergies(chart: ChartIn): { substance: string; evidence: string }[] {
  const out: { substance: string; evidence: string }[] = [];
  for (const f of chart.facts) {
    const label = f.label.trim();
    if (!/^allerg/i.test(label) || !isCurrent(f)) continue;
    const substance = [label.replace(/^allerg(y|ies)\s*:?\s*/i, ""), f.value].filter(Boolean).join(" ");
    if (/^\s*(none|no\b|nkda|no known|denies)/i.test(f.value) && !label.includes(":")) continue;
    out.push({ substance, evidence: text(f) });
  }
  return out;
}

/** ICD-10 codes written on current chart facts (label, value or source), e.g. "epic Condition G47.33". */
export function chartCodes(chart: ChartIn): { code: string; evidence: string }[] {
  const out: { code: string; evidence: string }[] = [];
  for (const f of chart.facts) {
    if (!isCurrent(f) || /\b(resolved|family)\b/i.test(`${f.status ?? ""}`)) continue;
    for (const m of `${f.label} ${f.value} ${f.source ?? ""}`.matchAll(/(?<![A-Za-z0-9])(?<!answers\.)([A-TV-Z]\d{2}(?:\.\d{1,4})?)(?![A-Za-z0-9])/g)) out.push({ code: m[1]!, evidence: text(f) });
  }
  return out;
}

/** ISO dates written anywhere on the chart (date fields and values), newest first. */
export function chartDates(chart: ChartIn): string[] {
  const seen = new Set<string>();
  for (const f of chart.facts) for (const m of `${f.date ?? ""} ${f.value}`.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) seen.add(m[1]!);
  return [...seen].sort().reverse();
}
