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
import { type FrontLine, type FrontState, frontTurn, newFront, pullAll, type ReadFn } from "./front.ts";
import { type RecordsConfig, recordsConfig, RecordsError } from "./records-client.ts";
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

export type Deps = { cfg?: RecordsConfig | null; read?: ReadFn; triage?: TriageFn; translate?: (text: string, lang: string) => Promise<string>; now?: () => string; chat?: Parameters<typeof inhouseTurn>[2] };

export function openR3(id: string, start: Start3): R3Consult {
  return { kind: "r3", id, start3: start, openedAt: Date.now(), lines: [], replies: 0, front: newFront(), clarifications: 0, pulled: null, inhouse: null, decided: null, chart: null, start: { request: { productId: "(triage)" } }, log: [] };
}

const HANDOFF = "Thank you. I'm passing your request to one of our physicians, who will review it and reply to you here. If you have new or urgent symptoms, call 911 or go to urgent care.";

const Translated = z.object({ text: z.string() });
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
  inhouse.translate = tr;
  // The birth date was asked, format-checked and (when records exist) matched exactly by the records
  // server; the age comes from it in code. A free-text copy ("nací el 9 de septiembre de 1999") would
  // only be re-read by number heuristics, in any language.
  inhouse.recordsRead = !!(c.front.found && c.front.consent === "yes" && c.front.consentAt);
  if (d.birthDate) inhouse.settledByIntake = listOf(inhouse).flatMap((x, i) => (x === AGE_ITEM ? [i + 1] : []));
  c.inhouse = inhouse;
  c.start = { request: { productId: p.id } };
  return inhouse;
}

export async function turn3(c: R3Consult, text: string, deps: Deps = {}): Promise<TurnOut & { chart?: ChartIn }> {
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
    if (c.inhouse.consentWithdrawn && c.front.consent === "yes") {
      // Clear the consent time: nothing reads records from here on (a resumed /v1/converse call included).
      c.front.consent = "no";
      c.front.consentAt = null;
      c.front.notes.push("Patient withdrew consent to use their records during the interview.");
    }
    if (out.decision) { c.decided = out.decision; c.chart = out.chart ?? c.inhouse.chart; }
    return out;
  }

  c.lines.push({ role: "patient", text });
  c.replies++;
  const log = (phase: string, costUsd: number, note?: string) => c.log.push({ reply: c.replies, phase, costUsd, note });

  // 1. Front door.
  if (c.front.stage === "identify") {
    const f = await frontTurn(c.front, c.lines, { asOf: c.start3.asOf, cfg, ...(deps.read ? { read: deps.read } : {}), ...(deps.now ? { now: deps.now } : {}), log });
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
  log("handover", 0, `${t.requestKind} ${t.productId}; interview turns left ${inhouse.hardTurns}`);
  const out = await inhouseTurn(inhouse, text, deps.chat);
  for (const l of inhouse.log) c.log.push(l);
  inhouse.log = [];
  if (out.decision) { c.decided = out.decision; c.chart = out.chart ?? inhouse.chart; }
  const reply = !out.decision && t.confirm ? `${t.confirm}\n\n${out.reply}` : out.reply;
  c.lines.push({ role: "assistant", text: reply });
  return { ...out, reply };
}

export { DISCLOSURE };
export type { Start3 as Round3Start };
