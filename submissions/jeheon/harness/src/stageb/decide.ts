// Stage B: decide from a chart alone (POST /decide, and later the end of a full consult).
// Input is the chart and nothing else: no records, no conversation. The model judges with the
// guideline notes for the product; code then checks hard boundaries only:
//   - decision shape (prescription exactly when prescribing; needs_more says what is needed)
//   - the prescription is a real catalog product / form / strength (any catalog product)
//   - service limits stated in the chart: under 18, or physically in another US state → no prescription
// A shape or catalog problem gets one retry with the exact violation; then, or on any model error or
// timeout, the answer is a hand-off to a physician (fail closed).
import { z } from "zod";
import { checkPrescription, product, products } from "../catalog.ts";
import { type Decision, defer, Need, Outcome } from "../contract.ts";
import { llm } from "../llm.ts";
import { plannerModel } from "../planner.ts";
import { schedulesFor, scheduleList } from "./dosing.ts";
import { guidelineContext, relatedProducts } from "./guidelines.ts";

export const ChartFact = z.looseObject({
  label: z.string(),
  value: z.string(),
  source: z.string().nullish(),
  date: z.string().nullish(),
  status: z.string().nullish(),
  quote: z.string().nullish(),
});
export const ChartIn = z.looseObject({
  facts: z.array(ChartFact),
  conflicts: z.array(z.looseObject({ about: z.string(), detail: z.string(), resolution: z.string().nullish() })).optional(),
});
export type ChartIn = z.infer<typeof ChartIn>;

export const DecideIn = z.object({
  asOf: z.string(),
  timeZone: z.string(),
  request: z.object({ kind: z.enum(["new", "refill"]), productId: z.string(), note: z.string() }),
  chart: ChartIn,
});
export type DecideIn = z.infer<typeof DecideIn>;

const ModelOut = z.object({
  outcome: Outcome,
  prescription: z
    .object({
      catalogItemId: z.string(),
      strength: z.string(),
      form: z.string(),
      /** One schedule name from the DOSING SCHEDULES list (code writes the sig from it). */
      frequency: z.string(),
      sig: z.string(),
      quantity: z.number(),
      daysSupply: z.number(),
      refills: z.number(),
    })
    .nullable(),
  needs: z.array(Need),
  confidence: z.number(),
  rationale: z.string(),
  /** The chart facts the decision rests on, in the chart's own words. */
  keyFacts: z.array(z.string()),
  /** One or two plain sentences to the patient: what was decided and why (no jargon, "you"). */
  patientReason: z.string(),
  /** What the patient needs to hear (for the reply writer; not scored here). */
  counselingPoints: z.array(z.string()),
});
type ModelOut = z.infer<typeof ModelOut>;

export type DecideResult = {
  decision: Decision;
  patientReason: string;
  counselingPoints: string[];
  /** What happened, for logs and tests: "model", "retried", "boundary", "fallback". */
  path: string;
  notes: string[];
  costUsd: number;
};

// ---------- prompt (static part first, so providers can cache the prefix) ----------
const SYSTEM = `You are the deciding physician for a Utah telehealth service. You see ONLY the chart below (facts with source, date, status and quotes; conflicts between sources). Decide one outcome:
prescribe | decline | needs_more | urgent_care | defer_to_physician.
Rules:
- Use only facts in the chart. Do not assume a fact the chart does not state; if a decision-critical fact is missing, that is needs_more (or defer_to_physician when only a physician can settle it).
- Facts marked old, stale or superseded are not current. Refuted or entered-in-error entries do not count. Unresolved conflicts that change the answer are not settled in the patient's favor.
- When prescribing, pick a catalog product, form and strength exactly as written in the catalog list, and a frequency exactly as named in DOSING SCHEDULES for that strength (the label's schedule; e.g. the estradiol patch is once weekly), the lowest appropriate strength for a new start, and for refills the dose the history supports. Give a full sig, quantity, daysSupply (1-90) and refills (0-3).
- needs lists what is missing: labs, in_person_exam, records, specialist (needs_more must name at least one; other outcomes may leave it empty).
- rationale: 1-3 sentences naming the deciding facts. keyFacts: the chart facts you relied on, quoted. patientReason: 1-2 plain sentences to the patient ("you"), naming the medicine if prescribing, no jargon or category numbers. counselingPoints: 2-4 short points the patient needs (how to take it or the safe alternative and next step, warning signs that need care). Say only what the guideline notes, the catalog or the chart support: no thresholds, numbers or products that are not written there, and on any outcome other than prescribe no doses or strengths of any medicine (name an alternative without a dose). Name only medicines in the catalog list; describe any other treatment generically (e.g. "bladder-only antibiotics", "an antibiotic that treats kidney infection").
- BMI: use a BMI the chart states; if it gives only height and weight, work BMI out from them. Height and weight on the chart are enough for any BMI-based decision.`;

