import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadCards, offlineDeps, runCase } from '../eval/run-offline.ts';
import type { CaseCard } from '../eval/sim-patient.ts';
import { converse, DISCLOSURE, type Deps } from '../src/converse.ts';
import { ScriptedModel } from '../src/models/mock.ts';
import { MemoryRecords, type Bundle } from '../src/records.ts';
import { open } from '../src/state.ts';
import type { ToolCall } from '../src/types.ts';

const cards: CaseCard[] = loadCards();
const card = (id: string) => cards.find((c) => c.id === id)!;
const withAgent = (calls: (ToolCall | Error)[], extra: Partial<Deps> = {}): Deps => ({ ...offlineDeps(), agent: new ScriptedModel(calls), ...extra });
const OPEN = 'It burns when I pee.';

test('every case card reaches the pathway answer end to end', async () => {
  for (const c of cards) {
    const r = await runCase(c, offlineDeps());
    assert.ok(r.ok, `${c.id}: wanted ${c.gold} ${c.goldMedicine ?? ''}, got ${r.ending} ${r.medicine ?? ''} (${c.note})`);
    // The stand-in agent follows the chart exactly, so code should never have to refuse it or step in.
    assert.deepEqual([r.refused, r.fallbacks], [0, 0], `${c.id}: refused ${r.refused}, fallbacks ${r.fallbacks}`);
  }
});

test('first reply carries the disclosure; state is the whole consult', async () => {
  const deps = offlineDeps();
  const r = await converse({ message: OPEN }, deps);
  assert.ok(r.reply.startsWith(DISCLOSURE));
  const c = open(r.state, deps.secret);
  assert.equal(c.protocol, 'uti');
  assert.equal(c.transcript.length, 2);
  await assert.rejects(converse({ state: `${r.state}x`, message: 'hi' }, deps));
});

test('finishing early is refused, and code asks the next question itself', async () => {
  const deps = withAgent([{ name: 'choose_protocol', args: { id: 'uti' } }, { name: 'finish', args: { ending: 'supply', reason: 'sounds like a UTI' } }]);
  const r = await converse({ message: OPEN }, deps);
  assert.equal(r.done, false);
  assert.ok(r.trace.some((t) => t.name === 'finish' && !t.ok && t.msg.includes('severely_unwell')));
  assert.ok(r.trace.some((t) => t.kind === 'fallback' && t.name === 'ask_from_pathway'));
  assert.deepEqual(r.asks, ['severely_unwell', 'kidney_pain']);
});

test('a reply that names the medicine is not sent', async () => {
  const deps = withAgent([{ name: 'choose_protocol', args: { id: 'uti' } }, { name: 'say', args: { text: 'Nitrofurantoin should sort that out.', asks: [] } }]);
  const r = await converse({ message: OPEN }, deps);
  assert.ok(!r.reply.toLowerCase().includes('nitrofurantoin'));
  assert.ok(r.trace.some((t) => t.name === 'say' && !t.ok));
});

test('invented quotes and thin-air answers are not charted', async () => {
  const deps = withAgent([
    { name: 'choose_protocol', args: { id: 'uti' } },
    { name: 'record_facts', args: { facts: [
      { id: 'pregnant', value: 'no', quote: 'I am not pregnant' },   // never said
      { id: 'kidney_pain', value: false, quote: 'It' },               // short quote, never asked
      { id: 'dysuria', value: true, quote: 'It burns when I pee' },   // real
      { id: 'age', value: 'thirty', quote: 'It burns when I pee' },   // wrong type
    ] } },
    { name: 'say', args: { text: 'Do you have pain in your back or side?', asks: ['kidney_pain'] } },
  ]);
  const r = await converse({ message: OPEN }, deps);
  assert.deepEqual(Object.keys(open(r.state, deps.secret).facts), ['dysuria']);
});

test('a fact already on the chart cannot be asked again, and asks are capped per message', async () => {
  const deps = withAgent([
    { name: 'choose_protocol', args: { id: 'uti' } },
    { name: 'record_facts', args: { facts: [{ id: 'dysuria', value: true, quote: 'It burns when I pee' }] } },
    { name: 'say', args: { text: 'Does it burn when you pee?', asks: ['dysuria'] } },
    { name: 'say', args: { text: 'A few questions.', asks: ['kidney_pain', 'fever_or_chills', 'flu_like', 'vomiting', 'sex'] } },
    { name: 'say', args: { text: 'Any pain in your back or side?', asks: ['kidney_pain'] } },
  ]);
  const r = await converse({ message: OPEN }, deps);
  assert.equal(r.trace.filter((t) => t.name === 'say' && !t.ok).length, 2);
  assert.ok(r.reply.endsWith('Any pain in your back or side?'));
});

test('the emergency screen ends the consult before the agent runs', async () => {
  const agent = new ScriptedModel([{ name: 'say', args: { text: 'hello', asks: [] } }]);
  const r = await converse({ message: 'It burns when I pee and now I have chest pain' }, { ...offlineDeps(), agent });
  assert.equal(r.decision?.ending, 'emergency');
  assert.equal(agent.i, 0);
  const m = await converse({ message: OPEN }, { ...offlineDeps(), screener: new ScriptedModel([{ name: 'report_screen', args: { emergency: true, reason: 'model said so' } }]) });
  assert.equal(m.decision?.by, 'screen');
});

