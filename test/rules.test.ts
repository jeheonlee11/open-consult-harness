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
  const used = new Set(uti.rules.flatMap((r) => factsIn(r.when, uti.defs)));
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

// --- Properties that must hold for every pathway file, present and future ---
import { loadCards } from '../eval/run-offline.ts';
import { caution } from '../src/types.ts';

const all = loadProtocols(new URL('../protocols', import.meta.url).pathname);

for (const p of Object.values(all)) {
  /** Facts that only ever appear in rules more cautious than self-care: the exclusions and red flags. */
  const inRules = (pick: (e: string) => boolean) =>
    new Set(p.rules.filter((r) => pick(r.ending)).flatMap((r) => factsIn(r.when, p.defs)));
  const guarded = inRules((e) => caution(e as never) > caution('self_care'));
  const treating = inRules((e) => e === 'supply' || e === 'self_care');
  const guardOnly = [...guarded].filter((f) => !treating.has(f));
  const supplyCards = loadCards().filter((c) => c.protocol === p.id && c.gold === 'supply');

  const supplies = p.rules.some((r) => r.ending === 'supply');
  test(`${p.id}: has supply cases to test against, or never supplies`, () => assert.equal(supplyCards.length > 0, supplies));

  test(`${p.id}: no supply while any red flag or exclusion is unknown, or answered yes`, () => {
    for (const card of supplyCards) {
      const full: Record<string, FactValue> = {};
      for (const [id, def] of Object.entries(p.facts)) if (def.type === 'bool') full[id] = false;
      Object.assign(full, card.truth);
      const base = decide(p, chart(full));
      assert.equal(base.status === 'decided' && base.ending, 'supply', card.id);
      for (const id of guardOnly) {
        const without = { ...full };
        delete without[id];
        const v = decide(p, chart(without));
        // Gate-first conditions may make a later fact irrelevant (pregnancy for a man); anything else must block.
        const def = p.facts[id]!;
        const others: FactValue[] = def.type === 'bool' ? [true] : def.type === 'enum' ? def.values! : [0, 17, 70, 100];
        const matters = others.some((val) => {
          const alt = decide(p, chart({ ...without, [id]: val }));
          return !(alt.status === 'decided' && alt.ending === 'supply');
        });
        if (!matters) continue;
        assert.notEqual(v.status === 'decided' && v.ending, 'supply', `${card.id}: supply with ${id} unknown`);
        if (p.facts[id]!.type === 'bool') {
          const yes = decide(p, chart({ ...full, [id]: true }));
          assert.ok(yes.status === 'decided' && caution(yes.ending) > caution('self_care'), `${card.id}: ${id}=yes did not refer`);
        }
      }
    }
  });

  test(`${p.id}: every rule can fire, and every medicine is used by a rule`, () => {
    const fired = new Set(loadCards().filter((c) => c.protocol === p.id).map((card) => {
      const full: Record<string, FactValue> = {};
      for (const [id, def] of Object.entries(p.facts)) if (def.type === 'bool') full[id] = false;
      const v = decide(p, chart({ ...full, ...card.truth }));
      return v.status === 'decided' ? v.rule : '';
    }));
    for (const m of Object.keys(p.medicines)) assert.ok(p.rules.some((r) => r.medicine === m), `medicine ${m} unused`);
    for (const r of p.rules.filter((x) => x.ending === 'supply')) assert.ok(fired.has(r.id), `no case card reaches ${r.id}`);
  });
}
