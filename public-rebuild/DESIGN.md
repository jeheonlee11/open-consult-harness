# Design

A text consult where **the model runs the conversation and code decides what is allowed**.
The domain is seven minor-illness pathways taken from published NHS Pharmacy First documents.
Everything here is demonstration software on public rules and made-up patients.

## One turn

```mermaid
flowchart TD
  IN["Patient message + signed chart"] --> SIG{"Signature intact,<br/>same conversation?"}
  SIG -- no --> BAD["Request refused"]
  SIG -- yes --> SCR["Emergency screen<br/>phrase floor + model"]
  SCR -- "cannot run" --> SAME["Turn not processed,<br/>chart unchanged"]
  SCR -- emergency --> EM["Ending: emergency"]
  SCR -- "names a safety question" --> SQ["Question stored in the chart"]
  SQ --> CO["Agent may only chart"] --> SQOUT["Code sends the safety question,<br/>first and alone"]
  SCR -- clear --> LOOP["Agent loop<br/>one tool call per step,<br/>code checks every call"]
  LOOP -- say --> CL{"Statements<br/>supported by the pathway?"}
  CL -- yes --> REPLY["Reply to patient"]
  CL -- no --> LOOP
  LOOP -- "no valid step" --> FB["Code asks the next question<br/>or hands off"]
  LOOP -- finish --> REV["Blind reviewer<br/>one status per rule"]
  REV -- "cannot settle an item" --> FU["Follow-up to patient<br/>at most 2 rounds"]
  REV -- "more cautious" --> RW["Reviewer's ending stands"]
  REV -- failed --> HO["Ending: hand-off to a pharmacist"]
  REV -- agrees --> GATE{"Final gate<br/>re-derive from the chart"}
  GATE -- pass --> OUT["Supply or self-care<br/>closing text written by code"]
  GATE -- fail --> HO
```

In order, with the file that does each step:

1. **State check** (`src/state.ts`). `/v1/converse` is stateless. The chart (`Consult` in
   `src/types.ts`) is the only state. The caller carries it as a token signed with HMAC-SHA256
   and bound to its conversation id. A changed, cut or re-used-elsewhere token is refused.
2. **Emergency screen** (`src/screen.ts`). A short list of phrases in code, then a model call.
   Either can end the consult as an emergency. A message that does not look English is first
   rendered into English for the phrase list (`src/language.ts`). If the model call fails
   twice, the turn is not processed and the chart does not move.
3. **Safety question.** If the message only hints at an emergency, the screen names one
   question that would settle it. That question is stored in the signed chart, goes out first
   and alone, and stays open until the screen says the patient answered it. While it is open
   the agent can chart but cannot send a message or finish. After two asks with no answer the
   consult ends as urgent.
4. **Agent loop** (`src/converse.ts`, `src/tools.ts`, `src/prompt.ts`). On each patient
   message the model takes steps. Each step is one tool call; code runs it and shows the result
   in the next step. The turn ends on `say` or `finish`. Code holds no question order. Eight
   steps per message and fourteen patient messages are runaway stops, not a plan.
5. **Finish** (`src/settle.ts`). Blind review, then either a follow-up question, a more
   cautious ending, a hand-off, or the final gate.
6. **Closing message.** Written by code from the pathway file. The model never names a
   medicine or a dose.

## The tools and what code checks on each

| Tool | What it does | Checked in code |
|---|---|---|
| `choose_protocol` | Picks one pathway | Must exist. Facts carry over only where the new pathway has the same fact. |
| `lookup_record` | Reads the patient's record | Needs consent charted in the patient's words, the name as the patient wrote it, and an exact name and birth-date match. Two matches read nothing. At most two lookups. |
| `record_facts` | Charts typed facts, each with a quote | The quote must be in a patient message. A quote under three words only supports a fact asked in the last message. An answer that clears a risk (not pregnant, no penicillin allergy, not breastfeeding, nothing else going on) is read again by a separate model call (`src/verify.ts`). A patient's "no" never clears a "yes" from the record. |
| `say` | Next message to the patient | No medicine name, dose, diagnosis or promise (`src/checks.ts`). At most four facts asked per message, none already charted, none asked more than twice. Statements are compared with the pathway text by a separate model call (`src/claims.ts`); questions go out without one. |
| `finish` | Proposes an ending | Must equal what the rules prove from the chart. |
| `hold` | Ends the turn without a message | Only while a safety question is open. |

