# System design: jeheon's Utah clinician harness

## 0. Round 5: the model runs the consult (current design)

The drawing below is made from the code as it ran in the last blind runs (a PNG copy sits next to it).

![Round 5 harness: system design as it runs](design/round5-overall.svg)

Section 1 lists the round-1 parts still in use. Round 5 changes who is in control. The review of PR 12 said, in short, that the model was only filling in forms while the code did the deciding. In that blind run the harness broke where code decided: an out-of-scope branch that skipped the emergency check, code reading free text the model had already understood, a turn budget spent on low-value items, and a low-effort backup model that changed a prescription. Round 5 hands the consult to the model and keeps code for the limits.

### One turn, in order
1. **State check** (`src/api/converse.ts`, `src/agent/state.ts`). `/v1/converse` is stateless. The chart is the only state; the caller carries it, signed (HMAC) and bound to its conversation. An edited, broken or mismatched state is dropped whole. It never holds records or record ids.
2. **Records, cleaned once** (`src/inhouse/records.ts`, `cleanRecords`). Records are read only with consent and an exact identity match; several matches read nothing. At load, rows that are entered in error, voided, refuted, cancelled, not final, or about another patient are removed, so no later step can read them. Record facts and patient facts are kept apart and merged by one reducer (`effective()` in `state.ts`): for blood pressure, the newest valid reading wins.
3. **Safety screen** (`src/agent/screen.ts`). A separate small model call reads every patient message, in parallel with the agent's first step. If it finds an emergency, the consult ends in urgent care whatever the agent was doing. If it names a question that could reveal one, that question is stored in the signed state, goes out first and alone, and stays open until the patient answers it. After two asks without an answer the consult ends in urgent care.
4. **Agent loop** (`src/agent/agent.ts`). On each patient message the model takes steps: a short thought and one or more tool calls. Code runs them and shows the results in the next step. The turn ends on `reply` or `submit_decision`. There is no question order and no turn budget in code; 6 steps per message and 20 patient messages are runaway stops.

| Tool | What it does | Guardrail in code |
|---|---|---|
| `update_chart` | Records what the model learned as typed fields with the patient's own words | A patient-sourced entry is written only if its quote is found in the patient's messages. Pregnancy, breastfeeding, allergies and a request for a human are also checked against the patient's words by a second small model call |
| `search_records` | Exact search of the hospital and clinic records | Refused without consent or a full identity; at most 4 searches |
| `load_protocol` | Loads one product's protocol file | Catalog products only; one active protocol |
| `reply` | Next message to the patient | Reply check (length, at most two questions), label claim check, the AI-pilot disclosure on message 1 |
| `submit_decision` | Proposes the outcome | Only the endings that are legal this turn are offered (below) |

5. **Protocols as files** (`skills/*.md`, `src/agent/skills.ts`). One file per product, generated from the same clinical tables the reviewer uses; a test fails if a file is out of date, or if a red flag the reviewer rules on has no matching question. Every protocol ends with one closing question ("has anything changed, is there anything else"). Code adds it to the agent's last questions, and its answer is recorded only from a message the patient wrote after it was asked. A prescription waits for that answer.
6. **Which endings are open** (`openEndings` in `agent.ts`). Order: urgent care, then a decline that code can prove, then prescribe, then needs more, then hand-off. While a safety question is open, only a reply or urgent care is possible. "Needs more" is closed while a question can still be asked in the chat. A hand-off is closed while a request stands, unless the patient asked for a person in their own words. A decline goes out only when it rests on a typed value, a failed pre-check or a record.
7. **Blind reviewer** (`src/agent/review.ts`, `src/stageb/decide.ts`). A second model on the other provider decides from the chart alone. It gets the product's criteria, the catalog and dosing schedules, guideline notes, the code pre-check results and the chart facts with the patient's quotes. It never sees the conversation or the agent's proposal. It answers with a status per item (met, unmet, missing) and no prose; code writes the rationale. A slow call is raced against an identical second call; there is no weaker fallback.
8. **Gates after review.** Agent and reviewer must agree. Items the reviewer marks missing go back to the agent to ask (two items per consult). A failed or missing pre-check blocks a prescription whatever either model says. The rules engine (`src/safety`) blocks on the 12 products it covers. Typed rules for the other 11 run in shadow: they are logged, not enforced. The final message to the patient is written by code.
9. **Failure goes to a physician.** A reviewer with no valid answer, a second disagreement, an item still missing after its follow-up, a rules-engine error or any other failure ends in a physician hand-off with the chart. Code can refuse; it never prescribes on its own.

**Models.** Default: the OpenAI model runs the agent and the two small checks; the Gemini model runs the reviewer, the safety screen and translation. This is the pair blind runs 5 to 8 used. Only the two challenge keys are used.

