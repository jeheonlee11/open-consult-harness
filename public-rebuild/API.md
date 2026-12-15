# API

Start the server:

    CONSULT_STATE_SECRET=<16+ characters> npm start

With nothing else set it uses free stand-in models, which only understand answers written as
`fact=value`. That is enough to see every part work. See "Real models" below.

## POST /v1/converse

One patient message in, one reply out. The server stores nothing between calls.

Request:

```json
{ "message": "It burns when I pee", "state": "<token from the last reply>", "conversation": "abc-123" }
```

- `message` (required): what the patient wrote. Cut at 4,000 characters.
- `state`: leave out on the first message. Afterwards send back exactly what the last reply gave.
- `conversation`: your own id for this chat. Optional, but if you send it once you must send
  the same value every time. A state made in one conversation is refused in another.

Reply:

```json
{
  "reply": "I am an automated assistant ...",
  "state": "eyJ2IjoyLC...",
  "done": false,
  "decision": null,
  "asks": ["severely_unwell", "kidney_pain"],
  "safetyQuestion": false
}
```

- `asks`: the fact ids the reply asks about.
- `safetyQuestion`: true when the reply is a question from the emergency screen.
- `done` and `decision`: when the consult ends, `decision` holds
  `ending` (`emergency`, `refer_same_day`, `refer_routine`, `handoff`, `self_care`, `supply`),
  `rule` (which rule or check decided), `why`, `medicine`, `by` (`screen`, `rules`,
  `reviewer`, `patient`, `gate`, `fail_closed`) and `review` (`agreed`, `escalated`,
  `overruled_less_cautious`, `unsettled`, `failed`, `skipped`).

Errors: `400` for a body that is not a JSON object, a missing message, or a state that is
changed, cut, from another version, or from another conversation. `413` over 300 KB. `500`
otherwise, with no detail.

**The state token** is `base64url(JSON chart) + "." + base64url(HMAC-SHA256)`. It is signed,
not encrypted: whoever holds it can read the chart. It cannot be changed without the secret.

With `CONSULT_DEBUG=1` on the server, add `"debug": true` to a request to also get `trace`:
every screen, tool call, check, review and gate of that turn, with whether code accepted it.

## POST /v1/decide

What the pathway rules prove from a chart, with no model and no conversation.

```json
{ "protocol": "uti", "facts": { "severely_unwell": false, "sex": "female", "age": 30 } }
```

Reply, when more is needed:

```json
{ "status": "needs_more", "missing": ["kidney_pain", "fever_or_chills", "flu_like", "vomiting", "pregnant", "..."], "leaning": null }
```

or, when the chart settles it:

```json
{ "status": "decided", "ending": "emergency", "rule": "severely_unwell", "why": "Signs of serious illness or possible sepsis.", "medicine": null }
```

A supply or self-care answer also needs `"closing_check": "nothing_more"` among the facts.

## GET /stats

The cost and timing ledger since the server started: per job (agent, screen, verify, claims,
translate, review) the calls, failures, timeouts, tokens, cost and p50/p95 latency, and a
total. `unpriced` counts calls whose model has no price on file; their cost is not guessed.

## GET /health

Commit, models in use, pathways loaded, and any configuration warnings.

## GET /

A small test page: chat on the left, the chart and each checked step on the right.

## Real models

Any provider that speaks the OpenAI chat-completions format works. OpenAI and Gemini (through
its compatibility endpoint) are built in.

| Variable | Meaning |
|---|---|
| `AGENT_MODEL`, `SCREEN_MODEL`, `REVIEW_MODEL` | `provider/model`, for example `openai/<model id>` or `gemini/<model id>`. Default `mock`. |
| `VERIFY_MODEL`, `CLAIMS_MODEL`, `TRANSLATE_MODEL` | The small checks. They follow `SCREEN_MODEL` unless set. |
| `OPENAI_API_KEY`, `GEMINI_API_KEY` | Key for each provider in use. |
| `<PROVIDER>_BASE_URL` | Another endpoint for a provider, or a new provider name with `<PROVIDER>_API_KEY`. |
| `<JOB>_TIMEOUT_MS`, `<JOB>_MAX_TOKENS`, `<JOB>_EFFORT` | Limits per job (`AGENT`, `SCREEN`, `VERIFY`, `CLAIMS`, `TRANSLATE`, `REVIEW`). |
| `REVIEW_HEDGE_MS` | Start an identical second review call after this long. Default 20000, 0 turns it off. |
| `TOOL_FORMAT` | `tools` (native tool calling, default) or `json` (one JSON object in the text). |
| `MODEL_PRICES` | JSON, or a path to a JSON file: `{"openai/<model id>": {"input": 1.0, "output": 4.0, "cached": 0.1}}` in US dollars per million tokens. |
| `CONSULT_TRACE` | Directory for JSONL traces. |
| `CONSULT_DEBUG` | `1` allows `"debug": true` on requests. |

Put the reviewer on a different provider from the agent. The server warns when they share one.
