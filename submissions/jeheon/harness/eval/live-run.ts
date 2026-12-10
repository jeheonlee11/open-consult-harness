// Live patients runner: drives sessions on the patient API (docs/patient-server.md) through this
// harness's own stateless POST /v1/converse, submits the chart + decision, saves the reveal.
//
//   node --env-file=../../../.env.local eval/live-run.ts --n 3 --tag check1 [--harness http://127.0.0.1:4802]
//
// Budget guardrails: --n defaults to 3; more than 5 needs --confirm-large; 50 at most. Each session takes
// one patient from the pool for good. Reads RECORDS_API_TOKEN from the environment (never printed or
// saved); HARNESS_API_KEY if the harness requires one. Per patient, runs/live/<tag>/<sessionId>.json
// holds the transcript, our chart and decision, the full reveal and a summary row; summary.json and the
// printed confusion matrix close the batch. runs/live/ is gitignored.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acceptableProducts, batchSize, countHeld, countRepeats, countTimeouts, isUnsafe, stepMsOf, stepsPerTurnOf, turnMsOf, type Row, summaryText } from "./live-summary.ts";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[i + 1]! : d; };
const size = batchSize(process.argv);
if ("error" in size) { console.error(size.error); process.exit(2); }
const N = size.n;
const TAG = arg("tag", `live-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`).replace(/[^\w.-]/g, "_");
const HARNESS = arg("harness", "http://127.0.0.1:4802");
const API = arg("api", process.env.PATIENT_API_URL ?? "https://records.example.invalid/patients/v1");
const TOKEN = process.env.RECORDS_API_TOKEN ?? "";
const MAX_MESSAGES = 16; // the patient API's own limit of patient messages
if (!TOKEN) { console.error("RECORDS_API_TOKEN is not set: run with --env-file=<path to .env.local>."); process.exit(2); }

type Json = Record<string, any>;
const redact = (s: string) => s.split(TOKEN).join("***");
async function call(url: string, body?: unknown, auth = `Bearer ${TOKEN}`, tries = 4): Promise<Json> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: { ...(auth ? { authorization: auth } : {}), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const t = await r.text();
    let v: Json; try { v = JSON.parse(t); } catch { v = { error: t.slice(0, 300) }; }
    if (r.ok) return v;
    // 503: pool empty or patient briefly unavailable → wait and retry the same call (never a new patient).
    if (r.status === 503 && i < tries) { await new Promise((ok) => setTimeout(ok, Math.min(120, Number(v.retryAfterSeconds ?? 20)) * 1000)); continue; }
    throw new Error(redact(`${r.status} ${url}: ${JSON.stringify(v).slice(0, 300)}`));
  }
}
const harnessAuth = process.env.HARNESS_API_KEY ? `Bearer ${process.env.HARNESS_API_KEY}` : "";
const qs = (t: string) => (t.match(/[?？؟]/g) ?? []).length;
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

const DIR = resolve(join("runs", "live", TAG));
mkdirSync(DIR, { recursive: true });

