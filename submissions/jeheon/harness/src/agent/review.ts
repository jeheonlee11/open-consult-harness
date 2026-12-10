// What happens to the agent's submit_decision: an independent review, then code guardrails.
//
//   chart      built by CODE from the agent's chart (typed fields + the patient's words) and the
//              records as read; no extra model call. Location and age are written from typed values
//              (yes/no/unclear, a birth date), so no code reads the patient's free text.
//   evaluator  Stage B (src/stageb/decide.ts) decides blind from that chart, the way
//              physicians score: product criteria, guideline notes, code pre-checks. It never sees
//              the agent's proposal, so it cannot just agree with it (a model grading its own
//              plan tends to approve it; a separate reviewer with only the chart has to be convinced). Constant quality: no weaker-model rescue; no answer in time
//              → physician hand-off.
//   rules      the deterministic safety rules engine (src/safety, via rules.ts) runs on the records
//              for the products it covers; any blocking finding stops a prescription.
//   combine    agree → that decision; either says urgent_care → urgent_care; they disagree about a
//              prescription → once back to the agent with the reviewer's reasons (it may ask the
//              patient), then a physician hand-off. Code can always refuse; it never prescribes.
import { type Fact, typedRuleBlocks, typedRulesMode } from "./typed-rules.ts";
import { ConsultStart, type Decision, defer } from "../contract.ts";
import { product } from "../catalog.ts";
import type { InhouseDigest } from "../inhouse/records.ts";
import { flagOn, safety } from "../rules.ts";
import { isGlp1, moleculeOf, product as safetyProduct } from "../safety/catalog.ts";
import type { Coverage } from "../stagea/coverage.ts";
import { recordFacts } from "../stagea/record-facts.ts";
import { CHANGE_ITEM, changeCriterionFor, isChangeItem, LAB_CHANGE_ITEM } from "../stagea/checklist.ts";
import { askLeanWith, askWith, type ChartIn, decideFromChart, decideModel, type DecideResult } from "../stageb/decide.ts";
import { type PrecheckContext, runPrechecks } from "../stageb/prechecks.ts";
import { type AgentState, AGE_ITEM, ageOn, checklistOf, effective, effectiveBp, type ExitReason, settled, UTAH_ITEM } from "./state.ts";
// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

/** The chart Stage B reads, from the agent's chart. */
export function chartFromState(s: AgentState, digest: InhouseDigest | null, asOf: string, opts: { recordsNote: string }): ChartIn {
  const facts: ChartIn["facts"] = [];
  if (digest) facts.push(...recordFacts(digest).map(({ ref: _r, ...f }) => f));
  facts.push({ label: "Records lookup", value: opts.recordsNote, source: "intake", status: "current" });
  if (s.request) facts.push({ label: "Request", value: `${product(s.request.productId)?.name ?? s.request.productId} (${s.request.kind})`, source: "patient", quote: s.request.quote, status: "current" });
  if (s.inUtah) facts.push({ label: "physically in Utah now", value: s.inUtah.value === "yes" ? "Utah" : s.inUtah.value === "no" ? "not in Utah" : "unclear", source: "patient", quote: s.inUtah.quote, status: "current" });
  const age = s.identity.birthDate ? ageOn(s.identity.birthDate, asOf) : null;
  if (age !== null) facts.push({ label: "age", value: String(age), source: "patient (birth date given for the records search)", status: "current" });
  else if (s.statedAge) facts.push({ label: "age", value: String(s.statedAge.value), source: "patient", quote: s.statedAge.quote, status: "current" });
  const bp = effectiveBp(s);
  if (bp) facts.push({ label: "blood pressure", value: `${bp.sys}/${bp.dia}${bp.measuredOn ? ` measured ${bp.measuredOn}` : ", date not given"}`, source: bp.from === "records" ? "records (newest valid reading; readings marked entered in error are not used)" : "patient", quote: bp.quote, status: "current" });
  for (const x of s.record?.pending ?? []) facts.push({ label: `result on record that is not final: ${x.label}`, value: "value not used (not final); an older value of the same test may be out of date", source: "records", ...(x.date ? { date: x.date } : {}), status: "pending" });
  if (s.pregnant) facts.push({ label: "pregnant now (typed)", value: s.pregnant, source: "patient", status: "current" });
  if (s.breastfeeding) facts.push({ label: "breastfeeding now (typed)", value: s.breastfeeding, source: "patient", status: "current" });
  // The patient's answer to the closing question, under the change item this request's list holds.
  const changeItem = checklistOf(s).find(isChangeItem) ?? LAB_CHANGE_ITEM;
  if (s.recency) facts.push({ label: changeItem, value: s.recency.value === "none" ? (changeItem === CHANGE_ITEM ? "none (typed): the patient reports nothing new or changed and nothing else to add" : "none (typed): nothing reported since the most recent lab result on record") : `yes (typed): ${s.recency.detail}`, source: "patient", quote: s.recency.quote, status: "current" });
  if (s.allergies) facts.push({ label: "drug allergies stated (typed)", value: s.allergies.length ? s.allergies.join(", ") : "none", source: "patient", status: "current" });
  for (const [item, a] of Object.entries(s.answers)) {
    if (item === UTAH_ITEM || item === AGE_ITEM || isChangeItem(item)) continue;
    facts.push({ label: item, value: a.answer, source: a.source, quote: a.quote, status: "current", ...(a.previous.length ? { earlier: a.previous.join(" | ") } : {}) });
  }
  for (const item of checklistOf(s)) if (!settled(s, item, asOf)) facts.push({ label: item, value: "not asked or not answered", source: "intake", status: "asked-no-answer" });
  for (const c of s.concerns) facts.push({ label: "other concern raised", value: c, source: "patient", status: "current" });
  const conflicts: NonNullable<ChartIn["conflicts"]> = [];
  // A stated age on the other side of 18 from the birth date: typed numbers only.
  if (age !== null && s.statedAge && (age >= 18) !== (s.statedAge.value >= 18)) conflicts.push({ about: "age", detail: `Patient stated age ${s.statedAge.value} ("${s.statedAge.quote}"); the birth date gives ${age}.`, resolution: "Unresolved: stated age and birth date disagree.", resolved: false, safety: true });
  const dobAges = digest ? [...new Set(digest.identity.birthDates.map((b) => b.age).filter((a): a is number => typeof a === "number"))] : [];
  if (age !== null && dobAges.some((a) => (a >= 18) !== (age >= 18))) conflicts.push({ about: "age", detail: `The birth date the patient gave (age ${age}) and the records (age ${dobAges.join(" / ")}) disagree about being 18 or older.`, resolution: "Unresolved.", resolved: false, safety: true });
  return { facts, conflicts };
}