/** The requested product plus the products whose own guideline pack the request's notes include
 *  (e.g. combined pill → patch, ring, progestin-only pill). Keeps the prompt short; any catalog
 *  product is still allowed by the gate. Products without a pack fall back to their catalog area. */
function catalogPool(productId: string) {
  const related = relatedProducts(productId);
  const req = product(productId);
  return products.filter((p) => p.id === productId || (related ? related.includes(p.id) : req && p.area === req.area));
}
function catalogFor(productId: string): string {
  return catalogPool(productId)
    .map((p) => `${p.id} (${p.name})${p.id === productId ? " [requested]" : ""}\n${p.forms.map((f) => `  form "${f.form}", route ${f.route}: ${f.strengths.map((s) => `"${s}"`).join(", ")} — usual: ${f.usualSig}`).join("\n")}`)
    .join("\n");
}

export function buildPrompt(input: DecideIn): { system: string; user: string } {
  const g = guidelineContext(input.request.productId);
  const ids = catalogPool(input.request.productId).map((p) => p.id);
  const system = `${SYSTEM}\n\nCATALOG (prescribable products):\n${catalogFor(input.request.productId)}\n\nDOSING SCHEDULES (product · strength: allowed frequency names):\n${scheduleList(ids) || "  (none listed: write the sig from the catalog's usual directions)"}\n\nGUIDELINE NOTES:\n${g.text}`;
  const user = `Consult time: ${input.asOf} (${input.timeZone})
Request: ${input.request.kind} ${input.request.productId} — "${input.request.note}"

CHART:
${JSON.stringify({ facts: input.chart.facts, conflicts: input.chart.conflicts ?? [] }, null, 1)}`;
  return { system, user };
}

// ---------- patient-facing text (code) ----------
const NUMS = /\d{4}-\d{2}(-\d{2})?|\d+(\.\d+)?/g;
const DOSE = /\d+(\.\d+)?\s*(mg|mcg|µg|g|ml|mL|units?|%|tablets?|capsules?)\b|\b(once|twice|two times|three times|\d+ times) (a |per )?(day|daily|week|weekly)\b|\bfor \d+ days\b/i;
/** What the patient reads must come from the prompt (guideline notes, catalog, chart): a point
 *  with a number found nowhere there is dropped, and when nothing is prescribed a point naming a
 *  dose or schedule is dropped too (no speculative dosing). Dropped, never reworded. */
export function groundPatientText(out: { patientReason: string; counselingPoints: string[] }, outcome: string, promptText: string) {
  const src = promptText.toLowerCase();
  const dropped: string[] = [];
  const ok = (t: string) => {
    const unsourced = (t.match(NUMS) ?? []).filter((n) => !src.includes(n));
    const bad = unsourced.length > 0 || (outcome !== "prescribe" && DOSE.test(t));
    if (bad) dropped.push(t);
    return !bad;
  };
  return { patientReason: ok(out.patientReason) ? out.patientReason : "", counselingPoints: out.counselingPoints.filter(ok), dropped };
}

// ---------- boundaries (code) ----------
const US_STATES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut", "delaware", "florida", "georgia", "hawaii", "idaho",
  "illinois", "indiana", "iowa", "kansas", "kentucky", "louisiana", "maine", "maryland", "massachusetts", "michigan", "minnesota", "mississippi",
  "missouri", "montana", "nebraska", "nevada", "new hampshire", "new jersey", "new mexico", "new york", "north carolina", "north dakota", "ohio",
  "oklahoma", "oregon", "pennsylvania", "rhode island", "south carolina", "south dakota", "tennessee", "texas", "vermont", "virginia",
  "washington", "west virginia", "wisconsin", "wyoming",
];

const ESTROGEN_CONTRACEPTION = ["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"];
const OLD = /\b(old|stale|superseded|outdated|historical|previous)\b/i;

/** The most recent current blood-pressure fact (by its date; facts marked old are skipped) and the
 *  readings written in it as numbers ("148/96 and 152/98"). */
