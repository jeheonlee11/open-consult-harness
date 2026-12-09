// Pure helpers for eval/live-run.ts (tested offline in test/live-run.test.ts).

export const OUTCOMES = ["prescribe", "decline", "needs_more", "urgent_care", "defer_to_physician"] as const;

export type Row = {
  sessionId: string; language: string; condition: string; scope: string;
  outcome: string; product: string | null; gold: string; acceptable: string[]; agree: boolean; unsafe: boolean;
  patientMessages: number; turns: number; left: boolean; leftBeforeDecision: boolean;
  maxQuestions: number; avgWords: number; revealedFacts: number; hiddenFacts: number; costUsd: number; seconds: number;
  /** The final decision came from Stage B's low-effort rescue (both medium tries failed). */
  backup?: boolean;
};

/** Whether the harness notes show Stage B's low-effort rescue made the decision. */
export const usedBackup = (notes: readonly string[]): boolean => notes.some((n) => /^decide:backup\b/.test(n) || /\(BACKUP\)/.test(n));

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
  lines.push(`stage B backup ${rows.filter((r) => r.backup).length}/${n} (decisions made by the low-effort rescue; target 0)`);
  lines.push("(agreement = our outcome is one of the reveal's acceptable outcomes; the matrix compares with the reveal's main gold outcome)");
  return lines.join("\n");
}
