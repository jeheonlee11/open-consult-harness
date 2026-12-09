// Checklist coverage: which must-establish items the interview settled, and how.
//
// The chat model reports, every turn, a state for each numbered checklist item. Code keeps the
// running record, holds the chat open while items were never asked, and makes sure every item the
// patient answered reaches the chart, so the physician can tell three things apart:
//   answered         the patient answered (a "no" / "none" is written as an explicit negative)
//   asked_no_answer  asked, the patient did not know or did not say
//   vague            answered, but not usably ("fine I think", "a while ago"): one or two specific
//                    follow-up is allowed per item (MAX_CLARIFY = 1), then it closes as asked_no_answer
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
/** Stored entry: the model's report plus how many clarifying follow-ups this item already got (code-kept). */
export type CoverageEntry = CoverageIn & { clarified?: number };
export type Coverage = Record<number, CoverageEntry>;

/** Follow-ups allowed per item for a vague answer; after that the item closes as asked_no_answer. */
export const MAX_CLARIFY = 1;

// A later report never downgrades a settled item (the model sometimes forgets earlier turns);
// a new answer to the same item replaces the old one (the patient corrected themselves).
const RANK: Record<ItemState, number> = { not_asked: 0, asked_no_answer: 1, vague: 1, not_applicable: 2, records: 3, answered: 4 };

export function mergeCoverage(prev: Coverage, next: CoverageIn[], items: number): Coverage {
  const out: Coverage = { ...prev };
  for (const e of next) {
    if (!Number.isInteger(e.item) || e.item < 1 || e.item > items) continue;
    const old = out[e.item];
    const clarified = old?.clarified ?? 0;
    const keep = clarified ? { clarified } : {};
    // A vague answer that already had its follow-ups closes as "asked, no usable answer": the
    // patient's words are kept and the item is never asked again.
    const state: ItemState = e.state === "vague" && clarified >= MAX_CLARIFY ? "asked_no_answer" : e.state;
    const replaces = !old || state === "answered" || RANK[state] > RANK[old.state] || (old.state === "vague" && (state === "asked_no_answer" || state === "vague"));
    if (replaces) out[e.item] = { ...e, state, answer: e.answer.trim(), ...keep };
  }
  return out;
}

/** Red-flag checklist items (the same kinds the interview prompt names: bleeding or spotting, clots or
 *  stroke, cancer, chest pain, fever, pain, pregnancy). Read from OUR checklist wording, never from
 *  patient text. */
export const RED_FLAG_ITEM = /bleed|spotting|clot|stroke|cancer|chest pain|fever|pain|pregnan/i;
export const isRedFlagItem = (item: string) => RED_FLAG_ITEM.test(item);
/** Items only the patient can settle: red flags, and whether a refilled medicine is really being
 *  taken (a dispense or an active order on file does not show the patient started it). */
const USE_ITEM = /actually started this medicine/i;
export const needsPatientAnswer = (item: string) => isRedFlagItem(item) || USE_ITEM.test(item);

/** Records never settle a red flag: only the patient's own answer in this chat does. A red-flag item the
 *  model marked "records" is reopened as not_asked (the record itself still reaches the chart). */
export function redFlagsNeedPatient(checklist: readonly string[], cov: Coverage): Coverage {
  const out: Coverage = { ...cov };
  for (const [k, e] of Object.entries(cov)) {
    const item = checklist[Number(k) - 1];
    if (item && e.state === "records" && needsPatientAnswer(item)) out[Number(k)] = { ...e, state: "not_asked", answer: "" };
  }
  return out;
}

/** Items whose answer is vague and that may still get a follow-up. */
export function vagueItems(cov: Coverage, items: number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= items; i++) if (cov[i]?.state === "vague" && (cov[i]!.clarified ?? 0) < MAX_CLARIFY) out.push(i);
  return out;
}

/** Record one follow-up for each given item; an item that reaches MAX_CLARIFY while still vague
 *  will close on its next vague report (see mergeCoverage). */
export function noteClarified(cov: Coverage, asked: readonly number[]): Coverage {
  const out: Coverage = { ...cov };
  for (const i of asked) if (out[i]) out[i] = { ...out[i]!, clarified: (out[i]!.clarified ?? 0) + 1 };
  return out;
}

/** Items that used up their follow-ups (the chat is told not to ask about them again). */
export function closedItems(cov: Coverage, items: number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= items; i++) if ((cov[i]?.clarified ?? 0) >= MAX_CLARIFY && cov[i]!.state !== "answered" && cov[i]!.state !== "records") out.push(i);
  return out;
}

/** Code-written follow-up for vague answers the chat model wanted to close on (asked once per item). */
export function clarifyQuestion(checklist: readonly string[], cov: Coverage, items: number[]): string {
  const parts = items.map((i) => ({ item: checklist[i - 1], said: cov[i]?.answer ?? "" })).filter((x) => !!x.item).map((x) => `${itemLabel(x.item!)}${x.said ? ` (you said "${x.said}")` : ""}`);
  // One sentence, no bullet list: the patient answers in one go, or says they don't know.
  return parts.length ? `Could you be more specific about ${joinList(parts)}? A number, a rough date, or a yes or no works, and "I don't know" is fine.` : "";
}

/** "a", "a and b", "a, b and c" (code-written copy stays one sentence). */
export const joinList = (xs: readonly string[]): string => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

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
  const parts = items.map((i) => checklist[i - 1]).filter((x): x is string => !!x);
  return parts.length ? `Before I pass this to the doctor, a few more things they will need: ${joinList(parts)}. Could you tell me about ${parts.length === 1 ? "that" : "those"}?` : "";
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
