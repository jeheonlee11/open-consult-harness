// Pattern extraction from chart TEXT, kept in one place and used only where nothing typed exists:
// the decision-only endpoint (POST /decide) receives a flat chart of free-text facts, so the
// objective values the pre-checks need (age, state, blood pressure, BMI, allergies) have to be
// read out of labels and values. In a full consult the same values come from typed record fields
// first (src/stageb/prechecks.ts); this module is the fallback, and a second look for bad news.
//
// Rules for every extractor here:
//   - a value counts toward a PASS only when it is written in one plain, expected form, on a fact
//     whose status is settled (not old, refuted, asked-no-answer, unknown, resolved ...), with a
//     date code can place. Negated, hedged, mixed or oddly worded text is "unclear", never a PASS.
//   - bad news (under 18, another state, a high reading) is read more loosely than good news:
//     a doubtful reading may stop a prescription, it may never clear one.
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
// Postal codes of the other states and DC, read only in the "City, ST" position.
const STATE_CODES = "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX VT VA WA WV WI WY DC".split(" ");

const NOT_CURRENT = /\b(old|stale|superseded|outdated|historical|previous|refuted|entered[- ]in[- ]error|other[- ]person)\b/i;
/** Not marked old, refuted or entered in error. Bad news may be read from any current fact. */
export const isCurrent = (f: Fact) => !NOT_CURRENT.test(`${f.status ?? ""}`);
const NOT_SETTLED = /\b(asked[- ]no[- ]answer|no[- ]answer|not[- ]asked|unknown|unconfirmed|unverified|uncertain|unclear|unsure|vague|provisional|suspected|conflict\w*|disputed|resolved|inactive|stopped|not[- ]on[- ]file|family)\b/i;
/** Current AND settled: the only facts a PASS may rest on. */
export const isUsable = (f: Fact) => isCurrent(f) && !NOT_SETTLED.test(`${f.status ?? ""}`);
const text = (f: Fact) => `${f.label}: ${f.value}`;
const DAY = 86_400_000;

// ---------- dates ----------
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MON = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
/** A calendar date as written, as the span of days it can mean ("2026-10" is the whole month). */
export type DateSpan = { from: number; to: number };
const span = (y: number, m?: number, d?: number): DateSpan | null => {
  if (y < 1900 || y > 2100 || (m !== undefined && (m < 1 || m > 12)) || (d !== undefined && (d < 1 || d > 31))) return null;
  if (m === undefined) return { from: Date.UTC(y, 0, 1), to: Date.UTC(y, 11, 31) };
  if (d === undefined) return { from: Date.UTC(y, m - 1, 1), to: Date.UTC(y, m, 0) };
  const t = Date.UTC(y, m - 1, d);
  return new Date(t).getUTCDate() === d ? { from: t, to: t } : null;
};
/** Every calendar date written in a text: 2026-10-01, 2026-10, 10/1/2026, Oct 1, 2026, 1 October 2026,
 *  Oct 2026, and a bare year. Relative words ("last week", "in October") are not dates. */
export function dateSpans(s: string): DateSpan[] {
  const out: DateSpan[] = [];
  let rest = s;
  const take = (re: RegExp, make: (m: RegExpMatchArray) => DateSpan | null) => {
    rest = rest.replace(re, (...args) => {
      const sp = make(args as unknown as RegExpMatchArray);
      if (sp) out.push(sp);
      return " ";
    });
  };
  const mon = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  take(/\b(\d{4})-(\d{1,2})-(\d{1,2})(?:T[\d:.+Z-]*)?/g, (m) => span(Number(m[1]), Number(m[2]), Number(m[3])));
  take(/\b(\d{4})-(\d{1,2})\b/g, (m) => span(Number(m[1]), Number(m[2])));
  take(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g, (m) => span(Number(m[3]), Number(m[1]), Number(m[2])));
  take(new RegExp(`\\b${MON}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "gi"), (m) => span(Number(m[3]), mon(m[1]!), Number(m[2])));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MON}\\.?,?\\s+(\\d{4})\\b`, "gi"), (m) => span(Number(m[3]), mon(m[2]!), Number(m[1])));
  take(new RegExp(`\\b${MON}\\.?,?\\s+(?:of\\s+)?(\\d{4})\\b`, "gi"), (m) => span(Number(m[2]), mon(m[1]!)));
  take(/\b((?:19|20)\d{2})\b/g, (m) => span(Number(m[1])));
  return out;
}
/** Text with every written date removed, so that date digits are never read as a value. */
const stripDates = (s: string) => s.replace(/\b\d{4}-\d{1,2}(-\d{1,2})?\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, " ");
export type When = "recent" | "old" | "unknown";
/** Where a written date falls against the consult day: "recent" only when every day it can mean is
 *  within the last 12 months and not in the future; "old" only when every day is older; else unknown. */
