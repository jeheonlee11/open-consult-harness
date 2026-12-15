import assert from 'node:assert/strict';
import { test } from 'node:test';
import { factsIn } from '../src/logic.ts';
import { loadProtocols } from '../src/protocol.ts';
import { loadNotes, renderNotes } from '../src/skills.ts';

const root = new URL('..', import.meta.url).pathname;
const protocols = loadProtocols(`${root}protocols`);
const notes = loadNotes(`${root}skills`);

test('pathway notes on disk match the pathway files (run node eval/build-skills.ts after editing one)', () => {
  assert.deepEqual(Object.keys(notes).sort(), Object.keys(protocols).sort());
  for (const p of Object.values(protocols)) assert.equal(notes[p.id], renderNotes(p), `skills/${p.id}.md is out of date`);
});

test('every rule and every fact a rule reads appears in the notes the agent is given', () => {
  for (const p of Object.values(protocols)) {
    for (const r of p.rules) {
      assert.ok(notes[p.id]!.includes(`\`${r.id}\``), `${p.id}: rule ${r.id} missing`);
      for (const f of factsIn(r.when, p.defs)) assert.ok(notes[p.id]!.includes(`- \`${f}\` (`), `${p.id}: fact ${f} has no question`);
    }
  }
});
