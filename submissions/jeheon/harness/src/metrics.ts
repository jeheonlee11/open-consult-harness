// Consult-level metrics for GET /stats (the reviewer's list): latency per request and per consult
// (P50/P95/P99), cost per consult, and how consults ended (decision mix, hand-offs, fallbacks,
// errors). Model-call metrics by call type live in llm.ts (ledger().byPurpose).
import { percentile } from "./llm.ts";

type Route = "consult_open" | "consult_turn" | "decide" | "converse";
const requestMs: Record<Route, number[]> = { consult_open: [], consult_turn: [], decide: [], converse: [] };
const consultMs: number[] = [];
const consultCost: number[] = [];
const outcomes: Record<string, number> = {};
let errors = 0;
let fallbacks = 0;
let decided = 0;

export const metrics = {
  request(route: Route, ms: number) {
    requestMs[route].push(ms);
  },
  error() {
    errors++;
  },
  /** A reply or decision that came from a fallback path (model error, timeout, spend cap). */
  fallback() {
    fallbacks++;
  },
  /** A finished consult (or one /decide call): its outcome, wall time and model spend. */
  decision(outcome: string, ms: number, costUsd: number) {
    decided++;
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    consultMs.push(ms);
    consultCost.push(costUsd);
  },
  report() {
    const pct = (xs: number[]) => ({ n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95), p99: percentile(xs, 99) });
    const total = consultCost.reduce((a, b) => a + b, 0);
    return {
      requestLatencyMs: Object.fromEntries(Object.entries(requestMs).map(([k, v]) => [k, pct(v)])),
      consultLatencyMs: pct(consultMs),
      costPerConsultUsd: decided ? { mean: Number((total / decided).toFixed(5)), p95: percentile(consultCost, 95) } : null,
      outcomes,
      rates: decided
        ? { handOff: Number(((outcomes.defer_to_physician ?? 0) / decided).toFixed(3)), fallback: Number((fallbacks / decided).toFixed(3)), error: errors }
        : { handOff: null, fallback: null, error: errors },
    };
  },
};
