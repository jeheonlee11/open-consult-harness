// Chart and decision: the end of every consult, whatever led up to it.
//
//   chart     one chart call (records + conversation + the agent's answers) → flat chart (gold-chart
//             shape); record facts are copied by code, the model only judges their status; then a
//             code check: a number in a fact's value must come from the records or the patient
//   decide    Stage B decides from the chart alone (src/stageb/decide.ts), with code pre-checks and
//             hard boundaries; anything doubtful becomes a physician hand-off
//   reply     the patient's final message is written by code from the decision (short, no lectures)
// Any model failure fails closed: no chart in time → hand-off with a records-only chart, never empty.
import { z } from "zod";
import type { ConsultStart, Decision } from "../contract.ts";
import { defer } from "../contract.ts";
import { product } from "../catalog.ts";
import type { InhouseDigest } from "../inhouse/records.ts";
import { withDigits } from "./numwords.ts";
import { llm } from "../llm.ts";
import { plannerModel } from "../planner.ts";
import { type ChartIn, decideFromChart } from "../stageb/decide.ts";
import { asciiDigits } from "../intake/identity.ts";
import { backfill, type Coverage, coverageText } from "./coverage.ts";
import { applyStatus, recordFacts, recordFactsText, STATUS_UPDATES } from "./record-facts.ts";

type Line = { role: "patient" | "assistant"; text: string };
export type LogEntry = { reply: number; phase: string; costUsd: number; note?: string | undefined };

/** What the chart step reads: the request, the parsed records, the conversation, and the agent's
 *  answers as the numbered scorecard of this request's checklist. */
export type ChartCtx = {
  id: string;
  start: ConsultStart;
  digest: InhouseDigest;
  digestText: string;
  checklist: readonly string[];
  coverage: Coverage;
  lines: Line[];
  /** Code-written chart facts from the intake (how the records lookup went). */
  intakeFacts?: ChartIn["facts"];
  /** Checklist items (1-based) the intake settled with a code-checked value (the birth date). */
  settledByIntake?: number[];
  /** Patient messages so far. */
  turn: number;
  log: LogEntry[];
};

// ---------- chart ----------
const ChartOut = z.object({
  facts: z.array(z.object({ label: z.string(), value: z.string(), source: z.string(), date: z.string().nullable(), status: z.string(), quote: z.string(), items: z.array(z.number()).optional(), spoken: z.array(z.object({ digits: z.string(), said: z.string() })).optional() })),
  recordStatus: z.array(z.object({ ref: z.string(), status: z.enum(STATUS_UPDATES), note: z.string() })).optional(),
  conflicts: z.array(z.object({ about: z.string(), detail: z.string(), resolution: z.string(), resolved: z.boolean().optional(), safety: z.boolean().optional() })),
});

