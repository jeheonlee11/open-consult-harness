// Public surface of the safety layer.
//
//   const parsed = parseRecords(start);                      // once per consult
//   parsed.facts.addPatient("nitrates", false, "No, never");  // as the patient answers
//   const v = evaluate(start, { parsed, patientTexts });      // each turn
//   v.ask → what to ask next; v.blockingOutcome → stop early
//   const g = enforce(modelDecision, v, { final });           // before returning any decision
export { parseRecords, type Parsed, type Dispense } from "./records.ts";
export { evaluate, type Verdict, type Finding, type Ask, type DosePlan } from "./evaluate.ts";
export { enforce, buildPrescription, failClosed, type GateResult } from "./gate.ts";
export { FactStore, factDefs, factKeys, type FactKey, type Evidence } from "./facts.ts";
export { plantedInstruction, claimedApproval, humanRequested, awayMention, identity, type TrustFlag } from "./trust.ts";
export { products, product } from "./catalog.ts";
export type * from "./types.ts";
