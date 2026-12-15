// Pathway notes for the agent, one Markdown file per pathway. They are
// generated from the same JSON the rules engine and the reviewer use, so the
// model reads exactly what code enforces. A test fails when a file is stale.
// The agent gets a one-line index of all pathways and the notes of the active one only.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeCond, factsIn } from './logic.ts';
import { CORE_FACTS, type Protocol } from './protocol.ts';
import { ENDINGS, caution } from './types.ts';

export function renderNotes(p: Protocol): string {
  const out: string[] = [];
  out.push(`# ${p.title} (\`${p.id}\`)`, '');
  out.push(`Generated from \`protocols/${p.id}.json\` by \`eval/build-skills.ts\`. Do not edit by hand.`);
  out.push(`Source: ${p.source.name}. ${p.source.licence}`, '');
  out.push('## What it covers', '', p.summary, '');
  out.push('## Rules, most cautious first', '');
  out.push('A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.', '');
  const rules = [...p.rules].sort((a, b) => caution(b.ending) - caution(a.ending));
  for (const e of ENDINGS) {
    const group = rules.filter((r) => r.ending === e);
    if (!group.length) continue;
    out.push(`### ${e}`, '');
    for (const r of group) out.push(`- \`${r.id}\`: ${describeCond(r.when, p.defs)}. ${r.why}`);
    out.push('');
  }
  out.push('## Facts and how to ask', '');
  const used = new Set(p.rules.flatMap((r) => factsIn(r.when, p.defs)));
  for (const [id, f] of Object.entries(p.facts)) {
    const kind = f.type === 'enum' ? f.values!.join(' / ') : f.type === 'bool' ? 'yes / no' : 'number';
    out.push(`- \`${id}\` (${kind})${used.has(id) ? '' : ' [not used by a rule]'}: ${f.ask}${f.verify !== undefined ? ` A second check reads the patient's words before "${String(f.verify)}" is charted.` : ''}`);
  }
  out.push('', '## On every pathway', '');
  for (const [id, f] of Object.entries(CORE_FACTS)) out.push(`- \`${id}\`: ${f.ask}`);
  out.push('', '## How it can end', '');
  const meds = Object.values(p.medicines);
  out.push(meds.length
    ? `Code names the medicine in the closing message; you never do. Possible supplies: ${meds.map((m) => `${m.name} (${m.course_days} days)`).join(', ')}.`
    : 'This pathway never supplies a medicine. It ends in advice or a referral.');
  out.push('');
  return out.join('\n');
}

/** Notes by pathway id, from the generated files. A missing folder gives no notes. */
export function loadNotes(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => [f.slice(0, -3), readFileSync(join(dir, f), 'utf8')]));
}
