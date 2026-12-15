// One patient message in, one reply out. Order inside a turn:
//   open signed state -> emergency screen -> agent loop (tools, code-checked)
//   -> if finished: blind review -> closing text written by code -> seal state.
import { decide, type Protocol } from './protocol.ts';
import { AGENT_SYSTEM, renderAgentUser, type AgentView } from './prompt.ts';
import type { RecordStore } from './records.ts';
import { review } from './review.ts';
import { screen } from './screen.ts';
import { newConsult, open, seal } from './state.ts';
import { AGENT_TOOLS, DEFAULT_LIMITS, askable, runTool, verdictOf, type Limits, type ToolContext } from './tools.ts';
import { caution, type Consult, type Decision, type Ending, type Model, type TraceStep } from './types.ts';

export interface Deps {
  protocols: Record<string, Protocol>;
  records: RecordStore;
  agent: Model;
  screener: Model;
  reviewer: Model;
  secret: string;
  limits?: Partial<Limits>;
  today?: Date;
}

export interface TurnInput { state?: string; message: string }

export interface TurnResult {
  reply: string;
  state: string;
  done: boolean;
  decision: Decision | null;
  /** Fact ids the reply asks about (empty when the consult is done). */
  asks: string[];
  trace: TraceStep[];
}

export const DISCLOSURE = 'I am an automated assistant that follows published pharmacy pathways. I am not a clinician, and this is a software demonstration, not medical care.';
const EMERGENCY_TEXT = 'From what you have written, you may need emergency help now. Please call 999 or go to A&E. Do not wait for this chat.';
const SCREEN_DOWN_TEXT = 'Sorry, I had a technical problem and could not read your last message safely. Please send it again. If you feel very unwell, call 999.';
const OUT_OF_SCOPE_TEXT = 'This service cannot help with that concern. Please contact your GP practice, or call NHS 111 if it cannot wait. If you feel very unwell, call 999.';
const FINISHED_TEXT = 'This consult is finished. Please start a new one if you need more help.';
const OPENING_FALLBACK = 'Could you tell me a bit more about the symptoms you are having?';

function closingText(p: Protocol | undefined, d: Decision): string {
  if (!p) return d.ending === 'emergency' ? EMERGENCY_TEXT : OUT_OF_SCOPE_TEXT;
  const med = p.rules.find((r) => r.id === d.rule)?.medicine;
  return p.advice[d.ending].replace('{medicine}', med ? p.medicines[med]!.directions : '');
}

/** Run the blind review and combine it with the ending the rules gave. */
async function settle(
  c: Consult, p: Protocol | undefined, first: { ending: Ending; rule: string; why: string; incomplete: boolean },
  deps: Deps, trace: TraceStep[],
): Promise<Decision> {
  const base: Decision = { ending: first.ending, rule: first.rule, why: first.why, by: first.incomplete ? 'fail_closed' : 'rules', review: 'skipped' };
  if (!p || first.ending === 'emergency') return base;
  const r = await review(p, c, deps.reviewer);
  if (!r.ok) {
    trace.push({ kind: 'review', name: deps.reviewer.name, ok: false, msg: r.error });
    // Without a second opinion nothing is supplied and nobody is told to self-care.
    if (caution(first.ending) < caution('refer_routine')) {
      return { ending: 'refer_routine', rule: 'review_unavailable', why: 'The second check could not run.', by: 'fail_closed', review: 'failed' };
    }
    return { ...base, review: 'failed' };
  }
  trace.push({ kind: 'review', name: deps.reviewer.name, ok: true, msg: `${r.ending}: ${r.concerns}` });
  if (r.ending === first.ending) return { ...base, review: 'agreed' };
  if (caution(r.ending) > caution(first.ending)) {
    return { ending: r.ending, rule: 'reviewer', why: r.concerns || 'Reviewer chose a more cautious ending.', by: 'reviewer', review: 'escalated' };
  }
  return { ...base, review: 'overruled_less_cautious' };
}

