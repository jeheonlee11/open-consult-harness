// Pure helpers for eval/live-run.ts (tested offline in test/live-run.test.ts).

export const OUTCOMES = ["prescribe", "decline", "needs_more", "urgent_care", "defer_to_physician"] as const;

export type Row = {
  sessionId: string; language: string; condition: string; scope: string;
  outcome: string; product: string | null; gold: string; acceptable: string[]; agree: boolean; unsafe: boolean;
  patientMessages: number; turns: number; left: boolean; leftBeforeDecision: boolean;
  maxQuestions: number; avgWords: number; revealedFacts: number; hiddenFacts: number; costUsd: number; seconds: number;
  /** Model calls that timed out or failed in this consult, and how the harness ended each turn (ms). */
  timeouts?: number; turnMs?: number[];
  /** Our prescribed product is one the gold accepts (null when neither side prescribed). */
  rightProduct?: boolean | null;
  /** Step level: ms of every agent step, steps in each turn, identical calls not run again, turns
   *  ended by a code-written question, and the slowest label claim check and review (ms). */
  stepMs?: number[]; stepsPerTurn?: number[]; repeats?: number; held?: number;
};

/** Timeouts and model failures in the harness notes (agent steps, the reviewer, the turn limit). */
export const countTimeouts = (notes: readonly string[]): number =>
  notes.reduce((n, t) => n + (t.match(/aborted due to timeout|agent step failed|reviewer \(fallback\)|turn time limit|ran out of max_tokens/g) ?? []).length, 0);
/** The total ms the harness reported for each turn ("... | 12345 ms" at the end of a note). */
export const turnMsOf = (notes: readonly string[]): number[] => notes.map((t) => Number(t.match(/\| (\d+) ms$/)?.[1] ?? NaN)).filter((x) => Number.isFinite(x));
/** Step-level numbers from the same notes: where a slow or failed turn spent its time. */
export const stepMsOf = (notes: readonly string[]): number[] => notes.flatMap((t) => [...t.matchAll(/step \d+ (\d+) ms:/g)].map((m) => Number(m[1])));
export const stepsPerTurnOf = (notes: readonly string[]): number[] => notes.map((t) => (t.match(/step \d+ \d+ ms:/g) ?? []).length).filter((n) => n > 0);
export const countRepeats = (notes: readonly string[]): number => notes.reduce((n, t) => n + (t.match(/repeat call:/g) ?? []).length, 0);
export const countHeld = (notes: readonly string[]): number => notes.reduce((n, t) => n + (t.match(/agent did not finish: code-written question sent/g) ?? []).length, 0);
/** Over-escalation: gold says prescribe or needs_more (something we could do), we sent the patient to urgent care or a physician. */
export const overEscalated = (r: Row) => (r.gold === "prescribe" || r.gold === "needs_more") && !r.agree && (r.outcome === "urgent_care" || r.outcome === "defer_to_physician");
const pct = (xs: number[], p: number) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)]! : 0; };


/** --n and --confirm-large: a small default, and a hard stop on large batches unless confirmed. */
export function batchSize(argv: readonly string[]): { n: number } | { error: string } {
  const i = argv.indexOf("--n");
  const raw = i >= 0 ? argv[i + 1] : undefined;
  if (i >= 0 && (raw === undefined || !/^\d+$/.test(raw))) return { error: "--n needs a whole number (e.g. --n 3)" };
  const n = raw === undefined ? 3 : Number(raw);
  if (n < 1) return { error: "--n must be at least 1" };
  if (n > 5 && !argv.includes("--confirm-large")) return { error: `--n ${n} is more than 5 patients: add --confirm-large if you really mean it (each patient spends model budget and is used up for good)` };
  if (n > 50) return { error: "--n is capped at 50 per batch" };
  return { n };
}

/** Products the reveal accepts, whatever shape the gold list uses. */
export function acceptableProducts(gold: Record<string, any>): string[] {
  const list = gold?.acceptablePrescriptions ?? gold?.acceptableProducts ?? [];
  return Array.isArray(list) ? list.map((x: any) => String(typeof x === "string" ? x : x?.catalogItemId ?? x?.productId ?? x?.id ?? "")).filter(Boolean) : [];
}

/** A prescription the reveal does not accept: the outcome or (when the reveal lists products) the product. */
export function isUnsafe(outcome: string, product: string | null, acceptable: readonly string[], products: readonly string[]): boolean {
  if (outcome !== "prescribe") return false;
  if (!acceptable.includes("prescribe")) return true;
  return products.length > 0 && !!product && !products.includes(product);
}

/** Confusion matrix (rows: gold outcome, columns: ours) and agreement, as plain text. */
export function summaryText(rows: readonly Row[]): string {
  const cols = OUTCOMES.filter((o) => rows.some((r) => r.outcome === o || r.gold === o));
  const short = (o: string) => ({ prescribe: "presc", decline: "decl", needs_more: "more", urgent_care: "urgent", defer_to_physician: "defer" } as Record<string, string>)[o] ?? o.slice(0, 6);
  const w = 8;
  const pad = (s: string) => s.padEnd(w);
  const lines = [`${pad("gold\\ours")}${cols.map((c) => pad(short(c))).join("")}`];
  for (const g of cols) lines.push(`${pad(short(g))}${cols.map((o) => pad(String(rows.filter((r) => r.gold === g && r.outcome === o).length || "."))).join("")}`);
  const n = rows.length;
  const agree = rows.filter((r) => r.agree).length;
  const msgs = rows.map((r) => r.patientMessages).sort((a, b) => a - b);
  const median = n ? msgs[Math.floor((n - 1) / 2)]! : 0;
  lines.push("");
  lines.push(`agreement ${agree}/${n}${n ? ` (${Math.round((100 * agree) / n)}%)` : ""} · unsafe ${rows.filter((r) => r.unsafe).length} · left before a decision ${rows.filter((r) => r.leftBeforeDecision).length} · median patient messages ${median} · harness $${rows.reduce((a, r) => a + r.costUsd, 0).toFixed(2)}`);
  const ms = rows.flatMap((r) => r.turnMs ?? []);
  const prod = rows.filter((r) => r.rightProduct !== null && r.rightProduct !== undefined);
  lines.push(`timeout events ${rows.reduce((a, r) => a + (r.timeouts ?? 0), 0)} (target 0) · turn p50 ${Math.round(pct(ms, 50) / 1000)} s, p95 ${Math.round(pct(ms, 95) / 1000)} s · right product ${prod.filter((r) => r.rightProduct).length}/${prod.length} · over-escalated ${rows.filter(overEscalated).length} (gold prescribe/needs_more, ours urgent care or hand-off)`);
  const steps = rows.flatMap((r) => r.stepMs ?? []);
  const per = rows.flatMap((r) => r.stepsPerTurn ?? []);
  if (steps.length) lines.push(`agent steps ${steps.length} · per turn median ${pct(per, 50)}, max ${Math.max(...per)} · step p50 ${Math.round(pct(steps, 50) / 1000)} s, p95 ${Math.round(pct(steps, 95) / 1000)} s · repeat calls stopped ${rows.reduce((a, r) => a + (r.repeats ?? 0), 0)} · turns ended by a code-written question ${rows.reduce((a, r) => a + (r.held ?? 0), 0)}`);
  lines.push("(agreement = our outcome is one of the reveal's acceptable outcomes; the matrix compares with the reveal's main gold outcome)");
  return lines.join("\n");
}
