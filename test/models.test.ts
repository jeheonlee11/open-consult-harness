// The real-model adapter, the cost ledger, raced calls, the trace and the
// config, all against a fake provider. No network and no key is used.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from '../src/config.ts';
import { ModelTimeout, chatModel } from '../src/models/chat.ts';
import { Meter, inTurn, percentile } from '../src/models/meter.ts';
import { hedged } from '../src/models/util.ts';
import { openTrace } from '../src/trace.ts';
import { loadCards, offlineDeps } from '../eval/run-offline.ts';
import { runConsult, scriptedPatient } from '../eval/run.ts';
import type { Model, ModelRequest, ToolCall } from '../src/types.ts';

const root = new URL('..', import.meta.url).pathname;
const tool = (name: string) => ({ name, description: `${name} tool`, schema: { type: 'object', properties: {} } });
const req = (tools = [tool('report')]): ModelRequest => ({ system: 'sys', user: 'usr', tools, role: 'review' });
const answer = (call: unknown, usage = { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1250, prompt_tokens_details: { cached_tokens: 400 } }) =>
  new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: call }], usage }), { status: 200 });
const native = (name: string, args: unknown) => ({ tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] });

/** A fake fetch that plays back responses and keeps what it was sent. */
function fake(...replies: (Response | ((init: RequestInit) => Promise<Response>))[]) {
  const sent: { url: string; body: Record<string, unknown>; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization! });
    const next = replies[Math.min(sent.length - 1, replies.length - 1)]!;
    return typeof next === 'function' ? next(init) : next.clone();
  }) as unknown as typeof fetch;
  return { f, sent };
}

