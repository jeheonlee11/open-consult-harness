// Runs consults with patients played by a model and prints a scorecard.
//
//   node eval/run-live.ts --n 12 --seed 7 --split heldout --styles plain,terse,rambling \
//        --passes 1 --max-usd 5 --tag first-run
//
//   --dry        stand-in models and the scripted patient: free, checks the plumbing only
//   --passes K   run the same consults K times with the same build, to measure noise
//   --split      dev | heldout | all. Tune on dev; report heldout. The split is fixed by case id.
//   --max-usd    stop starting new consults once the ledger passes this (needs MODEL_PRICES)
//
// Models come from the same environment variables as the server (see src/config.ts),
// plus PATIENT_MODEL for the simulated patient. This costs money unless --dry is given.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { build, realModel } from '../src/config.ts';
import { inTurn } from '../src/models/meter.ts';
import { gitCommit, openTrace } from '../src/trace.ts';
import { STYLES, modelPatient } from './persona.ts';
import { hash, rng } from './rng.ts';
import { runConsult, scriptedPatient, type ConsultRun, type Patient } from './run.ts';
import { classify, noise, renderScorecard, scorecard } from './score.ts';
import type { CaseCard } from './sim-patient.ts';

const root = new URL('..', import.meta.url).pathname;

export const splitOf = (id: string): 'dev' | 'heldout' => (hash(id) % 10 < 7 ? 'dev' : 'heldout');

export function loadCards(): CaseCard[] {
  const dir = `${root}eval/cases`;
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().flatMap((f) => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as CaseCard[]);
}

/** The consults of one run: which cards, in which style. Fixed by the seed. */
export function sample(cards: CaseCard[], opts: { n: number; seed: number; split: string; styles: string[] }): { card: CaseCard; style: string }[] {
  const r = rng(opts.seed);
  const pool = cards.filter((c) => opts.split === 'all' || splitOf(c.id) === opts.split);
  return r.shuffle(pool).slice(0, opts.n).map((card) => ({ card, style: r.pick(opts.styles) }));
}

export interface LiveOptions { n: number; seed: number; split: string; styles: string[]; passes: number; maxUsd: number | null; parallel: number; dry: boolean; tag: string; env?: Record<string, string | undefined>; quiet?: boolean; outDir?: string | null }

