// Emergency screen, run on every patient message before anything else.
// Two layers: a small phrase floor in code, and a model call. Either one can
// end the consult. If the model call fails, the turn is not processed.
//
// The screen can also name one question whose answer would show whether this
// is an emergency. The turn handler keeps that question in the signed chart,
// sends it first and alone, and keeps it open until the patient answers it.
import { replyProblems } from './checks.ts';
import type { Model, ToolSpec } from './types.ts';

const NEG = /\b(?:no|not|never|without|don'?t have|haven'?t had|denies|isn'?t|wasn'?t)\b[^.;,!?]{0,25}$/i;
/**
 * A negation stops applying at punctuation or at these words. "I" and "my" start a new
 * statement: in "no fever also I cannot breathe" the "no" belongs to the fever.
 */
const CLAUSE_BREAK = /\b(?:but|however|although|though|and|then|also|now|plus|except|i|i'?m|i'?ve|my)\b/gi;

const FLOOR: [RegExp, string][] = [
  [/\b(?:can'?t|cannot|can ?not|struggling to|hard to|unable to) breathe?\b/i, 'difficulty breathing'],
  [/\bchest (?:pain|tightness|pressure)\b/i, 'chest pain'],
  [/\b(?:suicid\w*|kill myself|end my life|take my own life)\b/i, 'thoughts of suicide'],
  [/\b(?:passed out|fainted|unconscious|collapsed|had a (?:seizure|fit))\b/i, 'collapse or seizure'],
  [/\b(?:face (?:is )?droop\w*|slurred speech|can'?t move (?:my|one) (?:arm|leg))\b/i, 'possible stroke'],
  [/\b(?:throat|tongue|lips?) (?:is |are )?(?:swelling|swollen|closing)\b/i, 'allergic swelling'],
  [/\b(?:coughing|vomiting|throwing) up blood\b|\bbleeding (?:heavily|that won'?t stop)\b/i, 'serious bleeding'],
];

/** Phrase floor. Returns the reason, or null. A phrase right after a negation does not count. */
export function floorScreen(text: string): string | null {
  for (const [re, reason] of FLOOR) {
    const m = re.exec(text);
    if (!m) continue;
    const clause = text.slice(0, m.index).split(CLAUSE_BREAK).pop() ?? '';
    if (!NEG.test(clause)) return reason;
  }
  return null;
}

export const SCREEN_TOOL: ToolSpec = {
  name: 'report_screen',
  description: 'Report whether the latest patient message describes a possible emergency.',
  schema: {
    type: 'object', required: ['emergency', 'reason', 'question', 'open_question'],
    properties: {
      emergency: { type: 'boolean' },
      reason: { type: 'string' },
      question: { type: 'string', description: 'If this is not an emergency but one short question would show whether it is, that question in plain words. Otherwise an empty string.' },
      open_question: { type: 'string', enum: ['none', 'answered_no_emergency', 'not_answered'], description: 'About the open safety question, when one is shown. If the answer shows an emergency, set emergency to true.' },
    },
  },
};

const SYSTEM = `You screen one patient message in a text consult for a minor-illness service.
Say whether the message describes something that may need emergency care now:
for example trouble breathing, chest pain, signs of stroke, collapse, seizure, severe bleeding,
severe allergic reaction, new confusion, signs of sepsis, or thoughts of suicide or self-harm.
Something the patient says they do NOT have is not an emergency. Ordinary symptoms are not an emergency.
When unsure between emergency and not, choose emergency.
If the message only hints at one of these (for example "my heart feels odd" or "I feel really strange"),
it is not yet an emergency: give one short question that would settle it. Ask nothing otherwise.
If an open safety question is shown, also say whether the latest message answers it.
Call report_screen once.`;

export const GENERIC_SAFETY_QUESTION = 'Before we go on, I need to check one thing. Right now, do you have any trouble breathing, chest pain, new confusion, or do you feel very unwell?';

export type ScreenResult =
  | { ok: true; emergency: boolean; reason: string; question: string | null; open: 'clear' | 'unanswered' | null }
  | { ok: false; error: string };

/** A safety question must be a short question and must pass the same checks as any reply. Otherwise a fixed one is used. */
function cleanQuestion(q: unknown): string | null {
  const t = typeof q === 'string' ? q.trim() : '';
  if (!t) return null;
  return t.length <= 240 && t.includes('?') && replyProblems(t, []).length === 0 ? t : GENERIC_SAFETY_QUESTION;
}

export async function screen(message: string, earlier: string[], model: Model, open: string | null = null, english: string | null = null): Promise<ScreenResult> {
  const floor = floorScreen(message) ?? (english ? floorScreen(english) : null);
  if (floor) return { ok: true, emergency: true, reason: `phrase check: ${floor}`, question: null, open: null };
  const user = [
    `Earlier patient messages (context only):\n${earlier.map((m) => `- ${m}`).join('\n') || '(none)'}`,
    open ? `Open safety question that was put to the patient:\n${open}` : '',
    `Latest patient message:\n${message}`,
    english ? `The same message in English (machine translation):\n${english}` : '',
  ].filter(Boolean).join('\n\n');
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await model.call({ system: SYSTEM, user, tools: [SCREEN_TOOL], role: 'screen', view: { open } });
      if (out.name !== 'report_screen' || typeof out.args.emergency !== 'boolean') throw new Error('malformed screen answer');
      // An open question counts as answered only when the model says so in so many words.
      const answered = out.args.open_question === 'answered_no_emergency';
      return {
        ok: true, emergency: out.args.emergency, reason: String(out.args.reason ?? ''),
        question: out.args.emergency ? null : cleanQuestion(out.args.question),
        open: open ? (answered ? 'clear' : 'unanswered') : null,
      };
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, error: lastError };
}
