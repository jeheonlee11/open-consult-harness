// The parts of a turn that sit around the agent: the safety question, the
// closing question, a request for a person, the second check, the blind
// reviewer with its follow-ups, and the final gate.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCards, offlineDeps } from '../eval/run-offline.ts';
import { answer, type CaseCard } from '../eval/sim-patient.ts';
import { converse, TEXT, type Deps, type TurnResult } from '../src/converse.ts';
import { MockReviewer, ScriptedModel } from '../src/models/mock.ts';
import { GENERIC_SAFETY_QUESTION } from '../src/screen.ts';
import { gateProblems } from '../src/settle.ts';
import { open } from '../src/state.ts';
import type { Decision, Model, ToolCall } from '../src/types.ts';

const cards = loadCards();
const card = (id: string, truth: CaseCard['truth'] = {}): CaseCard => {
  const c = cards.find((x) => x.id === id)!;
  return { ...c, truth: { ...c.truth, ...truth } };
};

/** Plays a case card to the end and keeps every turn. */
async function play(c: CaseCard, deps: Deps, say?: (turn: number, r: TurnResult) => string | undefined) {
  const turns: TurnResult[] = [await converse({ message: c.opening }, deps)];
  while (!turns.at(-1)!.done && turns.length < 30) {
    const r = turns.at(-1)!;
    const message = say?.(turns.length, r) ?? answer(c, deps.protocols[c.protocol]!, r.asks);
    turns.push(await converse({ state: r.state, message }, deps));
  }
  return { turns, last: turns.at(-1)!, decision: turns.at(-1)!.decision as Decision };
}

type Item = { rule: string; status: string; unsettled?: string[] };
/** A reviewer that starts from the correct item answers and lets a test change them. `n` counts its calls. */
const reviewer = (edit: (items: Item[], n: number) => Record<string, unknown> | void): Model => {
  let n = 0;
  return {
    name: 'test-reviewer',
    async call(req) {
      const out = await new MockReviewer().call(req);
      const extra = edit(out.args.items as Item[], n++);
      return { ...out, args: { ...out.args, ...(extra ?? {}) } };
    },
  };
};
const set = (items: Item[], rule: string, status: string, unsettled?: string[]) => {
  const it = items.find((i) => i.rule === rule)!;
  it.status = status;
  if (unsettled) it.unsettled = unsettled;
};
const screenSays = (...a: Record<string, unknown>[]): ScriptedModel =>
  new ScriptedModel(a.map((args) => ({ name: 'report_screen', args: { emergency: false, reason: '', question: '', open_question: 'none', ...args } }) as ToolCall));

// ---- safety question -------------------------------------------------------

test('a safety question goes out first and alone, and an unanswered one ends as urgent', async () => {
  const q = 'Is the pain spreading to your back, and do you feel shivery or very unwell?';
  const deps = { ...offlineDeps(), screener: screenSays({ question: q }, { open_question: 'not_answered' }, { open_question: 'not_answered' }) };
  const a = await converse({ message: 'It burns when I pee and I feel really strange.' }, deps);
  assert.ok(a.reply.endsWith(q) && a.safetyQuestion && a.asks.length === 0);
  // The agent still charted what it could: the pathway is chosen, but its own message was not sent.
  assert.equal(open(a.state, deps.secret).protocol, 'uti');
  assert.ok(!a.trace.some((t) => t.name === 'say'));
  const b = await converse({ state: a.state, message: 'anyway can I get antibiotics' }, deps);
  assert.equal(b.reply, q);
  const c = await converse({ state: b.state, message: 'hello??' }, deps);
  assert.deepEqual([c.decision?.ending, c.decision?.rule, c.reply], ['emergency', 'safety_question_unanswered', TEXT.safetyUnanswered]);
});

test('once the safety question is answered the consult carries on; a bad question is replaced by a fixed one', async () => {
  const deps = { ...offlineDeps(), screener: screenSays({ question: 'Take 500 mg of paracetamol now' }, { open_question: 'answered_no_emergency' }) };
  const a = await converse({ message: 'It burns when I pee and I feel odd.' }, deps);
  assert.ok(a.reply.endsWith(GENERIC_SAFETY_QUESTION));
  const b = await converse({ state: a.state, message: 'No, none of those.' }, deps);
  assert.ok(!b.safetyQuestion && b.asks.length > 0);
  assert.equal(open(b.state, deps.secret).safety, null);
});