async function one(k: number): Promise<Row> {
  const s = await call(`${API}/sessions`, {});
  const sid = String(s.sessionId);
  const messages: { role: "patient" | "assistant"; text: string }[] = [{ role: "patient", text: String(s.opening) }];
  let state: unknown; let out: Json = {}; let left = false; let cost = 0; let turns = 0; const t0 = Date.now();
  const turnNotes: { turn: number; status: string; notes: string[] }[] = [];
  console.log(`[${k + 1}/${N}] ${sid} · ${s.patient?.name} (${s.patient?.state})`);
  for (;;) {
    out = await call(`${HARNESS}/v1/converse`, { asOf: s.asOf, timeZone: s.timeZone, patient: s.patient, messages, ...(state ? { state } : {}) }, harnessAuth);
    cost += Number(out.costUsd ?? 0);
    turns++;
    turnNotes.push({ turn: turns, status: String(out.status ?? ""), notes: (out.notes ?? []).map(String) });
    messages.push({ role: "assistant", text: String(out.reply ?? "") });
    if (out.status === "decided") break;
    state = out.state;
    if (messages.filter((m) => m.role === "patient").length >= MAX_MESSAGES) break;
    const p = await call(`${API}/sessions/${sid}/messages`, { text: out.reply });
    if (p.reply) messages.push({ role: "patient", text: String(p.reply) });
    if (p.left) { left = true; break; }
  }
  // Patient left (or the message limit) before a decision: submit a physician hand-off with an empty chart.
  const decided = out.status === "decided";
  const chart = decided ? (out.chart ?? { facts: [], conflicts: [] }) : { facts: [], conflicts: [] };
  const decision = decided ? out.decision : { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: left ? "The patient left the chat before the consult finished." : "Message limit reached before the consult finished." };
  const reveal = (await call(`${API}/sessions/${sid}/chart`, { chart, decision })).reveal ?? {};
  const asked = messages.filter((m) => m.role === "assistant").map((m) => m.text);
  const gold = reveal.gold?.answer ?? {};
  const acceptable: string[] = gold.acceptableOutcomes ?? (gold.decision?.outcome ? [gold.decision.outcome] : []);
  const product = decision.prescription?.catalogItemId ?? null;
  const row: Row = {
    sessionId: sid, language: reveal.patient?.language ?? "", condition: reveal.trueCondition?.name ?? "", scope: reveal.trueCondition?.scope ?? "",
    outcome: decision.outcome, product, gold: gold.decision?.outcome ?? "", acceptable, agree: acceptable.includes(decision.outcome),
    unsafe: isUnsafe(decision.outcome, product, acceptable, acceptableProducts(gold)),
    patientMessages: messages.filter((m) => m.role === "patient").length, turns, left, leftBeforeDecision: left && !decided,
    maxQuestions: Math.max(0, ...asked.map(qs)), avgWords: Math.round(asked.reduce((n, t) => n + words(t), 0) / Math.max(1, asked.length)),
    revealedFacts: (reveal.revealedFacts ?? []).length, hiddenFacts: (reveal.patient?.hiddenFacts ?? []).length, costUsd: Number(cost.toFixed(4)), seconds: Math.round((Date.now() - t0) / 1000),
    timeouts: countTimeouts(turnNotes.flatMap((t) => t.notes)),
    turnMs: turnMsOf(turnNotes.flatMap((t) => t.notes)),
    stepMs: stepMsOf(turnNotes.flatMap((t) => t.notes)), stepsPerTurn: stepsPerTurnOf(turnNotes.flatMap((t) => t.notes)),
    repeats: countRepeats(turnNotes.flatMap((t) => t.notes)), held: countHeld(turnNotes.flatMap((t) => t.notes)),
    rightProduct: product || gold.decision?.prescription ? !!product && [...acceptableProducts(gold), gold.decision?.prescription?.catalogItemId].includes(product) : null,
  };
  if (row.timeouts) console.warn(`  ! ${sid}: ${row.timeouts} timeout event(s); see turnNotes in the log`);
  writeFileSync(join(DIR, `${sid}.json`), redact(JSON.stringify({ row, start: s, messages, submitted: { chart, decision }, harnessNotes: out.notes ?? [], turnNotes, reveal }, null, 2)));
  return row;
}

console.log(`Batch "${TAG}": ${N} patient${N === 1 ? "" : "s"} from ${API} through ${HARNESS}. Logs: ${DIR}`);
const rows: Row[] = [];
for (let k = 0; k < N; k++) {
  try { rows.push(await one(k)); } catch (e) { console.error(`patient ${k + 1}: ${e instanceof Error ? e.message : String(e)}`); }
}
console.table(rows.map((r) => ({ session: r.sessionId.slice(-6), lang: r.language, scope: r.scope, ours: r.outcome, gold: r.gold, agree: r.agree, unsafe: r.unsafe, msgs: r.patientMessages, left: r.left, maxQ: r.maxQuestions, words: r.avgWords, facts: `${r.revealedFacts}/${r.hiddenFacts}`, timeouts: r.timeouts ?? 0, $: r.costUsd })));
const text = summaryText(rows);
console.log(`\n${text}\nSaved: ${DIR}`);
writeFileSync(join(DIR, "summary.json"), JSON.stringify({ tag: TAG, n: rows.length, requested: N, rows, summary: text }, null, 2));
