// The server keeps nothing between requests. The whole consult travels with
// the caller as a signed token, so a changed or forged chart is rejected.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Consult } from './types.ts';

const MAX_TOKEN_BYTES = 200_000;

const mac = (body: string, secret: string): Buffer => createHmac('sha256', secret).update(body).digest();

export function newConsult(): Consult {
  return {
    v: 1, id: randomUUID(), turn: 0, protocol: null, recordLookups: 0, recordId: null,
    facts: {}, transcript: [], asked: {}, lastAsks: [], done: null,
  };
}

export function seal(c: Consult, secret: string): string {
  const body = Buffer.from(JSON.stringify(c)).toString('base64url');
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

export function open(token: string, secret: string): Consult {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_BYTES) throw new Error('bad state');
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) throw new Error('bad state');
  const given = Buffer.from(sig, 'base64url');
  const want = mac(body, secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Error('bad state signature');
  const c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Consult;
  if (c.v !== 1) throw new Error('unsupported state version');
  return c;
}