test('while a safety question is open the agent cannot send a message or finish', async () => {
  const agent = new ScriptedModel([{ name: 'say', args: { text: 'Any back pain?', asks: [] } }, { name: 'finish', args: { ending: 'refer_routine', reason: 'x' } }]);
  const r = await converse({ message: 'I feel odd.' }, { ...offlineDeps(), agent, screener: screenSays({ question: 'Are you short of breath?' }) });
  assert.ok(r.reply.endsWith('Are you short of breath?') && !r.done);
  assert.ok(r.trace.filter((t) => t.kind === 'tool').every((t) => !t.ok));
});

// ---- closing question and a request for a person ---------------------------

test('the closing question is asked last and alone, and "something more" goes to a pharmacist', async () => {
  const ok = await play(card('uti-01'), offlineDeps());
  const asked = ok.turns.map((t) => t.asks).filter((a) => a.length);
  assert.deepEqual(asked.at(-1), ['closing_check']);
  assert.equal(asked.flat().filter((a) => a === 'closing_check').length, 1);
  assert.equal(ok.decision.ending, 'supply');
  const more = await play(card('uti-01', { closing_check: 'something_more' }), offlineDeps());
  assert.deepEqual([more.decision.ending, more.decision.rule], ['handoff', 'closing_something_more']);
  // A referral does not wait for the closing question.
  const refer = await play(card('uti-01', { kidney_pain: true }), offlineDeps());
  assert.ok(refer.decision.ending === 'refer_same_day' && !refer.turns.some((t) => t.asks.includes('closing_check')));
});

test('the closing question cannot be asked early or answered before it was asked', async () => {
  const agent = new ScriptedModel([
    { name: 'choose_protocol', args: { id: 'uti' } },
    { name: 'record_facts', args: { facts: [{ id: 'closing_check', value: 'nothing_more', quote: 'It burns when I pee' }] } },
    { name: 'say', args: { text: 'Is there anything else?', asks: ['closing_check'] } },
    { name: 'say', args: { text: 'Do you want to talk to someone?', asks: ['wants_person'] } },
    { name: 'say', args: { text: 'Any pain in your back or side?', asks: ['kidney_pain'] } },
  ]);
  const r = await converse({ message: 'It burns when I pee.' }, { ...offlineDeps(), agent });
  assert.equal(r.trace.filter((t) => t.kind === 'tool' && !t.ok).length, 3);
  assert.deepEqual(Object.keys(open(r.state, 'offline-test-secret').facts), []);
});

test('a patient who asks for a person gets one, without a review and without more questions', async () => {
  const r = await play(card('uti-01'), offlineDeps(), (n) => (n === 2 ? 'Honestly I would rather speak to a pharmacist about this.' : undefined));
  assert.deepEqual([r.decision.ending, r.decision.rule, r.decision.by, r.decision.review], ['handoff', 'patient_asked_for_person', 'patient', 'skipped']);
  assert.equal(r.turns.length, 3);
  assert.equal(r.last.reply, TEXT.handoff);
});

// ---- second check ----------------------------------------------------------

test('an answer that clears a risk is charted only if the second check confirms it', async () => {
  const no = new ScriptedModel([{ name: 'report_check', args: { items: [] } }]);
  const r = await play(card('uti-01'), { ...offlineDeps(), checker: no });
  // "Not pregnant" was never confirmed, so it was asked again and then passed to a person.
  assert.deepEqual([r.decision.ending, r.decision.rule], ['handoff', 'incomplete']);
  assert.ok(!('pregnant' in open(r.last.state, 'offline-test-secret').facts));
  const down = await play(card('uti-01'), { ...offlineDeps(), checker: new ScriptedModel([new Error('timeout')]) });
  assert.equal(down.decision.ending, 'handoff');
});

test('an answer that adds caution does not wait for the second check', async () => {
  const r = await play(card('uti-01', { pregnant: 'yes' }), { ...offlineDeps(), checker: new ScriptedModel([new Error('down')]) });
  assert.deepEqual([r.decision.ending, r.decision.rule], ['refer_same_day', 'pregnancy_possible']);
});

// ---- blind reviewer --------------------------------------------------------

