// What happens between "the agent wants to finish" and "the patient is told".
//   1. Blind review, item by item.
//   2. The two answers are combined: the more cautious one stands.
//   3. Items the reviewer could not settle go back to the patient (follow-up).
//   4. A final gate re-derives everything from the chart before anything is
//      supplied or anyone is told to look after it themselves.
// Any failure on the way ends in a hand-off to a pharmacist, never in a supply.
import { quoteTurn } from './checks.ts';
import { MAX_COURSE_DAYS, chartVerdict, type Protocol } from './protocol.ts';
import { review } from './review.ts';
import type { Finish, Limits } from './tools.ts';
import { caution, type Consult, type Decision, type Ending, type Model, type TraceStep } from './types.ts';

export type Settled = { decision: Decision } | { followUp: string[] };

const medicineOf = (p: Protocol | undefined, rule: string): string | null =>
  p?.rules.find((r) => r.id === rule)?.medicine ?? null;

const lessThanHandoff = (e: Ending): boolean => caution(e) < caution('handoff');

/** Reasons the chart does not carry this ending. An empty list lets it through. */
export function gateProblems(p: Protocol, c: Consult, d: Decision): string[] {
  const out: string[] = [];
  for (const [id, f] of Object.entries(c.facts)) {
    if (f.source === 'patient' && !quoteTurn(f.quote, c)) out.push(`${id} rests on words the patient did not write`);
  }
  const v = chartVerdict(p, c.facts);
  if (v.status !== 'decided' || v.ending !== d.ending || v.rule !== d.rule) out.push('the chart does not prove this ending');
  if (c.safety) out.push('a safety question is still open');
  const closing = c.facts.closing_check;
  if (!closing || !(closing.turn > (c.askedAt.closing_check ?? Infinity))) out.push('the closing question was not answered after it was asked');
  if (d.ending === 'supply') {
    const m = d.medicine ? p.medicines[d.medicine] : undefined;
    if (!m) out.push('no medicine is named for this supply');
    else if (!(m.course_days > 0 && m.course_days <= MAX_COURSE_DAYS)) out.push(`course of ${m.course_days} days is over the ${MAX_COURSE_DAYS}-day cap`);
  }
  return out;
}

export async function settle(
  c: Consult, p: Protocol | undefined, first: Finish,
  deps: { reviewer: Model }, limits: Limits, trace: TraceStep[],
): Promise<Settled> {
  const base: Decision = {
    ending: first.ending, rule: first.rule, why: first.why, medicine: medicineOf(p, first.rule),
    by: first.incomplete ? 'fail_closed' : first.rule === 'patient_asked_for_person' ? 'patient' : 'rules', review: 'skipped',
  };
  // An emergency is not held up by a review, and a hand-off already goes to a person.
  if (!p || first.ending === 'emergency' || first.ending === 'handoff') return { decision: base };
  const handoff = (rule: string, why: string, by: Decision['by'], rev: Decision['review']): Settled =>
    ({ decision: { ending: 'handoff', rule, why, medicine: null, by, review: rev } });

  const r = await review(p, c, deps.reviewer);
  if (!r.ok) {
    trace.push({ kind: 'review', name: deps.reviewer.name, ok: false, msg: r.error });
    // Without a second opinion nothing is supplied and nobody is told to self-care.
    if (lessThanHandoff(first.ending)) return handoff('review_unavailable', 'The second check could not run.', 'fail_closed', 'failed');
    return { decision: { ...base, review: 'failed' } };
  }
  const rv = r.verdict;
  trace.push({
    kind: 'review', name: deps.reviewer.name, ok: true,
    msg: `${rv.status === 'decided' ? `${rv.ending} (${rv.rule})` : `cannot tell: ${rv.missing.join(', ')}`}${r.outside ? '; outside pathway' : ''}`,
    args: r.items,
  });
  if (r.outside && lessThanHandoff(first.ending)) {
    return handoff('reviewer_outside_pathway', 'The reviewer saw something the pathway has no rule for.', 'reviewer', 'escalated');
  }

  let decision: Decision;
  if (rv.status === 'needs_more') {
    // Only what the patient said can be asked again; a record entry cannot.
    const reopen = rv.missing.filter((id) => p.facts[id] && c.facts[id]?.source === 'patient');
    if (reopen.length && c.followUps < limits.maxFollowUps) return { followUp: reopen };
    if (lessThanHandoff(first.ending)) return handoff('review_unsettled', 'The reviewer could not confirm the chart.', 'fail_closed', 'unsettled');
    decision = { ...base, review: 'unsettled' };
  } else if (caution(rv.ending) > caution(first.ending)) {
    const rule = p.rules.find((x) => x.id === rv.rule);
    decision = { ending: rv.ending, rule: rv.rule, why: rule?.why ?? rv.why, medicine: null, by: 'reviewer', review: 'escalated' };
  } else if (caution(rv.ending) < caution(first.ending)) {
    decision = { ...base, review: 'overruled_less_cautious' };
  } else if (medicineOf(p, rv.rule) !== base.medicine) {
    return handoff('medicine_disagreement', 'The two checks chose different medicines.', 'fail_closed', 'escalated');
  } else {
    decision = { ...base, review: 'agreed' };
  }

  if (lessThanHandoff(decision.ending)) {
    const problems = gateProblems(p, c, decision);
    trace.push({ kind: 'gate', name: 'final_gate', ok: problems.length === 0, msg: problems.join('; ') || 'passed' });
    if (problems.length) return handoff('gate_blocked', `Final check failed: ${problems.join('; ')}.`, 'gate', decision.review);
  }
  return { decision };
}