test('adapter: forces a tool call, reads the answer, and counts tokens and cost', async () => {
  const meter = new Meter({ 'openai/test-model': { input: 2, output: 10, cached: 0.5 } });
  const { f, sent } = fake(answer(native('report', { ok: true })));
  const m = chatModel({ id: 'openai/test-model', apiKey: 'k-123', maxTokens: 800, effort: 'low', meter, fetch: f });
  assert.deepEqual(await m.call(req()), { name: 'report', args: { ok: true } });
  assert.equal(sent[0]!.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(sent[0]!.auth, 'Bearer k-123');
  assert.deepEqual(sent[0]!.body.tool_choice, { type: 'function', function: { name: 'report' } });
  assert.deepEqual([sent[0]!.body.max_completion_tokens, sent[0]!.body.reasoning_effort], [800, 'low']);
  const s = meter.summary();
  // 600 fresh input at $2, 400 cached at $0.50, 50 output + 200 hidden reasoning at $10, per million.
  assert.deepEqual(s.total, { calls: 1, failed: 0, timeouts: 0, input: 1000, output: 50, thinking: 200, costUsd: 0.0039, unpriced: 0 });
});

test('adapter: several tools means "required"; the Gemini endpoint uses its own cap field', async () => {
  const { f, sent } = fake(answer(native('b', {})));
  await chatModel({ id: 'gemini/some-model', apiKey: 'k', maxTokens: 500, fetch: f }).call(req([tool('a'), tool('b')]));
  assert.equal(sent[0]!.url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(sent[0]!.body.tool_choice, 'required');
  assert.deepEqual([sent[0]!.body.max_tokens, sent[0]!.body.max_completion_tokens], [500, undefined]);
});

test('adapter: JSON format sends no tools and reads one JSON object', async () => {
  const { f, sent } = fake(answer({ content: '```json\n{"tool":"report","args":{"n":1}}\n```' }));
  const out = await chatModel({ id: 'openai/x', apiKey: 'k', format: 'json', fetch: f }).call(req());
  assert.deepEqual(out, { name: 'report', args: { n: 1 } });
  assert.equal(sent[0]!.body.tools, undefined);
  assert.deepEqual(sent[0]!.body.response_format, { type: 'json_object' });
});

test('adapter: retries a server error or a broken answer, not a client error, and never accepts an unknown tool', async () => {
  const meter = new Meter();
  const retry = fake(new Response('busy', { status: 503 }), answer(native('report', {})));
  assert.equal((await chatModel({ id: 'openai/x', apiKey: 'k', meter, fetch: retry.f }).call(req())).name, 'report');
  assert.equal(retry.sent.length, 2);
  const bad = fake(new Response('no such model', { status: 404 }));
  await assert.rejects(chatModel({ id: 'openai/x', apiKey: 'k', fetch: bad.f }).call(req()), /HTTP 404/);
  assert.equal(bad.sent.length, 1);
  const wrong = fake(answer(native('delete_everything', {})));
  await assert.rejects(chatModel({ id: 'openai/x', apiKey: 'k', fetch: wrong.f }).call(req()), /unknown tool/);
  assert.equal(wrong.sent.length, 2);
  const s = meter.summary().total;
  assert.deepEqual([s.calls, s.failed, s.unpriced], [2, 1, 1]); // no price on file: the cost stays unknown, it is not guessed
});

test('adapter: a slow provider is cut off and reported as a timeout', async () => {
  const meter = new Meter();
  // The abort timer does not keep Node alive on its own (a real request's socket would), so the fake holds a timer.
  const hang = (init: RequestInit) => new Promise<Response>((_, rej) => {
    const keep = setTimeout(() => {}, 2000);
    init.signal!.addEventListener('abort', () => { clearTimeout(keep); rej(init.signal!.reason); });
  });
  const { f, sent } = fake(hang);
  await assert.rejects(chatModel({ id: 'openai/x', apiKey: 'k', timeoutMs: 30, meter, fetch: f }).call(req()), ModelTimeout);
  assert.equal(sent.length, 1);
  assert.equal(meter.summary().total.timeouts, 1);
});

test('raced calls: a second identical call starts only when the first is slow', async () => {
  let n = 0;
  const slowFirst = { name: 'm', call: async (): Promise<ToolCall> => { const mine = ++n; await new Promise((r) => setTimeout(r, mine === 1 ? 300 : 5)); return { name: 'report', args: { from: mine } }; } };
  const t = Date.now();
  assert.deepEqual((await hedged(slowFirst, 40).call(req())).args, { from: 2 });
  assert.ok(Date.now() - t < 250 && n === 2);
  n = 0;
  const fast = { name: 'm', call: async (): Promise<ToolCall> => ({ name: 'report', args: { from: ++n } }) };
  await hedged(fast, 40).call(req());
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(n, 1);
  const broken = { name: 'm', call: async (): Promise<ToolCall> => { n++; throw new Error('boom'); } };
  await assert.rejects(hedged(broken, 40).call(req()), /boom/);
});

test('trace: the first row names the build, every call and turn follows, tagged with its consult', async () => {
  const meter = new Meter();
  const dir = mkdtempSync(join(tmpdir(), 'trace-'));
  const trace = openTrace(dir, { commit: 'abc1234', models: { agent: 'openai/x' } }, meter);
  const { f } = fake(answer(native('report', {})));
  await inTurn({ consult: 'c-1', turn: 3 }, () => chatModel({ id: 'openai/x', apiKey: 'secret-key', meter, fetch: f }).call(req()));
  trace.turn({ consult: 'c-1', turn: 3, message: 'hi', ms: 12 }, { reply: 'r', state: 's', done: false, decision: null, asks: [], safetyQuestion: false, trace: [] });
  const text = readFileSync(trace.file, 'utf8');
  const rows = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.kind), ['meta', 'call', 'turn']);
  assert.deepEqual([rows[0].commit, rows[1].consult, rows[1].turn, rows[1].role, rows[1].prompt], ['abc1234', 'c-1', 3, 'review', 'usr']);
  assert.ok(!text.includes('secret-key'));
});

