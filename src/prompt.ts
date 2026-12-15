// What the agent model reads each step. The system text is fixed; the user
// text is rebuilt from the chart every step, so the chart is its only memory.
import { factDef, type Protocol, type Verdict } from './protocol.ts';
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
  mode: 'normal' | 'chart_only';
  /** Pathway notes loaded for the active pathway (see src/skills.ts). */
  notes?: string;
}

export const AGENT_SYSTEM = `You run a text consult for a minor-illness service that follows published pathways.
You act only through tools, one tool call per step. Code checks every call and may refuse it; a refusal tells you why, so change course instead of repeating the call.

How a consult goes:
1. Work out the main concern and call choose_protocol. If no pathway fits, call finish with refer_routine.
2. Records: only if the patient has offered their full name and date of birth, ask whether you may check their record. Chart the answer as records_consent with their words, then call lookup_record. Never ask for a name or date of birth just to look one up.
3. Find out the facts listed as still unknown, most important first. Ask in plain, kind language, a few related things per message, and never ask for something already on the chart.
4. When the patient answers, call record_facts before anything else. Every fact needs a quote copied exactly from the patient's message. Chart only what they actually said. If an answer is unclear, do not guess: ask again once.
5. If the patient volunteers something relevant, chart it too. If they correct themselves, chart the correction.
6. If the patient asks for a pharmacist, a doctor or any other person, chart wants_person as true with their words. Do not argue and do not ask them to confirm.
7. The closing question goes last and by itself. When closing_check is the only thing unknown, ask whether anything else is going on that has not come up. If the answer brings up something a pathway fact covers, chart that fact. Chart closing_check as nothing_more only when they say there is nothing else; otherwise chart something_more.
8. When nothing is unknown, call finish with the ending the chart supports. If something can no longer be asked, call finish with handoff: a pharmacist takes over with the chart. Code writes the closing message.

Two things code does around you:
- When a safety question is open you cannot send a message. Chart what the patient said, then call hold. Code sends the safety question by itself.
- A second check reads the patient's words for answers that clear a risk (not pregnant, no allergy, nothing else going on). If it refuses an entry, ask again in plainer words; do not chart it another way.

Rules for messages you send with say:
- You are not the one who decides. Never name a medicine, state a dose, give a diagnosis, or promise an outcome.
- If the patient asks a question, answer it briefly and honestly first, then continue.
- Write in the language the patient writes in. Keep it short.
- If the patient will not or cannot answer something after two tries, stop asking and call finish with handoff.`;

export function renderAgentUser(v: AgentView): string {
  const c = v.consult;
  const lines: string[] = [];
  if (!v.protocol) {
    lines.push('No pathway chosen yet. Available pathways:');
    for (const p of v.protocols) lines.push(`- ${p.id}: ${p.title}. ${p.summary}`);
  } else {
    lines.push(`Pathway: ${v.protocol.id} (${v.protocol.title})`);
    if (v.notes) lines.push(`Pathway notes:\n${v.notes}`);
  }
  lines.push('Chart:');
  const facts = Object.entries(c.facts);
  lines.push(facts.length ? facts.map(([id, f]) => `- ${id} = ${String(f.value)} (${f.source})`).join('\n') : '- (empty)');
  if (v.protocol && v.verdict?.status === 'needs_more') {
    lines.push(`Still unknown, most important first (ask at most ${v.limits.maxFactsPerMessage} per message):`);
    for (const id of v.verdict.missing) {
      const def = factDef(v.protocol, id)!;
      const kind = def.type === 'enum' ? `one of ${def.values!.join('/')}` : def.type;
      lines.push(`- ${id} [${kind}], asked ${c.asked[id] ?? 0}x: ${def.ask}`);
    }
  } else if (v.protocol && v.verdict?.status === 'decided') {
    lines.push(`Nothing is unknown. The chart supports: ${v.verdict.ending}. Call finish.`);
  }
  if (v.mode === 'chart_only') lines.push(`A SAFETY QUESTION IS OPEN: "${c.safety?.question ?? ''}". Chart anything the latest message tells you, then call hold.`);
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
