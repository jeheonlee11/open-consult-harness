import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evalCond, factsIn } from '../src/logic.ts';
import { decide, loadProtocols } from '../src/protocol.ts';
import type { Fact, FactValue } from '../src/types.ts';

const uti = loadProtocols(new URL('../protocols', import.meta.url).pathname).uti!;
const chart = (o: Record<string, FactValue>): Record<string, Fact> =>
  Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value, source: 'patient' as const, quote: 'q', turn: 1 }]));

/** A complete chart that the pathway treats: every exclusion answered "no". */
const baseline = (): Record<string, FactValue> => {
  const o: Record<string, FactValue> = {};
  for (const [id, def] of Object.entries(uti.facts)) if (def.type === 'bool') o[id] = false;
  return { ...o, sex: 'female', age: 30, pregnant: 'no', dysuria: true, cloudy_urine: true, severity: 'moderate_severe' };
};

test('conditions are three-valued', () => {
  const get = (m: Record<string, FactValue>) => (f: string) => m[f] ?? null;
  assert.equal(evalCond({ any: [{ fact: 'a', is: true }, { fact: 'b', is: true }] }, get({ a: true })).v, true);
  assert.deepEqual(evalCond({ any: [{ fact: 'a', is: true }, { fact: 'b', is: true }] }, get({ a: false })), { v: null, missing: ['b'] });
  assert.equal(evalCond({ all: [{ fact: 'a', is: true }, { fact: 'b', is: true }] }, get({ a: false })).v, false);
  assert.deepEqual(evalCond({ all: [{ fact: 'a', is: true }, { fact: 'b', is: true }] }, get({})).missing, ['a']);
  assert.equal(evalCond({ not: { fact: 'a', is: 'no' } }, get({})).v, null);
  assert.equal(evalCond({ not: { fact: 'a', is: 'no' } }, get({ a: 'unsure' })).v, true);
  assert.equal(evalCond({ count: ['a', 'b', 'c'], min: 2 }, get({ a: true, b: true })).v, true);
  assert.equal(evalCond({ count: ['a', 'b', 'c'], min: 2 }, get({ a: false, b: false })).v, false);
  assert.deepEqual(evalCond({ count: ['a', 'b', 'c'], min: 2 }, get({ a: true, b: false })), { v: null, missing: ['c'] });
  assert.equal(evalCond({ fact: 'age', lt: 16 }, get({ age: 15 })).v, true);
  assert.equal(evalCond({ fact: 'age', gte: 65 }, get({ age: 64 })).v, false);
});

test('an empty chart asks about serious illness first and never decides', () => {
  const v = decide(uti, {});
  assert.equal(v.status, 'needs_more');
  assert.equal(v.status === 'needs_more' && v.missing[0], 'severely_unwell');
});

test('a proven emergency ends at once, whatever else is unknown', () => {
  const v = decide(uti, chart({ severely_unwell: true }));
  assert.deepEqual([v.status, v.status === 'decided' && v.ending], ['decided', 'emergency']);
});

test('the complete baseline chart is supplied', () => {
  const v = decide(uti, chart(baseline()));
  assert.equal(v.status === 'decided' && v.ending, 'supply');
});

test('fail closed: removing any single fact from the baseline never leaves a supply', () => {
  const used = new Set(uti.rules.flatMap((r) => factsIn(r.when)));
  for (const id of used) {
    if (id === 'new_nocturia') continue; // two key signs are already present, so the third cannot change the count
    const b = baseline();
    delete b[id];
    const v = decide(uti, chart(b));
    assert.notEqual(v.status === 'decided' && v.ending, 'supply', `supply with ${id} unknown`);
  }
});

test('every exclusion, flipped on its own, blocks supply with the ending its rule names', () => {
  const expected: Record<string, string> = {
    severely_unwell: 'emergency', kidney_pain: 'refer_same_day', fever_or_chills: 'refer_same_day', flu_like: 'refer_same_day',
    vomiting: 'refer_same_day', immunosuppressed: 'refer_same_day', sti_possible: 'refer_same_day',
    breastfeeding: 'refer_routine', vaginal_discharge: 'refer_routine', urethral_irritation: 'refer_routine',
    menopause_symptoms: 'refer_routine', catheter: 'refer_routine', recurrent_uti: 'refer_routine',
    recent_uti_antibiotic: 'refer_routine', recent_hospital_or_care_home: 'refer_routine',
    excluded_condition: 'refer_routine', nitrofurantoin_unsuitable: 'refer_routine',
  };
  for (const [id, ending] of Object.entries(expected)) {
    const v = decide(uti, chart({ ...baseline(), [id]: true }));
    assert.equal(v.status === 'decided' && v.ending, ending, id);
  }
  // Every bool fact that is not a key sign must be one of the exclusions above.
  const bools = Object.entries(uti.facts).filter(([, d]) => d.type === 'bool').map(([id]) => id);
  assert.deepEqual(bools.filter((id) => !expected[id]).sort(), ['cloudy_urine', 'dysuria', 'new_nocturia']);
});

test('age, sex, pregnancy and symptom boundaries', () => {
  const end = (o: Record<string, FactValue>) => {
    const v = decide(uti, chart({ ...baseline(), ...o }));
    return v.status === 'decided' ? v.ending : v.status;
  };
  assert.equal(end({ age: 15 }), 'refer_routine');
  assert.equal(end({ age: 16 }), 'supply');
  assert.equal(end({ age: 64 }), 'supply');
  assert.equal(end({ age: 65 }), 'refer_routine');
  assert.equal(end({ sex: 'male' }), 'refer_routine');
  assert.equal(end({ pregnant: 'yes' }), 'refer_same_day');
  assert.equal(end({ pregnant: 'unsure' }), 'refer_same_day');
  assert.equal(end({ severity: 'mild' }), 'self_care');
  assert.equal(end({ cloudy_urine: false }), 'refer_routine');
  assert.equal(end({ cloudy_urine: false, dysuria: false }), 'self_care');
  assert.equal(end({ new_nocturia: true }), 'supply');
  // Two reasons at once: the more cautious ending wins.
  assert.equal(end({ sex: 'male', vomiting: true }), 'refer_same_day');
});

test('a male patient is never asked about pregnancy', () => {
  const v = decide(uti, chart({ severely_unwell: false, sex: 'male' }));
  assert.equal(v.status, 'needs_more');
  assert.ok(v.status === 'needs_more' && !v.missing.includes('pregnant'));
});

test('a routine referral still waits until same-day and emergency signs are ruled out', () => {
  const v = decide(uti, chart({ sex: 'male' }));
  assert.equal(v.status, 'needs_more');
  assert.ok(v.status === 'needs_more' && v.leaning === 'refer_routine' && v.missing.includes('kidney_pain'));
});
