// Builds the running harness from environment variables. With nothing set it
// uses the free stand-in models, so the server and the tests run offline.
//
//   AGENT_MODEL, SCREEN_MODEL, REVIEW_MODEL                 "provider/model" or "mock"
//   VERIFY_MODEL, CLAIMS_MODEL, TRANSLATE_MODEL             the small checks; they follow SCREEN_MODEL when not set
//   OPENAI_API_KEY, GEMINI_API_KEY                           keys for the providers in use
//   <ROLE>_TIMEOUT_MS, <ROLE>_MAX_TOKENS, <ROLE>_EFFORT      per-job limits
//   REVIEW_HEDGE_MS      start an identical second review call after this long (0 = off)
//   TOOL_FORMAT          "tools" (native tool calling) or "json"
//   MODEL_PRICES         JSON: {"provider/model": {"input": 1.25, "output": 10, "cached": 0.125}} in USD per million tokens
//   CONSULT_TRACE        directory for JSONL traces
import { readFileSync } from 'node:fs';
import type { Deps } from './converse.ts';
import { PROVIDERS, chatModel } from './models/chat.ts';
import { Meter, type Prices } from './models/meter.ts';
import { MockAgent, MockChecker, MockClaims, MockReviewer, MockScreener, MockTranslator } from './models/mock.ts';
import { hedged } from './models/util.ts';
import { loadProtocols } from './protocol.ts';
import { MemoryRecords } from './records.ts';
import { loadNotes } from './skills.ts';
import type { Model } from './types.ts';

type Env = Record<string, string | undefined>;
const ROLES = { AGENT: [60_000, 4000], SCREEN: [20_000, 1500], VERIFY: [20_000, 1500], CLAIMS: [20_000, 1500], TRANSLATE: [20_000, 1500], REVIEW: [60_000, 6000] } as const;
export type Role = keyof typeof ROLES;

export function realModel(role: string, id: string, env: Env, meter: Meter, defaults: readonly [number, number] = [60_000, 4000]): Model {
  const provider = id.split('/')[0] ?? '';
  const p = PROVIDERS[provider];
  const baseUrl = env[`${provider.toUpperCase()}_BASE_URL`] ?? p?.base;
  if (!baseUrl) throw new Error(`${role}_MODEL: unknown provider "${provider}". Known: ${Object.keys(PROVIDERS).join(', ')}, or set ${provider.toUpperCase()}_BASE_URL.`);
  const keyName = p?.key ?? `${provider.toUpperCase()}_API_KEY`;
  const apiKey = env[keyName];
  if (!apiKey) throw new Error(`${role}_MODEL is ${id}, but ${keyName} is not set.`);
  return chatModel({
    id, apiKey, baseUrl, meter,
    timeoutMs: Number(env[`${role}_TIMEOUT_MS`] ?? defaults[0]),
    maxTokens: Number(env[`${role}_MAX_TOKENS`] ?? defaults[1]),
    effort: env[`${role}_EFFORT`],
    format: env.TOOL_FORMAT === 'json' ? 'json' : 'tools',
  });
}

export function parsePrices(env: Env): Prices {
  if (!env.MODEL_PRICES) return {};
  const raw = env.MODEL_PRICES.trim().startsWith('{') ? env.MODEL_PRICES : readFileSync(env.MODEL_PRICES, 'utf8');
  return JSON.parse(raw) as Prices;
}

export function build(root: string, env: Env = process.env) {
  const meter = new Meter(parsePrices(env));
  const mocks: Record<Role, () => Model> = {
    AGENT: () => new MockAgent(), SCREEN: () => new MockScreener(), VERIFY: () => new MockChecker(),
    CLAIMS: () => new MockClaims(), TRANSLATE: () => new MockTranslator(), REVIEW: () => new MockReviewer(),
  };
  // The three small checks follow SCREEN_MODEL unless they are set on their own.
  const fallback = (r: Role): string | undefined => (r === 'VERIFY' || r === 'CLAIMS' || r === 'TRANSLATE' ? env.SCREEN_MODEL : undefined);
  const ids = Object.fromEntries((Object.keys(ROLES) as Role[]).map((r) => [r, env[`${r}_MODEL`] ?? fallback(r) ?? 'mock'])) as Record<Role, string>;
  const model = (r: Role): Model => (ids[r] === 'mock' ? mocks[r]() : realModel(r, ids[r], env, meter, ROLES[r]));
  const hedgeMs = Number(env.REVIEW_HEDGE_MS ?? 20_000);
  const reviewer = ids.REVIEW !== 'mock' && hedgeMs > 0 ? hedged(model('REVIEW'), hedgeMs) : model('REVIEW');
  const notes = loadNotes(`${root}skills`);
  const secret = env.CONSULT_STATE_SECRET ?? '';
  const deps: Deps = {
    protocols: loadProtocols(`${root}protocols`),
    records: MemoryRecords.fromDir(`${root}data/records`),
    agent: model('AGENT'), screener: model('SCREEN'), checker: model('VERIFY'), claims: model('CLAIMS'), translator: model('TRANSLATE'), reviewer,
    secret, notes: (id) => notes[id],
  };
  const warnings: string[] = [];
  if (ids.AGENT !== 'mock' && ids.REVIEW !== 'mock' && ids.AGENT.split('/')[0] === ids.REVIEW.split('/')[0]) {
    warnings.push('The agent and the reviewer run on the same provider. The second opinion is more independent on a different one.');
  }
  if (Object.values(ids).some((id) => id !== 'mock') && Object.values(ids).some((id) => id === 'mock')) {
    warnings.push('Some jobs use real models and some use stand-ins. Results from a mixed setup mean little.');
  }
  const models = { agent: ids.AGENT, screen: ids.SCREEN, verify: ids.VERIFY, claims: ids.CLAIMS, translate: ids.TRANSLATE, review: ids.REVIEW, toolFormat: env.TOOL_FORMAT === 'json' ? 'json' : 'tools', reviewHedgeMs: hedgeMs };
  return { deps, meter, models, warnings };
}