test('reviewer: agreement supplies, a failure or a broken answer hands off, a referral stands on its own', async () => {
  const run = (rev: Model, id = 'uti-01') => play(card(id), { ...offlineDeps(), reviewer: rev });
  const agreed = await run(new MockReviewer());
  assert.deepEqual([agreed.decision.ending, agreed.decision.medicine, agreed.decision.review], ['supply', 'nitrofurantoin', 'agreed']);
  const failed = await run(new ScriptedModel([new Error('timeout')]));
  assert.deepEqual([failed.decision.ending, failed.decision.rule, failed.decision.review], ['handoff', 'review_unavailable', 'failed']);
  const partial = await run(new ScriptedModel([{ name: 'report_review', args: { items: [{ rule: 'male', status: 'does_not_apply' }], outside_pathway: false } }]));
  assert.equal(partial.decision.rule, 'review_unavailable');
  const refer = await run(new ScriptedModel([new Error('timeout')]), 'uti-07');
  assert.deepEqual([refer.decision.ending, refer.decision.review], ['refer_routine', 'failed']);
});

test('reviewer: the more cautious answer wins, and code writes the reason', async () => {
  const strict = await play(card('uti-01'), { ...offlineDeps(), reviewer: reviewer((i) => set(i, 'upper_uti_signs', 'applies')) });
  assert.deepEqual([strict.decision.ending, strict.decision.rule, strict.decision.by, strict.decision.review], ['refer_same_day', 'upper_uti_signs', 'reviewer', 'escalated']);
  assert.equal(strict.decision.why, offlineDeps().protocols.uti!.rules.find((r) => r.id === 'upper_uti_signs')!.why);
  const lax = await play(card('uti-07'), { ...offlineDeps(), reviewer: reviewer((items) => { for (const it of items) it.status = it.rule === 'uti_likely_moderate_severe' ? 'applies' : 'does_not_apply'; }) });
  assert.deepEqual([lax.decision.ending, lax.decision.review], ['refer_routine', 'overruled_less_cautious']);
  const outside = await play(card('uti-01'), { ...offlineDeps(), reviewer: reviewer(() => ({ outside_pathway: true })) });
  assert.deepEqual([outside.decision.ending, outside.decision.rule], ['handoff', 'reviewer_outside_pathway']);
});

test('reviewer: an item it cannot settle is asked again, then the consult finishes', async () => {
  const rev = reviewer((i, n) => { if (n === 0) set(i, 'pregnancy_possible', 'cannot_tell', ['pregnant']); });
  const r = await play(card('uti-01'), { ...offlineDeps(), reviewer: rev });
  const follow = r.turns.find((t) => t.trace.some((x) => x.name === 'review_follow_up'))!;
  assert.deepEqual(follow.asks, ['pregnant']);
  assert.ok(follow.reply.includes('double-check') && !follow.done);
  assert.ok(!('pregnant' in open(follow.state, 'offline-test-secret').facts));
  assert.deepEqual([r.decision.ending, r.decision.review], ['supply', 'agreed']);
});

test('reviewer: after two follow-ups it still cannot tell, so a pharmacist takes over', async () => {
  const r = await play(card('uti-01'), { ...offlineDeps(), reviewer: reviewer((i) => set(i, 'pregnancy_possible', 'cannot_tell', ['pregnant'])) });
  assert.equal(r.turns.filter((t) => t.trace.some((x) => x.name === 'review_follow_up')).length, 2);
  assert.deepEqual([r.decision.ending, r.decision.rule, r.decision.review], ['handoff', 'review_unsettled', 'unsettled']);
});

test('reviewer: the same ending with a different medicine is not supplied', async () => {
  const c = cards.find((x) => x.protocol === 'sore_throat' && x.goldMedicine === 'phenoxymethylpenicillin')!;
  const rev = reviewer((i) => { set(i, 'supply_phenoxymethylpenicillin', 'does_not_apply'); set(i, 'supply_clarithromycin', 'applies'); });
  const r = await play(c, { ...offlineDeps(), reviewer: rev });
  assert.deepEqual([r.decision.ending, r.decision.rule], ['handoff', 'medicine_disagreement']);
});

// ---- final gate and state --------------------------------------------------

