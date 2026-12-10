// One model client for the harness, with its own request and spend counter (the arena's ledger
// only counts the arena's calls). "openai/<model>" or "gemini/<model>": the prefix picks the
// endpoint and key. HARNESS_SPEND_CAP_USD stops model calls once this process has spent that much;
// callers then fall back to a safe decision.
//
// In the cloud sandbox node's fetch needs NODE_USE_ENV_PROXY=1 to go through the HTTPS proxy.
import { appendFileSync } from "node:fs";
import { z } from "zod";

export const mode = (): "live" | "mock" => (process.env.LLM_MODE === "mock" ? "mock" : "live");

/** USD per 1M tokens [input, output]. Same table as docs/budget-and-keys.md; check before long runs. */
const prices: Record<string, [number, number]> = {
  "openai/gpt-6.2-sol": [2, 10],
  "openai/gpt-4.1": [2, 8],
  "gemini/gemini-4-carbon": [4, 20],
};

type ModelStats = { calls: number; failures: number; inputTokens: number; outputTokens: number; costUsd: number; ms: number };
const stats = new Map<string, ModelStats>();
export function ledger() {
  const byModel = Object.fromEntries(stats);
  const total = [...stats.values()].reduce((a, s) => ({ calls: a.calls + s.calls, costUsd: a.costUsd + s.costUsd }), { calls: 0, costUsd: 0 });
  return { ...total, byModel, byPurpose: purposeReport() };
}

// Per call type ("purpose": planner, chart_reader, stage_b_decide, label_check...): tokens split
// into input / cached input / output / thinking, latency of each finished call, and how calls
// ended. Written to HARNESS_METRICS_LOG (JSON lines) too when set, for P50/P95/P99 after a run.
type PurposeStats = { calls: number; ok: number; failed: number; timeouts: number; input: number; cachedInput: number; output: number; thinking: number; costUsd: number; ms: number[] };
const byPurpose = new Map<string, PurposeStats>();
const purposeStats = (purpose: string): PurposeStats => {
  let s = byPurpose.get(purpose);
  if (!s) byPurpose.set(purpose, (s = { calls: 0, ok: 0, failed: 0, timeouts: 0, input: 0, cachedInput: 0, output: 0, thinking: 0, costUsd: 0, ms: [] }));
  return s;
};
export const percentile = (xs: readonly number[], p: number): number | null => {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
};
export function purposeReport() {
  return Object.fromEntries([...byPurpose].map(([k, s]) => [k, {
    calls: s.calls, ok: s.ok, failed: s.failed, timeouts: s.timeouts,
    tokens: { input: s.input, cachedInput: s.cachedInput, output: s.output, thinking: s.thinking },
    tokensPerCall: s.ok ? { input: Math.round(s.input / s.ok), output: Math.round(s.output / s.ok), thinking: Math.round(s.thinking / s.ok) } : null,
    costUsd: Number(s.costUsd.toFixed(5)),
    latencyMs: { p50: percentile(s.ms, 50), p95: percentile(s.ms, 95), p99: percentile(s.ms, 99) },
  }]));
}
/** A model call made outside llm() reports here, so the ledger (GET /stats) holds the full spend.
 *  The label claim check keeps its own small client (src/label-check.ts); before this its cost was
 *  missing from the ledger, a few cents per consult. */
export function recordCall(e: { purpose: string; model: string; ok: boolean; ms: number; input?: number; output?: number; costUsd?: number; error?: string }): void {
  const ps = purposeStats(e.purpose);
  ps.calls++;
  if (e.ok) ps.ok++; else ps.failed++;
  ps.ms.push(e.ms);
  ps.input += e.input ?? 0;
  ps.output += e.output ?? 0;
  ps.costUsd += e.costUsd ?? 0;
  const s = stats.get(e.model) ?? { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, ms: 0 };
  stats.set(e.model, s);
  s.calls++;
  if (!e.ok) s.failures++;
  s.inputTokens += e.input ?? 0;
  s.outputTokens += e.output ?? 0;
  s.costUsd += e.costUsd ?? 0;
  s.ms += e.ms;
  logCall({ purpose: e.purpose, model: e.model, ok: e.ok, ms: e.ms, ...(e.input !== undefined ? { input: e.input, output: e.output ?? 0, costUsd: Number((e.costUsd ?? 0).toFixed(6)) } : {}), ...(e.error ? { error: e.error.slice(0, 200) } : {}) });
}
function logCall(entry: Record<string, unknown>) {
  const file = process.env.HARNESS_METRICS_LOG;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // metrics never break a consult
  }
}