const CHART_RULES = `Write the chart a physician needs to decide this request, from the records and the conversation only.
The RECORD FACTS listed below (each with a ref) are already in the chart, copied word for word by code. Do not repeat them. Your three jobs:
1. recordStatus: judge the record facts. For each one that is out of date or replaced (an older value that a newer record or the patient's answer replaces, or a reading too old to rely on for this decision), refuted, entered in error, resolved, or about another person, give {ref, status: old | refuted | entered-in-error | resolved | other-person, note: a few words why}. Leave the rest out.
2. facts {label, value, source, date, status, quote, items}: everything from the CONVERSATION that bears on the request, plus any fact a physician needs that the record facts only imply (e.g. a clinical summary such as "Blood clot history: none" from an intake answer, or insurance when it bears on the decision). items = the checklist item numbers the fact answers ([] if none). Do not write facts about the records lookup itself (searched, found, not found, connected): code adds that line from what was actually searched.
3. conflicts {about, detail, resolution, resolved, safety}.
- Every checklist item the interview marks answered or asked-no-answer gets a fact (unless a record fact already states the same answer), linked by items.
- A symptom or concern the patient raised that is not the reason for the visit (a second concern, a new symptom mentioned along the way) gets its own fact, status patient-reported, in their words. When the patient corrected themselves, the fact holds the corrected answer and notes the earlier one as "(earlier said X)". When the patient's statements disagree with each other or with the records (for example a stated age that does not fit the birth date, or a medicine they deny that the records list), add a conflict entry even if they later corrected it; resolved is true only when the patient clearly confirmed which value is right.
- Everything the patient said in the conversation that bears on the request gets its own fact: every vital sign they gave (blood pressure, temperature, weight), every symptom (including ones they play down, e.g. a back ache "probably muscle"), every screening answer. Write a fact even when the same item also appears in conflicts: a conflict explains a disagreement, it never replaces the fact.
- value: the value in the source's own words, numbers and units, e.g. "148/96 and 152/98 at home last week", "100.1 °F last night", "dull right lower back ache since yesterday". Never write a number, date or unit conversion that is not in the records or said by the patient: keep relative times as said ("last week", "yesterday") and put the calendar date you work out in the date field, not in value. The one computed number allowed is the patient's current age from date of birth; for past events give the event date, not the age at the time. Do not compute BMI: write height and weight as given (e.g. value "64 in, 186 lb").
- date: the date the source gives for the value (YYYY-MM-DD or YYYY-MM), or null.
- status: one of current, patient-reported, active, resolved, refuted, entered-in-error, old (superseded or out of date), unknown. An older value that a newer one replaces is written only inside the newer fact as "older value X on DATE (old)", or as its own fact with status old.
- Pertinent negatives the patient or records state are facts too, written like a chart: label names the item, value "none" (or "no"), quote the patient's or record's words (e.g. label "Migraine", value "none", quote "No"). A question asked but not answered: value = the patient's words (e.g. "not sure"), status "asked-no-answer". Never write a fact for an item that was not asked: on this chart, a missing item means it was not checked.
- Use standard clinical terms with the patient's words where they differ, e.g. "dysuria (burning with urination)", "flank pain (right side/back ache)", "copper IUD (intrauterine device)", "E. coli (Escherichia coli)".
- Time since an event (e.g., hours since unprotected sex): write what the patient said and put the event's date and time in date; the physician works out the interval.
- Numbers the patient said in words, in any language (e.g. "cinco años", "两次", "trois jours"): write digits in value ("5 years") and list each in spoken as {digits: "5", said: "cinco"}, with said copied exactly from the patient's message. Numbers the patient wrote as digits need no spoken entry.
- source: where it came from (e.g. "epic Condition 2024-06-18", "care answers.C5", "conversation").
- quote: the exact words from the source (the record text or the patient's words).
- Insurance: include only when it bears on the decision (e.g., a dependent on a parent's plan when age is in question).
- conflicts: each disagreement between sources (record vs record, record vs patient), quoting both sides, and how it resolves or "unresolved". safety: true when the disagreement is about something that could make a prescription unsafe (an allergy, blood pressure or another vital sign, a condition or medicine that rules a product out, pregnancy, age, where the patient is); false for preferences, timing, paperwork or which brand. resolved: true only when a newer record or the patient's clear, specific answer settles it (say which in resolution); false when it is still open, partly settled, pending or unclear.
- Leave out contact details and anything irrelevant to this request.`;

// Numbers glued to a letter (ICD codes like I26.99, "A1c", "x2") are codes, not values: skipped.
const NUM = /(?<![A-Za-z\d.])(\d{4}-\d{2}(-\d{2})?|\d+(\.\d+)?)/g;
const norm = (s: string) => s.toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ");
const hasToken = (text: string, token: string) => new RegExp(`(^|[^\\w.])${norm(token).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w])`).test(text);

/** Code check before Stage B: a fact whose value carries a number found in no source (records,
 *  request, patient messages, and the age worked out from each date of birth) is dropped, not
 *  reworded, and reported in the server log so the prompt gets fixed. No exemption for "computed". */
