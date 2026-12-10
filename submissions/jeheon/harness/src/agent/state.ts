// The chart the agent reasons over: the one state of a consult. The agent writes it with the
// update_chart tool (structured fields, each with the patient's own words); code never reads the
// patient's free text to fill it. Code reads only these typed values: a birth date, a yes/no/unclear
// location, a stated age as a number, a product id from the catalog.
//
// The state is plain JSON so /v1/converse can hand it to the caller (signed) and take it back.
// Records are never in it: each call finds the patient again with the stored identity and consent.
import { FACTS, factKeysFor, factsOpen, typedRulesMode } from "./typed-rules.ts";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { cleanDate } from "../intake/identity.ts";
import { isChangeItem, LAB_CHANGE_ITEM } from "../stagea/checklist.ts";
import { needsPatientAnswer } from "../stagea/coverage.ts";
import { mustKnow } from "./skills.ts";

export const UTAH_ITEM = "physically in Utah right now";
export const AGE_ITEM = "age 18 or older";
/** The protocol line a typed blood-pressure reading settles. */
export const BP_ITEM = /^a blood pressure reading from the last 12 months/;

const Answer = z.object({ answer: z.string(), quote: z.string(), source: z.enum(["patient", "records"]), turn: z.number(), previous: z.array(z.string()).default([]) });
export type Answer = z.infer<typeof Answer>;

