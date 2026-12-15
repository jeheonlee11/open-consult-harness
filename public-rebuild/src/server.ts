// HTTP front door. The server keeps no consult between requests.
//   POST /v1/converse  { "message": string, "state"?: string, "conversation"?: string }
//        -> { reply, state, done, decision, asks, safetyQuestion }
//   POST /v1/decide    { "protocol": string, "facts": { "<fact id>": value } }
//        -> what the pathway rules prove from that chart, with no model involved
//   GET  /stats        cost and timing ledger of every model call since start
//   GET  /health       pathways and models in use
//   GET  /             a small test page (web/index.html)
// With CONSULT_DEBUG=1 a converse request may add "debug": true to get every checked step back.
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { build } from './config.ts';
import { converse } from './converse.ts';
import { inTurn } from './models/meter.ts';
import { chartVerdict, own } from './protocol.ts';
import { open } from './state.ts';
import { gitCommit, openTrace } from './trace.ts';
import type { Fact, FactValue } from './types.ts';

const root = new URL('..', import.meta.url).pathname;
const { deps, meter, models, warnings } = build(root);
if (deps.secret.length < 16) {
  console.error('Set CONSULT_STATE_SECRET (16+ characters). The server will not sign state with a default.');
  process.exit(1);
}
const debug = process.env.CONSULT_DEBUG === '1';
const commit = gitCommit(root);
const trace = process.env.CONSULT_TRACE ? openTrace(process.env.CONSULT_TRACE, { commit, models, protocols: Object.keys(deps.protocols) }, meter) : null;
for (const w of warnings) console.warn(`warning: ${w}`);

const send = (res: ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readJson(req: AsyncIterable<Buffer | string>): Promise<Record<string, unknown> | number> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 300_000) return 413;
  }
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : 400;
  } catch { return 400; }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET') {
    if (url.pathname === '/health') return send(res, 200, { ok: true, commit, models, protocols: Object.keys(deps.protocols), warnings });
    if (url.pathname === '/stats') return send(res, 200, meter.summary());
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(`${root}web/index.html`));
    }
    return send(res, 404, { error: 'not found' });
  }
  if (req.method !== 'POST' || (url.pathname !== '/v1/converse' && url.pathname !== '/v1/decide')) return send(res, 404, { error: 'not found' });
  const body = await readJson(req);
  if (typeof body === 'number') return send(res, body, { error: body === 413 ? 'request too large' : 'body must be a JSON object' });

  if (url.pathname === '/v1/decide') {
    const p = own(deps.protocols, String(body.protocol));
    if (!p) return send(res, 400, { error: `unknown protocol; available: ${Object.keys(deps.protocols).join(', ')}` });
    const given = typeof body.facts === 'object' && body.facts !== null ? (body.facts as Record<string, unknown>) : {};
    const facts: Record<string, Fact> = {};
    for (const [id, value] of Object.entries(given)) {
      if (['boolean', 'number', 'string'].includes(typeof value)) facts[id] = { value: value as FactValue, source: 'patient', quote: '', turn: 0 };
    }
    const v = chartVerdict(p, facts);
    return send(res, 200, v.status === 'decided' ? { ...v, medicine: p.rules.find((r) => r.id === v.rule)?.medicine ?? null } : v);
  }

  if (typeof body.message !== 'string') return send(res, 400, { error: 'message is required' });
  const input = {
    message: body.message,
    state: typeof body.state === 'string' ? body.state : undefined,
    conversation: typeof body.conversation === 'string' ? body.conversation : undefined,
  };
  const started = Date.now();
  try {
    // The consult id for tagging model calls comes from the state when there is one.
    const tag = input.state ? open(input.state, deps.secret, input.conversation ?? null) : null;
    const result = await inTurn({ consult: tag?.id ?? 'new', turn: (tag?.turn ?? 0) + 1 }, () => converse(input, deps));
    trace?.turn({ consult: open(result.state, deps.secret, input.conversation ?? null).id, turn: (tag?.turn ?? 0) + 1, message: input.message, ms: Date.now() - started }, result);
    const { trace: steps, ...out } = result;
    send(res, 200, debug && body.debug === true ? { ...out, trace: steps } : out);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const bad = msg.startsWith('bad state') || msg.startsWith('unsupported state');
    if (!bad) console.error(e);
    send(res, bad ? 400 : 500, { error: bad ? msg : 'internal error' });
  }
}).listen(Number(process.env.PORT ?? 8787), () => {
  console.log(`listening on :${process.env.PORT ?? 8787} (commit ${commit}; agent ${models.agent}, reviewer ${models.review}${trace ? `; trace ${trace.file}` : ''})`);
});
