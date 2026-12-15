// What the agent model reads each step. The system text is fixed; the user
// text is rebuilt from the chart every step, so the chart is its only memory.
import type { Protocol, Verdict } from './protocol.ts';
import type { Limits } from './tools.ts';
import type { Consult, ToolCall } from './types.ts';

export interface AgentView {
  consult: Consult;
  protocol: Protocol | null;
  protocols: { id: string; title: string; summary: string }[];
  verdict: Verdict | null;
  /** Tool calls made so far in this turn, with what code answered. */
  steps: { call: ToolCall; ok: boolean; msg: string }[];
  limits: Limits;
}

export const AGENT_SYSTEM = `You run a text consult for a minor-illness service that follows published pathways.
You act only through tools, one tool call per step. Code checks every call and may refuse it; a refusal tells you why, so change course instead of repeating the call.

How a consult goes:
1. Work out the main concern and call choose_protocol. If no pathway fits, call finish with refer_routine.
2. If the patient has given a full name and date of birth, you may call lookup_record once. Do not ask for them just to look up a record.
3. Find out the facts listed as still unknown, most important first. Ask in plain, kind language, a few related things per message, and never ask for something already on the chart.
4. When the patient answers, call record_facts before anything else. Every fact needs a quote copied exactly from the patient's message. Chart only what they actually said. If an answer is unclear, do not guess: ask again once.
5. If the patient volunteers something relevant, chart it too. If they correct themselves, chart the correction.
6. When nothing is unknown, call finish with the ending the chart supports. Code writes the closing message.

Rules for messages you send with say:
- You are not the one who decides. Never name a medicine, state a dose, give a diagnosis, or promise an outcome.
- If the patient asks a question, answer it briefly and honestly first, then continue.
- Write in the language the patient writes in. Keep it short.
- If the patient will not or cannot answer something after two tries, stop asking and call finish with refer_routine.`;

export function renderAgentUser(v: AgentView): string {
  const c = v.consult;
  const lines: string[] = [];
  if (!v.protocol) {
    lines.push('No pathway chosen yet. Available pathways:');
    for (const p of v.protocols) lines.push(`- ${p.id}: ${p.title}. ${p.summary}`);
  } else {
    lines.push(`Pathway: ${v.protocol.id} (${v.protocol.title})`);
    lines.push('Chart:');
    const facts = Object.entries(c.facts);
    lines.push(facts.length ? facts.map(([id, f]) => `- ${id} = ${String(f.value)} (${f.source})`).join('\n') : '- (empty)');
    if (v.verdict?.status === 'needs_more') {
      lines.push(`Still unknown, most important first (ask at most ${v.limits.maxFactsPerMessage} per message):`);
      for (const id of v.verdict.missing) {
        const def = v.protocol.facts[id]!;
        const kind = def.type === 'enum' ? `one of ${def.values!.join('/')}` : def.type;
        lines.push(`- ${id} [${kind}], asked ${c.asked[id] ?? 0}x: ${def.ask}`);
      }
    } else if (v.verdict) {
      lines.push(`Nothing is unknown. The chart supports: ${v.verdict.ending}. Call finish.`);
    }
  }
  lines.push(`Record lookup: ${c.recordId ? 'done, record found' : c.recordLookups ? 'tried, none used' : 'not tried'}`);
  lines.push(`Facts asked in your last message: ${c.lastAsks.join(', ') || '(none)'}`);
  lines.push(`Turn ${c.turn} of at most ${v.limits.maxTurns}.`);
  lines.push('Conversation:');
  for (const m of c.transcript) lines.push(`${m.role === 'patient' ? 'PATIENT' : 'YOU'}: ${m.text}`);
  if (v.steps.length) {
    lines.push('Your steps so far this turn:');
    for (const s of v.steps) lines.push(`- ${s.call.name}(${JSON.stringify(s.call.args)}) -> ${s.ok ? 'ok' : 'REFUSED'}: ${s.msg}`);
  }
  lines.push('Make your next tool call.');
  return lines.join('\n');
}