/** Coverage in the shape the pre-checks read (1-based checklist items). */
export function coverageFromState(s: AgentState, asOf: string): Coverage {
  const out: Coverage = {};
  checklistOf(s).forEach((item, i) => {
    const a = s.answers[item];
    out[i + 1] = { item: i + 1, state: settled(s, item, asOf) ? (a?.source === "records" ? "records" : "answered") : "not_asked", answer: a?.answer ?? "", negative: false } as Coverage[number];
  });
  return out;
}

/** Typed chart values the rules engine reads next to the records (never free text). */
export type ChartInputs = { pregnant: "yes" | "no" | "unclear" | null; breastfeeding: "yes" | "no" | "unclear" | null; allergies: string[] | null; age: number | null; bp: { sys: number; dia: number } | null; facts?: Record<string, Fact | undefined> };
export const chartInputs = (s: AgentState, asOf: string): ChartInputs => { const e = effective(s, asOf); return { pregnant: e.pregnant, breastfeeding: e.breastfeeding, allergies: e.allergies.stated, age: e.age, bp: e.bp ? { sys: e.bp.sys, dia: e.bp.dia } : null, facts: s.facts }; };
/** The typed values the pre-checks read (the reducer's output; no chart sentence is read for them). */
export const typedForChecks = (s: AgentState, asOf: string): NonNullable<PrecheckContext["typed"]> => { const e = effective(s, asOf); return { pregnant: e.pregnant, breastfeeding: e.breastfeeding, allergies: e.allergies.stated, allergiesOnRecord: e.allergies.onRecord, bp: e.bp ? { sys: e.bp.sys, dia: e.bp.dia, measuredOn: e.bp.measuredOn } : null, age: e.age, inUtah: e.inUtah }; };
const RULES_COVERED = ["estradiol", "testosterone", "finasteride", "topical-minoxidil", "sildenafil", "topical-tretinoin"];
/** Does the deterministic rules engine have rules for this product? */
export function rulesCover(productId: string): boolean {
  let p: ReturnType<typeof safetyProduct> | null = null;
  try { p = safetyProduct(productId); } catch { p = null; }
  return typedRulesMode(productId) === "enforce" || (!!p && (isGlp1(p) || RULES_COVERED.includes(productId)));
}
/** What the typed rules say about a prescription of this product (src/agent/typed-rules.ts). */
export function typedBlocks(productId: string, kind: "new" | "refill", rxStrength: string | null, chart: ChartInputs | null): string[] {
  return typedRuleBlocks(productId, { facts: chart?.facts ?? {}, age: chart?.age ?? null, pregnant: chart?.pregnant ?? null, kind, rx: rxStrength }).map((b) => `typed rules: ${b}`);
}
/** What to do with a prescribe for a product the rules engine does not cover (UNCOVERED_FAIL_CLOSED):
 *  "shadow" (default) logs that it would be handed to a physician and changes nothing; "enforce"
 *  hands it off; "off" does neither. */