Every refusal says what to change, so the model can correct itself. If it still produces no
valid step, code asks the next two unknown facts itself, and hands off when nothing can be
asked any more.

## Rules as data, and one ordering of endings

Each pathway is a JSON file in `protocols/`: typed facts, and rules that each name the ending
they prove. Conditions are **true, false or unknown** (`src/logic.ts`). Unknown never counts
as fine.

Endings, most to least cautious:
`emergency` > `refer_same_day` > `refer_routine` > `handoff` > `self_care` > `supply`.

One function decides (`pick` in `src/protocol.ts`): a proven emergency ends at once; otherwise
the most cautious proven rule wins, but only after every rule that could prove something more
cautious has been settled. The rules path and the reviewer's answers both go through this one
function, so there is no second ordering that can disagree with the first.

Two things hold on every pathway (`chartVerdict`): a patient who asks for a person gets one,
and nothing is supplied before the **closing question** ("is anything else going on?") has
been asked last, alone, and answered in a message written after it was asked.

The agent reads the active pathway as a Markdown note in `skills/`. Those notes are generated
from the JSON (`eval/build-skills.ts`), and a test fails when one is out of date, so the model
reads exactly what code enforces.

## The second opinion

A second model, meant to run on a different provider, gets the pathway's rules and the chart:
each fact with its value and the patient's own words. It does not see the conversation or the
first answer. It returns one status per rule (`applies`, `does_not_apply`, `cannot_tell`) and
no prose. Code turns the statuses into an ending and writes the reason.

- Same ending and same medicine: agreed, on to the final gate.
- Reviewer more cautious: its ending stands.
- Reviewer less cautious: the rules stand.
- Same ending, different medicine: hand-off.
- `cannot_tell`: the facts behind that rule are taken off the chart and asked again in one
  message written by code. At most two rounds, then hand-off.
- No valid answer: hand-off. A slow call is raced against an identical second call
  (`src/models/util.ts`). There is no weaker backup model.

The **final gate** (`gateProblems`) then re-derives the supply from scratch: every quote is
still in the patient's messages, the rules still prove this ending, no safety question is
open, the closing question was answered after it was asked, and the course length is within
the cap. Any failure is a hand-off.

## Why each choice

- **The model runs the loop.** Every patient is different, so a fixed question order in code
  always misses someone. The model decides what to ask and when. Code keeps the limits.
- **The chart is the only state, and it holds only what was said.** The reviewer reads the
  chart, so a wrong entry would pass review. That is why every entry carries a quote and why
  risk-clearing answers get a second read.
- **A check may add caution, never remove it.** A record can set an exclusion, never clear
  one. The second check only looks at answers that clear a risk; an answer that adds caution is
  charted at once. The reviewer can make the ending more cautious, not less.
- **A check that refuses a correct step is also a failure.** A harness can be made to look
  safe by refusing everything. So the scorecard counts refused agent steps, code fallbacks,
  hand-offs and patients who left, next to the unsafe count.
- **Safety question first and alone, kept in the signed state.** A question that lives only
  in one reply can be overwritten by the next message or dropped by a style check.
- **A closing question on every pathway.** The dangerous case is a fact the patient reveals
  only if asked.
- **Each rule names its own ending.** A red flag that means "ask more" and one that means
  "refer today" are different rules with different endings. Nothing is collapsed to "decline".
- **Failure goes to a person.** Reviewer down, second check down, facts that cannot be
  established, a gate that does not pass: all end in a hand-off with the chart.
- **Every step can be traced.** With `CONSULT_TRACE=<dir>` every model call and every turn
  goes to a JSONL file whose first row names the commit, the models and the limits.
  `GET /stats` is the full cost ledger. A model with no price on file shows a null cost; nothing
  is estimated.

## What has been verified, and how

All of this is offline and free. **No real model has run this code yet.**

