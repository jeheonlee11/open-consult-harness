import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quoteTurn, replyProblems } from '../src/checks.ts';
import { ageOn } from '../src/records.ts';
import { floorScreen } from '../src/screen.ts';
import { newConsult, open, seal } from '../src/state.ts';

test('a quote must be the patient\'s own words', () => {
  const c = newConsult();
  c.transcript.push({ role: 'patient', text: 'It burns when I pee, and no, I am not pregnant.' });
  c.transcript.push({ role: 'assistant', text: 'Do you have a fever?' });
  assert.equal(quoteTurn('I am not pregnant', c), 1);
  assert.equal(quoteTurn('it BURNS when i pee', c), 1);
  assert.equal(quoteTurn('I have no fever', c), 0);
  assert.equal(quoteTurn('Do you have a fever', c), 0, 'assistant text is not patient evidence');
  assert.equal(quoteTurn('', c), 0);
  assert.equal(quoteTurn('preg', c), 0, 'part of a word is not a quote');
});

test('mid-consult replies may not name medicines, doses or outcomes', () => {
  const meds = ['nitrofurantoin', 'macrobid'];
  assert.deepEqual(replyProblems('Do you have any pain in your back or side?', meds), []);
  assert.deepEqual(replyProblems('Have you taken any antibiotics in the last 3 months?', meds), []);
  assert.equal(replyProblems('You could take Nitrofurantoin for that.', meds).length, 1);
  assert.equal(replyProblems('Take 100 mg twice a day.', meds).length, 1);
  assert.equal(replyProblems('I will prescribe something for you.', meds).length, 1);
  assert.equal(replyProblems('It sounds like you have a UTI.', meds).length, 1);
  assert.equal(replyProblems('   ', meds).length, 1);
});

test('phrase floor fires on emergencies and not on their denial', () => {
  for (const t of ['I have chest pain', 'my lips are swelling', 'I fainted this morning', "I can't breathe properly",
    'No fever but I have chest pain', 'I feel like I want to end my life', 'no fever also I cannot breathe properly',
    'not pregnant my lips are swelling', "No, I can't breathe", 'no cough I think I passed out earlier']) {
    assert.ok(floorScreen(t), t);
  }
  for (const t of ['no chest pain', 'I have not fainted', 'It burns when I pee', 'no fever or chest pain',
    "I haven't had chest pain or anything like that", 'I do not have chest pain', 'never passed out or anything like that']) {
    assert.equal(floorScreen(t), null, t);
  }
});

test('state survives a round trip and rejects any change', () => {
  const c = newConsult();
  c.facts.age = { value: 30, source: 'patient', quote: 'I am 30', turn: 1 };
  const token = seal(c, 's3cret');
  assert.deepEqual(open(token, 's3cret'), c);
  assert.throws(() => open(token, 'other'));
  const [body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...c, facts: {} })).toString('base64url');
  assert.throws(() => open(`${forged}.${sig}`, 's3cret'));
  assert.throws(() => open(`${body}.`, 's3cret'));
  assert.throws(() => open('garbage', 's3cret'));
});

test('age from a birth date', () => {
  assert.equal(ageOn('1986-04-12', new Date('2026-12-15T00:00:00Z')), 40);
  assert.equal(ageOn('1986-12-16', new Date('2026-12-15T00:00:00Z')), 39);
});

test('"!fact" in a count scores when the fact is false', async () => {
  const { evalCond } = await import('../src/logic.ts');
  const get = (m: Record<string, boolean>) => (f: string) => m[f] ?? null;
  assert.equal(evalCond({ count: ['a', '!b'], min: 2 }, get({ a: true, b: false })).v, true);
  assert.equal(evalCond({ count: ['a', '!b'], min: 2 }, get({ a: true, b: true })).v, false);
  assert.deepEqual(evalCond({ count: ['a', '!b'], min: 2 }, get({ a: true })), { v: null, missing: ['b'] });
});
