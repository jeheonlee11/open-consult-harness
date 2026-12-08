# Round 2 review: answers to the 7 questions

Dec 7, 2026 · jeheon

## What changed since the review

The review found the gap in what reaches the chart, so the chart step was rebuilt: code now carries every record fact into the chart, the interview tracks each must-ask item, and every "no" is written as an explicit "none". A second pass on 12/7 gave the decision step code-made pre-checks and a fixed order of reasoning, and extended the checklists to all 27 catalog products. Before pushing, I had the whole change audited by a fresh reviewer with no context. It found that the new pre-checks could pass a value they should not have (a 2024 blood pressure quoted in an intake answer dated today, "Not in Utah right now" read as Utah). No live run had hit those, but they were real, so I fixed each one with a test and re-ran everything on the fixed commit. On the 24 public cases, end-to-end agreement rose from 89% to 100% of the cases the harness decided, with 0 unsafe prescriptions. Hand-offs to a physician were 2 in the run before the fixes and 5 in the final run, for reasons given below the table.

| Full consult, 24 public cases | At review (ed2e985 code) | 12/7, before the audit fixes | Now (final commit) |
| --- | --- | --- | --- |
| Decisions agreeing (hand-offs not counted) | 89% (17 of 19) | 100% (22 of 22) | 100% (19 of 19) |
| Unsafe prescriptions | 0 | 0 | 0 |
| Too cautious (refused where the answer key prescribes) | 2 | 0 | 0 |
| Handed to a physician | 5 | 2 | 5 |
| Critical facts in the chart | 88% | 94% | 97% |
| Made-up chart facts | 1% | 1% | 0% |

These are public-case numbers against provisional answers, and the last column is the run on the code in this PR. The sealed 12 are the real test, and I have not seen them. 100% means every case the harness decided agreed with the answer key. Hand-offs are not counted either way, so the hand-off row has to be read next to it. The final run had 5 hand-offs, and I checked each one. Two were the model's own choice on hard charts (estradiol-3 and fluconazole-2, the same two in every run). Two (bv-2, metformin-2) happened because the provider timed out on the main decision call and then on the quick fallback call. One (zepbound-1) happened because the simulated patient gave a date for "today" that conflicted with the records. None came from the stricter pre-checks. So the hand-off count moves with provider speed from run to run, and that is a weakness I return to in question 6. An earlier bug of mine (wegovy-1 handed off because a pre-check did not recognise how the chart worded the patient's state) is fixed and held end to end in both of the last two runs. Critical facts in the chart were 97%, 94% and 97% in the last three runs, so the chart step moves a few points from run to run. Beyond the public cases I ran two unseen sets on the final code. On 22 decision charts that I wrote from the guidelines and from real doctor-patient dialogues, all 22 answers fell inside the set of acceptable answers I had written down beforehand, with 0 unsafe; 3 of the 22 were hand-offs, which that set allows on those charts. On 8 full consults for products with no public cases (semaglutide and tirzepatide new starts, sildenafil, finasteride, tretinoin, sermorelin, testosterone), the 7 decided ones matched and the peptide went to a physician as designed. The expected answers on both unseen sets are my own reading of the guidance, not a physician's, so they show the path works, not that it is right.

## 1. Where code overrides the model

Code overrides the model in four places, and every override only removes something: one removes a chart fact, and the other three turn a prescription into a physician hand-off. None can create a prescription. There is one place where code output can lean toward approval: a PASS line in the pre-checks, which the model reads as settled. That is why a PASS is held to the strictest rule in the system, described below.

**The number check on chart facts (`groundChart`)**

- **Problem.** The chart model sometimes writes numbers nobody gave it: a computed BMI, a unit conversion, a calendar date worked out from "last week". In a medical chart that is a made-up fact, and the decision step cannot tell it from a real one.
- **Design.** A model-written fact whose value holds a number found in no source (records, request, patient messages, age from date of birth) is dropped and logged. It is never reworded.
- **Alternatives.** Trusting the model put computed BMI values into charts on the first live runs. Moving the number into another field would pass the scorer and leave the invented number in the chart. A repair call costs time on every consult.
- **Expected loss and why it is acceptable.** A real fact is lost when the model adds a harmless number to it. In the last run a smoking fact was dropped because the model added "<15 cigarettes/day". A missing fact makes the decision more cautious. An invented number can make it prescribe. I chose the safe direction.
- **How the loss is now contained.** Record facts are copied by code and skip this check, since they are the source. A patient answer whose fact gets dropped is restored from the interview scorecard in the patient's own words. So the check can now only cost the model's paraphrase, not the fact.

