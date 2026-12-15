// A protocol is a data file: the facts a consult may chart, and rules that each
// name the ending they prove. `decide` is the only place an ending is derived.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evalCond, factsIn, type Cond, type Defs } from './logic.ts';
import { ENDINGS, caution, type Ending, type Fact } from './types.ts';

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
}

export interface Rule {
  id: string;
  ending: Ending;
  when: Cond;
  why: string;
  /** For a supply rule: which medicine it supplies. */
  medicine?: string;
}

export interface Medicine { name: string; aliases: string[]; directions: string }

export interface Protocol {
  id: string;
  title: string;
  summary: string;
  source: { name: string; url: string; licence: string; adaptations: string[] };
  facts: Record<string, FactDef>;
  defs?: Defs;
  rules: Rule[];
  medicines: Record<string, Medicine>;
  advice: Record<Ending, string>;
}

export type Verdict =
  | { status: 'decided'; ending: Ending; rule: string; why: string }
  | { status: 'needs_more'; missing: string[]; leaning: Ending | null };

export function validateProtocol(p: Protocol): void {
  const fail = (m: string): never => {
    throw new Error(`protocol ${p.id}: ${m}`);
  };
  for (const [id, f] of Object.entries(p.facts)) {
    if (f.type === 'enum' && !f.values?.length) fail(`enum fact ${id} has no values`);
    if (!f.ask) fail(`fact ${id} has no ask hint`);
  }
  const ruleIds = new Set<string>();
  for (const r of p.rules) {
    if (ruleIds.has(r.id)) fail(`duplicate rule ${r.id}`);
    ruleIds.add(r.id);
    if (!ENDINGS.includes(r.ending)) fail(`rule ${r.id} has unknown ending ${r.ending}`);
    for (const f of factsIn(r.when, p.defs)) if (!p.facts[f]) fail(`rule ${r.id} uses unknown fact ${f}`);
    if ((r.ending === 'supply') !== Boolean(r.medicine)) fail(`rule ${r.id}: a medicine belongs on supply rules and only there`);
    if (r.medicine && !p.medicines[r.medicine]) fail(`rule ${r.id} names unknown medicine ${r.medicine}`);
  }
  for (const e of ENDINGS) if (!p.advice[e]) fail(`no advice text for ${e}`);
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
 * Derive the ending the chart supports.
 * - A proven emergency ends the consult at once.
 * - Otherwise the most cautious proven rule wins, but only after every rule
 *   that could prove something more cautious has been settled.
 * - If nothing is proven and nothing is open, refer (fail closed).
 */
function evalAll(p: Protocol, facts: Record<string, Fact>) {
  const get = (id: string) => facts[id]?.value ?? null;
  return p.rules.map((r) => ({ r, ...evalCond(r.when, get, p.defs) }));
}

export function decide(p: Protocol, facts: Record<string, Fact>): Verdict {
  const evald = evalAll(p, facts);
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
