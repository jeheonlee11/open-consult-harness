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
  | { count: string[]; min?: number; max?: number };

export interface Evaluated {
  v: Tri;
  /** Facts whose absence keeps the condition from being settled. */
  missing: string[];
}

type Get = (fact: string) => FactValue | null;

const uniq = (xs: string[]): string[] => [...new Set(xs)];

export function evalCond(c: Cond, get: Get): Evaluated {
  if ('any' in c || 'all' in c) {
    const isAny = 'any' in c;
    const parts = (isAny ? c.any : c.all).map((p) => evalCond(p, get));
    // `any` is settled by one true, `all` by one false.
    if (parts.some((p) => p.v === isAny)) return { v: isAny, missing: [] };
    const open = parts.filter((p) => p.v === null);
    if (!open.length) return { v: !isAny, missing: [] };
    // For `all`, parts are written gate-first: only the first open part is worth
    // asking about, since its answer may make the rest irrelevant.
    return { v: null, missing: isAny ? uniq(open.flatMap((p) => p.missing)) : open[0]!.missing };
  }
  if ('not' in c) {
    const r = evalCond(c.not, get);
    return { v: r.v === null ? null : !r.v, missing: r.missing };
  }
  if ('count' in c) {
    const vals = c.count.map((f) => ({ f, v: get(f) }));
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
export function factsIn(c: Cond): string[] {
  if ('any' in c) return uniq(c.any.flatMap(factsIn));
  if ('all' in c) return uniq(c.all.flatMap(factsIn));
  if ('not' in c) return factsIn(c.not);
  if ('count' in c) return [...c.count];
  return [c.fact];
}