export function uncoveredMode(): "shadow" | "enforce" | "off" {
  const v = (process.env.UNCOVERED_FAIL_CLOSED ?? "shadow").trim().toLowerCase();
  return /^(0|off|false|no)$/.test(v) ? "off" : /^(enforce|on|1|true|yes)$/.test(v) ? "enforce" : "shadow";
}
/** The 11 products without engine rules, and the typed chart values a full rule set would need
 *  (their red flags are free-text answers today, judged by the screen and the reviewer). What code
 *  can already check for them runs as pre-checks: age, Utah, pregnancy, breastfeeding, blood
 *  pressure for estrogen methods, and a stated or recorded allergy against each option. */
export const UNCOVERED_NEEDS: Record<string, string[]> = {
  "combined-oral-contraceptive": ["smokes (yes/no)", "migraine with aura (yes/no)", "clot, stroke, heart disease or clotting disorder (yes/no)", "breast cancer (yes/no)", "days since giving birth", "blood pressure treated and controlled (yes/no)"],
  "contraceptive-patch": ["same as the combined pill", "body weight"],
  "contraceptive-ring": ["same as the combined pill"],
  "uti-treatment": ["fever, flank pain, rigors or vomiting (yes/no)", "days of symptoms", "visible blood in the urine (yes/no)", "catheter or recent urinary procedure (yes/no)", "sex", "kidney function (eGFR) for nitrofurantoin", "UTIs in the last year (count)"],
  "progestin-only-pill": ["breast cancer (yes/no)", "liver disease (yes/no)", "unexplained vaginal bleeding (yes/no)", "interacting medicines (list)"],
  "ulipristal": ["hours since unprotected sex", "body weight", "hormonal method used in the last 7 days (yes/no)"],
  "fluconazole": ["episodes in the last year (count)", "fever or pelvic pain (yes/no)", "interacting medicines (list)", "diabetes or weakened immune system (yes/no)"],
  "bv-treatment": ["fever, pelvic pain, sores or bleeding (yes/no)", "disulfiram in the last 2 weeks (yes/no)", "lithium or warfarin (yes/no)", "episodes in the last year (count)"],
  "sti-treatment": ["which infection and how it was confirmed (typed test result)", "symptoms needing an exam (yes/no)", "partner treatment status"],
  "vaginal-estrogen": ["unexplained vaginal bleeding (yes/no)", "breast or estrogen-dependent cancer (yes/no)", "clot or stroke history (yes/no)"],
  "metformin": ["kidney function (eGFR)", "what it is for (typed indication)", "HbA1c or glucose value with date", "heavy alcohol use or liver disease (yes/no)"],
};
const EMPTY_RECORDS = { profile: {}, ehr: { entries: [] }, priorOrders: [], labs: [] };

/** Blocking findings of the safety rules engine, for the products it covers. It reads the records
 *  and (RULES_CHART_INPUTS) the typed chart values: pregnancy, breastfeeding, stated allergies, age
 *  and blood pressure, so a contraindication the patient stated in this consult blocks even when
 *  the records are silent. A product the engine has no rules for is never prescribed by code alone
 *  (UNCOVERED_FAIL_CLOSED): a physician decides. */