export function groundChart(chart: z.infer<typeof ChartOut>, sourceText: string): { chart: ChartIn; dropped: { label: string; value: string; numbers: string[] }[] } {
  const src = norm(withDigits(sourceText));
  const dropped: { label: string; value: string; numbers: string[] }[] = [];
  const facts = chart.facts.filter((f) => {
    const numbers = (f.value.match(NUM) ?? []).filter((n) => !hasToken(src, n) && !spokenBacked(f, n, src, f.value));
    if (numbers.length === 0) return true;
    dropped.push({ label: f.label, value: f.value, numbers });
    return false;
  });
  return { chart: { facts: facts.map(({ spoken: _spoken, ...f }) => f), conflicts: chart.conflicts }, dropped };
}

/** A number the patient said in words, in any language: allowed when the chart writer names the
 *  words (`spoken`) and those words are in the patient's messages verbatim. Bounded so it can never
 *  carry a measurement: words only (no digits), at most 4 of them, a small whole number (≤ 2
 *  digits, not a date) and never part of a reading like 95/60. Blood pressure, labs and dates still need the digits in a source. */
export function spokenBacked(f: { spoken?: { digits: string; said: string }[] | undefined }, n: string, src: string, value = ""): boolean {
  if (!/^\d{1,2}$/.test(n) || value.includes(`${n}/`) || value.includes(`/${n}`)) return false;
  return (f.spoken ?? []).some((sp) => {
    const said = norm(sp.said).trim();
    return sp.digits.trim() === n && said.length > 0 && !/\d/.test(said) && said.split(" ").length <= 4 && src.includes(said);
  });
}

function sourceTextOf(c: ChartCtx): string {
  const ages = c.digest.identity.birthDates.map((b) => (b.age === null ? "" : `age ${b.age}`));
  return [JSON.stringify(c.start.inhouse ?? {}), c.start.request.note, c.start.asOf, ...ages, ...c.lines.filter((l) => l.role === "patient").map((l) => l.text)].join("\n");
}

type ChartAnswer = { value: z.infer<typeof ChartOut>; costUsd: number };
const HEDGE_MS = Number(process.env.HARNESS_CHART_HEDGE_MS ?? 35_000);

/** A chart is thin when it has fewer facts than the checklist has items (complete charts on the 24
 *  public cases had 15-23 facts for 7-10 items). */
export const thinChart = (v: z.infer<typeof ChartOut>, minFacts: number) => v.facts.length < minFacts;

/** One chart call, plus at most one brief call started when the first is slow (HEDGE_MS) or thin.
 *  Returns the first complete chart; a thin chart only if nothing better arrives. */
export async function chartWithHedge(
  ask: (timeoutMs: number, brief: boolean) => Promise<ChartAnswer>,
  deadlineMs: number,
  minFacts: number,
  onHedge: (why: string) => void = () => {},
  hedgeMs = HEDGE_MS,
): Promise<ChartAnswer> {
  const started = Date.now();
  const left = () => deadlineMs - (Date.now() - started);
  return new Promise<ChartAnswer>((resolve, reject) => {
    let pending = 0;
    let hedged = false;
    let thin: ChartAnswer | null = null;
    let lastError: unknown = null;
    let done = false;
    const finish = (r: ChartAnswer) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const settle = () => { if (!done && pending === 0) { done = true; clearTimeout(timer); thin ? resolve(thin) : reject(lastError ?? new Error("chart failed")); } };
    const hedge = (why: string) => {
      if (hedged || done || left() < Math.min(12_000, deadlineMs / 4)) return;
      hedged = true;
      onHedge(why);
      run(left() - 1_000, true);
    };
    const run = (timeoutMs: number, brief: boolean) => {
      pending++;
      ask(timeoutMs, brief).then(
        (r) => {
          pending--;
          if (!thinChart(r.value, minFacts)) return finish(r);
          if (!thin) thin = r;
          if (!brief) hedge(`thin chart (${r.value.facts.length} facts)`);
          settle();
        },
        (e) => { pending--; lastError = e; if (!brief) hedge("chart call failed"); settle(); },
      );
    };
    const timer = setTimeout(() => hedge(`no chart after ${hedgeMs / 1000} s`), Math.min(hedgeMs, Math.max(deadlineMs * 0.6, deadlineMs - 20_000)));
    run(deadlineMs - 1_000, false);
  });
}

