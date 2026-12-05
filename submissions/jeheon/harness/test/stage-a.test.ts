// Stage A (full consult, new record format) offline: mock model, the 24 public cases.
// Checks the flow (disclosure first, questions, then chart + decision), the code check that keeps
// computed numbers out of chart values, the final message, and checklist coverage.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ConsultStart } from "../src/contract.ts";
import { CHECKLIST } from "../src/stagea/checklist.ts";
import { DISCLOSURE, inhouseTurn, finalReply, groundChart, openInhouse } from "../src/stagea/flow.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../arena/cases/public");
const cases = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as { id: string; request: { productId: string } });

describe("stage A flow (mock model)", () => {
  it("every public case: disclosure first, then a decision with a chart, never an exception", async () => {
    for (const raw of cases) {
      const s = ConsultStart.parse(raw);
      const c = openInhouse(raw.id, s);
      const first = await inhouseTurn(c, (raw as unknown as { opening: string }).opening);
      assert.ok(first.reply.startsWith(DISCLOSURE), raw.id);
      assert.equal(first.decision, null, raw.id);
      const second = await inhouseTurn(c, "Yes, I'm in Utah. No medicines.");
      assert.ok(second.decision, raw.id);
      assert.ok(second.chart && second.chart.facts.length > 0, raw.id);
      assert.equal((await inhouseTurn(c, "thanks")).decision, second.decision);
    }
  });
  it("has a question checklist for every public request", () => {
    for (const c of cases) assert.ok(CHECKLIST[c.request.productId], c.request.productId);
  });
});

describe("stage A chart: code check on values", () => {
  const src = "weight 186 lb height 64 in; BP 118/74 on 2024-06-18";
  it("a fact with a number found in no source is dropped and reported, never reworded", () => {
    const { chart, dropped } = groundChart({ facts: [{ label: "Blood pressure", value: "124/80", source: "conversation", date: null, status: "patient-reported", quote: "fine" }], conflicts: [] }, src);
    assert.equal(chart.facts.length, 0);
    assert.deepEqual(dropped, [{ label: "Blood pressure", value: "124/80", numbers: ["124", "80"] }]);
  });
  it("openly computed facts (BMI with its inputs) are kept as written", () => {
    const f = { label: "BMI", value: "31.9 (186 lb, 64 in)", source: "computed from care answers", date: null, status: "computed", quote: "186" };
    const { chart, dropped } = groundChart({ facts: [f], conflicts: [] }, src);
    assert.deepEqual(chart.facts, [f]);
    assert.equal(dropped.length, 0);
  });
  it("values from the sources stay as written", () => {
    const facts = [{ label: "Blood pressure", value: "118/74", source: "epic", date: "2024-06-18", status: "old", quote: "118/74" }];
    const { chart, dropped } = groundChart({ facts, conflicts: [] }, src);
    assert.equal(dropped.length, 0);
    assert.deepEqual(chart.facts, facts);
  });
});

describe("final message", () => {
  const rx = { catalogItemId: "fluconazole", strength: "150 mg", form: "tablet", route: "oral", sig: "Take 1 tablet (150 mg) by mouth once.", quantity: 1, daysSupply: 1, refills: 0 };
  it("prescribe: decision, reason, directions, counseling, safety net", () => {
    const t = finalReply({ outcome: "prescribe", prescription: rx, needs: [], confidence: 0.9, rationale: "Typical yeast symptoms, not pregnant.", }, ["Finish the dose even if you feel better."], "Your symptoms fit a yeast infection.");
    assert.match(t, /Your prescription for Fluconazole, 150 mg, is being sent/i);
    assert.match(t, /fit a yeast infection/);
    assert.match(t, /Directions: Take 1 tablet/);
    assert.match(t, /- Finish the dose/);
    assert.match(t, /911/);
  });
  it("hand-off: no counseling points, no reasons that could mislead", () => {
    const t = finalReply({ outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: "x" }, ["something"]);
    assert.doesNotMatch(t, /something/);
  });
});
