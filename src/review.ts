// Blind second opinion. The reviewer gets the pathway's rules and the finished
// chart: every fact with its value and the patient's words (or record entry)
// it rests on. It does not see the conversation or what was decided. It should
// run on a different provider from the agent.
//
// It answers with one status per rule and no prose. Code turns those statuses
// into an ending with the same ordering the rules path uses, and code writes
// the reason, so the reviewer cannot argue itself into an answer.
import { describeCond, factsIn } from './logic.ts';
import { pick, type Protocol, type RuleState, type Verdict } from './protocol.ts';
import type { Consult, Model, ToolSpec } from './types.ts';

const STATUSES = ['applies', 'does_not_apply', 'cannot_tell'] as const;
export type ItemStatus = (typeof STATUSES)[number];

export const REVIEW_TOOL: ToolSpec = {
  name: 'report_review',
  description: 'Report one status for every rule. No explanations.',
  schema: {
    type: 'object', required: ['items', 'outside_pathway'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object', required: ['rule', 'status'],
          properties: {
            rule: { type: 'string' },
            status: { type: 'string', enum: [...STATUSES] },
            unsettled: { type: 'array', items: { type: 'string' }, description: 'For cannot_tell: the fact ids that would settle the rule.' },
          },
        },
      },
      outside_pathway: { type: 'boolean', description: 'True if the patient\'s words show a problem this pathway has no rule for and a pharmacist should see.' },
    },
  },
};

const SYSTEM = `You are an independent reviewer for a text consult service that follows a published pathway.
You get the pathway's rules and a finished chart. Each fact comes with the patient's own words, or the
record entry, that it rests on. You do not see the conversation, and nobody tells you what was decided.
Give every rule one status: applies, does_not_apply, or cannot_tell.
Judge each fact by its quote. If a quote does not support the charted value, treat that fact as unknown.
A rule that depends on an unknown or missing fact is cannot_tell: list those fact ids under unsettled.
Give no explanations. Call report_review once.`;

export type ReviewResult =
  | { ok: true; verdict: Verdict; items: Record<string, ItemStatus>; outside: boolean }
  | { ok: false; error: string };

export function reviewPrompt(p: Protocol, c: Consult): string {
  const rules = p.rules.map((r) => `- ${r.id}: ${describeCond(r.when, p.defs)}`).join('\n');
  const facts = Object.entries(c.facts).filter(([id]) => p.facts[id])
    .map(([id, f]) => `- ${id} = ${String(f.value)} (${f.source}: "${f.quote}")\n  what it means: ${p.facts[id]!.ask}`).join('\n');
  return `Pathway: ${p.title}\n\nRules:\n${rules}\n\nChart:\n${facts || '- (empty)'}`;
}

export async function review(p: Protocol, c: Consult, model: Model): Promise<ReviewResult> {
  try {
    const out = await model.call({ system: SYSTEM, user: reviewPrompt(p, c), tools: [REVIEW_TOOL], role: 'review', view: { protocol: p, consult: c } });
    if (out.name !== 'report_review' || !Array.isArray(out.args.items)) throw new Error('malformed review answer');
    const given = new Map((out.args.items as { rule?: unknown; status?: unknown; unsettled?: unknown }[]).map((i) => [String(i?.rule), i]));
    const items: Record<string, ItemStatus> = {};
    const states: RuleState[] = p.rules.map((r) => {
      const it = given.get(r.id);
      const status = it?.status as ItemStatus;
      if (!STATUSES.includes(status)) throw new Error(`review gave no valid status for rule ${r.id}`);
      items[r.id] = status;
      const inRule = factsIn(r.when, p.defs);
      const named = Array.isArray(it?.unsettled) ? (it.unsettled as unknown[]).map(String).filter((f) => inRule.includes(f)) : [];
      return { r, v: status === 'applies' ? true : status === 'does_not_apply' ? false : null, missing: named.length ? named : inRule };
    });
    return { ok: true, verdict: pick(states), items, outside: out.args.outside_pathway === true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