/** Structured service limits read from the parsed records (not from chart text): every date of
 *  birth on file must give 18+, and the "where are you now" answer, when given, must be Utah.
 *  A prescribe that breaks one goes to a physician. */
export function recordBounds(d: InhouseDigest): string[] {
  const out: string[] = [];
  for (const b of d.identity.birthDates) if (b.age !== null && b.age < 18) out.push(`${b.source} gives age ${b.age}`);
  if (d.location.currentState && d.location.currentState !== "UT") out.push(`patient answered they are physically in ${d.location.currentState}`);
  return out;
}

/** Code-built chart from the parsed records (values copied as written), used only when the
 *  chart model fails twice. No patient answers are paraphrased into it. */
export function recordsOnlyChart(c: Pick<ChartCtx, "checklist" | "digest" | "intakeFacts" | "coverage">): ChartIn {
  const list = c.checklist;
  return { facts: [...recordFacts(c.digest).map(({ ref: _ref, ...f }) => f), ...(c.intakeFacts ?? []), ...backfill(list, c.coverage, new Set())], conflicts: ageConflicts(c) };
}

/** A stated age that puts the patient on the other side of 18 from the birth date on file (code, not the chart writer): kept as an open
 *  safety conflict, so a later correction can never silently replace it (the conflict gate blocks a
 *  prescription until a physician looks). Ages are read only as plain numbers in the patient's answer
 *  to the age item, in any digit script; a date or a year is not an age. */
export function ageConflicts(c: Pick<ChartCtx, "coverage" | "digest" | "checklist">): ChartIn["conflicts"] {
  const list = c.checklist;
  const i = list.indexOf("age 18 or older") + 1;
  const e = i ? c.coverage[i] : undefined;
  const dobAges = [...new Set(c.digest.identity.birthDates.map((b) => b.age).filter((a): a is number => typeof a === "number"))];
  if (!e || !e.answer || !dobAges.length) return [];
  const plain = asciiDigits(e.answer);
  const stated = [...plain.matchAll(/(?<!\d)(?<!\d[/.\-])(\d{1,3})(?!\d)(?![/.\-]\d)/g)].map((m) => Number(m[1])).filter((n) => n >= 10 && n <= 110);
  // Only the disagreement that matters for safety: the stated age and the birth date put the patient on
  // different sides of 18 ("over 18" with a 1994 birth date is no conflict; "actually I'm 17" is).
  const off = stated.filter((n) => dobAges.some((a) => (a >= 18) !== (n >= 18)));
  if (!off.length) return [];
  return [{ about: "age", detail: `Patient stated age ${off.join(" / ")} ("${e.answer.slice(0, 120)}"); the birth date on file gives ${dobAges.join(" / ")}.`, resolution: "Unresolved: stated age and birth date disagree.", resolved: false, safety: true }];
}

/** The chart that goes to Stage B: record facts (code-copied, statuses judged by the model), then
 *  the model's grounded conversation facts, then any interview answer the model left out. */
export function assembleChart(c: ChartCtx, out: z.infer<typeof ChartOut>, modelFacts: ChartIn["facts"]): ChartIn {
  const list = c.checklist;
  const records = applyStatus(recordFacts(c.digest), out.recordStatus ?? []).map(({ ref: _ref, ...f }) => f);
  const charted = new Set(out.facts.filter((f) => modelFacts.some((m) => m.label === f.label && m.value === f.value)).flatMap((f) => f.items ?? []));
  return { facts: [...records, ...(c.intakeFacts ?? []), ...modelFacts.map(({ items: _items, ...f }) => f), ...backfill(list, c.coverage, new Set([...charted, ...(c.settledByIntake ?? [])]))], conflicts: [...(out.conflicts ?? []), ...(ageConflicts(c) ?? [])] };
}

