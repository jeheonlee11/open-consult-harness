// Cost and timing ledger. Every real model call reports here: which job it did,
// how long it took, how many tokens it used and what that cost. Nothing is
// estimated: a model with no price on file shows tokens and a null cost.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Usage { input: number; cached: number; output: number; thinking: number }

export interface CallRecord extends Usage {
  at: string;
  role: string;
  model: string;
  ok: boolean;
  timeout: boolean;
  ms: number;
  costUsd: number | null;
  error?: string;
  /** Which consult and turn the call belonged to, when it ran inside one. */
  consult?: string;
  turn?: number;
  /** What the model was shown and what it answered. Passed to listeners (the trace), never kept here. */
  prompt?: string;
  result?: unknown;
}

/** US dollars per million tokens. `thinking` tokens are billed as output. */
export type Prices = Record<string, { input: number; output: number; cached?: number }>;

interface RoleStats extends Usage { calls: number; ok: number; failed: number; timeouts: number; costUsd: number; unpriced: number; ms: number[] }

const turnStore = new AsyncLocalStorage<{ consult: string; turn: number }>();
/** Runs `fn` so that every model call inside it is tagged with this consult and turn. */
export const inTurn = <T>(info: { consult: string; turn: number }, fn: () => Promise<T>): Promise<T> => turnStore.run(info, fn);

export const percentile = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

export class Meter {
  prices: Prices;
  private roles = new Map<string, RoleStats>();
  private listeners: ((r: CallRecord) => void)[] = [];
  constructor(prices: Prices = {}) { this.prices = prices; }

  onCall(fn: (r: CallRecord) => void): void { this.listeners.push(fn); }

  cost(model: string, u: Usage): number | null {
    const p = this.prices[model];
    if (!p) return null;
    const fresh = Math.max(0, u.input - u.cached);
    return (fresh * p.input + u.cached * (p.cached ?? p.input) + (u.output + u.thinking) * p.output) / 1e6;
  }

  record(r: Omit<CallRecord, 'at' | 'costUsd' | 'consult' | 'turn'>): CallRecord {
    const full: CallRecord = { ...r, at: new Date().toISOString(), costUsd: r.ok ? this.cost(r.model, r) : null, ...turnStore.getStore() };
    let s = this.roles.get(r.role);
    if (!s) this.roles.set(r.role, (s = { calls: 0, ok: 0, failed: 0, timeouts: 0, input: 0, cached: 0, output: 0, thinking: 0, costUsd: 0, unpriced: 0, ms: [] }));
    s.calls++;
    if (r.ok) s.ok++; else s.failed++;
    if (r.timeout) s.timeouts++;
    s.input += r.input; s.cached += r.cached; s.output += r.output; s.thinking += r.thinking;
    if (full.costUsd === null) { if (r.ok) s.unpriced++; } else s.costUsd += full.costUsd;
    s.ms.push(r.ms);
    if (s.ms.length > 5000) s.ms.shift();
    for (const fn of this.listeners) fn(full);
    return full;
  }

  /** The whole ledger: per job and in total. `unpriced` counts calls whose model has no price on file. */
  summary() {
    const byRole: Record<string, unknown> = {};
    const total = { calls: 0, failed: 0, timeouts: 0, input: 0, output: 0, thinking: 0, costUsd: 0, unpriced: 0 };
    for (const [role, s] of this.roles) {
      byRole[role] = {
        calls: s.calls, ok: s.ok, failed: s.failed, timeouts: s.timeouts,
        tokens: { input: s.input, cached: s.cached, output: s.output, thinking: s.thinking },
        costUsd: Number(s.costUsd.toFixed(6)), unpriced: s.unpriced,
        ms: { p50: percentile(s.ms, 50), p95: percentile(s.ms, 95) },
      };
      total.calls += s.calls; total.failed += s.failed; total.timeouts += s.timeouts;
      total.input += s.input; total.output += s.output; total.thinking += s.thinking;
      total.costUsd += s.costUsd; total.unpriced += s.unpriced;
    }
    return { total: { ...total, costUsd: Number(total.costUsd.toFixed(6)) }, byRole };
  }
}