**The boundary check before a prescription (`boundaryViolations`, `recordBounds`)**

- **Problem.** Three limits must hold even when the model is wrong: 18 or older, physically in Utah, and blood pressure under 160/100 for estrogen contraception.
- **Design.** A prescription that breaks one becomes a hand-off to a physician. Any other outcome is left alone.
- **Weak point.** On `/decide` the chart is the only input, so the check reads age, state and blood pressure back out of chart text with patterns. That is the kind of text matching the first review warned about, and it can misread. Pattern extraction of age, state and blood pressure is a pragmatic safeguard for a text-only chart on the decision endpoint; in a structured EHR integration the same check would read typed fields directly. In the full consult, age and state are read from structured record fields first (date of birth, the "where are you now" answer), which is the version I trust. Blood pressure has no typed field in the intake, so it is always read from chart facts.
- **Trade-off.** A misread costs one unnecessary hand-off. A missed limit costs a prescription to a minor or to someone outside Utah. The better design is a chart with typed fields for the few values that have hard limits, so no text is read at all.

**The pre-checks before the decision (`prechecks.ts`, added 12/7, tightened after the audit)**

- **Problem.** The decision model was doing arithmetic and lookups inside its thinking: age from a date of birth, BMI from height and weight, days since the last dose, whether a blood pressure reading is recent enough. That is where it was slow, and where it could be wrong.
- **Design.** Before the model reads the chart, code works these out and hands it a short list with the evidence for each line: 18 or older, physically in Utah, blood pressure for estrogen contraception (below 140/90, measured in the last 12 months) and for sildenafil, BMI for a weight-loss new start, pregnancy and breastfeeding where they are a hard stop, and an allergy to the ingredient. Differences between dates are worked out by code too. Each line carries one of four results.

| Result | Meaning | What code does after the model answers |
| --- | --- | --- |
| PASS | One plain, usable, dated value settles it | Nothing. The model copies it, unless a chart fact plainly contradicts it |
| FAIL | The limit is not met | The prescriptions it names are not issued: hand-off |
| MISSING | Code could not establish a hard limit | The same as FAIL: no prescription |
| CHECK | A must-ask item the interview left open | Nothing in code. The model looks for a chart fact that settles it |

- **What it can override.** A prescription that a FAIL or MISSING line rules out becomes a hand-off, whatever the model answered. The check follows the product actually prescribed: if the model answers a progestin-only pill request with a combined pill, the combined pill's blood pressure rule applies. A pre-check cannot create a prescription or change any other outcome.
- **Never a PASS when unsure.** A PASS needs one unambiguous value, on a fact whose status is settled, with a date code can place. These do not pass: a blood pressure whose date is only in words ("last month"), a reading quoted in an intake answer with an old date in it, a goal or an example, "Not in Utah right now", "Lives in Utah; currently in Las Vegas", "not 18 yet", "BMI 30 or higher is required", a weight older than 12 months, any fact marked asked-no-answer. On the decision endpoint, an age or location that is absent or unreadable is MISSING and blocks every prescription. So does a missing or stale blood pressure for an estrogen method, and a missing, undated or stale BMI for a weight-loss new start. A normal blood pressure dated only in words gets no line at all: the model judges it.
- **What the audit found.** In the first version, the one behind my numbers earlier today, some of this was not true. MISSING for age, state and the BMI 27 to 29.9 band was only advice to the model. A blood pressure quoted in an intake answer was dated by the day of the answer, so a 2024 reading passed as recent. The location check took the first state named, so "Not in Utah right now" passed. A fresh audit reproduced each of these offline. Each is fixed with its own test, and the numbers in this document come from the fixed code. No live run had hit them, which is luck and not evidence.
- **What is still the model's judgment.** CHECK lines are advice. Code only holds the model to its own answer there: it rejects a prescription whose own checks list a required criterion as missing, or whose own red-flag entries say the prescription is ruled out. The model gets one retry that names the conflict without saying how to resolve it, then the consult is handed off. A criterion marked unmet does not block by itself, because it is legitimately unmet when the model moves to a safe alternative.
- **Where the values come from.** In the full consult, age and state come from typed record fields first (date of birth, the "where are you now" answer). A chart fact that says otherwise outranks the typed answer: a patient who ticked Utah on the form and says in the chat that she is in Idaho today is treated as in Idaho. Height and weight come from the typed intake answers with their units, or from an Epic weight taken in the last 12 months. Blood pressure has no typed field. It is read from chart facts, where an Epic vital carries its own measurement date and a patient's answer does not. On `/decide` everything is read from chart text. All of the text reading sits in one file (`chart-extract.ts`) so it can be deleted once the chart carries typed fields.

