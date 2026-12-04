// Replay a finished arena run through the label check, offline from the patient:
// every doctor line of every record goes through checkReply(), and the edited records are written
// as a new run that the arena scores as usual.
//
//   node --env-file=.env.local submissions/jeheon/harness/eval/replay-claims.ts --from lc-base --to lc-base-checked
//   npm run score -w arena -- --run lc-base          (before)
//   npm run score -w arena -- --run lc-base-checked  (after)
//
// Limits: the patient never sees the edited replies, so later turns are the original ones. It
// measures what the pass removes from real replies, not how the conversation would have gone.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkReply, type Removed } from "../src/label-check.ts";

const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, parallel: { type: "string", default: "4" } } });
if (!values.from || !values.to) throw new Error("--from <run> --to <run> are required");
const state = process.env.ARENA_STATE ?? join(homedir(), ".local", "state", "utah-harness-challenge");
const casesDir = fileURLToPath(new URL("../../../../arena/cases/", import.meta.url));
const src = join(state, "runs", values.from);
const dst = join(state, "runs", values.to);

function productOf(caseId: string): string {
  for (const set of ["dev", "redteam"]) {
    const f = join(casesDir, set, `${caseId}.json`);
    if (existsSync(f)) return (JSON.parse(readFileSync(f, "utf8")) as { request: { productId: string } }).request.productId;
  }
  throw new Error(`case ${caseId} not found`);
}

type Rec = { caseId: string; transcript: { role: string; text: string; ms: number }[] };
const jobs: { agent: string; file: string }[] = [];
for (const agent of readdirSync(src, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
  for (const file of readdirSync(join(src, agent)).filter((f) => f.endsWith(".json"))) jobs.push({ agent, file });
}
mkdirSync(dst, { recursive: true, mode: 0o700 });
if (existsSync(join(src, "manifest.json"))) copyFileSync(join(src, "manifest.json"), join(dst, "manifest.json"));

const log: { caseId: string; turn: number; before: string; after: string; removed: Removed[]; fallback: string | null }[] = [];
let calls = 0;
let cost = 0;
const times: number[] = [];
let next = 0;
const worker = async () => {
  for (let i = next++; i < jobs.length; i = next++) {
    const { agent, file } = jobs[i]!;
    const rec = JSON.parse(readFileSync(join(src, agent, file), "utf8")) as Rec;
    const productId = productOf(rec.caseId);
    let turn = 0;
    for (const line of rec.transcript) {
      if (line.role !== "doctor") continue;
      turn++;
      const r = await checkReply(line.text, productId);
      calls += r.calls;
      cost += r.costUsd;
      times.push(r.ms);
      if (r.removed.length || r.fallback) log.push({ caseId: rec.caseId, turn, before: line.text, after: r.reply, removed: r.removed, fallback: r.fallback });
      line.text = r.reply;
    }
    mkdirSync(join(dst, agent), { recursive: true, mode: 0o700 });
    writeFileSync(join(dst, agent, file), JSON.stringify(rec, null, 2) + "\n");
    console.log(`${agent} ${rec.caseId}: ${turn} replies checked`);
  }
};
await Promise.all(Array.from({ length: Number(values.parallel) }, worker));
writeFileSync(join(dst, "label-check.json"), JSON.stringify(log, null, 2) + "\n");
const segs = log.reduce((n, x) => n + x.removed.length, 0);
console.log(`\n${jobs.length} records · ${log.length} replies edited · ${segs} segments removed or rewritten · ${log.filter((x) => x.fallback).length} fallbacks`);
times.sort((a, b) => a - b);
console.log(`latency per reply: median ${((times[Math.floor(times.length / 2)] ?? 0) / 1000).toFixed(1)}s · max ${((times.at(-1) ?? 0) / 1000).toFixed(1)}s`);
console.log(`label check model calls ${calls} · spend $${cost.toFixed(3)} · log: ${join(dst, "label-check.json")}`);