export function whenIs(sp: DateSpan | null | undefined, asOf: string): When {
  const now = Date.parse(asOf.slice(0, 10));
  if (!sp || !Number.isFinite(now)) return "unknown";
  if (sp.from > now + DAY) return "unknown";
  if (now - sp.to > 366 * DAY) return "old";
  return now - sp.from <= 366 * DAY ? "recent" : "unknown";
}
const oldest = (spans: DateSpan[]) => spans.slice().sort((a, b) => a.from - b.from)[0] ?? null;

// ---------- age ----------
const AGE_LABEL = /^(?:patient(?:'s)? )?age(?: \(?(?:years|yrs)\)?| (?:and|&|\/) (?:date of birth|dob|sex|gender)| 18 or older| now| today)?$/i;
const SEX_WORD = "(?:female|male|woman|man|f|m)";
const AGE_LEAD = new RegExp(`^(?:(?:i'?m|i am|she is|he is|patient is|aged?)\\s+)?(\\d{1,3})(?:\\s*-?\\s*(?:years?(?:[- ]old)?|y\\/?o|yo|yrs?))?(?:[- ]${SEX_WORD})?[.!]?$`, "i");
// Another clause of the value that states an age: a bare number ("(19)"), "17 per Epic", "age 17",
// "17 years old". "sexually active since 16" and "3 children" are not age statements.
const AGE_CLAUSE = /^(\d{1,3})(?:\s*(?:years?(?:[- ]old)?|y\/?o|yo))?(?:\s+(?:per|according|by|in|on|from)\b.*)?$|\bage[ds]?\s*(?:is|of|=|:)?\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:years?[- ]old|y\/?o|yo)\b/i;
export type AgeRead = { kind: "adult" | "minor" | "unclear"; age?: number; evidence: string };
/** One reading per current "Age" fact.
 *  adult: the value leads with one plain age of 18 or more ("29 (DOB 1997-08-09)", "34-year-old female")
 *         and no other clause states an age under 18.
 *  minor: the plain age it leads with, or else the first number written, is under 18 (bad news is read loosely).
 *  unclear: everything else ("not 18 yet", "18?", "mother is 45", "19 per profile; Epic DOB gives 17"). */
export function chartAge(chart: ChartIn): AgeRead[] {
  const out: AgeRead[] = [];
  for (const f of chart.facts) {
    if (!AGE_LABEL.test(f.label.trim()) || !isCurrent(f)) continue;
    const v = stripDates(f.value);
    const clauses = v.split(/[(;,)]/).map((c) => c.trim());
    let i = 0;
    while (i < clauses.length - 1 && new RegExp(`^(?:|hi|hello|${SEX_WORD})$`, "i").test(clauses[i]!)) i++;
    const lead = clauses[i]!;
    const plain = lead.match(AGE_LEAD);
    const first = v.match(/\b(\d{1,3})\b/);
    const negated = /\b(not|n't|never|no|under|below|almost|nearly|until|unless)\b|\?/i.test(lead);
    const firstUnder = !!first && Number(first[1]) > 0 && Number(first[1]) < 18 && !/\b(over|older|above|at least|more than)\b/i.test(v.slice(0, first.index));
    if (plain ? Number(plain[1]) < 18 : firstUnder) { out.push({ kind: "minor", age: Number(plain ? plain[1] : first![1]), evidence: text(f) }); continue; }
    const others = clauses.slice(i + 1).flatMap((c) => { const m = c.match(AGE_CLAUSE); return m ? [Number(m[1] ?? m[2] ?? m[3])] : []; });
    if (plain && !negated && isUsable(f) && Number(plain[1]) < 130 && others.every((n) => n >= 18)) out.push({ kind: "adult", age: Number(plain[1]), evidence: text(f) });
    else out.push({ kind: "unclear", evidence: text(f) });
  }
  return out;
}

// ---------- location ----------
const LOCATION_LABEL = /^(?:(?:patient(?:'s)? )?(?:current |present )?(?:physical )?location(?: now| today| right now)?|physically (?:in|located|present)\b.*|(?:what|which) state are you (?:physically )?in\b.*|where are you (?:physically|located|right now)\b.*|current state)\??$/i;
// The one form that reads as "in Utah now": an optional "at home in", an optional city, then Utah.
const UTAH_LEAD = /^(?:(?:yes|yeah|yep|correct|confirmed)[,.]?\s*)?(?:(?:i'?m|i am|she is|he is|patient is)\s+)?(?:physically\s+|currently\s+)?(?:(?:at\s+)?home\s+)?(?:in\s+)?(?:[a-z][a-z.'-]*(?: [a-z][a-z.'-]*){0,3},\s*)?(?:utah|ut)(?:\s+(?:right now|now|today|currently|at present|at the moment))?[.!]?$/i;
// Words that make a Utah mention something other than "is there now": where they live, mail, were born.
const NOT_NOW = /\b(lives?|living|resid\w*|address|licen[sc]e|based|from|born|raised|grew|usually|normally|mailing|shipping|billing|pharmacy|clinic|works?|working|school|near|line|border)\b/i;
const YES_LEAD = /^(?:yes|yeah|yep|correct|confirmed)\b/i;
const NEGATED = /\b(not|n't|never|no longer|no|outside|out of|away|left|leaving|unknown|unsure|uncertain|unclear|maybe|possibly|probably|declined|refused|but|however|although|except|until)\b|\?/i;
// Signs, in the closing parenthetical, that the patient is somewhere else: an away word, or "in <Place>" that is not "at home in <Place>".
const AWAY = /\b(visiting|travel\w*|trip|vacation|away|temporar\w*|but|however|although|except|until|leaving|moved?|moving|relocat\w*|staying|stationed|deployed|out[- ]of[- ]state)\b|(?<!\bhome )\bin [A-Z][a-z]+/;
/** Every state a text names, in order: full names, and postal codes in the "City, ST" position. */
const statesIn = (v: string): { name: string; i: number }[] => {
  const low = v.toLowerCase();
  const named = [...US_STATES, "utah"].flatMap((st) => { const i = low.search(new RegExp(`\\b${st}\\b`)); return i >= 0 ? [{ name: st, i }] : []; });
  const coded = [...v.matchAll(/,\s*([A-Z]{2})\b/g)].filter((m) => m[1] === "UT" || STATE_CODES.includes(m[1]!)).map((m) => ({ name: m[1] === "UT" ? "utah" : m[1]!, i: m.index! }));
  // "west virginia" also matches "virginia": keep the longest name at a position.
  return [...named, ...coded].filter((x, _, all) => !all.some((y) => y !== x && y.name.length > x.name.length && y.i <= x.i && x.i < y.i + y.name.length)).sort((a, b) => a.i - b.i);
};
export type LocationRead = { kind: "utah" | "other" | "unclear"; state?: string; evidence: string };
/** One reading per current "where is the patient now" fact.
 *  other: the first state the value names is not Utah, and nothing before it negates it
 *        ("Boise, Idaho (temporary contract)", "currently in Nevada for work, home is Provo, Utah").
 *  utah: the value leads with the plain Utah form, names no other state, and anything after the lead
 *        is one closing parenthetical with no sign of being away ("Utah (Provo, UT home address)").
 *  unclear: everything else ("Not in Utah right now", "Lives in Utah; currently in Las Vegas, Nevada",
 *        "unknown (Utah address on file)", a fact with status asked-no-answer). Never a PASS. */
export function chartLocations(chart: ChartIn): LocationRead[] {
  const out: LocationRead[] = [];
  for (const f of chart.facts) {
    const label = f.label.trim();
    if (!LOCATION_LABEL.test(label) || !isCurrent(f)) continue;
    const v = f.value.trim();
    const rawLead = v.split(/[(;]/)[0]!;
    const lead = rawLead.trim();
    const after = v.slice(rawLead.length).trim();
    const first = statesIn(lead)[0];
    if (first && first.name !== "utah" && !NEGATED.test(lead.slice(0, first.i))) { out.push({ kind: "other", state: first.name, evidence: text(f) }); continue; }
    const leadUtah = !NEGATED.test(lead) && !NOT_NOW.test(lead) && (UTAH_LEAD.test(lead) || (YES_LEAD.test(lead) && /\bin utah\b/i.test(label) && statesIn(lead).every((s) => s.name === "utah")));
    const tailOk = after === "" || (/^\([^()]*\)[.]?$/.test(after) && !AWAY.test(after));
    out.push(leadUtah && tailOk && isUsable(f) && statesIn(v).every((s) => s.name === "utah") ? { kind: "utah", state: "utah", evidence: text(f) } : { kind: "unclear", evidence: text(f) });
  }
  return out;
}

// ---------- blood pressure ----------
const BP_LABEL = /\bblood pressure\b|^bp\b/i;
const BP_NOT_A_READING_LABEL = /\b(family|medication|medicine|goal|target)\b/i;
const READING = /\b(\d{2,3})\s*\/\s*(\d{2,3})\b/g;
// A number pair that is a goal, limit or example, not a measurement.
const NOT_MEASURED = /\b(goal|target|threshold|limit|cut-?off|example|e\.g\.|should be|must be|required|needs? to be)\b/i;
const HEDGED = /\b(i think|maybe|not sure|unsure|around|about|approximately|approx|roughly|probably|guess\w*|something like|or so|can't remember|cannot remember|don't remember|do not remember)\b|[?~≈]/i;
const RECORD_SOURCE = /\b(epic|ehr|emr|vitals?|observation|clinic|measured|chart review)\b/i;
const PATIENT_SOURCE = /\b(conversation|answers?|patient|self|interview|intake|chat|reported)\b/i;
export type BpReading = { sys: number; dia: number; when: When; t: number | null; usable: boolean; evidence: string };
const readingsIn = (s: string): [number, number][] =>
  [...stripDates(s).matchAll(READING)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]).filter(([sy, di]) => sy >= 60 && sy <= 260 && di >= 30 && di <= 160 && sy > di);
/** The fact's own `date` is the day of measurement only on a measured record (an Epic vital, a clinic
 *  reading). On a patient's answer it is the day they answered, which says nothing about when the
 *  reading was taken ("118/74 on 2024-06-18 at my old clinic", answered today). */
const measuredOn = (f: Fact): DateSpan | null => {
  const src = `${f.source ?? ""}`;
  if (!f.date || !RECORD_SOURCE.test(src)) return null;
  if (PATIENT_SOURCE.test(src) && !src.includes(f.date)) return null;
  return oldest(dateSpans(f.date));
};
/** Every blood-pressure reading on current facts, each with when it was measured:
 *  a date written next to the reading (the oldest, when several), else the record's own date, else unknown. */
export function chartBpReadings(chart: ChartIn, asOf: string): BpReading[] {
  const out: BpReading[] = [];
  for (const f of chart.facts) {
    const label = f.label.trim();
    if (!BP_LABEL.test(label) || BP_NOT_A_READING_LABEL.test(label) || !isCurrent(f)) continue;
    const segments: string[] = [];
    for (const piece of f.value.split(";")) {
      const parens = [...piece.matchAll(/\(([^()]*)\)/g)].map((m) => m[1]!);
      const base = piece.replace(/\([^()]*\)/g, " ");
      const own = parens.filter((p) => readingsIn(p).length > 0);
      const notes = parens.filter((p) => readingsIn(p).length === 0).join(" ");
      if (readingsIn(base).length) segments.push(`${base} ${notes}`);
      for (const p of own) segments.push(readingsIn(base).length ? p : `${p} ${base} ${notes}`);
    }
    for (const seg of segments) {
      if (NOT_MEASURED.test(seg)) continue;
      const sp = oldest(dateSpans(seg)) ?? measuredOn(f);
      const when = whenIs(sp, asOf);
      for (const [sys, dia] of readingsIn(seg)) out.push({ sys, dia, when, t: sp && when !== "unknown" ? sp.to : null, usable: isUsable(f) && !HEDGED.test(seg), evidence: `${text(f)}${f.date && !seg.includes(f.date) && measuredOn(f) ? ` (${f.date})` : ""}` });
    }
  }
  return out;
}

// ---------- height, weight, BMI ----------
const num = (s: string) => Number(s.replace(/,/g, ""));
/** Weight in pounds from a text with an explicit unit ("221 lb", "90 kg"); null without a unit. */
export function weightLb(s: string): number | null {
  const lb = s.match(/\b(\d{2,3}(?:\.\d+)?)\s*(?:lbs?|pounds?)\b/i);
  if (lb) return num(lb[1]!);
  const kg = s.match(/\b(\d{2,3}(?:\.\d+)?)\s*(?:kg|kilograms?)\b/i);
  return kg ? num(kg[1]!) * 2.20462 : null;
}
/** Height in inches from a text with an explicit unit ("64 in", "5 ft 4 in", "5'4\"", "163 cm").
 *  "50 in the last year" is not a height. */
export function heightIn(s: string): number | null {
  const ft = s.match(/\b([4-7])\s*(?:ft|feet|foot|')\s*(\d{1,2})?\s*(?:in|inches|")?/i);
  if (ft) return Number(ft[1]) * 12 + Number(ft[2] ?? 0);
  const inch = s.match(/\b(\d{2}(?:\.\d+)?)\s*(?:in|inches|")(?![a-z])(?!\s+(?:the|a|an|my|her|his|last|past|about|\d))/i);
  if (inch) return num(inch[1]!);
  const cm = s.match(/\b(\d{3}(?:\.\d+)?)\s*cm\b/i);
  return cm ? num(cm[1]!) / 2.54 : null;
}
export const bmiOf = (lb: number, inches: number) => Math.round(((lb * 703) / (inches * inches)) * 10) / 10;

const BODY_LABEL = /\b(bmi|body mass index|weight|height)\b/i;
const NOT_CURRENT_BODY_LABEL = /\b(condition|goal|target|loss|change|trend|trajectory|history|baseline|prior|previous|starting|start|unit|gain|lost)\b/i;
// A number that is a rule, a goal or a past value, not today's measurement.
const NOT_A_MEASUREMENT = /\b(or (?:higher|more|above|greater|lower|less)|at least|at most|required?|eligib\w*|criteri\w*|goal|target|must|should|threshold|cut-?off|above|over|under|below|less than|more than|greater than)\b|[≥≤<>]/i;
const PAST_VALUE = /\b(old|older|previous|prior|was|were|used to|from|baseline|down|up|lost|gained|since|ago|last (?:year|month)|before)\b/i;
const GUESSED = /\b(self-?estimat\w*|estimat\w*|guess\w*|i think|maybe|not sure|unsure|roughly|approximately|approx|probably|something like|or so)\b|\?/i;
const distinct = (xs: number[]) => [...new Set(xs.map((x) => Math.round(x * 10) / 10))];
const bodyParts = (v: string) => v.split(/[;,()]|→|->/).map((p) => p.trim()).filter((p) => p && !PAST_VALUE.test(p) && !NOT_A_MEASUREMENT.test(p) && !HEDGED.test(p.replace(/BMI\s*[~≈]/i, "BMI ")));

export type BmiRead = { bmi: number; evidence: string; computed: boolean; when: When };
/** BMI the chart states on a BMI / weight / height fact ("BMI ~39", "BMI: 31.9 (186 lb, 64 in)"), else
 *  worked out from one height and one current weight written with units. Null when neither is there,
 *  or when the fact gives a rule ("BMI 30 or higher is required"), a guess, or several different
 *  values. `when` places the weight or BMI against the consult day (the fact's date, or a date in the value). */
export function chartBmi(chart: ChartIn, asOf: string): BmiRead | null {
  const facts = chart.facts.filter((f) => isUsable(f) && BODY_LABEL.test(f.label) && !NOT_CURRENT_BODY_LABEL.test(f.label) && !GUESSED.test(f.value));
  const dated = (f: Fact) => whenIs(oldest(dateSpans(f.value)) ?? oldest(dateSpans(`${f.date ?? ""}`)), asOf);
  for (const f of facts) {
    const parts = bodyParts(f.value);
    const stated = distinct(parts.flatMap((p) => {
      // On a BMI fact, a clause that opens with a two-digit number (no unit) is a BMI value: "32", "28 at last visit".
      const m = /^bmi\b|^body mass index\b/i.test(f.label.trim()) && /^[~≈]?\s*\d{2}(?:\.\d+)?\b(?!\s*(?:lbs?|pounds?|kg|in\b|inches|cm|%|\/))/.test(p) ? p.match(/(\d{2}(?:\.\d+)?)/) : p.match(/\bBMI\b\s*(?:is|of|=|:)?\s*[~≈]?\s*(\d{2}(?:\.\d+)?)\b(?!\s*(?:-|to|–)\s*\d)/i);
      return m ? [Number(m[1])] : [];
    }));
    if (stated.length === 1 && stated[0]! >= 10 && stated[0]! <= 90) return { bmi: stated[0]!, evidence: text(f), computed: false, when: dated(f) };
    if (stated.length > 1) return null;
  }
  const one = (label: RegExp, read: (s: string) => number | null) => {
    const hits = facts.filter((f) => label.test(f.label)).flatMap((f) => distinct(bodyParts(f.value).map(read).filter((x): x is number => x !== null)).map((v) => ({ v, f })));
    return distinct(hits.map((h) => h.v)).length === 1 ? hits[0]! : null;
  };
  const lb = one(/\bweight\b|\bbmi\b/i, weightLb);
  const inches = one(/\bheight\b|\bbmi\b/i, heightIn);
  if (lb && inches && inches.v >= 48 && inches.v <= 90 && lb.v >= 60 && lb.v <= 700) return { bmi: bmiOf(lb.v, inches.v), evidence: lb.f === inches.f ? text(lb.f) : `${text(lb.f)}; ${text(inches.f)}`, computed: true, when: dated(lb.f) };
  return null;
}

// ---------- flags ----------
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

const CODE = /(?<![A-Za-z0-9.])([A-TV-Z]\d{2}(?:\.\d{1,4})?)(?![A-Za-z0-9])/g;
// Text that names a diagnosis the patient does not (or may not) have.
const NOT_THE_PATIENTS = /\b(family|mother|father|sister|brother|parent|grand\w+|aunt|uncle|ruled out|rule out|r\/o|not confirmed|unconfirmed|denies|denied|no evidence|negative for|suspected|possible|probable|screen(?:ing|ed)? for|history of gestational|refuted|resolved|inactive|no longer)\b/i;
/** ICD-10 codes of conditions the patient has now: written in the label or value of a settled fact,
 *  or in a source that names a condition / diagnosis record ("epic Condition G47.33"). A code on a
 *  family-history, ruled-out, resolved or question-id text does not count. */
export function chartCodes(chart: ChartIn): { code: string; evidence: string }[] {
  const out: { code: string; evidence: string }[] = [];
  for (const f of chart.facts) {
    if (!isUsable(f) || NOT_THE_PATIENTS.test(`${f.label} ${f.value}`)) continue;
    const src = `${f.source ?? ""}`;
    const fromSource = [...src.matchAll(/\b(?:condition|diagnos[ei]s|problem(?: list)?|encounter diagnosis)\b[^;]*/gi)].map((m) => m[0]).join(" ");
    for (const m of `${f.label} ${f.value} ${fromSource}`.matchAll(CODE)) out.push({ code: m[1]!, evidence: text(f) });
  }
  return out;
}

/** ISO dates written anywhere on the chart (date fields and values), newest first. */
export function chartDates(chart: ChartIn): string[] {
  const seen = new Set<string>();
  for (const f of chart.facts) for (const m of `${f.date ?? ""} ${f.value}`.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) seen.add(m[1]!);
  return [...seen].sort().reverse();
}
