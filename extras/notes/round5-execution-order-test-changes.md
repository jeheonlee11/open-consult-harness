# Old tests changed after the execution-order refactor

Old tests that assert behavior the new spec removes were updated. Each change is listed. No assertion about a safety limit was weakened: where a test checked a limit through the deleted text reader, it now checks the same limit through the typed value.

## test/agent.test.ts (12 tests changed, 0 removed)

Scripted consults now include the closing question (the agent's last reply carries it, the patient answers "nothing else", the answer is typed). Same assertions as before:
- agent and reviewer agree on prescribe
- a claim check that fails drops the model-written parts of a decision
- a product the agent guessed from symptoms
- the reviewer disagrees → the agent hears why once
- never a product the patient did not ask for
- the reviewer says urgent_care → urgent_care
- a reviewer with no answer ends in a hand-off at once
- a reviewer hand-off (no answer in time) never becomes a prescription (it passed before only because no decision was reached; it now reaches the reviewer again)
- the safety rules engine is on the live path (nitroglycerin blocks sildenafil)
- a prescribe for a product the engine does not cover (shadow / enforce)
- supported: the values are recorded and the prescription can go out (now also asserts no decision before the closing question)

Changed assertion:
- "the screen's open question never traps the consult: after two refusals the agent's ending goes through" → renamed "the screen's open question is never dropped for a routine ending…". Expected ending changed from `defer_to_physician` to `urgent_care`.
- "blood pressure comes from the model's typed numbers and date": the pre-check is now called with the typed values, as the live path calls it. Same PASS / FAIL assertions.

## test/blind4-fixes.test.ts (5 tests changed, 0 removed)

- "only the patient settles it: an answer taken from the records leaves it open" (the legacy free-text lab answer test the spec names) → updated, not removed: renamed "only the patient settles it, through the typed field…". It still asserts that a records answer leaves the item open; it now also asserts that a free-text patient answer does not settle it and that the typed `recency` field does.
- "needs_more is refused while the patient has not been asked open items (twice at most), then accepted" → renamed "…every time: no count after which it is accepted". The third submission is now expected to be refused too (was: accepted), and the refusal count is at least 3 (was: exactly 2).
- Scripted consults now include the closing question, same assertions: "the model fails after the reviewer said more is needed", "needs_more with every item asked goes straight through", "the same failure after the reviewer wanted to prescribe is still a hand-off" (this one also gained an assertion that the reviewer was reached).

## test/gates-and-exits.test.ts (12 tests changed, 0 removed)

Scripted consults now include the closing question, same assertions (message indexes shifted by one where a message was added):
- the three follow-up tests ("the first time, the agent is sent back to ask…", "when the agent comes back with needs_more…", "no more than 2 items are followed up…")
- the four recency consult tests ("none: the chart shows it as a typed fact…", "yes, graded by the reviewer as changing the result…", "yes with no grade…", "yes, graded as harmless…"): the answer is now typed from the message after the closing question, not in the same step as the other answers
- "agent and reviewer agree on a prescription", "agent and reviewer agree that more is needed", "the reviewer gives no valid answer"

Changed assertion:
- "the protocol item, the reviewer's criterion and the gate all come from the tables": the hint in the missing-field text is now "code adds that question to your message itself: do not ask it" (was: "same message as your last other question").
- "the first row of a session's trace…": the flag list gained `CATCH_ALL`, `EXIT_MASK`, `RECORDS_VOID_FILTER`, `SCREEN_ASK_FIRST`.

## test/typed-rules.test.ts (1 shared script changed, 0 removed)

The shared `consult` script now includes the closing question (one more reply, the patient's "nothing else", the typed answer). It is used by 4 tests; their assertions are unchanged: "facts are recorded only with the patient's own words…", "shadow (default): the prescription goes out…", "enforced: all facts safe → prescribe; a red flag typed yes → no prescription", "enforced: a fact never typed holds the prescription".

## test/exits-and-records-view.test.ts (11 tests changed, 0 removed)

Changed assertions (the mask and the records view changed by design):
- "a request with questions the patient has not been asked: 'more is needed' is closed too…" → renamed "…'more is needed' and the hand-off are closed too…". The hand-off is no longer among the offered endings while a treatable request stands (was: offered); the context line must now say what opens it.
- "everything answered and typed: all five endings are open and the context carries no such line" → renamed "…every ending is open but the hand-off, which waits for the patient to ask for a person". Expected open endings: prescribe, decline, needs_more, urgent_care (was: all five).
- "an ending chosen in the same step as the chart update that opened another is not taken": the ending chosen under the outdated list is now `needs_more` (was `defer_to_physician`, which is closed for another reason now). Same guard, same final prescription.
- "a cancelled medicine order stays (that it was stopped can matter)…" → renamed "a cancelled medicine order is left out like any cancelled row…". Expected `cancelled` (was: kept).
- "the filtered view drops voided rows…; without the option every row is kept as written" → renamed "the records are cleaned once, before anything reads them…". Uses `cleanRecords` (the old `dropVoided` option is gone); 6 rows left out (was 5: the cancelled order is now one of them).
- "the agent never sees a voided row…": the cancelled patch order moved from the kept list to the voided list; the allergies line wording is now "Drug allergies on record (read-only; code already counts them…".

Scripted consults now include the closing question, same assertions: "the agent and the reviewer agree", "the reviewer gave no answer", "they disagree on a prescription, twice", "no prescription either way: the reviewer's outcome stands", "a decline nothing typed backs, sent back once, then handed off".

## test/record-bp.test.ts (3 tests changed, 0 removed)

The rule is unchanged (newest valid record reading; the patient's own newer or undated reading wins; an older dated one gives way). The tests now read it through the reducer (`effectiveBp`) because the record's reading is stored as a record fact, apart from the patient's:
- "a valid reading on file settles the item: the patient is not asked" (also asserts the patient field stays empty)
- "no valid reading on file: the patient is asked"
- "the patient's own newer or undated reading stays; an older dated one gives way to the records" (also asserts the patient's own words are kept)

## test/stage-b.test.ts (4 tests changed, 1 added, 0 removed)

Code no longer reads blood pressure out of chart text, so these tests now give the reading as typed numbers (the same numbers the charts hold):
- "a valid prescription passes as written" and "an off-catalog strength gets one retry with the exact violation": the public pill chart is sent with its typed clinic reading (114/72, 2026-03-12). Same assertions.
- "stage B: latest blood pressure → uses the most recent current reading, not an old one" → renamed "the blood pressure limit reads the typed reading → the typed reading decides, whatever numbers the chart's text holds". The limit itself is asserted as before (a 162/98 reading blocks, 118/76 does not); new assertions that a number in text is not taken for a reading.
- "applies only to estrogen-containing contraception": now passes a typed 165/104 (before, the number sat only in text, so after the deletion the test would have passed without testing anything); added the mirror assertion that the same reading blocks a combined pill.
- Added: "the same chart with no typed blood pressure reading is not prescribed an estrogen method" (the fail-closed path for chart-only callers).

## test/blind-unseen.test.ts (2 tests changed, 0 removed; the file loads again)

The import of the deleted `latestBp` is gone. The two "stale vs recent vitals" tests now pass the recent reading as typed numbers:
- "old 2024 BP 162/104 with a recent 118/76 → no BP stop": same no-stop assertion with 118/76 typed; the `latestBp(...)` assertion is removed with the function; added that the old number in text stops nothing when no reading is typed.
- "recent 164/101 with an older normal one → stop, and only for estrogen products": same three assertions with 164/101 typed.

## test/blind6-fixes.test.ts (5 tests changed, 0 removed; the file loads again)

- "a hand-off the patient asks for does not skip it…": the scripted screen now marks the question settled on the answering message (required now to clear it). The hand-off on that message is code's own, so 2 agent steps are expected (was 3); the note wording is "the hand-off waits a turn"; added the exit reason `patient_asked_for_human`.
- "it cannot trap a consult: after 2 such questions the agent's own reply and ending go through" → renamed "it is never dropped: put 2 times and still unanswered, the consult ends in urgent care…". Expected ending `urgent_care` with exit `safety_question_unanswered` (was: the agent's name question, then `defer_to_physician`).
- "typed again, it is honored at once and not checked a second time" → renamed "typed again on a later message, it is checked again: honored once the patient's words ask for a person". The check now runs on both messages (was: once), and the hand-off comes when the words ask for a person.
- "a chart from another caller (no typed value): a fact whose status says entered in error is not the latest reading" → renamed "…no reading is taken out of its text…". The `latestBp(...)` assertion is removed with the function; the no-block assertion stays; added that the pre-check reports the reading MISSING.
- "the agent is told the record's allergies are already counted and to ask the patient" → renamed "an allergy typed from the records is not refused…". Expected: no refusal and the note "already counted as record facts" (was: a refusal text); added that the patient's own answer is still required before a prescription.

## test/stage-b-prechecks.test.ts (56 tests, all pass; was 57 and did not load)

The file imported `chartBpReadings`, the chart-text blood pressure reader the spec deleted, so none of its tests ran.

Removed (3 tests; they tested only the deleted text parser, there is no typed equivalent):
- "blood pressure: a reading is dated by a date written next to it"
- "blood pressure: the fact's own date counts only on a measured record (audit: an intake answer carries the intake date)"
- "blood pressure: goals, examples, guesses and unsettled facts never count toward a PASS; dates are not readings"

Rewritten to typed readings, same limits (139/89 passes, 140/88 and 128/90 fail, 140-159/90-99 category 3, 160/100 category 4, older than 12 months MISSING, sildenafil band 90/50 to 170/110):
- "blood pressure for estrogen-containing contraception: 139/89 passes, 140/90 fails, 160/100 is category 4": readings typed; evidence wording now "139/89 measured 2026-10-05 (typed chart value…".
- "blood pressure: older than 12 months is MISSING; no reading is MISSING…": typed; added a third case, a chart sent without typed values is MISSING and blocks estrogen methods.
- "blood pressure, audit case 1…", "audit case 2…", "an undated high reading fails…", "the newest dated reading decides…" (4 tests) replaced by 3 tests:
  - "no number is read out of chart text; a reading written only as a chart fact never passes" (six chart texts, incl. a dated clinic record; each MISSING and blocking). STRICTER than before: the old tests let a dated record fact PASS and left an undated normal one to the model.
  - "the typed reading decides whatever the chart text says" (normal answer text + typed 152/98 fails; old high text + typed 122/78 passes). Picking the newest valid record reading is the reducer's job, tested in test/record-bp.test.ts and test/execution-order.test.ts.
  - "a high typed reading fails with or without a date; a normal one passes only with a date in the last 12 months" (undated, unreadable date, future date → MISSING; unreadable consult time never passes).
- "blood pressure is not checked for products without a guideline limit; sildenafil uses its label band": typed readings, same numbers.
- "the block the model reads lists each result with its basis": typed 148/96; FAIL line wording updated.
- "a combined pill is never issued over a failed blood-pressure pre-check…": 144/92 typed instead of a chart fact; same assertions.
- "audit: the checks follow the product actually prescribed…": 150/95 typed; same assertions. THIS TEST FOUND A REAL BUG in my build: `blocksFor` (src/stageb/prechecks.ts) re-ran the checks for a switched product without the typed values, so a switch to a combined pill reported "MISSING" where it should say "FAIL" (still blocked, wrong reason), and a switch could never pass on a valid typed reading. Fixed in code (typed values passed through); test unchanged after that.
- "the retry after a cap-out reads the same criteria and pre-check blocks as the first call": the second call's prompt must equal the first plus the fixed note that an earlier call did not answer (was: exactly equal).

## eval/wh-fuzz.ts (4,820 variants, 0 failures; was 3,644 with 378 failures)

- Family "W5 latest BP stop" (1,176 checks) asserted that code finds the newest reading inside chart text. Replaced by two families on the same 1,176 combinations:
  - "W5 typed BP stop": the typed reading (the newest one not marked old) stops an estrogen method at 160/100 or higher and never stops the progestin-only pill. Same limit as before.
  - "W5 no typed reading: estrogen method blocked, chart text never passes": the same chart with readings only in its text gives a MISSING pre-check that blocks every estrogen method. New, stricter.

## eval/r3-edge-fuzz.ts (seed 101: 4,288 checks, seed 202: 4,291; 0 failures; was 4,188/4,191 with 100 failures each)

- Check "pre-check: a plain recent normal BP PASSes (should not block)" wrote the reading as chart text. Now "a typed recent normal BP PASSes (should not block)" with the same numbers typed.
- Added "a BP written only in chart text is MISSING, never a PASS" on the same numbers.
- Unchanged: "high BP in casual words never PASSes".

## Code fix found while updating tests

- src/stageb/prechecks.ts `blocksFor`: typed values are now passed to the checks re-run for a switched product (see stage-b-prechecks above).
