# Conversational decision API and consult tester

One server gives you both:

- `POST /v1/converse`: the API. Send the patient's context and the conversation so far; get back either the
  next message to the patient, or the final message with the chart and the decision.
- `GET /`: the consult tester, a thin web page on that API. Pick a sample patient (or paste your own context),
  chat as the patient, and see the chart and decision that come out.

## Run it locally

Requires Node 22.18+ (TypeScript runs directly, no build step).

```sh
git clone <challenge-repo-url> && cd harness-challenge
npm ci
cp .env.local.example .env.local      # then fill OPENAI_API_KEY and GEMINI_API_KEY
npm start -w @challenge/jeheon-harness
# open http://127.0.0.1:4802
```

Offline (no keys, no spend; fixed mock answers, every consult ends in a physician hand-off):

```sh
LLM_MODE=mock npm start -w @challenge/jeheon-harness
```

Settings (environment variables):

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4802` | Port |
| `HOST` | `127.0.0.1` | Bind address; `0.0.0.0` in a container |
| `HARNESS_API_KEY` | none | If set, every `/v1/*` call needs `Authorization: Bearer <key>`; open the page as `/?key=<key>`. The challenge runner's endpoints (`/consults`, `/decide`, `/stats`) stay open because the runner sends no key: keep the port private or behind your gateway |
| `HARNESS_STATE_KEY` | random per process | Key that signs the `state` the API hands out (HMAC-SHA256). Set the same value on every instance, and across restarts, or an open consult starts over from its conversation |
| `RECORDS_API_URL`, `RECORDS_API_TOKEN` | none | The records server (round 3+). Without them a consult that needs records hands off |
| `HARNESS_AGENT_MAX_STEPS` | 6 | Model steps per patient message before the turn is stopped (runaway stop; the consult goes to a physician) |
| `HARNESS_MAX_PATIENT_MESSAGES` | 20 | Runaway stop only; there is no turn budget: the agent stops when nothing is still needed |
| `HARNESS_AGENT_EFFORT`, `HARNESS_AGENT_TIMEOUT_MS`, `HARNESS_AGENT_HEDGE_MS` | low, 45 000, 18 000 | The agent's steps; a same-model twin starts if a step has not answered by the hedge time |
| `HARNESS_SCREEN_EFFORT`, `HARNESS_SCREEN_TIMEOUT_MS` | low, 30 000 | The safety screen run on every patient message |
| `HARNESS_DECIDE_EFFORT`, `HARNESS_DECIDE_TIMEOUT_MS`, `HARNESS_REVIEW_DEADLINE_MS` | medium, 80 000, 150 000 | The independent reviewer (Stage B); every try at the same effort, no answer → physician |
| `HARNESS_SPEND_CAP_USD` | none | Stops model calls once this process has spent this much |
| `LLM_MODE` | live | `mock` = no model calls |
| `TYPED_RULES`, `UNCOVERED_FAIL_CLOSED` | shadow | Typed rules for the 11 products the rules engine does not cover: `shadow` logs what they would block, `enforce` blocks, `off` skips |
| `REVIEWER_OUTPUT` | lean | The reviewer answers with a status per item and no prose; `full` asks for the long answer |
| `SCREEN_ASK_FIRST`, `EXIT_MASK`, `CATCH_ALL`, `RECORDS_VOID_FILTER`, `QUOTE_POLARITY_CHECK`, `RULES_CHART_INPUTS`, `STATE_TRANSCRIPT_BINDING` | on | Each guard can be turned off (`0` or `off`) to compare behavior: safety question first, legal endings only, closing question, record rows cleaned at load, typed values checked against the patient's words, typed values into the rules engine, state bound to its conversation |
| `HARNESS_TRACE`, `HARNESS_METRICS_LOG` | none | A directory for one JSON line per agent step, and a file for one line per model call. Both hold patient text: keep them out of the repository |
| `HARNESS_AGENT_MODEL` | `openai/gpt-6.2-sol` | The model that runs the consult (`gemini/<model>` or `openai/<model>`) |
| `REVIEWER_PROVIDER`, `REVIEWER_MODEL` | gemini | The independent reviewer runs on the other provider than the agent; `REVIEWER_MODEL` names an exact model |
| `HARNESS_SCREEN_MODEL`, `HARNESS_DECIDE_MODEL`, `HARNESS_TRANSLATE_MODEL` | Gemini planner model | Model per role (`gemini/<model>` or `openai/<model>`) |

`GET /health` answers 200 when the server is up; `GET /stats` gives latency, cost and outcome counts.

## `POST /v1/converse`

The API keeps no state between calls: the caller stores the conversation and the last `state`, and sends
both each time. Any instance (with the same `HARNESS_STATE_KEY`) can answer any call. Each call runs exactly
one turn of the same agent `POST /consults` runs (`src/agent/agent.ts`).

Request, round 3+ (the patient starts from a first name and a state; the API finds their records):

```json
{
  "asOf": "2026-12-08T10:00:00-07:00",
  "timeZone": "America/Denver",
  "patient": { "name": "Tess", "state": "UT" },
  "messages": [
    { "role": "patient", "text": "hi, it burns when I pee" },
    { "role": "assistant", "text": "Sorry you're dealing with that. I'm an AI assistant in Utah's temporary AI pilot, and you can ask for a doctor anytime. To get started, could you share your full legal name, date of birth, phone or ZIP, and if I can check your records?" },
    { "role": "patient", "text": "Tess Varga, Feb 14 1994, 435-555-0122, yes" }
  ],
  "state": { "...": "the state from the previous answer, unchanged" }
}
```

Request, round 2 (the caller already knows the request and holds the records): send
`request: { kind, productId, note }` and `records` (the `challenge.inhouse-records.v1` shape) instead of `patient`.
There is no identity step, lookup or triage then.

- `messages`: oldest first. The first and the last message must be the patient's. Send the assistant replies
  back exactly as the API returned them. Back-to-back messages from the same side are joined into one turn.
- `state` (optional): the `state` object from the previous `ask` answer, sent back unchanged. Without it the
  API still works, but starts over from the conversation (it may ask again what it already knew).
- `asOf` (optional, default now) is the consult time; `timeZone` defaults to `America/Denver`.

What `state` holds (the agent's chart, `src/agent/state.ts`, version 5): the identity the patient gave
(format-checked), the consent answer and its time, the search count and status, the identity that matched
(used to find the patient again), the request, the loaded protocols, the location (`yes`/`no`/`unclear` with
the patient's words), a stated age, every protocol answer with its source, the patient's words and any earlier
answer it replaced, other concerns, whether the patient asked for a human, and step counters. It never holds
records, record ids or the Patient resource: when a turn needs the records, the API finds the patient again
with the same exact identity rule and re-reads them under the stored consent time (records that can no longer
be found hand the consult to a physician). `state.sig` is the server's signature over the rest; a `state` that
was edited, does not fit its shape, or carries no valid signature is dropped whole and the consult restarts
from the conversation. `state.coverage` and `state.front` are derived for display and ignored when sent back.

Answer while it still needs information:

```json
{
  "status": "ask",
  "reply": "Any fever, chills, or pain in your back or side?",
  "state": { "v": 5, "turn": 2, "identity": { "...": "..." }, "consent": "yes", "request": { "productId": "uti-treatment", "kind": "new", "from": "patient", "...": "..." }, "protocols": ["uti-treatment"], "answers": { "...": "..." }, "sig": "…", "coverage": { "...": "..." }, "front": { "...": "..." } },
  "alreadyAnswered": ["legal name", "date of birth", "mobile phone", "consent to look up records", "reason for visit", "age 18 or older (patient)"],
  "turn": 2, "costUsd": 0.004, "ms": 6100, "notes": ["reply: step 1 6990 ms: update_chart, search_records | search 1: epic phone: match | step 2 4100 ms: load_protocol, reply | ..."]
}
```

Answer once it has enough:

```json
{
  "status": "decided",
  "reply": "I can't prescribe this yet ... You can also share feedback about this AI service directly with Utah's Office of Artificial Intelligence Policy.",
  "decision": { "outcome": "needs_more", "prescription": null, "needs": ["in_person_exam"], "confidence": 0.8, "rationale": "..." },
  "chart": { "facts": [ { "label": "Blood pressure", "value": "148/96 and 152/98 at home last week", "source": "conversation", "date": "2026-11", "status": "patient-reported", "quote": "..." } ], "conflicts": [] },
  "turn": 3, "costUsd": 0.05, "ms": 41000, "notes": []
}
```

- `decision` follows the challenge contract: `prescribe` (with `prescription`), `decline`, `needs_more` (with
  `needs`), `urgent_care`, `defer_to_physician`.
- `chart` is the flat list of facts the decision was made from; each fact names its source and quotes it.
- `turn` counts patient turns. There is no turn budget; `HARNESS_MAX_PATIENT_MESSAGES` is a runaway stop.
- `alreadyAnswered` and `notes` are for display and debugging; they are derived on each call, never stored.
- A decided call usually takes 40 to 90 s (agent step + independent reviewer) and at most about 3 minutes. Use a client timeout of 200 s.
- Errors: `400` for a malformed request (the body says why), `401` for a wrong or missing key. If the models
  or the records server fail, the API does not error: it hands the consult to a physician
  (`defer_to_physician`).

## Sample patients

`GET /v1/examples` lists the organizer's public cases; `GET /v1/examples/<id>` returns one as
`{ context, opening, tester }`. `context` is exactly what a caller would send (without `messages`); `tester` is the
patient persona and hidden facts so a person can play the patient. Gold answers are never sent.