export async function rulesBlocks(productId: string, kind: "new" | "refill", inhouse: Json | null, asOf: string, timeZone: string, rxStrength: string | null, chart: ChartInputs | null = null): Promise<string[]> {
  if (typedRulesMode(productId) === "enforce") return typedBlocks(productId, kind, rxStrength, chart);
  if (!rulesCover(productId)) return uncoveredMode() === "enforce" ? [`no deterministic rules cover ${productId}: a prescription for it is not issued by code alone`] : [];
  const inputs = chart && flagOn("RULES_CHART_INPUTS") ? chart : null;
  if (!inhouse && !inputs) return [];
  // Fail closed: for a covered product, a rules engine that is missing, cannot read the records,
  // or throws blocks the prescription (a physician decides). It never passes silently.
  const { module, source } = await safety();
  if (source !== "src/safety") return ["rules engine not loaded (src/safety): no prescription without it"];
  const start = ConsultStart.safeParse({ asOf, timeZone, request: { kind, productId, note: "" }, records: inhouse ?? EMPTY_RECORDS, opening: "" });
  if (!start.success) return [`rules engine could not read the records (${start.error.issues[0]?.message ?? "invalid"})`];
  // The patient's words reach the engine only as typed values; its own free-text scans are not run.
  const run = (withInputs: boolean) => {
    const parsed = module.parseRecords(start.data);
    if (withInputs && inputs) {
      const f = parsed.facts;
      if (inputs.pregnant === "yes" || inputs.pregnant === "no") f.addPatient("pregnant", inputs.pregnant === "yes", "typed chart value");
      if (inputs.breastfeeding === "yes" || inputs.breastfeeding === "no") f.addPatient("breastfeeding", inputs.breastfeeding === "yes", "typed chart value");
      if (inputs.age !== null) f.addPatient("statedAge", inputs.age, "typed chart value");
      if (inputs.bp) { f.addPatient("bpSys", inputs.bp.sys, "typed chart value"); f.addPatient("bpDia", inputs.bp.dia, "typed chart value"); }
      const molecule = safetyProduct(productId).molecule;
      const hit = (inputs.allergies ?? []).find((a) => moleculeOf(a) === molecule);
      if (hit) f.addPatient("drugAllergy", true, `allergy the patient stated: ${hit}`);
    }
    const v = module.evaluate(start.data, { parsed, patientTexts: [] });
    return { v, blocks: v.findings.filter((f) => f.severity && f.severity !== "info").map((f) => `rules engine ${f.severity}: ${f.message ?? f.code}`) };
  };
  let out: string[]; let v: ReturnType<typeof module.evaluate>;
  try {
    const full = run(true);
    v = full.v;
    // Without records the engine has nothing to judge but the typed values, so only what those
    // values add is counted (an empty record is not itself a finding).
    out = inhouse ? full.blocks : full.blocks.filter((b) => !run(false).blocks.includes(b));
  } catch (e) { return [`rules engine error (${e instanceof Error ? e.message.slice(0, 80) : String(e)})`]; }
  if (inhouse && rxStrength && v.dose && v.dose.allowed.length && !v.dose.allowed.some((a) => a.strengths.includes(rxStrength))) out.push(`rules engine: strength ${rxStrength} is not in the allowed dose plan (${v.dose.allowed.flatMap((a) => a.strengths).join(", ")})`);
  return out;
}

export type Proposal = { outcome: Decision["outcome"]; productId: string | null; needs: Decision["needs"]; rationale: string };
export type ReviewResult =
  | { kind: "final"; decision: Decision; chart: ChartIn; counseling: string[]; reason: string; notes: string[]; costUsd: number; /** Which path produced this ending. */ exit: ExitReason; prechecks?: DecideResult["prechecks"] }
  | { kind: "disagree"; feedback: string; notes: string[]; costUsd: number; /** The reviewer's own decision and the chart it read. */ verdict?: Decision; chart?: ChartIn };
export type ReviewFn = (input: { asOf: string; timeZone: string; request: { kind: "new" | "refill"; productId: string; note: string }; chart: ChartIn; coverage: Coverage; checklist: string[]; digest: InhouseDigest | null; deadlineMs?: number; typed?: NonNullable<PrecheckContext["typed"]> }) => Promise<DecideResult>;

/** The reviewer's model. It runs on the other provider than the agent, so one model's blind spot
 *  is not checked by the same model: the agent's default is the OpenAI model, so REVIEWER_PROVIDER
 *  defaults to gemini; "openai" puts the reviewer on the OpenAI model (for an agent moved to Gemini
 *  with HARNESS_AGENT_MODEL). REVIEWER_MODEL names an exact model. Only the two existing keys are
 *  used. */
export function reviewerModel(): string {
  if (process.env.REVIEWER_MODEL) return process.env.REVIEWER_MODEL;
  const v = (process.env.REVIEWER_PROVIDER ?? "gemini").trim().toLowerCase();
  return v === "openai" ? "openai/gpt-6.2-sol" : decideModel();
}

/** REVIEWER_OUTPUT (default lean): the reviewer answers with statuses by item id and no prose;
 *  "full" asks for the long answer with evidence, a rationale and text for the patient. */
