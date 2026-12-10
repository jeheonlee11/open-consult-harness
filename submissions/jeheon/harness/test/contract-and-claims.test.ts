// The agent and the reviewer read the same contract, and the safety rules
// engine fails closed on the live path.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { offered, renderSkill } from "../src/agent/skills.ts";
import { criteriaText } from "../src/stageb/decide.ts";
import { guidelineContext } from "../src/stageb/guidelines.ts";

describe("one contract: each protocol file holds exactly the reviewer's criteria and guideline notes", () => {
  for (const p of offered()) {
    it(p.id, () => {
      const skill = renderSkill(p.id)!;
      assert.ok(skill.includes(criteriaText(p.id, "new")), "new-start criteria");
      assert.ok(skill.includes(criteriaText(p.id, "refill")), "refill criteria");
      assert.ok(skill.includes(guidelineContext(p.id).text), "guideline notes");
    });
  }
});

describe("the safety rules engine fails closed on the live path", () => {
  it("records it cannot read block a covered product's prescription; an uncovered product or no records is outside its scope", async () => {
    const { rulesBlocks } = await import("../src/agent/review.ts");
    const blocked = await rulesBlocks("sildenafil", "new", { not: "a record bundle" }, "2026-12-09T10:00:00-07:00", "America/Denver", null);
    assert.ok(blocked.length > 0 && /could not read|error|not loaded/.test(blocked[0]!), blocked.join("; "));
    assert.deepEqual(await rulesBlocks("fluconazole", "new", { not: "a record bundle" }, "2026-12-09T10:00:00-07:00", "America/Denver", null), []);
    assert.deepEqual(await rulesBlocks("sildenafil", "new", null, "2026-12-09T10:00:00-07:00", "America/Denver", null), []);
  });
});