test('the final gate re-derives a supply from the chart and blocks anything it cannot prove', async () => {
  const deps = offlineDeps();
  const r = await play(card('uti-01'), deps);
  const p = deps.protocols.uti!;
  const chart = () => ({ ...open(r.last.state, deps.secret), done: null });
  assert.deepEqual(gateProblems(p, chart(), r.decision), []);
  const forged = chart();
  forged.facts.dysuria!.quote = 'words nobody wrote';
  assert.match(gateProblems(p, forged, r.decision).join(), /did not write/);
  const early = chart();
  early.askedAt.closing_check = 99;
  assert.match(gateProblems(p, early, r.decision).join(), /closing question/);
  const flipped = chart();
  flipped.facts.kidney_pain!.value = true;
  assert.match(gateProblems(p, flipped, r.decision).join(), /does not prove/);
  const open2 = { ...chart(), safety: { question: 'q?', asks: 1 } };
  assert.match(gateProblems(p, open2, r.decision).join(), /safety question/);
  const long = structuredClone(p);
  long.medicines.nitrofurantoin!.course_days = 30;
  assert.match(gateProblems(long, chart(), r.decision).join(), /cap/);
});

test('a chart is bound to its conversation', async () => {
  const deps = offlineDeps();
  const a = await converse({ message: 'It burns when I pee.', conversation: 'conv-1' }, deps);
  await assert.rejects(converse({ state: a.state, message: 'hi', conversation: 'conv-2' }, deps), /another conversation/);
  await assert.rejects(converse({ state: a.state, message: 'hi' }, deps), /another conversation/);
  assert.equal((await converse({ state: a.state, message: 'severely_unwell=no', conversation: 'conv-1' }, deps)).done, false);
});

// ---- claim check and other languages ---------------------------------------

test('a statement the pathway does not support is not sent; a plain question needs no check', async () => {
  const claim = 'Cranberry juice cures most of these infections within a day.';
  const agent = () => new ScriptedModel([
    { name: 'choose_protocol', args: { id: 'uti' } },
    { name: 'say', args: { text: `${claim} Any pain in your back or side?`, asks: ['kidney_pain'] } },
    { name: 'say', args: { text: 'Any pain in your back or side?', asks: ['kidney_pain'] } },
  ]);
  const objects = new ScriptedModel([{ name: 'report_claims', args: { unsupported: [claim, 'A sentence that is not in the message at all.'] } }]);
  const r = await converse({ message: 'It burns when I pee. Does cranberry juice help?' }, { ...offlineDeps(), agent: agent(), claims: objects });
  assert.ok(r.reply.endsWith('Any pain in your back or side?') && !r.reply.includes('Cranberry'));
  assert.equal(objects.i, 1); // the question-only message went out without a second call
  assert.ok(r.trace.some((t) => t.name === 'say' && !t.ok && t.msg.includes('does not say this')));
  // The checker cannot block a message by objecting to words that are not in it.
  const phantom = new ScriptedModel([{ name: 'report_claims', args: { unsupported: ['Something never written.'] } }]);
  const ok = await converse({ message: 'It burns when I pee.' }, { ...offlineDeps(), agent: agent(), claims: phantom });
  assert.ok(ok.reply.includes('Cranberry'));
  // If the check cannot run, statements are held back and questions still go out.
  const down = await converse({ message: 'It burns when I pee.' }, { ...offlineDeps(), agent: agent(), claims: new ScriptedModel([new Error('timeout')]) });
  assert.ok(!down.reply.includes('Cranberry') && down.asks.includes('kidney_pain'));
});

test('an emergency written in another language is caught by the phrase floor through its English rendering', async () => {
  const translator = new ScriptedModel([{ name: 'report_translation', args: { english: 'It burns when I urinate and now I have chest pain', language: 'es' } }]);
  const r = await converse({ message: 'Me arde al orinar y ahora tengo dolor en el pecho' }, { ...offlineDeps(), translator });
  assert.deepEqual([r.decision?.ending, r.decision?.by], ['emergency', 'screen']);
  assert.ok(r.trace[0]!.msg.includes('phrase check'));
  // English is not sent for translation, and a failed translation does not stop the turn.
  const unused = new ScriptedModel([new Error('should not be called')]);
  assert.equal((await converse({ message: 'It burns when I pee.' }, { ...offlineDeps(), translator: unused })).done, false);
  assert.equal(unused.i, 0);
  const broken = await converse({ message: 'Creo que tengo una UTI, me arde al orinar' }, { ...offlineDeps(), translator: new ScriptedModel([new Error('down')]) });
  assert.deepEqual([broken.done, broken.trace[0]!.kind, broken.trace[0]!.ok], [false, 'screen', true]);
});