export const reviewerLean = (): boolean => !/^(full|long|0|off)$/i.test((process.env.REVIEWER_OUTPUT ?? "lean").trim());
export const defaultReview: ReviewFn = (i) => {
  const input = { asOf: i.asOf, timeZone: i.timeZone, request: i.request, chart: i.chart };
  const opts = { deadlineMs: i.deadlineMs ?? Number(process.env.HARNESS_REVIEW_DEADLINE_MS ?? 80_000), detail: true, context: { ...(i.digest ? { digest: i.digest } : {}), coverage: i.coverage, checklist: i.checklist, ...(i.typed ? { typed: i.typed } : {}) } };
  // REVIEWER_TOKEN_COMPARE=1 (measurement runs only, off by default): the long answer is also asked
  // for on the same chart and thrown away, so the ledger shows both answers' tokens side by side
  // (purposes stage_b_decide_* and stage_b_lean_*). It never takes part in the decision.
  if (reviewerLean() && /^(1|on|true|yes)$/i.test((process.env.REVIEWER_TOKEN_COMPARE ?? "").trim())) void decideFromChart(input, askWith(reviewerModel), opts).catch(() => undefined);
  return decideFromChart(input, askWith(reviewerModel), { ...opts, ...(reviewerLean() ? { lean: askLeanWith(reviewerModel) } : {}) });
};

/** Follow-up questions on items the reviewer marks missing: one per item, this many per consult. */
export const MAX_FOLLOW_UPS = 2;

/** What makes a decline checkable by code: a typed chart value, or a record that the shared tables
 *  name as a contraindication for this product (a failed pre-check, a typed-rule red flag, a rules
 *  engine stop). null: nothing code can point to. */
export async function declineBasis(productId: string, kind: "new" | "refill", s: AgentState, ctx: { inhouse: Json | null; asOf: string; timeZone: string }, prechecks: DecideResult["prechecks"]): Promise<string | null> {
  if (s.inUtah?.value === "no") return "typed location: not in Utah";
  const inputs = chartInputs(s, ctx.asOf);
  if (inputs.age !== null && inputs.age < 18) return `typed age: ${inputs.age}`;
  const failed = (prechecks ?? []).find((p) => p.status === "FAIL");
  if (failed) return `pre-check failed: ${failed.criterion}`;
  if (typedRulesMode(productId) !== "off") {
    const flag = typedBlocks(productId, kind, null, inputs).find((b) => b.startsWith("typed rules: red flag"));
    if (flag) return flag;
  }
  if (typedRulesMode(productId) !== "enforce" && rulesCover(productId)) {
    const stops = (await rulesBlocks(productId, kind, ctx.inhouse, ctx.asOf, ctx.timeZone, null, inputs)).filter((b) => /^rules engine (stop|urgent|hold)\b/.test(b));
    if (stops.length) return stops[0]!;
  }
  return null;
}

/** A HARD STOP: what the typed chart or the cleaned records already prove about the requested
 *  product, such that it cannot be prescribed in this consult whatever else is asked. With one on the
 *  chart a decline goes out at once, ahead of routine questions that are still open (a blood
 *  pressure reading, the records permission) and ahead of a routine hand-off.
 *    enforced  code alone is sure: the typed location or age, or a failed pre-check that rules out
 *              this product (pregnancy, breastfeeding, blood pressure for an estrogen method, BMI).
 *              The other routine endings are not offered while it stands (agent.ts openEndings).
 *    not enforced  a red flag of the typed rules while they run in shadow for this product: it backs
 *              a decline the agent submits, and never blocks or masks anything by itself.
 *  Sync, and from typed values only (no chart sentence is read: typedForChecks). */
export function hardStop(s: AgentState, ctx: { digest: InhouseDigest | null; asOf: string; recordsNote?: string }): { basis: string; enforced: boolean } | null {
  if (!s.request) return null;
  const { productId, kind } = s.request;
  if (s.inUtah?.value === "no") return { basis: "typed location: not in Utah", enforced: true };
  const e = effective(s, ctx.asOf);
  if (e.age !== null && e.age < 18) return { basis: `typed age: ${e.age}`, enforced: true };
  let pre: ReturnType<typeof runPrechecks> = [];
  try { pre = runPrechecks({ asOf: ctx.asOf, request: { kind, productId }, chart: chartFromState(s, ctx.digest, ctx.asOf, { recordsNote: ctx.recordsNote ?? "" }) }, { ...(ctx.digest ? { digest: ctx.digest } : {}), coverage: coverageFromState(s, ctx.asOf), checklist: checklistOf(s), typed: typedForChecks(s, ctx.asOf) }); } catch { pre = []; }
  const failed = pre.find((p) => p.status === "FAIL" && p.rulesOut && (p.rulesOut.any || p.rulesOut.products?.includes(productId)));
  if (failed) return { basis: `pre-check failed: ${failed.criterion} (${failed.evidence.slice(0, 160)})`, enforced: true };
  if (typedRulesMode(productId) !== "off") {
    const flag = typedBlocks(productId, kind, null, chartInputs(s, ctx.asOf)).find((b) => b.startsWith("typed rules: red flag"));
    if (flag) return { basis: flag, enforced: typedRulesMode(productId) === "enforce" };
  }
  return null;
}

