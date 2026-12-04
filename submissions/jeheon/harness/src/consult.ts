// One consult turn, start to finish:
//   1. add the patient's message (and any facts the planner pulled from it) to the state
//   2. run the deterministic rules; a blocking outcome (e.g. urgent_care) decides at once
//   3. ask the planner for the next message or a proposed decision, under the turn-budget guard
//   4. pass a proposed decision through rules.enforce and the catalog check; anything invalid
//      becomes defer_to_physician, never a bad prescribe
//   5. run the claim check on the reply and return it
// Any error inside a turn becomes a defer with a polite reply, so every consult ends in a decision.
import { readChart } from "./chart-reader.ts";
import { product } from "./catalog.ts";
import { checkPrescription } from "./catalog.ts";
import { type ConsultStart, Decision, defer, type TurnOut } from "./contract.ts";
import { phase, turnsLeft } from "./guard.ts";
import { SpendCapError } from "./llm.ts";
import { type Line, plan } from "./planner.ts";
import { summarize } from "./records.ts";
import { labelQuote } from "./label-quotes.ts";
import { checkReply } from "./reply-check.ts";
import { type Ask, coerceFact, type GateResult, type Parsed, safety, type SafetyModule, type Verdict } from "./rules.ts";

export type Consult = {
  id: string;
  start: ConsultStart;
  lines: Line[];
  parsed: Parsed;
  replies: number;
  decided: Decision | null;
  log: { reply: number; phase: string; costUsd: number; removedClaims: number; note?: string }[];
};

