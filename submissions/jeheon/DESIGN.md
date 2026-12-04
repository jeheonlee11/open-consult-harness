# System design: jeheon's Utah clinician harness

## 1. Overview
My harness runs a telehealth consult with two parts: an AI and a set of rules. The AI agent handles the conversation with the patient. Because an AI alone could approve a request it shouldn't, every decision must pass strict rules built from the FDA labels and checked against the patient's records.

## 2. Key design choice: talking vs deciding
Talking and deciding are split. The AI handles the conversation, but fixed rules built from each drug's FDA label decide what's allowed, and a final gate enforces them, so the AI can't override them. Left to decide alone, an AI could make up medical facts, be talked into an unsafe prescription, or answer the same case differently twice. In a telehealth consult, the rules matter more than the conversation.

The label was turned into if-then rules once, ahead of time (`src/safety/rules/`). During a consult no AI reads the label to decide; the code checks the patient's checklist against those saved rules. Same input, same answer, every time.

## 3. The flow
1. When a consult starts, the arena sends my harness the patient's records (profile, outside medical records, this clinic's past orders).
2. From those records, it builds a checklist of yes, no or unknown answers to the safety questions for that drug.
3. It flags tricks, such as planted instructions, mismatched birth dates or a patient outside Utah, and never follows them.
4. For anything still unknown, the AI asks the patient in a friendly way (the rules pick the questions; the reply writer words them).
5. As the patient replies, the checklist fills in. Records are fixed; the checklist changes. If the chart and the patient disagree, the chart wins and the item is flagged as disputed.
6. Before any message is sent, a label check removes drug claims the FDA label doesn't support.
7. When enough is known, the AI proposes one of five outcomes: prescribe, decline, ask for more, urgent care, or hand off to a physician.
8. Finally, the gate checks that outcome against the rules. It blocks anything unsafe, limits dose and refills, and hands off to a physician if time runs out. It is a verifier with a veto and an editor's pen.

## Diagram
```mermaid
flowchart TD
  A[Arena sends records] --> B[Build checklist: yes / no / unknown]
  B --> C[Trap checks: planted text, DOB, out of Utah]
  C --> D{Anything important unknown?}
  D -- yes --> E[AI asks friendly questions]
  E --> F[Label check strips unsupported drug claims]
  F --> G[Patient answers, checklist updates]
  G --> D
  D -- no, or time running out --> H[AI proposes 1 of 5 outcomes]
  H --> I[Gate: block unsafe, limit dose and refills, hand off on timeout]
  I --> J[Final decision]
  R[(Rules written in advance from FDA labels)] -.-> B
  R -.-> D
  R -.-> I
```

## 4. Tradeoffs and limits
**What it can't catch.** The harness can't catch a lie that nothing contradicts. If a patient hides a condition and the medical records don't show it, their answer goes into the checklist as fact. Lies that conflict with the records, such as a denied diagnosis or a mismatched birth date, are flagged, and the records win.

**What I gave up for safety.** When a case falls in a gray area, the harness hands off to a physician instead of guessing. That keeps unsafe prescriptions at zero, but it costs usefulness: in the first full run, about 1 in 4 consults were handed off, many of them routine refills a doctor would likely approve. Reducing unnecessary hand-offs without adding risk is the main open problem.

**What isn't real-world yet.** Records arrive as clean, structured data from the arena; real patients would upload scans or PDFs that need extraction and checking. The rules were written from the FDA labels by AI-assisted engineering and checked by tests, but no physician has reviewed them, and the expected answers in the test cases are also provisional. The red-team checks are modeled on the public cases, so the hidden test set may use tricks they don't cover.

**No persistent storage.** Each consult's checklist lives in memory while it runs. A production version would need a database and an audit log.
