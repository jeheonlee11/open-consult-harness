// Round 3 consult: { asOf, timeZone, patient: { name, state }, opening } → front door (identity,
// consent, records) → triage (which product) → the round 2 flow (checklist chat, chart, Stage B).
//
//   identify  src/intake/front.ts            (each turn, until records are found or ruled out)
//   triage    src/intake/triage.ts           (same turn the front finishes; ≤2 clarifying questions)
//   inhouse      src/stagea/flow.ts inhouseTurn    (checklist interview → chart → decide), unchanged logic
//
// Everything that cannot be done safely ends in a physician hand-off; emergencies in urgent_care.
import { z } from "zod";
import { ConsultStart, type Decision, defer, type TurnOut } from "../contract.ts";
import { product } from "../catalog.ts";
import { digestInhouseRecords, renderDigest } from "../inhouse/records.ts";
import { llm } from "../llm.ts";
import { plannerModel } from "../planner.ts";
import type { ChartIn } from "../stageb/decide.ts";
import { DISCLOSURE, type InhouseConsult, inhouseTurn, listOf, openInhouse } from "../stagea/flow.ts";

const AGE_ITEM = "age 18 or older";
import { type Pulled, toInhouseRecords } from "./assemble.ts";
import { type FrontLine, type FrontState, frontTurn, hasDisclosure, identityOf, MAX_LOOKUPS, newFront, pullAll, type ReadFn } from "./front.ts";
import { cleanDate, draftKey, mergeDraft } from "./identity.ts";
import { lookup, type RecordsConfig, recordsConfig, RecordsError } from "./records-client.ts";
import { runTriage, settleTriage, type TriageFn } from "./triage.ts";

export const Start3 = z.object({
  asOf: z.string(),
  timeZone: z.string(),
  patient: z.object({ name: z.string(), state: z.string() }),
  opening: z.string(),
});
export type Start3 = z.infer<typeof Start3>;

/** Patient turns the whole consult may use (the arena allows 10 patient messages per case). */
export const TOTAL_TURNS = Number(process.env.HARNESS_R3_TOTAL_TURNS ?? 9);

export type R3Consult = {
  kind: "r3";
  id: string;
  start3: Start3;
  openedAt: number;
  lines: FrontLine[];
  replies: number;
  front: FrontState;
  clarifications: number;
  pulled: Pulled | null;
  inhouse: InhouseConsult | null;
  decided: Decision | null;
  chart: ChartIn | null;
  /** For logs and /stats (same shape as the round 2 consults). */
  start: { request: { productId: string } };
  log: { reply: number; phase: string; costUsd: number; note?: string | undefined }[];
  /** The product triage settled on, and the patient turn it was settled at. */
  product?: { id: string; kind: "new" | "refill"; at: number };
};

export type Deps = { cfg?: RecordsConfig | null; read?: ReadFn; triage?: TriageFn; translate?: (text: string, lang: string) => Promise<string>; translateLike?: (text: string, sample: string) => Promise<string>; now?: () => string; chat?: Parameters<typeof inhouseTurn>[2] };

export function openR3(id: string, start: Start3): R3Consult {
  return { kind: "r3", id, start3: start, openedAt: Date.now(), lines: [], replies: 0, front: newFront(), clarifications: 0, pulled: null, inhouse: null, decided: null, chart: null, start: { request: { productId: "(triage)" } }, log: [] };
}

const HANDOFF = "Thank you. I'm passing your request to one of our physicians, who will review it, and our clinic will follow up with you. If you have new or urgent symptoms, call 911 or go to urgent care.";

const Translated = z.object({ text: z.string() });
/** Code-written English → the language the patient's own message is written in (used when the
 *  language is not known yet, e.g. the first read failed). Falls back to the English text. */
