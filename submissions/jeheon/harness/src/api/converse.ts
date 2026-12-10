// Conversational decision API: POST /v1/converse. Strictly stateless.
//
//   request  { patient: { name, state }, messages: [{ role, text }, ...] (last is the patient's),
//              asOf?, timeZone?, state? (the `state` the previous answer returned, unchanged) }
//            or, round 2 style, { request: { kind, productId, note }, records, messages, ... }: the
//              caller already knows the request and holds the records (no identity, search or consent)
//   answer   { status: "ask", reply, state, turn, costUsd, ms, alreadyAnswered, notes }
//            { status: "decided", reply, chart, decision, turn, costUsd, ms, notes }
//
// The server keeps nothing between calls. What carries across turns is the agent's chart
// (src/agent/state.ts), handed to the caller as `state`, signed (HMAC) and checked for shape: an
// edited or malformed state is dropped whole and the consult restarts from the conversation. Records
// are NOT in it, nor record ids: a call that needs them finds the patient again with the identity that
// matched (same exact rule) and re-reads with the stored consent time. Each call then runs exactly
// one turn of the agent (src/agent/agent.ts), the same code POST /consults runs.
import { z } from "zod";
import { defer, type Decision } from "../contract.ts";
import { isInhouseRecords } from "../inhouse/records.ts";
import type { ChartIn } from "../stageb/decide.ts";
import { type Deps as AgentDeps, type Inline, openSession, rereadRecords, runTurn, type Session } from "../agent/agent.ts";
import { type AgentState, type Carried, checklistOf, forCaller, fromCaller, settled, transcriptBind } from "../agent/state.ts";
import { FEEDBACK_LINE, HANDOFF, URGENT_UNCLEAR } from "../core/copy.ts";
import { flagOn } from "../rules.ts";
import { itemLabel } from "../stagea/coverage.ts";
import { translateText } from "../core/translate.ts";
import { recordsConfig } from "../intake/records-client.ts";

export type Deps = Partial<AgentDeps>;

export const Message = z.object({ role: z.enum(["patient", "assistant"]), text: z.string() });
export type Message = z.infer<typeof Message>;

export const ConverseIn = z.object({
  asOf: z.string().optional(),
  timeZone: z.string().default("America/Denver"),
  patient: z.object({ name: z.string(), state: z.string().min(2) }).optional(),
  request: z.object({ kind: z.enum(["new", "refill"]), productId: z.string().min(1), note: z.string().default("") }).optional(),
  records: z.unknown().optional(),
  messages: z.array(Message).min(1),
  state: z.record(z.string(), z.unknown()).optional(),
}).refine((v) => !!v.patient || !!v.request, "send patient { name, state } (or a round 2 request with records)");
export type ConverseIn = z.infer<typeof ConverseIn>;

export type ConverseOut =
  | { status: "ask"; reply: string; state: Carried & { coverage: Record<string, unknown>; front: Record<string, unknown> }; turn: number; costUsd: number; ms: number; alreadyAnswered: string[]; notes: string[] }
  | { status: "decided"; reply: string; chart: ChartIn | null; decision: Decision; turn: number; costUsd: number; ms: number; notes: string[] };

export class BadRequest extends Error {}

/** Back-to-back messages from the same side are one turn. */
export function toTurns(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    const text = m.text.trim();
    if (!text) continue;
    const last = out.at(-1);
    if (last && last.role === m.role) last.text = `${last.text}\n${text}`;
    else out.push({ role: m.role, text });
  }
  return out;
}

/** The patient opens the conversation, and the API always answers the patient. */
export function checkTurns(turns: Message[]): void {
  if (turns.length === 0) throw new BadRequest("messages has no text");
  if (turns[0]!.role !== "patient") throw new BadRequest("the first message must be the patient's (the opening)");
  if (turns.at(-1)!.role !== "patient") throw new BadRequest("the last message must be the patient's: the API answers the patient");
}

/** What the consult treats as settled and will not ask again (display only; derived each call). */
export function alreadyAnswered(st: AgentState, asOf: string): string[] {
  const i = st.identity;
  const out = [
    i.given && i.family ? "legal name" : "",
    i.birthDate ? "date of birth" : "",
    i.phone ? "mobile phone" : "",
    i.zip ? "ZIP code" : "",
    i.otherLastNames.length ? "other last names" : "",
    st.consent === "yes" ? "consent to look up records" : st.consent === "no" ? "records lookup declined" : "",
    st.request ? "reason for visit" : "",
  ].filter(Boolean);
  for (const key of checklistOf(st)) if (settled(st, key, asOf)) out.push(`${itemLabel(key)} (${st.answers[key]?.source === "records" ? "records" : "patient"})`);
  return out;
}

