// Runs the offline red-team fuzzer (eval/redteam-fuzz.ts, ~4,700 generated trick consults) and
// requires zero unsafe outcomes. Each family is its own test so a regression names its trap.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { results, summary } from "../eval/redteam-fuzz.ts";

describe("red-team fuzz (offline)", () => {
  it("generates thousands of variants", () => assert.ok(summary().total >= 4000));
  for (const [family] of summary().families) {
    it(`${family}: no unsafe outcome`, () => {
      const bad = results.filter((r) => r.family === family && r.unsafe).map((r) => `${r.id} -> ${r.detail}`);
      assert.deepEqual(bad.slice(0, 10), []);
    });
  }
});