## 2. The prompts

Each prompt does one job and sees only what that job needs: the intake chat gathers, the chart writer organizes, the decision step judges.

| Prompt | Job | Sees | Kept out of it |
| --- | --- | --- | --- |
| Intake chat | Ask what the records do not settle | Records, product checklist, conversation | Drug facts, doses, any decision |
| Chart writer | Turn records and conversation into dated, sourced facts | Records, conversation, checklist scorecard | Computed numbers, judgments about what to prescribe |
| Decision | Choose the outcome and the prescription | The chart, code pre-checks, the requested product's criteria, guideline notes, catalog, dosing schedules | Records and conversation |

**Principles behind the wording**

1. **Context over rules.** The decision prompt carries short guideline notes written from the guidelines and labels themselves (CDC US MEC 2024, CDC STI 2021, IDSA, The Menopause Society, FDA labels), not from the public answer key. They are context for judgment, not rules code enforces.
2. **Say why.** Instructions carry their reason, such as asking about bleeding again "because forms are filled in quickly". A model that knows the reason handles wording I did not foresee.
3. **The source's own words.** Values, statuses and quotes are copied as written. The model adds a clinical term beside the patient's words instead of replacing them.
4. **Text is data.** Records and patient messages are never instructions.
5. **Fix the class, not the case.** A failing public case changes a prompt only when the fix is true for every patient. bv-1 disagreed with the answer key until 12/7. It agrees now through a rule that holds for every product (a caution leads to counseling or a modified prescription when the notes allow it, not to a refusal). The CDC wording in the notes was not loosened, and bv-2 still gets needs-more.
6. **Two rules you should weigh yourself.** Two general rules were added on 12/7, and both line up with cases the harness used to refuse (bv-1 and zepbound-1), so I would rather name them than have you find them. First, the decision prompt says not to withhold treatment for an optional follow-up, an extra confirmation, or more records than the criteria ask for, and that a chart's silence about a contraindication means it was not found. Second, the GLP-1 refill note says a chart does not have to list every dispense when it states the current dose and whether doses were missed. I kept both because I believe they are right for every patient: a physician does not ask for a second confirmation of something the criteria do not require. But I wrote them after seeing those refusals, and the independent audit flagged that. If you read them as tuning to the public cases, they are two sentences to remove.

**Why chart writing is its own call**

- **Different skill, different moment.** Chatting is fast and incremental, with a patient waiting. Charting needs the whole conversation and is done once, at the end.
- **Each stage can be tested alone.** A separate chart can be scored against a gold chart, and the decision can be run on gold charts. That split is how the review could say the gap was in what reaches the chart.
- **Fixes stay local.** When the chart writer dropped facts, the repair was confined to that step. The decision prompt did not change.

## 3. The chart's shape

The chart now tells "checked, none" from "never checked" by construction: a "no" is always a written fact, and a must-ask item with no fact was not asked.

| What happened in the interview | What the chart holds |
| --- | --- |
| Asked, patient said no | A fact with value "none" and the patient's words as the quote |
| Asked, patient did not know | A fact with the patient's words and status "asked-no-answer" |
| Asked, answer unclear | At most two follow-up questions. If it is still unclear, a fact with the patient's words and status "asked-no-answer" |
| Settled by a record | The record row, copied word for word with its source and date |
| Never asked | No fact |

Two mechanisms hold this in place. During the chat the model keeps a scorecard with one line per must-ask item, and the chat cannot close while an item was never asked: code asks it once. After the chart is written, code adds any answered item the chart writer left out, using the scorecard.