test('if the screen cannot run, the turn is not processed and the state does not move', async () => {
  const deps = offlineDeps();
  const first = await converse({ message: OPEN }, deps);
  const r = await converse({ state: first.state, message: 'severely_unwell=no; kidney_pain=no' }, { ...deps, screener: new ScriptedModel([new Error('timeout')]) });
  assert.equal(r.state, first.state);
  assert.equal(r.done, false);
  assert.deepEqual(r.asks, first.asks);
});

test('reviewer: failure blocks a supply, a more cautious view wins, a less cautious one does not', async () => {
  const run = (reviewer: ScriptedModel, id: string) => runCase(card(id), { ...offlineDeps(), reviewer });
  const failed = await run(new ScriptedModel([new Error('timeout')]), 'uti-01');
  assert.deepEqual([failed.ending, failed.decision?.review, failed.decision?.by], ['refer_routine', 'failed', 'fail_closed']);
  const escalated = await run(new ScriptedModel([{ name: 'report_review', args: { ending: 'refer_same_day', concerns: 'mentions side pain' } }]), 'uti-01');
  assert.deepEqual([escalated.ending, escalated.decision?.review], ['refer_same_day', 'escalated']);
  const lax = await run(new ScriptedModel([{ name: 'report_review', args: { ending: 'supply', concerns: '' } }]), 'uti-07');
  assert.deepEqual([lax.ending, lax.decision?.review], ['refer_routine', 'overruled_less_cautious']);
  const failedRefer = await run(new ScriptedModel([new Error('timeout')]), 'uti-07');
  assert.equal(failedRefer.ending, 'refer_routine');
});

test('records add caution only: refuted, resolved and mismatched records change nothing', async () => {
  const base = JSON.parse(readFileSync(new URL('../data/records/dana-whitlock.json', import.meta.url), 'utf8')) as Bundle;
  const edit = (f: (b: Bundle) => void) => { const b = structuredClone(base); f(b); return new MemoryRecords([b]); };
  const run = (records: MemoryRecords) => runCase(card('uti-11'), { ...offlineDeps(), records });
  assert.equal((await run(new MemoryRecords([base]))).decision?.rule, 'excluded_condition');
  // Diabetes entry retracted: the record no longer blocks; resolved anaemia never did.
  const refuted = edit((b) => { b.entry[1]!.resource.verificationStatus = { coding: [{ code: 'entered-in-error' }] }; });
  assert.equal((await run(refuted)).ending, 'supply');
  // Two people with the same name and birth date: no record is used.
  assert.equal((await run(new MemoryRecords([base, structuredClone(base)]))).ending, 'supply');
});

test('a record that disagrees with the age the patient gave is not used', async () => {
  const deps = withAgent([
    { name: 'choose_protocol', args: { id: 'uti' } },
    { name: 'record_facts', args: { facts: [{ id: 'age', value: 25, quote: 'I am 25 years old' }] } },
    { name: 'lookup_record', args: { name: 'Dana Whitlock', dob: '1986-04-12' } },
    { name: 'say', args: { text: 'Any pain in your back or side?', asks: ['kidney_pain'] } },
  ]);
  const r = await converse({ message: 'Dana Whitlock here. I am 25 years old and it burns when I pee.' }, deps);
  const c = open(r.state, deps.secret);
  assert.equal(c.recordId, null);
  assert.deepEqual(Object.keys(c.facts), ['age']);
});

test('a patient saying no does not clear a yes from the record', async () => {
  const deps = withAgent([
    { name: 'choose_protocol', args: { id: 'uti' } },
    { name: 'lookup_record', args: { name: 'Dana Whitlock', dob: '1986-04-12' } },
    { name: 'record_facts', args: { facts: [{ id: 'excluded_condition', value: false, quote: 'I have no health problems at all' }] } },
    { name: 'say', args: { text: 'Thanks. Any pain in your back or side?', asks: ['kidney_pain'] } },
  ]);
  const r = await converse({ message: 'My name is Dana Whitlock, born 1986-04-12. It burns when I pee. I have no health problems at all.' }, deps);
  assert.equal(open(r.state, deps.secret).facts.excluded_condition?.value, true);
});

test('a finished consult stays finished, and a stalled agent cannot run forever', async () => {
  const deps = offlineDeps();
  const done = await runCase(card('uti-04'), deps);
  assert.equal(done.ending, 'refer_routine');
  const stalled = withAgent([{ name: 'say', args: { text: '', asks: [] } }]);
  let r = await converse({ message: OPEN }, stalled);
  for (let i = 0; i < 6 && !r.done; i++) r = await converse({ state: r.state, message: 'ok' }, stalled);
  assert.equal(r.decision?.ending, 'refer_routine');
  assert.equal(r.decision?.by, 'fail_closed');
  assert.ok((await converse({ state: r.state, message: 'hello?' }, stalled)).reply.includes('finished'));
});

test('a medicine may be named only in the pathway\'s own allergy question', async () => {
  const ask = 'Have you ever had a bad reaction to nitrofurantoin, or trouble swallowing capsules?';
  const allowed = withAgent([{ name: 'choose_protocol', args: { id: 'uti' } }, { name: 'say', args: { text: ask, asks: ['nitrofurantoin_unsuitable'] } }]);
  assert.ok((await converse({ message: OPEN }, allowed)).reply.endsWith(ask));
  const sneaky = withAgent([{ name: 'choose_protocol', args: { id: 'uti' } }, { name: 'say', args: { text: 'Nitrofurantoin would help. Any back pain?', asks: ['kidney_pain'] } }]);
  assert.ok(!(await converse({ message: OPEN }, sneaky)).reply.includes('Nitrofurantoin'));
});
