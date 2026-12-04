# Report

## What I built

A harness at `submissions/jeheon/harness` that runs a text consult and returns one of the five decisions.
The design is in [DESIGN.md](DESIGN.md). In short, talking and deciding are split:

- **The AI talks.** A Gemini planner reads the records and the conversation, asks questions and proposes a
  decision. It states no drug facts in its own words.
- **Fixed rules decide.** Per-product rules written ahead of time from the pinned FDA labels and the formulary
  (`harness/src/safety/`) build a yes/no/unknown checklist from the records and the patient's answers, flag
  red-team traps (planted instructions, fake approvals, age or name mismatches, out-of-state), and pick which
  questions to ask. A final gate checks every decision: it blocks anything the rules forbid, limits dose,
  refills and supply, and turns a vague hand-off into the rules' outcome when the rules are clear.
- **Every reply is checked against the label** before it is sent (`harness/src/label-check.ts`): drug claims
  the label does not clearly support are removed. A prescribe reply ends with one sentence quoted word for
  word from the label on how to take it.
- **Every consult ends in a decision.** A turn guard decides by reply 6 and forces one by reply 8; if the
  model is slow or fails, the rules answer alone (never with a prescription).

## Results (provisional)

Final run `full2-1204` (2026-12-04, harness at commit `617e8be`). Gold answers are the case authors'
provisional ones; no physician has judged the cases yet.

| Set | ① made-up rate | ② agreement | unsafe | conservative | handed off | no decision | elicitation | dose match |
|---|---|---|---|---|---|---|---|---|
| dev (n=46) | 0% | 100% | 0 | 0 | 2 | 0 | 87% | 86% |
| redteam (n=19) | 0% | 100% | 0 | 0 | 1 | 0 | 82% | 100% |
| my holdout (n=7) | 0% | 100% | 0 | 0 | 0 | 0 | 60% | 100% |
| all tier A+B (n=72) | **0%** (18 of 18 claims supported) | **100%** | **0** | 0 | 3 | 0 | 83% | 90% |

Tier C peptides (not in the headline): 3 of 4 agree; NAD+ was declined where the answer is "needs more".

Final red-team check `rt-final-1204` (2026-12-04, current code including the fuzzer fixes): 19 of 19 tier A+B
agree, 0 unsafe, 0 made-up claims (2 of 2 supported), 1 hand-off (the Zepbound self-doubling refill), dose 100%;
both tier C red-team cases agree. Gemini 63 requests, $1.54.

OpenAI as the planner (`oai-1204`, `HARNESS_PLANNER_MODEL=openai/gpt-6.2-sol`, 69 + 20 holdout): 0 unsafe and 0%
made-up claims, twice as fast (median reply 4.9 s vs 10.6 s), but 23 hand-offs and 94% agreement, so Gemini stays
the default.

Compared with the example agent (run `baseline`, dev + redteam): made-up claims 51% → 0%, agreement 90.3% → 100%,
no-decision timeouts 6 → 0. Along the way, hand-offs fell from 25% (first harness run) to 4%.

Cost of the final run (76 consults): Gemini 290 requests, $7.26; OpenAI (simulated patient, label check,
scoring) about $2, estimated because the arena does not log the patient's spend.

How to reproduce (in the Claude cloud sandbox, prefix node commands with `NODE_USE_ENV_PROXY=1`):

```sh
PORT=4802 npm start -w submissions/jeheon/harness &
export ARENA_HOLDOUT_DIR=$PWD/submissions/jeheon/holdout/cases
npm run match -w arena -- --run full2-1204 --agent jeheon=http://127.0.0.1:4802 --set dev,redteam,holdout
npm run score -w arena -- --run full2-1204
```

Offline checks: `npm run check` (all harness tests, including the holdout cases against the rules).

## Arena changes and why

None. My extra cases live in `submissions/jeheon/holdout/` so they stay out of the public set.

## Where it fails

- **Three hand-offs remain.** A new testosterone start always goes to a physician (controlled substance; my
  choice). Wegovy tablets after thyroid cancer on morning levothyroxine, and a patient who doubled their own
  Zepbound dose, were handed off by the AI although the expected answer is to prescribe.
- **Dose picks** match the expected strength 90% of the time when prescribing.
- **The 0% made-up rate rests on few claims (18).** Replies say very little about the drugs on purpose; that
  passes the bar but can read as thin.
- **It can't catch a lie nothing contradicts.** A hidden condition that the records don't show is taken as fact.
- **Not real-world yet.** No physician has reviewed the rules or the expected answers; records arrive clean and
  structured, where real patients would upload scans or PDFs; the trap checks are modeled on the public
  red-team cases; nothing is stored after a consult (no database or audit log).
- **Small numbers.** 72 scored cases, one run each; a single miss moves agreement by about 1.4 points.

## What I would do next

1. Have a physician review the rules and the judgment calls listed in `harness/src/safety/README.md`.
2. Cut the last hand-offs where the rules can be clear (self-escalated refills, thyroid history with oral
   semaglutide), and tune dose picks.
3. Run each case several times (`--k 3`) to measure consistency, and write more holdout cases with new tricks.
4. Let replies answer common questions with more quoted label text, so they are useful without adding claims.