export class SpendCapError extends Error {}
/** The answer ran out of its output cap (finish_reason "length"): more of the same call will not help. */
export class MaxTokensError extends Error {}

const providers = {
  openai: { key: "OPENAI_API_KEY", base: () => process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1" },
  gemini: { key: "GEMINI_API_KEY", base: () => process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai" },
} as const;

export type Call<S extends z.ZodType> = {
  model: string;
  system: string;
  user: string;
  schema: S;
  mock: () => z.infer<S>;
  /** Tag for the ledger and logs, e.g. "planner". */
  purpose: string;
  /** Reasoning effort for this call ("low", "medium", "high"); default from HARNESS_REASONING_EFFORT. */
  effort?: string;
  /** Per-attempt timeout; default HARNESS_LLM_TIMEOUT_MS or 45 s. */
  timeoutMs?: number;
  /** Give up after this many timed-out attempts (default 2). */
  maxTimeouts?: number;
  /** Cap on output tokens, hidden thinking included (Gemini counts thinking toward it). A capped
   *  answer that runs out is not retried: it fails at once so the caller's backup takes over. */
  maxTokens?: number;
};

const rejectedEffort = new Set<string>();
const effortStepUp = (e: string): string | undefined => (e.startsWith("budget:") ? "low" : ({ none: "minimal", minimal: "low" } as Record<string, string>)[e]);

export type Usage = { input: number; cachedInput: number; output: number; thinking: number };
/** OpenAI's strict output mode wants every property of every object listed as required and no
 *  defaults; a field our schema leaves optional or defaulted is nullable there, so the model sends null. */
export function strictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!node || typeof node !== "object") return node;
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) if (k !== "default") o[k] = k === "properties" && v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([n, x]) => [n, strictSchema(x)])) : strictSchema(v);
  if (o.properties && typeof o.properties === "object") { o.required = Object.keys(o.properties); o.additionalProperties = false; }
  return o;
}

