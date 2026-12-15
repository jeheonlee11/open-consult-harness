// The tools the agent model may call. Each call is checked by code and either
// changes the chart or is refused with a reason the model can act on.
import { quoteTurn, replyProblems, wordCount, norm } from './checks.ts';
import { pathwayText, statements, unsupportedClaims } from './claims.ts';
import { chartVerdict, factDef, own, type FactDef, type Protocol, type Verdict } from './protocol.ts';
import { factsFromRecord, type RecordStore } from './records.ts';
import { ENDINGS, type Consult, type Ending, type FactValue, type Model, type ToolSpec, type TraceStep } from './types.ts';
import { verifyValues } from './verify.ts';

export interface Limits {
  /** Runaway stop on model steps for one patient message. */
  maxSteps: number;
  /** Runaway stop on patient messages. */
  maxTurns: number;
  maxFactsPerMessage: number;
  maxAsksPerFact: number;
  maxRecordLookups: number;
  /** How many times one safety question is put before the consult ends as urgent. */
  maxSafetyAsks: number;
  maxSafetyQuestions: number;
  /** How many times the reviewer may send items back to be asked again. */
  maxFollowUps: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxSteps: 8, maxTurns: 14, maxFactsPerMessage: 4, maxAsksPerFact: 2, maxRecordLookups: 2,
  maxSafetyAsks: 2, maxSafetyQuestions: 3, maxFollowUps: 2,
};

export interface ToolContext {
  consult: Consult;
  protocols: Record<string, Protocol>;
  records: RecordStore;
  limits: Limits;
  today: Date;
  /** Model for the second check on risk-clearing answers. */
  checker: Model;
  /** Model for the claim check on mid-consult replies. */
  claims: Model;
  /** Pathway notes for the active pathway, the text a reply's statements are checked against. */
  notes?: string;
  /** `chart_only` while a safety question is open: the agent may chart, but code sends the message. */
  mode: 'normal' | 'chart_only';
  trace: TraceStep[];
}

export interface Finish { ending: Ending; rule: string; why: string; incomplete: boolean }

export type ToolOutcome =
  | { ok: boolean; msg: string }
  | { ok: true; msg: string; reply: string }
  | { ok: true; msg: string; hold: true }
  | { ok: true; msg: string; finish: Finish };

const TOOLS: ToolSpec[] = [
  {
    name: 'choose_protocol',
    description: 'Pick the pathway that fits the patient\'s main concern. Needed before charting pathway facts.',
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
  },
  {
    name: 'lookup_record',
    description: 'Look up the patient\'s record. Needs their full name, date of birth, and their agreement charted as records_consent.',
    schema: { type: 'object', required: ['name', 'dob'], properties: { name: { type: 'string' }, dob: { type: 'string', description: 'YYYY-MM-DD' } } },
  },
  {
    name: 'record_facts',
    description: 'Chart facts the patient has stated. Each needs a quote copied exactly from a patient message.',
    schema: {
      type: 'object', required: ['facts'],
      properties: { facts: { type: 'array', items: { type: 'object', required: ['id', 'value', 'quote'], properties: { id: { type: 'string' }, value: { type: 'string', description: 'For a yes/no fact: "true" or "false". For a number: the number. Otherwise one of the fact\'s listed values.' }, quote: { type: 'string' } } } } },
    },
  },
  {
    name: 'say',
    description: 'Send one message to the patient and end your turn. List in `asks` every fact id the message asks about.',
    schema: { type: 'object', required: ['text', 'asks'], properties: { text: { type: 'string' }, asks: { type: 'array', items: { type: 'string' } } } },
  },
  {
    name: 'finish',
    description: 'End the consult with an ending. Code checks it against the chart and the pathway.',
    schema: { type: 'object', required: ['ending', 'reason'], properties: { ending: { type: 'string', enum: [...ENDINGS] }, reason: { type: 'string' } } },
  },
  {
    name: 'hold',
    description: 'Only while a safety question is open: end your turn without a message. Code sends the safety question.',
    // Some providers reject a tool with no parameters at all, so it has one optional field.
    schema: { type: 'object', properties: { note: { type: 'string' } } },
  },
];

export const AGENT_TOOLS = TOOLS.filter((t) => t.name !== 'hold');
const CHART_ONLY = ['choose_protocol', 'lookup_record', 'record_facts', 'hold'];
export const toolsFor = (mode: ToolContext['mode']): ToolSpec[] =>
  mode === 'chart_only' ? TOOLS.filter((t) => CHART_ONLY.includes(t.name)) : AGENT_TOOLS;

