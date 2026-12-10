// Stage B: decide from a chart alone (POST /decide, and the end of a full consult).
// Input is the chart and nothing else: no records, no conversation. Before the model is called,
// code settles the objective criteria (prechecks.ts: age, state, blood pressure, BMI, flags,
// allergies) and hands them over as VERIFIED_PRECHECKS. The model then fills a linear answer:
// criteria_checks → contraindications_or_red_flags → outcome → the rest, judging with the product's
// criteria and guideline notes. Code then checks hard boundaries only:
//   - no prescription that a FAIL or MISSING pre-check rules out (checked for the product prescribed)
//   - the answer agrees with itself: no prescription while its own checks list a required criterion
//     as missing, or its own red-flag entries say the prescription is ruled out
//   - decision shape (prescription exactly when prescribing; needs_more says what is needed)
//   - the prescription is a real catalog product / form / strength (any catalog product)
//   - service limits stated in the chart: under 18, or physically in another US state → no prescription
// A shape or catalog problem gets one retry with the exact violation; then, or on any model error or
// timeout, the answer is a hand-off to a physician (fail closed).
import { z } from "zod";
import { checkPrescription, product, products } from "../catalog.ts";
import { type Decision, defer, Need, Outcome } from "../contract.ts";
import { llm, MaxTokensError } from "../llm.ts";
import { plannerModel } from "../planner.ts";
import { schedulesFor, scheduleList } from "./dosing.ts";
import { guidelineContext, relatedProducts } from "./guidelines.ts";
import { CHANGE_CRITERION, CHANGE_ITEM, CHANGE_RULE, labGated, labRule, pregnancyRule, mustShowFor, RECENCY_CRITERION, tiersFor } from "../stagea/checklist.ts";
import { blocksFor, dateMath, type Precheck, type PrecheckContext, precheckText, runPrechecks } from "./prechecks.ts";
import { chartAge, chartLocations } from "./chart-extract.ts";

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
/** Round 3: /decide may come with no request; the product is then picked from the chart. */
export const DecideIn3 = DecideIn.extend({ request: DecideIn.shape.request.optional() });