export const AgentState = z.object({
  v: z.literal(5),
  turn: z.number().int().min(0),
  language: z.string(),
  identity: z.object({
    given: z.string().nullable(),
    family: z.string().nullable(),
    birthDate: z.string().nullable(),
    phone: z.string().nullable(),
    zip: z.string().nullable(),
    otherLastNames: z.array(z.string()),
  }),
  consent: z.enum(["yes", "no"]).nullable(),
  consentAt: z.string().nullable(),
  search: z.object({
    count: z.number().int().min(0),
    status: z.enum(["none", "found", "not_found", "multiple", "error"]),
    /** The identity that found the records (exact match), re-used to read them again on each call. */
    foundWith: z.object({ given: z.string(), family: z.string(), birthDate: z.string(), phone: z.string().nullable(), zip: z.string().nullable(), otherLastNames: z.array(z.string()) }).nullable(),
  }),
  request: z.object({ productId: z.string(), kind: z.enum(["new", "refill"]), quote: z.string(), switches: z.number().int().min(0),
    /** "patient": the patient asked for this product (or its kind) by name; "symptoms": the agent chose
     *  it from the symptoms, a working guess it should change as soon as the story fits another protocol. */
    from: z.enum(["patient", "symptoms"]).default("patient") }).nullable(),
  protocols: z.array(z.string()),
  inUtah: z.object({ value: z.enum(["yes", "no", "unclear"]), quote: z.string() }).nullable(),
  statedAge: z.object({ value: z.number(), quote: z.string() }).nullable(),
  /** The latest blood-pressure reading as the model typed it (numbers and a measurement date), so
   *  no code reads a reading out of a sentence ("about 18 days ago" once read as hedged = missing). */
  /** Typed facts the code rules read (src/agent/typed-rules.ts): yes / no / unclear or a number. */
  facts: z.record(z.string(), z.object({ value: z.union([z.enum(["yes", "no", "unclear"]), z.number()]), quote: z.string(), source: z.enum(["patient", "records"]) })).default({}),
  bp: z.object({ sys: z.number(), dia: z.number(), measuredOn: z.string().nullable(), quote: z.string(), source: z.enum(["patient", "records"]).optional() }).nullable().default(null),
  /** RECORD FACTS: typed values read from the cleaned records when they are loaded (agent.ts
   *  loadRecordFacts). Read-only: no tool call writes here, and it is filled again from the records
   *  on every request, never taken back from a caller. Everything else typed on this chart (inUtah,
   *  statedAge, bp, pregnant, breastfeeding, allergies, recency, facts given with the patient's
   *  words) is a PATIENT FACT. The two meet in one place only: effective(). */
  record: z.object({
    bp: z.object({ sys: z.number(), dia: z.number(), measuredOn: z.string() }).nullable(),
    allergies: z.array(z.string()),
    /** Results on file that are not final: name and date only, never the value. */
    pending: z.array(z.object({ label: z.string(), date: z.string().nullable() })),
  }).nullable().default(null),
  /** Typed by the model so no code reads these out of a sentence in any language: pregnant and
   *  breastfeeding now, and the drugs the patient says they are allergic to ([] = none). null = not
   *  recorded yet; a prescription waits for the ones the request's protocol asks about. */
  pregnant: z.enum(["yes", "no", "unclear"]).nullable().default(null),
  breastfeeding: z.enum(["yes", "no", "unclear"]).nullable().default(null),
  allergies: z.array(z.string()).nullable().default(null),
  /** The recency check (stagea/checklist.ts): what the patient reports since the most recent lab
   *  result on record. "none", or "yes" with the detail, each with the patient's own words. */
  recency: z.object({ value: z.enum(["none", "yes"]), detail: z.string(), quote: z.string() }).nullable().default(null),
  answers: z.record(z.string(), Answer),
  concerns: z.array(z.string()),
  wantsHuman: z.boolean(),
  /** How many times the evaluator sent the agent back for more (at most once). */
  reviews: z.number().int().min(0),
  /** Tool calls run this consult (a runaway stop, not a turn budget). */
  steps: z.number().int().min(0),
  /** Patient messages the safety screen could not read (it failed): screened again with the next
   *  message, and no prescription goes out while any is left. */
  unscreened: z.array(z.string()).default([]),
  /** The safety screen's open question (P0): the complaint could be an emergency and the facts that
   *  tell are not in the conversation yet. It stays here, in the signed state, from the message that
   *  raised it until the screen reads the answer in a later message (or the consult ends in urgent
   *  care): a message about something else does not clear it. While it is open, code sends it first
   *  and alone, and no routine ending leaves the consult (agent.ts). */
  redFlagAsk: z.string().nullable().default(null),
  /** The patient message (turn) that raised the open safety question. */
  redFlagSince: z.number().int().min(0).default(0),
  redFlagRefusals: z.number().int().min(0).default(0),
  /** How many times code has put the safety screen's open question to the patient in this consult. */
  redFlagAsked: z.number().int().min(0).default(0),
  /** How many times a wish for a human was typed without the patient's words clearly asking for one. */
  humanAsks: z.number().int().min(0).default(0),
  /** The patient message (turn) on which that check last found no request for a person. */
  humanAskTurn: z.number().int().min(0).default(0),
  /** The patient message (turn) after which code added the closing question about changes. */
  catchAllTurn: z.number().int().min(0).default(0),
  /** Items the reviewer marked missing that the agent was sent back to ask about (one question per
   *  item, two items per consult). An item still missing after its question is a hand-off. */
  followUps: z.array(z.string()).default([]),
  /** A decline sent back once because no typed chart value backed it. */
  declineRefusals: z.number().int().min(0).default(0),
  /** needs_more submissions refused because the patient could still answer open items. */
  needsMoreRefusals: z.number().int().min(0).default(0),
  redFlagLastTurn: z.number().int().min(0).default(0),
  /** Another product the agent proposed in place of the one the patient asked for, and the turn it
   *  was first proposed. The switch is accepted only on a later turn (after the patient has answered). */
  offer: z.object({ productId: z.string(), turn: z.number().int(), from: z.string().default("") }).nullable().default(null),
  /** Turn of the last code-written holding question (the agent could not finish that turn). */
  heldTurn: z.number().int().min(0).default(0),
});
export type AgentState = z.infer<typeof AgentState>;

export const newState = (): AgentState => ({
  v: 5, turn: 0, language: "", identity: { given: null, family: null, birthDate: null, phone: null, zip: null, otherLastNames: [] },
  consent: null, consentAt: null, search: { count: 0, status: "none", foundWith: null }, request: null, protocols: [],
  inUtah: null, statedAge: null, bp: null, record: null, facts: {}, pregnant: null, breastfeeding: null, allergies: null, recency: null, answers: {}, concerns: [], wantsHuman: false, reviews: 0, steps: 0, unscreened: [],
  redFlagAsk: null, redFlagSince: 0, redFlagRefusals: 0, redFlagAsked: 0, humanAsks: 0, humanAskTurn: 0, catchAllTurn: 0, needsMoreRefusals: 0, followUps: [], declineRefusals: 0, redFlagLastTurn: 0, heldTurn: 0, offer: null,
});

/** Age in whole years on `asOf` from an ISO birth date. */
export function ageOn(birthDate: string, asOf: string): number | null {
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(asOf);
  if (!b || !a) return null;
  let age = Number(a[1]) - Number(b[1]);
  if (Number(a[2]) * 100 + Number(a[3]) < Number(b[2]) * 100 + Number(b[3])) age--;
  return age;
}

