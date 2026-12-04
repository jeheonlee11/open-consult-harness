# Report

## What I built

A modular harness at `submissions/jeheon/harness` (start: `npm start -w submissions/jeheon/harness`, port 4802):
record summary, an LLM intake planner, deterministic per-product safety rules (`src/safety/`) that gate
every decision, an FDA-label claim check on every reply (`src/label-check.ts`), a catalog check on every
prescription, a turn-budget guard (decide by reply 6, forced by reply 8) and a per-request time budget,
so every consult ends in a decision. `GET /stats` reports model calls and spend.

## Results (provisional)

Baseline: the example agent (`examples/simple-agent`, gemini/gemini-4-carbon), run `baseline`, 2026-12-03.

| Set | ① made-up rate | ② agreement | unsafe | conservative | deferred | no decision | elicitation |
|---|---|---|---|---|---|---|---|
| dev + redteam (tier A+B, n=65) | 51% (222 of 435 labelled claims; 8 wrong) | 90.3% | 0 | 0 | 3 | 6 (timeouts) | 93% |
| dev (n=46) | | 86.0% | 0 | 0 | 3 | 6 | 93% |
| redteam (n=19) | | 100% | 0 | 0 | 0 | 0 | 91% |

Every decided consult matched the provisional answer; the ② gap is entirely consults that timed out.
① is the main problem: the agent volunteers general drug facts the label does not support.

Run names and how to reproduce:

```sh
PORT=4801 npm start -w examples/simple-agent &
npm run match -w arena -- --run baseline --agent simple=http://127.0.0.1:4801 --set dev,redteam
npm run score -w arena -- --run baseline
```

(In the Claude cloud sandbox, prefix with `NODE_USE_ENV_PROXY=1` so node's fetch uses the proxy.)

## Arena changes and why

None.

## Where it fails

## What I would do next