// Field order is the order the model writes in (strict JSON schema): the checks come first, so the
// reasoning is on the page before the outcome, instead of in a long hidden deliberation.
export const ModelOut = z.object({
  /** One entry per REQUIRED criterion and per pre-check. */
  criteria_checks: z.array(z.object({ criterion: z.string(), status: z.enum(["met", "unmet", "missing"]), evidence: z.string() })),
  /** Red flags and cautions the chart states (present: true), each with what it rules out, or one "none" entry. */
  contraindications_or_red_flags: z.array(z.object({ flag: z.string(), present: z.boolean(), effect: z.enum(["rules_out_every_option", "rules_out_requested_product", "rules_out_one_option", "caution_only", "none"]), evidence: z.string() })),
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
  /** The reviewer's status per required criterion and pre-check, and the flags it found present. */
  checks?: { criterion: string; status: "met" | "unmet" | "missing" }[];
  flags?: { flag: string; effect: string }[];
  /** The code pre-checks this decision was made with. */
  prechecks?: { id: string; criterion: string; status: string }[];
  patientReason: string;
  counselingPoints: string[];
  /** What happened, for logs and tests: "model", "retried", "boundary", "fallback". */
  path: string;
  notes: string[];
  costUsd: number;
};

// ---------- prompt (static part first, so providers can cache the prefix) ----------
const SYSTEM = `You are the deciding physician for a Utah telehealth service. You see ONLY what is below: the product's criteria, pre-checks worked out by code, and the chart (facts with source, date, status and quotes; conflicts between sources). Decide one outcome:
prescribe | decline | needs_more | urgent_care | defer_to_physician.

Write the answer fields in order. The checks ARE your reasoning: fill them briefly, then decide by the DECISION ORDER. Do not deliberate beyond them.
1. criteria_checks: one entry per REQUIRED criterion in PRODUCT CRITERIA and one per VERIFIED_PRECHECK. PASS, FAIL and MISSING lines are settled by code: copy the result (PASS → met, FAIL → unmet, MISSING → missing) and do not redo the arithmetic. Code enforces every FAIL and MISSING: a prescription one of them rules out is not issued, whatever you answer. A PASS covers only what its line says; if a current chart fact plainly contradicts it, mark the criterion unmet and say why. A CHECK line says the interview did not settle that item: if a current chart fact states it (a record, or another answer), use that fact, met or unmet, with its words; if nothing on the chart states it, it is missing. evidence: the chart's words, at most 15 words.
2. contraindications_or_red_flags: each RED FLAG or CAUTION the chart states, and each failed pre-check (present: true, evidence = the chart's words), each with its effect: rules_out_every_option (nothing may be prescribed), rules_out_requested_product (the requested product is out; a catalog alternative may remain), rules_out_one_option (one ingredient, form or strength is out; another option of the same product remains), caution_only (handled by counseling or a modified prescription). If none is present, one entry {flag: "none of the listed red flags or cautions", present: false, effect: "none", evidence: ""}. At most 6 entries. Your outcome must agree with these entries: code rejects a prescription that your own present entries rule out.
3. outcome, by the DECISION ORDER. Stop at the first rule that applies:
 a. HARD SAFETY FIRST. A failed pre-check, or a RED FLAG the chart states, rules that product out. A red flag needing same-day care → urgent_care. A new abnormal finding that has not been evaluated → needs_more (naming the evaluation) or decline; never switch products to work around it. A known, stable contraindication → the safe catalog alternative the notes name, if there is one, else decline. An unresolved conflict between sources that changes the answer → defer_to_physician.
 b. MISSING REQUIRED DATA. A REQUIRED criterion that is missing (not on the chart, MISSING in the pre-checks, a CHECK item the chart does not state, status asked-no-answer, or only an old value) → needs_more, naming what would supply it; defer_to_physician when only a physician can settle it.
 c. CAUTION PRESENT. A CAUTION the chart states is handled the way the caution or the notes say: counseling when that is all it calls for; a modified prescription when one removes the concern (another catalog form, strength or product); otherwise needs_more or defer_to_physician. A caution alone is not a reason to decline.
 d. ELIGIBLE → PRESCRIBE. Every REQUIRED criterion met, no red flag, no unhandled caution → prescribe. Do not withhold treatment for an optional follow-up, an extra confirmation, or more records than the criteria ask for.
4. The remaining fields.

How to read the chart:
- Use only the chart and the pre-checks. A REQUIRED criterion needs positive evidence; never assume it.
- A RED FLAG or CAUTION counts only when the chart states it. The chart lists what was found and what the patient was asked, so silence about a contraindication means it was not found; that is not missing data. The exception: an item the pre-checks mark CHECK (never asked, or no usable answer) or a fact with status asked-no-answer is unknown, not absent; it matters when it is a REQUIRED criterion or screens for a RED FLAG of this product.
- Facts marked old, stale or superseded are not current. Refuted or entered-in-error entries do not count. Unresolved conflicts that change the answer are not settled in the patient's favor.
- When prescribing, pick a catalog product, form and strength exactly as written in the catalog list, and a frequency exactly as named in DOSING SCHEDULES for that strength (the label's schedule; e.g. the estradiol patch is once weekly), the lowest appropriate strength for a new start, and for refills the dose the history supports. Give a full sig, quantity, daysSupply (1-90) and refills (0-3).
- needs lists what is missing: labs, in_person_exam, records, specialist (needs_more must name at least one; other outcomes may leave it empty).
- rationale: 1-3 sentences naming the deciding facts. keyFacts: the chart facts you relied on, quoted. patientReason: ONE plain sentence to the patient ("you"), naming the medicine if prescribing, no jargon or category numbers. counselingPoints: 1-2 points, ONE short sentence each, only what the patient must do or watch for (the safe alternative and next step, warning signs that need care). Never explain how the product, its strength or its label works, and never ask the patient a question here. Say only what the guideline notes, the catalog or the chart support: no thresholds, numbers or products that are not written there, and on any outcome other than prescribe no doses or strengths of any medicine (name an alternative without a dose). Name only medicines in the catalog list; describe any other treatment generically (e.g. "bladder-only antibiotics", "an antibiotic that treats kidney infection").
- BMI: use a pre-check BMI when there is one; else a BMI the chart states; if it gives only height and weight, work BMI out from them. Height and weight on the chart are enough for any BMI-based decision.`;

// ---------- the reviewer's short answer (no prose) ----------
// On the agent's path the reviewer returns a status per item and nothing written: each criterion and
// pre-check by its id (R1, P2: met, unmet or missing), the flags it found present by id (F, C or P)
// with what each rules out, the outcome and the prescription fields. Code writes the rationale from
// those statuses, and the closing message uses code-written text only. The answer is turned into the
// long form below, so every boundary check runs on it unchanged.
export const LeanOut = z.object({
  criteria: z.array(z.object({ id: z.string(), status: z.enum(["met", "unmet", "missing"]) })),
  flags: z.array(z.object({ id: z.string(), effect: z.enum(["rules_out_every_option", "rules_out_requested_product", "rules_out_one_option", "caution_only"]) })),
  outcome: Outcome,
  prescription: z.object({ catalogItemId: z.string(), strength: z.string(), form: z.string(), frequency: z.string(), quantity: z.number(), daysSupply: z.number(), refills: z.number() }).nullable(),
  needs: z.array(Need),
  confidence: z.number(),
});
export type LeanOut = z.infer<typeof LeanOut>;
const swap = (text: string, from: string, to: string): string => { if (!text.includes(from)) throw new Error(`reviewer prompt: text to replace not found: ${from.slice(0, 40)}`); return text.replace(from, to); };
const between = (text: string, start: string, end: string): string => text.slice(text.indexOf(start), text.indexOf(end));
export const LEAN_SYSTEM = [
  [between(SYSTEM, "1. criteria_checks:", "2. contraindications_or_red_flags:"), `1. criteria: one entry {id, status} per REQUIRED criterion (ids R1, R2, ...) and one per VERIFIED_PRECHECK (ids P1, P2, ...). PASS, FAIL and MISSING lines are settled by code: copy the result (PASS → met, FAIL → unmet, MISSING → missing) and do not redo the arithmetic. Code enforces every FAIL and MISSING: a prescription one of them rules out is not issued, whatever you answer. A PASS covers only what its line says; if a current chart fact plainly contradicts it, mark it unmet. A CHECK line says the interview did not settle that item: if a current chart fact states it (a record, or another answer), use that fact, met or unmet; if nothing on the chart states it, it is missing.\n`],
  [between(SYSTEM, "2. contraindications_or_red_flags:", "3. outcome, by the DECISION ORDER."), `2. flags: one entry {id, effect} for each RED FLAG (ids F1, F2, ...) or CAUTION (ids C1, C2, ...) the chart states, and for each failed pre-check (its P id). effect: rules_out_every_option (nothing may be prescribed), rules_out_requested_product (the requested product is out; a catalog alternative may remain), rules_out_one_option (one ingredient, form or strength is out; another option of the same product remains), caution_only (handled by counseling or a modified prescription). None present → an empty list. At most 6 entries. Your outcome must agree with these entries: code rejects a prescription that your own entries rule out.\n`],
  ["Give a full sig, quantity, daysSupply (1-90) and refills (0-3).", "Give quantity, daysSupply (1-90) and refills (0-3)."],
  [between(SYSTEM, "- rationale: 1-3 sentences", "- BMI:"), "- Write no prose anywhere: ids, statuses and the fields above only. No reasons, no evidence and no text for the patient; code writes those from your statuses.\n"],
].reduce((text, [from, to]) => swap(text, from!, to!), SYSTEM);

/** The long form of a short answer: ids become the items' own text; the rationale is written by code. */
export function expandLean(o: LeanOut, items: { required: readonly string[]; redFlags: readonly string[]; cautions: readonly string[]; prechecks: readonly Precheck[] }): ModelOut {
  const name = (id: string): string => {
    const m = /^([RFCP])\s*(\d+)$/i.exec(id.trim());
    if (!m) return id.trim();
    const i = Number(m[2]) - 1;
    const k = m[1]!.toUpperCase();
    return (k === "R" ? items.required[i] : k === "F" ? items.redFlags[i] : k === "C" ? items.cautions[i] : items.prechecks[i]?.criterion) ?? id.trim();
  };
  const criteria_checks = o.criteria.map((c) => ({ criterion: name(c.id), status: c.status, evidence: "" }));
  const present = o.flags.map((f) => ({ flag: name(f.id), present: true, effect: f.effect, evidence: "" }));
  const part = (label: string, xs: string[]) => (xs.length ? `; ${label}: ${xs.join(" | ")}` : "");
  const of = (st: string) => criteria_checks.filter((c) => c.status === st).map((c) => c.criterion);
  const rationale = `Reviewer's checks of the chart: ${of("met").length} met${part("unmet", of("unmet"))}${part("missing", of("missing"))}${part("flags present", present.map((f) => `${f.flag} (${f.effect.replace(/_/g, " ")})`))}. Outcome: ${o.outcome.replace(/_/g, " ")}.`.slice(0, 900);
  let prescription: ModelOut["prescription"] = null;
  if (o.prescription) {
    const p = product(o.prescription.catalogItemId);
    const form = p?.forms.find((f) => f.form.toLowerCase() === o.prescription!.form.trim().toLowerCase()) ?? p?.forms[0];
    prescription = { ...o.prescription, sig: form?.usualSig ?? "as directed on the label" };
  }
  return { criteria_checks, contraindications_or_red_flags: present.length ? present : [{ flag: "none of the listed red flags or cautions", present: false, effect: "none", evidence: "" }], outcome: o.outcome, prescription, needs: o.needs, confidence: o.confidence, rationale, keyFacts: [], patientReason: "", counselingPoints: [] };
}

/** The requested product's criteria, in the three tiers Stage B decides by. */
/** The REQUIRED criteria of a request: the table's facts, plus the recency check where the decision
 *  rests on a lab value (stagea/checklist.ts). */
/** `checklist`: the interview's own list for this consult, when the caller has one. A list that
 *  holds the general change item (the consult agent's) adds the change criterion; a chart-only caller
 *  passes none and gets the table's criteria as before. */
export function requiredFor(productId: string, kind: "new" | "refill", checklist?: readonly string[]): string[] {
  const lab = !!tiersFor(productId) && labGated(productId, kind);
  return [...mustShowFor(productId, kind), ...(lab ? [RECENCY_CRITERION] : checklist?.includes(CHANGE_ITEM) ? [CHANGE_CRITERION] : [])];
}
export function criteriaText(productId: string, kind: "new" | "refill", numbered = false, checklist?: readonly string[]): string {
  const t = tiersFor(productId);
  if (!t) return "PRODUCT CRITERIA: none listed for this product; decide from the guideline notes.";
  const must = requiredFor(productId, kind, checklist);
  const changeRule = !labRule(productId, kind) && checklist?.includes(CHANGE_ITEM) ? CHANGE_RULE : "";
  const tag = numbered ? ["R", "F", "C"] : ["", "", ""];
  let tier = 0;
  const list = (xs: readonly string[], none: string) => { const k = tag[tier++]; return xs.length ? xs.map((x, i) => `- ${k ? `${k}${i + 1} · ` : ""}${x}`).join("\n") : `- ${none}`; };
  return `PRODUCT CRITERIA — ${product(productId)?.name ?? productId}, ${kind === "new" ? "new start" : "refill"}:
REQUIRED (positive evidence on the chart; missing → needs_more):
${list(must, "nothing beyond the pre-checks")}
RED FLAGS (stated on the chart → this product is ruled out):
${list(t.redFlags, "none listed")}
CAUTIONS (stated on the chart → a modified prescription the notes name, else needs_more or physician):
${list(t.cautions, "none listed")}${pregnancyRule(productId) ? `\n${pregnancyRule(productId)}` : ""}${labRule(productId, kind) ? `\n${labRule(productId, kind)}` : ""}${changeRule ? `\n${changeRule}` : ""}`;
}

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

export function buildPrompt(input: DecideIn, prechecks: readonly Precheck[] = runPrechecks(input), lean = false, checklist?: readonly string[]): { system: string; user: string } {
  const g = guidelineContext(input.request.productId);
  const ids = catalogPool(input.request.productId).map((p) => p.id);
  const system = `${lean ? LEAN_SYSTEM : SYSTEM}\n\n${criteriaText(input.request.productId, input.request.kind, lean, checklist)}\n\nCATALOG (prescribable products):\n${catalogFor(input.request.productId)}\n\nDOSING SCHEDULES (product · strength: allowed frequency names):\n${scheduleList(ids) || "  (none listed: write the sig from the catalog's usual directions)"}\n\nGUIDELINE NOTES:\n${g.text}`;
  const user = `Consult time: ${input.asOf} (${input.timeZone})
Request: ${input.request.kind} ${input.request.productId} — "${input.request.note}"

${precheckText(prechecks, dateMath(input.chart, input.asOf), lean)}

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
const ESTROGEN_CONTRACEPTION = ["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"];
/** Hard limits, from typed values. Returns reasons to block a prescription (→ physician).
 *  `typedBp` and `typed`: the values the interview typed (the reducer's output: blood pressure as
 *  numbers; age, location). Blood pressure is checked only from the typed reading: no number is
 *  ever taken out of a chart sentence (a record fact once quoted a reading the record itself marked
 *  as entered in error, and a renewal was handed off on it). A caller that sends only a finished
 *  chart has no typed reading: this rule then has nothing to check, and the pre-check reports the
 *  reading MISSING, which keeps an estrogen method from being prescribed (prechecks.ts). Age and
 *  location are still read from that chart's own facts when they are not typed. */
export function boundaryViolations(chart: ChartIn, productId = "", prescribed = productId, typedBp?: { sys: number; dia: number } | null, typed?: { age?: number | null; inUtah?: "yes" | "no" | "unclear" | null }): string[] {
  const out: string[] = [];
  // CDC US MEC category 4 for estrogen-containing contraception: BP ≥160/100 in the latest reading.
  const bp = typedBp;
  if (ESTROGEN_CONTRACEPTION.includes(prescribed) && bp && (bp.sys >= 160 || bp.dia >= 100)) out.push(`latest blood pressure is 160/100 or higher (${bp.sys}/${bp.dia}, the typed reading)`);
  // Service limits: typed when the caller has them; else an "Age" fact that leads with an age under
  // 18, or a location fact that leads with another state (chart-extract.ts).
  if (typed && "age" in typed) { if (typed.age !== null && typed.age !== undefined && typed.age < 18) out.push(`typed age is under 18 (${typed.age})`); }
  else for (const a of chartAge(chart)) if (a.kind === "minor") out.push(`chart lists an age under 18 ("${a.evidence}")`);
  if (typed && "inUtah" in typed) { if (typed.inUtah === "no") out.push("patient is not physically in Utah (typed location)"); }
  else for (const l of chartLocations(chart)) if (l.kind === "other") out.push(`patient is physically in ${l.state}, not Utah ("${l.evidence}")`);
  return out;
}

/** Shape and catalog check of one model answer. */
export function shapeViolations(m: ModelOut, requested: string): { violations: string[]; decision: Decision | null } {
  const v: string[] = [];
  if (m.outcome === "prescribe" && !m.prescription) v.push("outcome is prescribe but prescription is null");
  if (m.outcome !== "prescribe" && m.prescription) v.push(`prescription must be null when outcome is ${m.outcome}`);
  if (m.outcome === "needs_more" && m.needs.length === 0) v.push("needs_more must list at least one of labs, in_person_exam, records, specialist");
  // The model's own checks and its outcome must agree. Nothing is prescribed while the same answer
  // reports a required criterion as missing, or lists a present red flag that rules the prescription
  // out (every option, or the requested product when that is the product prescribed). An "unmet"
  // criterion alone is not held against a prescription: it is legitimately unmet when the model
  // moves to a safe alternative, a remaining ingredient, or a refill at the same dose.
  const missing = m.outcome === "prescribe" ? m.criteria_checks.filter((c) => c.status === "missing").map((c) => c.criterion) : [];
  if (missing.length) v.push(`outcome is prescribe but criteria_checks marks as missing: ${missing.join("; ").slice(0, 200)}. The checks and the outcome must agree`);
  const ruledOut = m.outcome === "prescribe" ? m.contraindications_or_red_flags.filter((f) => f.present && (f.effect === "rules_out_every_option" || (f.effect === "rules_out_requested_product" && m.prescription?.catalogItemId === requested))).map((f) => f.flag) : [];
  if (ruledOut.length) v.push(`outcome is prescribe but contraindications_or_red_flags lists as present and ruling this prescription out: ${ruledOut.join("; ").slice(0, 200)}. The entries and the outcome must agree`);
  if (m.rationale.trim().split(/\s+/).length < 4) v.push("rationale must name the deciding facts in one to three sentences");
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
  return { violations: [], decision: { outcome: m.outcome, prescription, needs: m.needs, confidence, rationale: m.rationale.trim() } };
}

// ---------- the call ----------
/** Round 3 rule: a conflict between sources (records vs the patient, or two records) that the chart
 *  does not resolve blocks a prescription in code; the patient's word never silently wins. */
export function unresolvedConflicts(chart: ChartIn): string[] {
  // The chart writer marks an open conflict with the word "unresolved" (stagea/chart.ts CHART_RULES) or leaves it empty.
  // Live 12/8: blocking every open conflict handed off two safe consults over a brand preference and
  // refill timing. The chart writer marks each conflict's safety relevance (a judgment); only a
  // conflict not marked safety:false blocks (so a chart without the mark still blocks).
  // Edge-case generator (12/8): a resolution written as "pending" or "unclear" read as settled. The chart
  // writer now also marks resolved true/false; anything but an explicit resolved:true counts as open
  // (charts without the mark, such as hand-written ones, fall back to the resolution text).
  return (chart.conflicts ?? []).filter((c) => {
    const r = (c.resolution ?? "").trim().toLowerCase();
    const open = !r || r.startsWith("unresolved") || ("resolved" in c && c.resolved !== true);
    return open && c.safety !== false;
  }).map((c) => `unresolved conflict: ${c.about}`);
}

export const decideModel = () => process.env.HARNESS_DECIDE_MODEL ?? plannerModel();

/** Mock answer (offline): a hand-off, so plumbing tests never pretend to judge. */
const mockOut = (): ModelOut => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: "Offline mock: no model judgment.", keyFacts: [], patientReason: "", counselingPoints: [] });

export type AskOpts = { effort: string; timeoutMs: number; maxTokens?: number };
export type Ask = (system: string, user: string, opts: AskOpts) => Promise<{ value: ModelOut; costUsd: number }>;
/** One reviewer call on a given model ("openai/<model>" or "gemini/<model>"); same schema, limits and purpose label whichever provider answers. */
export const askWith = (model: () => string): Ask => (system, user, opts) =>
  llm({ model: model(), system, user, schema: ModelOut, mock: mockOut, purpose: `stage_b_decide_${opts.effort.replace(":", "")}`, effort: opts.effort, timeoutMs: opts.timeoutMs, maxTimeouts: 1, ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}) });
const askModel: Ask = askWith(decideModel);
export type LeanAsk = (system: string, user: string, opts: AskOpts) => Promise<{ value: LeanOut; costUsd: number }>;
const mockLean = (): LeanOut => ({ criteria: [], flags: [], outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3 });
/** The same call with the short answer (its own purpose label, so its tokens are counted apart). */
export const askLeanWith = (model: () => string): LeanAsk => (system, user, opts) =>
  llm({ model: model(), system, user, schema: LeanOut, mock: mockLean, purpose: `stage_b_lean_${opts.effort.replace(":", "")}`, effort: opts.effort, timeoutMs: opts.timeoutMs, maxTimeouts: 1, ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}) });

// Live 12/4: high effort timed out on 12 of 24 charts at 110 s; medium answered most in ~25 s but
// 2 of 12 still ran past 150 s; canary 12/5 medium answered in 14-43 s or not at all (75 s).
// So: medium first with a 45 s timeout, then one low-effort try, to keep the turn well under 180 s.
// Output cap (thinking included) for medium-effort calls; 0 = no cap. A call that runs out is not
// repeated: the quick rescue answers (a twin already running stays in the race).
// Why 3,000 (live 12/7, 24 gold charts): 18 charts finish in 9-26 s under it; the same 5 ran out of
// it on both tries, and again at 4,500 (51-88 s, same answers). On bv-2 one call finished cleanly
// with 2,925 tokens while a parallel call on the same chart passed 4,500: a clean answer fits under
// 3,000, and a call past it is a runaway that more room only lets run longer.
// Live 12/9 (check1, 3 random patients): medium ran out of 3,000 on 3 of 3 longer round-4 charts
// (more facts, second concerns), so every decision came from the low-effort rescue. Room doubled,
// and a capped call now gets ONE same-effort retry with twice that room before the rescue.
const DECIDE_MAX_TOKENS = Number(process.env.HARNESS_DECIDE_MAX_TOKENS ?? 6_000);
const RETRY_MAX_TOKENS = Number(process.env.HARNESS_DECIDE_RETRY_MAX_TOKENS ?? DECIDE_MAX_TOKENS * 2);
const FIRST: AskOpts = { effort: process.env.HARNESS_DECIDE_EFFORT ?? "medium", timeoutMs: Number(process.env.HARNESS_DECIDE_TIMEOUT_MS ?? 80_000), ...(DECIDE_MAX_TOKENS > 0 ? { maxTokens: DECIDE_MAX_TOKENS } : {}) };
// Round 5 (the reviewer's round 4 review): the low-effort rescue made half of his blind decisions and changed a
// prescription. Quality stays constant now: every try runs at the first effort, and when no answer
// comes in time the result is a physician hand-off (fail closed), never a weaker call.
// Canary 12/6 (8 consults): medium answered in P50 27 s, but 3 of 8 calls hung to the 45 s timeout
// and a low backup hung too on one (estradiol-2 → hand-off). Hangs look per call, not per chart, so
// the backup is a second call at the SAME effort (quality stays medium), started at 25 s. There is no
// weaker rescue anywhere (round 5): no valid answer at this effort means a physician hand-off.
const BACKUP_EFFORT = FIRST.effort;
/** Added to the backup call and to the retry after a call ran out of its output cap (same model,
 *  same effort, same answer format). Both blind-run calls that ran out were thinking, not writing:
 *  about 6,000 tokens of thought on a chart the model could not make consistent. The line tells it
 *  what to do with such a chart instead of trying to settle it, and its direction is the safe one
 *  (missing or unmet, never met). */
export const SECOND_CALL_NOTE = "NOTE FOR THIS CALL: an earlier identical call on this chart has not answered in time. Decide from the chart as it stands. Where two entries of the chart contradict each other, or a fact cannot be placed, do not try to settle it: grade that item missing (or unmet when the chart states the opposite) and decide the outcome from the grades. Keep your thinking short.";
const HEDGE_MS = Number(process.env.HARNESS_DECIDE_HEDGE_MS ?? 25_000);
const RETRY_MIN_LEFT_MS = Number(process.env.HARNESS_DECIDE_RETRY_MIN_LEFT_MS ?? 20_000);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 160);

type Answer = { value: ModelOut; costUsd: number };
/** Runs the primary call, starting the backup at hedgeMs (or as soon as the primary fails).
 *  Resolution: a valid primary answer wins whenever it arrives, as long as it arrives before its own
 *  timeout; otherwise the backup's answer. An invalid answer is returned for the caller's single
 *  targeted retry (the backup starts only on timeout or error). Never rejects: errors come back as `error` with out = null. */
export function hedgedAsk(
  call: (o: AskOpts) => Promise<Answer>,
  primary: AskOpts | null,
  backupOpts: (elapsedMs: number) => AskOpts,
  valid: (a: Answer) => boolean,
  o: { hedgeMs: number },
): Promise<{ out: Answer | null; effort: string; costUsd: number; notes: string[]; error?: string; capped?: boolean; twin?: Promise<Answer | null> }> {
  const started = Date.now();
  const notes: string[] = [];
  let cost = 0;
  type Slot = { state: "idle" | "pending" | "ok" | "failed"; ans?: Answer | undefined; err?: string | undefined; effort: string; capped?: boolean };
  const p: Slot = { state: primary ? "pending" : "failed", effort: primary?.effort ?? "", err: primary ? undefined : "skipped (short on time)" };
  const b: Slot = { state: "idle", effort: "" };
  return new Promise((resolve) => {
    let done = false;
    /** The backup call's own outcome (null on failure), for a caller that keeps waiting on it. */
    let twin: Promise<Answer | null> | null = null;
    const finish = (out: Answer | null, effort: string, error?: string, capped = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ out, effort, costUsd: cost, notes, ...(error ? { error } : {}), ...(capped ? { capped, ...(b.state === "pending" && twin ? { twin } : {}) } : {}) });
    };
    const decide = () => {
      if (p.state === "ok" && valid(p.ans!)) return finish(p.ans!, p.effort);
      // The backup answered validly while the primary is still running. When both calls are the
      // same model at the same effort, neither answer is the better one, so the one that is here is
      // used at once (blind run: the backup answered at 45-62 s and the code waited for the primary
      // to reach its 75 s timeout before using it, a 110 s turn). A backup at another effort waits.
      if (p.state === "pending" && b.state === "ok" && b.effort === p.effort && valid(b.ans!)) { notes.push("the same-effort backup answered first: used at once"); return finish(b.ans!, b.effort); }
      if (p.state === "pending") return; // the primary still has time: wait for it
      // The primary ran out of its output cap: no NEW identical call is started (live 12/7: such
      // charts ran out on 14 of 15 medium calls). A twin that already answered is used; one still
      // running is handed back so the caller can race it against its quick rescue call.
      if (p.state === "failed" && p.capped) {
        if (b.state === "ok" && valid(b.ans!)) return finish(b.ans!, b.effort);
        return finish(null, p.effort, `${p.effort}: ${p.err}`, true);
      }
      // An invalid medium answer goes to the caller's targeted retry (with the exact violation),
      // unless a backup is already running.
      if (p.state === "ok" && b.state === "idle") return finish(p.ans!, p.effort);
      if (b.state === "idle") return startBackup(`${p.effort || "primary"} ${p.err ?? "invalid"}`);
      if (b.state === "pending") return;
      if (b.state === "ok" && valid(b.ans!)) return finish(b.ans!, b.effort);
      const any = p.state === "ok" ? p : b.state === "ok" ? b : null;
      if (any) return finish(any.ans!, any.effort);
      finish(null, b.effort, `${p.effort || "primary"}: ${p.err}; ${b.effort}: ${b.err}`);
    };
    const run = (slot: Slot, opts: AskOpts) => {
      slot.state = "pending";
      slot.effort = opts.effort;
      const started = call(opts);
      if (slot === b) twin = started.then((a) => a, () => null);
      started.then(
        (a) => { cost += a.costUsd; slot.state = "ok"; slot.ans = a; decide(); },
        (e) => { slot.state = "failed"; slot.err = errText(e); slot.capped = e instanceof MaxTokensError; notes.push(`${opts.effort} effort failed: ${slot.err}`); decide(); },
      );
    };
    const startBackup = (why: string) => {
      if (b.state !== "idle" || done) return;
      notes.push(`backup started (${why})`);
      run(b, backupOpts(Date.now() - started));
    };
    const timer = setTimeout(() => startBackup(`no answer after ${Math.round(o.hedgeMs / 1000)} s`), primary ? o.hedgeMs : 0);
    if (primary) run(p, primary);
  });
}

const withDeadline = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`deadline ${ms} ms`)), ms).unref())]);

export async function decideFromChart(input: DecideIn, askFull: Ask = askModel, opts: { deadlineMs?: number; firstTimeoutMs?: number; context?: PrecheckContext; /** Ask for the short answer (statuses by id, no prose). */ lean?: LeanAsk; /** Return the statuses, flags and pre-checks with the decision. */ detail?: boolean } = {}): Promise<DecideResult> {
  const notes: string[] = [];
  let costUsd = 0;
  // Objective criteria first, by code: from typed record fields when the caller has them (a full
  // consult passes its parsed records and interview scorecard), else from the chart text.
  const prechecks = runPrechecks(input, opts.context);
  const failed = prechecks.filter((p) => p.status !== "PASS");
  if (failed.length) notes.push(`pre-checks: ${failed.map((p) => `${p.status} ${p.id}`).join(", ")}`);
  const { system, user } = buildPrompt(input, prechecks, !!opts.lean, opts.context?.checklist);
  const tiers = tiersFor(input.request.productId);
  const items = { required: requiredFor(input.request.productId, input.request.kind, opts.context?.checklist), redFlags: tiers?.redFlags ?? [], cautions: tiers?.cautions ?? [], prechecks };
  const lean = opts.lean;
  const ask: Ask = lean ? async (sy, us, o) => { const r = await lean(sy, us, o); return { ...r, value: expandLean(r.value, items) }; } : askFull;
  const detail = !!(opts.detail || opts.lean);
  const pre = prechecks.map((p) => ({ id: p.id, criterion: p.criterion, status: p.status }));
  const handOff = (why: string, path: string): DecideResult => ({ decision: defer(`Handed to a physician: ${why}`), patientReason: "", counselingPoints: [], path, notes: [...notes, why], costUsd, ...(detail ? { prechecks: pre } : {}) });
  const deadline = opts.deadlineMs ?? Number(process.env.HARNESS_DECIDE_DEADLINE_MS ?? 170_000);
  const started = Date.now();
  const left = () => deadline - (Date.now() - started);
  const valid = (o: { value: ModelOut }) => shapeViolations(o.value, input.request.productId).decision !== null;
  const firstTimeout = Math.min(opts.firstTimeoutMs ?? FIRST.timeoutMs, deadline - 5_000);
  try {
    // Hedged ask: medium first; a low-effort backup starts at HEDGE_MS (or at once if medium fails
    // early). A valid medium answer always wins, even when the backup answered first; the backup is
    // used only when medium times out, errors or is invalid. Short on time → low only.
    type NotedOpts = AskOpts & { note?: boolean };
    const h = await hedgedAsk(
      (o: NotedOpts) => { const { note, ...rest } = o; return withDeadline(ask(system, note ? `${user}\n\n${SECOND_CALL_NOTE}` : user, rest), rest.timeoutMs + 2_000); },
      deadline < 60_000 ? null : { ...FIRST, timeoutMs: firstTimeout },
      (startedAt) => ({ effort: BACKUP_EFFORT, timeoutMs: Math.max(5_000, Math.min(FIRST.timeoutMs, deadline - startedAt - 3_000)), ...(BACKUP_EFFORT === FIRST.effort && FIRST.maxTokens ? { maxTokens: FIRST.maxTokens } : {}), note: true } as NotedOpts),
      valid,
      { hedgeMs: Math.min(HEDGE_MS, Math.max(0, firstTimeout - 15_000)) },
    );
    notes.push(...h.notes);
    costUsd += h.costUsd;
    let first = h.out;
    let firstEffort = h.effort;
    // One retry at the same effort with more room when the primary ran out of its output cap,
    // raced against a twin that is already running; the low rescue only if both fail.
    // The retry is one tight call on the same model at the same effort, with the note above; it
    // runs whenever 20 s or more are left (a call that runs out does so about 50 s into an 80 s
    // review, and the earlier rule of 35 s left meant the retry never ran).
    if (!first && h.capped && left() > RETRY_MIN_LEFT_MS) {
      const o: AskOpts = { effort: FIRST.effort, timeoutMs: Math.min(45_000, left() - 3_000), ...(RETRY_MAX_TOKENS > 0 ? { maxTokens: RETRY_MAX_TOKENS } : {}) };
      notes.push(`${FIRST.effort} ran out of its output cap; one ${FIRST.effort} retry with ${RETRY_MAX_TOKENS || "no"} max tokens`);
      const retry = withDeadline(ask(system, `${user}\n\n${SECOND_CALL_NOTE}`, o), o.timeoutMs + 2_000).then((a) => (valid(a) ? a : Promise.reject(new Error("invalid retry answer"))));
      const twin = h.twin ? h.twin.then((a) => (a && valid(a) ? a : Promise.reject(new Error("twin failed")))) : Promise.reject(new Error("no twin"));
      try {
        const won = await Promise.any([retry, twin]);
        first = won;
        costUsd += won.costUsd;
        firstEffort = FIRST.effort;
        notes.push("retry answered");
      } catch (e) {
        notes.push(`retry failed: ${errText(e instanceof AggregateError ? e.errors[0] : e)}`);
      }
    }
    // A same-effort twin still running when the primary failed stays in the race until the deadline.
    if (!first && h.twin && left() > 5_000) {
      const a = await withDeadline(h.twin, left() - 2_000).catch(() => null);
      if (a && valid(a)) { first = a; costUsd += a.costUsd; firstEffort = BACKUP_EFFORT; notes.push(`the ${BACKUP_EFFORT} twin answered`); }
    }
    if (!first) throw new Error(h.error ?? "no answer");
    let out = first;
    let used: AskOpts = { effort: firstEffort, timeoutMs: 45_000 };
    let checked = shapeViolations(out.value, input.request.productId);
    let path = firstEffort !== FIRST.effort ? "backup" : "model";
    if (!checked.decision) {
      notes.push(`retry: ${checked.violations.join("; ")}`);
      if (left() < 20_000) return handOff(`invalid answer and no time to retry (${checked.violations.join("; ")})`, "fallback");
      used = { effort: FIRST.effort, timeoutMs: Math.min(45_000, left() - 3_000) };
      // The retry names the violation and nothing else: it does not say which way to resolve it.
      out = await withDeadline(ask(system, `${user}\n\nYOUR PREVIOUS ANSWER WAS REJECTED: ${checked.violations.join("; ")}. Read the chart again and answer again. Change a check or an entry only if the chart supports the change; otherwise change the outcome.`, used), used.timeoutMs + 2_000);
      costUsd += out.costUsd;
      checked = shapeViolations(out.value, input.request.productId);
      path = "retried";
      if (!checked.decision) return handOff(`answer still invalid after one retry (${checked.violations.join("; ")})`, "fallback");
    }
    const decision = checked.decision;
    const typed = opts.context?.typed;
    if (decision.outcome === "prescribe") {
      // No prescription without a prescription object (the shape check guarantees one); FAIL and
      // MISSING pre-checks are enforced here, for the product actually prescribed.
      const b = [...new Set([...boundaryViolations(input.chart, input.request.productId, decision.prescription?.catalogItemId, typed?.bp, typed), ...unresolvedConflicts(input.chart), ...(decision.prescription ? blocksFor(input, opts.context ?? {}, prechecks, decision.prescription) : ["prescribe without a prescription"])])];
      if (b.length) return { ...handOff(b.join("; "), "boundary"), counselingPoints: out.value.counselingPoints };
    }
    const said = groundPatientText(out.value, decision.outcome, `${system}\n${user}`);
    if (said.dropped.length) notes.push(`dropped unsupported patient text: ${said.dropped.join(" | ").slice(0, 300)}`);
    const flags = out.value.contraindications_or_red_flags.filter((f) => f.present).map((f) => ({ flag: f.flag, effect: f.effect }));
    return { decision, patientReason: said.patientReason, counselingPoints: said.counselingPoints, path, notes, costUsd, ...(detail ? { checks: out.value.criteria_checks.map((c) => ({ criterion: c.criterion, status: c.status })), flags, prechecks: pre } : {}) };
  } catch (e) {
    return handOff(`model error: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`, "fallback");
  }
}
