// One adapter for any provider that speaks the OpenAI chat-completions format
// (OpenAI itself, Gemini through its compatibility endpoint, or a local server).
// Every call is one forced tool call, in one of two wire formats:
//   tools: the provider's native tool calling (default)
//   json:  one JSON object {"tool": ..., "args": ...} in the message text
// Both are kept so the two can be compared on cost and reliability.
import type { Model, ModelRequest, ToolCall } from '../types.ts';
import type { Meter, Usage } from './meter.ts';

export const PROVIDERS: Record<string, { base: string; key: string; cap: 'max_completion_tokens' | 'max_tokens' }> = {
  openai: { base: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY', cap: 'max_completion_tokens' },
  gemini: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'GEMINI_API_KEY', cap: 'max_tokens' },
};

export interface ChatOptions {
  /** "provider/model", for example "openai/<model id>". */
  id: string;
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Cap on output tokens, hidden reasoning included. */
  maxTokens?: number;
  /** Passed as reasoning_effort when set. */
  effort?: string;
  format?: 'tools' | 'json';
  /** Extra tries after a rate limit, a server error or an unusable answer. A timeout is never retried here. */
  retries?: number;
  meter?: Meter;
  fetch?: typeof fetch;
}

export class ModelTimeout extends Error {}

interface ChatBody {
  choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
}

const ZERO: Usage = { input: 0, cached: 0, output: 0, thinking: 0 };

function usageOf(b: ChatBody): Usage {
  const u = b.usage ?? {};
  const input = u.prompt_tokens ?? 0;
  const completion = u.completion_tokens ?? 0;
  // Some providers leave hidden reasoning out of completion_tokens; total - prompt - completion recovers it.
  const reported = u.completion_tokens_details?.reasoning_tokens;
  const thinking = reported ?? Math.max(0, (u.total_tokens ?? 0) - input - completion);
  return { input, cached: u.prompt_tokens_details?.cached_tokens ?? 0, output: reported ? Math.max(0, completion - reported) : completion, thinking };
}

function toolCallOf(b: ChatBody, req: ModelRequest, format: 'tools' | 'json'): ToolCall {
  const msg = b.choices?.[0]?.message;
  let name: unknown;
  let raw: unknown;
  const native = msg?.tool_calls?.[0]?.function;
  if (native) {
    name = native.name;
    raw = native.arguments ? JSON.parse(native.arguments) : {};
  } else if (msg?.content) {
    // JSON format, or a provider that answered in text although tools were offered.
    const text = msg.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    const obj = JSON.parse(text) as { tool?: unknown; args?: unknown };
    name = obj.tool;
    raw = obj.args ?? {};
  } else {
    throw new Error(`no tool call in the answer (finish_reason ${b.choices?.[0]?.finish_reason ?? 'unknown'}, format ${format})`);
  }
  if (typeof name !== 'string' || !req.tools.some((t) => t.name === name)) throw new Error(`answer names an unknown tool: ${String(name)}`);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('tool arguments are not an object');
  return { name, args: raw as Record<string, unknown> };
}

export function chatModel(o: ChatOptions): Model {
  const [provider, ...rest] = o.id.split('/');
  const model = rest.join('/');
  const p = PROVIDERS[provider ?? ''];
  if (!model) throw new Error(`model id must look like provider/model, got "${o.id}"`);
  const base = (o.baseUrl ?? p?.base ?? '').replace(/\/$/, '');
  if (!base) throw new Error(`unknown provider "${provider}" and no base URL given`);
  const format = o.format ?? 'tools';
  const doFetch = o.fetch ?? fetch;

  return {
    name: o.id,
    async call(req: ModelRequest): Promise<ToolCall> {
      const role = req.role ?? 'agent';
      const body: Record<string, unknown> = { model, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }] };
      if (format === 'tools') {
        body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
        body.tool_choice = req.tools.length === 1 ? { type: 'function', function: { name: req.tools[0]!.name } } : 'required';
      } else {
        const list = req.tools.map((t) => `- ${t.name}: ${t.description}\n  arguments schema: ${JSON.stringify(t.schema)}`).join('\n');
        (body.messages as { content: string }[])[0]!.content += `\n\nAnswer with one JSON object and nothing else: {"tool": "<tool name>", "args": {...}}.\nTools:\n${list}`;
        body.response_format = { type: 'json_object' };
      }
      if (o.maxTokens) body[p?.cap ?? 'max_tokens'] = o.maxTokens;
      if (o.effort) body.reasoning_effort = o.effort;

      let lastError = new Error('no attempt made');
      for (let attempt = 0; attempt <= (o.retries ?? 1); attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1)));
        const started = Date.now();
        const note = (ok: boolean, u: Usage, extra: { error?: string; timeout?: boolean; result?: unknown } = {}) =>
          o.meter?.record({ role, model: o.id, ok, timeout: extra.timeout ?? false, ms: Date.now() - started, ...u, error: extra.error, prompt: req.user, result: extra.result });
        let res: Response;
        try {
          res = await doFetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(o.timeoutMs ?? 45_000),
          });
        } catch (e) {
          const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
          const msg = timedOut ? `timed out after ${o.timeoutMs ?? 45_000} ms` : e instanceof Error ? e.message : String(e);
          note(false, ZERO, { error: msg, timeout: timedOut });
          if (timedOut) throw new ModelTimeout(`${role} via ${o.id}: ${msg}`);
          lastError = new Error(`${role} via ${o.id}: ${msg}`);
          continue;
        }
        if (!res.ok) {
          const text = (await res.text().catch(() => '')).slice(0, 300);
          note(false, ZERO, { error: `HTTP ${res.status}: ${text}` });
          lastError = new Error(`${role} via ${o.id}: HTTP ${res.status} ${text}`);
          if (res.status === 429 || res.status >= 500) continue;
          throw lastError; // a 4xx will not get better by asking again
        }
        let parsed: ChatBody = {};
        try {
          parsed = (await res.json()) as ChatBody;
          const call = toolCallOf(parsed, req, format);
          note(true, usageOf(parsed), { result: call });
          return call;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          note(false, usageOf(parsed), { error: msg });
          lastError = new Error(`${role} via ${o.id}: ${msg}`);
        }
      }
      throw lastError;
    },
  };
}
