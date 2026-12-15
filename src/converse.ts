// One patient message in, one reply out. Order inside a turn:
//   1. open the signed chart (the only state there is)
//   2. emergency screen; an open safety question is dealt with before anything else
//   3. agent loop: the model picks each step through tools, code checks each one
//   4. if the agent finishes: blind review, follow-up or final gate (settle.ts)
//   5. the closing message is written by code; the chart is signed again
import { chartVerdict, factDef, own, type Protocol } from './protocol.ts';
import { AGENT_SYSTEM, renderAgentUser, type AgentView } from './prompt.ts';
import type { RecordStore } from './records.ts';
import { toEnglish } from './language.ts';
import { screen } from './screen.ts';
import { settle } from './settle.ts';
import { newConsult, open, seal } from './state.ts';
import { DEFAULT_LIMITS, askable, runTool, toolsFor, verdictOf, type Finish, type Limits, type ToolContext } from './tools.ts';
import type { Consult, Decision, Model, TraceStep } from './types.ts';

export interface Deps {
  protocols: Record<string, Protocol>;
  records: RecordStore;
  agent: Model;
  screener: Model;
  /** Second check on answers that clear a risk. */
  checker: Model;
  /** Claim check on mid-consult replies. */
  claims: Model;
  /** Renders non-English messages into English for the phrase floor. */
  translator: Model;
  reviewer: Model;
  secret: string;
  limits?: Partial<Limits>;
  today?: Date;
  /** Pathway notes shown to the agent for the active pathway. */
  notes?: (protocolId: string) => string | undefined;
}

export interface TurnInput {
  state?: string;
  message: string;
  /** Caller's id for this conversation. A chart made in one conversation is refused in another. */
  conversation?: string;
}

export interface TurnResult {
  reply: string;
  state: string;
  done: boolean;
  decision: Decision | null;
  /** Fact ids the reply asks about (empty when the consult is done). */
  asks: string[];
  /** True when the reply is a safety question from the emergency screen. */
  safetyQuestion: boolean;
  trace: TraceStep[];
}

export const DISCLOSURE = 'I am an automated assistant that follows published pharmacy pathways. I am not a clinician, and this is a software demonstration, not medical care.';
export const TEXT = {
  emergency: 'From what you have written, you may need emergency help now. Please call 999 or go to A&E. Do not wait for this chat.',
  safetyUnanswered: 'I could not rule out something serious from your messages, so please do not wait for this chat. Call NHS 111 now, or 999 if you feel very unwell.',
  handoff: 'I am passing this to a pharmacist, who will read what you have told me and take it from here, so you will not need to repeat yourself. If you start to feel much worse while you wait, call NHS 111, or 999 in an emergency.',
  screenDown: 'Sorry, I had a technical problem and could not read your last message safely. Please send it again. If you feel very unwell, call 999.',
  outOfScope: 'This service cannot help with that concern. Please contact your GP practice, or call NHS 111 if it cannot wait. If you feel very unwell, call 999.',
  finished: 'This consult is finished. Please start a new one if you need more help.',
  openingFallback: 'Could you tell me a bit more about the symptoms you are having?',
};

function closingText(p: Protocol | undefined, d: Decision): string {
  if (d.rule === 'safety_question_unanswered') return TEXT.safetyUnanswered;
  if (d.ending === 'handoff') return TEXT.handoff;
  if (!p) return d.ending === 'emergency' ? TEXT.emergency : TEXT.outOfScope;
  return p.advice[d.ending].replace('{medicine}', d.medicine ? p.medicines[d.medicine]!.directions : '');
}

const bullets = (p: Protocol, ids: string[]): string => ids.map((id) => `- ${factDef(p, id)!.ask}`).join('\n');

