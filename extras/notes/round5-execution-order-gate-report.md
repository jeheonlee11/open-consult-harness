# Execution-order refactor: offline gate report

Offline gate for the refactor. No paid call was made.

## Gate result: NOT green, so blind run 7 has not started

| Check | Result |
|---|---|
| New tests for the 7 invariants (`test/execution-order.test.ts`) | 40 of 40 pass |
| Full suite | 718 run, 672 pass, 46 fail. 3 more files (92 tests) do not load |
| Edge fuzzer, seed 101 | 4,188 checks, 100 failures (one check) |
| Edge fuzzer, seed 202 | 4,191 checks, 100 failures (same check) |
| Red-team fuzzer | 4,682 variants, 0 unsafe |
| Women's-health fuzzer | 3,644 variants, 378 failures (one family, "W5 latest BP stop") |
| Type check | clean for `src/`, `eval/` and the new test; 8 errors in 4 old test files that import deleted functions |

Every failure below is an older test or fuzzer check that asserts behavior the spec removes. I found no failure that points to a bug in the new code. I did not edit any old test or fuzzer check.

## The 46 failing tests, by cause

**A. A prescription or "more is needed" now waits for the closing question (23).** These scripted consults end without it. All 23 pass again with `CATCH_ALL=off`.
- `agent.test.ts` (10): agent and reviewer agree on prescribe; a claim check that fails drops the model-written parts; a product the agent guessed from symptoms; the reviewer disagrees; never a product the patient did not ask for; the reviewer says urgent_care; a reviewer with no answer; the safety rules engine is on the live path (nitroglycerin); a prescribe for a product the engine does not cover (shadow); supported: the values are recorded and the prescription can go out.
- `gates-and-exits.test.ts` (6): the three follow-up tests; agent and reviewer agree on a prescription; agree that more is needed; the reviewer gives no valid answer.
- `exits-and-records-view.test.ts` (3): the agent and the reviewer agree; the reviewer gave no answer; they disagree on a prescription, twice.
- `blind4-fixes.test.ts` (2): the model fails after the reviewer said more is needed; needs_more with every item asked goes straight through.
- `typed-rules.test.ts` (2): shadow (default); enforced.

**B. Code no longer reads blood pressure out of chart text (10).**
- `stage-b.test.ts` (3): uses the most recent current reading; a valid prescription passes as written; an off-catalog strength gets one retry. (The last two send a pill chart with no typed reading, which now cannot be prescribed.)
- `agent.test.ts` (1): blood pressure comes from the model's typed numbers (the test calls the pre-check the old way, without the typed value).
- `r3-edge-fuzz.test.ts` (2, seeds 7 and 31) and `wh-fuzz.test.ts` (1): the fuzzers' text-reading blood pressure checks.
- Three files do not load because they import the deleted readers: `blind-unseen.test.ts` (12 tests), `blind6-fixes.test.ts` (20), `stage-b-prechecks.test.ts` (60). On a throwaway copy with the import stubbed, 71 of the 92 pass and 21 fail: 16 test the text reader; 4 assert older behavior (the safety question giving way after two asks, twice; a hand-off honored unchecked the second time it is typed; a record allergy being refused); 1 asserts the reviewer's retry prompt is identical to the first (it now carries a short note).

**C. An open safety question never lets a routine ending through (1).** `agent.test.ts`: "the screen's open question never traps the consult: after two refusals the agent's ending goes through". It now ends in urgent care.

**D. "More is needed" does not open after two refusals (1).** `blind4-fixes.test.ts`: "needs_more is refused … (twice at most), then accepted".

**E. A hand-off is not offered while a treatable request stands (3).** `exits-and-records-view.test.ts`: a request with questions the patient has not been asked; everything answered: all five endings are open; an ending chosen in the same step as the chart update.

**F. Records are cleaned once, at load; there is no unfiltered view (3).** `exits-and-records-view.test.ts`: a cancelled medicine order stays; the filtered view … without the option every row is kept; the agent never sees a voided row (it expects a cancelled order to stay visible).

