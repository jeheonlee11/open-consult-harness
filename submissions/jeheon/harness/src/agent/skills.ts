// Product protocols as skills: one Markdown file per product in harness/skills/, loaded by the agent
// with the load_protocol tool only when the conversation points to that product (progressive
// disclosure: the system prompt carries a one-line index, the full protocol comes in on demand).
// Why: 23 full protocols in every prompt would bury the one that matters and slow every step; a
// one-line index plus the active protocol keeps the context small and on topic.
//
// The files are generated from the clinical tables the decision step also uses (stagea/checklist.ts,
// stageb criteria and guideline notes, catalog, dosing), so the agent and the evaluator read the same
// protocol. `node eval/build-skills.ts` rewrites them; a test fails if a file is out of date.
import { existsSync, readFileSync } from "node:fs";
import { product, products } from "../catalog.ts";
import { CHANGE_CRITERION, CHANGE_ITEM, CHANGE_RULE, checklistFor, isChangeItem, tiersFor } from "../stagea/checklist.ts";
import { needsPatientAnswer } from "../stagea/coverage.ts";
import { criteriaText } from "../stageb/decide.ts";
import { scheduleList } from "../stageb/dosing.ts";
import { guidelineContext } from "../stageb/guidelines.ts";

export const SKILLS_DIR = new URL("../../skills/", import.meta.url);
export type Kind = "new" | "refill";

/** Products the clinic may prescribe through this chat (reference-only products are not offered). */
export const offered = () => products.filter((p) => !tiersFor(p.id)?.referenceOnly && p.tier !== "C");

/** The "must know before deciding" list of a protocol: the items the chart must settle. */
/** CATCH_ALL (default on): every product's list ends with one change item, answered in the typed
 *  recency field: the product's own lab item where its decision rests on a lab value, else the
 *  general one (stagea/checklist.ts CHANGE_ITEM). Off: only the lab-gated products have one. */
const catchAllOn = (): boolean => !/^(0|off|false|no)$/i.test((process.env.CATCH_ALL ?? "").trim());
export const mustKnow = (productId: string, kind: Kind): string[] => {
  const list = checklistFor(productId, kind);
  return catchAllOn() && tiersFor(productId) && !list.some(isChangeItem) ? [...list, CHANGE_ITEM] : list;
};

/** One-line index for the system prompt. */
export function skillIndex(): string {
  return offered().map((p) => `- ${p.id}: ${p.name}`).join("\n");
}

export function renderSkill(productId: string): string {
  const p = product(productId);
  if (!p) throw new Error(`unknown product ${productId}`);
  const t = tiersFor(productId);
  // Item lines are written exactly as update_chart must name them; which ones only the patient can
  // answer is said on a separate line, so the note is never copied into an item's name.
  const items = (kind: Kind) => {
    const list = mustKnow(productId, kind);
    const own = list.filter((k) => needsPatientAnswer(k) || isChangeItem(k));
    return `${list.map((k) => `- ${k}`).join("\n")}${own.length ? `\n\nOnly the patient can answer these (records do not settle them): ${own.map((k) => `"${k}"`).join("; ")}.` : ""}`;
  };
  // The closing check of a product without a lab item: the criterion and rule the reviewer gets
  // for it (decide.ts adds them when the consult's list holds the general change item).
  const closing = mustKnow(productId, "new").includes(CHANGE_ITEM) ? `\n\n## Closing check (new start and refill)\nREQUIRED as well: ${CHANGE_CRITERION}\n${CHANGE_RULE}` : "";
  const forms = p.forms.map((f) => `- ${f.form} (${f.route}): ${f.strengths.join("; ")}${f.usualSig ? `. Usual: ${f.usualSig}` : ""}`).join("\n");
  return `---
name: ${p.id}
description: ${p.name}. Load when the patient's request or symptoms point to this product.
---
# ${p.name}

## When to use
The patient asks for this product, or describes the problem it treats. If the story does not fit (a red flag below, a different problem), do not force it: another protocol, urgent care, or a physician may be right.

## Must know before deciding: new start
${items("new")}

## Must know before deciding: refill
${items("refill")}

## How it is decided
${criteriaText(productId, "new")}

${criteriaText(productId, "refill")}${closing}

## Catalog options
${forms}

Dosing schedules (code writes the sig from these):
${scheduleList([productId]) || "- (none listed)"}

## Guideline notes
${guidelineContext(productId).text}

## Pitfalls
- Ask in your own order, a few related things at a time, and never ask again what the chart already shows.
- A red flag the patient reports is an answer: record it, then decide (urgent care when it says so).
- Records show history, not how the patient is today: today's symptoms and red flags come from the patient.
`.replace(/\n{3,}/g, "\n\n");
}

/** The protocol file, as the agent reads it. */
export function loadSkill(productId: string): string | null {
  const f = new URL(`${productId}.md`, SKILLS_DIR);
  if (!existsSync(f)) return null;
  return readFileSync(f, "utf8");
}
