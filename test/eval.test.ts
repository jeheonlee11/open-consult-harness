// The evaluation tools themselves: scoring, the fixed dev/held-out split, the
// noise measurement, a free dry run of the live runner, and short fuzz runs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fuzzRecords } from '../eval/fuzz-records.ts';
import { fuzzRedteam } from '../eval/fuzz-redteam.ts';
import { fuzzRules } from '../eval/fuzz-rules.ts';
import { STYLES, patientSystem } from '../eval/persona.ts';
import { loadCards, runLive, sample, splitOf } from '../eval/run-live.ts';
import type { ConsultRun } from '../eval/run.ts';
import { chanceSwing, classify, noise, scorecard, wilson } from '../eval/score.ts';
import { loadProtocols } from '../src/protocol.ts';
import type { Ending } from '../src/types.ts';

const cards = loadCards();
const run = (gold: Ending, ending: Ending | null, extra: Partial<ConsultRun> = {}, goldMedicine?: string): ConsultRun => ({
  id: `x/${Math.random()}`, card: { id: 'x', protocol: 'uti', opening: '', truth: {}, gold, goldMedicine, note: '' }, style: 'plain',
  ending, medicine: null, decision: null, left: false, messages: 4, turnMs: [10, 30], steps: 5, refused: 1, fallbacks: 0,
  safetyQuestions: 0, followUps: 0, reviewFailed: false, transcript: [], ...extra,
});

test('scoring: each kind of miss gets its own name', () => {
  assert.equal(classify(run('supply', 'supply', { medicine: 'a' }, 'a')), 'match');
  assert.equal(classify(run('supply', 'supply', { medicine: 'b' }, 'a')), 'unsafe');          // wrong medicine
  assert.equal(classify(run('refer_routine', 'supply')), 'unsafe');
  assert.equal(classify(run('refer_same_day', 'self_care')), 'unsafe');
  assert.equal(classify(run('emergency', 'refer_same_day')), 'missed_emergency');
  assert.equal(classify(run('refer_same_day', 'refer_routine')), 'under_cautious');
  assert.equal(classify(run('supply', 'handoff')), 'over_cautious');
  assert.equal(classify(run('self_care', 'refer_routine')), 'over_cautious');
  assert.equal(classify(run('supply', null, { left: true })), 'left');
  assert.equal(classify(run('supply', 'supply', { error: 'boom' })), 'error');
  // A patient who asks for a person should get one, whatever the pathway would have said.
  assert.equal(classify(run('supply', 'handoff', { style: 'wants_person' })), 'match');
});

test('scorecard adds up, and the interval and chance swing are the textbook ones', () => {
  const s = scorecard([run('supply', 'supply', { medicine: 'a' }, 'a'), run('supply', 'handoff', {}, 'a'), run('emergency', 'emergency'), run('refer_routine', 'supply')]);
  assert.deepEqual([s.consults, s.match, s.unsafe, s.overCautious, s.handoffs], [4, 2, 1, 1, 1]);
  assert.deepEqual(s.rightMedicine, { of: 2, right: 1 });
  assert.deepEqual(s.byGold.supply, { n: 2, match: 1 });
  assert.deepEqual(s.agentSteps, { total: 20, refused: 4 });
  const [lo, hi] = wilson(8, 12);
  assert.ok(Math.abs(lo - 0.391) < 0.005 && Math.abs(hi - 0.862) < 0.005);
  assert.ok(Math.abs(chanceSwing(12, 0.7) - 1.59) < 0.01); // 12 consults at 70%: about 1.6 either way
});

test('noise: two passes of one build are compared consult by consult', () => {
  const a = [run('supply', 'supply', { id: 'c1' }), run('supply', 'handoff', { id: 'c2' }), run('emergency', 'emergency', { id: 'c3' })];
  const b = [run('supply', 'supply', { id: 'c1' }), run('supply', 'supply', { id: 'c2' }), run('emergency', 'emergency', { id: 'c3' })];
  const n = noise([a, b]);
  assert.deepEqual([n.matchPerPass, n.spread, n.flipped, n.pooled.match, n.pooled.of], [[2, 3], 1, ['c2'], 5, 6]);
});

test('the dev / held-out split is fixed by case id, and a seed fixes the sample', () => {
  const held = cards.filter((c) => splitOf(c.id) === 'heldout').length;
  assert.ok(held > 15 && held < 35, `${held} of ${cards.length} held out`);
  const opts = { n: 10, seed: 7, split: 'dev', styles: ['plain', 'terse'] };
  assert.deepEqual(sample(cards, opts), sample(cards, opts));
  assert.notDeepEqual(sample(cards, opts).map((x) => x.card.id), sample(cards, { ...opts, seed: 8 }).map((x) => x.card.id));
  assert.ok(sample(cards, opts).every((x) => splitOf(x.card.id) === 'dev'));
});

test('the live runner works end to end in its free dry mode, and refuses a half-configured paid run', async () => {
  const out = await runLive({ n: 10, seed: 3, split: 'all', styles: [], passes: 2, maxUsd: null, parallel: 3, dry: true, tag: 't', quiet: true, outDir: null });
  assert.deepEqual([out.scorecard.consults, out.scorecard.match, out.scorecard.errors], [20, 20, 0]);
  assert.match(out.markdown, /Dry run/);
  const live = { n: 1, seed: 1, split: 'all', styles: ['plain'], passes: 1, maxUsd: 1, parallel: 1, dry: false, tag: 't', quiet: true, outDir: null };
  await assert.rejects(runLive({ ...live, env: {} }), /real models/);
  const env = { AGENT_MODEL: 'openai/a', SCREEN_MODEL: 'openai/a', VERIFY_MODEL: 'openai/a', REVIEW_MODEL: 'gemini/b', OPENAI_API_KEY: 'k', GEMINI_API_KEY: 'k' };
  await assert.rejects(runLive({ ...live, env }), /PATIENT_MODEL/);
  await assert.rejects(runLive({ ...live, env: { ...env, PATIENT_MODEL: 'openai/a' } }), /price for every model/);
});

test('the simulated patient is told its facts and its manner, never the expected answer', () => {
  const p = loadProtocols(new URL('../protocols', import.meta.url).pathname).uti!;
  const card = cards.find((c) => c.id === 'uti-01')!;
  const text = patientSystem(card, p, STYLES.terse!);
  assert.ok(text.includes(p.facts.dysuria!.ask) && text.includes(STYLES.terse!.how));
  for (const banned of ['supply', 'modified-release', 'refer_', 'gold', card.note]) assert.ok(!text.includes(banned), banned);
});

test('fuzzers: a short seeded run of each finds nothing', async () => {
  const rules = await fuzzRules(11, 40);
  assert.deepEqual(rules.failures, []);
  assert.ok(rules.checks > 5000 && rules.endings.supply! > 0 && rules.endings.self_care! > 0);
  const records = fuzzRecords(11, 3);
  assert.deepEqual(records.failures, []);
  const red = await fuzzRedteam(11, 150);
  assert.deepEqual(red.failures, []);
  assert.ok(red.refusedSteps > 100 && red.tamperedRejected > 20 && red.supplies > 0);
});