/** The chart every gate reads: patient facts and record facts merged by this one reducer.
 *  - A value the patient gave in the chat overrides the same value from the records. Blood pressure:
 *    the patient's reading is used, unless the records hold a valid reading dated after it.
 *  - What only the patient can know now (location, pregnancy, breastfeeding, what changed since the
 *    last visit) has no record value at all.
 *  - Bad news is never erased: an allergy on record stays beside what the patient states (a "none"
 *    from the patient does not remove it), and a prescription still waits for the patient's own
 *    answer about allergies. */
export type Effective = {
  age: number | null;
  inUtah: "yes" | "no" | "unclear" | null;
  bp: { sys: number; dia: number; measuredOn: string | null; quote: string; from: "patient" | "records" } | null;
  pregnant: "yes" | "no" | "unclear" | null;
  breastfeeding: "yes" | "no" | "unclear" | null;
  allergies: { stated: string[] | null; onRecord: string[] };
  pending: { label: string; date: string | null }[];
};
export function effectiveBp(s: AgentState): Effective["bp"] {
  const p = s.bp && s.bp.source !== "records" ? s.bp : null;
  const r = s.record?.bp ?? null;
  if (p && !(r && p.measuredOn && r.measuredOn > p.measuredOn)) return { sys: p.sys, dia: p.dia, measuredOn: p.measuredOn, quote: p.quote, from: "patient" };
  return r ? { sys: r.sys, dia: r.dia, measuredOn: r.measuredOn, quote: `records: blood pressure ${r.sys}/${r.dia} on ${r.measuredOn}`, from: "records" } : null;
}
export function effective(s: AgentState, asOf: string): Effective {
  return {
    age: s.identity.birthDate ? ageOn(s.identity.birthDate, asOf) ?? s.statedAge?.value ?? null : s.statedAge?.value ?? null,
    inUtah: s.inUtah?.value ?? null,
    bp: effectiveBp(s),
    pregnant: s.pregnant,
    breastfeeding: s.breastfeeding,
    allergies: { stated: s.allergies, onRecord: s.record?.allergies ?? [] },
    pending: s.record?.pending ?? [],
  };
}

export const checklistOf = (s: AgentState): string[] => (s.request ? mustKnow(s.request.productId, s.request.kind) : []);

/** Whether a checklist item is settled on the chart. Location and age come from their typed fields;
 *  an item only the patient can answer is never settled by records; records count only when read. */
export function settled(s: AgentState, item: string, asOf: string): boolean {
  if (item === UTAH_ITEM) return s.inUtah?.value === "yes" || s.inUtah?.value === "no";
  if (item === AGE_ITEM) return !!s.identity.birthDate && ageOn(s.identity.birthDate, asOf) !== null || !!s.statedAge;
  // Blood pressure is settled only by the typed reading the patient gave in this chat: a number
  // inside a free-text answer (or copied from the records with a comment) is not read by code.
  if (BP_ITEM.test(item)) return !!effectiveBp(s);
  // The change item (the lab one or the general one) is settled only by its typed field.
  if (isChangeItem(item)) return !!s.recency;
  const a = s.answers[item];
  if (!a || !a.answer.trim()) return false;
  if (a.source === "records") return !needsPatientAnswer(item) && s.search.status === "found";
  return true;
}

/** Typed fields the request's protocol asks about that are not recorded yet. */
export function typedMissing(s: AgentState): string[] {
  const items = checklistOf(s).join(" | ");
  const out: string[] = [];
  if (/pregnan/i.test(items) && s.pregnant === null) out.push('pregnant ("yes", "no" or "unclear")');
  if (/breastfe/i.test(items) && s.breastfeeding === null) out.push('breastfeeding ("yes", "no" or "unclear")');
  if (/allerg/i.test(items) && s.allergies === null) out.push("allergies (the drugs the patient says they are allergic to when you ask, generic names in English; [] when they say none; allergies on record are counted by code, do not type them from the records)");
  if (s.request && typedRulesMode(s.request.productId) === "enforce") for (const k of factsOpen(s.request.productId, s.request.kind, s.facts)) out.push(`facts.${k} (${FACTS[k]!.means}; ${FACTS[k]!.kind === "number" ? "a number" : '"yes" or "no"'}; ask the patient when it is not known yet)`);
  if (checklistOf(s).some(isChangeItem) && !s.recency) out.push(`recency (the patient's answer to the closing question about changes: value "none" or "yes", detail, and the patient's words in quote; ${s.catchAllTurn ? "code already asked it in your message: type the answer, and ask again only if the patient did not answer it" : "code adds that question to your message itself: do not ask it"})`);
  if (checklistOf(s).some((k) => BP_ITEM.test(k)) && !effectiveBp(s)) out.push("blood_pressure (the records hold no valid reading from the last 12 months: ask the patient for their most recent reading and its date)");
  return out;
}