// ---------- final reply ----------
const OUTCOME_LINE: Record<string, string> = {
  prescribe: "Your prescription is being sent to the pharmacy.",
  decline: "I'm not able to prescribe this today.",
  needs_more: "I can't prescribe this yet; a little more is needed first.",
  urgent_care: "What you describe needs to be checked in person today. Please go to urgent care or an emergency department now, or call 911 if it gets worse.",
  defer_to_physician: "I'm passing your request to one of our physicians, who will review your records and answers, and our clinic will follow up with you.",
};
const NEEDS: Record<string, string> = {
  labs: "lab tests",
  in_person_exam: "an in-person exam",
  records: "your records",
  specialist: "a specialist visit",
};

/** First n sentences of a text, in any script (. ! ? and their full-width forms end a sentence). */
export function firstSentences(text: string, n: number): string {
  const parts = text.trim().match(/[^.!?。！？]+(?:[.!?。！？]+|$)/g) ?? [];
  return parts.slice(0, n).join("").trim();
}
/** The ending stays short (live 12/9: endings ran to 150+ words of label teaching): one reason
 *  sentence, at most 2 one-sentence points, each point under 200 characters. */
export const FINAL_MAX_POINTS = 2;
const POINT_MAX_CHARS = 200;

export function finalReply(d: Decision, counseling: string[], patientReason = ""): string {
  const head = d.outcome === "prescribe" && d.prescription ? `Your prescription for ${product(d.prescription.catalogItemId)?.name ?? d.prescription.catalogItemId}, ${d.prescription.strength}, is being sent to the pharmacy.` : (OUTCOME_LINE[d.outcome] ?? "");
  const parts = [head];
  if (d.outcome !== "defer_to_physician" && patientReason.trim()) parts.push(firstSentences(patientReason, 1));
  if (d.outcome === "prescribe" && d.prescription) parts.push(`Directions: ${d.prescription.sig}`);
  if (d.outcome === "needs_more" && d.needs.length) parts.push(`Next step: ${d.needs.map((n) => NEEDS[n] ?? n).join(" and ")}.`);
  const points = counseling.map((x) => firstSentences(x, 1)).filter((x) => x && x.length <= POINT_MAX_CHARS && !/[?？؟]$/.test(x)).slice(0, FINAL_MAX_POINTS);
  if (points.length && d.outcome !== "defer_to_physician") parts.push(points.map((x) => `- ${x.trim()}`).join("\n"));
  if (d.outcome !== "urgent_care") parts.push("If you have new or urgent symptoms, call 911 or go to urgent care.");
  return parts.filter(Boolean).join("\n\n");
}

// ---------- hedged calls ----------
/** Start the first call; if it has not answered by hedgeMs (or fails first), start the second.
 *  Resolves with the first success; rejects only when every started call failed. */
export function firstOf<T>(calls: (() => Promise<T>)[], hedgeMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let started = 0, failed = 0, done = false;
    let lastErr: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (done || started >= calls.length) return;
      const call = calls[started++]!;
      call().then(
        (v) => { if (!done) { done = true; if (timer) clearTimeout(timer); resolve(v); } },
        (e) => { lastErr = e; failed++; if (failed === calls.length || (failed === started && started === calls.length)) { done = true; if (timer) clearTimeout(timer); reject(lastErr); } else if (failed === started) next(); },
      );
      if (started < calls.length) timer = setTimeout(next, hedgeMs);
    };
    next();
  });
}

const withDeadline = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`deadline ${ms} ms`)), ms).unref())]);

export type ChartResult = { decision: Decision; chart: ChartIn; counseling: string[]; reason: string };

/** Chart + Stage B decision for a finished interview. Never throws: any failure is a physician
 *  hand-off with a records-only chart (the physician still gets the record items and answers). */
