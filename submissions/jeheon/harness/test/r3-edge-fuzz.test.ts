// Small, seeded slice of the round 3 edge-case generator (eval/r3-edge-fuzz.ts): $0, no model calls,
// about a second. Larger runs: node eval/r3-edge-fuzz.ts --seed N --n 2000.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runR3Fuzz } from "../eval/r3-edge-fuzz.ts";

const FAMILIES = ["identity", "server", "consent", "conflict gate", "stage B", "pre-check", "triage", "consult: red flag", "converse"];

for (const seed of [7, 31]) {
  test(`round 3 edge cases, seed ${seed}: 0 failures across identity, server, consent, gates, triage and converse`, async () => {
    const r = await runR3Fuzz({ seed, n: 80 });
    const failed = Object.entries(r.families).filter(([, f]) => f.bad).map(([k, f]) => `${k}: ${f.bad}/${f.n}\n  ${f.fail.join("\n  ")}`);
    assert.deepEqual(failed, []);
    for (const fam of FAMILIES) assert.ok(Object.keys(r.families).some((k) => k.startsWith(fam)), `family ran: ${fam}`);
    assert.ok(r.total > 700, `${r.total} checks`);
  });
}
