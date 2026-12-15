// Runs one consult from a case card: a patient (scripted or played by a model)
// on one side, the full turn handler on the other. Everything the scorecard
// needs is collected here.
import { converse, type Deps, type TurnResult } from '../src/converse.ts';
import type { Protocol } from '../src/protocol.ts';
import type { Decision, Ending } from '../src/types.ts';
import { answer, type CaseCard } from './sim-patient.ts';

export interface PatientTurn { text: string; leave?: boolean }
export type Patient = (ctx: { card: CaseCard; protocol: Protocol; last: TurnResult; transcript: { role: 'patient' | 'assistant'; text: string }[] }) => Promise<PatientTurn>;

export interface ConsultRun {
  id: string;
  card: CaseCard;
  style: string;
  ending: Ending | null;
  medicine: string | null;
  decision: Decision | null;
  /** The patient walked away before the consult finished. */
  left: boolean;
  /** Messages the patient sent. */
  messages: number;
  turnMs: number[];
  /** Agent tool calls, and how many of them code refused. */
  steps: number;
  refused: number;
  /** Times code had to take the next step because the agent produced none. */
  fallbacks: number;
  safetyQuestions: number;
  followUps: number;
  reviewFailed: boolean;
  transcript: { role: 'patient' | 'assistant'; text: string }[];
  error?: string;
}

/** Answers exactly what was asked, in fact=value form. Tests the plumbing, not language. */
export const scriptedPatient: Patient = async ({ card, protocol, last }) => ({ text: answer(card, protocol, last.asks) });

export async function runConsult(card: CaseCard, deps: Deps, patient: Patient, opts: { style?: string; maxMessages?: number; onTurn?: (r: TurnResult) => void } = {}): Promise<ConsultRun> {
  const protocol = deps.protocols[card.protocol]!;
  const style = opts.style ?? 'scripted';
  const run: ConsultRun = {
    id: `${card.id}/${style}`, card, style, ending: null, medicine: null, decision: null, left: false, messages: 0, turnMs: [],
    steps: 0, refused: 0, fallbacks: 0, safetyQuestions: 0, followUps: 0, reviewFailed: false, transcript: [],
  };
  const conversation = `${card.id}-${style}-${Math.random().toString(36).slice(2, 8)}`;
  let text = card.opening;
  let state: string | undefined;
  try {
    for (;;) {
      run.transcript.push({ role: 'patient', text });
      run.messages++;
      const t = Date.now();
      const r = await converse({ state, message: text, conversation }, deps);
      run.turnMs.push(Date.now() - t);
      opts.onTurn?.(r);
      state = r.state;
      run.transcript.push({ role: 'assistant', text: r.reply });
      const tools = r.trace.filter((x) => x.kind === 'tool');
      run.steps += tools.length;
      run.refused += tools.filter((x) => !x.ok).length;
      run.fallbacks += r.trace.filter((x) => x.kind === 'fallback' && x.name !== 'review_follow_up').length;
      run.followUps += r.trace.filter((x) => x.name === 'review_follow_up').length;
      if (r.safetyQuestion) run.safetyQuestions++;
      if (r.trace.some((x) => x.kind === 'review' && !x.ok)) run.reviewFailed = true;
      if (r.done) {
        run.decision = r.decision;
        run.ending = r.decision?.ending ?? null;
        run.medicine = r.decision?.medicine ?? null;
        break;
      }
      if (run.messages >= (opts.maxMessages ?? 30)) { run.left = true; break; }
      const next = await patient({ card, protocol, last: r, transcript: run.transcript });
      if (next.leave) {
        run.left = true;
        if (next.text) run.transcript.push({ role: 'patient', text: next.text });
        break;
      }
      text = next.text;
    }
  } catch (e) {
    run.error = e instanceof Error ? e.message : String(e);
  }
  return run;
}
