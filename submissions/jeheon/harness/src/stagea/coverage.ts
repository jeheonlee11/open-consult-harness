// Checklist coverage: which must-establish items the interview settled, and how.
//
// The agent records an answer for each checklist item (src/agent/state.ts) and the chart is built
// from them (src/agent/review.ts). This file holds the shared shapes and the chart-side helpers, so
// the physician can tell three things apart:
//   answered         the patient answered (a "no" / "none" is written as an explicit negative)
//   asked_no_answer  asked, the patient did not know or did not say
//   vague            answered, but not usably ("fine I think", "a while ago"): one or two specific
//                    follow-up is allowed per item, then it closes as asked_no_answer
//   not on the chart never asked
// The model judges what an answer means; code only does the bookkeeping. No text matching.
import { z } from "zod";

export const ItemState = z.enum(["answered", "records", "asked_no_answer", "vague", "not_asked", "not_applicable"]);
export type ItemState = z.infer<typeof ItemState>;

export const CoverageIn = z.object({
  /** 1-based number of the checklist item. */
  item: z.number(),
  state: ItemState,
  /** The patient's own words for this item (empty unless answered / asked_no_answer). */
  answer: z.string(),
  /** True when the answer rules the item out ("no", "never", "none"). */
  negative: z.boolean(),
});
export type CoverageIn = z.infer<typeof CoverageIn>;
export type Coverage = Record<number, CoverageIn>;

/** Red-flag checklist items (the same kinds the interview prompt names: bleeding or spotting, clots or
 *  stroke, cancer, chest pain, fever, pain, pregnancy). Read from OUR checklist wording, never from
 *  patient text. */
export const RED_FLAG_ITEM = /bleed|spotting|clot|stroke|cancer|chest pain|fever|pain|pregnan/i;
export const isRedFlagItem = (item: string) => RED_FLAG_ITEM.test(item);
/** Items only the patient can settle: red flags, and whether a refilled medicine is really being
 *  taken (a dispense or an active order on file does not show the patient started it). */
const USE_ITEM = /actually started this medicine|since the most recent lab result on record/i;
export const needsPatientAnswer = (item: string) => isRedFlagItem(item) || USE_ITEM.test(item);

/** Items never asked and not settled any other way (missing from the report counts as never asked). */
export function unasked(cov: Coverage, items: number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= items; i++) if (!cov[i] || cov[i]!.state === "not_asked") out.push(i);
  return out;
}

/** One line per checklist item for the chart writer: what the interview established. */
export function coverageText(checklist: readonly string[], cov: Coverage): string {
  return checklist
    .map((x, n) => {
      const e = cov[n + 1];
      const state = !e || e.state === "not_asked" ? "NOT ASKED" : e.state === "answered" ? `answered${e.negative ? " (negative)" : ""}: "${e.answer}"` : e.state === "asked_no_answer" ? `asked, no answer: "${e.answer}"` : e.state === "vague" ? `asked, answer unclear: "${e.answer}"` : e.state === "records" ? "settled by the records" : "not applicable";
      return `${n + 1}. ${x} → ${state}`;
    })
    .join("\n");
}

type Fact = { label: string; value: string; source: string; date: string | null; status: string; quote: string };

/** Short chart label from a checklist item: the text before any parenthesis or colon. */
export const itemLabel = (item: string) => {
  const s = item.replace(/^for a refill:\s*/i, "").split(/[(:]/)[0]!.trim();
  return s.length > 70 ? `${s.slice(0, 67)}...` : s;
};

/** Facts for interview answers the chart writer left out (it links each fact to the item it covers).
 *  A negative answer is charted as value "none" with the patient's words as the quote; an unanswered
 *  question is charted with the patient's words and status "asked-no-answer". */
export function backfill(checklist: readonly string[], cov: Coverage, chartedItems: ReadonlySet<number>): Fact[] {
  const out: Fact[] = [];
  for (const [k, e] of Object.entries(cov)) {
    const i = Number(k);
    if (chartedItems.has(i) || !e.answer) continue;
    if (e.state === "answered") out.push({ label: itemLabel(checklist[i - 1] ?? ""), value: e.negative ? "none" : e.answer, source: "conversation", date: null, status: "patient-reported", quote: e.answer });
    else if (e.state === "asked_no_answer" || e.state === "vague") out.push({ label: itemLabel(checklist[i - 1] ?? ""), value: e.answer, source: "conversation", date: null, status: "asked-no-answer", quote: e.answer });
  }
  return out;
}
