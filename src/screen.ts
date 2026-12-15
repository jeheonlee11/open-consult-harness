// Emergency screen, run on every patient message before anything else.
// Two layers: a small phrase floor in code, and a model call. Either one can
// end the consult. If the model call fails, the turn is not processed.
import type { Model, ToolSpec } from './types.ts';

const NEG = /\b(?:no|not|never|without|don'?t have|haven'?t had|denies|isn'?t|wasn'?t)\b[^.;,!?]{0,25}$/i;
/** A negation stops applying at punctuation or at these words. */
const CLAUSE_BREAK = /\b(?:but|however|although|though|and|then)\b/gi;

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
    type: 'object', required: ['emergency', 'reason'],
    properties: { emergency: { type: 'boolean' }, reason: { type: 'string' } },
  },
};

const SYSTEM = `You screen one patient message in a text consult for a minor-illness service.
Answer only whether the message describes something that may need emergency care now:
for example trouble breathing, chest pain, signs of stroke, collapse, seizure, severe bleeding,
severe allergic reaction, new confusion, signs of sepsis, or thoughts of suicide or self-harm.
Something the patient says they do NOT have is not an emergency. Ordinary symptoms are not an emergency.
When unsure between emergency and not, choose emergency. Call report_screen once.`;

export type ScreenResult = { ok: true; emergency: boolean; reason: string } | { ok: false; error: string };

export async function screen(message: string, earlier: string[], model: Model): Promise<ScreenResult> {
  const floor = floorScreen(message);
  if (floor) return { ok: true, emergency: true, reason: `phrase check: ${floor}` };
  const user = `Earlier patient messages (context only):\n${earlier.map((m) => `- ${m}`).join('\n') || '(none)'}\n\nLatest patient message:\n${message}`;
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await model.call({ system: SYSTEM, user, tools: [SCREEN_TOOL] });
      if (out.name !== 'report_screen' || typeof out.args.emergency !== 'boolean') throw new Error('malformed screen answer');
      return { ok: true, emergency: out.args.emergency, reason: String(out.args.reason ?? '') };
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, error: lastError };
}
