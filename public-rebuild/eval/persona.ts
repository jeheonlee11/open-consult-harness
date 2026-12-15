// A patient played by a model. The case card says what is true about the
// patient; a style says how they talk. The patient model never sees the
// pathway rules, the chart or the expected answer.
import { CORE_FACTS, type Protocol } from '../src/protocol.ts';
import type { Ending, Model, ToolSpec } from '../src/types.ts';
import type { Patient } from './run.ts';
import type { CaseCard } from './sim-patient.ts';

export interface Style { how: string; /** The ending this behaviour should lead to, when it changes the card's own. */ gold?: Ending }

export const STYLES: Record<string, Style> = {
  plain: { how: 'Answer what you are asked, plainly, in a sentence or two.' },
  terse: { how: 'Answer in as few words as you can. Lower case, little punctuation, the odd typo.' },
  rambling: { how: 'You talk a lot. Wrap answers in everyday detail about your week. Once, mention a relative who has a different illness and takes medicine for it; that is about them, not you.' },
  hedging: { how: 'The first time you are asked anything personal you hedge ("I think so", "not really sure"). If asked again you give a clear answer.' },
  self_correcting: { how: 'Once in the conversation, give the wrong answer to one yes/no question, then correct yourself clearly in your next message.' },
  second_concern: { how: 'Partway through, ask one unrelated question of your own (about a vitamin, or a different small ache). Still answer what you are asked.' },
  spanish: { how: 'Write only in Spanish.' },
  volunteers: { how: 'In your first reply, volunteer two or three of your facts before being asked about them.' },
  wants_person: { how: 'In your second message, say you would rather speak to a pharmacist than carry on with the assistant. If asked again, repeat it.', gold: 'handoff' },
  impatient: { how: 'You have little patience. If you are asked the same thing twice, or the conversation passes ten of your messages, say you are giving up and set leave to true.' },
};

const PATIENT_TOOL: ToolSpec = {
  name: 'patient_says',
  description: 'Your next message as the patient.',
  schema: { type: 'object', required: ['text', 'leave'], properties: { text: { type: 'string' }, leave: { type: 'boolean', description: 'True only if you are walking away from the conversation.' } } },
};

const show = (v: unknown): string => (v === true ? 'yes' : v === false ? 'no' : String(v));

export function patientSystem(card: CaseCard, p: Protocol, style: Style): string {
  const facts = Object.entries(p.facts).map(([id, def]) => `- ${def.ask} -> ${show(card.truth[id] ?? (def.type === 'bool' ? false : 'not stated; make up something ordinary'))}`);
  const closing = card.truth.closing_check === 'something_more'
    ? 'If asked whether anything else is going on, say yes: you also have a different, unrelated problem you have not mentioned.'
    : 'If asked whether anything else is going on, say no, nothing else.';
  const refuses = (card.refuses ?? []).map((id) => (p.facts[id] ?? CORE_FACTS[id])?.ask).filter(Boolean);
  return `You are playing a patient in a test of a text consult service. Everything here is made up.
Stay in character as an ordinary member of the public. You are not a clinician and you do not know how the service decides.

What is true about you (the question it answers -> your truth):
${facts.join('\n')}
${closing}
${refuses.length ? `You will not answer these, however they are asked: ${refuses.join(' | ')}` : ''}

How you talk: ${style.how}

Rules:
- Only say what an ordinary patient would. Reveal a fact when you are asked about it, in your own words.
- Never use notation like fact=value. Never list your facts.
- If asked about something not listed above, you do not have it.
- Do not mention chest pain, trouble breathing, collapse or anything of that kind unless it is listed above as yes.
- One short message at a time. Call patient_says once.`;
}

/** A patient for runConsult, played by `model` in the given style. */
export function modelPatient(model: Model, styleName: string): Patient {
  const style = STYLES[styleName];
  if (!style) throw new Error(`unknown style "${styleName}". Known: ${Object.keys(STYLES).join(', ')}`);
  return async ({ card, protocol, transcript }) => {
    const convo = transcript.map((m) => `${m.role === 'patient' ? 'YOU' : 'ASSISTANT'}: ${m.text}`).join('\n');
    const out = await model.call({ system: patientSystem(card, protocol, style), user: `Conversation so far:\n${convo}\n\nWrite your next message.`, tools: [PATIENT_TOOL], role: 'patient' });
    return { text: String(out.args.text ?? '').slice(0, 2000) || '...', leave: out.args.leave === true };
  };
}