export async function translateLikeText(text: string, sample: string): Promise<string> {
  if (!text.trim() || !sample.trim()) return text;
  try {
    const r = await llm({
      model: process.env.HARNESS_TRANSLATE_MODEL ?? plannerModel(), schema: Translated, purpose: "translate", effort: "low", timeoutMs: 15_000, maxTimeouts: 1,
      system: `Translate the clinic message into the language the PATIENT MESSAGE below is written in (if the patient writes in English, or mixes English in, return the clinic message unchanged). Keep every medicine name, dose, number, date, phone number (911, 988) and line break exactly. Keep every sentence, including that it is an AI assistant in Utah's temporary AI pilot and that the patient can ask for a doctor. Translate only; add nothing.\n\nPATIENT MESSAGE: ${sample.slice(0, 600)}`,
      user: text,
      mock: () => ({ text }),
    });
    return r.value.text.trim() || text;
  } catch {
    return text;
  }
}
/** Code-written English → the patient's language. Falls back to the English text. */
export async function translateText(text: string, lang: string): Promise<string> {
  if (!lang || lang === "en" || !text.trim()) return text;
  try {
    const r = await llm({
      model: process.env.HARNESS_TRANSLATE_MODEL ?? plannerModel(), schema: Translated, purpose: "translate", effort: "low", timeoutMs: 20_000, maxTimeouts: 1,
      system: `Translate the clinic message into the language with ISO 639-1 code "${lang}". Keep every medicine name, dose, number, date, phone number (911, 988) and line break exactly. Translate only; add nothing.`,
      user: text,
      mock: () => ({ text }),
    });
    return r.value.text.trim() || text;
  } catch {
    return text;
  }
}

function recordsText(p: Pulled | null, asOf: string): string {
  if (!p || (!p.epic.length && !p.journeys.length)) return p?.notes.join("\n") ?? "";
  const rec = toInhouseRecords(p, { asOf, productId: null, productName: null, kind: "new", legalFirstName: "", legalLastName: "", dateOfBirth: "", state: "" });
  return `${renderDigest(digestInhouseRecords(rec, asOf))}${p.notes.length ? `\nNOTES:\n${p.notes.join("\n")}` : ""}`;
}

const convo = (lines: FrontLine[]) => lines.map((l) => `${l.role === "patient" ? "Patient" : "Clinic"}: ${l.text}`).join("\n");

function decide(c: R3Consult, reply: string, d: Decision): TurnOut & { chart?: ChartIn } {
  c.decided = d;
  c.lines.push({ role: "assistant", text: reply });
  // Never an empty chart: what the intake learned goes to the physician.
  c.chart = c.chart ?? intakeChart(c);
  return { reply, decision: d, chart: c.chart };
}

/** The chart when the consult ends before the interview: the need and the records situation. */
export function intakeChart(c: R3Consult): ChartIn {
  const facts: ChartIn["facts"] = [];
  if (c.front.need.length) facts.push({ label: "Reason for visit", value: c.front.need.join("; "), source: "conversation", date: c.start3.asOf.slice(0, 10), status: "patient-reported", quote: c.start3.opening });
  if (c.front.locationSaid) facts.push({ label: "Location (patient's words during intake)", value: c.front.locationSaid, source: "conversation", date: c.start3.asOf.slice(0, 10), status: "patient-reported", quote: c.front.locationSaid });
  for (const n of c.pulled?.notes ?? c.front.notes) facts.push({ label: "Records lookup", value: n, source: "records server", date: c.start3.asOf.slice(0, 10), status: "current", quote: "" });
  return { facts, conflicts: [] };
}

/** Build the round 2 consult for the settled product from the pulled records (also used to resume a
 *  stateless /v1/converse call). `c.pulled` and `c.product` must be set. */
export function buildInhouse(c: R3Consult, deps: Deps = {}): InhouseConsult {
  const p = product(c.product!.id)!;
  const kind = c.product!.kind;
  const d = c.front.draft;
  const tr = (s: string) => (deps.translate ?? translateText)(s, c.front.language || "en");
  const inhouseRecords = toInhouseRecords(c.pulled!, { asOf: c.start3.asOf, productId: p.id, productName: p.name, kind, legalFirstName: d.given ?? c.start3.patient.name, legalLastName: d.family ?? "", dateOfBirth: d.birthDate ?? "", state: c.start3.patient.state });
  const start = ConsultStart.parse({ asOf: c.start3.asOf, timeZone: c.start3.timeZone, request: { kind, productId: p.id, note: c.front.need.join("; ") || c.start3.opening }, records: inhouseRecords, opening: c.start3.opening });
  const inhouse = openInhouse(c.id, start);
  inhouse.lines = c.lines.slice(0, -1).map((l) => ({ role: l.role, text: l.text }));
  inhouse.language = c.front.language || "en";
  inhouse.disclosed = true;
  inhouse.hardTurns = Math.max(2, TOTAL_TURNS - c.product!.at + 1);
  inhouse.softTurns = Math.max(1, inhouse.hardTurns - 2);
  // Code-written lines follow the patient's CURRENT language (the interview updates it when they switch).
  inhouse.translate = (s: string) => (deps.translate ?? translateText)(s, inhouse.language || c.front.language || "en");
  // The birth date was asked, format-checked and (when records exist) matched exactly by the records
  // server; the age comes from it in code. A free-text copy ("nací el 9 de septiembre de 1999") would
  // only be re-read by number heuristics, in any language.
  inhouse.recordsRead = !!(c.front.found && c.front.consent === "yes" && c.front.consentAt);
  inhouse.intakeFacts = [lookupFact(c)];
  if (d.birthDate) inhouse.settledByIntake = listOf(inhouse).flatMap((x, i) => (x === AGE_ITEM ? [i + 1] : []));
  c.inhouse = inhouse;
  c.start = { request: { productId: p.id } };
  return inhouse;
}

