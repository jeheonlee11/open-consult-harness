// Second check on answers that clear a risk ("not pregnant", "no allergy",
// "nothing else going on"). A small model call reads the patient's own words
// and says whether they support the value. It can only stop an entry; it
// never adds or changes one. Answers that add caution are not sent here.
import type { FactValue, Model, ToolSpec } from './types.ts';

export const VERIFY_TOOL: ToolSpec = {
  name: 'report_check',
  description: 'For each entry, say whether the patient\'s words support the charted value.',
  schema: {
    type: 'object', required: ['items'],
    properties: { items: { type: 'array', items: { type: 'object', required: ['id', 'supported'], properties: { id: { type: 'string' }, supported: { type: 'boolean' } } } } },
  },
};

const SYSTEM = `You check chart entries in a text consult. For each entry you get what was being asked, the value
that was charted, and the patient's exact words with the message they came from.
Say whether the words, read plainly, support that value. If they are vague, joking, hedged, about
another person, or answer a different question, the answer is no. Give no explanations. Call report_check once.`;

export interface VerifyEntry { id: string; ask: string; value: FactValue; quote: string; message: string }

/** Ids whose value the check confirmed. A failed or malformed check confirms nothing. */
export async function verifyValues(model: Model, entries: VerifyEntry[]): Promise<{ confirmed: Set<string>; error: string | null }> {
  const user = entries.map((e) => `- id: ${e.id}\n  asked: ${e.ask}\n  charted value: ${String(e.value)}\n  patient's words: "${e.quote}"\n  full message: "${e.message}"`).join('\n');
  try {
    const out = await model.call({ system: SYSTEM, user, tools: [VERIFY_TOOL], role: 'verify', view: { entries } });
    if (out.name !== 'report_check' || !Array.isArray(out.args.items)) throw new Error('malformed check answer');
    const yes = (out.args.items as { id?: unknown; supported?: unknown }[]).filter((i) => i?.supported === true).map((i) => String(i.id));
    return { confirmed: new Set(yes.filter((id) => entries.some((e) => e.id === id))), error: null };
  } catch (e) {
    return { confirmed: new Set(), error: e instanceof Error ? e.message : String(e) };
  }
}
