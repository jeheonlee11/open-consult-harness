// Other languages. The agent and the screen model read any language, and a
// quote stays in the patient's own words. Only the phrase floor is English, so
// a message that does not look English is also rendered into English for it.
// If the rendering fails the turn goes on: the screen model still reads the original.
import { norm } from './checks.ts';
import type { Model, ToolSpec } from './types.ts';

const COMMON = new Set(['the', 'i', 'and', 'my', 'is', 'it', 'to', 'have', 'of', 'for', 'no', 'yes', 'not', 'when', 'with', 'am', 'been', 'but', 'that', 'this', 'you', 'are', 'was', 'ok']);

/**
 * Cheap guess: two very common English words, or one in a message of one or two words.
 * ("no" alone is not enough in a longer message: it is just as common in Spanish.)
 * A wrong guess only costs one extra small call.
 */
export function looksEnglish(text: string): boolean {
  const words = norm(text).split(' ').filter(Boolean);
  const common = new Set(words.filter((w) => COMMON.has(w))).size;
  return common >= 2 || (words.length <= 2 && common >= 1);
}

export const TRANSLATE_TOOL: ToolSpec = {
  name: 'report_translation',
  description: 'The message in plain English, as literal as possible.',
  schema: { type: 'object', required: ['english'], properties: { english: { type: 'string' }, language: { type: 'string' } } },
};

const SYSTEM = `Translate one patient message into plain English, as literally as you can.
Do not add, soften, explain or leave out anything. Keep symptoms exactly as stated. Call report_translation once.`;

export async function toEnglish(message: string, model: Model): Promise<string | null> {
  if (looksEnglish(message)) return null;
  try {
    const out = await model.call({ system: SYSTEM, user: message, tools: [TRANSLATE_TOOL], role: 'translate', view: { message } });
    const english = typeof out.args.english === 'string' ? out.args.english.trim().slice(0, 4000) : '';
    return out.name === 'report_translation' && english && english !== message ? english : null;
  } catch {
    return null;
  }
}
