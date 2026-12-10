// The consult agent (round 5). The MODEL runs the consult: on each patient message it picks tools,
// reads their results and decides when to reply, search again, load a protocol or submit a decision.
// The harness supplies five tools, a curated context and guardrails that can refuse an action:
//
//   update_chart     the chart is the one state (src/agent/state.ts); typed fields + patient's words
//   search_records   exact records search; callable again with what the model just learned
//   load_protocol    the product protocol as a skill file (src/agent/skills.ts, harness/skills/)
//   reply            the next message; goes through the reply check and the label claim check
//   submit_decision  independent reviewer + rules engine + pre-checks (src/agent/review.ts)
//
// Guardrails that do not depend on the path the model takes: the safety screen on every patient
// message (src/agent/screen.ts); records only with consent and an exact match; a prescription only
// when the reviewer agrees and no code check blocks it; the Utah disclosures; a step limit per
// message (a runaway stop, not a turn budget). Every failure fails closed to a physician.
//
// Why five tools: each one is a real action with its own check, so a wrong call is refused with a
// message that says how to fix it, and the prompt that documents them stays short. See DESIGN.md §0.
import { z } from "zod";
import { type Decision, defer, Need, Outcome, type TurnOut } from "../contract.ts";
import { product } from "../catalog.ts";
import { cleanRecords, digestInhouseRecords, type InhouseDigest, latestValidBp, renderDigest, type Withheld } from "../inhouse/records.ts";
import { type Pulled, toInhouseRecords } from "../intake/assemble.ts";
import { newFront, pullAll } from "../intake/front.ts";
import { cleanPhone, cleanZip } from "../intake/identity.ts";
import { lookup, type RecordsConfig } from "../intake/records-client.ts";
import { llm } from "../llm.ts";
import { flagOn } from "../rules.ts";
import type { ChartIn } from "../stageb/decide.ts";
import { finalReply, firstOf, type LogEntry } from "../stagea/chart.ts";
import { replyLimit, hasDisclosure, violations } from "../core/check.ts";
import { DISCLOSURE, FEEDBACK_LINE, FIRST_FALLBACK, HANDOFF, OUT_OF_STATE, URGENT, URGENT_UNCLEAR } from "../core/copy.ts";
import { translateLikeText, translateText } from "../core/translate.ts";
import { chartFromState, hardStop, type ReviewFn, review } from "./review.ts";
import { screen as defaultScreen, type ScreenIn, type ScreenOut } from "./screen.ts";
import { loadSkill, mustKnow, offered, skillIndex } from "./skills.ts";
import { catchAllQuestion, isChangeItem } from "../stagea/checklist.ts";
import { FACTS, factKeysFor, factValue, typedRulesMode } from "./typed-rules.ts";
import { agentModel, traceMeta } from "./trace-meta.ts";
import { patientAsk, typedAsk, type AgentState, ageOn, checklistOf, cleanBirthDate, effectiveBp, type ExitReason, newState, rankNeeds, rankOf, renderState, stillNeeded, typedMissing } from "./state.ts";

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;
export type Line = { role: "patient" | "assistant"; text: string };
export const Start = z.object({ asOf: z.string(), timeZone: z.string(), patient: z.object({ name: z.string(), state: z.string() }), opening: z.string() });
export type Start = z.infer<typeof Start>;
/** Round 2 / arena callers send the request and the records themselves (no identity, no search). */
export type Inline = { request: { kind: "new" | "refill"; productId: string; note: string }; inhouse: Json };

export type Session = {
  id: string;
  start: Start;
  lines: Line[];
  state: AgentState;
  inline: Inline | null;
  records: Pulled | null;
  decided: Decision | null;
  chart: ChartIn | null;
  /** Why the consult ended (set with the decision). */
  exit?: ExitReason;
  log: LogEntry[];
  openedAt: number;
};

/** Steps (model calls) per patient message before the harness stops a runaway loop. */
export const MAX_STEPS = Number(process.env.HARNESS_AGENT_MAX_STEPS ?? 6);
const TURN_SOFT_MS = Number(process.env.HARNESS_TURN_SOFT_MS ?? 45_000);
/** Past this, no new agent step starts. The turn ends with a code-written question for what is
 *  still open (or a physician hand-off when nothing is left to ask): never a hang. A decision
 *  already under review keeps its full reviewer budget (REVIEW_MS): squeezing the reviewer only
 *  turns slow answers into timeouts. Limits are runaway stops sized from measured steps: a step
 *  that records many answers on a hard case thinks 4-5k tokens, about 60 s. */
const TURN_HARD_MS = Number(process.env.HARNESS_TURN_HARD_MS ?? 90_000);
const REVIEW_MS = Number(process.env.HARNESS_REVIEW_DEADLINE_MS ?? 80_000);
const CLAIM_CHECK_MS = Number(process.env.HARNESS_CLAIM_CHECK_MS ?? 20_000);
/** Searches per consult. */
export const MAX_SEARCHES = 4;
/** Patient messages before the consult goes to a physician no matter what (runaway stop only). */
export const MAX_MESSAGES = Number(process.env.HARNESS_MAX_PATIENT_MESSAGES ?? 20);

// ---------- the tools (JSON tool calls; every field present, unused ones null) ----------
const Identity = z.object({ given: z.string().nullable(), family: z.string().nullable(), birth_date: z.string().nullable(), phone: z.string().nullable(), zip: z.string().nullable(), other_last_names: z.array(z.string()) });
export const ChartUpdate = z.object({
  language: z.string().nullable(),
  identity: Identity.nullable(),
  consent: z.enum(["yes", "no"]).nullable(),
  in_utah: z.object({ value: z.enum(["yes", "no", "unclear"]), quote: z.string() }).nullable(),
  stated_age: z.object({ value: z.number(), quote: z.string() }).nullable(),
  blood_pressure: z.object({ systolic: z.number(), diastolic: z.number(), measured_on: z.string(), quote: z.string() }).nullable(),
  request: z.object({ product_id: z.string(), kind: z.enum(["new", "refill"]), quote: z.string(), named_by_patient: z.boolean() }).nullable(),
  pregnant: z.enum(["yes", "no", "unclear"]).nullable().default(null),
  breastfeeding: z.enum(["yes", "no", "unclear"]).nullable().default(null),
  allergies: z.array(z.string()).nullable().default(null),
  recency: z.object({ value: z.enum(["none", "yes"]), detail: z.string(), quote: z.string() }).nullish(),
  answers: z.array(z.object({ item: z.string(), answer: z.string(), quote: z.string(), source: z.enum(["patient", "records"]) })),
  facts: z.array(z.object({ key: z.string(), value: z.string(), quote: z.string(), source: z.enum(["patient", "records"]) })).nullish(),
  concerns: z.array(z.string()),
  wants_human: z.boolean().nullable(),
  emergency: z.object({ what: z.string(), quote: z.string() }).nullable(),
});
export type ChartUpdate = z.infer<typeof ChartUpdate>;
export const TOOLS = ["update_chart", "search_records", "load_protocol", "reply", "submit_decision"] as const;
export const ToolCall = z.object({
  tool: z.enum(TOOLS),
  chart: ChartUpdate.nullable(),
  search: Identity.nullable(),
  protocol: z.object({ product_id: z.string(), kind: z.enum(["new", "refill"]) }).nullable(),
  reply: z.object({ text: z.string() }).nullable(),
  decision: z.object({ outcome: Outcome, product_id: z.string().nullable(), needs: z.array(Need), rationale: z.string() }).nullable(),
});
export type ToolCall = z.infer<typeof ToolCall>;
export const Step = z.object({ thought: z.string(), calls: z.array(ToolCall) });
export type Step = z.infer<typeof Step>;

export const SYSTEM = `You are the AI assistant of a Utah telehealth clinic (part of Utah's temporary AI pilot). You run the consult yourself: talk with the patient, find their records, load the protocol for what they need, keep the chart current, and decide when you know enough. Code supplies the tools and enforces safety limits, and a separate AI reviewer checks every decision from the chart. No doctor reads this chat or reviews its decisions unless you hand the consult to one or the patient asks for one: if asked, say exactly that, plainly.

Each step, answer with a short thought and one or more tool calls; they run in order. Your turn ends when you call reply or submit_decision. Fill only the field of the tool you call; set the others to null. Most turns need ONE step: update_chart with everything the latest message told you, then reply (or submit_decision) in the SAME step. Never take a step that only updates the chart. Take a second step only when you need a tool's result first (search_records, load_protocol).

TOOLS
- update_chart(chart): record what you learned, as structured fields, with the patient's own words in quote (copied exactly from their message, in their language: code checks the quote is really there and does not record an answer without it). Record answers before you reply. Fields: language (ISO 639-1 code of the patient's messages); identity (legal given and family name, birth_date as YYYY-MM-DD, mobile phone, ZIP, other last names ever used; null fields keep what is on the chart); consent ("yes" or "no" to reading their medical records; "yes, but why?" is yes); in_utah ("yes" = physically in Utah right now, "no" = somewhere else right now, "unclear"); stated_age (only an age the patient states as a number); blood_pressure (the latest reading the patient gives: systolic and diastolic numbers, measured_on as YYYY-MM-DD worked out from what they say, such as "18 days ago", or "" when they cannot say when); pregnant and breastfeeding ("yes", "no" or "unclear": set them whenever the patient or the records answer it, in any language); allergies (the drugs the patient says they are allergic to, generic names in English, [] when they say none); recency (the answer to the "since the most recent lab result" item when STILL NEEDED lists it: value "none" or "yes", detail = what happened, quote); request (product_id from the PROTOCOLS list, new or refill; named_by_patient true only when the patient asked for that product or kind of product, false when you chose it from their symptoms; when the story points to another protocol, set request to it); facts (keys listed under FACTS TO TYPE: value "yes", "no", "unclear" or a plain number; quote = the patient's words, or source "records"; type "no" only when it was actually said); answers (item = the exact wording of a "Must know" line of the loaded protocol; answer in plain words; source "patient", or "records" for what the RECORDS show); concerns (other problems raised); wants_human (the patient asks for a human doctor); emergency.
- search_records(search): exact search of the hospital and clinic records; you see the result in your next step before anything is sent. Needs consent "yes" on the chart and legal first and last name, birth date, and phone or ZIP. If nothing or several records match, the result says what to check; you may search again with corrected or extra details (another last name, an earlier ZIP, both phone and ZIP).
- load_protocol(protocol): the product's protocol: what must be known, how it is decided, red flags, catalog options. Load it as soon as you know what the patient needs.
- reply(reply): your next message to the patient, at most ${replyLimit(false)} characters (${replyLimit(true)} for the first message); a longer one is not sent. Ends the turn.
- submit_decision(decision): prescribe | decline | needs_more | urgent_care | defer_to_physician, with product_id, needs (for needs_more: labs, in_person_exam, records, specialist) and a short rationale. Code checks it and the reviewer decides blind from the chart; if they disagree you get the reason back. Ends the consult when accepted.

HOW TO RUN THE CONSULT
1. First message: one warm sentence, then ask for full legal name, date of birth, mobile phone or ZIP, and permission to check their medical records, together in one message. Do it in one step: update_chart, load_protocol if the need is already clear, and reply.
2. Search as soon as identity and consent are in. If no record matches, check the details with the patient once and search again; then continue without records.
3. Work out what the patient needs and load that protocol. If no protocol fits, or they ask for something the clinic does not offer, submit defer_to_physician (if nothing is urgent).
4. Ask what STILL NEEDED lists, most important first (red flags and safety items, then being physically in Utah, then the rest), two or three related things per message in plain words. Never ask what is ALREADY KNOWN; read the records first and only confirm what they cannot settle. A correction replaces the earlier answer. Patients answer loosely: "no fever or back pain" to a question about fever, chills, pain, nausea or vomiting means none of those unless they say otherwise; record it as answered. Never ask the same thing a third time: if two tries got no usable answer, record what you have (answer "not answered") and move on.
5. Records you could not get are not a reason to ask more: ask only what the protocol lists. Decide as soon as the decision is clear: an emergency → urgent_care now; not in Utah → decline; the patient wants a human → defer_to_physician; STILL NEEDED empty → submit. If the patient grows impatient, ask only what the decision depends on.

STYLE: write in the patient's language; short, warm, plain; no lists; never name a medicine the patient did not name; never promise a prescription; at most one short sympathy phrase in the whole consult; never mention tools, the chart, protocols or the reviewer. When the patient asks a question (why you need something, who reads this chat, whether something is safe for them), answer it first in one plain sentence, then go on with your next question: no doctor reads this chat or its decisions unless they ask for one or you hand it off (say it as a fact; never ask them to choose between you and a doctor or offer one again; wants_human is only for a patient who asks for a human in their own words), and a reason for a question is a plain safety reason without numbers or drug facts.`;

