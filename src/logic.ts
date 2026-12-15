// Three-valued conditions. A condition over the chart is true, false, or
// unknown (null) when a fact it needs has not been charted yet. Unknown never
// counts as "fine": callers must resolve it before a less cautious ending.
import type { FactValue } from './types.ts';

export type Tri = boolean | null;

export type Cond =
  | { fact: string; is: boolean | string }
  | { fact: string; lt: number }
  | { fact: string; gte: number }
  | { any: Cond[] }
  | { all: Cond[] }
  | { not: Cond }
  | { ref: string }
  /** Counts facts that are true; an item written "!fact" counts when that fact is false. */
  | { count: string[]; min?: number; max?: number };

export interface Evaluated {
  v: Tri;
  /** Facts whose absence keeps the condition from being settled. */
  missing: string[];
}

type Get = (fact: string) => FactValue | null;
/** Named conditions a pathway defines once and reuses by `ref`. */
export type Defs = Record<string, Cond>;

const uniq = (xs: string[]): string[] => [...new Set(xs)];

export function evalCond(c: Cond, get: Get, defs: Defs = {}): Evaluated {
  if ('ref' in c) {
    const d = defs[c.ref];
    if (!d) throw new Error(`unknown condition "${c.ref}"`);
    return evalCond(d, get, defs);
  }
  if ('any' in c || 'all' in c) {
    const isAny = 'any' in c;
    const parts = (isAny ? c.any : c.all).map((p) => evalCond(p, get, defs));
    // `any` is settled by one true, `all` by one false.
    if (parts.some((p) => p.v === isAny)) return { v: isAny, missing: [] };
    const open = parts.filter((p) => p.v === null);
    if (!open.length) return { v: !isAny, missing: [] };
    // For `all`, parts are written gate-first: only the first open part is worth
    // asking about, since its answer may make the rest irrelevant.
    return { v: null, missing: isAny ? uniq(open.flatMap((p) => p.missing)) : open[0]!.missing };
  }
  if ('not' in c) {
    const r = evalCond(c.not, get, defs);
    return { v: r.v === null ? null : !r.v, missing: r.missing };
  }
  if ('count' in c) {
    const vals = c.count.map((item) => {
      const neg = item.startsWith('!');
      const f = neg ? item.slice(1) : item;
      const raw = get(f);
      return { f, v: raw === null ? null : (raw === true) !== neg };
    });
    const yes = vals.filter((x) => x.v === true).length;
    const open = vals.filter((x) => x.v === null).map((x) => x.f);
    const min = c.min ?? 0;
    const max = c.max ?? c.count.length;
    const lo = yes;
    const hi = yes + open.length;
    if (lo >= min && hi <= max) return { v: true, missing: [] };
    if (hi < min || lo > max) return { v: false, missing: [] };
    return { v: null, missing: open };
  }
  const val = get(c.fact);
  if (val === null) return { v: null, missing: [c.fact] };
  if ('is' in c) return { v: val === c.is, missing: [] };
  if (typeof val !== 'number') return { v: null, missing: [c.fact] };
  if ('lt' in c) return { v: val < c.lt, missing: [] };
  return { v: val >= c.gte, missing: [] };
}

/** Every fact id a condition mentions. */
export function factsIn(c: Cond, defs: Defs = {}): string[] {
  const sub = (x: Cond) => factsIn(x, defs);
  if ('ref' in c) return defs[c.ref] ? sub(defs[c.ref]!) : [];
  if ('any' in c) return uniq(c.any.flatMap(sub));
  if ('all' in c) return uniq(c.all.flatMap(sub));
  if ('not' in c) return sub(c.not);
  if ('count' in c) return c.count.map((x) => x.replace(/^!/, ''));
  return [c.fact];
}

/** A condition in words, for the reviewer and for the generated pathway notes. */
export function describeCond(c: Cond, defs: Defs = {}): string {
  const d = (x: Cond) => describeCond(x, defs);
  if ('ref' in c) return defs[c.ref] ? d(defs[c.ref]!) : `(${c.ref})`;
  if ('any' in c) return `(${c.any.map(d).join(' OR ')})`;
  if ('all' in c) return `(${c.all.map(d).join(' AND ')})`;
  if ('not' in c) return `NOT ${d(c.not)}`;
  if ('count' in c) {
    const items = c.count.map((x) => (x.startsWith('!') ? `${x.slice(1)} is false` : `${x} is true`)).join(', ');
    const n = c.min !== undefined && c.max !== undefined ? `${c.min} to ${c.max}` : c.max !== undefined ? `at most ${c.max}` : `at least ${c.min ?? 0}`;
    return `${n} of [${items}]`;
  }
  if ('is' in c) return `${c.fact} is ${String(c.is)}`;
  if ('lt' in c) return `${c.fact} < ${c.lt}`;
  return `${c.fact} >= ${c.gte}`;
}
