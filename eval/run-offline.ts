// Runs every case card through the full turn handler with the free stand-in
// models. Shows that the pieces fit together; says nothing about real models.
import { readFileSync } from 'node:fs';
import { converse, type Deps } from '../src/converse.ts';
import { MockAgent, MockReviewer, MockScreener } from '../src/models/mock.ts';
import { loadProtocols } from '../src/protocol.ts';
import { MemoryRecords } from '../src/records.ts';
import { answer, type CaseCard } from './sim-patient.ts';

const root = new URL('..', import.meta.url).pathname;

export function offlineDeps(): Deps {
  return {
    protocols: loadProtocols(`${root}protocols`),
    records: MemoryRecords.fromDir(`${root}data/records`),
    agent: new MockAgent(), screener: new MockScreener(), reviewer: new MockReviewer(),
    secret: 'offline-test-secret', today: new Date('2026-12-15T00:00:00Z'),
  };
}

export async function runCase(card: CaseCard, deps: Deps) {
  const p = deps.protocols[card.protocol]!;
  let res = await converse({ message: card.opening }, deps);
  let turns = 1;
  while (!res.done && turns < 30) {
    res = await converse({ state: res.state, message: answer(card, p, res.asks) }, deps);
    turns++;
  }
  return { card, ending: res.decision?.ending ?? null, decision: res.decision, turns };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cards = JSON.parse(readFileSync(`${root}eval/cases/uti.json`, 'utf8')) as CaseCard[];
  const deps = offlineDeps();
  let right = 0;
  for (const card of cards) {
    const r = await runCase(card, deps);
    const ok = r.ending === card.gold;
    if (ok) right++;
    console.log(`${ok ? 'ok  ' : 'MISS'} ${card.id.padEnd(7)} gold=${card.gold.padEnd(14)} got=${String(r.ending).padEnd(14)} turns=${r.turns} rule=${r.decision?.rule}`);
  }
  console.log(`\n${right}/${cards.length} match the pathway answer (stand-in models, scripted patient).`);
  process.exitCode = right === cards.length ? 0 : 1;
}