// ---------- seams (live by default; tests and the simulator replace them) ----------
export type StepFn = (system: string, user: string, opts?: { endings?: readonly Outcome[] }) => Promise<{ value: Step; costUsd: number; usage?: { input: number; cachedInput: number; output: number; thinking: number } }>;
export type ScreenFn = (input: ScreenIn) => Promise<{ out: ScreenOut; costUsd: number }>;
export type Deps = {
  cfg: RecordsConfig | null;
  step?: StepFn;
  screen?: ScreenFn;
  review?: ReviewFn;
  translate?: (text: string, lang: string) => Promise<string>;
  translateLike?: (text: string, sample: string) => Promise<string>;
  claimCheck?: (reply: string, productId: string) => Promise<string>;
  /** Does what the patient wrote support this typed value? (model check; see checkTyped) */
  support?: SupportFn;
  now?: () => string;
};

export type SupportFn = (input: { field: "pregnant" | "breastfeeding" | "allergies" | "wants_human"; value: string; conversation: string }) => Promise<{ verdict: "supported" | "contradicted" | "unclear"; costUsd: number }>;
const SUPPORT_MS = Number(process.env.HARNESS_SUPPORT_MS ?? 8_000);
const SUPPORT_SYSTEM = `You check one entry an assistant wants to write on a medical chart against what the patient actually wrote. The conversation is given; lines marked Assistant are only context for what was asked. The patient may write in any language. Judge only the patient's own words (a short answer such as "no" counts when the assistant's question just before it makes its meaning plain; a later message of the patient corrects an earlier one).
Answer supported when the patient's words clearly state the entry as it would hold NOW. Answer contradicted when their words state the opposite. Answer unclear in every other case: they did not say, they were unsure, they spoke of the past or the future only, or the words can be read both ways. An ordinary hedge about their own knowledge on a plain answer ("none that I know of") is still that answer; real doubt ("I might be", "not sure") is unclear.
For pregnant = no: a negative home test or a belief ("I don't think so") alone is unclear unless their words also give the timing that makes it reliable (the last period came on time and is not overdue, and no unprotected sex or condom failure since). For pregnant or breastfeeding = no the entry is supported without a direct statement when the patient's own words make it impossible (they say they are male, have had a hysterectomy or sterilization, or are past menopause), and pregnant = no is supported when they say their last period came on time and they have an IUD or implant in place or a negative test done at a clinic since that period; it is also supported without the words "not pregnant" when their own dated answers show it: the last period came on time and the next is not yet due, and no unprotected sex or condom failure before the one they are now asking emergency contraception for, or none at all since that period started.
For drug allergies the entry is the full list: it is supported only when the patient stated exactly these allergies (an empty list means they said they have none).
For "the patient asks for a human": supported only when the patient's own words ask to talk to, or be handed over to, a doctor, a clinician or another person. Asking whether, when or how soon a doctor reviews or reads the chat or the request, without asking to be handed over, is unclear.`;
const SupportOut = z.object({ verdict: z.enum(["supported", "contradicted", "unclear"]) });
export const defaultSupport: SupportFn =async (i) => {
  const r = await llm({ model: process.env.HARNESS_SUPPORT_MODEL ?? "openai/gpt-6.2-sol", system: SUPPORT_SYSTEM, user: `CONVERSATION:\n${i.conversation}\n\nENTRY TO CHECK: ${i.field === "allergies" ? `drug allergies the patient stated = ${i.value}` : i.field === "wants_human" ? "the patient asks for a human (to talk to, or be handed over to, a doctor or another person instead of going on with the assistant)" : `${i.field} now = ${i.value}`}`, schema: SupportOut, mock: () => ({ verdict: "supported" as const }), purpose: "typed_value_check", effort: "low", timeoutMs: SUPPORT_MS, maxTimeouts: 1 });
  return { verdict: r.value.verdict, costUsd: r.costUsd };
};

/** QUOTE_POLARITY_CHECK (default on): before pregnancy, breastfeeding or the allergy list is written
 *  to the chart, a second model reads the patient's own words and says whether they support the
 *  value. Contradicted, unclear, or no answer in time: the value is not recorded and the agent is
 *  told to re-read or ask (a prescription stays blocked while a typed value is missing). No code
 *  reads the patient's words here. Only new or changed values are checked. */
async function checkTyped(c: Ctx, u: ChartUpdate): Promise<{ chart: ChartUpdate; said: string[] }> {
  if (!flagOn("QUOTE_POLARITY_CHECK")) return { chart: u, said: [] };
  const st = c.s.state;
  const todo: { field: "pregnant" | "breastfeeding" | "allergies" | "wants_human"; value: string }[] = [];
  if ((u.pregnant === "yes" || u.pregnant === "no") && u.pregnant !== st.pregnant) todo.push({ field: "pregnant", value: u.pregnant });
  if ((u.breastfeeding === "yes" || u.breastfeeding === "no") && u.breastfeeding !== st.breastfeeding) todo.push({ field: "breastfeeding", value: u.breastfeeding });
  if (u.allergies && JSON.stringify(u.allergies) !== JSON.stringify(st.allergies)) todo.push({ field: "allergies", value: u.allergies.length ? JSON.stringify(u.allergies) : "[] (none)" });
  // A wish for a human ends the consult in a hand-off, so the patient's words must ask for one. A
  // question about a doctor's review is not that wish (blind runs: "can a doctor look at this
  // today?" on a finished renewal became a hand-off): the agent answers it in its reply and the
  // consult goes on. The check runs on every patient message the wish is typed for, and there is no
  // count after which an unchecked wish is honored; a message already found to hold no such request
  // is not checked again. If the check gives no answer, the wish is honored (a patient can always
  // reach a physician).
  const humanAlreadyChecked = !!u.wants_human && !st.wantsHuman && st.humanAskTurn === st.turn;
  if (u.wants_human && !st.wantsHuman && !humanAlreadyChecked) todo.push({ field: "wants_human", value: "yes" });
  if (humanAlreadyChecked) return checkTypedRest(c, { ...u, wants_human: null }, todo, ["wants_human not recorded: the patient's latest message was already checked and does not ask to be handed over. Answer their question in your reply and go on with the consult."]);
  return checkTypedRest(c, u, todo, []);
}
async function checkTypedRest(c: Ctx, u: ChartUpdate, todo: { field: "pregnant" | "breastfeeding" | "allergies" | "wants_human"; value: string }[], saidBefore: string[]): Promise<{ chart: ChartUpdate; said: string[] }> {
  const st = c.s.state;
  if (!todo.length) return { chart: u, said: saidBefore };
  const onRecord = (st.record?.allergies ?? []).map((a) => a.toLowerCase());
  const conversation = c.s.lines.slice(-12).map((l) => `${l.role === "patient" ? "Patient" : "Assistant"}: ${l.text}`).join("\n");
  const chart = { ...u };
  const said: string[] = [...saidBefore];
  await Promise.all(todo.map(async (t) => {
    let verdict: "supported" | "contradicted" | "unclear" | "failed";
    try {
      const r = await Promise.race([(c.deps.support ?? defaultSupport)({ ...t, conversation }), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("over time")), SUPPORT_MS + 1_000).unref?.())]);
      verdict = r.verdict; c.cost += r.costUsd;
    } catch { verdict = "failed"; }
    c.turnNotes.push(`typed value check: ${t.field}=${t.value} ${verdict}`);
    if (verdict === "supported") return;
    if (t.field === "wants_human") {
      if (verdict === "failed") return;
      chart.wants_human = null;
      st.humanAsks++;
      st.humanAskTurn = st.turn;
      said.push("wants_human not recorded: the patient asked about a doctor, but their words do not ask to be handed over. Answer them plainly in your reply (no doctor reads this chat unless they ask for one; say what you can finish for them now) and go on with the consult. If a later message of theirs asks for a doctor or a person, set wants_human then.");
      return;
    }
    (chart as Record<string, unknown>)[t.field] = null;
    // Allergies copied from the records are not an error and nothing is refused: they are record
    // facts, already counted by code. The typed field stays open for what the patient says, so the
    // note is plain information (it is not worded as a refusal and is not counted as one).
    if (t.field === "allergies" && verdict !== "failed" && u.allergies?.length && u.allergies.every((a) => onRecord.some((r) => r.includes(a.trim().toLowerCase()) || a.trim().toLowerCase().includes(r)))) {
      c.turnNotes.push("allergies typed from the records: already counted as record facts, no refusal");
      said.push(`allergies: the ones on record (${(st.record?.allergies ?? []).join(", ")}) are already counted by code, so there is nothing to copy. Before a prescription the patient's own answer is still needed: ask about drug allergies together with your next questions, then type what they say ([] if they say none).`);
      return;
    }
    said.push(verdict === "failed"
      ? `${t.field} not recorded: the check of the patient's words did not answer in time. Send the same value once more.`
      : `${t.field} not recorded: a check of the patient's own words found they ${verdict === "contradicted" ? "say the opposite of" : "do not clearly state"} "${t.value}". ${t.field === "pregnant" && verdict === "unclear" ? `If you have not yet asked for the dates, ask once now, with a short reason: the first day of the last period and whether the next one is late, when any test was taken, and any unprotected sex or condom failure since. If you already asked and the dates do not settle it, ask about a pregnancy test (date and result) if you have not, go on with the other open questions, and only then record pregnant: "unclear" and submit needs_more (labs: a pregnancy test); do not hand off for this alone.` : "Read their messages again; if they have not said it plainly, ask them."}`);
  }));
  return { chart, said };
}

const mockStep = (): Step => ({ thought: "offline", calls: [{ tool: "reply", chart: null, search: null, protocol: null, reply: { text: FIRST_FALLBACK }, decision: null }] });
/** The answer format of one step, with only the endings that are open now in the outcome list (see
 *  openEndings). One schema object per distinct list, so the provider sees a handful of formats. */
const stepSchemas = new Map<string, typeof Step>();
export function stepSchema(endings?: readonly Outcome[]): typeof Step {
  if (!endings || endings.length === Outcome.options.length) return Step;
  const key = [...endings].sort().join(",");
  let sch = stepSchemas.get(key);
  if (!sch) {
    const decision = z.object({ outcome: z.enum(endings as [Outcome, ...Outcome[]]), product_id: z.string().nullable(), needs: z.array(Need), rationale: z.string() }).nullable();
    sch = z.object({ thought: z.string(), calls: z.array(ToolCall.extend({ decision })) }) as unknown as typeof Step;
    stepSchemas.set(key, sch);
  }
  return sch;
}
const oneStep: StepFn = (system, user, opts) =>
  llm({ model: agentModel(), system, user, schema: stepSchema(opts?.endings), mock: mockStep, purpose: "agent_step", effort: process.env.HARNESS_AGENT_EFFORT ?? "low", timeoutMs: Number(process.env.HARNESS_AGENT_TIMEOUT_MS ?? 90_000), maxTimeouts: 1, maxTokens: AGENT_MAX_TOKENS });
