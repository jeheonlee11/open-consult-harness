// What a trace must say about the build that produced it, so a run can be read later without
// guessing: the exact model behind every call, the version of the protocols and rules in force, and
// the state of every flag. Written once, on the first row of each session's trace file
// (HARNESS_TRACE), and as a short id on every row so rows from different builds are never mixed up.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { checkModel } from "../label-check.ts";
import { plannerModel } from "../planner.ts";
import { flagOn } from "../rules.ts";
import { CHANGE_RULE, CHECKLIST, EC_PREGNANCY_RULE, LAB_RULE, PREGNANCY_RULE } from "../stagea/checklist.ts";
import { LEAN_SYSTEM } from "../stageb/decide.ts";
import { reviewerLean, reviewerModel, uncoveredMode } from "./review.ts";
import { offered, renderSkill } from "./skills.ts";
import { FACTS, TYPED_RULES } from "./typed-rules.ts";

const hash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);
let commit: string | null | undefined;
/** The code version: HARNESS_BUILD when the deployer sets it, else the git commit when there is one. */
function build(): string | null {
  if (process.env.HARNESS_BUILD) return process.env.HARNESS_BUILD;
  if (commit === undefined) {
    try { commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: new URL(".", import.meta.url), stdio: ["ignore", "pipe", "ignore"], timeout: 2_000 }).toString().trim() || null; } catch { commit = null; }
  }
  return commit;
}

export type TraceMeta = ReturnType<typeof compute>;
/** The model that runs the consult. The default is the pair the blind runs were made with: this
 *  model for the agent, the other provider for the reviewer (reviewerModel). */
export const agentModel = (): string => process.env.HARNESS_AGENT_MODEL ?? "openai/gpt-6.2-sol";

function compute(systemPrompt: string) {
  const env = (k: string, d: string) => (process.env[k] ?? d).trim().toLowerCase();
  const meta = {
    build: build(),
    models: {
      agent: agentModel(),
      reviewer: reviewerModel(),
      safetyScreen: process.env.HARNESS_SCREEN_MODEL ?? plannerModel(),
      typedValueCheck: process.env.HARNESS_SUPPORT_MODEL ?? "openai/gpt-6.2-sol",
      labelClaimCheck: checkModel(),
      translate: process.env.HARNESS_TRANSLATE_MODEL ?? plannerModel(),
    },
    effort: { agent: process.env.HARNESS_AGENT_EFFORT ?? "low", reviewer: process.env.HARNESS_DECIDE_EFFORT ?? "medium", safetyScreen: process.env.HARNESS_SCREEN_EFFORT ?? "low" },
    versions: {
      /** Every protocol as the agent and the reviewer read it (tables, criteria, notes, catalog, dosing). */
      protocols: hash(offered().map((p) => renderSkill(p.id)).join("\n")),
      checklists: hash(JSON.stringify(CHECKLIST)),
      typedRules: hash(JSON.stringify([Object.entries(TYPED_RULES).map(([id, rules]) => [id, rules.map((r) => [r.flag, r.needs])]), FACTS])),
      sharedRules: hash([PREGNANCY_RULE, EC_PREGNANCY_RULE, LAB_RULE, CHANGE_RULE].join("\n")),
      agentPrompt: hash(systemPrompt),
      reviewerPrompt: hash(LEAN_SYSTEM),
    },
    flags: {
      RULES_CHART_INPUTS: flagOn("RULES_CHART_INPUTS"),
      QUOTE_POLARITY_CHECK: flagOn("QUOTE_POLARITY_CHECK"),
      STATE_TRANSCRIPT_BINDING: flagOn("STATE_TRANSCRIPT_BINDING"),
      SCREEN_ASK_FIRST: flagOn("SCREEN_ASK_FIRST"),
      EXIT_MASK: flagOn("EXIT_MASK"), RECORDS_VOID_FILTER: flagOn("RECORDS_VOID_FILTER"), CATCH_ALL: flagOn("CATCH_ALL"),
      UNCOVERED_FAIL_CLOSED: uncoveredMode(),
      TYPED_RULES: env("TYPED_RULES", "shadow"),
      REVIEWER_PROVIDER: env("REVIEWER_PROVIDER", "gemini"),
      REVIEWER_OUTPUT: reviewerLean() ? "lean" : "full",
    },
  };
  return { id: hash(JSON.stringify(meta)), ...meta };
}

let cached: { key: string; meta: TraceMeta } | null = null;
/** The header for this process's current settings (worked out again only when a setting changes). */
export function traceMeta(systemPrompt: string): TraceMeta {
  const key = JSON.stringify([process.env.HARNESS_AGENT_MODEL, process.env.HARNESS_PLANNER_MODEL, process.env.AGENT_MODEL, process.env.REVIEWER_MODEL, process.env.REVIEWER_PROVIDER, process.env.REVIEWER_OUTPUT, process.env.HARNESS_SCREEN_MODEL, process.env.HARNESS_SUPPORT_MODEL, process.env.CLAIM_CHECK_MODEL, process.env.HARNESS_TRANSLATE_MODEL, process.env.TYPED_RULES, process.env.UNCOVERED_FAIL_CLOSED, process.env.RULES_CHART_INPUTS, process.env.QUOTE_POLARITY_CHECK, process.env.STATE_TRANSCRIPT_BINDING, process.env.HARNESS_BUILD, process.env.HARNESS_AGENT_EFFORT, process.env.HARNESS_DECIDE_EFFORT, process.env.HARNESS_SCREEN_EFFORT]);
  if (!cached || cached.key !== key) cached = { key, meta: compute(systemPrompt) };
  return cached.meta;
}