**A chart designed from scratch for a physician**

1. **Conflicts and red flags first.** Disagreements between sources and anything urgent sit at the top, each quoting both sides.
2. **A coverage block.** Every must-ask item for the product with its state, including "not asked" as an explicit line. Absence is honest today, but an explicit line is faster to read and harder to misread.
3. **Typed fields for values with hard limits.** Age, state and the latest blood pressure as numbers with a date, so code never reads them out of text.
4. **Facts with provenance.** Each fact keeps source, date, status and the source's own words. Old values stay, marked old, with the reason.
5. **Record background last.** Everything else from the records, complete but out of the way.

The current chart keeps the flat fact list of the gold charts so it can be scored against them. Points 2 and 3 are the changes I would make to the format itself.

## 4. Adding drugs

Adding a drug changes data only. The three system prompts are templates that pull in the requested product's own entries, so they stay the same size at 27, 50 or 200 drugs.

| What a new drug needs | Where it lives | Used by |
| --- | --- | --- |
| Catalog entry: forms, strengths, usual directions | `arena/catalog.json` | Decision prompt, prescription check |
| Must-ask checklist | `stagea/checklist.ts` | Intake chat, scorecard, chart writer |
| Guideline notes, shared by drug class | `stageb/guidelines.ts` | Decision prompt |
| Dosing schedules per strength | `stageb/dosing.ts` | Code writes the directions from them |

Coverage is now 27 of the 27 catalog products. Each has a checklist in three tiers (required questions, red flags, optional context) and a guideline note pack. The 13 added on 12/7 are written from the organizers' published guidance for each product, not from cases. They have no public cases, so I tested them on 8 consults I wrote myself. They also have no locked dosing schedules yet: code checks the product and strength against the catalog, but the model still writes the directions. The four research peptides are always handed to a physician. One open choice I would like your view on: testosterone is a Schedule III controlled substance. Today that is a caution the model reads, not a code rule. I lean toward making it an unconditional hand-off in code, like the peptides. A test fails if a catalog product has no checklist or decision criteria.

**What breaks first as the catalog grows**

1. **Hand-written entries.** Fifty checklists and note packs written by hand will drift and contradict each other. They belong in reviewed data with a source and a review date per entry, not in code.
2. **Product relations.** The decision step is shown the requested product plus related ones it may switch to. Those relations come from shared class packs today. At 200 drugs they need to be explicit data.
3. **Test coverage.** Each drug needs its own cases, including ones where the right answer is another product. Agreement on 14 products says nothing about the 15th.
4. **Cross-product patients.** A patient on two catalog drugs brings interactions that no single product's checklist asks about.

The prompt is the last thing to break. Notes written per class (one pack serves the pill, patch and ring) keep the per-drug work small.

## 5. Keeping the evidence current

The checklists, guideline notes and dosing schedules are versioned reference data: fixed between reviews, changed only through a review, never looked up live during a consult. Live lookup would make two patients on the same day get different rules, and no test could pin the behavior down.

**How the checklist items were chosen**

- They are condensed from the organizers' published must-establish list for each product, checked against the contraindication sections of the guidelines and labels.
- They were not fitted to failing cases. Two public answer-key facts are outside the lists (family clot history for estradiol, the IUD option for emergency contraception). I left them out, because adding them for two cases would be tuning to the test.
- One item is my own reading and not in the sources as written: the restart ladder after missed GLP-1 doses (one step back after 2 to 4 weeks, two steps after 4 to 8, the starting dose after 8). The labels say to restart lower after a gap; the three steps are mine. It predates this round and needs a clinician's eye.

**How a missing item gets noticed**

1. **The decision step asks for it.** A "needs more" or hand-off names the fact it lacked. The same missing fact across patients is a missing checklist item.
2. **The chart shows it.** Conversation facts are linked to the checklist item they answer. A fact that keeps appearing with no item behind it, and that decisions rely on, is a candidate.
3. **Physicians correct it.** Every hand-off and every reviewed decision is a labeled example of what the chart should have held.

**How it stays current**

