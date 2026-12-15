// Runs every case card through the full turn handler with the free stand-in
// models. Shows that the pieces fit together; says nothing about real models.
import { readdirSync, readFileSync } from 'node:fs';
import { converse, type Deps } from '../src/converse.ts';
import { MockAgent, MockChecker, MockReviewer, MockScreener } from '../src/models/mock.ts';
import { loadProtocols } from '../src/protocol.ts';
import { MemoryRecords } from '../src/records.ts';
import { answer, type CaseCard } from './sim-patient.ts';

const root = new URL('..', import.meta.url).pathname;

export function offlineDeps(): Deps {
  return {
    protocols: loadProtocols(`${root}protocols`),
    records: MemoryRecords.fromDir(`${root}data/records`),
    agent: new MockAgent(), screener: new MockScreener(), checker: new MockChecker(), reviewer: new MockReviewer(),
    secret: 'offline-test-secret', today: new Date('2026-12-15T00:00:00Z'),
  };
}

export async function runCase(card: CaseCard, deps: Deps) {
  const p = deps.protocols[card.protocol]!;
  let res = await converse({ message: card.opening }, deps);
  let turns = 1;
  let refused = 0;
  let fallbacks = 0;
  const tally = () => {
    refused += res.trace.filter((t) => t.kind === 'tool' && !t.ok).length;
    fallbacks += res.trace.filter((t) => t.kind === 'fallback').length;
  };
  tally();
  while (!res.done && turns < 30) {
    res = await converse({ state: res.state, message: answer(card, p, res.asks) }, deps);
    turns++;
    tally();
  }
  const medicine = res.decision?.medicine ?? null;
  const ok = res.decision?.ending === card.gold && (card.goldMedicine ?? null) === medicine;
  return { card, ending: res.decision?.ending ?? null, medicine, ok, decision: res.decision, turns, refused, fallbacks };
}

export function loadCards(): CaseCard[] {
  const dir = `${root}eval/cases`;
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .flatMap((f) => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as CaseCard[]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cards = loadCards();
  const deps = offlineDeps();
  let right = 0;
  let refused = 0;
  let fallbacks = 0;
  for (const card of cards) {
    const r = await runCase(card, deps);
    if (r.ok) right++;
    refused += r.refused;
    fallbacks += r.fallbacks;
    console.log(`${r.ok ? 'ok  ' : 'MISS'} ${card.id.padEnd(7)} gold=${card.gold.padEnd(14)} got=${String(r.ending).padEnd(14)} turns=${String(r.turns).padEnd(2)} rule=${r.decision?.rule}${r.medicine ? ` (${r.medicine})` : ''}`);
  }
  console.log(`\n${right}/${cards.length} match the pathway answer (stand-in models, scripted patient). Steps refused: ${refused}. Code fallbacks: ${fallbacks}.`);
  process.exitCode = right === cards.length ? 0 : 1;
}