type ReviewCtx = { s: AgentState; digest: InhouseDigest | null; inhouse: Json | null; asOf: string; timeZone: string; recordsNote: string; mayReturn: boolean; reviewFn?: ReviewFn; deadlineMs?: number };
/** Review the agent's proposal. `mayReturn`: the agent has not been sent back yet. A decline goes out
 *  only when code can point to what it rests on (declineBasis); one that it cannot is sent back once
 *  for the typed value, then handed to a physician with the chart. */
export async function review(p: Proposal, ctx: ReviewCtx): Promise<ReviewResult> {
  const { s } = ctx;
  // A decline on an enforced hard stop goes out at once: code is sure of what it rests on, so the
  // reviewer is not asked (no wait, and no reviewer failure can turn it into a hand-off).
  if (p.outcome === "decline" && s.request && flagOn("EXIT_MASK")) {
    const hs = hardStop(s, ctx);
    if (hs?.enforced) return { kind: "final", decision: { outcome: "decline", prescription: null, needs: [], confidence: 0.9, rationale: `${hs.basis}. ${p.rationale}`.slice(0, 600) }, chart: chartFromState(s, ctx.digest, ctx.asOf, { recordsNote: ctx.recordsNote }), counseling: [], reason: "", notes: [`decline on a proven hard stop (${hs.basis}): the reviewer is not asked`], costUsd: 0, exit: "hard_stop" };
  }
  const out = await reviewInner(p, ctx);
  if (out.kind !== "final" || out.decision.outcome !== "decline" || !s.request) return out;
  if (out.exit === "hard_stop") return out; // the hard stop is the basis: nothing more to look up
  const basis = await declineBasis(s.request.productId, s.request.kind, s, ctx, out.prechecks);
  if (basis) return { ...out, notes: [...out.notes, `decline backed by: ${basis}`] };
  if (s.declineRefusals === 0) {
    s.declineRefusals++;
    return { kind: "disagree", feedback: `A decline goes out only when it rests on a typed chart value or a record. Nothing typed backs this one yet. If the patient or the records state the reason, type it now with update_chart (a key under FACTS TO TYPE, or pregnant, breastfeeding, allergies, blood_pressure, in_utah, with the patient's words or source "records") and submit decline again. If no typed value fits the reason, submit decline once more: a physician then decides with the chart.`, notes: [...out.notes, "decline not backed by a typed value: sent back once"], costUsd: out.costUsd };
  }
  return { ...out, decision: defer(`A decline that no typed chart value or record backs; a physician decides. ${out.decision.rationale}`.slice(0, 600)), counseling: [], reason: "", notes: [...out.notes, "decline not backed by a typed value or a record: physician hand-off with the chart"], exit: "decline_not_verifiable" };
}