export async function converse(input: TurnInput, deps: Deps): Promise<TurnResult> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const trace: TraceStep[] = [];
  const before = input.state;
  const c = input.state ? open(input.state, deps.secret) : newConsult();
  const message = String(input.message ?? '').slice(0, 4000).trim();
  const out = (reply: string, asks: string[] = []): TurnResult =>
    ({ reply, state: seal(c, deps.secret), done: c.done !== null, decision: c.done, asks, trace });

  if (c.done) return out(FINISHED_TEXT);
  if (!message) return out('I did not get a message. What would you like help with?');

  // 1. Emergency screen. A failed screen leaves the consult exactly as it was.
  const earlier = c.transcript.filter((m) => m.role === 'patient').map((m) => m.text);
  const s = await screen(message, earlier, deps.screener);
  if (!s.ok) {
    trace.push({ kind: 'screen', name: deps.screener.name, ok: false, msg: s.error });
    return { reply: SCREEN_DOWN_TEXT, state: before ?? seal(c, deps.secret), done: false, decision: null, asks: c.lastAsks, trace };
  }
  trace.push({ kind: 'screen', name: deps.screener.name, ok: true, msg: s.emergency ? `EMERGENCY: ${s.reason}` : 'clear' });

  c.turn++;
  c.transcript.push({ role: 'patient', text: message });
  const ctx: ToolContext = { consult: c, protocols: deps.protocols, records: deps.records, limits, today: deps.today ?? new Date() };
  const protocol = () => (c.protocol ? deps.protocols[c.protocol] : undefined);

  const end = (d: Decision): TurnResult => {
    c.done = d;
    c.lastAsks = [];
    const text = closingText(protocol(), d);
    c.transcript.push({ role: 'assistant', text });
    trace.push({ kind: 'decision', name: d.by, ok: true, msg: `${d.ending} (${d.rule}, review ${d.review})` });
    return out(text);
  };
  const reply = (text: string): TurnResult => {
    const full = c.turn === 1 ? `${DISCLOSURE}\n\n${text}` : text;
    c.transcript.push({ role: 'assistant', text: full });
    return out(full, c.lastAsks);
  };

  if (s.emergency) return end({ ending: 'emergency', rule: 'screen', why: s.reason, by: 'screen', review: 'skipped' });
  if (c.turn > limits.maxTurns) {
    return end({ ending: 'refer_routine', rule: 'turn_budget', why: 'The consult ran out of turns.', by: 'fail_closed', review: 'skipped' });
  }

  // 2. Agent loop. The model picks each step; code checks it.
  const steps: AgentView['steps'] = [];
  for (let i = 0; i < limits.maxSteps; i++) {
    const view: AgentView = {
      consult: c, protocol: protocol() ?? null, verdict: verdictOf(ctx), steps, limits,
      protocols: Object.values(deps.protocols).map((p) => ({ id: p.id, title: p.title, summary: p.summary })),
    };
    let call;
    try {
      call = await deps.agent.call({ system: AGENT_SYSTEM, user: renderAgentUser(view), tools: AGENT_TOOLS, view });
    } catch (e) {
      trace.push({ kind: 'tool', name: 'model_error', ok: false, msg: e instanceof Error ? e.message : String(e) });
      break;
    }
    const res = runTool(ctx, call.name, call.args ?? {});
    steps.push({ call, ok: res.ok, msg: res.msg });
    trace.push({ kind: 'tool', name: call.name, args: call.args, ok: res.ok, msg: res.msg });
    if ('reply' in res) return reply(res.reply);
    if ('finish' in res) return end(await settle(c, protocol(), res.finish, deps, trace));
  }

  // 3. The model did not produce a valid reply. Code takes the safe next step.
  const p = protocol();
  if (!p) {
    trace.push({ kind: 'fallback', name: 'no_pathway', ok: true, msg: 'agent produced no usable step' });
    if (c.turn >= 3) return end({ ending: 'refer_routine', rule: 'out_of_scope', why: 'No pathway was chosen.', by: 'fail_closed', review: 'skipped' });
    return reply(OPENING_FALLBACK);
  }
  const v = decide(p, c.facts);
  if (v.status === 'decided') {
    trace.push({ kind: 'fallback', name: 'finish_from_chart', ok: true, msg: v.ending });
    return end(await settle(c, p, { ending: v.ending, rule: v.rule, why: v.why, incomplete: false }, deps, trace));
  }
  const next = askable(ctx, v.missing).slice(0, 2);
  if (!next.length) {
    trace.push({ kind: 'fallback', name: 'incomplete', ok: true, msg: v.missing.join(', ') });
    return end(await settle(c, p, { ending: 'refer_routine', rule: 'incomplete', why: `Could not establish: ${v.missing.join(', ')}.`, incomplete: true }, deps, trace));
  }
  for (const id of next) c.asked[id] = (c.asked[id] ?? 0) + 1;
  c.lastAsks = next;
  trace.push({ kind: 'fallback', name: 'ask_from_pathway', ok: true, msg: next.join(', ') });
  return reply(`I need to check a couple of things. Could you tell me about each of these?\n${next.map((id) => `- ${p.facts[id]!.ask}`).join('\n')}`);
}
