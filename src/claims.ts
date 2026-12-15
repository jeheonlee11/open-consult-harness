// Claim check on what the agent says mid-consult. The closing message is
// written by code from the pathway file, so it needs no check. A mid-consult
// reply is the model's own words, and when a patient asks a question the model
// may answer with something the pathway never said. Before such a reply is
// sent, a separate model call compares its statements with the pathway text.
// Questions and short courtesies are not statements and are sent without a call.
import { norm, wordCount } from './checks.ts';
import type { Protocol } from './protocol.ts';
import type { Model, ToolSpec } from './types.ts';

export const CLAIMS_TOOL: ToolSpec = {
  name: 'report_claims',
  description: 'List the sentences the pathway text does not support.',
  schema: {
    type: 'object', required: ['unsupported'],
    properties: { unsupported: { type: 'array', items: { type: 'string' }, description: 'Sentences copied exactly from the message. Empty if every statement is supported or harmless.' } },
  },
};

const SYSTEM = `You check one message an assistant is about to send to a patient in a text consult.
You get the message and the pathway text the service follows.
List every sentence in the message that states a clinical fact, gives treatment or self-care advice, names a
cause, or says what will happen next, and that the pathway text does not support.
These are fine and must not be listed: questions to the patient, thanks, saying what the assistant is checking,
saying that a pharmacist or the closing message will cover something, and saying what the service is.
Copy sentences exactly. Give no explanations. Call report_claims once.`;

/** Sentences that assert something: not questions, and long enough to say anything. */
export function statements(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s && !s.endsWith('?') && wordCount(s) >= 5);
}

export function pathwayText(p: Protocol | undefined, notes: string | undefined, all: Protocol[]): string {
  if (!p) return `The service follows published pharmacy pathways for: ${all.map((x) => x.title).join('; ')}. It can ask questions, and it ends in a supply, self-care advice, a referral or a hand-off to a pharmacist.`;
  return [notes ?? `${p.title}. ${p.summary}`, 'Closing texts the service may give:', ...Object.values(p.advice)].join('\n');
}

export type ClaimsResult = { ok: true; unsupported: string[] } | { ok: false; error: string };

export async function unsupportedClaims(model: Model, text: string, source: string): Promise<ClaimsResult> {
  try {
    const out = await model.call({ system: SYSTEM, user: `Pathway text:\n${source}\n\nMessage to check:\n${text}`, tools: [CLAIMS_TOOL], role: 'claims', view: { text } });
    if (out.name !== 'report_claims' || !Array.isArray(out.args.unsupported)) throw new Error('malformed claims answer');
    // Only sentences that really are in the message count; the checker cannot object to words that are not there.
    const body = ` ${norm(text)} `;
    const found = (out.args.unsupported as unknown[]).map(String).filter((s) => norm(s) && body.includes(` ${norm(s)} `));
    return { ok: true, unsupported: found };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
