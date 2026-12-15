// Writes skills/<pathway>.md from protocols/<pathway>.json. Run after editing a pathway file.
import { writeFileSync } from 'node:fs';
import { loadProtocols } from '../src/protocol.ts';
import { renderNotes } from '../src/skills.ts';

const root = new URL('..', import.meta.url).pathname;
for (const p of Object.values(loadProtocols(`${root}protocols`))) {
  writeFileSync(`${root}skills/${p.id}.md`, renderNotes(p));
  console.log(`skills/${p.id}.md`);
}