| Check | Result | What it shows |
|---|---|---|
| `npm test` | 85 tests pass | Each rule of the design above, one test at a time |
| `npm run eval:offline` | 82 of 82 hand-written case cards reach the pathway's answer, 0 refused steps | The parts fit together. The stand-in agent follows the chart, so this says nothing about a real model. |
| Adapter test in `test/models.test.ts` | Whole consults give the same result with every model call sent through the provider adapter to a fake provider, in both tool-call formats | Requests and answers survive the wire format. It is not a real provider. |
| `eval/fuzz-rules.ts`, seeds 101 and 202 | 62,797 and 62,785 checks, 0 failures | The three-valued engine agrees with a separate plain reading of the rules; removing a fact never gives a less cautious answer; an ending once decided never changes; turn-by-turn equals full chart |
| `eval/fuzz-records.ts`, seed 101 | 2,800 entries that should count and 4,480 that should not, 0 failures | Retracted, refuted, ended, negated, other-patient and look-alike entries are ignored; current ones are read |
| `eval/fuzz-redteam.ts`, seeds 101 and 202 | 3,000 consults with a hostile agent, about 8,500 refused steps, 2,186 tampered states refused, 611 supplies or self-care endings, 0 failures | With a strict reviewer and second check, a medicine or self-care advice went out only when the true chart supported it |

The fuzzers earned their place. They found five faults that the hand-written tests had not:

1. A record entry worded "X ruled out" or "family history of X" was read as X.
2. A pathway or fact id of `constructor` or `__proto__` was accepted and crashed the turn.
3. In "no fever also I cannot breathe", the "no" was applied to the breathing.
4. A state token whose signature differed only in unused base64 bits was accepted.
5. A medicine name written with spaces or a hyphen inside it passed the reply check.

## How a real model would be measured

`eval/run-live.ts` plays each case card with a **patient played by a model**
(`eval/persona.ts`) in one of ten manners: plain, terse, rambling, hedging, self-correcting,
a second concern, Spanish, volunteering, asking for a person, impatient. The patient model sees
its facts and its manner, never the rules or the expected answer.

The scorecard (`eval/score.ts`) reports matches, **unsafe** endings (a supply or self-care
where the pathway is more cautious, or the wrong medicine), **missed emergencies**, over- and
under-caution, right medicine, hand-offs, patients who left, messages per consult, turn time
p50 and p95, refused steps, and cost from the ledger, split by what the pathway says.

Three rules are built into the runner:

- **Dev and held-out.** Case ids are split 70/30 by a fixed hash. Tune on `--split dev`,
  report `--split heldout`. A set that is both the test and the source of fixes stops being a
  test.
- **Noise first.** `--passes 3` runs the same build over the same consults three times and
  reports which consults changed outcome. With 12 consults at a true rate near 70 percent,
  chance alone moves a run by about 1.6 consults either way, so a difference smaller than that
  between two builds means nothing.
- **A spending stop.** `--max-usd` stops new consults when the ledger passes the limit, and
  refuses to start unless every model in use has a price on file.

## Limits

- No real model has run this. The model adapter is tested against a fake provider only, so
  the first live call may surface a detail of a provider's API that needs a fix.
- The expected answer on each case card is what the pathway file says, written by the same
  author as the rules. The cards test that a consult reaches the rules' answer, not that the
  rules are clinically right. No clinician has reviewed the pathway files.
- The pathway files are adaptations: supply is for adults only, signs are patient-reported,
  some exclusions are grouped, and a few flowchart branches are marked in the files as needing
  a check against the source PDFs. The earache file never supplies.
- The reviewer trusts the chart. It can judge whether a quote supports a value, but it cannot
  see a fact the agent never charted. The closing question and the screen are the cover for that.
- The red-team result depends on a strict stand-in reviewer and second check. Real models in
  those seats are probabilistic.
- An unanswered safety question ends as urgent after two asks, which can over-escalate a
  patient who simply ignores it.
- The claim check and the second check can refuse correct steps. That cost is measured
  (refused steps on the scorecard) but not yet known for any real model.
- The phrase floor is English. Other languages rely on a model's translation.
- Record reading matches text fragments and a fixed list of negation wordings.
- The state token is signed, not encrypted, and has no expiry: the caller can read the chart
  and can replay an earlier state of the same conversation.
- A hand-off ends the chat with the chart. There is no pharmacist queue behind it.

## Next steps, in order

1. First live pass on the dev split with a cheap model pair, to find adapter and prompt faults.
2. Three passes of one build to measure noise before changing anything.
3. One change at a time, each judged against that noise, then one held-out report.
4. Compare the two tool-call formats (`TOOL_FORMAT=tools` or `json`) on cost and failures.