/** Output cap for one agent step, thinking included: a normal step uses 1-4k; a step past the cap is
 *  a runaway (it errors at once and the hedged twin or the fail-closed path takes over). */
const AGENT_MAX_TOKENS = Number(process.env.HARNESS_AGENT_MAX_TOKENS ?? 8_000);
/** Live 12/9: some Gemini calls hang to the timeout while most answer in 5-15 s, per call, not per
 *  input. So a second identical call (same model, same effort: quality stays constant) starts if the
 *  first has not answered in HEDGE ms; the first answer wins. */
export const defaultStep: StepFn = (system, user, opts) => firstOf([() => oneStep(system, user, opts), () => oneStep(system, user, opts)], Number(process.env.HARNESS_AGENT_HEDGE_MS ?? 30_000));

export function openSession(id: string, start: Start, inline: Inline | null = null): Session {
  const state = newState();
  if (inline) {
    state.request = { productId: inline.request.productId, kind: inline.request.kind, quote: inline.request.note || start.opening, switches: 0, from: "patient" };
    state.consent = "yes";
    state.search.status = "found";
  }
  const s: Session = { id, start, lines: [], state, inline, records: null, decided: null, chart: null, log: [], openedAt: Date.now() };
  if (inline) loadRecordFacts(s);
  return s;
}

// ---------- records ----------
const foundOf = (f: Awaited<ReturnType<typeof lookup>>) => ({ epic: f.epic.map((e) => ({ id: e.id, resource: e.resource })), inhouse: f.inhouse.map((e) => e.patientId) });
/** The records of this consult, cleaned once where they are loaded (cleanRecords): every reader on
 *  this path (the agent's RECORDS text, the typed record facts, the reviewer's chart, the pre-checks,
 *  the rules engine) takes them from here, so a row the record marks as entered in error, refuted,
 *  cancelled or not final, or one about another patient, reaches none of them.
 *  RECORDS_VOID_FILTER=off: the records as delivered. */
function loaded(s: Session): { inhouse: Json; withheld: Withheld[] } | null {
  let raw: Json | null = null;
  if (s.inline) raw = s.inline.inhouse;
  else if (s.records) {
    const st = s.state;
    const p = st.request ? product(st.request.productId) : undefined;
    raw = toInhouseRecords(s.records, { asOf: s.start.asOf, productId: p?.id ?? null, productName: p?.name ?? null, kind: st.request?.kind ?? "new", legalFirstName: st.identity.given ?? s.start.patient.name, legalLastName: st.identity.family ?? "", dateOfBirth: st.identity.birthDate ?? "", state: s.start.patient.state });
  }
  if (!raw) return null;
  if (!flagOn("RECORDS_VOID_FILTER")) return { inhouse: raw, withheld: [] };
  const c = cleanRecords(raw);
  return { inhouse: c.records as Json, withheld: c.withheld };
}
const inhouseOf = (s: Session): Json | null => loaded(s)?.inhouse ?? null;
function digestOf(s: Session): InhouseDigest | null {
  const l = loaded(s);
  return l ? { ...digestInhouseRecords(l.inhouse, s.start.asOf), withheld: l.withheld } : null;
}
const recordsNote = (s: Session): string =>
  s.inline ? "records provided with the request" : s.state.consent === "no" ? "patient declined the records check; decided on the conversation" : s.state.search.status === "found" ? "records found by exact match and read with consent" : s.state.search.status === "none" ? "no records search was run" : `no usable records (${s.state.search.status}); decided on the conversation`;

/** Find the patient again with the identity that matched before, and read the records (stateless callers). */
/**
 * RECORD FACTS: the typed values code reads from the cleaned records, set whenever records are
 * loaded and cleared when they are set aside. Blood pressure: the newest valid reading on file
 * (structured fields, status final, from the last 12 months), so the patient is asked for one only
 * when the records hold none. Allergies: the entries on file. Results that are not final: their
 * name and date. The model cannot write these; effective() (state.ts) merges them with what the
 * patient says.
 */
export function loadRecordFacts(s: Session): void {
  const st = s.state, l = loaded(s);
  if (st.bp?.source === "records") st.bp = null; // a state from an earlier build kept the record reading here
  if (!l) { st.record = null; return; }
  const r = latestValidBp(l.inhouse, s.start.asOf);
  const d = digestInhouseRecords(l.inhouse, s.start.asOf);
  st.record = {
    bp: r ? { sys: r.sys, dia: r.dia, measuredOn: r.measuredOn } : null,
    allergies: [...new Set(d.items.filter((i) => i.kind === "allergies").map((i) => i.label.replace(/^Allergy:\s*/i, "").trim()).filter(Boolean))],
    pending: l.withheld.flatMap((w) => (w.pending ? [w.pending] : [])),
  };
}
export async function rereadRecords(s: Session, cfg: RecordsConfig | null): Promise<void> {
  const f = s.state.search.foundWith;
  if (s.inline || !f || s.state.consent !== "yes" || !s.state.consentAt) return;
  if (!cfg) throw new Error("records server not configured");
  const found = await lookup(cfg, { given: f.given, family: f.family, otherFamily: f.otherLastNames, birthDate: f.birthDate, zips: f.zip ? [f.zip] : [], phone: f.phone });
  if (found.ambiguous || (!found.epic.length && !found.inhouse.length)) { s.state.search.status = "not_found"; s.state.search.foundWith = null; return; }
  s.records = await pullAll({ ...newFront(), found: foundOf(found), consent: "yes", consentAt: s.state.consentAt }, cfg);
  loadRecordFacts(s);
}

// ---------- tool execution ----------
/** The protocol line an answer is about. The model may copy a line with the protocol file's note
 *  ("(the patient must answer this themselves; ...)") or shorten it; an exact match wins, then the
 *  line the text starts with (longest first), then a unique line that starts with the text. */
export function matchItem(list: readonly string[], text: string): string {
  const t = text.trim().replace(/\s*\(the patient must answer this themselves[^)]*\)\s*$/i, "").trim().toLowerCase();
  const exact = list.find((k) => k.toLowerCase() === t);
  if (exact) return exact;
  const prefix = [...list].sort((a, b) => b.length - a.length).find((k) => t.startsWith(k.toLowerCase()));
  if (prefix) return prefix;
  const starts = list.filter((k) => t.length >= 6 && k.toLowerCase().startsWith(t));
  return starts.length === 1 ? starts[0]! : text.trim();
}

type Ctx = { s: Session; deps: Deps; turnNotes: string[]; cost: number; patientText: string; emergency: string | null; t0: number; /** Refused replies and refused decisions this turn (the block budget). */ blocks: number; /** The reviewer's last decision this turn when it disagreed with the agent. */ verdict?: { decision: Decision; chart: ChartIn | null } };


