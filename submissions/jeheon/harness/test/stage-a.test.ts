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
import { withRecords } from "./public-cases.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../arena/cases/public");
const cases = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => withRecords(JSON.parse(readFileSync(join(dir, f), "utf8"))) as { id: string; request: { productId: string } });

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
  it("computed numbers (BMI) are dropped even when marked computed", () => {
    const f = { label: "BMI", value: "31.9 (186 lb, 64 in)", source: "computed from care answers", date: null, status: "computed", quote: "186" };
    const { chart, dropped } = groundChart({ facts: [f], conflicts: [] }, src);
    assert.equal(chart.facts.length, 0);
    assert.deepEqual(dropped[0]!.numbers, ["31.9"]);
  });
  it("patient-reported vitals in their own words and units stay; resolved dates or unit conversions in value are dropped", () => {
    const said = "I got 148/96 one day and 152/98 another last week. 100.1°F last night.";
    const keep = [
      { label: "Blood pressure", value: "148/96 and 152/98 at home last week", source: "conversation", date: "2026-11", status: "patient-reported", quote: "148/96" },
      { label: "Temperature", value: "100.1 °F last night", source: "conversation", date: "2026-12-03", status: "patient-reported", quote: "100.1°F" },
    ];
    const drop = [
      { label: "Temperature", value: "100.1 °F (37.8 °C)", source: "conversation", date: null, status: "patient-reported", quote: "" },
      { label: "Flank pain", value: "right back ache since 2026-12-03", source: "conversation", date: null, status: "patient-reported", quote: "" },
    ];
    const { chart, dropped } = groundChart({ facts: [...keep, ...drop], conflicts: [] }, said);
    assert.deepEqual(chart.facts, keep);
    assert.deepEqual(dropped.map((d) => d.numbers), [["37.8"], ["2026-12-03"]]);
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

describe("stage A: chart fallback", async () => {
  const { openInhouse, recordsOnlyChart } = await import("../src/stagea/flow.ts");
  it("records-only chart is never empty and copies record values from the records", () => {
    const cs = withRecords(JSON.parse(readFileSync(new URL("../../../../arena/cases/public/estradiol-3.json", import.meta.url), "utf8")));
    const c = openInhouse("t", { asOf: cs.asOf, timeZone: cs.timeZone, request: cs.request, records: {} as never, inhouse: cs.records } as never);
    const chart = recordsOnlyChart(c);
    assert.ok(chart.facts.length > 0);
    const { dropped } = groundChart({ facts: chart.facts.map((f) => ({ ...f, date: f.date ?? null, status: f.status ?? "", quote: f.quote ?? "", source: f.source ?? "" })), conflicts: [] }, `${JSON.stringify(cs.records)} ${c.digest.identity.birthDates.map((b) => `age ${b.age}`).join(" ")}`);
    assert.equal(dropped.length, 0);
  });
});

describe("stage A: chart hedge", async () => {
  const { chartWithHedge } = await import("../src/stagea/flow.ts");
  const fact = { label: "x", value: "none", source: "conversation", date: null, status: "patient-reported", quote: "No" };
  const chart = (n: number) => ({ value: { facts: Array.from({ length: n }, () => fact), conflicts: [] }, costUsd: 0 });
  const after = <T>(ms: number, v: T, fail = false) => new Promise<T>((res, rej) => setTimeout(() => (fail ? rej(new Error("timeout")) : res(v)), ms));
  it("a fast complete chart is used with no second call", async () => {
    let calls = 0;
    const r = await chartWithHedge(() => { calls++; return after(5, chart(9)); }, 1_000, 8, undefined, 200);
    assert.equal(r.value.facts.length, 9);
    assert.equal(calls, 1);
  });
  it("a slow first call starts one brief call, and the first complete chart wins", async () => {
    const briefs: boolean[] = [];
    const r = await chartWithHedge((_t, brief) => { briefs.push(brief); return brief ? after(10, chart(8)) : after(500, chart(20)); }, 1_000, 8, undefined, 50);
    assert.deepEqual(briefs, [false, true]);
    assert.equal(r.value.facts.length, 8);
  });
  it("a thin chart starts the brief call; a thin chart is kept only when nothing better arrives", async () => {
    let r = await chartWithHedge((_t, brief) => (brief ? after(5, chart(12)) : after(5, chart(2))), 1_000, 8, undefined, 200);
    assert.equal(r.value.facts.length, 12);
    r = await chartWithHedge((_t, brief) => (brief ? after(5, chart(3)) : after(5, chart(2))), 1_000, 8, undefined, 200);
    assert.equal(r.value.facts.length, 2);
  });
  it("both calls failing rejects (the caller hands off with a records-only chart)", async () => {
    await assert.rejects(chartWithHedge(() => after(5, chart(9), true), 1_000, 8, undefined, 200));
  });
});

describe("stage A: chat hedge", async () => {
  const { firstOf, fixedQuestion } = await import("../src/stagea/flow.ts");
  const after = <T>(ms: number, v: T, fail = false) => new Promise<T>((res, rej) => setTimeout(() => (fail ? rej(new Error("timeout")) : res(v)), ms));
  it("a hung first call is beaten by the twin started at the hedge time", async () => {
    let n = 0;
    const v = await firstOf([() => { n++; return after(500, "first"); }, () => { n++; return after(10, "twin"); }], 30);
    assert.equal(v, "twin");
    assert.equal(n, 2);
  });
  it("a fast first call never starts the twin", async () => {
    let n = 0;
    assert.equal(await firstOf([() => { n++; return after(5, "a"); }, () => { n++; return after(5, "b"); }], 50), "a");
    await after(80, 0);
    assert.equal(n, 1);
  });
  it("an early failure starts the twin at once; both failing rejects", async () => {
    assert.equal(await firstOf([() => after(5, "x", true), () => after(5, "ok")], 1_000), "ok");
    await assert.rejects(firstOf([() => after(5, "x", true), () => after(5, "y", true)], 10));
  });
  it("the fixed fallback question lists checklist items, no clinical claims", () => {
    const q = fixedQuestion("combined-oral-contraceptive");
    assert.match(q, /could you tell me about each of these/);
    assert.ok(q.split("\n").length >= 3);
  });
});