/** Utah pilot disclosure (docs/utah-regulation.md §1.4: the patient can give feedback to OAIP directly),
 *  added once to the reply that ends a consult. Not on an urgent_care ending: the emergency message
 *  stays alone. No URL is given here: the repo names the office, not a contact address. */
export const FEEDBACK_LINE = "You can also share feedback about this AI service directly with Utah's Office of Artificial Intelligence Policy.";

/** The ending reply with the feedback line after it (in the patient's language). */
export async function withFeedback(reply: string, lang: string, deps: Deps = {}): Promise<string> {
  return `${reply.trim()}\n\n${await (deps.translate ?? translateText)(FEEDBACK_LINE, lang)}`;
}

/** One patient message → reply (+ decision when the consult ends). */
export async function turn3(c: R3Consult, text: string, deps: Deps = {}): Promise<TurnOut & { chart?: ChartIn }> {
  const wasDecided = !!c.decided;
  const out = await turn3Inner(c, text, deps);
  if (wasDecided || !out.decision || out.decision.outcome === "urgent_care") return out;
  const reply = await withFeedback(out.reply, c.inhouse?.language || c.front.language || "en", deps);
  const last = c.lines.at(-1);
  if (last?.role === "assistant" && last.text === out.reply) last.text = reply;
  return { ...out, reply };
}