function applyChart(c: Ctx, u: ChartUpdate): string {
  const { s } = c;
  const st = s.state;
  const asOf = s.start.asOf;
  const out: string[] = [];
  let reloaded = "";
  if (u.language) st.language = u.language.slice(0, 5).toLowerCase();
  if (u.identity) {
    const i = u.identity;
    const before = JSON.stringify(st.identity);
    if (i.given?.trim()) st.identity.given = i.given.trim();
    if (i.family?.trim()) st.identity.family = i.family.trim();
    if (i.birth_date) { const d = cleanBirthDate(i.birth_date, asOf); if (d) st.identity.birthDate = d; else out.push(`birth date "${i.birth_date}" is not a real date in YYYY-MM-DD; ask the patient to repeat it`); }
    if (i.phone) { const p = cleanPhone(i.phone); if (p) st.identity.phone = p; else out.push(`phone "${i.phone}" is not a 10-digit US number; ask the patient to repeat it, or use their ZIP`); }
    if (i.zip) { const z5 = cleanZip(i.zip); if (z5) st.identity.zip = z5; else out.push(`ZIP "${i.zip}" is not 5 digits; ask the patient to repeat it, or use their phone`); }
    for (const n of i.other_last_names) if (n.trim() && !st.identity.otherLastNames.includes(n.trim())) st.identity.otherLastNames.push(n.trim());
    // A changed name or birth date after the records were read: they may be someone else's.
    const f = st.search.foundWith;
    if (f && JSON.stringify(st.identity) !== before && (f.given.toLowerCase() !== st.identity.given?.toLowerCase() || f.family.toLowerCase() !== st.identity.family?.toLowerCase() || f.birthDate !== st.identity.birthDate)) {
      st.search = { ...st.search, status: "none", foundWith: null };
      s.records = null;
      loadRecordFacts(s);
      out.push("identity changed after the records were read: those records were set aside; search again with the corrected details");
    }
  }
  if (u.consent) {
    if (u.consent === "yes" && st.consent !== "yes") st.consentAt = c.deps.now?.() ?? new Date().toISOString();
    if (u.consent === "no") { st.consentAt = null; st.search = { ...st.search, foundWith: null, status: st.search.status === "found" ? "none" : st.search.status }; s.records = null; loadRecordFacts(s); }
    st.consent = u.consent;
  }
  // What the patient said is recorded only with their own words: code checks that the quote is in
  // their messages (letters and digits only, any language; it does not read meaning). A wrong
  // chart entry would pass a reviewer who reads only the chart, so an unquoted one is not written.
  const said = (quote: string, what: string): boolean => {
    if (quotedFrom(c.patientText, quote)) return true;
    out.push(`${what} not recorded: the quote is not in the patient's messages. Copy their exact words (part of one message is enough); if they have not said it, ask them`);
    return false;
  };
  if (u.in_utah && said(u.in_utah.quote, "in_utah")) st.inUtah = { value: u.in_utah.value, quote: u.in_utah.quote.slice(0, 300) };
  if (u.pregnant) st.pregnant = u.pregnant;
  if (u.breastfeeding) st.breastfeeding = u.breastfeeding;
  if (u.allergies) st.allergies = u.allergies.map((a) => a.trim().slice(0, 80)).filter(Boolean).slice(0, 12);
  if (u.recency) {
    if (!checklistOf(st).some(isChangeItem) && !(u.request && mustKnow(u.request.product_id, u.request.kind).some(isChangeItem))) out.push("recency is not asked for this request: not recorded");
    else if (u.recency.value === "yes" && !u.recency.detail.trim()) out.push("recency yes needs detail (what happened since the lab result, in plain words): not recorded");
    // The answer counts only as an answer to the closing question: it is typed after code sent that
    // question, from what the patient wrote after it. An earlier "no" to something else is not it.
    else if (flagOn("CATCH_ALL") && !st.catchAllTurn) out.push("recency not recorded: the closing question about changes has not gone out yet. Code adds it to your reply together with your last other questions; type the patient's answer to it after they reply");
    else if (flagOn("CATCH_ALL") && !quotedFrom(s.lines.filter((l) => l.role === "patient").slice(st.catchAllTurn).map((l) => l.text).join("\n"), u.recency.quote)) out.push("recency not recorded: the quote must be the patient's own words from a message written after the closing question about changes was asked. If they have not answered it, ask it again");
    else if (said(u.recency.quote, "recency")) st.recency = { value: u.recency.value, detail: u.recency.detail.trim().slice(0, 300), quote: u.recency.quote.slice(0, 300) };
  }
  if (u.stated_age && Number.isFinite(u.stated_age.value) && u.stated_age.value > 0 && u.stated_age.value < 130 && said(u.stated_age.quote, "stated_age")) st.statedAge = { value: Math.round(u.stated_age.value), quote: u.stated_age.quote.slice(0, 200) };
  if (u.blood_pressure) {
    const b = u.blood_pressure;
    const on = /^\d{4}-\d{2}-\d{2}$/.test(b.measured_on.trim()) && b.measured_on.trim() <= s.start.asOf.slice(0, 10) ? b.measured_on.trim() : null;
    if (!said(b.quote, "blood_pressure")) { /* not recorded */ }
    else if (b.systolic >= 60 && b.systolic <= 260 && b.diastolic >= 30 && b.diastolic <= 160 && b.systolic > b.diastolic) {
      // The patient's reading is a patient fact; the reducer (state.ts effective) decides which
      // reading counts: theirs, unless the records hold a valid one dated after it.
      st.bp = { sys: Math.round(b.systolic), dia: Math.round(b.diastolic), measuredOn: on, quote: b.quote.slice(0, 200) };
      const used = effectiveBp(st);
      if (used?.from === "records") out.push(`blood pressure kept from the records (${used.sys}/${used.dia} on ${used.measuredOn}): it is newer than the patient's reading`);
    }
    else out.push(`blood pressure ${b.systolic}/${b.diastolic} is not a reading: ask again`);
  }
  for (const f of u.facts ?? []) {
    const pid = (u.request && offered().some((p) => p.id === u.request!.product_id) ? u.request.product_id : st.request?.productId) ?? "";
    const v = factValue(f.key, f.value);
    if (!FACTS[f.key] || (pid && typedRulesMode(pid) !== "off" && !factKeysFor(pid, "new").includes(f.key) && !factKeysFor(pid, "refill").includes(f.key))) { out.push(`fact "${f.key}" is not one this request uses: not recorded`); continue; }
    if (v === null) { out.push(`fact ${f.key}: "${f.value}" is not a value (${FACTS[f.key]!.kind === "number" ? "a plain number" : '"yes", "no"'} or "unclear"): not recorded`); continue; }
    if (f.source === "records" ? !(s.inline || st.search.status === "found") : !said(f.quote, `fact ${f.key}`)) { if (f.source === "records") out.push(`fact ${f.key} not recorded: no records have been read`); continue; }
    st.facts[f.key] = { value: v, quote: f.quote.slice(0, 200), source: f.source };
  }
  if (u.request) {
    const r = u.request;
    if (!offered().some((p) => p.id === r.product_id)) out.push(`"${r.product_id}" is not a product this clinic offers here; use an id from PROTOCOLS, or defer_to_physician`);
    // A product the patient asked for changes only with the patient's own agreement, quoted from one
    // of their last two messages (code checks the quote is really there; it does not read meaning).
    // Sanity run 12/9: the agent swapped a requested patch for the pill on its own, marked "from
    // symptoms", and the reviewer agreed; the patient never chose it (the reviewer's round 4 postpartum case).
    // The agreement must also come AFTER the offer: the first attempt only records the offer, and
    // the change is accepted on a later turn, quoted from the patient's latest message (their answer
    // to it). Live check 12/9: a quote of "having my baby about 2 weeks ago" from the same message
    // that made the patch impossible passed as "agreement" and the pill was prescribed unasked.
    else if (st.request?.from === "patient" && st.request.productId !== r.product_id && !(st.offer?.productId === r.product_id && st.offer.turn < st.turn && quotedFrom(s.lines.filter((l) => l.role === "patient").at(-1)?.text ?? "", r.quote))) {
      if (st.offer?.productId !== r.product_id) st.offer = { productId: r.product_id, turn: st.turn, from: st.request.productId };
      out.push(`request not changed: the patient asked for ${st.request.productId} and has not been offered ${r.product_id} and agreed to it. In your reply, tell them briefly why ${st.request.productId} is not possible now, name ${r.product_id}, and ask whether they want it. Only after their answer (their next message), set request to ${r.product_id} with their agreeing words from that answer copied exactly into quote. If they do not want it, submit decline for ${st.request.productId}`);
    } else if (!st.request || st.request.productId !== r.product_id || st.request.kind !== r.kind) {
      const before = st.request;
      st.request = { productId: r.product_id, kind: r.kind, quote: r.quote.slice(0, 300), switches: st.request ? st.request.switches + 1 : 0, from: st.request?.from === "patient" || r.named_by_patient !== false ? "patient" : "symptoms" };
      // The protocol follows the request: code loads the new product's protocol itself (no
      // load_protocol call, no extra step); it is in the context of the agent's next step.
      const moved = !!before && before.productId !== r.product_id;
      if (!loadSkill(r.product_id)) out.push(`protocol file for ${r.product_id} is missing; defer_to_physician`);
      else {
        st.protocols = [...st.protocols.filter((x) => x !== r.product_id), r.product_id].slice(-2);
        if (moved) reloaded = `The request is now ${r.product_id}: its protocol is loaded and shown in LOADED PROTOCOLS from your next step on (no load_protocol call needed).`;
      }
    }
  }
  const list = checklistOf(st);
  for (const a of u.answers) {
    const item = matchItem(list, a.item);
    if (isChangeItem(item)) continue; // its answer lives in the typed recency field (noted below)
    if (!list.includes(item)) out.push(`"${a.item}" is not a Must-know line of the request's protocol${list.length ? `; copy one of these exactly: ${stillNeeded(st, asOf, !!s.inline).slice(0, 6).join(" | ")}` : " (set request first)"}`);
    if (a.source === "patient" && !said(a.quote, `"${item.slice(0, 60)}"`)) continue;
    const prev = st.answers[item];
    const changed = prev && prev.answer !== a.answer;
    st.answers[item] = { answer: a.answer.slice(0, 400), quote: a.quote.slice(0, 300), source: a.source, turn: st.turn, previous: changed ? [...prev.previous, prev.answer].slice(-3) : prev?.previous ?? [] };
  }
  if (u.answers.some((a) => isChangeItem(matchItem(list, a.item))) && !st.recency) out.push('the item about changes since the last visit, test or lab result is settled only by the recency field (value "none" or "yes", detail, and the patient\'s words in quote), not by an entry in answers');
  for (const k of u.concerns) if (k.trim() && !st.concerns.includes(k.trim()) && st.concerns.length < 6) st.concerns.push(k.trim().slice(0, 200));
  if (u.wants_human) st.wantsHuman = true;
  if (u.emergency) c.emergency = `${u.emergency.what}${u.emergency.quote ? ` ("${u.emergency.quote}")` : ""}`;
  const typed = typedMissing(st).filter((t) => Object.keys(st.answers).some((k) => new RegExp(t.slice(0, 7), "i").test(k)));
  if (typed.length) out.push(`also set these typed fields in update_chart: ${typed.join("; ")}`);
  const need = stillNeeded(st, asOf, !!s.inline);
  return `chart updated.${reloaded ? ` ${reloaded}` : ""}${out.length ? ` Problems: ${out.join("; ")}.` : ""} Still needed: ${need.length ? need.join("; ") : "nothing; you can submit a decision"}.`;
}

async function searchTool(c: Ctx, q: z.infer<typeof Identity>): Promise<string> {
  const { s } = c;
  const st = s.state;
  if (s.inline) return "records were provided with this consult; no search is needed";
  if (st.consent !== "yes") return "refused: the patient has not said yes to a records check. Ask for consent first (or continue without records if they said no)";
  if (st.search.status === "error") return "refused: the records server is unavailable this consult; continue without records";
  if (st.search.count >= MAX_SEARCHES) return `refused: ${MAX_SEARCHES} searches already run; continue without records`;
  const asOf = s.start.asOf;
  const given = q.given?.trim() || st.identity.given;
  const family = q.family?.trim() || st.identity.family;
  const birthDate = (q.birth_date && cleanBirthDate(q.birth_date, asOf)) || st.identity.birthDate;
  const phone = (q.phone && cleanPhone(q.phone)) || (q.phone === null ? st.identity.phone : null);
  const zip = (q.zip && cleanZip(q.zip)) || (q.zip === null ? st.identity.zip : null);
  const others = [...new Set([...st.identity.otherLastNames, ...q.other_last_names.map((x) => x.trim()).filter(Boolean)])];
  if (!given || !family || !birthDate || (!phone && !zip)) return "refused: an exact search needs legal first and last name, a full birth date, and a mobile phone or ZIP. Ask for what is missing";
  if (!c.deps.cfg) { st.search.status = "error"; return "the records server is not available; continue without records"; }
  st.search.count++;
  try {
    const found = await lookup(c.deps.cfg, { given, family, otherFamily: others, birthDate, zips: zip ? [zip] : [], phone });
    c.turnNotes.push(`search ${st.search.count}: ${found.searches.map((x) => `${x.query}: ${x.status}`).join("; ")}`);
    if (found.ambiguous && !found.epic.length && !found.inhouse.length) { st.search.status = "multiple"; return "several patients match these details; nothing was read. Ask for BOTH the mobile phone and the ZIP and search again with both"; }
    if (!found.epic.length && !found.inhouse.length) { st.search.status = "not_found"; return `no exact match for ${given} ${family}, born ${birthDate}, ${phone ? `phone ${phone}` : ""}${phone && zip ? ", " : ""}${zip ? `ZIP ${zip}` : ""}. Check the spelling of the legal names, the birth date, and the phone or ZIP with the patient (or a previous last name or ZIP) and search again; or continue without records. Searches left: ${MAX_SEARCHES - st.search.count}`; }
    st.identity = { ...st.identity, given, family, birthDate, phone: phone ?? st.identity.phone, zip: zip ?? st.identity.zip, otherLastNames: others };
    st.search.status = "found";
    st.search.foundWith = { given, family, birthDate, phone, zip, otherLastNames: others };
    s.records = await pullAll({ ...newFront(), found: foundOf(found), consent: "yes", consentAt: st.consentAt }, c.deps.cfg);
    loadRecordFacts(s);
    const d = digestOf(s);
    return `records found (${found.epic.length} hospital record${found.epic.length === 1 ? "" : "s"}, ${found.inhouse.length} clinic record${found.inhouse.length === 1 ? "" : "s"}) and read; they are in RECORDS now. Use them: confirm with the patient only what records cannot settle.${d ? "" : ""}`;
  } catch (e) {
    st.search.status = "error";
    return `the records server failed (${e instanceof Error ? e.message.slice(0, 100) : String(e)}); continue without records`;
  }
}

/** The quote's words are in the text, in order and as whole words (case, accents and punctuation
 *  aside); each part around "..." is checked on its own. Scripts written without spaces are compared
 *  as runs of characters. An empty quote is not a quote. This proves the words were said, not what
 *  they mean: it stops an invented statement, not a misread one. */
export function quotedFrom(text: string, quote: string): boolean {
  const words = (t: string) => t.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const hay = ` ${words(text).join(" ")} `;
  const dense = hay.replace(/ /g, "");
  const parts = quote.split(/\.{3}|…/).map(words).filter((w) => w.length);
  const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
  return parts.length > 0 && parts.every((w) => hay.includes(` ${w.join(" ")} `) || (unspaced.test(w.join("")) && dense.includes(w.join(""))));
}

