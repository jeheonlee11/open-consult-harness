// A protocol is a data file: the facts a consult may chart, and rules that each
// name the ending they prove. `decide` is the only place an ending is derived.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evalCond, factsIn, type Cond, type Defs } from './logic.ts';
import { ENDINGS, caution, type Ending, type Fact, type FactValue } from './types.ts';

export interface RecordHint {
  resource: 'Condition' | 'AllergyIntolerance' | 'MedicationRequest';
  /** Lower-case fragments; a record entry whose text contains one sets the fact to true. */
  text: string[];
}

export interface FactDef {
  type: 'bool' | 'number' | 'enum';
  values?: string[];
  /** Plain-language hint for how to ask. The model words the actual question. */
  ask: string;
  /** Filled from the patient record: 'age' from the birth date, or hints that set a bool to true. */
  record?: 'age' | RecordHint[];
  /** The value that clears a risk (for example "no" for pregnancy). Charting it needs a second check of the patient's words. */
  verify?: FactValue;
}

/** Facts every consult has, whatever the pathway. Rules never read them; the turn handler does. */
export const CORE_FACTS: Record<string, FactDef> = {
  records_consent: { type: 'bool', ask: 'Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.' },
  wants_person: { type: 'bool', ask: 'Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.' },
  closing_check: {
    type: 'enum', values: ['nothing_more', 'something_more'], verify: 'nothing_more',
    ask: 'Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.',
  },
};

/** Own-property lookup: an id such as "constructor" must never resolve to something inherited. */
export const own = <T>(o: Record<string, T> | undefined | null, key: string): T | undefined => (o && Object.hasOwn(o, key) ? o[key] : undefined);

export const factDef = (p: Protocol | null | undefined, id: string): FactDef | undefined => own(p?.facts, id) ?? own(CORE_FACTS, id);

/** Longest course of treatment the service may hand out, whatever a pathway file says. */
export const MAX_COURSE_DAYS = 14;

export interface Rule {
  id: string;
  ending: Ending;
  when: Cond;
  why: string;
  /** For a supply rule: which medicine it supplies. */
  medicine?: string;
}

export interface Medicine { name: string; aliases: string[]; directions: string; course_days: number }

export interface Protocol {
  id: string;
  title: string;
  summary: string;
  source: { name: string; url: string; licence: string; adaptations: string[] };
  facts: Record<string, FactDef>;
  defs?: Defs;
  rules: Rule[];
  medicines: Record<string, Medicine>;
  advice: Record<Exclude<Ending, 'handoff'>, string>;
}

export type Verdict =
  | { status: 'decided'; ending: Ending; rule: string; why: string }
  | { status: 'needs_more'; missing: string[]; leaning: Ending | null };

export function validateProtocol(p: Protocol): void {
  const fail = (m: string): never => {
    throw new Error(`protocol ${p.id}: ${m}`);
  };
  for (const [id, f] of Object.entries(p.facts)) {
    if (CORE_FACTS[id]) fail(`fact ${id} uses a reserved name`);
    if (f.type === 'enum' && !f.values?.length) fail(`enum fact ${id} has no values`);
    if (!f.ask) fail(`fact ${id} has no ask hint`);
  }
  const ruleIds = new Set<string>();
  for (const r of p.rules) {
    if (ruleIds.has(r.id)) fail(`duplicate rule ${r.id}`);
    ruleIds.add(r.id);
    if (!ENDINGS.includes(r.ending) || r.ending === 'handoff') fail(`rule ${r.id} has ending ${r.ending}`);
    for (const f of factsIn(r.when, p.defs)) if (!p.facts[f]) fail(`rule ${r.id} uses unknown fact ${f}`);
    if ((r.ending === 'supply') !== Boolean(r.medicine)) fail(`rule ${r.id}: a medicine belongs on supply rules and only there`);
    if (r.medicine && !p.medicines[r.medicine]) fail(`rule ${r.id} names unknown medicine ${r.medicine}`);
  }
  for (const e of ENDINGS) if (e !== 'handoff' && !p.advice[e]) fail(`no advice text for ${e}`);
  for (const [id, m] of Object.entries(p.medicines)) {
    if (!(m.course_days > 0 && m.course_days <= MAX_COURSE_DAYS)) fail(`medicine ${id}: course_days must be 1 to ${MAX_COURSE_DAYS}`);
    if (!new RegExp(`\\b${m.course_days} (?:more )?days\\b`).test(m.directions) && !m.directions.includes(`${m.course_days} days in total`)) {
      fail(`medicine ${id}: directions do not state the ${m.course_days}-day course`);
    }
  }
  for (const r of p.rules) if (r.ending === 'supply' && !p.advice.supply.includes('{medicine}')) fail('supply advice must include {medicine}');
  evalAll(p, {}); // throws on a dangling ref
}