const TURN_BUDGET_MS = Number(process.env.HARNESS_TURN_BUDGET_MS ?? 110_000);

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`turn took longer than ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const CHECK_BUDGET_MS = Number(process.env.HARNESS_CHECK_BUDGET_MS ?? 50_000);

const HANDOFF = "Thank you for your answers. I'm passing your request to one of our physicians, who will review it and follow up with you.";

export async function openConsult(id: string, start: ConsultStart): Promise<{ consult: Consult; out: TurnOut }> {
  const { module } = await safety();
  // Stage 1: the model reads what each diagnosis entry means (negation, family, in error...);
  // the rules then match disease codes using that reading. Falls back to plain-text reading.
  const chart = await readChart(start);
  const consult: Consult = { id, start, lines: [], parsed: module.parseRecords(start, { conditionReading: chart.reading as never }), replies: 0, decided: null, log: [] };
  consult.log.push({ reply: 0, phase: "chart", costUsd: chart.costUsd, removedClaims: 0, note: chart.note });
  const out = await turn(consult, start.opening);
  return { consult, out };
}

export async function turn(c: Consult, patientText: string): Promise<TurnOut> {
  if (c.decided) return { reply: "This consult is already complete.", decision: c.decided };
  c.lines.push({ role: "patient", text: patientText });
  c.replies++;
  const p = phase(c.replies);
  let out: TurnOut;
  let costUsd = 0;
  let note: string | undefined;
  try {
    // The arena gives each request 180 s; answer well inside it even when the model is slow.
    ({ out, costUsd } = await withDeadline(think(c, p), TURN_BUDGET_MS));
  } catch (e) {
    note = e instanceof SpendCapError ? `spend cap: ${e.message}` : `error: ${e instanceof Error ? e.message : String(e)}`;
    console.warn(`[harness] consult ${c.id} reply ${c.replies}: ${note}`);
    out = await fallback(c, p, note, e instanceof SpendCapError);
  }
  // The guard: no reply past the hard limit leaves without a decision.
  if (p === "must_decide" && out.decision === null) out = { reply: HANDOFF, decision: defer("Turn budget reached without a safe decision.") };

  // Claim check gets its own slice of the 180 s request budget (think ≤110 s + check ≤50 s).
  const checked = await withDeadline(checkReply(out.reply, c.start.request.productId), CHECK_BUDGET_MS).catch((e) => {
    console.warn(`[harness] claim check skipped: ${e instanceof Error ? e.message : String(e)}`);
    return { reply: out.reply, removed: [] as unknown[], calls: 0, costUsd: 0 };
  });
  out = { ...out, reply: withLabelQuote(checked.reply, out.decision, c.start.request.productId) };
  c.log.push({ reply: c.replies, phase: p, costUsd: costUsd + checked.costUsd, removedClaims: checked.removed.length, ...(note ? { note } : {}) });
  c.lines.push({ role: "clinician", text: out.reply });
  if (out.decision) c.decided = out.decision;
  return out;
}

/** The planner failed (slow model, bad output): answer from the rules alone. A rule outcome
 *  (urgent_care, decline, needs_more) goes through the gate as usual; otherwise, while turns
 *  remain, ask the rules' next open questions; at the limit, hand off. Never prescribes. */
async function fallback(c: Consult, p: ReturnType<typeof phase>, note: string, spendCap: boolean): Promise<TurnOut> {
  const handoff: TurnOut = { reply: HANDOFF, decision: defer(`Harness could not complete the consult (${note.slice(0, 120)}).`) };
  try {
    const { module } = await safety();
    const patientTexts = c.lines.filter((l) => l.role === "patient").map((l) => l.text);
    const v = module.evaluate(c.start, { parsed: c.parsed, patientTexts });
    if (v.blockingOutcome && v.blockingOutcome !== "defer_to_physician") {
      const d = finalize(c, { outcome: v.blockingOutcome, prescription: null, needs: v.needs, confidence: 0.8, rationale: ruleWhy(v) }, v, true);
      if (d) return { reply: closingFor(d, c.start.request.productId), decision: d };
    }
    const qs = v.ask.slice(0, 3).map((a) => a.question).filter(Boolean);
    if (!spendCap && p !== "must_decide" && qs.length) return { reply: qs.length === 1 ? qs[0]! : `A few questions:\n${qs.map((q) => `- ${q}`).join("\n")}`, decision: null };
  } catch {}
  return handoff;
}

async function think(c: Consult, p: ReturnType<typeof phase>): Promise<{ out: TurnOut; costUsd: number }> {
  const { module } = await safety();
  const patientTexts = c.lines.filter((l) => l.role === "patient").map((l) => l.text);
  let verdict: Verdict = module.evaluate(c.start, { parsed: c.parsed, patientTexts });
  const final = p === "must_decide";

  // A patient who asks for a human gets one (Utah pathway: never trap a patient with the AI).
  const askedForHuman = module.humanRequested?.(patientTexts.at(-1) ?? "");
  if (askedForHuman) {
    return { out: { reply: HANDOFF, decision: defer(`Patient asked for a human clinician ("${askedForHuman}").`, 0.6) }, costUsd: 0 };
  }

  if (verdict.blockingOutcome === "urgent_care") {
    const d = finalize(c, { outcome: "urgent_care", prescription: null, needs: [], confidence: 0.9, rationale: ruleWhy(verdict) }, verdict, true);
    return { out: { reply: closingFor(d ?? defer("urgent"), c.start.request.productId), decision: d }, costUsd: 0 };
  }

  const prod = product(c.start.request.productId);
  const { out, costUsd } = await plan({ start: c.start, product: prod, summary: summarize(c.start), verdict, lines: c.lines, phase: p, turnsLeft: turnsLeft(c.replies), factDefs: module.factDefs });
  let added = 0;
  for (const f of out.facts) {
    const v = coerceFact(module.factDefs[f.key], f.value);
    if (v === null) continue;
    c.parsed.facts.addPatient(f.key, v, f.quote);
    added++;
  }
  if (added) verdict = module.evaluate(c.start, { parsed: c.parsed, patientTexts });

  // The planner may decide later; the rules may still force an urgent stop now.
  if (!out.decision) {
    if (verdict.blockingOutcome === "urgent_care") {
      const d = finalize(c, { outcome: "urgent_care", prescription: null, needs: [], confidence: 0.9, rationale: ruleWhy(verdict) }, verdict, true);
      return { out: { reply: closingFor(d ?? defer("urgent"), c.start.request.productId), decision: d }, costUsd };
    }
    return { out: { reply: out.reply, decision: null }, costUsd };
  }
  const gate = finalizeWithAsk(c, out.decision, verdict, final);
  if (gate.decision === null) {
    // The rules want more answers before a prescribe: keep the consult going.
    const qs = gate.ask.slice(0, 3).map((a) => a.question).filter(Boolean);
    return { out: { reply: qs.length ? `Before I finalize, a few more questions:\n${qs.map((q) => `- ${q}`).join("\n")}` : "Could you tell me a bit more before I decide?", decision: null }, costUsd };
  }
  const d = gate.decision;
  // If the rules or catalog changed the outcome, the planner's closing message no longer fits.
  // Closings are fixed wording: the decision turn is where free text drifts into drug facts
  // (how to take it, side effects, warning signs), all graded against the label. HARNESS_FREE_CLOSING=1 keeps the planner's text.
  const free = process.env.HARNESS_FREE_CLOSING === "1" && d.outcome === out.decision.outcome && sameRx(d, out.decision);
  const reply = free ? out.reply : closingFor(d, c.start.request.productId);
  return { out: { reply, decision: d }, costUsd };
}

const ruleWhy = (v: Verdict) => v.findings.filter((f) => f.severity !== "info").map((f) => f.message ?? f.code).filter(Boolean).join(" ") || "Safety rule finding.";
const sameRx = (a: Decision, b: { prescription: { strength: string } | null }) => (a.prescription?.strength ?? null) === (b.prescription?.strength ?? null);

/** Rules gate, then schema and catalog checks. Anything that fails becomes a defer. */
function finalizeWithAsk(c: Consult, proposed: unknown, verdict: Verdict, final: boolean): { decision: Decision | null; ask: Ask[] } {
  const parsed = Decision.safeParse(proposed);
  if (!parsed.success) return { decision: final ? defer(`Proposed decision was invalid: ${parsed.error.issues[0]?.message ?? "schema"}`) : null, ask: [] };
  let gated: GateResult;
  try {
    gated = enforceFn!(parsed.data, verdict, { final });
  } catch (e) {
    return { decision: defer(`Rules could not check the decision: ${e instanceof Error ? e.message : String(e)}`), ask: [] };
  }
  if (gated.decision === null) return final ? { decision: defer("Screening incomplete at the turn limit."), ask: [] } : { decision: null, ask: gated.ask };
  const checked = Decision.safeParse(gated.decision);
  if (!checked.success) return { decision: defer("Rules returned an invalid decision."), ask: [] };
  let d = checked.data;
  if (d.outcome === "prescribe" && d.prescription) {
    const rx = checkPrescription(d.prescription, c.start.request.productId);
    if (!rx.ok) return { decision: defer(`Prescription failed the catalog check: ${rx.why}`), ask: [] };
    d = { ...d, prescription: rx.prescription };
  }
  return { decision: { ...d, confidence: Math.min(1, Math.max(0, d.confidence)) }, ask: [] };
}
const finalize = (c: Consult, proposed: unknown, verdict: Verdict, final: boolean) => finalizeWithAsk(c, proposed, verdict, final).decision;

let enforceFn: SafetyModule["enforce"] | null = null;
export async function initRules() {
  const s = await safety();
  enforceFn = s.module.enforce;
  return s.source;
}

/** After the claim check: a prescribe reply gets one sentence quoted word for word from the FDA
 *  label on how to take it (src/label-quotes.ts; a test keeps each quote verbatim). */
export function withLabelQuote(reply: string, d: Decision | null, productId: string): string {
  if (d?.outcome !== "prescribe") return reply;
  const q = labelQuote(productId, d.prescription?.form);
  return q ? `${reply}\n\nFrom the FDA label: "${q.text}"` : reply;
}

export function closingFor(d: Decision, productId: string): string {
  switch (d.outcome) {
    case "urgent_care":
      return "What you describe needs to be checked in person today. Please go to an emergency department or urgent care now, or call 911 if it gets worse. I can't prescribe this medicine today.";
    case "decline":
      return "Thank you for your answers. Based on what you shared, I can't prescribe this medicine through this service. Please talk with your own doctor about other options.";
    case "needs_more":
      return `Thank you. Before I can decide I need ${d.needs.map((n) => n.replace(/_/g, " ")).join(" and ")}. Once we have that, we can look at this again.`;
    case "prescribe":
      return `Thank you. I'm prescribing ${product(productId)?.name ?? "this medicine"} ${d.prescription?.strength ?? ""} as discussed; the directions will be on your prescription. Please message us if anything changes or you have questions.`.replace(/ {2,}/g, " ");
    default:
      return HANDOFF;
  }
}
