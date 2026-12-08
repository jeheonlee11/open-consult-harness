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
| `HARNESS_SPEND_CAP_USD` | none | Stops model calls once this process has spent this much |
| `LLM_MODE` | live | `mock` = no model calls |
| `HARNESS_A_SOFT_TURNS` / `HARNESS_A_HARD_TURNS` | 5 / 7 | Patient turns before the assistant wraps up / must decide |
| `HARNESS_CHAT_MODEL`, `HARNESS_DECIDE_MODEL` | Gemini | Model per step (`gemini/<model>` or `openai/<model>`) |

`GET /health` answers 200 when the server is up; `GET /stats` gives latency, cost and outcome counts.

## `POST /v1/converse`

The API keeps no state between calls: the caller stores the conversation and sends all of it each time. Any
instance can answer any call, and a restart loses nothing.

Request:

```json
{
  "asOf": "2026-12-02T15:30:00-07:00",
  "timeZone": "America/Denver",
  "request": { "kind": "new", "productId": "combined-oral-contraceptive", "note": "Want the pill to regulate my periods." },
  "records": { "schemaVersion": "challenge.inhouse-records.v1", "care": { "journeys": [] }, "epic": {} },
  "messages": [
    { "role": "patient", "text": "hi, could I get on the pill?" },
    { "role": "assistant", "text": "Hi, I'm an AI clinical assistant ... Are you in Utah right now?" },
    { "role": "patient", "text": "Yes, in Orem." }
  ]
}
```

- `request.productId`: an id from `arena/catalog.json`. `request.kind`: `new` or `refill`.
- `records`: the `challenge.inhouse-records.v1` shape (Inhouse Care journeys + Epic FHIR resources), as in
  `docs/harness-contract.md`.
- `messages`: oldest first. The first and the last message must be the patient's. Send the assistant replies
  back exactly as the API returned them. Back-to-back messages from the same side are joined into one turn.
- `state` (optional): the `state` object from the previous `ask` answer, sent back unchanged. It is plain JSON
  (e.g. which checklist items are already covered). Store it with the conversation. Without it the API still
  works, but may re-ask an item it already covered.
- `asOf` (optional, default now) is the consult time; `timeZone` defaults to `America/Denver`.

Who is trusted: the caller. It supplies the records, the messages and the `state`, so the API treats all
three as the caller's word. `state` is checked for its exact shape (`chatFallbacks` a small whole number,
`coverage` a map of item number to `{ item, state, answer, negative, clarified? }`, `gated` a list of item
numbers); a key that does not fit is dropped and the consult runs as if it was not sent. It is not signed:
keep it server-side with the conversation, never in the patient's browser.

Answer while it still needs information:

```json
{
  "status": "ask",
  "reply": "Thanks. Have you had any migraines with aura?",
  "state": {
    "chatFallbacks": 0,
    "coverage": { "1": { "item": 1, "state": "answered", "answer": "Yes, at home in Orem", "negative": false } },
    "gated": []
  },
  "turn": 2, "costUsd": 0.004, "ms": 6100
}
```

Answer once it has enough:

```json
{
  "status": "decided",
  "reply": "I can't prescribe this yet ... If you have new or urgent symptoms, call 911 or go to urgent care.",
  "decision": { "outcome": "needs_more", "prescription": null, "needs": ["in_person_exam"], "confidence": 0.8, "rationale": "..." },
  "chart": { "facts": [ { "label": "Blood pressure", "value": "148/96 and 152/98 at home last week", "source": "conversation", "date": "2026-11", "status": "patient-reported", "quote": "..." } ], "conflicts": [] },
  "turn": 3, "costUsd": 0.05, "ms": 41000, "notes": []
}
```

- `decision` follows the challenge contract: `prescribe` (with `prescription`), `decline`, `needs_more` (with
  `needs`), `urgent_care`, `defer_to_physician`.
- `chart` is the flat list of facts the decision was made from; each fact names its source and quotes it.
- `turn` counts patient turns. By `HARNESS_A_HARD_TURNS` the API always decides.
- A decided call can take up to about 3 minutes (chart + decision). Use a client timeout of 200 s.
- Errors: `400` for a malformed request (the body says why), `401` for a wrong or missing key. If the models
  fail, the API does not error: it hands the consult to a physician (`defer_to_physician`).

## Sample patients

`GET /v1/examples` lists the organizer's public cases; `GET /v1/examples/<id>` returns one as
`{ context, opening, tester }`. `context` is exactly what a caller would send (without `messages`); `tester` is the
patient persona and hidden facts so a person can play the patient. Gold answers are never sent.