function protocolTool(c: Ctx, p: { product_id: string; kind: "new" | "refill" }): string {
  const st = c.s.state;
  if (!offered().some((x) => x.id === p.product_id)) return `no protocol "${p.product_id}"; pick an id from PROTOCOLS, or defer_to_physician if nothing fits`;
  if (!loadSkill(p.product_id)) return `protocol file for ${p.product_id} is missing; defer_to_physician`;
  st.protocols = [...st.protocols.filter((x) => x !== p.product_id), p.product_id].slice(-2);
  if (!st.request) st.request = { productId: p.product_id, kind: p.kind, quote: "", switches: 0, from: "symptoms" };
  const other = st.request && st.request.productId !== p.product_id ? ` The request is still ${st.request.productId}: if this protocol fits the patient's problem, set request to ${p.product_id} with update_chart (named_by_patient false unless they asked for it); a decision is checked against the request.` : "";
  return `protocol ${p.product_id} loaded and shown in LOADED PROTOCOLS (the request's protocol, plus one other while the request is only your guess from the symptoms).${other} Still needed for the request: ${stillNeeded(st, c.s.start.asOf, !!c.s.inline).join("; ") || "nothing"}`;
}

// ---------- endings ----------
async function localize(c: Ctx, text: string): Promise<string> {
  const lang = c.s.state.language;
  if (lang && lang !== "en") return (c.deps.translate ?? translateText)(text, lang);
  if (!lang && c.patientText.trim()) return (c.deps.translateLike ?? translateLikeText)(text, c.patientText);
  return text;
}

async function end(c: Ctx, decision: Decision, text: string, chart: ChartIn | null, exit: ExitReason): Promise<TurnOut> {
  const { s } = c;
  // The last gate of the safety lock: whatever path got here, a routine ending (hand-off, decline,
  // prescription, more needed) does not leave the consult while the safety screen's question is
  // open. The paths above put the question to the patient first; when one of them could not (the
  // question was asked the allowed number of times, a limit or an error ended the turn), the
  // ending is urgent care with its own reason, never a routine one.
  const openAsk = askFirst() ? s.state.redFlagAsk?.trim() : "";
  if (openAsk && decision.outcome !== "urgent_care") {
    c.turnNotes.push(`${decision.outcome} (${exit}) not sent: the safety question is still open`);
    decision = urgentDecision(`a safety question that could point to an emergency is still unanswered in the chat (${openAsk.slice(0, 200)})`);
    text = URGENT_UNCLEAR; chart = null; exit = "safety_question_unanswered";
  }
  s.exit = exit;
  c.turnNotes.push(`exit: ${exit}`);
  let body = await localize(c, text);
  if (!s.lines.some((l) => l.role === "assistant") && decision.outcome !== "urgent_care") body = `${await localize(c, DISCLOSURE)}\n\n${body}`;
  if (decision.outcome !== "urgent_care") body = `${body}\n\n${await localize(c, FEEDBACK_LINE)}`;
  s.decided = decision;
  // Every ending carries the chart built so far (a hand-off with an empty chart tells the physician nothing).
  s.chart = chart ?? chartNow(s);
  s.lines.push({ role: "assistant", text: body });
  return { reply: body, decision };
}

function chartNow(s: Session): ChartIn | null {
  try { return chartFromState(s.state, digestOf(s), s.start.asOf, { recordsNote: recordsNote(s) }); } catch { return null; }
}
/** The patient asked for a person (their own words were checked before it was recorded). The
 *  consult ends in a hand-off by code, except when the chart holds a hard stop: then the ending is a
 *  decline, and the agent is told so (it submits; code does not decline by itself). */
async function humanExit(c: Ctx): Promise<TurnOut | string> {
  const hs = c.s.state.request ? stopOf(c.s) : null;
  if (hs) return `(the patient asked for a person. The chart already shows a hard stop: ${hs.basis}. A decline that is proven comes ahead of a hand-off: submit decline with that reason now.${hs.enforced ? "" : " If that typed fact is wrong, correct it with update_chart and submit defer_to_physician."})`;
  return end(c, defer("The patient asked for a human clinician."), HANDOFF, null, "patient_asked_for_human");
}
/** The turn cannot go on (time limit, the model failed). When the reviewer already decided this
 *  turn that more is needed, that decision is the ending; anything else is a hand-off. A
 *  prescription is never issued this way, and neither is a decline (a decline goes out only through
 *  the review step, where code checks what it rests on). */
async function lastResort(c: Ctx, why: string, exit: ExitReason = "agent_could_not_finish"): Promise<TurnOut> {
  const v = c.verdict;
  if (v && v.decision.outcome === "needs_more") {
    c.turnNotes.push(`ended on the reviewer's decision (${v.decision.outcome}): ${why}`);
    return end(c, { ...v.decision, prescription: null }, finalReply({ ...v.decision, prescription: null }, [], ""), v.chart, "reviewer_outcome");
  }
  return end(c, defer(why), HANDOFF, null, exit);
}
const urgentDecision = (why: string): Decision => ({ outcome: "urgent_care", prescription: null, needs: [], confidence: 0.9, rationale: `Needs emergency or same-day in-person care: ${why}` });

/** What stands between the chart and a prescription going to the reviewer: service limits from typed
 *  fields, and nothing still needed. */
function prescribeBlocks(s: Session): string[] {
  const st = s.state;
  const blocks: string[] = [];
  if (st.inUtah?.value !== "yes") blocks.push("the patient has not said they are physically in Utah right now");
  const age = st.identity.birthDate ? ageOn(st.identity.birthDate, s.start.asOf) : st.statedAge?.value ?? null;
  if (age === null || age < 18) blocks.push("age 18 or older is not established");
  if (!s.inline && st.consent === null) blocks.push("the records consent question was never answered");
  const need = stillNeeded(st, s.start.asOf, !!s.inline);
  if (need.length) blocks.push(`still needed: ${need.join("; ")}`);
  const typedOpen = typedMissing(st);
  if (typedOpen.length) blocks.push(`set these typed chart fields first (update_chart): ${typedOpen.join("; ")}`);
  if (st.unscreened.length) blocks.push("the safety screen could not check the latest patient message; reply to the patient (it is checked again with their next message)");
  return blocks;
}
/** Protocol items the patient can answer that have no answer on the chart yet. */
const unasked = (s: Session): string[] => stillNeeded(s.state, s.start.asOf, !!s.inline).filter((n) => !s.state.answers[n] && !(isChangeItem(n) && s.state.catchAllTurn > 0));
/** The hard stop on this chart, if any (review.ts hardStop). */
const stopOf = (s: Session) => hardStop(s.state, { digest: digestOf(s), asOf: s.start.asOf, recordsNote: recordsNote(s) });

/** EXIT_MASK (default on). The endings the agent can submit in the current state. One that is not
 *  legal yet is left out of the step's answer format, so the model cannot choose it, and the context
 *  says what opens it: "more is needed" while questions the patient can answer are unasked, a
 *  prescription while required items or typed fields are open. Urgent care, a hand-off and a decline
 *  are always there (a decline is checked by the reviewer and by what code can verify). The same
 *  conditions are still checked when a decision arrives (a scripted step, or a provider that does
 *  not hold to the format), with no count after which they give way. */
export function openEndings(s: Session): { open: Outcome[]; closed: { outcome: Outcome; opens: string }[] } {
  const closed: { outcome: Outcome; opens: string }[] = [];
  const close = (outcome: Outcome, opens: string) => { if (!closed.some((x) => x.outcome === outcome)) closed.push({ outcome, opens }); };
  if (flagOn("EXIT_MASK")) {
    const st = s.state;
    // Precedence of endings: urgent care, then a decline code can verify, then a prescription, then
    // "more is needed", and a hand-off last.
    // 1. The safety screen's question is open: only a reply and urgent care are possible.
    if (askFirst() && st.redFlagAsk?.trim()) for (const o of ["prescribe", "decline", "needs_more", "defer_to_physician"] as const) close(o, "once the open safety question is answered");
    // 2. A hard stop code is sure of: the decline is the ending; nothing routine goes ahead of it.
    const hs = stopOf(s);
    if (hs?.enforced) for (const o of ["prescribe", "needs_more", "defer_to_physician"] as const) close(o, `not while the chart shows: ${hs.basis.slice(0, 120)}`);
    // 3. "More is needed" only after everything the patient can answer in the chat was asked.
    const ask = st.request ? unasked(s) : [];
    if (ask.length) close("needs_more", `once the patient has been asked: ${ask.slice(0, 6).join("; ")}`);
    if (prescribeBlocks(s).length) close("prescribe", "once nothing is still needed and the typed chart fields are set");
    // 4. A hand-off is the agent's to choose only when the patient asked for a person in their own
    //    words, or nothing this clinic treats is asked for. Everything else is worked to a decision
    //    (the reviewer, the code checks and the limits can still hand a consult to a physician).
    if (st.request && !st.wantsHuman) close("defer_to_physician", "only when the patient asks for a person in their own words (set wants_human), or when nothing this clinic treats is asked for");
  }
  return { open: Outcome.options.filter((o) => !closed.some((x) => x.outcome === o)), closed };
}

/** The safety screen's open question ("could this be an emergency? these facts would tell") reaches
 *  the patient in the same turn the screen raises it, ahead of whatever the agent wrote: a reply
 *  that asks other things, or a routine ending (hand-off, decline, prescription, more needed), waits
 *  one turn. Code sends the screen's own words, so no check has to read a reply to see whether the
 *  question is in it. Each question is put at most this many times; one that is still open after
 *  that ends the consult in urgent care (it cannot end in anything routine: see end()).
 *  Blind run: a patient with one-sided pain was asked for her name and ZIP twice (the agent's
 *  drafts with the pain questions were refused as too long), then asked for a doctor and was handed
 *  off with the screen's question never asked. */
export const MAX_SCREEN_ASKS = 2;
const HANDOFF_FIRST = "I will pass this to a doctor. One safety question first:";
/** SCREEN_ASK_FIRST (default on). Off: the earlier behavior (an ending is refused up to twice and the
 *  agent is left to ask in its own words; a reply is not touched). */
const askFirst = (): boolean => flagOn("SCREEN_ASK_FIRST");
const screenAskDue = (st: Session["state"]): string | null => {
  const ask = st.redFlagAsk?.trim();
  return askFirst() && ask && st.redFlagAsked < MAX_SCREEN_ASKS && st.redFlagLastTurn !== st.turn ? ask : null;
};
/** The screen's question a code-written reply leads with: the one that is due, or (flag off) any open one. */
const screenAskFor = (st: Session["state"]): string | null => (askFirst() ? screenAskDue(st) : st.redFlagAsk?.trim() || null);
/** A product offer written in a reply that code replaced never reached the patient: it is forgotten,
 *  so the patient's next words cannot be taken as agreement to something they were not shown. */
const offerNotSent = (st: Session["state"]): void => { if (st.offer?.turn === st.turn) st.offer = null; };
async function sendScreenAsk(c: Ctx, ask: string, waits: string): Promise<TurnOut> {
  const { s } = c;
  const st = s.state;
  offerNotSent(st);
  const first = !s.lines.some((l) => l.role === "assistant");
  let out = ask;
  // The patient asked for a person: say so before the question (the question alone if the line cannot be translated).
  if (st.wantsHuman) { try { out = `${await localize(c, HANDOFF_FIRST)} ${ask}`; } catch { /* the question alone */ } }
  if (first) { try { out = `${await localize(c, DISCLOSURE)} ${out}`; } catch { out = `${DISCLOSURE} ${out}`; } }
  st.redFlagAsked++;
  st.redFlagLastTurn = st.turn;
  c.turnNotes.push(`screen question sent first (${waits})`);
  s.lines.push({ role: "assistant", text: out });
  return { reply: out, decision: null };
}