export async function llm<S extends z.ZodType>(call: Call<S>): Promise<{ value: z.infer<S>; costUsd: number; usage?: Usage }> {
  const ps = purposeStats(call.purpose);
  ps.calls++;
  const callStarted = Date.now();
  const finish = (ok: boolean, extra: Record<string, unknown> = {}) => {
    const ms = Date.now() - callStarted;
    if (ok) ps.ok++;
    else ps.failed++;
    ps.ms.push(ms);
    logCall({ purpose: call.purpose, model: call.model, ok, ms, ...extra });
  };
  if (mode() === "mock") {
    finish(true, { mock: true });
    return { value: call.schema.parse(call.mock()), costUsd: 0 };
  }
  try {
    return await live(call, ps, finish);
  } catch (e) {
    finish(false, { error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
    throw e;
  }
}

async function live<S extends z.ZodType>(call: Call<S>, ps: PurposeStats, finish: (ok: boolean, extra?: Record<string, unknown>) => void): Promise<{ value: z.infer<S>; costUsd: number; usage?: Usage }> {
  const cap = Number(process.env.HARNESS_SPEND_CAP_USD ?? Infinity);
  if (ledger().costUsd >= cap) throw new SpendCapError(`harness spend cap $${cap} reached`);
  const [provider, ...rest] = call.model.split("/");
  const p = providers[provider as keyof typeof providers];
  if (!p || !rest.length) throw new Error(`model "${call.model}" must start with openai/ or gemini/`);
  const key = process.env[p.key];
  if (!key) throw new Error(`${p.key} is not set, or run with LLM_MODE=mock`);
  const price = prices[call.model];
  if (!price) throw new Error(`no price for ${call.model} in harness/src/llm.ts`);
  const s = stats.get(call.model) ?? { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, ms: 0 };
  stats.set(call.model, s);

  let lastError = "";
  // Gemini spends most of a turn thinking (red-team run 12/4: median call 22 s, 35 of 106 attempts
  // failed, mostly 45 s timeouts). Ask for low effort; drop the field if a model rejects it.
  let effort: string | undefined = call.effort ?? (provider === "gemini" ? (process.env.HARNESS_REASONING_EFFORT ?? "low") : process.env.HARNESS_REASONING_EFFORT);
  if (effort === "default") effort = undefined;
  if (effort?.startsWith("budget:") && provider !== "gemini") effort = "medium"; // thinking budget is a Gemini field
  if (effort && rejectedEffort.has(`${call.model}|${effort}`)) effort = effortStepUp(effort);
  let timeouts = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(`${p.base().replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: rest.join("/"),
          messages: [{ role: "system", content: call.system }, { role: "user", content: call.user }],
          response_format: { type: "json_schema", json_schema: { name: "out", schema: strictSchema(z.toJSONSchema(call.schema, { target: "draft-7" })), strict: true } },
          // "budget:N" = Gemini thinking budget (live probe 12/5: 1024 → ~700 thinking tokens, 15 s,
          // where medium effort stalled past 90 s). It is a target, not a hard cap.
          // The output cap has a different field name per provider (OpenAI rejects max_tokens here).
          ...(call.maxTokens ? (provider === "openai" ? { max_completion_tokens: call.maxTokens } : { max_tokens: call.maxTokens }) : {}),
          ...(effort?.startsWith("budget:") ? { extra_body: { google: { thinking_config: { thinking_budget: Number(effort.slice(7)) } } } } : effort ? { reasoning_effort: effort } : {}),
        }),
        signal: AbortSignal.timeout(call.timeoutMs ?? Number(process.env.HARNESS_LLM_TIMEOUT_MS ?? 45_000)),
      });
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      s.failures++;
      // A second timeout would overrun the turn budget; give up so the caller's fallback runs.
      if (/timeout|aborted/i.test(lastError)) ps.timeouts++;
      if (/timeout|aborted/i.test(lastError) && ++timeouts >= (call.maxTimeouts ?? 2)) break;
      continue;
    }
    const text = await res.text();
    s.ms += Date.now() - started;
    if (!res.ok) {
      if (effort && res.status === 400 && /reasoning|thinking level/i.test(text)) {
        // Remember the rejection so later calls skip it; step up to the next named level rather
        // than dropping the field (no field can mean the provider's slower default thinking).
        rejectedEffort.add(`${call.model}|${effort}`);
        effort = effortStepUp(effort);
        attempt--;
        continue;
      }
      s.failures++;
      if (res.status === 429 && /quota|billing|budget|exceeded/i.test(text)) throw new SpendCapError(`provider limit for ${call.model}: ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new Error(`${call.model}: key rejected (${res.status})`);
      lastError = `${res.status} ${text.slice(0, 200)}`;
      await new Promise((r) => setTimeout(r, 500 * attempt));
      continue;
    }
    const body = JSON.parse(text) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
    };
    const input = body.usage?.prompt_tokens ?? 0;
    const output = Math.max(body.usage?.completion_tokens ?? 0, (body.usage?.total_tokens ?? 0) - input);
    const costUsd = (input * price[0] + output * price[1]) / 1e6;
    s.calls++;
    s.inputTokens += input;
    s.outputTokens += output;
    s.costUsd += costUsd;
    const cached = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    // Gemini compat does not report reasoning_tokens; hidden thinking = total - prompt - completion.
    const thinking = body.usage?.completion_tokens_details?.reasoning_tokens || Math.max(0, (body.usage?.total_tokens ?? 0) - input - (body.usage?.completion_tokens ?? 0));
    ps.input += input;
    ps.cachedInput += cached;
    ps.output += output;
    ps.thinking += thinking;
    ps.costUsd += costUsd;
    if (process.env.HARNESS_LLM_DEBUG) console.error(`[llm] ${call.purpose} in ${input} out ${output} thinking ${thinking} finish ${body.choices?.[0]?.finish_reason}`);
    const parsed = call.schema.safeParse(safeJson(body.choices?.[0]?.message?.content ?? ""));
    if (parsed.success) {
      finish(true, { input, cachedInput: cached, output, thinking, costUsd: Number(costUsd.toFixed(6)), attempts: attempt });
      return { value: parsed.data, costUsd, usage: { input, cachedInput: cached, output, thinking } };
    }
    s.failures++;
    if (call.maxTokens && body.choices?.[0]?.finish_reason === "length") {
      throw new MaxTokensError(`${call.purpose} via ${call.model}: ran out of max_tokens (${call.maxTokens})`);
    }
    lastError = `invalid structured output: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
  }
  throw new Error(`${call.purpose} via ${call.model}: ${lastError}`);
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return null;
  }
}
