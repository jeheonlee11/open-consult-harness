# Round 5: design, rationale, limits


## Before and after

**Before (PR 12): code ran the consult, and the model filled in forms.**
```mermaid
flowchart LR
  P[Patient message] --> SM[Code state machine<br/>FRONT → TRIAGE → INTERVIEW → DECIDE<br/>fixed turn budget]
  SM --> FR[LLM reads identity] --> RC[Code: fixed records search plan]
  SM --> TR[LLM triage: one product] -- out_of_scope --> OUT[Routine hand-off<br/>no red-flag screen]
  TR --> CK[Code checklist picks next question] --> CH[LLM chart] --> PC[Code regex pre-checks] --> DC[LLM decide, 45 s<br/>→ low-effort rescue]
```
**After: the model runs the consult, and code only says no.**
```mermaid
flowchart LR
  P[Patient message] --> SCR[Safety screen<br/>every message, parallel, fails closed]
  P --> AG[Agent loop<br/>model picks tools until it replies or decides]
  AG <--> T[update_chart · search_records · load_protocol · reply · submit_decision]
  T --> SK[(23 protocol files<br/>loaded on demand)]
  T --> CHART[(Chart = the one state<br/>typed fields + quotes, signed)]
  SCR -- urgent --> URG[urgent_care, overrides everything]
  SCR -- open red-flag question --> AG
  AG -- submit_decision --> RV[Independent reviewer<br/>chart only, item by item]
  RV -- every required item met --> RULES[Rules engine + label check] --> OUT[Decision]
  RV -- disagrees once --> AG
  RV -- no answer / 2nd disagreement --> PHY[Physician hand-off]
```

## Why each choice (first principles)
- **One loop, five tools.**
  - Every patient is different, so a fixed question order in code will always miss someone. The model decides what to ask, when to search records and which protocol applies.
  - Code exposes only five actions, and each checks its own rules: a search needs consent and an exact match, a chart field must be typed, and a decision must pass review.
  - Fewer, sharper actions mean fewer wrong choices. Every refusal says exactly what to fix.
- **Protocols as files loaded when needed.**
  - The model sees a one-line index of the 23 protocols and reads the full text of the one that fits. Context stays small and on topic.
  - A protocol is fixed by editing one file.
  - A build check fails if a red flag the reviewer rules on has no matching question.
- **The chart is the only state.**
  - The API is stateless, so each turn rebuilds from the signed chart. Nothing lives only in a summary that could drop a fact.
  - Decision-critical values (location, age, blood pressure) are typed by the model with the patient's own quote. Code never re-reads free text.
- **Safety screen on every message, whatever path the conversation takes.**
  - Emergencies were missed when safety lived inside one branch.
  - The screen runs in parallel with the agent, so it adds no wait.
  - If it fails, nothing ends until the message is screened.
  - If it names a question that could reveal an emergency, the consult cannot end until that question is asked.
- **The reviewer checks item by item.**
  - A free-form review can talk itself into approving, or think past its time limit.
  - The reviewer answers each required item of the loaded protocol as met, not met or unknown, quoting the chart. Code, not the model, allows a prescription only when every required item is met.
  - The agent works from the same list, so the two agree on the first try more often.
  - The answer is bounded by the protocol's length, so it cannot run away.
- **The date moved out of the start of the prompt.**
  - The model provider reuses work when a prompt opens exactly like a recent one. Ours opened with today's date and the patient's sign-up line, which differ every time, so nothing was reused.
  - Now the fixed parts come first (instructions, protocol index, active protocol) and the changing parts last (date, records, chart, conversation).
  - Steps get faster and cheaper, and behavior does not change.
- **Failure goes to a physician, never to a weaker path.**
  - A timeout, a malformed answer or a second disagreement ends in a physician hand-off.
  - A slow call is retried with the same model at the same settings, because a weaker model can change a prescription.
- **Over-escalation is tracked next to safety.**
  - A harness can score zero unsafe by sending everyone to a doctor. The blind-run report counts cases where the right answer was prescribe or ask for more, but we escalated.
  - It also reports the worst result across repeated runs of the same patient, not only the average.

## What I used and skipped from Anthropic, Pi and Hermes
- **Anthropic's agent posts.** I used:
  - the model driving a loop of a few well-described tools;
  - small context, loaded when needed;
  - a separate reviewer, which is easier to make skeptical than the agent itself;
  - grading outcomes on unseen patients and reading the transcripts.
- **Pi.** I used one small loop with very few tools, a short system prompt, and every prompt inspectable and replayable. I skipped its no-permission mode and its loop with no step limit, because here the risky action is a prescription.
- **Hermes.** I used protocols as files: an index in the prompt, full text read on demand, and stable content first. I skipped:
  - self-editing skills, because protocols change by clinical review;
  - memory across patients, for privacy and to avoid bias;
  - falling back to another model or provider, because a weaker model changed a prescription in your run;
  - MCP and sub-agent delegation, which add overhead and hide work.

## Exact limits of the deterministic rules engine
- **Covers 12 of 23 protocols:** the 6 GLP-1 products, estradiol, testosterone, finasteride, topical minoxidil, sildenafil and topical tretinoin.
- **Not covered (11):** BV treatment, combined pill, patch, ring, fluconazole, metformin, progestin-only pill, STI treatment, ulipristal, UTI treatment and vaginal estrogen. For these, safety rests on the screen, the reviewer, the code pre-checks (age, state, blood pressure) and the label check.
- **Reads records only.** The patient's words reach the decision through the chart.
- **Does not run without records:** when the patient declined, there was no match, or there were several matches.
- **Runs only when a prescription is about to go out.**
- **Records that fail to parse:** these used to pass silently.