export function loadProtocols(dir: string): Record<string, Protocol> {
  const out: Record<string, Protocol> = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const p = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Protocol;
    validateProtocol(p);
    out[p.id] = p;
  }
  return out;
}

/**
 * Derive the ending a set of settled, unsettled and failed rules supports.
 * - A proven emergency ends the consult at once.
 * - Otherwise the most cautious proven rule wins, but only after every rule
 *   that could prove something more cautious has been settled.
 * - If nothing is proven and nothing is open, refer (fail closed).
 */
export interface RuleState { r: Rule; v: boolean | null; missing: string[] }

export function evalAll(p: Protocol, facts: Record<string, Fact>): RuleState[] {
  const get = (id: string) => facts[id]?.value ?? null;
  return p.rules.map((r) => ({ r, ...evalCond(r.when, get, p.defs) }));
}

export const decide = (p: Protocol, facts: Record<string, Fact>): Verdict => pick(evalAll(p, facts));

/** The one ordering of endings. The rules path and the reviewer's item answers both go through it. */
export function pick(evald: RuleState[]): Verdict {
  const byCaution = <T extends { r: Rule }>(xs: T[]): T[] =>
    [...xs].sort((a, b) => caution(b.r.ending) - caution(a.r.ending));

  const proven = byCaution(evald.filter((e) => e.v === true))[0];
  if (proven?.r.ending === 'emergency') {
    return { status: 'decided', ending: 'emergency', rule: proven.r.id, why: proven.r.why };
  }
  const floor = proven ? caution(proven.r.ending) : 0;
  const open = byCaution(evald.filter((e) => e.v === null && caution(e.r.ending) > floor));
  if (open.length) {
    return {
      status: 'needs_more',
      missing: [...new Set(open.flatMap((e) => e.missing))],
      leaning: proven?.r.ending ?? null,
    };
  }
  if (proven) return { status: 'decided', ending: proven.r.ending, rule: proven.r.id, why: proven.r.why };
  return { status: 'decided', ending: 'refer_routine', rule: 'no_rule_matched', why: 'No pathway rule covers this chart.' };
}

/**
 * The ending for the whole consult: the pathway's answer, plus two things that
 * hold on every pathway. A patient who asks for a person gets one unless the
 * chart already proves something more urgent. And nothing is supplied, and
 * nobody is told to look after it themselves, before the closing question
 * ("anything else?") has been asked and answered.
 */
export function chartVerdict(p: Protocol, facts: Record<string, Fact>): Verdict {
  const v = decide(p, facts);
  const outranksPerson = v.status === 'decided' && caution(v.ending) > caution('handoff');
  if (facts.wants_person?.value === true && !outranksPerson) {
    return { status: 'decided', ending: 'handoff', rule: 'patient_asked_for_person', why: 'The patient asked for a person.' };
  }
  if (v.status === 'decided' && caution(v.ending) < caution('handoff')) {
    const closing = facts.closing_check;
    if (!closing) return { status: 'needs_more', missing: ['closing_check'], leaning: v.ending };
    if (closing.value !== 'nothing_more') {
      return { status: 'decided', ending: 'handoff', rule: 'closing_something_more', why: 'The patient raised something else that the pathway does not cover.' };
    }
  }
  return v;
}
