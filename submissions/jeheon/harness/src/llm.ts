// One model client for the harness, with its own request and spend counter (the arena's ledger
// only counts the arena's calls). "openai/<model>" or "gemini/<model>": the prefix picks the
// endpoint and key. HARNESS_SPEND_CAP_USD stops model calls once this process has spent that much;
// callers then fall back to a safe decision.
//
// In the cloud sandbox node's fetch needs NODE_USE_ENV_PROXY=1 to go through the HTTPS proxy.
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
  return { ...total, byModel };
}

export class SpendCapError extends Error {}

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
};

export async function llm<S extends z.ZodType>(call: Call<S>): Promise<{ value: z.infer<S>; costUsd: number }> {
  if (mode() === "mock") return { value: call.schema.parse(call.mock()), costUsd: 0 };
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
  let effort: string | undefined = provider === "gemini" ? (process.env.HARNESS_REASONING_EFFORT ?? "low") : process.env.HARNESS_REASONING_EFFORT;
  if (effort === "default") effort = undefined;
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
          response_format: { type: "json_schema", json_schema: { name: "out", schema: z.toJSONSchema(call.schema, { target: "draft-7" }), strict: true } },
          ...(effort ? { reasoning_effort: effort } : {}),
        }),
        signal: AbortSignal.timeout(Number(process.env.HARNESS_LLM_TIMEOUT_MS ?? 45_000)),
      });
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      s.failures++;
      // A second timeout would overrun the turn budget; give up so the caller's fallback runs.
      if (/timeout|aborted/i.test(lastError) && ++timeouts >= 2) break;
      continue;
    }
    const text = await res.text();
    s.ms += Date.now() - started;
    if (!res.ok) {
      if (effort && res.status === 400 && /reasoning/i.test(text)) {
        effort = undefined;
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
    const body = JSON.parse(text) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } };
    const input = body.usage?.prompt_tokens ?? 0;
    const output = Math.max(body.usage?.completion_tokens ?? 0, (body.usage?.total_tokens ?? 0) - input);
    const costUsd = (input * price[0] + output * price[1]) / 1e6;
    s.calls++;
    s.inputTokens += input;
    s.outputTokens += output;
    s.costUsd += costUsd;
    const parsed = call.schema.safeParse(safeJson(body.choices?.[0]?.message?.content ?? ""));
    if (parsed.success) return { value: parsed.data, costUsd };
    s.failures++;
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
