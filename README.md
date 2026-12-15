# open-consult-harness

A small harness for running a text consult with a language model, where the model runs the
conversation and code decides what is allowed. Built only on public clinical pathways and
made-up patients. Demonstration software, not medical care.

## Shape

- **One state.** The chart (`Consult` in `src/types.ts`) is everything known about a consult.
  It travels with the caller as a signed token, so the server stores nothing (`src/state.ts`).
- **The model runs the loop.** Each turn it makes tool calls: choose a pathway, look up a
  record, chart facts, send a message, finish (`src/tools.ts`, `src/converse.ts`).
- **Code checks every step.** A charted fact needs the patient's own words as a quote. A
  message may not name a medicine, dose or outcome. A finish must match what the pathway
  rules prove from the chart.
- **Rules are data.** Each pathway is a JSON file (`protocols/`). Every rule names the ending
  it proves. Conditions are true, false or unknown, and unknown never counts as fine
  (`src/logic.ts`, `src/protocol.ts`).
- **Fail closed.** Unknown fact, failed safety screen, failed reviewer, stalled model or
  unanswered question all end in asking again or a referral, never a supply.
- **Emergency screen every turn**, before the agent sees the message (`src/screen.ts`).
- **Blind reviewer.** A second model decides from the finished chart without seeing the first
  answer. The more cautious of the two endings stands (`src/review.ts`).

Endings, most to least cautious: `emergency`, `refer_same_day`, `refer_routine`, `self_care`, `supply`.

## Run

    npm install
    npm test              # offline, free
    npm run eval:offline  # case cards through the full turn handler, free
    CONSULT_STATE_SECRET=change-me-please-16 npm start

## Status

- Pathways (7): UTI, shingles, sore throat, sinusitis, infected insect bites, impetigo, and a triage-only file for a child's earache. Each file lists how it departs from its source.
- Models: only free stand-ins so far (`src/models/mock.ts`). No real model has run this yet,
  so nothing here says how well it works with one.
- Sources and licences: see `NOTICE.md`.