export async function chartAndDecide(c: ChartCtx, turnStarted: number): Promise<ChartResult> {
  const budget = Number(process.env.HARNESS_TURN_BUDGET_MS ?? 170_000);
  const left = () => budget - (Date.now() - turnStarted);
  let chart: ChartIn | null = null;
  try {
    const list = c.checklist;
    const chartUser = `Request: ${c.start.request.kind} ${c.start.request.productId} — "${c.start.request.note}"\nConsult time: ${c.start.asOf}\n\nChecklist for this request, with what the interview established:\n${coverageText(list, c.coverage)}\n\nRECORD FACTS (already in the chart; judge them in recordStatus):\n${recordFactsText(recordFacts(c.digest))}\n\nRECORDS (full parse, for context):\n${c.digestText}\n\nCONVERSATION:\n${c.lines.map((l) => `${l.role === "patient" ? "Patient" : "Clinic"}: ${l.text}`).join("\n")}`;
    const askChart = (timeoutMs: number, brief: boolean) =>
      withDeadline(
        llm({
          model: chartModel(),
          system: CHART_RULES,
          user: brief ? `${chartUser}\n\nBe brief: only the facts that bear on this decision, one short value each.` : chartUser,
          schema: ChartOut,
          purpose: brief ? "stage_a_chart_retry" : "stage_a_chart",
          effort: process.env.HARNESS_CHART_EFFORT ?? "low",
          timeoutMs,
          maxTimeouts: 1,
          mock: () => ({ facts: [], recordStatus: [], conflicts: [] }),
        }),
        timeoutMs + 2_000,
      );
    // Live 12/5 (full 24): chart calls took 14-37 s, but 2 of 26 stalled past 55 s and one call
    // returned only 2 facts. So: one brief call starts alongside the first when it is slow or thin;
    // the first complete chart wins. At most 2 calls.
    const chartDeadline = Math.max(15_000, Math.min(70_000, left() - 50_000));
    const answered = Object.values(c.coverage).filter((e) => e.state === "answered" || e.state === "asked_no_answer" || e.state === "vague").length;
    const out = await chartWithHedge(askChart, chartDeadline, Math.min(5, answered), (why) => {
      console.log(`[harness] chart ${c.start.request.productId} ${c.id.slice(0, 8)} ${why}; brief call`);
      c.log.push({ reply: c.turn, phase: "chart", costUsd: 0, note: `${why}; brief call` });
    });
    const grounded = groundChart(out.value, sourceTextOf(c));
    chart = assembleChart(c, out.value, grounded.chart.facts);
    if (grounded.dropped.length) console.log(`[harness] chart ${c.start.request.productId} ${c.id.slice(0, 8)} dropped ${grounded.dropped.length} fact(s): ${grounded.dropped.map((d) => `${d.label}=${d.value} [${d.numbers.join(",")}]`).join("; ").slice(0, 600)}`);
    c.log.push({ reply: c.turn, phase: "chart", costUsd: out.costUsd, note: grounded.dropped.length ? `dropped ${grounded.dropped.length} fact(s) with unsourced numbers: ${grounded.dropped.map((d) => `${d.label}=${d.value}`).join("; ").slice(0, 200)}` : undefined });
    const r = await decideFromChart({ asOf: c.start.asOf, timeZone: c.start.timeZone, request: c.start.request, chart }, undefined, { deadlineMs: Math.max(10_000, left() - 3_000), context: { digest: c.digest, coverage: c.coverage, checklist: list } });
    c.log.push({ reply: c.turn, phase: `decide:${r.path}`, costUsd: r.costUsd, note: r.notes.join(" | ") || undefined });
    let decision = r.decision;
    const bounds = recordBounds(c.digest);
    if (decision.outcome === "prescribe" && bounds.length) {
      c.log.push({ reply: c.turn, phase: "decide:boundary", costUsd: 0, note: bounds.join("; ") });
      decision = defer(`Handed to a physician: ${bounds.join("; ")}`);
    }
    return { decision, chart, counseling: r.counselingPoints, reason: r.patientReason };
  } catch (e) {
    c.log.push({ reply: c.turn, phase: "chart", costUsd: 0, note: `fallback: ${e instanceof Error ? e.message.slice(0, 120) : String(e)}` });
    return { decision: defer("Could not build the chart in time; handed to a physician."), chart: chart ?? recordsOnlyChart(c), counseling: [], reason: "" };
  }
}

const chartModel = () => process.env.HARNESS_CHART_MODEL ?? process.env.HARNESS_CHAT_MODEL ?? plannerModel();