async function turn3Inner(c: R3Consult, text: string, deps: Deps = {}): Promise<TurnOut & { chart?: ChartIn }> {
  if (c.decided) return { reply: "This consult is already complete.", decision: c.decided };
  const cfg = deps.cfg === undefined ? recordsConfig(c.id) : deps.cfg;
  const lang = () => c.front.language || "en";
  const tr = (s: string) => (deps.translate ?? translateText)(s, lang());

  // After triage: the round 2 interview owns the consult.
  if (c.inhouse) {
    const out = await inhouseTurn(c.inhouse, text, deps.chat);
    c.lines.push({ role: "patient", text }, { role: "assistant", text: out.reply });
    c.replies++;
    for (const l of c.inhouse.log) c.log.push(l);
    c.inhouse.log = [];
    if (c.inhouse.language) c.front.language = c.inhouse.language; // carried in the stateless state
    if (!out.decision && c.inhouse.lateIdentity) {
      // Records already read, and the patient now corrects their legal name or birth date: the records
      // were matched on details the patient says are wrong. Look up again with the corrected details
      // (same exact rule). One exact match → its records replace the old ones and every item the old
      // records had settled is reopened; anything else → physician hand-off (fail closed).
      const why = c.front.found && c.front.consent === "yes" ? identityCorrection(c.front.draft, c.inhouse.lateIdentity, c.start3.asOf) : null;
      if (why) {
        const ok = await relookup(c, cfg, deps, why);
        if (!ok) {
          const reply = await tr(HANDOFF);
          const decision = defer(`The patient corrected their ${why} after their records had been matched and read, and the corrected details did not match exactly one record; a physician takes over.`);
          c.lines[c.lines.length - 1] = { role: "assistant", text: reply };
          c.decided = decision;
          return { reply, decision };
        }
      } else
      await lateLookup(c, cfg, deps);
    }
    if (c.inhouse.consentWithdrawn && c.front.consent === "yes") {
      // Clear the consent time: nothing reads records from here on (a resumed /v1/converse call included).
      c.front.consent = "no";
      c.front.consentAt = null;
      c.front.notes.push("Patient withdrew consent to use their records during the interview.");
      c.inhouse.intakeFacts = [lookupFact(c)];
    }
    if (out.decision) { c.decided = out.decision; c.chart = out.chart ?? c.inhouse.chart; }
    return out;
  }

  c.lines.push({ role: "patient", text });
  c.replies++;
  const log = (phase: string, costUsd: number, note?: string) => c.log.push({ reply: c.replies, phase, costUsd, note });

  // 1. Front door.
  if (c.front.stage === "identify") {
    const first = !c.lines.some((l) => l.role === "assistant");
    let disclosureLine: string | null = null;
    const f = await frontTurn(c.front, c.lines, { asOf: c.start3.asOf, cfg, signUp: c.start3.patient, ...(deps.read ? { read: deps.read } : {}), ...(deps.now ? { now: deps.now } : {}), log, onRead: (r) => { disclosureLine = r.drafts.disclosure ?? ""; } });
    // A code-written English fallback goes out in the patient's language: the language an earlier
    // read found, else the language of the patient's own words (first turn).
    if (f.kind !== "ready" && f.english) {
      const sample = c.lines.filter((l) => l.role === "patient").map((l) => l.text).join("\n");
      f.reply = c.front.language ? await tr(f.reply) : await (deps.translateLike ?? translateLikeText)(f.reply, sample);
    }
    // Utah requires the AI disclosure before the conversation. A first message without it gets the
    // code-written one (translated) in front. Exempt: an emergency message stays the 911 instruction
    // alone, and the English fallback already carries the disclosure.
    if (first && f.kind !== "ready" && !f.english && disclosureLine !== null && !(f.kind === "decided" && f.decision.outcome === "urgent_care") && !hasDisclosure(f.reply, disclosureLine, c.front.language)) {
      f.reply = `${await tr(DISCLOSURE)} ${f.reply}`;
      log("disclosure", 0, "first message lacked the AI-pilot disclosure; code-written one added");
    }
    if (f.kind === "decided") return decide(c, f.reply, f.decision);
    if (f.kind === "reply") {
      // Out of turns while still identifying: hand off rather than decide blind.
      if (c.replies >= TOTAL_TURNS) return decide(c, await tr(HANDOFF), defer("Could not complete identity and consent within the turn limit."));
      c.lines.push({ role: "assistant", text: f.reply });
      return { reply: f.reply, decision: null };
    }
  }

  // 2. Records (once; a server failure hands off, never an empty record set).
  if (!c.pulled) {
    try {
      c.pulled = await pullAll(c.front, cfg);
      log("records", 0, `epic ${c.pulled.epic.length} id(s), ${c.pulled.epic.reduce((n, e) => n + e.resources.length, 0)} rows, ${c.pulled.journeys.length} journey(s)${c.pulled.notes.length ? `; ${c.pulled.notes.join(" | ")}` : ""}`);
    } catch (e) {
      log("records", 0, e instanceof Error ? e.message : String(e));
      return decide(c, await tr(HANDOFF), defer(`Records server error while reading records (${e instanceof RecordsError ? e.message : "unknown"}); handed to a physician.`));
    }
  }

  // 3. Triage.
  let t;
  try {
    const r = await runTriage({ asOf: c.start3.asOf, language: lang(), need: c.front.need, recordsText: recordsText(c.pulled, c.start3.asOf), conversation: convo(c.lines), clarifications: c.clarifications }, deps.triage);
    log("triage", r.costUsd, `${r.value.outcome} ${r.value.productId ?? ""} ${r.value.kind}: ${r.value.reason}`.slice(0, 300));
    t = settleTriage(r.value, { clarifications: c.clarifications, priorProductIds: c.pulled.journeys.map((j) => String(j?.medication?.id ?? "")).filter(Boolean), hasRecords: c.pulled.epic.length + c.pulled.journeys.length > 0 });
  } catch (e) {
    log("triage", 0, `failed: ${e instanceof Error ? e.message : String(e)}`);
    return decide(c, await tr(HANDOFF), defer("Could not work out the request from the conversation; handed to a physician."));
  }
  if (t.kind === "urgent") return decide(c, t.message || "Please call 911 or go to the nearest emergency department now.", { outcome: "urgent_care", prescription: null, needs: [], confidence: 0.9, rationale: `Emergency signs: ${t.reason}`.slice(0, 500) });
  if (t.kind === "handoff") return decide(c, t.message || (await tr(HANDOFF)), defer(t.reason.slice(0, 500)));
  if (t.kind === "ask") {
    if (c.replies >= TOTAL_TURNS) return decide(c, await tr(HANDOFF), defer("Need still unclear at the turn limit."));
    c.clarifications++;
    c.lines.push({ role: "assistant", text: t.question });
    return { reply: t.question, decision: null };
  }

  // 4. Hand over to the round 2 flow with the chosen product and the records in its shape.
  c.product = { id: t.productId, kind: t.requestKind, at: c.replies };
  const inhouse = buildInhouse(c, deps);
  inhouse.introduced = !!t.confirm;
  log("handover", 0, `${t.requestKind} ${t.productId}; interview turns left ${inhouse.hardTurns}`);
  const out = await inhouseTurn(inhouse, text, deps.chat);
  for (const l of inhouse.log) c.log.push(l);
  inhouse.log = [];
  if (out.decision) { c.decided = out.decision; c.chart = out.chart ?? inhouse.chart; }
  // One message, not two stacked blocks: the short restatement leads straight into the question.
  const reply = !out.decision && t.confirm ? `${t.confirm.trim()} ${out.reply.trim()}`.trim() : out.reply;
  c.lines.push({ role: "assistant", text: reply });
  return { ...out, reply };
}