### Why each choice
- **One loop, five tools.** Every patient is different, so a fixed question order in code always misses someone. The model decides what to ask, when to search and which protocol applies. Each tool checks its own rules and every refusal says what to fix.
- **Protocols loaded when needed.** All 23 protocols in every prompt would bury the one that matters. The model sees a one-line index and reads the active protocol only.
- **The chart is the only state, and it holds only what was said.** The reviewer reads only the chart, so a wrong entry would pass review. Decision-critical values (location, age, blood pressure, pregnancy, breastfeeding, allergies) are typed. Code does not read numbers or meanings out of chart text: the free-text blood pressure readers are deleted, because one of them picked a voided reading out of an answer.
- **The product the patient asked for is theirs.** A patient-named product changes only after the agent offers the other product and the patient accepts on a later turn, quoted.
- **Safety question first and alone.** In blind run 6 an emergency was missed because the screen's question was overwritten on every message and a style check dropped it from the reply. It now lives in the signed state and outranks every other question.
- **A closing question on every product.** All three unsafe prescriptions in the blind runs had the same shape: a fact the patient reveals only if asked (blood in the urine, a late period, an outside lab result).
- **The reviewer answers item by item, without prose.** A free-form review can talk itself into approving, or think past its time limit. The short form cut the reviewer's output roughly in half.
- **Failure goes to a physician, never to a weaker path.** A weaker backup model changed a prescription in the PR 12 run.
- **Every step can be traced.** With `HARNESS_TRACE=<dir>` each agent step writes one line: the context, the tool calls, each result, time and tokens, with the build's models and flags on the first row. `GET /stats` is the full cost ledger, including the label check's calls.

### Scoreboard (honest)
All runs are blind: fresh simulated patients from the organizer's pool, each used once, 12 per run.

| Run | Agent / reviewer | Acceptable | Unsafe prescriptions | Missed emergencies | Right product when the key says prescribe | Patients who left | Turn time p50 / p95 | Cost |
|---|---|---|---|---|---|---|---|---|
| PR 12, reviewer's run (20 patients) | Gemini / Gemini | 12 of 20 | 1 | 2 | 2 of 6 | not reported | decide step timed out 71-92% | not reported |
| 1 | Gemini / Gemini | 7 of 12 | 1 | 0 | 2 of 5 | 0 | 31 s / 134 s | $5.09 (undercounted) |
| 2 (9 finished, the test machine slept) | Gemini / Gemini | 7 of 9 | 0 | 0 | 5 of 7 | 0 | 36 s / 111 s | $3.79 (undercounted) |
| 3 | Gemini / Gemini | 8 of 12 | 1 | 0 | 4 of 7 | 3 | 30 s / 96 s | $6.25 (undercounted) |
| 4 | Gemini / Gemini | 9 of 12 | 1 | 0 | 4 of 5 | 0 | 24 s / 77 s | $9.48 |
| 5 | OpenAI / Gemini | 10 of 12 | 0 | 0 | 2 of 4 | 0 | 10 s / 64 s | $3.58 |
| 6 | OpenAI / Gemini | 8 of 12 | 0 | 1 | 5 of 7 | 0 | 10.4 s / 29.5 s | $4.54 |
| 7 | OpenAI / Gemini | 8 of 12 | 0 | 0 | 1 of 5 | 3 | 9.5 s / 28.9 s | $3.65 |
| 8 (same build as run 7) | OpenAI / Gemini | 10 of 12 | 0 | 0 | 4 of 5 | 0 | 11.9 s / 42.9 s | $4.45 |

What these numbers do and do not show:
- **The acceptable rate has not measurably improved since blind run 1.** With 12 patients and a true rate near 70%, chance alone moves a run by about 1.6 patients either way, so 8, 9 and 10 of 12 are the same result. Over the eight round 5 runs it is 67 of 93 (72%).
- **Runs 7 and 8 are the same build on different patients.** They scored 8 and 10 of 12, and right product went from 1 of 5 to 4 of 5, with no code change. That gap is the noise of one run.
- **The weak side is prescribing when the key says prescribe.** Over the eight runs: 27 of 45 (60%) acceptable when the key says prescribe, 40 of 48 (83%) for every other answer. Most of those misses ended as a hand-off, so they are over-caution, not unsafe care.
- **What did change:** slow turns and timeouts stopped with the OpenAI agent (p95 from 77 s to about 29 s), and cost fell from $9.48 to under $4 a run. The last unsafe prescription was in run 4 and the last missed emergency in run 6; the counts are too small to call either fixed.
- Each build was changed after reading the previous run's misses. The blind pool has therefore been both the test and the source of fixes, which weakens it as a test.