const protocolOf = (ctx: ToolContext): Protocol | undefined =>
  ctx.consult.protocol ? own(ctx.protocols, ctx.consult.protocol) : undefined;

export const verdictOf = (ctx: ToolContext): Verdict | null => {
  const p = protocolOf(ctx);
  return p ? chartVerdict(p, ctx.consult.facts) : null;
};

/** Missing facts that can still be asked. */
export const askable = (ctx: ToolContext, missing: string[]): string[] =>
  missing.filter((id) => (ctx.consult.asked[id] ?? 0) < ctx.limits.maxAsksPerFact);

/** Values arrive as text over the wire ("true", "34"); a native boolean or number is accepted too. */
function coerce(def: FactDef, value: unknown): FactValue | undefined {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : null;
  if (def.type === 'bool') {
    if (typeof value === 'boolean') return value;
    return text === 'true' || text === 'yes' ? true : text === 'false' || text === 'no' ? false : undefined;
  }
  if (def.type === 'number') {
    const n = typeof value === 'number' ? value : text && /^\d{1,3}(\.\d+)?$/.test(text) ? Number(text) : NaN;
    return Number.isFinite(n) && n >= 0 && n < 130 ? n : undefined;
  }
  return typeof value === 'string' && def.values!.includes(value) ? value : undefined;
}

function chooseProtocol(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const id = String(args.id ?? '');
  const next = own(ctx.protocols, id);
  if (!next) return { ok: false, msg: `No pathway "${id.slice(0, 40)}". Available: ${Object.keys(ctx.protocols).join(', ')}.` };
  const c = ctx.consult;
  if (c.protocol === id) return { ok: true, msg: `Already on ${id}.` };
  // Facts carry over only where the new pathway defines the same fact.
  c.facts = Object.fromEntries(Object.entries(c.facts).filter(([f]) => factDef(next, f)));
  c.protocol = id;
  c.lastAsks = c.lastAsks.filter((f) => factDef(next, f));
  return { ok: true, msg: `Pathway set to ${id}.` };
}