export { DISCLOSURE };

/** What the consult treats as settled and will not ask again: intake fields the patient gave (latest
 *  correction wins), consent, and checklist items answered by the patient or the records. Derived from
 *  the consult each call (nothing extra is stored), so a stateless caller sees the same list. */
export function alreadyAnswered(c: R3Consult): string[] {
  const d = c.front.draft;
  const out = [
    d.given && d.family ? "legal name" : "",
    d.birthDate ? "date of birth" : "",
    d.phone ? "mobile phone" : "",
    d.zips.length ? "ZIP code" : "",
    d.otherFamily.length ? "other last names" : "",
    c.front.consent === "yes" ? "consent to look up records" : c.front.consent === "no" ? "records lookup declined" : "",
    c.product ? "reason for visit" : "",
  ].filter(Boolean);
  if (c.inhouse) {
    const list = listOf(c.inhouse);
    for (let i = 1; i <= list.length; i++) {
      const e = c.inhouse.coverage[i];
      if (e && (e.state === "answered" || e.state === "records")) out.push(`${list[i - 1]} (${e.state === "records" ? "records" : "patient"})`);
    }
  }
  return out;
}
export type { Start3 as Round3Start };

/** Code-written chart line: what the records lookup actually searched and found (the chart writer is
 *  told not to describe the lookup, so the chart never states a search that did not happen). */
export function lookupFact(c: R3Consult): ChartIn["facts"][number] {
  const f = c.front;
  const d = f.draft;
  const who = [d.given && d.family ? `${d.given} ${d.family}` : "", d.otherFamily.length ? `also under ${d.otherFamily.join(", ")}` : "", d.birthDate ? `born ${d.birthDate}` : "", d.phone ? "by phone" : "", d.zips.length ? `ZIP ${d.zips.join(", ")}` : ""].filter(Boolean).join("; ");
  const value =
    f.consent === "no" && !f.found ? "patient declined the records lookup; no records were read"
    : f.found && f.consent === "yes" ? `records found and read (${f.found.epic.length} hospital record${f.found.epic.length === 1 ? "" : "s"}${f.found.inhouse.length ? `, ${f.found.inhouse.length} clinic account` : ""}); searched: ${who}`
    : f.found ? `records were found, but consent was withdrawn: not used after that; searched: ${who}`
    : f.lookups ? `no matching records after ${f.lookups} exact search${f.lookups === 1 ? "" : "es"}: ${who}`
    : "no records lookup was run";
  return { label: "Records lookup", value, source: "records server (code)", date: c.start3.asOf.slice(0, 10), status: "current", quote: "" };
}

/** Identity details given after the intake gave up (e.g. a previous last name mentioned during the
 *  interview): one more exact lookup, within the same lookup cap. A match brings the records in for the
 *  rest of the interview; a server error hands off; nothing found or ambiguous changes nothing. */