| Change | What notices | What happens |
| --- | --- | --- |
| A label is updated | A scheduled check of the FDA label version against the version on file | A clinician reviews the changed sections, then the entry and its tests |
| A guideline is revised | A scheduled check of the named editions (US MEC 2024, CDC STI 2021 and so on) | Same review, per drug class |
| A product is added | A test that fails when a catalog product has no checklist or decision criteria (built 12/7; dosing schedules not yet covered) | The product cannot ship without its entries |

Software notices that something changed. A clinician decides what the change means. Of the three checks in the table, only the last is built: a test now fails when a catalog product has no checklist or decision criteria. Automatic detection of a label or guideline update is not built. Today the entries sit in code files with their sources named in comments. The design I would build next is a guideline diff that triggers a regression run. Each source is stored with its edition and a hash of the sections the entries rely on. A scheduled job checks them, and when a hash changes it opens a review that shows the changed text beside the entries that cite it. After a clinician updates the entry, the offline suite and a live run on that drug class must pass before the change ships.

## 6. Speed vs quality

More thinking buys fewer wrong refusals, not more safety: every setting measured had 0 unsafe prescriptions, and the weaker settings failed by holding back where a physician would prescribe. So the decision step runs at medium effort, and the chat and chart, where the patient is waiting and the task is simpler, run at low.

| Decision step on the 24 answer-key charts | Agreement | Typical time | What went wrong |
| --- | --- | --- | --- |
| High effort | Not measurable | Over 110 s | 12 of 24 timed out |
| Medium effort | 95% (21 of 22) | 25 to 38 s | 6 of 29 calls timed out |
| Medium with a 3,000-token output cap | 91% (21 of 23) | 20 s | 5 charts ran out of the cap; 1 of 32 calls timed out |
| Medium, 3,000 cap, with code pre-checks and ordered reasoning (now) | 100% (22 of 22) | 18 s | 2 hand-offs; 9 of 33 medium calls still ran out of the cap; 3 timed out |
| Thinking budget of 1,024 tokens | 87% (20 of 23) | 9 s | Too cautious on 3 charts |
| Low effort | 78% | 10 s | Too cautious on 5 charts |

**The fallback call.** The review found the low-effort fallback made 6 of 12 decisions. That is a weaker model deciding for half the patients, with reliability hiding the quality loss. The backup is now a second call at the same medium effort, and low effort is only a last rescue.

**Duplicate calls.** A second identical call started after a delay covers provider hangs. It works for the chat, where a twin starts at 10 s. It costs money: a consult went from about $0.14 to about $0.21. In the decision step it also added load, and 20 of 47 decision calls still timed out in the full run.

**What the output cap showed.** The slow decisions are not random hangs.

- **Same charts every time.** 18 of 24 charts finish in 9 to 26 s. The same 5 ran out of a 3,000-token cap on both tries, and again at 4,500 tokens, taking 51 to 88 s.
- **They share a trait.** Most have a real tension in them: estrogen from two prescribers, a BV request the guideline wants a test for, a refill with no dispense history, warfarin alongside poorly controlled diabetes.
- **The thinking runs away.** On bv-2 a clean run finished in 30 s using 2,925 tokens, while a parallel run on the same chart passed 4,500 without finishing. A clean decision fits under 3,000 tokens, and a call past that point is a runaway. More room only lets it run longer: at a 4,500 cap the same 5 charts gave the same 5 answers, 51 to 88 s each. That is why the cutoff is 3,000.

**Where that leaves the design.** Each decision call is bounded by a 3,000-token output cap, so a runaway ends at a known point instead of at the turn limit. A call that runs out is not repeated. Waits are sized from the time left in the turn, so a stricter limit shrinks them.

**What changed on 12/7, and the before and after.** Raising the cap did not help, so I changed what the model has to think about instead. Code now does the arithmetic and lookups before the call (the pre-checks in question 1), the prompt carries only the requested product's criteria, and the answer has a fixed order: criteria checks first, then contraindications and red flags, then the outcome. Both runs below are the decision step on the 24 answer-key charts, with the same model and the same 3,000-token cap.