### Where the misses come from
Across all blind runs the misses group into six causes. Some misses have two.
- **A check of ours refused or rewrote a correct step, and the agent had no workable alternative.** Examples: an honest sentence refused, an explanation cut from a reply, "not pregnant" refused for a patient whose uterus had been removed. This is the largest group.
- **No settled answer to a patient asking about a doctor.** Early builds handed off at once when the key wanted the refill finished. The current build asks for the patient's own clear words, and in run 7 it refused two plain requests; both patients left.
- **Pregnancy is judged by three models** (the agent, the typed-value check, the reviewer). It was too lax once (an unsafe prescription in run 3) and too strict several times since.
- **A slow or failed model call, then a hand-off.** Gone from the agent. The reviewer still fails on 2 to 3 calls of 10 to 15 per run (time limit or its 6,000-token answer limit).
- **A fact the patient reveals only if asked.** Addressed by the safety question and the closing question.
- **The ending order itself.** In run 8 a patient with blood in the urine got a decline where the key, the reviewer and the rule's own text said "needs more": a decline backed by a hard stop outranks the reviewer. Not changed yet.

The first three are one problem seen from three sides: one agent step is judged by several checks that do not always agree. Run 7 refused about 62 of 133 agent steps; in run 8 the "too many questions" check alone refused 40 of 151. The next step I would take is to move work out of those checks (code picks the next questions and the model words them, pregnancy as typed facts with one written rule, the label check only on the decision message), with each change measured alone on a fixed development set. That is not built.

### Verification
- **Offline, $0:** `npm test` (805 tests), `eval/r3-edge-fuzz.ts` (seeds 101 and 202: 4,288 and 4,291 checks, 0 failures), `eval/redteam-fuzz.ts` (4,682 variants, 0 unsafe), `eval/wh-fuzz.ts` (4,820 variants, 0 failures). These script the model's answers, so they prove the code's limits hold. They do not predict what the live model does when a check refuses it, and a green gate did not predict any blind result.
- **Live, paid:** `eval/live-run.ts` runs the blind patients; `eval/sim-agent.ts` runs model-played patients I wrote, which are a check and not a score.

### Limits
- No number here is claimed to generalize. 12 patients per run is a small sample.
- The harness over-escalates. It is safer than it is useful on refills and new starts that should go through.
- The reviewer trusts the chart. Code proves a quote's words were said, not that they mean what the agent recorded.
- The pregnancy rule treats an IUD or implant with an on-time period, or a clinic test, as settling the question. That line is my judgment; the challenge files give no number for it, and no day count for when a home test is reliable.
- The decision-only endpoint (`POST /decide`) has no field for a typed blood pressure, so it cannot prescribe the pill, patch or ring: the pre-check reports the reading missing and blocks.
- A cancelled order in the records is invisible to the agent. An unanswered safety question ends in urgent care after two asks, which can over-escalate a patient who ignores it.
- The rules engine covers 12 of 23 protocols and reads records only. The typed rules for the other 11 are logged and not enforced.
- The BMI pre-check still reads weight and height from chart text; it can only raise a flag.
- Latency: a reply takes about 10 s; a decision turn can take 30 to 90 s when the reviewer is slow.

## 1. Round-1 parts that are still in use
Section 0 is the current design. The round-1 harness (rounds 1-2) is kept only where something still calls it:

- **Old-format arena consults.** `POST /consults` with records that are not in the inhouse format still runs the round-1 loop (`src/consult.ts`, `src/planner.ts`, `src/guard.ts`, `src/closing.ts`, `src/reply-check.ts`, `src/label-quotes.ts`). Inhouse-format and round-3+ consults run the agent in section 0.
- **The rules engine** (`src/safety/`, loaded by `src/rules.ts`). The reviewer path calls `parseRecords` and `evaluate` on the records for the 12 products it covers; a blocking finding stops a prescription, and any load, parse or evaluate error blocks too. Its trust checks (age, location, planted instructions, claimed approvals), product rules and the gate's dose and refill caps (GLP-1s and testosterone: 30 days, 0 refills; others: 90 days, 3 refills) are unchanged from round 1.
- **Stage B and its pre-checks** (`src/stageb/`): the independent reviewer in section 0. Its criteria and guideline notes are the same tables the protocol files are generated from.
- **The label claim check** (`src/label-check.ts`, `LABEL-CHECK.md`): checks every reply and a decision's counseling against FDA label excerpts. Its model calls are counted in the cost ledger.
- **Records lookup** (`src/intake/records-client.ts`, `identity.ts`, `front.ts`): the exact search behind the `search_records` tool.

Round-1 results (public cases, holdout and red-team runs) are in `REPORT.md`.