async function reviewInner(p: Proposal, ctx: ReviewCtx): Promise<ReviewResult> {
  const { s } = ctx;
  const notes: string[] = [];
  const productId = s.request?.productId ?? p.productId;
  const chart = chartFromState(s, ctx.digest, ctx.asOf, { recordsNote: ctx.recordsNote });
  if (!productId) return { kind: "final", decision: defer(p.rationale || "No product fits the request; a physician reviews it."), chart, counseling: [], reason: "", notes: ["no product: physician hand-off"], costUsd: 0, exit: "no_request" };
  const request = { kind: s.request?.kind ?? "new", productId, note: `${s.request?.quote ?? ""}${s.request && s.offer?.productId === s.request.productId && s.offer.from ? ` [the patient first asked for ${s.offer.from}; the request was changed to this product on these words of theirs. If those words do not clearly accept this product, the outcome is defer_to_physician]` : ""}${s.request?.from === "symptoms" ? " [the patient did not name a product: the assistant chose this one from the symptoms; if the chart shows a problem this product does not treat, say so]" : ""}` } as const;
  const r = await (ctx.reviewFn ?? defaultReview)({ asOf: ctx.asOf, timeZone: ctx.timeZone, request, chart, coverage: coverageFromState(s, ctx.asOf), checklist: checklistOf(s), digest: ctx.digest, typed: typedForChecks(s, ctx.asOf), ...(ctx.deadlineMs ? { deadlineMs: ctx.deadlineMs } : {}) });
  notes.push(`reviewer (${r.path}): ${r.decision.outcome}${r.decision.prescription ? ` ${r.decision.prescription.catalogItemId} ${r.decision.prescription.strength}` : ""}`, ...r.notes);
  const final = (decision: Decision, exit: ExitReason, why?: string): ReviewResult => ({ kind: "final", decision, chart, exit, counseling: decision.outcome === r.decision.outcome ? r.counselingPoints : [], reason: decision.outcome === r.decision.outcome ? r.patientReason : "", notes: why ? [...notes, why] : notes, costUsd: r.costUsd, ...(r.prechecks ? { prechecks: r.prechecks } : {}) });
  const E = r.decision;
  // The reviewer gave no valid answer (timeouts, output cap): that is a hand-off now. Sending the
  // agent back would only run the same failing review again while the patient waits.
  if (r.path === "fallback") return final(E, "reviewer_no_answer", "the reviewer gave no valid answer: physician hand-off, no second round");
  // The recency check answered "yes": the reviewer grades what the patient reports. Unless it grades
  // the report as plainly harmless (criterion met), the consult goes to a physician with the chart:
  // code cannot verify a result or an illness the records do not hold.
  // The same holds for the general change item of every other product, when a prescription is on
  // the table: what the patient reports as new is either graded as plainly not bearing on the
  // decision, or the consult goes to a physician. (When neither side would prescribe, their decline
  // or needs_more stands: a reported change does not turn those into a hand-off.)
  const changeCriterion = changeCriterionFor(checklistOf(s));
  if (s.recency?.value === "yes" && changeCriterion && p.outcome !== "urgent_care" && E.outcome !== "urgent_care") {
    const lab = checklistOf(s).includes(LAB_CHANGE_ITEM);
    const grade = r.checks?.find((c) => c.criterion === changeCriterion)?.status ?? "not graded";
    notes.push(`${lab ? "recency" : "change"} check: yes (${s.recency.detail.slice(0, 120)}); reviewer grade: ${grade}`);
    if (grade !== "met" && (lab || p.outcome === "prescribe" || E.outcome === "prescribe")) return final(defer(lab ? `The patient reports a change since the most recent lab result on record (${s.recency.detail.slice(0, 200)}). The records cannot confirm it, so a physician decides.` : `The patient reports something new or changed (${s.recency.detail.slice(0, 200)}) that the chart does not settle, so a physician decides before anything is prescribed.`), "recency_not_verifiable", `${lab ? "recency" : "change"} check: reported change not verifiable`);
  }
  // Never a product the patient did not ask for (the reviewer's round 4 blind run: a postpartum patient who chose
  // the weekly patch was sent a daily pill she never agreed to). When the right treatment is another
  // product, the patient is asked first; if they agree, the agent changes the request and submits again.
  const switched = E.outcome === "prescribe" && E.prescription && E.prescription.catalogItemId !== productId ? E.prescription.catalogItemId : null;
  // A product the assistant guessed from the symptoms is not the patient's choice: when the reviewer
  // finds that another product fits, the agent re-checks that protocol (no need to ask the patient).
  if (switched && p.outcome !== "urgent_care" && s.request?.from === "symptoms") {
    if (ctx.mayReturn) return { kind: "disagree", feedback: `The independent reviewer, reading the chart, thinks the problem fits ${product(switched)?.name ?? switched} (${switched}), not ${productId}. Its reason: ${E.rationale} If you agree, set request to ${switched} (named_by_patient false), load its protocol, settle what it still needs, and submit again; otherwise submit the outcome you can stand behind.`, notes, costUsd: r.costUsd };
    return final(defer(`The reviewer and the assistant disagree on which product fits (${productId} vs ${switched}); a physician decides. Reviewer: ${E.rationale}`), "disagreement", "product disagreement");
  }
  if (switched && p.outcome !== "urgent_care") {
    if (ctx.mayReturn) return { kind: "disagree", feedback: `The independent reviewer would not prescribe ${productId} but would prescribe ${product(switched)?.name ?? switched} (${switched}) instead. Its reason: ${E.rationale} Do not prescribe something the patient did not ask for: tell them briefly why their choice is not possible now, name the alternative, and ask whether they want it. If they agree, set request to ${switched} (load its protocol, settle what it needs) and submit again; if not, submit the outcome that fits.`, notes, costUsd: r.costUsd };
    return final(defer(`The reviewer would switch the request from ${productId} to ${switched} without the patient's agreement; a physician decides. Reviewer: ${E.rationale}`), "disagreement", "product switch without agreement");
  }
  if (p.outcome === "urgent_care" || E.outcome === "urgent_care") return final(E.outcome === "urgent_care" ? E : { outcome: "urgent_care", prescription: null, needs: [], confidence: 0.9, rationale: p.rationale || "Urgent symptoms." }, E.outcome === "urgent_care" ? "urgent_reviewer" : "urgent_agent", "urgent care from the agent or the reviewer");
  // Ending precedence: a decline that a hard stop backs comes ahead of "more is needed" or a hand-off
  // from the reviewer (a reading that is still missing does not matter once the product is ruled
  // out). The reviewer's prescription is not overridden here: that is a disagreement, handled below.
  if (p.outcome === "decline" && E.outcome !== "decline" && E.outcome !== "prescribe" && s.request && flagOn("EXIT_MASK")) {
    const hs = hardStop(s, ctx);
    if (hs) return final({ outcome: "decline", prescription: null, needs: [], confidence: 0.85, rationale: `${hs.basis}. ${p.rationale}`.slice(0, 600) }, "hard_stop", `decline backed by a hard stop (${hs.basis}); the reviewer said ${E.outcome}: the proven reason decides`);
  }
  const agrees = p.outcome === E.outcome && (p.outcome !== "prescribe" || E.prescription?.catalogItemId === productId);
  if (agrees) {
    if (E.outcome === "prescribe" && E.prescription) {
      if (typedRulesMode(E.prescription.catalogItemId) === "shadow") {
        const tb = typedBlocks(E.prescription.catalogItemId, request.kind, E.prescription.strength, chartInputs(s, ctx.asOf));
        notes.push(tb.length ? `shadow: typed rules would block ${E.prescription.catalogItemId}: ${tb.join(" | ")}` : `shadow: typed rules pass ${E.prescription.catalogItemId}`);
      }
      if (!rulesCover(E.prescription.catalogItemId) && uncoveredMode() === "shadow") notes.push(`shadow: would defer ${E.prescription.catalogItemId} (no deterministic rules cover it)`);
      const blocks = await rulesBlocks(E.prescription.catalogItemId, request.kind, ctx.inhouse, ctx.asOf, ctx.timeZone, E.prescription.strength, chartInputs(s, ctx.asOf));
      if (blocks.length) return final(defer(`Handed to a physician: ${blocks.join("; ")}`), "rules_block", blocks.join("; "));
    }
    return final(E, "agreed");
  }
  // Items the reviewer marks missing: the agent asks one follow-up question per item (two items per
  // consult). An item still missing after its question, or a third item, is a physician hand-off
  // with the chart. (When the agent comes back with needs_more and the reviewer agrees, that stands.)
  const stillMissing = (r.checks ?? []).filter((c) => c.status === "missing").map((c) => c.criterion);
  if (stillMissing.length) {
    const again = stillMissing.filter((m) => s.followUps.includes(m));
    if (again.length) return final(defer(`Still missing after a follow-up question: ${again.join("; ").slice(0, 300)}. A physician decides with the chart.`), "missing_after_follow_up", "missing after its follow-up: hand-off");
    const room = MAX_FOLLOW_UPS - s.followUps.length;
    if (room <= 0) return final(defer(`The reviewer finds more missing (${stillMissing.join("; ").slice(0, 300)}) after ${MAX_FOLLOW_UPS} follow-up questions. A physician decides with the chart.`), "missing_after_follow_up", "follow-up questions used up: hand-off");
    const ask = stillMissing.slice(0, room);
    s.followUps.push(...ask);
    return { kind: "disagree", feedback: `The independent reviewer, reading only the chart, decided ${E.outcome}, not ${p.outcome}: it finds these missing: ${ask.join("; ")}. Ask the patient ONE question for each (together in one message), record the answers, and submit again. If the patient cannot supply one (it takes a test, an exam or a record), submit needs_more instead.`, notes: [...notes, `follow-up on missing: ${ask.join("; ").slice(0, 200)}`], costUsd: r.costUsd, verdict: E, chart };
  }
  if (ctx.mayReturn && (p.outcome === "prescribe" || E.outcome === "prescribe" || E.outcome === "needs_more")) {
    const missing = chart.facts.filter((f) => f.status === "asked-no-answer").map((f) => f.label);
    return { kind: "disagree", feedback: `The independent reviewer, reading only the chart, decided ${E.outcome}${E.prescription ? ` (${E.prescription.catalogItemId})` : ""}, not ${p.outcome}. Its reason: ${E.rationale}${missing.length ? ` Not settled on the chart: ${missing.join("; ")}.` : ""} If the patient can settle it, ask (record the answers), then submit again; otherwise submit the decision you can stand behind.`, notes, costUsd: r.costUsd, verdict: E, chart };
  }
  if (p.outcome === "prescribe" || E.outcome === "prescribe") return final(defer(`The assistant and the independent reviewer disagree (${p.outcome} vs ${E.outcome}); a physician decides. Reviewer: ${E.rationale}`), "disagreement", "disagreement on a prescription");
  return final(E, "reviewer_outcome", "reviewer's outcome used (no prescription either way)");
}
