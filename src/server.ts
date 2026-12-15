// HTTP front door. One endpoint, no server-side session:
//   POST /v1/converse  { "state"?: string, "message": string }
//   -> { reply, state, done, decision, asks }   (add ?trace=1 to see each checked step)
import { createServer } from 'node:http';
import { converse, type Deps } from './converse.ts';
import { MockAgent, MockChecker, MockReviewer, MockScreener } from './models/mock.ts';
import { loadProtocols } from './protocol.ts';
import { MemoryRecords } from './records.ts';

const root = new URL('..', import.meta.url).pathname;
const secret = process.env.CONSULT_STATE_SECRET;
if (!secret || secret.length < 16) {
  console.error('Set CONSULT_STATE_SECRET (16+ characters). The server will not sign state with a default.');
  process.exit(1);
}

// Only the free stand-in models are wired so far; they understand "fact=value" answers only.
const deps: Deps = {
  protocols: loadProtocols(`${root}protocols`),
  records: MemoryRecords.fromDir(process.env.RECORDS_DIR ?? `${root}data/records`),
  agent: new MockAgent(), screener: new MockScreener(), checker: new MockChecker(), reviewer: new MockReviewer(),
  secret,
};

const send = (res: import('node:http').ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, protocols: Object.keys(deps.protocols) });
  if (req.method !== 'POST' || url.pathname !== '/v1/converse') return send(res, 404, { error: 'not found' });
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 300_000) return send(res, 413, { error: 'request too large' });
  }
  let body: { state?: string; message?: string };
  try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'body must be JSON' }); }
  if (typeof body.message !== 'string') return send(res, 400, { error: 'message is required' });
  try {
    const { trace, ...out } = await converse({ state: body.state, message: body.message }, deps);
    send(res, 200, url.searchParams.has('trace') ? { ...out, trace } : out);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    send(res, msg.startsWith('bad state') || msg.startsWith('unsupported state') ? 400 : 500, { error: msg.startsWith('bad') || msg.startsWith('unsupported') ? msg : 'internal error' });
  }
}).listen(Number(process.env.PORT ?? 8787), () => console.log(`listening on :${process.env.PORT ?? 8787}`));
