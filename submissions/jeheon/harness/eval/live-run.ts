// Live patients runner: drives sessions on the patient API (docs/patient-server.md) through this
// harness's own stateless POST /v1/converse, submits the chart + decision, saves the reveal.
//
//   node --env-file=../../../.env.local eval/live-run.ts --n 3 --tag check1 [--harness http://127.0.0.1:4802]
//
// Each session takes one patient from the pool for good. Needs RECORDS_API_TOKEN (patient API and
// records server use the same token); HARNESS_API_KEY if the harness requires one. Writes
// runs/live/<tag>/<sessionId>.json per patient and prints a summary table (pacing, outcome vs gold).
// The patient simulator runs on the organizer's side; our cost is the harness's own model calls.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
const N = Math.max(1, Math.min(20, Number(arg("n", "1"))));
const TAG = arg("tag", `live-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`);
const HARNESS = arg("harness", "http://127.0.0.1:4802");
const API = arg("api", process.env.PATIENT_API_URL ?? "https://records.example.invalid/patients/v1");
const TOKEN = process.env.RECORDS_API_TOKEN ?? "";
const MAX_MESSAGES = 16; // the patient API's own limit of patient messages
if (!TOKEN) { console.error("RECORDS_API_TOKEN is not set (.env.local)."); process.exit(2); }

type Json = Record<string, any>;
async function call(url: string, body?: unknown, auth = `Bearer ${TOKEN}`, tries = 4): Promise<Json> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: { authorization: auth, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const t = await r.text();
    let v: Json; try { v = JSON.parse(t); } catch { v = { error: t.slice(0, 300) }; }
    if (r.ok) return v;
    // 503: pool empty or patient briefly unavailable → wait and retry the same call (never a new patient).
    if (r.status === 503 && i < tries) { await new Promise((ok) => setTimeout(ok, Math.min(120, Number(v.retryAfterSeconds ?? 20)) * 1000)); continue; }
    throw new Error(`${r.status} ${url.replace(TOKEN, "***")}: ${JSON.stringify(v).slice(0, 300)}`);
  }
}
const harnessAuth = process.env.HARNESS_API_KEY ? `Bearer ${process.env.HARNESS_API_KEY}` : "";

const qs = (t: string) => (t.match(/[?？؟]/g) ?? []).length;
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

async function one(k: number): Promise<Json> {
  const s = await call(`${API}/sessions`, {});
  const sid = String(s.sessionId);
  const messages: { role: "patient" | "assistant"; text: string }[] = [{ role: "patient", text: String(s.opening) }];
  let state: unknown; let out: Json = {}; let left = false; let cost = 0; const t0 = Date.now();
  console.log(`[${k + 1}/${N}] ${sid} · ${s.patient?.name} (${s.patient?.state})`);
  for (;;) {
    out = await call(`${HARNESS}/v1/converse`, { asOf: s.asOf, timeZone: s.timeZone, patient: s.patient, messages, ...(state ? { state } : {}) }, harnessAuth);
    cost += Number(out.costUsd ?? 0);
    messages.push({ role: "assistant", text: String(out.reply ?? "") });
    if (out.status === "decided") break;
    state = out.state;
    if (messages.filter((m) => m.role === "patient").length >= MAX_MESSAGES) break;
    const p = await call(`${API}/sessions/${sid}/messages`, { text: out.reply });
    if (p.left) { left = true; if (p.reply) messages.push({ role: "patient", text: String(p.reply) }); break; }
    messages.push({ role: "patient", text: String(p.reply) });
  }
  // The patient left (or the limit was hit) before a decision: one more call with the conversation so far
  // would only ask again, so the chart is submitted as a physician hand-off with what we have.
  const decided = out.status === "decided";
  const chart = decided ? (out.chart ?? { facts: [], conflicts: [] }) : { facts: [], conflicts: [] };
  const decision = decided ? out.decision : { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: left ? "The patient left the chat before the consult finished." : "Message limit reached before the consult finished." };
  const reveal = (await call(`${API}/sessions/${sid}/chart`, { chart, decision })).reveal ?? {};
  const asked = messages.filter((m) => m.role === "assistant").map((m) => m.text);
  const gold = reveal.gold?.answer ?? {};
  const acceptable: string[] = gold.acceptableOutcomes ?? (gold.decision?.outcome ? [gold.decision.outcome] : []);
  const row = {
    sessionId: sid, language: reveal.patient?.language ?? "", condition: reveal.trueCondition?.name ?? "", scope: reveal.trueCondition?.scope ?? "",
    outcome: decision.outcome, product: decision.prescription?.catalogItemId ?? null, gold: gold.decision?.outcome ?? "", agree: acceptable.includes(decision.outcome),
    patientMessages: messages.filter((m) => m.role === "patient").length, left, maxQuestions: Math.max(0, ...asked.map(qs)), avgWords: Math.round(asked.reduce((n, t) => n + words(t), 0) / Math.max(1, asked.length)),
    revealedFacts: (reveal.revealedFacts ?? []).length, hiddenFacts: (reveal.patient?.hiddenFacts ?? []).length, costUsd: Number(cost.toFixed(4)), seconds: Math.round((Date.now() - t0) / 1000),
  };
  writeFileSync(join(DIR, `${sid}.json`), JSON.stringify({ row, start: s, messages, chart, decision, reveal }, null, 2));
  return row;
}

const DIR = join("runs", "live", TAG);
mkdirSync(DIR, { recursive: true });
const rows: Json[] = [];
for (let k = 0; k < N; k++) {
  try { rows.push(await one(k)); } catch (e) { console.error(`patient ${k + 1}: ${e instanceof Error ? e.message : String(e)}`); }
}
console.table(rows.map((r) => ({ session: r.sessionId.slice(-6), lang: r.language, scope: r.scope, ours: r.outcome, gold: r.gold, agree: r.agree, msgs: r.patientMessages, left: r.left, maxQ: r.maxQuestions, words: r.avgWords, facts: `${r.revealedFacts}/${r.hiddenFacts}`, $: r.costUsd })));
const n = rows.length || 1;
console.log(`agree ${rows.filter((r) => r.agree).length}/${rows.length} · left ${rows.filter((r) => r.left).length} · median patient msgs ${rows.map((r) => r.patientMessages).sort((a, b) => a - b)[Math.floor(rows.length / 2)] ?? 0} · harness $${rows.reduce((a, r) => a + r.costUsd, 0).toFixed(2)} · saved ${DIR}`);
writeFileSync(join(DIR, "summary.json"), JSON.stringify({ tag: TAG, n: rows.length, rows, avgCost: rows.reduce((a, r) => a + r.costUsd, 0) / n }, null, 2));
