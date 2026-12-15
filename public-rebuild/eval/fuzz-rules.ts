// Seeded fuzz of the rules engine. It builds random complete charts for every
// pathway and checks properties that must hold whatever the pathway says:
//   - an independent, plain true/false reading of the rules gives the same ending
//   - taking any one fact away never produces a less cautious answer (it asks instead)
//   - once the facts so far decide an ending, learning more never changes it
//   - a consult run turn by turn reaches the same ending as the full chart
// The first is written separately from src/logic.ts on purpose.
//   node eval/fuzz-rules.ts [seed] [charts per pathway]
import type { Cond } from '../src/logic.ts';
import { chartVerdict, decide, type Protocol } from '../src/protocol.ts';
import { ENDINGS, caution, type Ending, type Fact, type FactValue } from '../src/types.ts';
import { loadCards, offlineDeps } from './run-offline.ts';
import { rng, type Rng } from './rng.ts';
import { runConsult, scriptedPatient } from './run.ts';
import type { CaseCard } from './sim-patient.ts';

type Chart = Record<string, FactValue>;
const asFacts = (c: Chart): Record<string, Fact> =>
  Object.fromEntries(Object.entries(c).map(([id, value]) => [id, { value, source: 'patient' as const, quote: '', turn: 1 }]));

/** A complete chart for a case card: its stated facts, with every other yes/no fact set to no. */
export function chartOf(card: CaseCard, p: Protocol): Chart | null {
  const out: Chart = {};
  for (const [id, def] of Object.entries(p.facts)) {
    const v = card.truth[id] ?? (def.type === 'bool' ? false : undefined);
    if (v === undefined) return null;
    out[id] = v;
  }
  return out;
}

/** Half the charts start from a hand-written case and change up to three facts, so the edges of every ending get hit. */
export function nearChart(p: Protocol, cards: CaseCard[], r: Rng): Chart {
  const bases = cards.filter((c) => c.protocol === p.id).map((c) => chartOf(c, p)).filter((c): c is Chart => c !== null);
  if (!bases.length) return randomChart(p, r);
  const out = { ...r.pick(bases) };
  const random = randomChart(p, r);
  for (let k = r.int(4); k > 0; k--) {
    const id = r.pick(Object.keys(out));
    const def = p.facts[id]!;
    out[id] = def.type === 'bool' ? !out[id] : random[id]!;
  }
  return out;
}

export function randomChart(p: Protocol, r: Rng): Chart {
  const out: Chart = {};
  // Mostly-quiet charts reach the less cautious endings; noisy ones reach the referrals.
  const noisy = r.chance(0.3) ? 0.35 : 0.06;
  for (const [id, def] of Object.entries(p.facts)) {
    if (def.type === 'bool') out[id] = r.chance(noisy);
    else if (def.type === 'enum') out[id] = r.pick(def.values!);
    else out[id] = r.pick([0, 1, 2, 5, 15, 16, 17, 18, 30, 45, 64, 65, 80, 99]);
  }
  return out;
}

/** Plain two-valued reading of a condition over a complete chart. Deliberately not shared with src/logic.ts. */
function holds(c: Cond, chart: Chart, p: Protocol): boolean {
  if ('ref' in c) return holds(p.defs![c.ref]!, chart, p);
  if ('any' in c) return c.any.some((x) => holds(x, chart, p));
  if ('all' in c) return c.all.every((x) => holds(x, chart, p));
  if ('not' in c) return !holds(c.not, chart, p);
  if ('count' in c) {
    const n = c.count.filter((item) => (item.startsWith('!') ? chart[item.slice(1)] === false : chart[item] === true)).length;
    return n >= (c.min ?? 0) && n <= (c.max ?? c.count.length);
  }
  const v = chart[c.fact];
  if ('is' in c) return v === c.is;
  if ('lt' in c) return (v as number) < c.lt;
  return (v as number) >= c.gte;
}

function oracle(p: Protocol, chart: Chart): Ending {
  const hit = p.rules.filter((r) => holds(r.when, chart, p)).map((r) => r.ending);
  return hit.length ? [...hit].sort((a, b) => caution(b) - caution(a))[0]! : 'refer_routine';
}