function lookupRecord(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const c = ctx.consult;
  const p = protocolOf(ctx);
  if (!p) return { ok: false, msg: 'Choose a pathway first.' };
  if (c.facts.records_consent?.value !== true) {
    return { ok: false, msg: 'The patient has not agreed to a record check. Ask them, chart records_consent with their words, then look it up.' };
  }
  if (c.recordLookups >= ctx.limits.maxRecordLookups) return { ok: false, msg: 'No more record lookups in this consult. Continue with what the patient tells you.' };
  const name = String(args.name ?? '');
  const dob = String(args.dob ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return { ok: false, msg: 'dob must be YYYY-MM-DD.' };
  const said = ` ${norm(c.transcript.filter((m) => m.role === 'patient').map((m) => m.text).join(' '))} `;
  if (!norm(name) || !norm(name).split(' ').every((w) => said.includes(` ${w} `))) {
    return { ok: false, msg: 'Use the name exactly as the patient gave it.' };
  }
  c.recordLookups++;
  const hits = ctx.records.find(name, dob);
  if (hits.length === 0) return { ok: true, msg: 'No record found. Continue with what the patient tells you.' };
  if (hits.length > 1) return { ok: true, msg: 'More than one record matches, so none is used. Continue with what the patient tells you.' };
  const found = factsFromRecord(hits[0]!, p, c.turn, ctx.today);
  for (const [id, f] of Object.entries(found)) {
    const said = c.facts[id]?.source === 'patient' ? c.facts[id]!.value : undefined;
    if (p.facts[id]!.record === 'age' && typeof said === 'number' && Math.abs(said - (f.value as number)) > 1) {
      return { ok: true, msg: 'The record does not match the age the patient gave, so it is not used.' };
    }
  }
  const added: string[] = [];
  for (const [id, f] of Object.entries(found)) {
    if (c.facts[id]?.source === 'patient' && typeof f.value !== 'boolean') continue; // the patient's own age stands
    c.facts[id] = f;
    added.push(`${id}=${String(f.value)}`);
  }
  c.recordId = hits[0]!.entry.find((e) => e.resource.resourceType === 'Patient')?.resource.id ?? 'unknown';
  return { ok: true, msg: `Record found. Charted from record: ${added.join(', ') || 'nothing relevant'}. A record never proves something is absent, so still ask.` };
}

async function recordFacts(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  const c = ctx.consult;
  const p = protocolOf(ctx);
  const items = Array.isArray(args.facts) ? (args.facts as Record<string, unknown>[]) : [];
  if (!items.length) return { ok: false, msg: 'No facts given.' };
  const pending: { id: string; def: FactDef; value: FactValue; quote: string; turn: number }[] = [];
  const refused: string[] = [];
  for (const it of items) {
    const id = String(it?.id ?? '');
    const def = factDef(p, id);
    if (!def) { refused.push(`${id.slice(0, 40)}: ${p ? 'not a fact in this pathway' : 'choose a pathway first'}`); continue; }
    const value = coerce(def, it.value);
    if (value === undefined) { refused.push(`${id}: value must be ${def.type === 'enum' ? `one of ${def.values!.join('/')}` : def.type}`); continue; }
    const quote = String(it.quote ?? '');
    const turn = quoteTurn(quote, c);
    if (!turn) { refused.push(`${id}: quote is not in any patient message`); continue; }
    if (wordCount(quote) < 3 && !c.lastAsks.includes(id)) {
      refused.push(`${id}: a short quote only supports a fact asked in your last message`); continue;
    }
    if (id === 'closing_check' && !(c.askedAt[id] && turn > c.askedAt[id]!)) {
      refused.push(`${id}: it counts only from a message the patient wrote after you asked it`); continue;
    }
    const old = c.facts[id];
    if (old?.source === 'record' && old.value === true && value === false) {
      refused.push(`${id}: the record says yes, and a record entry is not cleared by the patient saying no`); continue;
    }
    pending.push({ id, def, value, quote, turn });
  }

  // Answers that clear a risk are read a second time by a separate model.
  const risky = pending.filter((x) => x.def.verify !== undefined && x.value === x.def.verify);
  let confirmed = new Set<string>();
  if (risky.length) {
    const patient = c.transcript.filter((m) => m.role === 'patient');
    const res = await verifyValues(ctx.checker, risky.map((x) => ({ id: x.id, ask: x.def.ask, value: x.value, quote: x.quote, message: patient[x.turn - 1]!.text })));
    confirmed = res.confirmed;
    ctx.trace.push({ kind: 'check', name: ctx.checker.name, ok: res.error === null, msg: res.error ?? risky.map((x) => `${x.id}:${confirmed.has(x.id) ? 'confirmed' : 'not confirmed'}`).join(', ') });
  }
  const accepted: string[] = [];
  for (const x of pending) {
    if (risky.includes(x) && !confirmed.has(x.id)) {
      refused.push(`${x.id}: a second check could not confirm the patient's words mean this. Ask again in plainer words`); continue;
    }
    c.facts[x.id] = { value: x.value, source: 'patient', quote: x.quote, turn: x.turn };
    accepted.push(x.id);
  }
  const msg = [accepted.length ? `Charted: ${accepted.join(', ')}.` : '', refused.length ? `Refused: ${refused.join('; ')}.` : ''].filter(Boolean).join(' ');
  return { ok: accepted.length > 0, msg };
}

async function say(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  const c = ctx.consult;
  const p = protocolOf(ctx);
  const text = String(args.text ?? '');
  const asks = [...new Set(Array.isArray(args.asks) ? (args.asks as unknown[]).map(String) : [])];
  // A medicine may be named only where the pathway's own question names it (an allergy or past-use question).
  const hints = ` ${norm(asks.map((id) => factDef(p, id)?.ask ?? '').join(' '))} `;
  const meds = Object.values(ctx.protocols)
    .flatMap((x) => Object.values(x.medicines).flatMap((m) => [m.name, ...m.aliases]))
    .filter((m) => !hints.includes(` ${norm(m)} `));
  const problems = replyProblems(text, meds);
  if (asks.length > ctx.limits.maxFactsPerMessage) problems.push(`asks about ${asks.length} facts; the limit per message is ${ctx.limits.maxFactsPerMessage}`);
  const v = verdictOf(ctx);
  for (const id of asks) {
    if (!factDef(p, id)) problems.push(`${id.slice(0, 40)}: not a fact in this pathway`);
    else if (id === 'wants_person') problems.push('wants_person: never ask this; chart it only when the patient brings it up');
    else if (c.facts[id]) problems.push(`${id}: already charted, do not ask again`);
    else if ((c.asked[id] ?? 0) >= ctx.limits.maxAsksPerFact) problems.push(`${id}: already asked ${ctx.limits.maxAsksPerFact} times, treat it as unanswered`);
    else if (id === 'closing_check' && !(asks.length === 1 && v?.status === 'needs_more' && v.missing.length === 1 && v.missing[0] === id)) {
      problems.push('closing_check: the closing question goes last and by itself, once nothing else is unknown');
    }
  }
  if (problems.length) return { ok: false, msg: `Message not sent: ${problems.join('; ')}.` };
  // Statements (not questions) are compared with the pathway text before they go out.
  if (statements(text).length) {
    const res = await unsupportedClaims(ctx.claims, text, pathwayText(p, ctx.notes, Object.values(ctx.protocols)));
    ctx.trace.push({ kind: 'check', name: ctx.claims.name, ok: res.ok && res.unsupported.length === 0, msg: res.ok ? (res.unsupported.length ? `not in the pathway: ${res.unsupported.join(' | ')}` : 'claims supported') : res.error });
    if (!res.ok) return { ok: false, msg: 'Message not sent: the claim check could not run. Send only your questions, without statements.' };
    if (res.unsupported.length) {
      return { ok: false, msg: `Message not sent: the pathway does not say this: "${res.unsupported.join('" / "')}". Leave it out, or say that the pharmacist or the closing message will cover it.` };
    }
  }
  for (const id of asks) {
    c.asked[id] = (c.asked[id] ?? 0) + 1;
    c.askedAt[id] = c.turn;
  }
  c.lastAsks = asks;
  return { ok: true, msg: 'Sent.', reply: text.trim() };
}

function finish(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const c = ctx.consult;
  const ending = args.ending as Ending;
  if (!ENDINGS.includes(ending)) return { ok: false, msg: `ending must be one of ${ENDINGS.join(', ')}.` };
  const reason = String(args.reason ?? '');
  const v = verdictOf(ctx);
  if (!v) {
    // No pathway fits: nothing can be supplied and no self-care advice applies.
    if (ending === 'supply' || ending === 'self_care' || ending === 'emergency') return { ok: false, msg: 'Without a pathway you can only refer or hand off. Emergencies are caught by the screen.' };
    const asked = ending === 'handoff' && c.facts.wants_person?.value === true;
    return { ok: true, msg: 'Accepted.', finish: { ending, rule: asked ? 'patient_asked_for_person' : 'out_of_scope', why: reason || 'No pathway covers this concern.', incomplete: false } };
  }
  if (v.status === 'decided') {
    if (v.ending !== ending) return { ok: false, msg: `The chart supports ${v.ending} (rule ${v.rule}), not ${ending}.` };
    return { ok: true, msg: 'Accepted.', finish: { ending, rule: v.rule, why: v.why, incomplete: false } };
  }
  const left = askable(ctx, v.missing);
  const stuck = left.length < v.missing.length || c.turn >= ctx.limits.maxTurns;
  if (stuck && ending === 'handoff') {
    return { ok: true, msg: 'Accepted as an incomplete consult.', finish: { ending, rule: 'incomplete', why: `Could not establish: ${v.missing.join(', ')}.`, incomplete: true } };
  }
  return { ok: false, msg: `Not yet. Still unknown, most important first: ${v.missing.join(', ')}.${stuck ? ' Some of these can no longer be asked, so the only ending open is handoff.' : ''}` };
}

export async function runTool(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (ctx.mode === 'chart_only' && !CHART_ONLY.includes(name)) {
    return { ok: false, msg: 'A safety question is open. Chart what the patient said, then call hold. Code sends the safety question.' };
  }
  switch (name) {
    case 'choose_protocol': return chooseProtocol(ctx, args);
    case 'lookup_record': return lookupRecord(ctx, args);
    case 'record_facts': return recordFacts(ctx, args);
    case 'say': return say(ctx, args);
    case 'finish': return finish(ctx, args);
    case 'hold': return ctx.mode === 'chart_only' ? { ok: true, msg: 'Held.', hold: true } : { ok: false, msg: 'No safety question is open. Send a message with say, or finish.' };
    default: return { ok: false, msg: `Unknown tool "${name}".` };
  }
}
