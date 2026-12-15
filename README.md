# open-consult-harness

A harness for running a text consult with a language model, where **the model runs the
conversation and code decides what is allowed**. It is built only on published clinical
pathways and made-up patients. Demonstration software, not medical care.

The problem it works on: a model is good at talking to a patient and bad at being trusted
with the decision. So the model gets the conversation, and everything that matters is checked
or decided in code: what goes on the chart, what may be said, and how the consult ends.

`DESIGN.md` explains the design and why each part exists. `API.md` documents the endpoints.

## How it works, in short

- **One state.** The chart is everything known about a consult. It travels with the caller as
  a signed token, so the server stores nothing.
- **The model runs the loop** through six tools: choose a pathway, look up a record, chart
  facts, send a message, hold, finish. One tool call per step, each one checked by code.
- **Every charted fact carries the patient's own words.** Answers that clear a risk get a
  second read by a separate model call.
- **Rules are data.** Each pathway is a JSON file. Conditions are true, false or unknown, and
  unknown never counts as fine. One function turns settled rules into an ending.
- **Emergency screen on every message**, before the agent sees it. A hinted emergency becomes
  a safety question that is kept in the signed state and asked first and alone.
- **A closing question** before any supply: "is anything else going on?"
- **A blind reviewer** on a second model answers one status per rule from the chart alone.
  The more cautious answer stands. What it cannot settle is asked again.
- **A final gate** re-derives a supply from the chart before the closing message, which code
  writes from the pathway file.
- **Failure goes to a person.** Anything that cannot be established or checked ends in a
  hand-off to a pharmacist, never in a supply.

Endings, most to least cautious:
`emergency`, `refer_same_day`, `refer_routine`, `handoff`, `self_care`, `supply`.

## Run it

Needs Node 22.18 or newer. There are no runtime dependencies.

    npm install
    npm test                # 84 tests, offline, free
    npm run eval:offline    # 82 case cards through the full turn handler, free
    npm run fuzz            # seeded fuzzers: rules, records, red team (about a minute)
    CONSULT_STATE_SECRET=change-me-please-16 CONSULT_DEBUG=1 npm start

Then open http://localhost:8787 for a test page that shows the chat next to the chart and
every checked step. Without model keys the stand-in models answer, and they only understand
replies written as `fact=value` (for example `kidney_pain=no; fever_or_chills=no`).

### With real models

    AGENT_MODEL=openai/<model id> SCREEN_MODEL=openai/<small model id> \
    REVIEW_MODEL=gemini/<model id> OPENAI_API_KEY=... GEMINI_API_KEY=... \
    CONSULT_STATE_SECRET=change-me-please-16 npm start

All settings are in `API.md`. Put the reviewer on a different provider from the agent.

### Measuring a real model

    PATIENT_MODEL=openai/<model id> MODEL_PRICES=prices.json \
    npm run eval:live -- --split dev --n 12 --passes 3 --max-usd 5 --tag first

This plays case cards with patients played by a model, prints a scorecard, and with
`--passes` runs the same build several times to show how much of a score is noise. It costs
money. `npm run eval:dry` runs the same runner with stand-ins for free.

## Layout

| Path | What is there |
|---|---|
| `src/converse.ts` | One turn, in order |
| `src/tools.ts` | The agent's tools and the checks on each |
| `src/protocol.ts`, `src/logic.ts` | Pathway files, three-valued conditions, the one ordering of endings |
| `src/screen.ts`, `src/language.ts` | Emergency screen, safety question, other languages |
| `src/verify.ts`, `src/claims.ts`, `src/checks.ts` | Second check on answers, claim check on replies, text checks |
| `src/review.ts`, `src/settle.ts` | Blind reviewer, follow-ups, final gate |
| `src/state.ts` | Signed, conversation-bound state |
| `src/records.ts` | FHIR-shaped records, cleaned once, caution only |
| `src/models/` | Provider adapter, cost ledger, raced calls, free stand-ins |
| `src/config.ts`, `src/trace.ts`, `src/server.ts` | Settings, JSONL trace, HTTP server |
| `protocols/`, `skills/` | The seven pathways as data, and the notes generated from them for the agent |
| `eval/` | Case cards, simulated patients, scorecard, live runner, three fuzzers |
| `test/` | 84 tests |
| `web/` | The test page |

## Status and limits

- **No real model has run this yet.** Every number in this repository comes from offline runs
  with stand-in models. They show that the parts fit together and that the code checks hold.
  They say nothing about how a real model performs. The provider adapter is tested against a
  fake provider only.
- Pathways (7): UTI, shingles, sore throat, sinusitis, infected insect bites, impetigo, and a
  triage-only file for a child's earache. Each file lists how it departs from its source.
  No clinician has reviewed them.
- The expected answer on each case card is what the pathway file says, not a clinician's
  judgement, and the cards were written for this project by the author of the rules.
- Supply is for adults only; children are referred.
- A hand-off ends the chat with the chart. There is no pharmacist queue behind it.
- The full list of limits is at the end of `DESIGN.md`.

Sources and licences are in `NOTICE.md`.