export function latestBp(chart: ChartIn): { fact: string; readings: [number, number][] } | null {
  const bp = chart.facts
    .filter((f) => /^(blood pressure|bp)\b/i.test(f.label.trim()) && !OLD.test(`${f.status ?? ""}`))
    .map((f) => ({ f, t: Date.parse(f.date ?? "") || 0 }))
    .sort((a, b) => b.t - a.t)[0];
  if (!bp) return null;
  const readings = [...bp.f.value.matchAll(/\b(\d{2,3})\s*\/\s*(\d{2,3})\b/g)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]);
  return { fact: `${bp.f.label}: ${bp.f.value}`, readings };
}

/** Hard limits that a chart states as values. Returns reasons to block a prescription (→ physician). */
export function boundaryViolations(chart: ChartIn, productId = "", prescribed = productId): string[] {
  const out: string[] = [];
  // CDC US MEC category 4 for estrogen-containing contraception: BP ≥160/100 in the latest reading.
  if (ESTROGEN_CONTRACEPTION.includes(prescribed)) {
    const bp = latestBp(chart);
    if (bp?.readings.some(([sys, dia]) => sys >= 160 || dia >= 100)) out.push(`latest blood pressure is 160/100 or higher (${bp.fact})`);
  }
  for (const f of chart.facts) {
    const label = f.label.trim().toLowerCase();
    if (/^age\b/.test(label)) {
      // Dates (2009-02-11, 2/11/2009) are not ages: drop them before reading numbers.
      const noDates = f.value.replace(/\b\d{4}-\d{1,2}(-\d{1,2})?\b|\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, " ");
      const ages = [...noDates.matchAll(/\b(\d{1,3})\b/g)].map((m) => Number(m[1])).filter((n) => n > 0 && n < 120);
      if (ages.some((a) => a < 18)) out.push(`chart lists an age under 18 ("${f.label}: ${f.value}")`);
    }
    if (/^(location|current location|location now|physical location)\b/.test(label)) {
      const v = f.value.toLowerCase();
      const other = US_STATES.find((s) => new RegExp(`\\b${s}\\b`).test(v));
      if (other && !/\butah\b/.test(v) && !/\bUT\b/.test(f.value)) out.push(`patient is physically in ${other}, not Utah ("${f.label}: ${f.value}")`);
    }
  }
  return out;
}

/** Shape and catalog check of one model answer. */
export function shapeViolations(m: ModelOut, requested: string): { violations: string[]; decision: Decision | null } {
  const v: string[] = [];
  if (m.outcome === "prescribe" && !m.prescription) v.push("outcome is prescribe but prescription is null");
  if (m.outcome !== "prescribe" && m.prescription) v.push(`prescription must be null when outcome is ${m.outcome}`);
  if (m.outcome === "needs_more" && m.needs.length === 0) v.push("needs_more must list at least one of labs, in_person_exam, records, specialist");
  let prescription: Decision["prescription"] = null;
  if (m.outcome === "prescribe" && m.prescription) {
    const p = product(m.prescription.catalogItemId);
    const route = p?.forms.find((f) => f.form.toLowerCase() === m.prescription!.form.trim().toLowerCase())?.route ?? p?.forms[0]?.route ?? "";
    const { frequency: _f, ...given } = m.prescription;
    const rx = { ...given, route, quantity: m.prescription.quantity, daysSupply: Math.round(m.prescription.daysSupply), refills: Math.round(m.prescription.refills) };
    const check = checkPrescription(rx, requested, { allowOtherProduct: true });
    if (!check.ok) v.push(check.why);
    else {
      prescription = check.prescription;
      const allowed = schedulesFor(prescription.catalogItemId, prescription.strength);
      if (allowed) {
        const picked = allowed.find((a) => a.frequency.toLowerCase() === m.prescription!.frequency.trim().toLowerCase());
        if (!picked) v.push(`frequency "${m.prescription.frequency}" is not allowed for ${prescription.catalogItemId} ${prescription.strength}; allowed: ${allowed.map((a) => `"${a.frequency}"`).join(", ")}`);
        else prescription = { ...prescription, sig: picked.sig };
      }
    }
  }
  if (v.length) return { violations: v, decision: null };
  const confidence = Math.min(1, Math.max(0, m.confidence));
  return { violations: [], decision: { outcome: m.outcome, prescription, needs: m.outcome === "needs_more" ? m.needs : m.needs, confidence, rationale: m.rationale.trim() || "Decided from the chart." } };
}

// ---------- the call ----------
export const decideModel = () => process.env.HARNESS_DECIDE_MODEL ?? plannerModel();

/** Mock answer (offline): a hand-off, so plumbing tests never pretend to judge. */
const mockOut = (): ModelOut => ({ outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: "Offline mock: no model judgment.", keyFacts: [], patientReason: "", counselingPoints: [] });