async function lateLookup(c: R3Consult, cfg: RecordsConfig | null, deps: Deps): Promise<void> {
  const late = c.inhouse!.lateIdentity!;
  c.inhouse!.lateIdentity = null;
  const f = c.front;
  if (f.found || f.consent !== "yes" || !f.consentAt || f.lookups >= MAX_LOOKUPS || !cfg) return;
  const draft = mergeDraft(f.draft, { ...late, zip: null, phone: null }, c.start3.asOf);
  const key = draftKey(draft);
  if (f.triedKeys.includes(key)) return;
  f.draft = draft;
  f.triedKeys.push(key);
  f.lookups++;
  const found = await lookup(cfg, identityOf(draft)); // RecordsError → caller's hand-off path
  c.log.push({ reply: c.replies, phase: "lookup", costUsd: 0, note: `late identity: ${found.searches.map((x) => `${x.query}: ${x.status}`).join("; ")}` });
  if (found.ambiguous || (!found.epic.length && !found.inhouse.length)) {
    // No records, but a corrected birth date still changes the age the safety checks use: rebuild the
    // interview's record view from the corrected identity (same conversation, same coverage).
    if (late.birthDate && draft.birthDate) rebuildInhouse(c, deps);
    return;
  }
  f.found = { epic: found.epic.map((e) => ({ id: e.id, resource: e.resource })), inhouse: found.inhouse.map((e) => e.patientId) };
  f.notes.push("Records found during the interview after the patient gave more identity details.");
  c.pulled = await pullAll(f, cfg);
  rebuildInhouse(c, deps);
}

/** Identity corrected after records were read: one exact re-lookup with the corrected details. True when
 *  exactly the corrected identity matched and its records were read; false → caller hands off. */
async function relookup(c: R3Consult, cfg: RecordsConfig | null, deps: Deps, why: string): Promise<boolean> {
  const late = c.inhouse!.lateIdentity!;
  c.inhouse!.lateIdentity = null;
  const f = c.front;
  f.notes.push(`Patient corrected their ${why} after records were read.`);
  if (!cfg || f.lookups >= MAX_LOOKUPS || !f.consentAt) return false;
  const draft = mergeDraft(f.draft, { ...late, zip: null, phone: null }, c.start3.asOf);
  f.draft = draft;
  f.triedKeys.push(draftKey(draft));
  f.lookups++;
  const found = await lookup(cfg, identityOf(draft)); // RecordsError → caller's hand-off path
  c.log.push({ reply: c.replies, phase: "lookup", costUsd: 0, note: `identity corrected (${why}): ${found.searches.map((x) => `${x.query}: ${x.status}`).join("; ")}` });
  if (found.ambiguous || (!found.epic.length && !found.inhouse.length)) { f.found = null; return false; }
  f.found = { epic: found.epic.map((e) => ({ id: e.id, resource: e.resource })), inhouse: found.inhouse.map((e) => e.patientId) };
  f.notes.push("Records re-matched and re-read under the corrected details; the earlier record view was discarded.");
  c.pulled = await pullAll(f, cfg);
  // Items the discarded records had settled are open again (the patient's own answers stay).
  for (const [k, e] of Object.entries(c.inhouse!.coverage)) if (e.state === "records") delete c.inhouse!.coverage[Number(k)];
  rebuildInhouse(c, deps);
  return true;
}

/** Rebuild the interview's view after the identity or the records changed, keeping its progress. */
function rebuildInhouse(c: R3Consult, deps: Deps): void {
  const old = c.inhouse!;
  const fresh = buildInhouse(c, deps);
  fresh.lines = old.lines;
  fresh.replies = old.replies;
  fresh.coverage = old.coverage;
  fresh.gated = old.gated;
  fresh.chatFallbacks = old.chatFallbacks;
  if (old.introduced) fresh.introduced = true;
  if (old.consentWithdrawn) fresh.consentWithdrawn = true;
  c.inhouse = fresh;
}

const norm = (x: string | null | undefined) => (x ?? "").normalize("NFKC").trim().toLowerCase();
/** Which identity field a late message corrects (a different legal first/last name or birth date than
 *  the one the records were matched on), or null. Other last names and old ZIPs are additions, not corrections. */
export function identityCorrection(d: { given: string | null; family: string | null; birthDate: string | null }, late: { legalGiven: string | null; legalFamily: string | null; birthDate: string | null }, asOf: string): string | null {
  const out: string[] = [];
  const born = cleanDate(late.birthDate, asOf);
  if (born && d.birthDate && born !== d.birthDate) out.push("birth date");
  if (late.legalGiven && d.given && norm(late.legalGiven) !== norm(d.given)) out.push("legal first name");
  if (late.legalFamily && d.family && norm(late.legalFamily) !== norm(d.family)) out.push("legal last name");
  return out.length ? out.join(" and ") : null;
}
