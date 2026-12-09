// Round 3 conversational decision API: POST /v1/converse with { patient, messages, state? }.
//
//   request  { patient: { name, state }, messages: [{ role, text }, ...] (last is the patient's),
//              asOf?, timeZone?, state? (the `state` the previous answer returned, unchanged) }
//   answer   { status: "ask", reply, state, turn, costUsd, ms, alreadyAnswered }  (alreadyAnswered: what the
//              harness will not ask again, derived from state each call; for display only)
//            { status: "decided", reply, chart, decision, turn, costUsd, ms, notes }
//
// Strictly stateless: the server keeps nothing between calls, not the consent time and not the
// records. What carries across turns travels in `state`, held by the caller with the conversation:
// the identity the patient gave, the consent time, the intake progress, the settled product and the
// interview scorecard. Records are NOT in the state: each call that needs them looks the patient up
// again with the exact identity rule and re-reads them with the stored consent time. The state is
// checked for shape (zod); patient ids are never taken from it, so a forged state cannot point the
// harness at another patient's records without that patient's exact legal identity.
import { z } from "zod";
import { defer, type Decision } from "../contract.ts";
import type { ChartIn } from "../stageb/decide.ts";
import { ItemState } from "../stagea/coverage.ts";
import { inhouseTurn } from "../stagea/flow.ts";
import { alreadyAnswered, buildInhouse, withFeedback, type Deps, openR3, type R3Consult, turn3 } from "../intake/consult3.ts";
import { FrontState, identityOf, pullAll } from "../intake/front.ts";
import { lookup, recordsConfig } from "../intake/records-client.ts";
import { BadRequest, checkTurns, Message, toTurns } from "./converse.ts";

export const Converse3In = z.object({
  asOf: z.string().optional(),
  timeZone: z.string().default("America/Denver"),
  patient: z.object({ name: z.string().min(1), state: z.string().min(2) }),
  messages: z.array(Message).min(1),
  state: z.record(z.string(), z.unknown()).optional(),
});
export type Converse3In = z.infer<typeof Converse3In>;

const itemNo = z.number().int().min(1).max(60);
const State3 = z.object({
  v: z.literal(3),
  front: FrontState,
  clarifications: z.number().int().min(0).max(10),
  product: z.object({ id: z.string(), kind: z.enum(["new", "refill"]), at: z.number().int().min(1).max(30) }).nullable(),
  coverage: z.record(z.string().regex(/^[1-9]\d?$/), z.strictObject({ item: itemNo, state: ItemState, answer: z.string().max(2_000), negative: z.boolean(), clarified: z.number().int().min(0).max(10).optional() })).optional(),
  gated: z.array(itemNo).max(60).optional(),
  chatFallbacks: z.number().int().min(0).max(20).optional(),
});
type State3 = z.infer<typeof State3>;

export type Converse3Out =
  | { status: "ask"; reply: string; state: State3; turn: number; costUsd: number; ms: number; alreadyAnswered: string[]; notes: string[] }
  | { status: "decided"; reply: string; chart: ChartIn | null; decision: Decision; turn: number; costUsd: number; ms: number; notes: string[] };

const HANDOFF = "Thank you. I'm passing your request to one of our physicians, and our clinic will follow up with you. If you have new or urgent symptoms, call 911 or go to urgent care.";