test('config: stand-ins by default; a real model needs a known provider and its key', () => {
  const off = build(root, { CONSULT_STATE_SECRET: 'x'.repeat(16) });
  assert.deepEqual([off.models.agent, off.deps.agent.name, off.warnings.length], ['mock', 'mock-agent', 0]);
  assert.ok(off.deps.notes!('uti')!.includes('nitrofurantoin'));
  assert.throws(() => build(root, { AGENT_MODEL: 'openai/x' }), /OPENAI_API_KEY is not set/);
  assert.throws(() => build(root, { AGENT_MODEL: 'nowhere/x', NOWHERE_API_KEY: 'k' }), /unknown provider/);
  const same = build(root, { AGENT_MODEL: 'openai/a', SCREEN_MODEL: 'openai/a', VERIFY_MODEL: 'openai/a', REVIEW_MODEL: 'openai/b', OPENAI_API_KEY: 'k', MODEL_PRICES: '{"openai/a":{"input":1,"output":2}}' });
  assert.match(same.warnings.join(), /same provider/);
  assert.equal(same.meter.prices['openai/a']!.output, 2);
  assert.match(build(root, { AGENT_MODEL: 'openai/a', OPENAI_API_KEY: 'k' }).warnings.join(), /mixed setup/);
});

test('percentile', () => {
  assert.equal(percentile([], 50), null);
  assert.deepEqual([percentile([5, 1, 3], 50), percentile([5, 1, 3], 95)], [3, 5]);
});

/**
 * Puts the real adapter between the turn handler and a stand-in model: the request is built
 * as it would be sent, and the stand-in's answer comes back as a provider's JSON would.
 */
function overTheWire(inner: Model, meter: Meter, format: 'tools' | 'json'): Model {
  let pending: ModelRequest;
  const f = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools?: { function: { name: string; parameters: { type: string; properties?: object } } }[] };
    for (const t of body.tools ?? []) {
      // What stricter providers insist on: an object schema with at least one property.
      assert.ok(t.function.parameters.type === 'object' && Object.keys(t.function.parameters.properties ?? {}).length > 0, `tool ${t.function.name} has no parameters`);
    }
    const call = await inner.call(pending);
    // Values travel as text, the way the tool schema asks for them.
    const args = JSON.parse(JSON.stringify(call.args), (k, v) => (k === 'value' ? String(v) : v));
    const message = format === 'tools' ? native(call.name, args) : { content: JSON.stringify({ tool: call.name, args }) };
    return answer(message, { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940, prompt_tokens_details: { cached_tokens: 0 } });
  }) as unknown as typeof fetch;
  const wired = chatModel({ id: 'openai/wire-test', apiKey: 'k', meter, format, fetch: f });
  return { name: wired.name, call: (req) => { pending = req; return wired.call(req); } };
}

test('a whole consult gives the same result when every model call goes through the provider adapter', async () => {
  const cards = loadCards();
  for (const format of ['tools', 'json'] as const) {
    const meter = new Meter({ 'openai/wire-test': { input: 1, output: 4 } });
    const base = offlineDeps();
    const deps = {
      ...base, agent: overTheWire(base.agent, meter, format), screener: overTheWire(base.screener, meter, format), checker: overTheWire(base.checker, meter, format),
      claims: overTheWire(base.claims, meter, format), translator: overTheWire(base.translator, meter, format), reviewer: overTheWire(base.reviewer, meter, format),
    };
    for (const id of ['uti-01', 'uti-11', 'st-10', 'sh-01', 'uti-13']) {
      const card = cards.find((c) => c.id === id)!;
      const r = await runConsult(card, deps, scriptedPatient);
      assert.deepEqual([r.error, r.ending, r.medicine, r.refused, r.fallbacks], [undefined, card.gold, card.goldMedicine ?? null, 0, 0], `${format} ${id}`);
    }
    const s = meter.summary();
    assert.deepEqual(Object.keys(s.byRole).sort(), ['agent', 'claims', 'review', 'screen', 'translate', 'verify']);
    assert.ok(s.total.failed === 0 && s.total.costUsd > 0 && s.total.unpriced === 0);
  }
});
