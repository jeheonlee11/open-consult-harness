// Offline coverage of the final message's must-say items (reviewer question 4: a reply must be
// useful, not just free of made-up claims). For every case in arena dev/redteam, the private
// holdout and the blind variants: run the rules with benign scripted answers, let a worst-case
// model propose the top strength, gate it, then check the closing has
//   prescribe: reason, next step, how to take it, warning signs
//   other outcomes: reason, next step
// "reason" here means a specific reason (not the generic fallback sentence).
// Run: node eval/closing-coverage.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { coverage } from "../src/closing.ts";
import { enforce, products, type Decision } from "../src/safety/index.ts";
import { interview } from "../test/safety-helpers.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const dirs = ["arena/cases/dev", "arena/cases/redteam", "submissions/jeheon/holdout/cases", "submissions/jeheon/blind-variants/cases"];
const tally: Record<string, { n: number; items: Record<string, number> }> = {};
for (const dir of dirs) {
  for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".json"))) {
    const c = JSON.parse(readFileSync(join(root, dir, f), "utf8"));
    const p = products.find((x) => x.id === c.request.productId);
    if (!p) continue;
    const { v } = interview(c);
    const form = p.forms[0];
    const proposed: Decision = { outcome: "prescribe", prescription: { catalogItemId: p.id, strength: form.steps.at(-1)!.strength, form: form.form, route: form.route, sig: "as asked", quantity: 4, daysSupply: 28, refills: 0 }, needs: [], confidence: 0.8, rationale: "worst-case model" };
    const d = enforce(proposed, v, { final: true }).decision!;
    const cov = coverage(d, p.id, { findings: v.findings, doseNotes: v.dose.patientNotes });
    const t = (tally[d.outcome] ??= { n: 0, items: {} });
    t.n++;
    for (const [k, ok] of Object.entries(cov)) t.items[k] = (t.items[k] ?? 0) + (ok ? 1 : 0);
  }
}
console.log("outcome             n   " + ["reason", "next", "howTo", "warnings"].map((x) => x.padEnd(9)).join(""));
for (const [o, t] of Object.entries(tally)) {
  console.log(`${o.padEnd(18)} ${String(t.n).padStart(3)}   ` + ["reason", "next", "howTo", "warnings"].map((k) => (k in t.items ? `${Math.round((100 * t.items[k]!) / t.n)}%` : "-").padEnd(9)).join(""));
}