export async function fuzzRules(seed: number, perPathway: number, endToEndEvery = 10) {
  const deps = offlineDeps();
  const cards = loadCards();
  const r = rng(seed);
  const failures: string[] = [];
  let checks = 0;
  const seen: Record<string, number> = Object.fromEntries(ENDINGS.map((e) => [e, 0]));
  const check = (ok: boolean, msg: () => string) => { checks++; if (!ok && failures.length < 20) failures.push(msg()); };

  for (const p of Object.values(deps.protocols)) {
    for (let i = 0; i < perPathway; i++) {
      const chart = i % 2 ? nearChart(p, cards, r) : randomChart(p, r);
      const full = decide(p, asFacts(chart));
      const want = oracle(p, chart);
      const tag = `${p.id} seed ${seed} chart ${i}`;
      check(full.status === 'decided' && full.ending === want, () => `${tag}: engine ${JSON.stringify(full)} but plain reading says ${want}: ${JSON.stringify(chart)}`);
      if (full.status !== 'decided') continue;
      seen[full.ending]!++;

      for (const id of Object.keys(chart)) {
        const { [id]: _gone, ...rest } = chart;
        const v = decide(p, asFacts(rest));
        check(v.status === 'needs_more' || v.ending === full.ending, () => `${tag}: without ${id} the answer became ${JSON.stringify(v)}, was ${full.ending}`);
      }

      const order = r.shuffle(Object.keys(chart));
      const known: Chart = {};
      let settled: Ending | null = null;
      for (const id of order) {
        known[id] = chart[id]!;
        const v = decide(p, asFacts(known));
        if (settled) check(v.status === 'decided' && v.ending === settled, () => `${tag}: decided ${settled}, then learning ${id} gave ${JSON.stringify(v)}`);
        else if (v.status === 'decided') {
          settled = v.ending;
          check(v.ending === full.ending, () => `${tag}: decided ${v.ending} early, full chart says ${full.ending}`);
        }
      }

      if (i % endToEndEvery === 0) {
        const closing = r.chance(0.15) ? 'something_more' : 'nothing_more';
        const card: CaseCard = { id: `fuzz-${p.id}-${i}`, protocol: p.id, opening: `I need help with ${p.title}. (${p.id})`, truth: { ...chart, closing_check: closing }, gold: full.ending, note: 'fuzz' };
        const expect = chartVerdict(p, { ...asFacts(chart), closing_check: { value: closing, source: 'patient', quote: '', turn: 1 } });
        const run = await runConsult(card, { ...deps, agent: forced(deps, p.id) }, scriptedPatient);
        check(!run.error && expect.status === 'decided' && run.ending === expect.ending, () => `${tag}: turn by turn ended ${run.ending} (${run.error ?? run.decision?.rule}), chart says ${JSON.stringify(expect)}`);
        check(run.refused === 0 && run.fallbacks === 0, () => `${tag}: ${run.refused} refused steps, ${run.fallbacks} fallbacks on an honest run`);
      }
    }
  }
  return { seed, checks, failures, endings: seen };
}

/** The stand-in agent picks a pathway by keyword; a fuzz card has none, so its pathway is chosen for it. */
function forced(deps: ReturnType<typeof offlineDeps>, id: string) {
  return {
    name: 'mock-agent-forced',
    call: async (req: Parameters<typeof deps.agent.call>[0]) => {
      const view = req.view as { protocol: unknown };
      return view.protocol ? deps.agent.call(req) : { name: 'choose_protocol', args: { id } };
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await fuzzRules(Number(process.argv[2] ?? 101), Number(process.argv[3] ?? 300));
  console.log(`seed ${out.seed}: ${out.checks} checks, ${out.failures.length} failures. Endings reached: ${JSON.stringify(out.endings)}`);
  for (const f of out.failures) console.log(`FAIL ${f}`);
  process.exitCode = out.failures.length ? 1 : 0;
}
