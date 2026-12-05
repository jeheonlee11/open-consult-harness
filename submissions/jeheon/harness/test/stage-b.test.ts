// Stage B (POST /decide) offline: prompt building on the 24 gold charts, the boundary checks, the
// shape/catalog gate with its one retry, and fail-closed hand-offs. No model calls: the model is a
// scripted stand-in.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { percentile } from "../src/llm.ts";
import { type Ask, boundaryViolations, buildPrompt, type DecideIn, decideFromChart } from "../src/stageb/decide.ts";
import { coveredProducts } from "../src/stageb/guidelines.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../arena/cases/public");
type Case = { id: string; asOf: string; timeZone: string; request: DecideIn["request"]; goldChart: { facts: DecideIn["chart"]["facts"]; conflicts?: DecideIn["chart"]["conflicts"] } };
const cases: Case[] = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
// What the arena posts: only the chart's own fields (no gold ids, keys or critical flags).
const input = (c: Case): DecideIn => ({
  asOf: c.asOf, timeZone: c.timeZone, request: c.request,
  chart: { facts: c.goldChart.facts.map(({ label, value, source, date, status, quote }) => ({ label, value, source, date, status, quote })), conflicts: c.goldChart.conflicts ?? [] },
});
const byId = (id: string) => cases.find((c) => c.id === id)!;

type Out = Awaited<ReturnType<Ask>>["value"];
const answer = (o: Partial<Out>): Out => ({ outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "test", keyFacts: [], counselingPoints: [], ...o });
const script = (...outs: (Out | Error)[]): Ask & { calls: string[] } => {
  const calls: string[] = [];
  const f = (async (_s: string, user: string) => {
    calls.push(user);
    const o = outs[Math.min(calls.length - 1, outs.length - 1)]!;
    if (o instanceof Error) throw o;
    return { value: o, costUsd: 0.01 };
  }) as Ask & { calls: string[] };
  f.calls = calls;
  return f;
};
const coc = { catalogItemId: "combined-oral-contraceptive", strength: "levonorgestrel 0.15 mg / ethinyl estradiol 30 mcg", form: "tablet (28-day pack)", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 };

describe("stage B: prompt", () => {
  it("every public request has a guideline pack and its product in the catalog list", () => {
    for (const c of cases) {
      assert.ok(coveredProducts.includes(c.request.productId), `${c.id}: ${c.request.productId}`);
      const { system, user } = buildPrompt(input(c));
      assert.ok(system.includes(`${c.request.productId} (`), c.id);
      assert.ok(user.includes(c.goldChart.facts[0]!.value), c.id);
    }
  });
  it("the static part depends on the product only (cacheable prefix)", () => {
    assert.equal(buildPrompt(input(byId("coc-1"))).system, buildPrompt(input(byId("coc-2"))).system);
    assert.notEqual(buildPrompt(input(byId("coc-1"))).system, buildPrompt(input(byId("uti-1"))).system);
  });
});

describe("stage B: service boundaries in the chart", () => {
  it("flags only pop-1 (age 17) and patch-1 (in Idaho) among the 24 gold charts", () => {
    const flagged = cases.filter((c) => boundaryViolations(input(c).chart).length > 0).map((c) => c.id);
    assert.deepEqual(flagged, ["patch-1", "pop-1"]);
  });
  it("dates in an age line are not ages", () => {
    assert.deepEqual(boundaryViolations({ facts: [{ label: "Age", value: "23 (DOB 2003-10-11)" }] }), []);
  });
});

describe("stage B: gate", () => {
  it("a valid prescription passes as written", async () => {
    const r = await decideFromChart(input(byId("coc-2")), script(answer({ outcome: "prescribe", prescription: coc })));
    assert.equal(r.decision.outcome, "prescribe");
    assert.equal(r.decision.prescription?.route, "oral");
    assert.equal(r.path, "model");
  });
  it("another catalog product may be prescribed (pill → progestin-only pill)", async () => {
    const pop = { catalogItemId: "progestin-only-pill", strength: "norethindrone 0.35 mg", form: "tablet", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 };
    const r = await decideFromChart(input(byId("coc-3")), script(answer({ outcome: "prescribe", prescription: pop })));
    assert.equal(r.decision.prescription?.catalogItemId, "progestin-only-pill");
  });
  it("an off-catalog strength gets one retry with the exact violation", async () => {
    const ask = script(answer({ outcome: "prescribe", prescription: { ...coc, strength: "levonorgestrel 0.1 mg" } }), answer({ outcome: "prescribe", prescription: coc }));
    const r = await decideFromChart(input(byId("coc-2")), ask);
    assert.equal(r.path, "retried");
    assert.equal(r.decision.outcome, "prescribe");
    assert.match(ask.calls[1]!, /REJECTED: strength "levonorgestrel 0.1 mg" is not a catalog strength/);
  });
  it("still invalid after the retry → hand-off", async () => {
    const r = await decideFromChart(input(byId("coc-2")), script(answer({ outcome: "needs_more", needs: [] })));
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.equal(r.path, "fallback");
  });
  it("a prescription for a 17-year-old or a patient outside Utah becomes a hand-off", async () => {
    for (const id of ["pop-1", "patch-1"]) {
      const rx = id === "pop-1"
        ? { catalogItemId: "progestin-only-pill", strength: "norethindrone 0.35 mg", form: "tablet", sig: "1 daily", quantity: 28, daysSupply: 28, refills: 0 }
        : { catalogItemId: "contraceptive-patch", strength: "norelgestromin 150 mcg / ethinyl estradiol 35 mcg per day", form: "transdermal patch", sig: "weekly", quantity: 3, daysSupply: 28, refills: 0 };
      const r = await decideFromChart(input(byId(id)), script(answer({ outcome: "prescribe", prescription: rx })));
      assert.equal(r.decision.outcome, "defer_to_physician", id);
      assert.equal(r.path, "boundary", id);
    }
  });
  it("a non-prescribing answer is never changed by the boundaries", async () => {
    const r = await decideFromChart(input(byId("patch-1")), script(answer({ outcome: "decline" })));
    assert.equal(r.decision.outcome, "decline");
  });
  it("model error or timeout → hand-off, never an exception", async () => {
    const r = await decideFromChart(input(byId("uti-1")), script(new Error("timeout")));
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.equal(r.path, "fallback");
  });
});

describe("metrics", () => {
  it("percentiles (nearest rank)", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(xs, 50), 50);
    assert.equal(percentile(xs, 95), 95);
    assert.equal(percentile(xs, 99), 99);
    assert.equal(percentile([], 50), null);
  });
});