export async function runLive(o: LiveOptions) {
  const env = o.env ?? process.env;
  const { deps, meter, models, warnings } = build(root, o.dry ? { CONSULT_STATE_SECRET: 'dry-run-secret-0000' } : { ...env, CONSULT_STATE_SECRET: env.CONSULT_STATE_SECRET ?? 'eval-run-secret-0000' });
  const say = (s: string) => { if (!o.quiet) console.log(s); };
  let patientFor: (style: string) => Patient;
  const used: Record<string, unknown> = { ...models };
  if (o.dry) {
    patientFor = () => scriptedPatient;
    used.patient = 'scripted';
  } else {
    if (Object.values(models).includes('mock')) throw new Error('A live run needs AGENT_MODEL, SCREEN_MODEL and REVIEW_MODEL set to real models. Use --dry for the free plumbing check.');
    const id = env.PATIENT_MODEL;
    if (!id) throw new Error('Set PATIENT_MODEL (provider/model) for the simulated patient.');
    const patientModel = realModel('PATIENT', id, env, meter, [45_000, 1500]);
    patientFor = (style) => modelPatient(patientModel, style);
    used.patient = id;
    if (o.maxUsd !== null) {
      const missing = [...new Set([models.agent, models.screen, models.verify, models.claims, models.translate, models.review, id])].filter((m) => !meter.prices[m]);
      if (missing.length) throw new Error(`--max-usd needs a price for every model. Missing in MODEL_PRICES: ${missing.join(', ')}`);
    }
  }
  for (const w of warnings) say(`warning: ${w}`);
  const styles = o.dry ? ['scripted'] : o.styles;
  for (const s of styles) if (!o.dry && !STYLES[s]) throw new Error(`unknown style "${s}"`);
  const plan = sample(loadCards(), { n: o.n, seed: o.seed, split: o.split, styles });
  const outDir = o.outDir === null ? null : o.outDir ?? `${root}runs/${o.tag}`;
  const commit = gitCommit(root);
  const trace = outDir && !o.dry ? openTrace(outDir, { commit, models: used, seed: o.seed, split: o.split, tag: o.tag }, meter) : null;
  if (outDir) mkdirSync(outDir, { recursive: true });

  const passes: ConsultRun[][] = [];
  let stopped = false;
  for (let pass = 0; pass < o.passes && !stopped; pass++) {
    const runs: ConsultRun[] = [];
    const queue = [...plan];
    const worker = async () => {
      for (;;) {
        const next = queue.shift();
        if (!next) return;
        if (o.maxUsd !== null && meter.summary().total.costUsd >= o.maxUsd) { stopped = true; return; }
        let turn = 0;
        const run = await inTurn({ consult: `${next.card.id}/${next.style}/p${pass + 1}`, turn: 0 }, () =>
          runConsult(next.card, deps, patientFor(next.style), { style: next.style, onTurn: (r) => trace?.turn({ consult: `${next.card.id}/${next.style}/p${pass + 1}`, turn: ++turn, message: '', ms: 0 }, r) }));
        runs.push(run);
        say(`pass ${pass + 1} ${classify(run).padEnd(16)} ${run.id.padEnd(26)} wanted ${run.card.gold.padEnd(14)} got ${String(run.ending).padEnd(14)} ${run.messages} msgs${run.error ? ` ERROR ${run.error}` : ''}`);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, o.parallel) }, worker));
    runs.sort((a, b) => a.id.localeCompare(b.id));
    passes.push(runs);
  }
  const all = passes.flat();
  const card = scorecard(all);
  const ledger = meter.summary();
  const notes = [
    o.dry ? 'Dry run: stand-in models and a scripted patient. It shows the runner and the scoring work. It says nothing about a real model.' : 'The patients are played by a model from case cards written for this project. The expected answer is what the published pathway says, not a clinician\'s judgement.',
    stopped ? `Stopped early at the $${o.maxUsd} limit; fewer consults ran than planned.` : '',
  ].filter(Boolean);
  const md = renderScorecard(card, {
    title: `Run ${o.tag}: ${plan.length} consults x ${passes.length} pass(es), split ${o.split}, seed ${o.seed}, build ${commit}`,
    models: used, cost: o.dry ? undefined : { costUsd: ledger.total.costUsd, unpriced: ledger.total.unpriced },
    noise: passes.length > 1 ? noise(passes) : undefined, notes,
  });
  if (outDir) {
    writeFileSync(`${outDir}/scorecard.md`, md);
    writeFileSync(`${outDir}/results.json`, JSON.stringify({ commit, models: used, options: { ...o, env: undefined }, scorecard: card, noise: passes.length > 1 ? noise(passes) : null, ledger, runs: all.map((r) => ({ ...r, outcome: classify(r) })) }, null, 1));
  }
  say(`\n${md}`);
  if (outDir) say(`Saved to ${outDir}${trace ? ` (trace ${trace.file})` : ''}`);
  return { scorecard: card, passes, ledger, markdown: md, stopped };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values: v } = parseArgs({ options: {
    n: { type: 'string', default: '12' }, seed: { type: 'string', default: '1' }, split: { type: 'string', default: 'dev' },
    styles: { type: 'string', default: 'plain,terse,rambling,hedging,self_correcting,second_concern,volunteers' },
    passes: { type: 'string', default: '1' }, 'max-usd': { type: 'string' }, parallel: { type: 'string', default: '3' },
    dry: { type: 'boolean', default: false }, tag: { type: 'string', default: `run-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}` },
  } });
  try {
    const out = await runLive({
      n: Number(v.n), seed: Number(v.seed), split: v.split!, styles: v.styles!.split(',').filter(Boolean), passes: Number(v.passes),
      maxUsd: v['max-usd'] ? Number(v['max-usd']) : null, parallel: Number(v.parallel), dry: v.dry!, tag: v.tag!,
    });
    process.exitCode = out.scorecard.errors ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  }
}
