import assert from "node:assert/strict";
import { it } from "node:test";

it("women's health fuzzer: 0 failures across parser, bounds, BP stop and number filter", async () => {
  const { result } = await import("../eval/wh-fuzz.ts");
  assert.ok(result.total > 3000);
  assert.equal(result.bad, 0);
});