export async function converse(input: TurnInput, deps: Deps): Promise<TurnResult> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const trace: TraceStep[] = [];
  const before = input.state;
  const bind = input.conversation ?? null;
  const c: Consult = input.state ? open(input.state, deps.secret, bind) : newConsult(bind);
  const message = String(input.message ?? '').slice(0, 4000).trim();
  const out = (reply: string, asks: string[] = [], safetyQuestion = false): TurnResult =>
    ({ reply, state: seal(c, deps.secret), done: c.done !== null, decision: c.done, asks, safetyQuestion, trace });

  if (c.done) return out(TEXT.finished);
  if (!message) return out('I did not get a message. What would you like help with?', c.lastAsks);

  // 1. Emergency screen. A failed screen leaves the consult exactly as it was.
  const earlier = c.transcript.filter((m) => m.role === 'patient').map((m) => m.text);
  const english = await toEnglish(message, deps.translator);
  const s = await screen(message, earlier, deps.screener, c.safety?.question ?? null, english);
  if (!s.ok) {
    trace.push({ kind: 'screen', name: deps.screener.name, ok: false, msg: s.error });
    return { reply: TEXT.screenDown, state: before ?? seal(c, deps.secret), done: false, decision: null, asks: c.lastAsks, safetyQuestion: false, trace };
  }
  trace.push({
    kind: 'screen', name: deps.screener.name, ok: true,
    msg: s.emergency ? `EMERGENCY: ${s.reason}` : [s.open ? `open question ${s.open}` : '', s.question ? `asks: ${s.question}` : ''].filter(Boolean).join('; ') || 'clear',
  });

  c.turn++;
  c.transcript.push({ role: 'patient', text: message });
  const protocol = () => (c.protocol ? own(deps.protocols, c.protocol) : undefined);

  const end = (d: Decision): TurnResult => {
    c.done = d;
    c.lastAsks = [];
    c.safety = null;
    const text = closingText(protocol(), d);
    c.transcript.push({ role: 'assistant', text });
    trace.push({ kind: 'decision', name: d.by, ok: true, msg: `${d.ending} (${d.rule}, review ${d.review})` });
    return out(text);
  };
  const failClosed = (rule: string, why: string): TurnResult =>
    end({ ending: 'handoff', rule, why, medicine: null, by: 'fail_closed', review: 'skipped' });
  const reply = (text: string, safetyQuestion = false): TurnResult => {
    const full = c.turn === 1 ? `${DISCLOSURE}\n\n${text}` : text;
    c.transcript.push({ role: 'assistant', text: full });
    return out(full, c.lastAsks, safetyQuestion);
  };
  const urgent = (rule: string, why: string): TurnResult =>
    end({ ending: 'emergency', rule, why, medicine: null, by: 'screen', review: 'skipped' });

  if (s.emergency) return urgent('screen', s.reason);

  // 2. Safety question. It lives in the signed chart, so it cannot be lost between
  //    turns or dropped from a reply. It stays open until the patient answers it.
  if (c.safety && s.open === 'clear') c.safety = null;
  if (c.safety && c.safety.asks >= limits.maxSafetyAsks) return urgent('safety_question_unanswered', `No answer to: ${c.safety.question}`);
  if (!c.safety && s.question) {
    if (c.safetyCount >= limits.maxSafetyQuestions) return failClosed('too_many_safety_questions', 'The screen kept raising safety questions.');
    c.safety = { question: s.question, asks: 0 };
    c.safetyCount++;
  }
  if (c.turn > limits.maxTurns) return failClosed('turn_budget', 'The consult ran out of turns.');

  // 3. Agent loop. The model picks each step; code checks it.
  const ctx: ToolContext = {
    consult: c, protocols: deps.protocols, records: deps.records, limits, today: deps.today ?? new Date(),
    checker: deps.checker, claims: deps.claims, mode: c.safety ? 'chart_only' : 'normal', trace,
  };
  /** Ends the consult, or sends the reviewer's open items back to the patient. */
  const finishWith = async (first: Finish): Promise<TurnResult> => {
    const p = protocol();
    const r = await settle(c, p, first, deps, limits, trace);
    if ('decision' in r) return end(r.decision);
    // Follow-up: every item the reviewer could not settle is asked again, once, in one message
    // written by code. The agent may ask a still-unanswered item one more time after that.
    for (const id of r.followUp) {
      delete c.facts[id];
      c.asked[id] = Math.max(1, limits.maxAsksPerFact - 1);
      c.askedAt[id] = c.turn;
    }
    c.followUps++;
    c.lastAsks = r.followUp;
    trace.push({ kind: 'fallback', name: 'review_follow_up', ok: true, msg: r.followUp.join(', ') });
    return reply(`Thank you. Before I finish I need to double-check ${r.followUp.length === 1 ? 'one thing' : 'a few things'}. Could you tell me again, in your own words:\n${bullets(p!, r.followUp)}`);
  };

  const steps: AgentView['steps'] = [];
  for (let i = 0; i < limits.maxSteps; i++) {
    ctx.notes = c.protocol ? deps.notes?.(c.protocol) : undefined;
    const view: AgentView = {
      consult: c, protocol: protocol() ?? null, verdict: verdictOf(ctx), steps, limits, mode: ctx.mode,
      protocols: Object.values(deps.protocols).map((p) => ({ id: p.id, title: p.title, summary: p.summary })),
      notes: ctx.notes,
    };
    let call;
    try {
      call = await deps.agent.call({ system: AGENT_SYSTEM, user: renderAgentUser(view), tools: toolsFor(ctx.mode), role: 'agent', view });
    } catch (e) {
      trace.push({ kind: 'tool', name: 'model_error', ok: false, msg: e instanceof Error ? e.message : String(e) });
      break;
    }
    const res = await runTool(ctx, call.name, call.args ?? {});
    steps.push({ call, ok: res.ok, msg: res.msg });
    trace.push({ kind: 'tool', name: call.name, args: call.args, ok: res.ok, msg: res.msg });
    if ('reply' in res) return reply(res.reply);
    if ('finish' in res) return finishWith(res.finish);
    if ('hold' in res) break;
  }

  // The safety question goes out whatever the agent did: first, alone, and worded by the screen.
  if (c.safety) {
    c.safety.asks++;
    c.lastAsks = [];
    return reply(c.safety.question, true);
  }

  // 4. The model did not produce a valid reply. Code takes the safe next step.
  const p = protocol();
  if (!p) {
    trace.push({ kind: 'fallback', name: 'no_pathway', ok: true, msg: 'agent produced no usable step' });
    if (c.turn >= 3) return end({ ending: 'refer_routine', rule: 'out_of_scope', why: 'No pathway was chosen.', medicine: null, by: 'fail_closed', review: 'skipped' });
    return reply(TEXT.openingFallback);
  }
  const v = chartVerdict(p, c.facts);
  if (v.status === 'decided') {
    trace.push({ kind: 'fallback', name: 'finish_from_chart', ok: true, msg: v.ending });
    return finishWith({ ending: v.ending, rule: v.rule, why: v.why, incomplete: false });
  }
  const next = askable(ctx, v.missing).slice(0, 2);
  if (!next.length) {
    trace.push({ kind: 'fallback', name: 'incomplete', ok: true, msg: v.missing.join(', ') });
    return failClosed('incomplete', `Could not establish: ${v.missing.join(', ')}.`);
  }
  for (const id of next) {
    c.asked[id] = (c.asked[id] ?? 0) + 1;
    c.askedAt[id] = c.turn;
  }
  c.lastAsks = next;
  trace.push({ kind: 'fallback', name: 'ask_from_pathway', ok: true, msg: next.join(', ') });
  return reply(`I need to check a couple of things. Could you tell me about each of these?\n${bullets(p, next)}`);
}
