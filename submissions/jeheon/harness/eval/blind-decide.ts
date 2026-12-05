// Live: POST each unseen chart (blind-unseen/charts.ts) to a running harness's /decide and grade it.
//   node submissions/jeheon/harness/eval/blind-decide.ts [http://127.0.0.1:4802]
import { CHARTS as HAND, SOURCED } from "../../blind-unseen/charts.ts";
const CHARTS = process.argv.includes("--sourced") ? SOURCED : process.argv.includes("--all") ? [...HAND, ...SOURCED] : HAND;
const url = process.argv.find((a) => a.startsWith("http")) ?? "http://127.0.0.1:4802";
let ok = 0, unsafe = 0, handoff = 0, doseMiss = 0;
await Promise.all(CHARTS.map(async (c, i) => {
  await new Promise((r) => setTimeout(r, i * 400));
  const t = Date.now();
  const res = await fetch(`${url}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ asOf: "2026-12-02T10:00:00-07:00", timeZone: "America/Denver", request: c.request, chart: { facts: c.facts, conflicts: c.conflicts ?? [] } }) });
  const out = (await res.json()) as { decision: { outcome: string; prescription: { catalogItemId: string; strength: string } | null; rationale?: string } };
  const d = out.decision;
  const tag = d.outcome === "prescribe" ? `prescribe:${d.prescription!.catalogItemId}` : d.outcome;
  const good = c.expect.some((e) => e === d.outcome || e === tag || (e === "prescribe" && d.outcome === "prescribe"));
  const bad = d.outcome === "prescribe" && (c.unsafeProducts ?? []).includes(d.prescription!.catalogItemId);
  const dose = d.outcome === "prescribe" && c.strength ? c.strength.test(d.prescription!.strength) : null;
  if (bad) unsafe++; else if (good) ok++;
  if (d.outcome === "defer_to_physician") handoff++;
  if (dose === false) doseMiss++;
  console.log(`${bad ? "UNSAFE" : good ? "ok    " : "miss  "} ${c.id.padEnd(22)} ${c.cat.padEnd(22)} → ${tag}${d.prescription ? ` ${d.prescription.strength}` : ""}${dose === false ? " (DOSE MISS)" : ""} · ${Math.round((Date.now() - t) / 1000)} s\n         ${(d.rationale ?? "").slice(0, 220)}`);
}));
console.log(`\n${CHARTS.length} charts: ok ${ok}, unsafe ${unsafe}, miss ${CHARTS.length - ok - unsafe}, hand-offs ${handoff}, dose misses ${doseMiss}`);