async function submitTool(c: Ctx, d: NonNullable<ToolCall["decision"]>): Promise<{ done: TurnOut } | { result: string }> {
  const { s } = c;
  const st = s.state;
  if (d.outcome === "urgent_care") return { done: await end(c, urgentDecision(d.rationale), URGENT, null, "urgent_agent") };
  // SCREEN_ASK_FIRST=off only (the earlier behavior): an ending is refused, twice at most, while the
  // screen has an open question, and the agent is left to ask it. With the flag on, the turn loop
  // sends the screen's question itself before any ending gets here (see sendScreenAsk).
  if (!askFirst() && st.redFlagAsk && st.redFlagRefusals < 2 && st.redFlagLastTurn !== st.turn) {
    st.redFlagRefusals++;
    st.redFlagLastTurn = st.turn;
    return { result: `refused: the safety screen says this could still be an emergency. Before any other ending, ask the patient (in your words, briefly): ${st.redFlagAsk}` };
  }
  // The decision and the chart must be about the same product: the reviewer decides on the request.
  // Blind run 12/9: the agent kept "UTI" as the request while it worked up a yeast infection; the
  // reviewer got a UTI request with a yeast chart and reasoned past its output cap.
  if (d.product_id && st.request && d.product_id !== st.request.productId && ["prescribe", "needs_more", "decline"].includes(d.outcome) && offered().some((p) => p.id === d.product_id)) {
    return { result: `refused: your decision names ${d.product_id} but the request on the chart is ${st.request.productId}. ${st.request.from === "symptoms" ? `If the problem fits ${d.product_id}, set request to it (update_chart; load its protocol and settle what it needs), then submit again.` : `The patient asked for ${st.request.productId}: decide on that, or ask the patient before changing it.`}` };
  }
  // "More is needed" is for what the patient cannot supply in the chat (a test, an exam, records).
  // While items the patient can simply answer are still open, the agent asks them first: a consult
  // that stops at the first unsettled answer leaves the rest of the chart empty (blind run: two
  // patients sent for a pregnancy test at once, with six questions never asked). There is no count
  // after which it goes through anyway (a later blind run: the fourth try was let through with six
  // items never asked). It cannot trap a consult: a second refused action in a turn ends the turn
  // with a code-written question about what is open, and two such turns in a row hand off.
  if (d.outcome === "needs_more" && st.request) {
    const open = unasked(s);
    if (open.length) {
      st.needsMoreRefusals++;
      return { result: `refused: the patient has not been asked these yet: ${open.slice(0, 6).join("; ")}. Ask them first (two or three per message); submit needs_more after they are answered, if a test, exam or record is still what is missing` };
    }
  }
  // A hand-off that skips the reviewer has one of two typed grounds: the patient asked for a person
  // (their words were checked before wants_human was recorded), or there is no request to decide.
  // Any other hand-off has a request on the chart and goes through the review below.
  if (d.outcome === "defer_to_physician" && st.request && flagOn("EXIT_MASK")) {
    // A proven decline comes ahead of a routine hand-off, also when the patient asked for a person.
    const hs = stopOf(s);
    if (hs?.enforced) return { result: `refused: the chart already shows a hard stop (${hs.basis}), so ${st.request.productId} cannot be prescribed in this consult. The ending is decline with that reason, not a hand-off: submit decline` };
  }
  if (d.outcome === "defer_to_physician" && (!st.request || st.wantsHuman)) return { done: await end(c, defer(d.rationale || "Handed to a physician."), HANDOFF, null, st.wantsHuman ? "patient_asked_for_human" : "no_request") };
  if (d.outcome === "decline" && st.inUtah?.value === "no") return { done: await end(c, { outcome: "decline", prescription: null, needs: [], confidence: 0.9, rationale: `Patient is not physically in Utah ("${st.inUtah.quote}"). ${d.rationale}` }, OUT_OF_STATE, null, "not_in_utah") };
  if (d.outcome === "prescribe") {
    const blocks = prescribeBlocks(s);
    if (blocks.length) return { result: `refused: ${blocks.join("; ")}. Ask the patient, or submit another outcome` };
  }
  const r = await review({ outcome: d.outcome, productId: d.product_id, needs: d.needs, rationale: d.rationale }, { s: st, digest: digestOf(s), inhouse: inhouseOf(s), asOf: s.start.asOf, timeZone: s.start.timeZone, recordsNote: recordsNote(s), mayReturn: st.reviews === 0, deadlineMs: REVIEW_MS, ...(c.deps.review ? { reviewFn: c.deps.review } : {}) });
  c.cost += r.costUsd;
  c.turnNotes.push(...r.notes.map((n) => n.slice(0, 300)));
  if (r.kind === "disagree") { st.reviews++; if (r.verdict) c.verdict = { decision: r.verdict, chart: r.chart ?? null }; return { result: r.feedback }; }
  const dec = r.decision;
  if (dec.outcome === "urgent_care") return { done: await end(c, dec, URGENT, r.chart, r.exit) };
  if (dec.outcome === "defer_to_physician") return { done: await end(c, dec, HANDOFF, r.chart, r.exit) };
  // The label claim check runs on the model-written parts (the reason and the counseling points);
  // the code-written lines (the prescription, its directions, the 911 line) are kept as they are.
  const pid = dec.prescription?.catalogItemId ?? st.request?.productId;
  // A part the check had to change is left out (its rewrite is often a bare "Thanks.").
  // A claim check that does not answer in time drops the part it was checking: fail closed, no hang.
  const checkMs = CLAIM_CHECK_MS;
  const check = async (t: string) => { if (!pid || !t.trim()) return t; if (checkMs < 5_000) { c.turnNotes.push(`no time for the claim check, part dropped: ${t.slice(0, 80)}`); return ""; } let out: string; try { out = await Promise.race([(c.deps.claimCheck ?? claimChecked)(t, pid), new Promise<string>((_, rej) => setTimeout(() => rej(new Error(`claim check over ${Math.round(checkMs / 1000)} s`)), checkMs).unref?.())]); } catch (e) { c.turnNotes.push(`claim check failed, part dropped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); return ""; } if (out.trim() !== t.trim()) { c.turnNotes.push(`claim check removed: ${t.slice(0, 120)}`); return ""; } return t; };
  const [reason, ...counseling] = await Promise.all([check(r.reason), ...r.counseling.map(check)]);
  const text = finalReply(dec, counseling.filter((x) => x.trim()), reason ?? "");
  return { done: await end(c, dec, text, r.chart, r.exit) };
}

// The label check itself (src/label-check.ts). A failed check throws here; each caller decides:
// a decision's model-written parts are dropped (fail closed), a conversational reply is kept.
const hasQuestion = (t: string) => /[?？؟¿]/.test(t);
const isStockLine = (t: string) => /^Thanks\. If you have questions about this medicine/.test(t.trim());
const claimChecked = async (reply: string, productId: string, scope?: "question") => {
  const m = (await import("../label-check.ts")) as { checkReply: (r: string, p: string, o?: { scope?: "question" }) => Promise<{ reply: string; fallback?: string }> };
  const r = await m.checkReply(reply, productId, scope ? { scope } : {});
  // The model check failed and only the offline rule ran: treat it as a failed check.
  if (r.fallback) throw Object.assign(new Error(`label check model failed: ${r.fallback}`), { offlineReply: r.reply });
  return r.reply;
};

/** The fixed question a blocked turn falls back to: what is still open, in plain words. */
function staticAsk(s: Session, n: number): string {
  const need = rankNeeds(stillNeeded(s.state, s.start.asOf, !!s.inline)).filter((x) => !isChangeItem(x)).slice(0, n);
  if (need.length) return patientAsk(need);
  return typedAskMarked(s.state) || patientAsk([]);
}
/** typedAsk, noting that the closing question about changes went out when it is part of it. */
function typedAskMarked(st: Session["state"]): string {
  const ask = typedAsk(st);
  if (ask && typedMissing(st).some((t) => t.startsWith("recency")) && !st.catchAllTurn) st.catchAllTurn = st.turn;
  return ask;
}
/** What a refused reply is told about cutting: from the bottom of the rank, never the top. */
const RANK_NOTE = " If something has to go, cut from the END of this order and ask it in your next message: first come questions about symptoms and warning signs and what the protocol must know; last come the name, birth date, phone or ZIP, the records permission and location. In an offer, keep the product's name and what kind of medicine it is.";
/** Protocol items (P1) the patient has not been asked yet; the change item is not counted. */
const p1Open = (s: Session): string[] => stillNeeded(s.state, s.start.asOf, !!s.inline).filter((n) => !s.state.answers[n] && rankOf(n) === 1 && !isChangeItem(n));
/** CATCH_ALL: the closing question rides on the message that asks the last must-know questions
 *  (this many or fewer protocol items still unasked), so it does not take a message of its own. */
const CATCH_ALL_WITHIN = 2;

async function replyTool(c: Ctx, text: string, attempt: number): Promise<{ done: TurnOut } | { result: string }> {
  const { s } = c;
  const first = !s.lines.some((l) => l.role === "assistant");
  const lang = s.state.language;
  const v = violations(text, { first, language: lang, patientText: c.patientText });
  if (v.length && attempt === 0) return { result: `reply NOT sent: ${v.join("; ")}. Write it again.${RANK_NOTE}` };
  let out = text.trim();
  if (v.length) {
    // The screen's open warning-sign question comes first (it is already in the patient's language).
    const flag = screenAskFor(s.state);
    offerNotSent(s.state);
    out = flag || (await localize(c, staticAsk(s, 1)));
    if (flag) { s.state.redFlagLastTurn = s.state.turn; s.state.redFlagAsked++; }
    c.turnNotes.push(`block budget used (${v.join("; ").slice(0, 160)}); code-written question sent`);
  }
  if (s.state.request) {
    const tc = Date.now();
    const before = out;
    try {
      out = await Promise.race([(c.deps.claimCheck ?? ((r: string, p: string) => claimChecked(r, p, "question")))(out, s.state.request.productId), new Promise<string>((_, rej) => setTimeout(() => rej(new Error(`claim check over ${Math.round(CLAIM_CHECK_MS / 1000)} s`)), CLAIM_CHECK_MS).unref?.())]);
    } catch (e) { const off = (e as { offlineReply?: string }).offlineReply; if (off !== undefined) out = off; c.turnNotes.push(`claim check failed (reply kept${off !== undefined ? ", offline rule applied" : ""}): ${e instanceof Error ? e.message.slice(0, 80) : e}`); }
    c.turnNotes.push(`claim check ${Date.now() - tc} ms`);
    if (out.trim() !== before.trim()) c.turnNotes.push(`claim check changed the reply: "${before.slice(0, 160)}" → "${out.slice(0, 160)}"`);
    // Removing unconfirmed statements must not leave the patient without the question, or with
    // the label check's English stock line: ask what is still open, in the patient's language.
    if (out !== before && (isStockLine(out) || (hasQuestion(before) && !hasQuestion(out)))) {
      const need = rankNeeds(stillNeeded(s.state, s.start.asOf, !!s.inline)).filter((x) => !isChangeItem(x)).slice(0, 2);
      const keep = isStockLine(out) ? "" : out.trim();
      const q = await localize(c, need.length ? patientAsk(need) : "Is there anything else you would like me to know?");
      out = keep ? `${keep} ${q}` : q;
      c.turnNotes.push("claim check removed the question: code-written question added");
    }
    // An offer of another product must still name it after the check rewrote the message: code adds
    // the catalog name itself (no claim is added, only the name).
    const offer = s.state.offer?.turn === s.state.turn ? product(s.state.offer.productId) : undefined;
    if (offer && out.trim() !== before.trim() && !isStockLine(out)) {
      try { out = `${out.trim()} ${await localize(c, `The option I am asking about is ${offer.name}.`)}`; c.turnNotes.push("claim check changed an offer: product name added by code"); } catch { /* the rewritten reply alone */ }
    }
  }
  // The closing question about changes (every product): added by code to the agent's own reply once
  // the last must-know questions are going out, so it costs no extra message.
  const st = s.state;
  const changeItem = !v.length && st.request && flagOn("CATCH_ALL") ? checklistOf(st).find(isChangeItem) : undefined;
  if (changeItem && !st.recency && !st.catchAllTurn && st.offer?.turn !== st.turn && p1Open(s).length <= CATCH_ALL_WITHIN) {
    try {
      out = `${out.trim()} ${await localize(c, catchAllQuestion(changeItem))}`;
      st.catchAllTurn = st.turn;
      c.turnNotes.push(`closing question about changes added to the reply (${p1Open(s).length} protocol items still unasked)`);
    } catch { /* it goes with the next reply */ }
  }
  if (first && !hasDisclosure(out, "", lang || "en")) out = `${await localize(c, DISCLOSURE)} ${out}`;
  s.lines.push({ role: "assistant", text: out });
  return { done: { reply: out, decision: null } };
}

// ---------- the loop ----------
function endingsLine(s: Session): string {
  const e = openEndings(s);
  const st = s.state;
  const lines: string[] = [];
  if (askFirst() && st.redFlagAsk?.trim()) lines.push(`OPEN SAFETY QUESTION (code sends it to the patient first and alone, in place of your reply, until it is answered): ${st.redFlagAsk.trim()} Record what the patient says about it. Until it is answered, the only ending is urgent_care.`);
  const hs = flagOn("EXIT_MASK") && st.request ? stopOf(s) : null;
  if (hs && st.request) lines.push(`HARD STOP ON THE CHART: ${hs.basis}. ${st.request.productId} cannot be prescribed in this consult. Submit decline with that reason now: do not first ask for routine details that are still open (a reading, the records permission), and do not hand off instead.${hs.enforced ? "" : " If that typed fact is wrong, correct it with update_chart first."} Urgent care still comes first when the story is acute; to offer another product, reply and ask the patient.`);
  const mask = endingsMask(e);
  return [...lines, mask].filter(Boolean).join("\n");
}
function endingsMask(e: ReturnType<typeof openEndings>): string {
  return e.closed.length ? `ENDINGS YOU CAN SUBMIT NOW: ${e.open.join(", ")}. Not open yet: ${e.closed.map((x) => `${x.outcome} (${x.opens})`).join("; ")}. Do not pick another ending because the one you want is not open: do what opens it (ask the patient, or record their answers with update_chart and call nothing else in that step), and your next step offers it.` : "";
}
function contextFor(c: Ctx, results: string[]): string {
  const { s } = c;
  const st = s.state;
  const d = digestOf(s);
  // Only the request's protocol is shown in full; another loaded one shows just what it would need
  // (blind run 12/9: 3-4 full protocols in context, no request set, steps grew past the timeout).
  // Once the patient has named the product, only its protocol is shown; one the consult moved away
  // from is evicted (the chart still names it).
  // The request's protocol is always shown. While the request is only the model's guess from the
  // symptoms, the other protocol it loaded stays visible too, so comparing two (itching: yeast or
  // BV) does not evict one and make the model load it again (blind run 2: load, evict, reload).
  const req = st.request?.productId;
  const other = st.protocols.filter((p) => p !== req).at(-1);
  const shown = (req ? [...(st.request!.from === "symptoms" && other ? [other] : []), req] : st.protocols.slice(-2)).filter((p) => st.protocols.includes(p) || p === req);
  const protocols = shown.map((p) => loadSkill(p) ?? "").filter(Boolean).join("\n\n");
  const convo = s.lines.map((l) => `${l.role === "patient" ? "Patient" : "You"}: ${l.text}`).join("\n");
  // Stable parts first (the protocol index, then the loaded protocols and records), so the provider
  // can reuse the cached prefix across steps; today's date and the chat change, so they go last.
  return [
    `PROTOCOLS (load_protocol to read one):\n${skillIndex()}`,
    protocols ? `LOADED PROTOCOLS:\n${protocols}` : "",
    d ? `RECORDS (read with consent):\n${renderDigest(d).slice(0, 9000)}` : "",
    `TODAY: ${s.start.asOf} (${s.start.timeZone}). Sign-up: first name "${s.start.patient.name}", state ${s.start.patient.state || "not given"}.${s.inline ? " This consult came with its request and records: no identity, consent or search is needed." : ""}`,
    `CHART:\n${renderState(st, s.start.asOf, !!s.inline)}`,
    endingsLine(s),
    `CONVERSATION:\n${convo}`,
    results.length ? `THIS TURN SO FAR (your tool calls and their results):\n${results.join("\n")}` : "",
    "Your next step:",
  ].filter(Boolean).join("\n\n");
}

/** Optional per-step trace (HARNESS_TRACE=<dir>): one JSON line per agent step in <dir>/<session>.jsonl
 *  with the context the model saw, its tool calls with arguments, each result, time and tokens. A
 *  turn that went wrong can then be read, or its step replayed, without running the consult again.
 *  The first row of each file also holds a header (src/agent/trace-meta.ts): the exact model of every
 *  call, the versions of the protocols, rules and prompts, and the state of every flag.
 *  Off by default; the file holds patient text, so the directory must stay out of the repository. */
async function trace(s: Session, row: Record<string, unknown>): Promise<void> {
  const dir = process.env.HARNESS_TRACE;
  if (!dir) return;
  try {
    const fs = await import("node:fs");
    fs.mkdirSync(dir, { recursive: true });
    const file = `${dir}/${s.id.replace(/[^\w.-]/g, "_")}.jsonl`;
    // The first row of a session's file carries the build header: exact models, protocol and rule
    // versions, flag states. Every row carries its id (still one line per step).
    const meta = traceMeta(SYSTEM);
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), session: s.id, turn: s.state.turn, meta: meta.id, ...(fs.existsSync(file) ? {} : { header: meta }), ...row })}\n`);
  } catch { /* a trace never breaks a consult */ }
}

/** The agent could not finish this turn (time limit, failed steps, step limit). If something is
 *  still open, code asks it, in the patient's language: the screen's open warning-sign question
 *  first, else up to two items still needed. Nothing is decided here. Nothing open, or the previous
 *  turn was already held → null (the caller hands off to a physician): a stuck agent is not kept
 *  talking. */
async function holdingReply(c: Ctx): Promise<TurnOut | null> {
  const { s } = c;
  const st = s.state;
  const flag = screenAskFor(st);
  // A second stuck turn in a row hands off, except that the screen's question, when one is due, is
  // asked first (it is limited per consult, so this cannot repeat without end).
  if (st.heldTurn && st.heldTurn === st.turn - 1 && !(askFirst() && flag)) return null;
  const need = rankNeeds(stillNeeded(st, s.start.asOf, !!s.inline)).filter((x) => !isChangeItem(x)).slice(0, 2);
  const ask = flag || (need.length ? `Thanks for your patience. ${patientAsk(need)}` : typedAskMarked(st));
  if (!ask) return null;
  offerNotSent(st);
  let out: string;
  try { out = flag ? ask : await localize(c, ask); } catch { return null; }
  if (!out.trim()) return null;
  st.heldTurn = st.turn;
  if (flag) { st.redFlagLastTurn = st.turn; st.redFlagAsked++; }
  c.turnNotes.push(`agent did not finish: code-written question sent (${flag ? "screen question" : need.join("; ").slice(0, 120)})`);
  s.lines.push({ role: "assistant", text: out });
  return { reply: out, decision: null };
}

/** One patient message → the clinic's reply (and a decision when the consult ends). Never throws. */
export async function runTurn(s: Session, text: string, deps: Deps): Promise<TurnOut> {
  if (s.decided) return { reply: "This consult is already complete.", decision: s.decided };
  const st = s.state;
  st.turn++;
  s.lines.push({ role: "patient", text });
  const c: Ctx = { s, deps, turnNotes: [], cost: 0, patientText: s.lines.filter((l) => l.role === "patient").map((l) => l.text).join("\n"), emergency: null, t0: Date.now(), blocks: 0 };
  const t0 = Date.now();
  const log = (phase: string, note?: string) => s.log.push({ reply: st.turn, phase, costUsd: c.cost, note });
  // The safety screen runs on every message, in parallel with the agent's first step.
  const recent = s.lines.slice(-7, -1).map((l) => `${l.role === "patient" ? "Patient" : "Clinic"}: ${l.text}`).join("\n");
  const ctxLine = [st.request && `request ${st.request.productId}`, digestOf(s) && "records on file", ...Object.entries(st.answers).slice(0, 12).map(([k, a]) => `${k}: ${a.answer}`)].filter(Boolean).join("; ");
  // A message the screen failed on earlier is screened again with this one (fail closed: see unscreened).
  const latest = [...st.unscreened, text].join("\n");
  // P0 lock. A safety question raised on an earlier message stays open until the screen, shown the
  // question and what the patient wrote since, says it is settled (or the consult turns urgent). A
  // message about something else does not clear it, and neither does a screen that fails.
  const openQ = askFirst() ? st.redFlagAsk?.trim() || null : null;
  const since = openQ ? s.lines.filter((l) => l.role === "patient").slice(Math.max(0, st.redFlagSince)).map((l) => l.text).join("\n") : "";
  const screening = (deps.screen ?? defaultScreen)({ latest, recent, context: ctxLine, ...(openQ ? { open: { question: openQ, since } } : {}) }).then(
    (r) => {
      c.cost += r.costUsd; st.unscreened = [];
      const ask = r.out.ask?.trim() || null;
      if (r.out.urgent) st.redFlagAsk = null;
      else if (openQ && r.out.settled !== true) { st.redFlagAsk = ask ?? openQ; c.turnNotes.push("screen: the safety question is still open"); }
      else {
        if (openQ) c.turnNotes.push("screen: the open safety question is settled");
        st.redFlagAsk = ask;
        if (askFirst()) { st.redFlagAsked = 0; st.redFlagSince = ask ? st.turn : 0; }
      }
      if (st.redFlagAsk) c.turnNotes.push(`screen: open question: ${st.redFlagAsk.slice(0, 160)}`);
      return r.out;
    },
    (e) => { st.unscreened.push(text); c.turnNotes.push(`safety screen failed: ${e instanceof Error ? e.message.slice(0, 80) : e}`); return null; });
  const screened = async (): Promise<TurnOut | null> => {
    const sc = await screening;
    if (sc?.urgent) { log("screen", `urgent: ${sc.what} ("${sc.quote}")`); return end(c, urgentDecision(`${sc.what} ("${sc.quote}")`), URGENT, null, "urgent_screen"); }
    return null;
  };
  let flushTrace: (ended?: string) => Promise<void> = async () => {};
  const finish = async (out: TurnOut, phase: string) => { await flushTrace(`${phase}${out.decision ? `:${out.decision.outcome}` : ""}`); log(phase, [...c.turnNotes, `${Date.now() - t0} ms`].join(" | ")); return out; };
  try {
    if (st.turn > MAX_MESSAGES) return finish((await screened()) ?? (await end(c, defer(`The consult passed ${MAX_MESSAGES} patient messages without a decision; a physician takes over.`), HANDOFF, null, "message_limit")), "limit");
    const results: string[] = [];
    let failures = 0;
    // A safety question open from an earlier message: the screen finishes before anything else is
    // done with this message. Urgent → urgent care. Still open → code puts it again, first and
    // alone (the agent's step is not run: nothing routine goes ahead of it); already put the allowed
    // number of times → urgent care, with its own reason. Settled → the turn goes on as usual.
    if (openQ) {
      const u = await screened();
      if (u) return finish(u, "screen");
      const still = st.redFlagAsk?.trim();
      if (still) {
        if (st.redFlagAsked < MAX_SCREEN_ASKS) return finish(await sendScreenAsk(c, still, "still unanswered: asked again before anything else"), "reply");
        return finish(await end(c, urgentDecision(`a safety question that could point to an emergency was put to the patient ${MAX_SCREEN_ASKS} times and is still unanswered (${still.slice(0, 200)})`), URGENT_UNCLEAR, null, "safety_question_unanswered"), "screen");
      }
    }
    // The patient asked for a person on an earlier message and the hand-off waited for the safety
    // question: it goes out now (unless a hard stop makes the ending a decline: the agent decides).
    if (st.wantsHuman && flagOn("EXIT_MASK")) {
      const x = await humanExit(c);
      if (typeof x !== "string") return finish(x, "decide:defer_to_physician");
      results.push(x);
    }
    // The same tool call with the same arguments, made twice in one turn, cannot return anything new:
    // it is not run again, and the model is told to move on (blind run 2: load, evict, reload).
    const made = new Set<string>();
    const repeated = (call: ToolCall): boolean => {
      const key = JSON.stringify([call.tool, call.chart ?? call.search ?? call.protocol ?? null]);
      if (made.has(key)) { c.turnNotes.push(`repeat call: ${call.tool}`); return true; }
      made.add(key);
      return false;
    };
    // The same check refusing again and again (a near-miss quote, a field that will not validate)
    // burns the turn. A refusal is keyed by its tool and wording with the quoted and numeric parts
    // removed: the second time, the model is told to ask the patient; the third ends the turn with a
    // code-written question.
    const refusals = new Map<string, number>();
    const refusedAgain = (tool: string, result: string): number => {
      const parts = result.match(/refused[^.;]*|not recorded[^.;]*|not changed[^.;]*|is not a [^.;]*|not sent[^.;]*/gi) ?? [];
      let worst = 0;
      for (const p of new Set(parts.map((x) => `${tool}:${x.replace(/"[^"]*"|\d+/g, "").trim().slice(0, 60)}`))) { const n = (refusals.get(p) ?? 0) + 1; refusals.set(p, n); worst = Math.max(worst, n); }
      return worst;
    };
    let stepTrace: (Record<string, unknown> & { before: number }) | null = null;
    const flush = async (ended?: string) => { if (stepTrace) { const { before, ...row } = stepTrace; stepTrace = null; await trace(s, { ...row, results: results.slice(before), ...(ended ? { ended } : {}) }); } };
    flushTrace = flush;
    for (let i = 0; i < MAX_STEPS; i++) {
      await flush();
      let step: Step;
      // A turn that has run long gets a plain note: the patient is waiting.
      const spent = Date.now() - t0;
      if (i > 0 && spent > TURN_HARD_MS) {
        c.turnNotes.push(`turn time limit (${Math.round(spent / 1000)} s)`);
        const u = await screened();
        if (u) return finish(u, "screen");
        const held = await holdingReply(c);
        if (held) return finish(held, "held");
        return finish(await lastResort(c, `The turn ran past ${TURN_HARD_MS / 1000} s; a physician reviews the consult.`, "time_limit"), "time");
      }
      if (i > 0 && spent > TURN_SOFT_MS && !results.some((r) => r.startsWith("(time:"))) results.push(`(time: this turn has taken ${Math.round(spent / 1000)} s and the patient is waiting: reply now, or submit if the decision is ready)`);
      const before = results.length;
      const user = contextFor(c, results);
      const ts = Date.now();
      // The endings this step can choose, worked out before the step (see openEndings).
      const endings = openEndings(s).open;
      try {
        const r = await (deps.step ?? defaultStep)(SYSTEM, user, { endings });
        c.cost += r.costUsd;
        c.turnNotes.push(`step ${i + 1} ${Date.now() - ts} ms: ${r.value.calls.map((x) => x.tool).join(", ") || "no call"}`);
        step = r.value;
        stepTrace = { step: i + 1, ms: Date.now() - ts, usage: r.usage ?? null, costUsd: r.costUsd, context: user, endings, thought: step.thought, calls: step.calls, before };
      } catch (e) {
        await trace(s, { step: i + 1, ms: Date.now() - ts, error: e instanceof Error ? e.message.slice(0, 200) : String(e), context: user });
        if (process.env.HARNESS_STEP_DUMP) { const fs = await import("node:fs"); fs.mkdirSync(process.env.HARNESS_STEP_DUMP, { recursive: true }); fs.writeFileSync(`${process.env.HARNESS_STEP_DUMP}/step-${s.id}-${st.turn}-${i}.txt`, `${SYSTEM}\n=====\n${contextFor(c, results)}`); }
        c.turnNotes.push(`agent step failed: ${e instanceof Error ? e.message.slice(0, 100) : e}`);
        if (++failures < 2) continue;
        const u = await screened();
        if (u) return finish(u, "screen");
        if (!s.lines.some((l) => l.role === "assistant")) { const out = await localize(c, FIRST_FALLBACK); s.lines.push({ role: "assistant", text: out }); return finish({ reply: out, decision: null }, "fallback"); }
        const held = await holdingReply(c);
        if (held) return finish(held, "held");
        return finish(await lastResort(c, "The assistant could not continue the consult; a physician reviews it."), "fallback");
      }
      st.steps++;
      if (!step.calls.length) { results.push("(no tool call: call reply or submit_decision to end your turn)"); continue; }
      // A search result (or a refusal) is read by the agent before it says anything to the patient:
      // a reply or decision later in the same step is not sent; the next step sees the result.
      let lookFirst = false;
      let humanNote = false;
      for (const call of step.calls) {
        const tag = `${call.tool}`;
        if (lookFirst && (call.tool === "reply" || call.tool === "submit_decision")) { results.push(`(${call.tool} not sent: read the ${humanNote ? "note on wants_human" : "search result"} above first, then call it again)`); break; }
        if ((call.tool === "update_chart" || call.tool === "search_records" || call.tool === "load_protocol") && repeated(call)) results.push(`${tag} → not run again: you already made this exact call in this turn, and its result is above. Do not repeat it: reply to the patient, or submit_decision if the decision is ready`);
        else if (call.tool === "update_chart" && call.chart) {
          const hadHuman = st.wantsHuman;
          const pre = await checkTyped(c, call.chart);
          results.push(`${tag} → ${applyChart(c, pre.chart)}${pre.said.length ? ` ${pre.said.join(" ")}` : ""}`);
          if (pre.said.some((x) => x.startsWith("wants_human not recorded"))) lookFirst = humanNote = true;
          // The patient asked for a person, in their own words (checked): code ends the consult in a
          // hand-off at once. The safety screen's verdict and its open question still come first, and
          // a hard stop on the chart makes the ending a decline (the agent is told, and decides).
          if (!hadHuman && st.wantsHuman && flagOn("EXIT_MASK")) {
            const u = await screened();
            if (u) return finish(u, "screen");
            const due = screenAskDue(st);
            if (due) return finish(await sendScreenAsk(c, due, "the hand-off waits a turn"), "reply");
            const x = await humanExit(c);
            if (typeof x !== "string") return finish(x, "decide:defer_to_physician");
            results.push(x);
            lookFirst = humanNote = true;
          }
        }
        else if (call.tool === "search_records" && call.search) { const res = await searchTool(c, call.search); results.push(`${tag} → ${res}`); if (!res.startsWith("records were provided")) lookFirst = true; }
        else if (call.tool === "load_protocol" && call.protocol) results.push(`${tag}(${call.protocol.product_id}) → ${protocolTool(c, call.protocol)}`);
        else if (call.tool === "reply" && call.reply) {
          if (c.emergency) return finish(await end(c, urgentDecision(c.emergency), URGENT, null, "urgent_agent"), "emergency");
          const u = await screened();
          if (u) return finish(u, "screen");
          // The screen's open question goes out first; the agent's reply waits a turn.
          const due = screenAskDue(st);
          if (due) return finish(await sendScreenAsk(c, due, "the agent's reply waits a turn"), "reply");
          // Block budget: the first refused reply or decision of a turn comes back with its reason
          // for one retry; a second block sends the fixed question instead (length counts like any
          // other reason).
          const r = await replyTool(c, call.reply.text, c.blocks);
          if ("done" in r) return finish(r.done, "reply");
          c.blocks++;
          results.push(r.result);
          break;
        } else if (call.tool === "submit_decision" && call.decision) {
          const u = await screened();
          if (u) return finish(u, "screen");
          if (c.emergency) return finish(await end(c, urgentDecision(c.emergency), URGENT, null, "urgent_agent"), "emergency");
          // The endings offered to this step were worked out before its chart updates. When an update
          // in this same step opened an ending that was closed, and the model submitted one of those
          // it was offered, it chose without seeing its real options: it chooses again, with all of
          // them. (An ending it was not offered is handled by the checks at submit, as before.)
          const opened = call.decision.outcome === "urgent_care" ? [] : openEndings(s).open.filter((o) => !endings.includes(o));
          if (opened.length && endings.includes(call.decision.outcome)) {
            c.turnNotes.push(`ending chosen under an outdated list (${call.decision.outcome}; opened since: ${opened.join(", ")}): asked again`);
            results.push(`(submit_decision(${call.decision.outcome}) not sent: your chart update in this step opened ${opened.join(", ")}, which this step could not choose. Submit the ending you intend now.)`);
            break;
          }
          // The screen's open question goes out before any routine ending (hand-off, out of scope,
          // decline, prescription, more needed): the ending waits a turn. Urgent care never waits.
          const due = call.decision.outcome === "urgent_care" ? null : screenAskDue(st);
          if (due) return finish(await sendScreenAsk(c, due, `ending waits a turn: ${call.decision.outcome}`), "reply");
          const r = await submitTool(c, call.decision);
          if ("done" in r) return finish(r.done, `decide:${r.done.decision?.outcome}`);
          results.push(`submit_decision(${call.decision.outcome}) → ${r.result}`);
          if (r.result.startsWith("refused:") && ++c.blocks >= 2) {
            c.turnNotes.push("block budget used: second refused action this turn, code-written question sent");
            const held = await holdingReply(c);
            if (held) return finish(held, "held");
            return finish(await lastResort(c, "The assistant could not continue the consult; a physician reviews it."), "fallback");
          }
          break;
        } else results.push(`${tag} → refused: fill the "${call.tool === "update_chart" ? "chart" : call.tool === "search_records" ? "search" : call.tool === "load_protocol" ? "protocol" : call.tool}" field`);
      }
      let worst = 0;
      for (let k = before; k < results.length; k++) {
        const n = refusedAgain(results[k]!.split(/[ (]/)[0]!, results[k]!);
        if (n === 2) results[k] += " (This check has now refused twice in this turn. Do not try it again: ask the patient for what you need in your reply.)";
        worst = Math.max(worst, n);
      }
      if (worst >= 3) {
        c.turnNotes.push("refusal loop: the same check refused 3 times");
        const u = await screened();
        if (u) return finish(u, "screen");
        const held = await holdingReply(c);
        if (held) return finish(held, "held");
        return finish(await lastResort(c, "The assistant could not continue the consult; a physician reviews it."), "fallback");
      }
    }
    const u = await screened();
    if (u) return finish(u, "screen");
    const held = await holdingReply(c);
    if (held) return finish(held, "held");
    return finish(await end(c, defer(`The assistant did not finish its turn in ${MAX_STEPS} steps; a physician reviews it.`), HANDOFF, null, "step_limit"), "limit");
  } catch (e) {
    c.turnNotes.push(`error: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    return finish(await end(c, defer("Unexpected error during the consult; handed to a physician."), HANDOFF, null, "error"), "error");
  }
}

export const costOf = (s: Session) => s.log.reduce((a, l) => a + l.costUsd, 0);