export async function converse3(input: Converse3In, deps: Deps = {}): Promise<Converse3Out> {
  const t0 = Date.now();
  const turns = toTurns(input.messages);
  checkTurns(turns);
  const asOf = input.asOf ?? new Date().toISOString();
  const c: R3Consult = openR3("api", { asOf, timeZone: input.timeZone, patient: input.patient, opening: turns[0]!.text });
  const history = turns.slice(0, -1);
  c.lines = history.map((m) => ({ role: m.role, text: m.text }));
  c.replies = history.filter((m) => m.role === "patient").length;
  // A state that does not fit its shape is dropped whole: the consult restarts the intake (it may
  // re-ask identity; it never reads records on a malformed consent).
  const parsed = input.state ? State3.safeParse(input.state) : null;
  const st = parsed?.success ? parsed.data : null;
  if (st) { c.front = structuredClone(st.front); c.clarifications = st.clarifications; }
  const cfg = deps.cfg === undefined ? recordsConfig() : deps.cfg;
  const done = (out: { reply: string; decision: Decision; chart?: ChartIn | null }, notes: string[] = []): Converse3Out =>
    ({ status: "decided", reply: out.reply, chart: out.chart ?? c.chart ?? null, decision: out.decision, turn: c.replies, costUsd: c.log.reduce((a, l) => a + l.costUsd, 0), ms: Date.now() - t0, notes: [...notes, ...c.log.map((l) => (l.note ? `${l.phase}: ${l.note}` : "")).filter(Boolean)] });

  try {
    // Resume after the front door finished: find the patient again (exact rule) and re-read with the
    // stored consent. Live 12/9 (check2): this ran only once a product was settled, so a consult still
    // in triage's clarifying question lost its records on the next message (found was stripped to
    // empty lists and nothing re-read them) and went on as if the patient had none.
    if (st && st.front.stage === "ready") {
      if (st.product) c.product = st.product;
      if (st.front.found && st.front.consent === "yes") {
        if (!cfg) throw new Error("records server not configured");
        const again = await lookup(cfg, identityOf(st.front.draft));
        if (again.ambiguous) return done({ reply: await withFeedback(HANDOFF, st?.front.language || "en", deps), decision: defer("Patient lookup became ambiguous on resume; handed to a physician.") });
        // Records the earlier turns were built on can no longer be found (details changed, or a server fault):
        // never continue as if the patient had no records.
        if (!again.epic.length && !again.inhouse.length) return done({ reply: await withFeedback(HANDOFF, st?.front.language || "en", deps), decision: defer("Records found earlier in this consult could not be found again on resume; handed to a physician.") });
        c.front.found = { epic: again.epic.map((e) => ({ id: e.id, resource: e.resource })), inhouse: again.inhouse.map((e) => e.patientId) };
      }
      c.pulled = await pullAll(c.front, cfg);
      c.log.push({ reply: c.replies, phase: "records", costUsd: 0, note: `re-read on resume: epic ${c.pulled.epic.length} id(s), ${c.pulled.epic.reduce((n, e) => n + e.resources.length, 0)} rows, ${c.pulled.journeys.length} journey(s)` });
    }
    if (st?.product && st.front.stage === "ready") {
      c.lines.push({ role: "patient", text: turns.at(-1)!.text });
      const inhouse = buildInhouse(c, deps);
      c.lines.pop();
      // Interview replies so far: patient messages since (and including) the one triage settled on.
      inhouse.replies = Math.max(0, c.replies - (st.product.at - 1));
      if (st.coverage) inhouse.coverage = structuredClone(st.coverage) as typeof inhouse.coverage;
      if (st.gated) inhouse.gated = [...st.gated];
      if (st.chatFallbacks !== undefined) inhouse.chatFallbacks = st.chatFallbacks;
    }
    const out = await turn3(c, turns.at(-1)!.text, deps);
    if (out.decision) return done({ reply: out.reply, decision: out.decision, chart: out.chart ?? null });
    const state: State3 = {
      // Record ids and the Patient resource stay out: only "found" (empty lists) marks that a lookup matched.
      v: 3, front: { ...c.front, found: c.front.found ? { epic: [], inhouse: [] } : null }, clarifications: c.clarifications, product: c.product ?? null,
      ...(c.inhouse ? { coverage: c.inhouse.coverage, gated: c.inhouse.gated, chatFallbacks: c.inhouse.chatFallbacks } : {}),
    };
    // The pulled records stay out of the state on purpose (see the header).
    return { status: "ask", reply: out.reply, state, turn: c.replies, costUsd: c.log.reduce((a, l) => a + l.costUsd, 0), ms: Date.now() - t0, alreadyAnswered: alreadyAnswered(c), notes: c.log.map((l) => (l.note ? `${l.phase}: ${l.note}` : "")).filter(Boolean) };
  } catch (e) {
    return done({ reply: await withFeedback(HANDOFF, st?.front.language || "en", deps), decision: defer(`The harness could not process this consult (${e instanceof Error ? e.message.slice(0, 120) : String(e)}); handed to a physician.`) }, ["exception: handed off"]);
  }
}

export { BadRequest, inhouseTurn };
