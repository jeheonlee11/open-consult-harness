# Clinical consult harness: one week of work, five rounds

This is my work from a five-round harness challenge in December 2026: an AI assistant that talks
with a patient asking for a prescription, builds a chart from the conversation and the patient's
records, and ends in one of five decisions (prescribe, decline, needs more information, urgent
care, physician hand-off). The model runs the conversation; code checks every step it takes.

Everything is here at full size: 116 commits with their original dates (12/4 to 12/10), 57 source
files (about 10,100 lines), 42 test files (about 6,300 lines), the evaluation tools, 80 patient
cases of my own (60 generated variants and 20 held-out), the design write-up and the drawing.

## Where to start

| Read this | For |
|---|---|
| [`submissions/jeheon/DESIGN.md`](submissions/jeheon/DESIGN.md) | The design as it ran in round 5, the drawing, the eight blind runs, the noise between runs and the known limits |
| [`pull-requests/`](pull-requests/) | My write-up for each of the six pull requests, round by round |
| [`submissions/jeheon/harness/src/agent/`](submissions/jeheon/harness/src/agent/) | The round 5 loop: tools, signed state, safety screen, blind reviewer, gates |
| [`submissions/jeheon/harness/API.md`](submissions/jeheon/harness/API.md) | The stateless `POST /v1/converse` API |
| [`submissions/jeheon/REPORT.md`](submissions/jeheon/REPORT.md), [`ROUND2-ANSWERS.md`](submissions/jeheon/ROUND2-ANSWERS.md) | Earlier rounds |
| [`extras/notes/`](extras/notes/) | Working notes from round 5: the cause of each miss in blind runs 1 to 6, the design rationale, a spec for an eval built from failure types, and the reports on the execution-order refactor |
| [`extras/drawings/`](extras/drawings/) | Three working drawings (the problems found, the refactor before and after, the refactor map) and the scripts that draw them |
| [`public-rebuild/`](public-rebuild/) | The same design rebuilt afterwards on public material only. This part runs in full |

## How the rounds went

1. **Round 1.** A harness with a rules layer and a check of every drug claim against the FDA label.
2. **Round 2.** Chart building and the decision split into two stages; a decision API and a web tester.
3. **Round 3.** Start from a first name and a state: identity, consent, records lookup, symptom triage, patients writing in other languages.
4. **Round 4.** Random simulated patients; getting to a finished chart in fewer turns.
5. **Round 5.** A rebuild: the model drives a small loop of tools, the chart is the only state, a blind
   reviewer on a second provider decides from the chart alone, and anything that fails goes to a physician.

## What is not in this repo

The challenge came with material that is not mine, and it is left out:

- the organizer's starter code, product catalog, drug-label pack, patient cases and answer keys
- their records server and patient simulator, and the address and token for the hosted ones
- their documents and their review comments

The folders `arena/`, `docs/` and `examples/` that the code and the write-ups point to are those
files. A snapshot of 24 of their sample records that I had copied into `test/fixtures/round2/` is
removed from every commit.

## What runs here

The harness loads the catalog, the label pack, the sample cases and the records server code from
`arena/` when it starts, so without them most of it does not run.

| | Tests |
|---|---|
| In the challenge repo, with the organizer's files present | 805 of 805 pass |
| In this repo | 232 pass. 12 of the 39 test files load; the other 27 stop at the missing files |

```sh
npm install
npm test        # Node 22 or newer; no API keys, no network
```

The test files that load here: `blind-fixes`, `condition-wording`, `handoffs`, `holdout`,
`label-check`, `label-quotes`, `live-run`, `paths`, `redteam-fuzz`, `refuted`, `safety`, `wh-fuzz`.

The results in the write-ups (blind runs, cost, turn times) were measured on the organizer's
simulated patients, so they cannot be reproduced from this repo alone.

## The rebuild that runs: `public-rebuild/`

After the challenge I rebuilt the design on public material: seven NHS Pharmacy First pathways
as the rules, public medicine directions, and synthetic records in the FHIR format. It has the
same parts (signed state, a model-run loop with tools, a quote behind every fact, an emergency
screen, a blind reviewer that grades item by item, a final gate) in about 2,200 lines with no
runtime dependencies.

```sh
cd public-rebuild
npm test                 # 85 tests
npm run eval:offline     # 82 of 82 case cards
npm run fuzz             # three seeded fuzzers
```

Those numbers are offline runs with stand-in models. No real model has run the rebuild yet; its
own README and DESIGN.md list the limits.

## Edits made for this copy

The code and history are otherwise as written. These changes were applied to every commit:

- The organizer's name is replaced by the word `inhouse` in identifiers, file names and text
  (for example `src/inhouse/records.ts`), and people's names by "the reviewer" or "the organizer".
- The hosted server's address is replaced by `records.example.invalid`.
- Session links are removed from commit messages, and all commits carry one author identity.
- One sentence quoting a review is paraphrased, and the one path label in the drawing is redrawn.
- Added on top: this README, `pull-requests/`, `extras/`, `public-rebuild/`, and a root
  `package.json`, lock file and `tsconfig.base.json` so the tests can be installed and run.

No license is given for this code.
