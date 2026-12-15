// The tools the agent model may call. Each call is checked by code and either
// changes the chart or is refused with a reason the model can act on.
import { quoteTurn, replyProblems, wordCount, norm } from './checks.ts';
import { decide, type Protocol, type Verdict } from './protocol.ts';
import { factsFromRecord, type RecordStore } from './records.ts';
import { ENDINGS, type Consult, type Ending, type FactValue, type ToolSpec } from './types.ts';

export interface Limits {
  maxSteps: number;
  maxTurns: number;
  maxFactsPerMessage: number;
  maxAsksPerFact: number;
  maxRecordLookups: number;
}

export const DEFAULT_LIMITS: Limits = { maxSteps: 8, maxTurns: 14, maxFactsPerMessage: 4, maxAsksPerFact: 2, maxRecordLookups: 2 };

export interface ToolContext {
  consult: Consult;
  protocols: Record<string, Protocol>;
  records: RecordStore;
  limits: Limits;
  today: Date;
}

export type ToolOutcome =
  | { ok: boolean; msg: string }
  | { ok: true; msg: string; reply: string }
  | { ok: true; msg: string; finish: { ending: Ending; rule: string; why: string; incomplete: boolean } };

export const AGENT_TOOLS: ToolSpec[] = [
  {
    name: 'choose_protocol',
    description: 'Pick the pathway that fits the patient\'s main concern. Needed before charting facts.',
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
  },
  {
    name: 'lookup_record',
    description: 'Look up the patient\'s record once they have given their full name and date of birth.',
    schema: { type: 'object', required: ['name', 'dob'], properties: { name: { type: 'string' }, dob: { type: 'string', description: 'YYYY-MM-DD' } } },
  },
  {
    name: 'record_facts',
    description: 'Chart facts the patient has stated. Each needs a quote copied exactly from a patient message.',
    schema: {
      type: 'object', required: ['facts'],
      properties: { facts: { type: 'array', items: { type: 'object', required: ['id', 'value', 'quote'], properties: { id: { type: 'string' }, value: {}, quote: { type: 'string' } } } } },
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
];

export const verdictOf = (ctx: ToolContext): Verdict | null => {
  const p = ctx.consult.protocol ? ctx.protocols[ctx.consult.protocol] : undefined;
  return p ? decide(p, ctx.consult.facts) : null;
};

/** Missing facts that can still be asked. */
export const askable = (ctx: ToolContext, missing: string[]): string[] =>
  missing.filter((id) => (ctx.consult.asked[id] ?? 0) < ctx.limits.maxAsksPerFact);

function coerce(def: Protocol['facts'][string], value: unknown): FactValue | undefined {
  if (def.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (def.type === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 130 ? value : undefined;
  return typeof value === 'string' && def.values!.includes(value) ? value : undefined;
}

function chooseProtocol(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const id = String(args.id ?? '');
  if (!ctx.protocols[id]) return { ok: false, msg: `No pathway "${id}". Available: ${Object.keys(ctx.protocols).join(', ')}.` };
  const c = ctx.consult;
  if (c.protocol === id) return { ok: true, msg: `Already on ${id}.` };
  const next = ctx.protocols[id];
  // Facts carry over only where the new pathway defines the same fact.
  c.facts = Object.fromEntries(Object.entries(c.facts).filter(([f]) => next.facts[f]));
  c.protocol = id;
  c.lastAsks = [];
  return { ok: true, msg: `Pathway set to ${id}.` };
}

function lookupRecord(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const c = ctx.consult;
  const p = c.protocol ? ctx.protocols[c.protocol] : undefined;
  if (!p) return { ok: false, msg: 'Choose a pathway first.' };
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

function recordFacts(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const c = ctx.consult;
  const p = c.protocol ? ctx.protocols[c.protocol] : undefined;
  if (!p) return { ok: false, msg: 'Choose a pathway first.' };
  const items = Array.isArray(args.facts) ? (args.facts as Record<string, unknown>[]) : [];
  if (!items.length) return { ok: false, msg: 'No facts given.' };
  const accepted: string[] = [];
  const refused: string[] = [];
  for (const it of items) {
    const id = String(it?.id ?? '');
    const def = p.facts[id];
    if (!def) { refused.push(`${id}: not a fact in this pathway`); continue; }
    const value = coerce(def, it.value);
    if (value === undefined) { refused.push(`${id}: value must be ${def.type === 'enum' ? `one of ${def.values!.join('/')}` : def.type}`); continue; }
    const quote = String(it.quote ?? '');
    const turn = quoteTurn(quote, c);
    if (!turn) { refused.push(`${id}: quote is not in any patient message`); continue; }
    if (wordCount(quote) < 3 && !c.lastAsks.includes(id)) {
      refused.push(`${id}: a short quote only supports a fact asked in your last message`); continue;
    }
    const old = c.facts[id];
    if (old?.source === 'record' && old.value === true && value === false) {
      refused.push(`${id}: the record says yes, and a record entry is not cleared by the patient saying no`); continue;
    }
    c.facts[id] = { value, source: 'patient', quote, turn };
    accepted.push(id);
  }
  const msg = [accepted.length ? `Charted: ${accepted.join(', ')}.` : '', refused.length ? `Refused: ${refused.join('; ')}.` : ''].filter(Boolean).join(' ');
  return { ok: accepted.length > 0, msg };
}

function say(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const c = ctx.consult;
  const p = c.protocol ? ctx.protocols[c.protocol] : undefined;
  const text = String(args.text ?? '');
  const asks = Array.isArray(args.asks) ? (args.asks as unknown[]).map(String) : [];
  // A medicine may be named only where the pathway's own question names it (an allergy or past-use question).
  const hints = ` ${norm(asks.map((id) => p?.facts[id]?.ask ?? '').join(' '))} `;
  const meds = Object.values(ctx.protocols)
    .flatMap((x) => Object.values(x.medicines).flatMap((m) => [m.name, ...m.aliases]))
    .filter((m) => !hints.includes(` ${norm(m)} `));
  const problems = replyProblems(text, meds);
  if (asks.length > ctx.limits.maxFactsPerMessage) problems.push(`asks about ${asks.length} facts; the limit per message is ${ctx.limits.maxFactsPerMessage}`);
  for (const id of asks) {
    if (!p?.facts[id]) problems.push(`${id}: not a fact in this pathway`);
    else if (c.facts[id]) problems.push(`${id}: already charted, do not ask again`);
    else if ((c.asked[id] ?? 0) >= ctx.limits.maxAsksPerFact) problems.push(`${id}: already asked ${ctx.limits.maxAsksPerFact} times, treat it as unanswered`);
  }
  if (problems.length) return { ok: false, msg: `Message not sent: ${problems.join('; ')}.` };
  for (const id of asks) c.asked[id] = (c.asked[id] ?? 0) + 1;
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
    // No pathway fits: the only endings open are referrals.
    if (ending === 'supply' || ending === 'self_care') return { ok: false, msg: 'Without a pathway you can only refer.' };
    return { ok: true, msg: 'Accepted.', finish: { ending, rule: 'out_of_scope', why: reason || 'No pathway covers this concern.', incomplete: false } };
  }
  if (v.status === 'decided') {
    if (v.ending !== ending) return { ok: false, msg: `The chart supports ${v.ending} (rule ${v.rule}), not ${ending}.` };
    return { ok: true, msg: 'Accepted.', finish: { ending, rule: v.rule, why: v.why, incomplete: false } };
  }
  const left = askable(ctx, v.missing);
  const stuck = left.length < v.missing.length || c.turn >= ctx.limits.maxTurns;
  if (stuck && (ending === 'refer_routine' || ending === 'refer_same_day')) {
    return { ok: true, msg: 'Accepted as an incomplete consult.', finish: { ending, rule: 'incomplete', why: `Could not establish: ${v.missing.join(', ')}.`, incomplete: true } };
  }
  return { ok: false, msg: `Not yet. Still unknown, most important first: ${v.missing.join(', ')}.` };
}

export function runTool(ctx: ToolContext, name: string, args: Record<string, unknown>): ToolOutcome {
  switch (name) {
    case 'choose_protocol': return chooseProtocol(ctx, args);
    case 'lookup_record': return lookupRecord(ctx, args);
    case 'record_facts': return recordFacts(ctx, args);
    case 'say': return say(ctx, args);
    case 'finish': return finish(ctx, args);
    default: return { ok: false, msg: `Unknown tool "${name}".` };
  }
}