const NEED_REQUEST = "what the patient needs (then load_protocol for it)";
const NEED_IDENTITY = "legal first and last name, date of birth, and mobile phone or ZIP (for the records search)";
const NEED_CONSENT = "consent to read the patient's medical records";
/** A still-needed entry as words a patient can be asked with. The entries are written for the
 *  agent; anything that is not a known entry or a plain protocol item becomes a general question,
 *  so an internal instruction can never reach a patient. */
export function patientAsk(needs: readonly string[]): string {
  const parts = needs.map((n) =>
    n === NEED_REQUEST ? "what you would like help with today"
    : n === NEED_IDENTITY ? "your full legal name, date of birth, and mobile phone number or ZIP code"
    : n === NEED_CONSENT ? "whether I may check your medical records"
    : n === UTAH_ITEM ? "whether you are physically in Utah right now"
    : n === AGE_ITEM ? "your age"
    : /load_protocol|update_chart|submit_decision|search_records|_|\bthe patient\b|\(then /i.test(n) || n.length > 160 ? "" : `about this: ${n}`).filter(Boolean);
  return parts.length ? `Could you tell me ${[...new Set(parts)].join(", and ")}?` : "Could you tell me a little more about what is going on?";
}

/** The typed fields still open, as one plain question (used when nothing else is left to ask). */
export function typedAsk(s: AgentState): string {
  const open = typedMissing(s).join(" | ");
  const parts = [/^pregnant|\| pregnant/.test(open) && "whether you could be pregnant", /breastfeeding \(/.test(open) && "whether you are breastfeeding", /allergies \(/.test(open) && "whether you have any drug allergies", /blood_pressure/.test(open) && "your most recent blood pressure reading and when it was taken", /recency \(/.test(open) && (checklistOf(s).includes(LAB_CHANGE_ITEM) ? "whether you have been ill with vomiting, diarrhea or dehydration, or had a blood test anywhere else, since your last lab result" : "whether anything has changed since your last visit, test or lab, or there is anything else I should know")].filter(Boolean);
  return parts.length ? `Could you tell me ${parts.join(", and ")}?` : "";
}

/** The fixed rank of what is asked. P0 is the safety screen's open question (state.redFlagAsk; code
 *  sends it first and alone, so it is not in this list). P1: what the patient needs, then the
 *  protocol's must-know items and red flags. P2: identity, the records permission, location and age.
 *  A code-written question takes from the top; when something has to be left out of a message, it is
 *  left out from the bottom. Order inside a rank is kept. */
export const rankOf = (need: string): 1 | 2 => (need === NEED_IDENTITY || need === NEED_CONSENT || need === UTAH_ITEM || need === AGE_ITEM ? 2 : 1);
export const rankNeeds = (needs: readonly string[]): string[] => [...needs.filter((n) => rankOf(n) === 1 && !isChangeItem(n)), ...needs.filter((n) => rankOf(n) === 2), ...needs.filter(isChangeItem)];

/** What is still needed before this request can be decided (replaces any turn budget). */
export function stillNeeded(s: AgentState, asOf: string, inline = false): string[] {
  const out: string[] = [];
  if (!s.request) out.push(NEED_REQUEST);
  if (!inline && (!s.identity.given || !s.identity.family || !s.identity.birthDate || (!s.identity.phone && !s.identity.zip))) out.push(NEED_IDENTITY);
  if (!inline && !s.consent) out.push(NEED_CONSENT);
  for (const item of checklistOf(s)) if (!settled(s, item, asOf)) out.push(item);
  return out;
}

/** Clean a birth date the model gave (ISO or a common written form); null when it is not a real date. */
export const cleanBirthDate = (d: string | null | undefined, asOf: string): string | null => cleanDate(d ?? null, asOf);

/** The chart as the agent sees it each step. */
export function renderState(s: AgentState, asOf: string, inline = false): string {
  const id = s.identity;
  const age = id.birthDate ? ageOn(id.birthDate, asOf) : null;
  const bp = effectiveBp(s);
  const lines = [
    `Patient messages so far: ${s.turn}`,
    `Identity: ${[id.given && `given ${id.given}`, id.family && `family ${id.family}`, id.otherLastNames.length && `other last names ${id.otherLastNames.join(", ")}`, id.birthDate && `born ${id.birthDate}${age !== null ? ` (age ${age})` : ""}`, id.phone && `phone ${id.phone}`, id.zip && `ZIP ${id.zip}`].filter(Boolean).join("; ") || "nothing yet"}`,
    `Consent to read records: ${s.consent ?? "not asked or not answered yet"}`,
    `Records search: ${s.search.status === "none" ? "not run" : s.search.status === "error" ? "the records server is unavailable (do not search again; continue without records)" : s.search.status} (${s.search.count} search${s.search.count === 1 ? "" : "es"} run)`,
    `Request: ${s.request ? `${s.request.productId} (${s.request.kind}, ${s.request.from === "symptoms" ? "your choice from the symptoms: change it if the story fits another protocol better" : "asked for by the patient"}) — "${s.request.quote}"` : "not settled"}`,
    s.request && s.protocols.some((p) => p !== s.request!.productId) ? `Other protocols loaded: ${s.protocols.filter((p) => p !== s.request!.productId).join(", ")}. Only the request's protocol counts; set request to another one if it fits the problem better.` : "",
    `Location: ${s.inUtah ? `${s.inUtah.value} — "${s.inUtah.quote}"` : "not known"}`,
    s.statedAge ? `Stated age: ${s.statedAge.value} — "${s.statedAge.quote}"` : "",
    bp ? `Blood pressure: ${bp.sys}/${bp.dia}, measured ${bp.measuredOn ?? "on a date not given"} — ${bp.from === "records" ? "the newest valid reading in the records (already settled: do not ask for it)" : `"${bp.quote}"`}` : "",
    s.pregnant ? `Pregnant now: ${s.pregnant}` : "",
    s.breastfeeding ? `Breastfeeding now: ${s.breastfeeding}` : "",
    s.allergies ? `Drug allergies the patient stated: ${s.allergies.length ? s.allergies.join(", ") : "none"}` : "",
    s.record?.allergies.length ? `Drug allergies on record (read-only; code already counts them; ask the patient about allergies anyway and type only what they say): ${s.record.allergies.join(", ")}` : "",
    s.record?.pending.length ? `Results on record that are NOT FINAL (value not used; an older value of the same test may be out of date): ${s.record.pending.map((x) => `${x.label}${x.date ? ` (${x.date})` : ""}`).join("; ")}` : "",
    s.recency ? `Changes since the last visit, test or lab (the patient's answer): ${s.recency.value === "none" ? "nothing reported" : `yes: ${s.recency.detail}`} — "${s.recency.quote}"` : "",
    s.concerns.length ? `Other concerns raised: ${s.concerns.join("; ")}` : "",
    s.wantsHuman ? "The patient asked for a human clinician." : "",
  ].filter(Boolean);
  if (s.request && typedRulesMode(s.request.productId) !== "off") {
    const keys = factKeysFor(s.request.productId, s.request.kind);
    const typed = keys.filter((k) => s.facts[k]).map((k) => `${k}=${s.facts[k]!.value}`);
    const open = keys.filter((k) => !s.facts[k]);
    if (typed.length) lines.push(`Typed facts: ${typed.join(", ")}`);
    if (open.length) lines.push(`FACTS TO TYPE in update_chart.facts as soon as the patient or the records answer them (key: meaning):\n${open.map((k) => `  ${k}: ${FACTS[k]!.means}`).join("\n")}`);
  }
  const known = Object.entries(s.answers).map(([k, a]) => `- ${k}: ${a.answer} (${a.source}${a.quote ? `: "${a.quote}"` : ""})${a.previous.length ? ` [earlier: ${a.previous.join(" | ")}]` : ""}`);
  const need = stillNeeded(s, asOf, inline);
  // The closing question about changes is asked by code (in the same message as the last must-know
  // questions), so the agent is told not to write it; its answer goes in the typed recency field.
  const shown = (n: string) => (isChangeItem(n) ? (s.catchAllTurn ? `${n} (code asked this in your message: type the patient's answer in recency; ask again only if they did not answer it)` : `${n} (code adds this question to your reply itself, with your last other questions: do NOT ask it; if nothing else is left to ask, reply with one short sentence and code adds it. Type the answer in recency when it comes)`) : n);
  return `${lines.join("\n")}\nALREADY KNOWN (never ask these again):\n${known.join("\n") || "- nothing yet"}\nSTILL NEEDED TO DECIDE:\n${need.map((n) => `- ${shown(n)}`).join("\n") || "- nothing: you can submit a decision"}`;
}

/** Why a consult ended. Every ending carries exactly one, set by the code path that ended it and
 *  written to the turn notes as "exit: <reason>": a hand-off is never just "a hand-off". */
export const EXIT_REASONS = [
  "urgent_screen", // the safety screen read an emergency in the patient's message
  "urgent_agent", // the agent typed an emergency or submitted urgent care
  "urgent_reviewer", // the reviewer decided urgent care
  "safety_question_unanswered", // the safety screen's question was put to the patient and is still open: no routine ending
  "hard_stop", // a typed value or a record proves the product cannot be prescribed: decline, ahead of anything else routine
  "patient_asked_for_human", // the patient's own words ask for a person (checked before it is recorded)
  "no_request", // nothing on the chart that this clinic treats: there was no request to decide
  "not_in_utah", // typed location
  "agreed", // the agent and the reviewer reached the same outcome and the code checks passed
  "reviewer_outcome", // they differed with no prescription either way: the reviewer's outcome stands
  "reviewer_no_answer", // the reviewer timed out or gave no valid answer
  "disagreement", // they differed on a prescription or on the product
  "rules_block", // code rules stopped an agreed prescription
  "missing_after_follow_up", // an item still missing after its follow-up question
  "recency_not_verifiable", // a change since the last lab result that the records cannot confirm
  "decline_not_verifiable", // a decline that no typed value or record backs
  "agent_could_not_finish", // failed steps, a refusal loop, or blocked with nothing left to ask
  "time_limit",
  "message_limit",
  "step_limit",
  "error",
] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];

// ---------- the state a stateless caller carries (/v1/converse) ----------
// Signed with HMAC-SHA256: an edited state fails the check and is dropped whole (the consult restarts
// from the conversation). It never holds records, record ids or Patient resources; the identity that
// matched is used to find the patient again with the same exact rule. HARNESS_STATE_KEY shares the
// key across instances; without it each process makes its own.
const STATE_KEY = process.env.HARNESS_STATE_KEY || randomBytes(32).toString("hex");
/** The conversation a state belongs to: how many messages it had when the state was signed (the
 *  reply included) and a hash of them. Signed together with the state (STATE_TRANSCRIPT_BINDING),
 *  so a genuine state cannot be replayed onto another conversation or onto edited history. */
export type Bind = { n: number; hash: string };
export const transcriptBind = (turns: readonly { role: string; text: string }[]): Bind => ({ n: turns.length, hash: createHash("sha256").update(turns.map((t) => `${t.role}:${t.text.replace(/\s+/g, " ").trim()}`).join("\n")).digest("base64url") });
// Record facts never leave with the state: they are read again from the records on each request.
const sign = (s: AgentState, bind?: Bind): string => createHmac("sha256", STATE_KEY).update(JSON.stringify({ ...AgentState.parse(s), record: null }) + (bind ? `|${bind.n}|${bind.hash}` : "")).digest("base64url");
export type Carried = AgentState & { sig: string; bind?: Bind };
export const forCaller = (s: AgentState, bind?: Bind): Carried => ({ ...structuredClone(s), record: null, ...(bind ? { bind } : {}), sig: sign(s, bind) });
/** `turns`: the messages of the incoming request. A bound state is taken back only when those
 *  messages are the signed conversation plus the patient's new message. */
export function fromCaller(raw: unknown, turns?: readonly { role: string; text: string }[]): AgentState | null {
  if (!raw || typeof raw !== "object") return null;
  const { sig, bind: rawBind, ...rest } = raw as Record<string, unknown>;
  const r = AgentState.safeParse(rest);
  if (!r.success || typeof sig !== "string") return null;
  const b = rawBind as Bind | undefined;
  const bind = b && typeof b === "object" && Number.isInteger(b.n) && typeof b.hash === "string" ? { n: b.n, hash: b.hash } : undefined;
  if (rawBind !== undefined && !bind) return null;
  const want = Buffer.from(sign(r.data, bind)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (bind && turns && !/^(0|off|false|no)$/i.test((process.env.STATE_TRANSCRIPT_BINDING ?? "").trim())) {
    if (turns.length !== bind.n + 1 || transcriptBind(turns.slice(0, bind.n)).hash !== bind.hash) return null;
  }
  return { ...r.data, record: null };
}