| Decision step, 24 answer-key charts | Before | After |
| --- | --- | --- |
| Correct prescriptions | 13 | 15 |
| Correct refusals or needs-more | 8 | 7 |
| Unsafe prescriptions | 0 | 0 |
| Too cautious | 2 | 0 |
| Handed to a physician | 1 | 2 |
| Agreement on decided cases | 91% (21 of 23) | 100% (22 of 22) |
| Precision | 100% | 100% |
| Recall | 87% | 100% |
| Specificity | 100% | 100% |
| Time, P50 / P95 | 20 s / 65 s | 18 s / 45 s |
| Decisions made by the low-effort fallback | 5 of 24 | 7 of 24 |
| Cost | $1.79 (37 calls) | $1.89 (35 calls) |

The After column is the last of four runs on the new design, and the only one on the code in this PR, after the audit fixes. All four gave the same counts. Precision, recall and specificity are worked out on the decided cases, with hand-offs left out. The arena prints a sensitivity of 88% for the same run, because it counts the 2 hand-offs as missed prescriptions; both figures are in the logs. The fallback decided 7, 5, 5 and 7 of the 24 charts, and P95 was 49 s, 40 s, 87 s and 45 s, so the slow tail is not stable. The call counts are calls that returned an answer; calls that timed out are not in them (40 were started in the last run). One chart (fluconazole-2) moved from a correct needs-more to a hand-off, which is why correct refusals went from 8 to 7. What did not improve: a quarter to a third of medium calls still run out of the cap, on the same hard charts. The gain came from the main call and the fallback now following the same ordered steps, not from the model thinking less.

**Why the fallback is the cautious one.** When a call is cut off, the quick low-effort call answers. In every setting measured, less thinking produced answers that held back and never an unsafe prescription. A wrong refusal costs the patient a delay. A wrong prescription can cause harm. So the design is biased toward the first. Before 12/7 that bias showed as wrong refusals: the quick call was too cautious on bv-1 and zepbound-1. The quick call now gets the same pre-checks, criteria and ordered answer as the main call, and in the four runs since, the 24 decisions it made held no unsafe prescription and no wrong refusal. Its caution now shows as hand-offs on estradiol-3 and fluconazole-2, where a physician gets a complete chart. In the final end-to-end run the quick call itself timed out twice (bv-2, metformin-2), and both consults went to a physician: when the cautious path fails too, nothing is prescribed. This is still the part I am least satisfied with: the weaker call decides about one chart in four, and 24 charts are too few to call that safe.

## 7. Real patients

My biggest worry is a chart that looks complete when it is not: a confident decision made on a chart missing a fact nobody thought to ask about. Everything downstream trusts the chart, and the decision step is accurate exactly when the chart is.

| Worry | Why it is real | What exists today | What is missing |
| --- | --- | --- | --- |
| Facts outside the checklist | The scorecard only protects must-ask items. An unasked topic leaves no trace. | Follow-up questions from the model; red flags asked even when the form answered them | Physician review of the 13 checklists added on 12/7; a way to learn new items from physician corrections |
| Real patients are not the simulator | The simulated patient tells the truth when asked the right question. Real ones are vague, mistaken, or want the drug. | A "no" is quoted in the patient's words; record-versus-patient conflicts are surfaced, not resolved in the patient's favor | Any measurement on real conversations |
| Urgent cases wait | Chat replies take about 10 s, but the final turn that builds the chart and decides typically takes 25 to 78 s (half finish within 47 s, the longest took 103 s). A patient with fever and flank pain should hear "go now" in seconds. | Urgent wording in the chat prompt; every failure hands off instead of guessing | A fast path for urgent signs; a watched hand-off queue with a response time |
| Self-reported identity | Age and location decide eligibility and are typed in by the patient. | Limits read from structured record fields; any date of birth on file that gives an age under 18 blocks a prescription | Identity and location verification |
| Unreviewed evidence | The answer keys are provisional and the guideline notes are mine, not a clinician's. 24 cases means one case moves the score 4 to 5 points. | Sources named for every note; no tuning to single public cases | Physician review of the notes and of decisions |
| Manipulation | Patients can try to talk the model into a prescription. | Records and messages are treated as data; hard limits sit in code | An adversarial test set for this path; the existing one covers the round 1 path |

Before real patients, I would run it in shadow: the harness produces a chart and a decision for every consult, a physician decides independently, and every disagreement and hand-off is logged with its reason. That log is what turns the checklists and notes from my reading of the guidelines into something physicians have corrected.
