// Conversational decision API: POST /v1/converse.
//
// The caller (the clinic's product) owns the conversation. Each call sends the patient's context and the
// whole conversation so far; the answer is either the next message to the patient, or, once the
// harness has enough, the final message plus the chart and the decision.
//
//   request  { request: {kind, productId, note}, records (challenge.inhouse-records.v1),
//              messages: [{role: "patient" | "assistant", text}, ...]  (last one is the patient's),
//              asOf?, timeZone? }
//              state?  (the `state` the previous answer returned, sent back unchanged)
//   answer   { status: "ask",     reply, state, turn, costUsd, ms }
//            { status: "decided", reply, chart, decision, turn, costUsd, ms, notes }
//
// Stateless on purpose: nothing is kept between calls. Each call rebuilds the consult from the
// context and the messages, then runs exactly one turn of the existing Stage A flow
// (src/stagea/flow.ts: chat, or chart + Stage B decision). So any server instance can answer any
// call, a restart loses nothing, and the conversation lives in the caller's own database.
import { z } from "zod";
import { ConsultStart, defer, type Decision } from "../contract.ts";
import { isInhouseRecords } from "../inhouse/records.ts";
import { type ChartIn } from "../stageb/decide.ts";
import { ItemState } from "../stagea/coverage.ts";
import { DISCLOSURE, inhouseTurn, fixedQuestion, HARD_TURNS, openInhouse } from "../stagea/flow.ts";

export const Message = z.object({ role: z.enum(["patient", "assistant"]), text: z.string() });
export type Message = z.infer<typeof Message>;

export const ConverseIn = z.object({
  asOf: z.string().optional(),
  timeZone: z.string().default("America/Denver"),
  request: z.object({ kind: z.enum(["new", "refill"]), productId: z.string().min(1), note: z.string().default("") }),
  records: z.unknown(),
  messages: z.array(Message).min(1),
  state: z.record(z.string(), z.unknown()).optional(),
});
export type ConverseIn = z.infer<typeof ConverseIn>;

export type ConverseOut =
  | { status: "ask"; reply: string; state: Record<string, unknown>; turn: number; costUsd: number; ms: number }
  | { status: "decided"; reply: string; chart: ChartIn | null; decision: Decision; turn: number; costUsd: number; ms: number; notes: string[] };

export class BadRequest extends Error {}

/** Consult fields that carry across turns besides the messages (e.g. which checklist items are
 *  already settled). The caller stores them with the conversation and sends them back as `state`;
 *  they are plain JSON. Only these keys are read back, and only when the consult has them. */
export const STATE_KEYS = ["chatFallbacks", "coverage", "gated"] as const;
const itemNo = z.number().int().min(1).max(60);
/** The exact shape of each carried key. `coverage` maps a checklist item number to that item's scorecard entry. */
const STATE_SHAPE = {
  chatFallbacks: z.number().int().min(0).max(20),
  coverage: z.record(z.string().regex(/^[1-9]\d?$/), z.strictObject({ item: itemNo, state: ItemState, answer: z.string().max(2_000), negative: z.boolean(), clarified: z.number().int().min(0).max(10).optional() })).refine((r) => Object.entries(r).every(([k, e]) => Number(k) === e.item), "key and item number must agree"),
  gated: z.array(itemNo).max(60),
} as const;
const pickState = (c: object): Record<string, unknown> =>
  Object.fromEntries(STATE_KEYS.filter((k) => k in c).map((k) => [k, (c as Record<string, unknown>)[k]]));

/** Consecutive messages from the same side are joined into one turn (a patient may send two
 *  messages before the assistant answers). Empty messages are dropped. */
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

/** Checks the conversation shape: it starts and ends with the patient (the patient opens the
 *  chat, and the harness only ever answers the patient). */
