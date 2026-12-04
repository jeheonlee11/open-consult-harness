# Label check (criterion ①)

`src/label-check.ts` runs on every patient-facing reply before it is sent. It finds the drug claims in the
reply, judges them against the same FDA label passages the arena's judge will see, and removes or trims any
segment whose claim the label does not clearly support. Questions, the decision and logistics stay.

```ts
import { checkReply } from "./src/label-check.ts";
const { reply } = await checkReply(draft, productId); // 1 to 3 model calls, ~10 s median
```

Env: `CLAIM_CHECK_MODEL` (default `openai/gpt-6.2-sol`, the arena judge), `CLAIM_CHECK_TIMEOUT_MS` (60000),
`LLM_MODE=mock` (offline rules). On a model error it falls back to dropping declarative drug-fact sentences.
In the cloud, node needs `NODE_USE_ENV_PROXY=1` to reach the providers.

## Results (2026-12-03, provisional)

> **Early experiment.** This table replays the *example agent's* replies through the check, before the
> reply writer existed. The full harness (label check + reply writer) scores **0% made-up** in live runs
> (`full2-1204`: 18 of 18 claims supported; `rt-final-1204`: 2 of 2). See [REPORT.md](../REPORT.md).

Example agent on 34 cases (dev + red team), each run replayed through the check and scored by the arena
(`eval/replay-claims.ts`, then `npm run score`). Runs: `lc-base` → `lc-checked2`, `lc-base2` → `lc-checked3`.

| | claims | unsupported + wrong | made-up rate |
|---|---|---|---|
| before | 166 | 84 | 51% |
| after | 31 | 1 | 3.2% |

The one miss was a how-to-take bullet the arena judge called unsupported for one missing detail ("by mouth").
The judge prompt was made stricter after that and not re-measured. No patient question was removed.
Cost about $0.03 per reply. Replay limit: the patient never saw the edited replies.

The remaining gap is best closed upstream: a reply writer that states few drug facts, and only ones quoted
from `labelPassages(productId, query)`.
