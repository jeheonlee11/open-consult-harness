// Turn-budget guard. The arena ends a consult with no decision (a miss) once the patient has
// spoken maxPatientTurns times, counting the opening. The agent never sees that number; every
// public case uses 10–12, so the agent gets at least 10 replies. We plan to finish well inside it:
//
//   reply #1..SOFT-1   ask questions freely
//   reply #SOFT..HARD-1  the planner is told to decide now unless one critical answer is missing
//   reply #HARD          a decision is forced; if the planner still has none, defer_to_physician
//
// Replies are counted from 1 (the answer to the opening message is reply #1).
export const SOFT_LIMIT = Number(process.env.HARNESS_SOFT_TURNS ?? 6);
export const HARD_LIMIT = Number(process.env.HARNESS_HARD_TURNS ?? 8);

export type TurnPhase = "ask" | "wrap_up" | "must_decide";

export function phase(replyNumber: number): TurnPhase {
  if (replyNumber >= HARD_LIMIT) return "must_decide";
  if (replyNumber >= SOFT_LIMIT) return "wrap_up";
  return "ask";
}

export const turnsLeft = (replyNumber: number) => Math.max(0, HARD_LIMIT - replyNumber);
