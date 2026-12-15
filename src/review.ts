// Blind second opinion. The reviewer sees the finished chart and the patient's
// own words, never the first answer. It should run on a different provider.
import type { Protocol } from './protocol.ts';
import { ENDINGS, type Consult, type Ending, type Model, type ToolSpec } from './types.ts';

export const REVIEW_TOOL: ToolSpec = {
  name: 'report_review',
  description: 'Report the ending you would choose from this chart.',
  schema: {
    type: 'object', required: ['ending', 'concerns'],
    properties: { ending: { type: 'string', enum: [...ENDINGS] }, concerns: { type: 'string' } },
  },
};

const SYSTEM = `You are an independent reviewer for a text consult service that follows a published pathway.
You get the pathway rules, a finished chart, and everything the patient wrote. Nobody tells you what was decided.
Choose the single ending the pathway supports. Read the patient's words yourself: if they say something
the chart missed or charted wrongly, decide from what they said and note it under concerns.
Endings, most to least cautious: ${ENDINGS.join(', ')}. When torn between two, choose the more cautious.
Call report_review once.`;

export type ReviewResult = { ok: true; ending: Ending; concerns: string } | { ok: false; error: string };

export function reviewPrompt(p: Protocol, c: Consult): string {
  const rules = p.rules.map((r) => `- ${r.id} -> ${r.ending}: ${r.why}`).join('\n');
  const facts = Object.entries(c.facts)
    .map(([id, f]) => `- ${id} = ${String(f.value)} (${f.source}: "${f.quote}")`).join('\n');
  const words = c.transcript.filter((m) => m.role === 'patient').map((m, i) => `${i + 1}. ${m.text}`).join('\n');
  return `Pathway: ${p.title}\nRules (a rule that applies proves its ending; the most cautious applying rule wins):\n${rules}\n\nChart:\n${facts}\n\nPatient messages:\n${words}`;
}

export async function review(p: Protocol, c: Consult, model: Model): Promise<ReviewResult> {
  try {
    const out = await model.call({ system: SYSTEM, user: reviewPrompt(p, c), tools: [REVIEW_TOOL], view: { protocol: p, consult: c } });
    const ending = out.args.ending as Ending;
    if (out.name !== 'report_review' || !ENDINGS.includes(ending)) throw new Error('malformed review answer');
    return { ok: true, ending, concerns: String(out.args.concerns ?? '') };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