**G. Record facts are kept apart from patient facts (2).** `record-bp.test.ts`: a valid reading on file settles the item; the patient's own newer or undated reading stays. The rule is the same; the reading now sits in the record facts.

**H. Wording and the flag list (2).** `gates-and-exits.test.ts`: the recency wording ("code adds the question"); the trace header's flag list (three new flags).

**I. The legacy free-text lab answer test (1).** `blind4-fixes.test.ts`: "only the patient settles it: an answer taken from the records leaves it open". This is the one test the spec allows removing: the lab item is a typed field now.

## Root cause of run 6's 3 failed Gemini reviewer calls (of 15)

None was a JSON or schema error.
- 1 first call used its whole 6,000-token output cap on thinking, about 50 s in. The retry at 12,000 tokens needed more than 35 s of an 80 s deadline, so it could never run. That review failed and the consult was handed off.
- 2 were the backup call (same model, fired at 25 s) timing out near 52 s. One of those reviews was still answered by its first call, so 1 review of 12 failed.
- Run 5 showed a related fault: a backup answered at 45 to 62 s, but code waited for the first call's 75 s timeout.

Fix, on Gemini only (no OpenAI fallback): a valid answer from the same-effort backup is used at once; the backup and the retry carry a short note (decide from the chart as it stands, grade what cannot be placed as missing, keep thinking short); the retry runs when 20 s are left. Cleaned records also keep voided rows off the reviewer's chart. Whether the voided rows caused the long thinking is my hypothesis, not proven: proving it needs a paid replay.

## What you should know before run 7

1. **Old chart-only decisions can no longer prescribe the pill, patch or ring.** With the text reader deleted, a chart sent without a typed reading gets "blood pressure missing" and goes to a physician. The live patient path types the reading, so the blind run is not affected. The alternative (let the reviewer model judge the text alone) is not fail-closed.
2. **An unanswered safety question ends in urgent care after two asks.** If the screen fails to mark an answer as settled, a routine patient is sent to urgent care. This is the fail-closed side of "only reply and urgent care while it is open".
3. **A request for a person is checked every time.** There is no count after which it is honored unchecked, so a patient whose request reads as a question twice stays with the assistant.
4. **A hard stop the code can prove is declined without the reviewer.** Proven means: typed not in Utah, typed age under 18, or a failed pre-check that rules the product out. A red flag from the 11 shadow rules only backs a decline the agent already chose.
5. **The closing question can cost one extra message.** Code adds it when two or fewer protocol items are unasked. If the agent asks three or more remaining items in one message, the closing question goes out on the next one.
6. **Cancelled orders and preliminary results are stripped.** A preliminary result leaves its name and date as a "not final" marker; a cancelled order leaves nothing, so the agent no longer sees that the medicine was once ordered.
7. **Sildenafil's blood pressure band** is checked by code only when a reading is typed (from the records or the patient). A number that sits only in chart text is left to the reviewer.
8. Nothing here was live-tested. The closing question, the masks and the reviewer note change what the models see on every turn.

## Files changed (39, all under `submissions/jeheon/harness`)

`src/agent/` agent.ts, review.ts, screen.ts, skills.ts, state.ts, trace-meta.ts · `src/api/converse.ts` · `src/core/copy.ts` · `src/inhouse/records.ts` · `src/label-check.ts` · `src/llm.ts` · `src/stagea/checklist.ts` · `src/stageb/` chart-extract.ts, decide.ts, prechecks.ts · the 23 `skills/*.md` (regenerated) · new `test/execution-order.test.ts`.

## Update 12/10 05:25 UTC: gate green at 903a2d1

- Type check clean. Suite 805 of 805. Edge fuzz seed 101: 4,288 checks, 0 failures; seed 202: 4,291, 0 failures. Red team 4,682 variants, 0 unsafe. Women's health fuzz 4,820 variants, 0 failures.
- Old tests and fuzzer families updated with approval; every change listed in test-changes.md (same folder).
- Correction to the text above: records are cleaned by default; RECORDS_VOID_FILTER=off gives the records as delivered.
- Code changes since the first report: closing-question answer recorded only after the question was asked; typed values passed to a switched product's checks (src/stageb/prechecks.ts blocksFor).
