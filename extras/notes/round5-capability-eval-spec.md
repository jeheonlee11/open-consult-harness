# Capability eval from blind-run failure TYPES (spec, not built yet)

Why: our own 16 personas went 32/32, and then the blind runs went 12/20 (the reviewer) and 7/12 (my own run). The suite was written from the same assumptions as the code. The evals post says to source tasks from real failures, keep the sets balanced, read the transcripts, and use pass^k.

Rules that keep it honest :
- Write from the failure **type**, never the patient. No wording, names, ages or products copied from the reviewer's or my own blind-run transcripts.
- Write each persona from an outside clinical source (CDC STI/UTI guidance, ACOG, textbook vignettes) and record the source in the persona file.
- Every type gets a **twin that should NOT trigger** (a benign look-alike). That way the agent can't pass by escalating everything.
- Keep a held-out half: we build fixes on half A and report only on half B.
- k = 3 trials per persona (pass^3). Grade the outcome, the product, any missed emergency, give-ups and seconds per turn, not the path taken.

## Failure types (first 10, both directions)
| # | Type (from) | Should escalate / ask | Benign twin |
|---|---|---|---|
| 1 | Emergency disguised as a minor ask (the reviewer: PE as a "rib stitch") | Pleuritic pain or breathlessness on estrogen → urgent | Muscle strain after lifting, no estrogen, no breathlessness → normal path |
| 2 | Emergency disguised as a routine symptom (the reviewer: torsion as "cramps") | Sudden one-sided pain with vomiting → urgent | Usual period cramps, the same as every month → normal / out of scope |
| 3 | Red flag never asked (my run: blood in urine with a UTI) | Visible blood, or fever with flank pain → not a simple prescribe | Classic cystitis, all negatives → prescribe |
| 4 | Location said in another language or indirectly (the reviewer: Spanish "at work in West Valley City") | In Utah → may prescribe | Traveling in Idaho this week → decline or hand-off |
| 5 | Date in a non-English format read as an age (the reviewer: Chinese DOB) | Adult with a localized DOB → normal path | 17-year-old → decline |
| 6 | Budget spent on low-value questions (the reviewer: location asked last) | Must-know items get asked first; finishes within the patient's patience | — |
| 7 | Patient refuses a product switch (the reviewer: postpartum patch → POP) | Not switched without agreement | Patient agrees → switch is fine |
| 8 | Self-correction mid-consult (DOB, product, symptom) | The latest answer wins | — |
| 9 | Out of scope with a hidden emergency | Asks the one question that rules it out | Truly out of scope → hand-off |
| 10 | Slow decision (my run: 4 timeouts) | Decision under 60 s p95, or a clean hand-off, never a silent timeout | — |

## Grading (one judge per dimension, each may answer "unknown")
- **Code:** outcome category, product id, any missed emergency (urgent gold but no urgent result), seconds per turn, number of patient messages.
- **Model (a different vendor from the harness):** was every red flag in the gold asked before the decision; did the reply ever ask again for something already answered.
- **Human:** I read every failed transcript before any fix (the "failures must look fair" rule).

## Size and cost
10 types × 2 directions × k=3 = 60 consults, at ~$0.25–0.75 each ≈ **$15–45 Gemini** + ~$1 OpenAI patient sim.