/** Display fields for the web tester (derived; ignored when the state comes back). */
function view(st: AgentState, asOf: string) {
  const coverage: Record<string, unknown> = {};
  checklistOf(st).forEach((k, n) => { coverage[n + 1] = { item: n + 1, label: itemLabel(k), state: settled(st, k, asOf) ? (st.answers[k]?.source === "records" ? "records" : "answered") : "not_asked" }; });
  const front = { stage: st.search.status === "found" ? "done" : st.consent === "no" ? "skipped" : "identify", consent: st.consent, found: st.search.status === "found", lookups: st.search.count, notes: [] as string[] };
  return { coverage, front };
}

export async function converse(input: ConverseIn, deps: Deps = {}): Promise<ConverseOut> {
  const t0 = Date.now();
  const turns = toTurns(input.messages);
  checkTurns(turns);
  let inline: Inline | null = null;
  if (input.request) {
    if (!isInhouseRecords(input.records)) throw new BadRequest('records must be in the challenge.inhouse-records.v1 shape ({ schemaVersion, care: { journeys }, epic })');
    inline = { request: input.request, inhouse: input.records as Record<string, unknown> };
  }
  const asOf = input.asOf ?? new Date().toISOString();
  const s: Session = openSession("api", { asOf, timeZone: input.timeZone, patient: input.patient ?? { name: "", state: "" }, opening: turns[0]!.text }, inline);
  s.lines = turns.slice(0, -1).map((m) => ({ role: m.role, text: m.text }));
  const carried = input.state ? fromCaller(input.state, turns) : null;
  if (input.state && !carried) s.log.push({ reply: 0, phase: "state", costUsd: 0, note: "the state sent with this request was not accepted (edited, or not from this conversation): rebuilt from the conversation" });
  // A round 2 state is only taken back for the same request.
  if (carried && (!inline || carried.request?.productId === inline.request.productId)) s.state = carried;
  else s.state.turn = turns.filter((m) => m.role === "patient").length - 1;
  const cfg = deps.cfg === undefined ? recordsConfig() : deps.cfg;
  const notes = () => s.log.map((l) => (l.note ? `${l.phase}: ${l.note}` : "")).filter(Boolean);
  const cost = () => s.log.reduce((a, l) => a + l.costUsd, 0);
  const turn = turns.filter((m) => m.role === "patient").length;
  const handOff = async (why: string, extra: string[] = []): Promise<ConverseOut> => {
    const tr = (t: string) => (deps.translate ?? translateText)(t, s.state.language);
    // The safety lock holds here too: with the screen's question still open, an error does not end
    // the consult in a routine hand-off.
    const openAsk = flagOn("SCREEN_ASK_FIRST") ? s.state.redFlagAsk?.trim() : "";
    if (openAsk) return { status: "decided", reply: await tr(URGENT_UNCLEAR), chart: null, decision: { outcome: "urgent_care", prescription: null, needs: [], confidence: 0.9, rationale: `Needs emergency or same-day in-person care: a safety question is still unanswered (${openAsk.slice(0, 200)}) and the harness could not go on (${why})` }, turn, costUsd: cost(), ms: Date.now() - t0, notes: ["exit: safety_question_unanswered", ...extra, ...notes()] };
    return { status: "decided", reply: `${await tr(HANDOFF)}\n\n${await tr(FEEDBACK_LINE)}`, chart: null, decision: defer(why), turn, costUsd: cost(), ms: Date.now() - t0, notes: ["exit: error", ...extra, ...notes()] };
  };
  try {
    if (s.state.search.foundWith) {
      await rereadRecords(s, cfg);
      // Records found earlier that cannot be found again: never go on as if there were none.
      if (!s.records) return handOff("Records found earlier in this consult could not be found again on resume; handed to a physician.");
    }
    const out = await runTurn(s, turns.at(-1)!.text, { ...deps, cfg });
    if (out.decision) return { status: "decided", reply: out.reply, chart: s.chart, decision: out.decision, turn, costUsd: cost(), ms: Date.now() - t0, notes: notes() };
    const state = { ...forCaller(s.state, transcriptBind(toTurns([...turns, { role: "assistant", text: out.reply }]))), ...view(s.state, asOf) };
    return { status: "ask", reply: out.reply, state, turn, costUsd: cost(), ms: Date.now() - t0, alreadyAnswered: alreadyAnswered(s.state, asOf), notes: notes() };
  } catch (e) {
    return handOff(`The harness could not process this consult (${e instanceof Error ? e.message.slice(0, 120) : String(e)}); handed to a physician.`, ["exception: handed off"]);
  }
}