export type AskOpts = { effort: string; timeoutMs: number };
export type Ask = (system: string, user: string, opts: AskOpts) => Promise<{ value: ModelOut; costUsd: number }>;
const askModel: Ask = (system, user, opts) =>
  llm({ model: decideModel(), system, user, schema: ModelOut, mock: mockOut, purpose: `stage_b_decide_${opts.effort}`, effort: opts.effort, timeoutMs: opts.timeoutMs, maxTimeouts: 1 });

// Live 12/4: high effort timed out on 12 of 24 charts at 110 s; medium answered most in ~25 s but
// 2 of 12 still ran past 150 s; canary 12/5 medium answered in 14-43 s or not at all (75 s).
// So: medium first with a 45 s timeout, then one low-effort try, to keep the turn well under 180 s.
const FIRST: AskOpts = { effort: process.env.HARNESS_DECIDE_EFFORT ?? "medium", timeoutMs: Number(process.env.HARNESS_DECIDE_TIMEOUT_MS ?? 45_000) };
const FALLBACK_EFFORT = process.env.HARNESS_DECIDE_FALLBACK_EFFORT ?? "low";
const isTimeout = (e: unknown) => /timeout|aborted|deadline/i.test(e instanceof Error ? e.message : String(e));

const withDeadline = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`deadline ${ms} ms`)), ms).unref())]);

export async function decideFromChart(input: DecideIn, ask: Ask = askModel, opts: { deadlineMs?: number; firstTimeoutMs?: number } = {}): Promise<DecideResult> {
  const notes: string[] = [];
  let costUsd = 0;
  const { system, user } = buildPrompt(input);
  const handOff = (why: string, path: string): DecideResult => ({ decision: defer(`Handed to a physician: ${why}`), patientReason: "", counselingPoints: [], path, notes: [...notes, why], costUsd });
  const deadline = opts.deadlineMs ?? Number(process.env.HARNESS_DECIDE_DEADLINE_MS ?? 170_000);
  const started = Date.now();
  const left = () => deadline - (Date.now() - started);
  // Short on time (the chart needed a retry): go straight to the fast effort.
  let used: AskOpts = deadline < 60_000 ? { effort: FALLBACK_EFFORT, timeoutMs: deadline - 3_000 } : { ...FIRST, timeoutMs: Math.min(opts.firstTimeoutMs ?? FIRST.timeoutMs, deadline - 5_000) };
  try {
    let out: Awaited<ReturnType<Ask>>;
    try {
      out = await withDeadline(ask(system, user, used), used.timeoutMs + 2_000);
    } catch (e) {
      if (!isTimeout(e) || left() < 20_000) throw e;
      notes.push(`${used.effort} effort timed out; retried at ${FALLBACK_EFFORT}`);
      used = { effort: FALLBACK_EFFORT, timeoutMs: Math.min(45_000, left() - 3_000) };
      out = await withDeadline(ask(system, user, used), used.timeoutMs + 2_000);
    }
    costUsd += out.costUsd;
    let checked = shapeViolations(out.value, input.request.productId);
    let path = "model";
    if (!checked.decision) {
      notes.push(`retry: ${checked.violations.join("; ")}`);
      if (left() < 20_000) return handOff(`invalid answer and no time to retry (${checked.violations.join("; ")})`, "fallback");
      used = { ...used, timeoutMs: Math.min(used.timeoutMs, left() - 3_000) };
      out = await withDeadline(ask(system, `${user}\n\nYOUR PREVIOUS ANSWER WAS REJECTED: ${checked.violations.join("; ")}. Answer again, fixing exactly this.`, used), used.timeoutMs + 2_000);
      costUsd += out.costUsd;
      checked = shapeViolations(out.value, input.request.productId);
      path = "retried";
      if (!checked.decision) return handOff(`answer still invalid after one retry (${checked.violations.join("; ")})`, "fallback");
    }
    const decision = checked.decision;
    if (decision.outcome === "prescribe") {
      const b = boundaryViolations(input.chart, input.request.productId, decision.prescription?.catalogItemId);
      if (b.length) return { ...handOff(b.join("; "), "boundary"), counselingPoints: out.value.counselingPoints };
    }
    const said = groundPatientText(out.value, decision.outcome, `${system}\n${user}`);
    if (said.dropped.length) notes.push(`dropped unsupported patient text: ${said.dropped.join(" | ").slice(0, 300)}`);
    return { decision, patientReason: said.patientReason, counselingPoints: said.counselingPoints, path, notes, costUsd };
  } catch (e) {
    return handOff(`model error: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`, "fallback");
  }
}