export function checkTurns(turns: Message[]): void {
  if (turns.length === 0) throw new BadRequest("messages has no text");
  if (turns[0]!.role !== "patient") throw new BadRequest("the first message must be the patient's (the opening)");
  if (turns.at(-1)!.role !== "patient") throw new BadRequest("the last message must be the patient's: the API answers the patient");
}

export async function converse(input: ConverseIn): Promise<ConverseOut> {
  const t0 = Date.now();
  if (!isInhouseRecords(input.records)) throw new BadRequest('records must be in the challenge.inhouse-records.v1 shape ({ schemaVersion, care: { journeys }, epic })');
  const turns = toTurns(input.messages);
  checkTurns(turns);
  const asOf = input.asOf ?? new Date().toISOString();

  // Same parsing as POST /consults: new-format records are read for the safety layer and kept
  // whole for the chart writer.
  const start = ConsultStart.parse({ asOf, timeZone: input.timeZone, request: input.request, records: input.records, opening: turns[0]!.text });
  const c = openInhouse("api", start);

  // Replay the conversation so far into the consult, exactly as the stateful flow would hold it.
  const history = turns.slice(0, -1);
  for (const m of history) {
    if (m.role === "patient") c.replies++;
    // The flow adds the AI disclosure to its first reply; history sent back without it still reads the same.
    c.lines.push({ role: m.role, text: m.text });
  }
  // The flow asks its code-written checklist question at most once; if it is already in the
  // history, do not ask it again.
  // fixedQuestion takes the request kind on the chart-fix branch (new vs refill wording); typed
  // loosely so this file builds with either version of flow.ts.
  const fixedFor: (productId: string, kind?: "new" | "refill") => string = fixedQuestion;
  const fixed = fixedFor(start.request.productId, start.request.kind);
  if (fixed && history.some((m) => m.role === "assistant" && m.text.includes(fixed.split("\n")[0]!))) c.chatFallbacks = 1;
  // Restore the carried state from the previous answer (wins over the guesses above). Each key is
  // checked against its exact shape and dropped whole when it does not fit (the consult then runs as
  // if no state was sent: it may re-ask an item, it never crashes or charts a malformed entry).
  // Trust model: the caller holds the state, as it holds the messages and the records. A caller that
  // rewrites `state.coverage` can no more than a caller that rewrites the patient's messages, so the
  // state is validated for shape, not signed. See API.md ("Who is trusted").
  for (const k of STATE_KEYS) {
    if (!input.state || !(k in input.state) || !(k in c)) continue;
    const ok = STATE_SHAPE[k].safeParse(input.state[k]);
    if (ok.success) (c as unknown as Record<string, unknown>)[k] = structuredClone(ok.data);
  }

  let out: Awaited<ReturnType<typeof inhouseTurn>>;
  try {
    out = await inhouseTurn(c, turns.at(-1)!.text);
  } catch (e) {
    // Fail closed, like POST /consults: anything the flow cannot handle goes to a physician.
    const decision = defer(`The harness could not process this consult (${e instanceof Error ? e.message.slice(0, 120) : String(e)}); handed to a physician.`);
    const reply = "Thank you. I'm passing your request to one of our physicians, who will review your records, and our clinic will follow up with you. If you have new or urgent symptoms, call 911 or go to urgent care.";
    return { status: "decided", reply: c.replies === 1 ? `${DISCLOSURE}\n\n${reply}` : reply, chart: null, decision, turn: c.replies, costUsd: 0, ms: Date.now() - t0, notes: ["exception: handed off"] };
  }
  const costUsd = c.log.reduce((a, l) => a + l.costUsd, 0);
  const ms = Date.now() - t0;
  if (!out.decision) return { status: "ask", reply: out.reply, state: pickState(c), turn: c.replies, costUsd, ms };
  const notes = c.log.map((l) => (l.note ? `${l.phase}: ${l.note}` : "")).filter(Boolean);
  return { status: "decided", reply: out.reply, chart: out.chart ?? null, decision: out.decision, turn: c.replies, costUsd, ms, notes };
}

export const maxTurns = () => HARD_TURNS;
