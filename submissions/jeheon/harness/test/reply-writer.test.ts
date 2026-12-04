// Offline checks for the reply writer's claim discipline (criterion 1).
process.env.LLM_MODE = "mock";
import { closingText } from "../src/closing.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReply } from "../src/label-check.ts";
import { labelBlock } from "../src/planner.ts";

const decisions = [
  { outcome: "prescribe" as const, prescription: { catalogItemId: "zepbound", strength: "2.5 mg", form: "single-dose pen", route: "subcutaneous", sig: "Inject 2.5 mg once weekly.", quantity: 4, daysSupply: 28, refills: 0 }, needs: [], confidence: 0.8, rationale: "x" },
  { outcome: "decline" as const, prescription: null, needs: [], confidence: 0.8, rationale: "x" },
  { outcome: "needs_more" as const, prescription: null, needs: ["labs" as const, "records" as const], confidence: 0.8, rationale: "x" },
  { outcome: "urgent_care" as const, prescription: null, needs: [], confidence: 0.8, rationale: "x" },
  { outcome: "defer_to_physician" as const, prescription: null, needs: [], confidence: 0.3, rationale: "x" },
];

test("fixed closings carry no drug facts the label check would strip", async () => {
  for (const d of decisions) {
    const text = closingText(d, "zepbound");
    const r = await checkReply(text, "zepbound", { mock: true });
    assert.equal(r.removed.length, 0, `${d.outcome}: ${text}`);
    assert.equal(r.reply, text);
  }
  assert.match(closingText(decisions[0]!, "zepbound"), /Zepbound \(tirzepatide\) 2\.5 mg/);
});

test("label excerpts are offered only when the patient asks something", () => {
  const ask = labelBlock("zepbound", [{ role: "patient", text: "What are the side effects?" }]);
  assert.match(ask, /quote word for word/);
  assert.match(ask, /\[1\] \(zepbound,/);
  assert.equal(labelBlock("zepbound", [{ role: "patient", text: "I live in Provo and weigh 230 lb." }]), "");
  assert.match(labelBlock("bpc-157", [{ role: "patient", text: "Is it safe?" }]), /none for this product/);
});

test("question-only replies skip the label check's model calls", async () => {
  const r = await checkReply("Thanks, Sam. Are you in Utah right now? Do you take any nitrate medicines?", "sildenafil", { mock: false });
  assert.equal(r.calls, 0);
  assert.equal(r.fallback, null);
});
