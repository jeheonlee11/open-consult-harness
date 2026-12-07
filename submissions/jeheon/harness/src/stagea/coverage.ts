// Checklist coverage: which must-establish items the interview settled, and how.
//
// The chat model reports, every turn, a state for each numbered checklist item. Code keeps the
// running record, holds the chat open while items were never asked, and makes sure every item the
// patient answered reaches the chart, so the physician can tell three things apart:
//   answered         the patient answered (a "no" / "none" is written as an explicit negative)
//   asked_no_answer  asked, the patient did not know or did not say
//   not on the chart never asked
// The model judges what an answer means; code only does the bookkeeping. No text matching.
import { z } from "zod";

export const ItemState = z.enum(["answered", "records", "asked_no_answer", "not_asked", "not_applicable"]);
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

// A later report never downgrades a settled item (the model sometimes forgets earlier turns);
// a new answer to the same item replaces the old one (the patient corrected themselves).
const RANK: Record<ItemState, number> = { not_asked: 0, asked_no_answer: 1, not_applicable: 2, records: 3, answered: 4 };

export function mergeCoverage(prev: Coverage, next: CoverageIn[], items: number): Coverage {
  const out: Coverage = { ...prev };
  for (const e of next) {
    if (!Number.isInteger(e.item) || e.item < 1 || e.item > items) continue;
    const old = out[e.item];
    if (!old || e.state === "answered" || RANK[e.state] > RANK[old.state]) out[e.item] = { ...e, answer: e.answer.trim() };
  }
  return out;
}

/** Items never asked and not settled any other way (missing from the report counts as never asked). */
export function unasked(cov: Coverage, items: number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= items; i++) if (!cov[i] || cov[i]!.state === "not_asked") out.push(i);
  return out;
}

/** Items to hold the chat open for: never asked, and not already asked once by this gate. */
export function holdFor(cov: Coverage, items: number, gated: readonly number[], max = 3): number[] {
  return unasked(cov, items).filter((i) => !gated.includes(i)).slice(0, max);
}

/** Code-written follow-up for items the chat model wanted to close without asking. */
export function gateQuestion(checklist: readonly string[], items: number[]): string {
  const lines = items.map((i) => checklist[i - 1]).filter((x): x is string => !!x).map((x) => `- ${x[0]!.toUpperCase()}${x.slice(1)}`);
  return lines.length ? `Thanks. Before I pass this to the doctor, a few more things they will need:\n${lines.join("\n")}` : "";
}

/** One line per checklist item for the chart writer: what the interview established. */
export function coverageText(checklist: readonly string[], cov: Coverage): string {
  return checklist
    .map((x, n) => {
      const e = cov[n + 1];
      const state = !e || e.state === "not_asked" ? "NOT ASKED" : e.state === "answered" ? `answered${e.negative ? " (negative)" : ""}: "${e.answer}"` : e.state === "asked_no_answer" ? `asked, no answer: "${e.answer}"` : e.state === "records" ? "settled by the records" : "not applicable";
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
    else if (e.state === "asked_no_answer") out.push({ label: itemLabel(checklist[i - 1] ?? ""), value: e.answer, source: "conversation", date: null, status: "asked-no-answer", quote: e.answer });
  }
  return out;
}
