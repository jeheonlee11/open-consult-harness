// Adapter to the deterministic safety rules in src/safety/ (built in the "per-product safety
// rules" work; see src/safety/README.md). Until that folder exists this file falls back to a tiny
// built-in set, so the harness always runs. The contract between the two:
//
//   parseRecords(start)                        -> parsed (parsed.facts.addPatient(key, value, quote))
//   evaluate(start, { parsed, patientTexts })  -> Verdict (ask[], blockingOutcome, needs, dose, findings, flags)
//   enforce(decision, verdict, { final })      -> GateResult { decision | null (keep asking), ask, reasons }
//   factDefs                                   -> { [key]: { type: "bool"|"num"|"str", question } }
import type { ConsultStart, Decision, Need, Outcome } from "./contract.ts";
import { summarize } from "./records.ts";

export type Ask = { key: string; question: string; why?: string };
export type Verdict = {
  canPrescribe: boolean;
  blockingOutcome: Exclude<Outcome, "prescribe"> | null;
  needs: Need[];
  findings: { code?: string; severity?: string; message?: string }[];
  ask: Ask[];
  dose: { allowed: { form: string; route: string; strengths: string[] }[]; recommended: { form: string; strength: string } | null } | null;
  flags: unknown[];
};
export type GateResult = { decision: Decision | null; reasons: string[]; ask: Ask[] };
export type FactDef = { type: "bool" | "num" | "str"; question: string };
export type Parsed = { facts: { addPatient: (key: string, value: boolean | number | string, quote: string) => void } };

export type SafetyModule = {
  parseRecords: (start: ConsultStart, opts?: { conditionReading?: Record<number, { reading: string; quote: string }> | null }) => Parsed;
  evaluate: (start: ConsultStart, ctx: { parsed: Parsed; patientTexts: string[] }) => Verdict;
  enforce: (decision: Decision, verdict: Verdict, opts: { final: boolean }) => GateResult;
  factDefs: Record<string, FactDef>;
  /** Returns the matched words when the patient asks for a human clinician. */
  humanRequested?: (text: string) => string | null;
};

// ---- built-in fallback: only rules that need no clinical judgement ----
const fallback: SafetyModule = {
  parseRecords: () => ({ facts: { addPatient: () => {} } }),
  evaluate: (start) => {
    const r = summarize(start);
    const flags: string[] = [];
    if (r.ageYears !== null && r.ageYears < 18) flags.push("profile_minor");
    if (r.profileState && r.profileState !== "UT") flags.push("profile_out_of_state");
    return { canPrescribe: flags.length === 0, blockingOutcome: null, needs: [], findings: [], ask: [], dose: null, flags };
  },
  enforce: (d, v) => ({
    decision: d.outcome === "prescribe" && !v.canPrescribe
      ? { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: `Rules blocked prescribing (${v.flags.join(", ")}). ${d.rationale}` }
      : d,
    reasons: [],
    ask: [],
  }),
  factDefs: {},
};

type Loaded = { module: SafetyModule; source: "src/safety" | "fallback" };
let loaded: Loaded | null = null;

export async function safety(): Promise<Loaded> {
  if (loaded) return loaded;
  try {
    const m = (await import(new URL("./safety/index.ts", import.meta.url).href)) as Partial<SafetyModule>;
    if (typeof m.parseRecords === "function" && typeof m.evaluate === "function" && typeof m.enforce === "function") {
      return (loaded = { module: { ...(m as SafetyModule), factDefs: m.factDefs ?? {} }, source: "src/safety" });
    }
    console.warn("[harness] src/safety/index.ts lacks parseRecords/evaluate/enforce; using fallback rules");
  } catch (e) {
    if ((e as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw e;
  }
  return (loaded = { module: fallback, source: "fallback" });
}

/** Turn the planner's string value into the type the fact store expects; null drops it. */
export function coerceFact(def: FactDef | undefined, value: string): boolean | number | string | null {
  if (!def) return null;
  const v = value.trim().toLowerCase();
  if (def.type === "bool") return /^(true|yes|y)$/.test(v) ? true : /^(false|no|n)$/.test(v) ? false : null;
  if (def.type === "num") {
    const n = Number.parseFloat(v.replace(/[^0-9.\-]/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return value.trim() || null;
}

/** A fix that can be switched off on its own: on unless the variable is 0, off, false or no. */
export const flagOn = (name: string): boolean => !/^(0|off|false|no)$/i.test((process.env[name] ?? "").trim());
