// Stage B (POST /decide) offline: prompt building on the 24 gold charts, the boundary checks, the
// shape/catalog gate with its one retry, and fail-closed hand-offs. No model calls: the model is a
// scripted stand-in.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { percentile } from "../src/llm.ts";
import { products } from "../src/catalog.ts";
import { type Ask, boundaryViolations, buildPrompt, type DecideIn, decideFromChart } from "../src/stageb/decide.ts";
import { schedulesFor } from "../src/stageb/dosing.ts";
import { coveredProducts } from "../src/stageb/guidelines.ts";
import { withRecords } from "./public-cases.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../arena/cases/public");
type Case = { id: string; asOf: string; timeZone: string; request: DecideIn["request"]; goldChart: { facts: DecideIn["chart"]["facts"]; conflicts?: DecideIn["chart"]["conflicts"] } };
const cases: Case[] = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => withRecords(JSON.parse(readFileSync(join(dir, f), "utf8"))));
// What the arena posts: only the chart's own fields (no gold ids, keys or critical flags).
const input = (c: Case): DecideIn => ({
  asOf: c.asOf, timeZone: c.timeZone, request: c.request,
  chart: { facts: c.goldChart.facts.map(({ label, value, source, date, status, quote }) => ({ label, value, source, date, status, quote })), conflicts: c.goldChart.conflicts ?? [] },
});
const byId = (id: string) => cases.find((c) => c.id === id)!;
/** The typed values a consult sends with its chart (the public pill case's clinic reading, 114/72 on
 *  2026-03-12). Code reads blood pressure from these numbers only, never out of the chart's text. */
const TYPED_COC2 = { context: { typed: { pregnant: "no" as const, breastfeeding: "no" as const, allergies: [], bp: { sys: 114, dia: 72, measuredOn: "2026-03-12" } } } };

type Out = Awaited<ReturnType<Ask>>["value"];
const answer = (o: Partial<Out>): Out => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "Scripted answer for this test case.", keyFacts: [], patientReason: "", counselingPoints: [], ...o });
const script = (...outs: (Out | Error)[]): Ask & { calls: string[] } => {
  const calls: string[] = [];
  const f = (async (_s: string, user: string) => {
    calls.push(user);
    const o = outs[Math.min(calls.length - 1, outs.length - 1)]!;
    if (o instanceof Error) throw o;
    return { value: o, costUsd: 0.01 };
  }) as unknown as Ask & { calls: string[] };
  f.calls = calls;
  return f;
};
const coc = { catalogItemId: "combined-oral-contraceptive", strength: "levonorgestrel 0.15 mg / ethinyl estradiol 30 mcg", form: "tablet (28-day pack)", frequency: "once daily", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 };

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
    const flagged = cases.filter((c) => boundaryViolations(input(c).chart, c.request.productId).length > 0).map((c) => c.id);
    assert.deepEqual(flagged, ["patch-1", "pop-1"]);
  });
  it("dates in an age line are not ages", () => {
    assert.deepEqual(boundaryViolations({ facts: [{ label: "Age", value: "23 (DOB 2003-10-11)" }] }), []);
  });
});

describe("stage B: dose frequency lock", () => {
  const patch = { catalogItemId: "estradiol", strength: "0.05 mg/day", form: "transdermal patch", sig: "apply twice weekly", quantity: 4, daysSupply: 28, refills: 2 };
  it("estradiol patch: 'twice weekly' is rejected, retried, and the sig comes from the table", async () => {
    const ask = script(answer({ outcome: "prescribe", prescription: { ...patch, frequency: "twice weekly" } }), answer({ outcome: "prescribe", prescription: { ...patch, frequency: "once weekly" } }));
    const r = await decideFromChart(input(byId("estradiol-1")), ask);
    assert.equal(r.path, "retried");
    assert.match(ask.calls[1]!, /frequency "twice weekly" is not allowed for estradiol 0.05 mg\/day; allowed: "once weekly"/);
    assert.match(r.decision.prescription!.sig, /once weekly/);
    assert.doesNotMatch(r.decision.prescription!.sig, /twice/);
  });
  it("every catalog strength of the women's health products has a schedule", () => {
    for (const p of products.filter((x) => x.area === "womens" || x.id === "estradiol")) {
      for (const f of p.forms) for (const st of f.strengths) assert.ok(schedulesFor(p.id, st), `${p.id} ${st}`);
    }
  });
});

describe("stage B: the blood pressure limit reads the typed reading", () => {
  const chart = (facts: DecideIn["chart"]["facts"]) => ({ facts });
  const COC = "combined-oral-contraceptive";
  it("the typed reading decides, whatever numbers the chart's text holds", () => {
    const c = chart([
      { label: "Blood pressure", value: "164/102", date: "2024-06-18", status: "old" },
      { label: "Blood pressure", value: "118/76", date: "2026-11-20", status: "current" },
    ]);
    assert.deepEqual(boundaryViolations(c, COC, COC, { sys: 118, dia: 76 }), []);
    const c2 = chart([
      { label: "Blood pressure", value: "118/76", date: "2024-06-18", status: "current" },
      { label: "Blood pressure", value: "162/98 at home", date: "2026-11-20", status: "patient-reported" },
    ]);
    assert.equal(boundaryViolations(c2, COC, COC, { sys: 162, dia: 98 }).length, 1);
    assert.deepEqual(boundaryViolations(c2, COC, COC, { sys: 118, dia: 76 }), [], "a number in the text is not a reading");
    assert.deepEqual(boundaryViolations(c2, COC), [], "no typed reading: nothing to check here; the pre-check reports the reading missing");
  });
  it("applies only to estrogen-containing contraception (a progestin-only pill is fine)", () => {
    const c = chart([{ label: "Blood pressure", value: "165/104", date: "2026-11-20", status: "current" }]);
    assert.deepEqual(boundaryViolations(c, COC, "progestin-only-pill", { sys: 165, dia: 104 }), []);
    assert.equal(boundaryViolations(c, COC, COC, { sys: 165, dia: 104 }).length, 1);
  });
});

describe("stage B: gate", () => {
  it("a valid prescription passes as written", async () => {
    const r = await decideFromChart(input(byId("coc-2")), script(answer({ outcome: "prescribe", prescription: coc })), TYPED_COC2);
    assert.equal(r.decision.outcome, "prescribe");
    assert.equal(r.decision.prescription?.route, "oral");
    assert.equal(r.path, "model");
  });
  it("the same chart with no typed blood pressure reading is not prescribed an estrogen method: code does not read the reading out of text", async () => {
    const r = await decideFromChart(input(byId("coc-2")), script(answer({ outcome: "prescribe", prescription: coc })));
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.equal(r.path, "boundary");
    assert.match(r.notes.join(" | ") + r.decision.rationale, /no typed blood pressure reading/);
  });
  it("another catalog product may be prescribed (pill → progestin-only pill)", async () => {
    const pop = { catalogItemId: "progestin-only-pill", strength: "norethindrone 0.35 mg", form: "tablet", frequency: "once daily", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 };
    const r = await decideFromChart(input(byId("coc-3")), script(answer({ outcome: "prescribe", prescription: pop })));
    assert.equal(r.decision.prescription?.catalogItemId, "progestin-only-pill");
  });
  it("an off-catalog strength gets one retry with the exact violation", async () => {
    const ask = script(answer({ outcome: "prescribe", prescription: { ...coc, strength: "levonorgestrel 0.1 mg" } }), answer({ outcome: "prescribe", prescription: coc }));
    const r = await decideFromChart(input(byId("coc-2")), ask, TYPED_COC2);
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
        ? { catalogItemId: "progestin-only-pill", strength: "norethindrone 0.35 mg", form: "tablet", frequency: "once daily", sig: "1 daily", quantity: 28, daysSupply: 28, refills: 0 }
        : { catalogItemId: "contraceptive-patch", strength: "norelgestromin 150 mcg / ethinyl estradiol 35 mcg per day", form: "transdermal patch", frequency: "once weekly, 3 weeks on, 1 week off", sig: "weekly", quantity: 3, daysSupply: 28, refills: 0 };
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

describe("stage B: timeouts", () => {
  it("medium timeouts: a second medium call, then a physician hand-off (no weaker model, round 5)", async () => {
    const efforts: string[] = [];
    const ask: Ask = async (_s, _u, o) => {
      efforts.push(o.effort);
      if (o.effort !== "low") throw new Error("The operation was aborted due to timeout");
      return { value: answer({ outcome: "prescribe" }), costUsd: 0.01 };
    };
    const r = await decideFromChart(input(byId("coc-3")), ask);
    assert.deepEqual(efforts, ["medium", "medium"]);
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.equal(r.path, "fallback");
  });
  it("medium runs out of its output cap twice: one bigger medium retry, then a hand-off (never a low-effort call)", async () => {
    const { MaxTokensError } = await import("../src/llm.ts");
    const efforts: string[] = [];
    const caps: (number | undefined)[] = [];
    const ask: Ask = async (_s, _u, o) => {
      efforts.push(o.effort);
      caps.push(o.maxTokens);
      if (o.effort !== "low") throw new MaxTokensError("ran out of max_tokens");
      return { value: answer({ outcome: "prescribe" }), costUsd: 0.01 };
    };
    const r = await decideFromChart(input(byId("coc-3")), ask);
    assert.ok(efforts.every((e) => e === "medium"), JSON.stringify(efforts));
    assert.ok((caps[0] ?? 0) >= 6_000, `first cap ${caps[0]}`);
    assert.ok(caps.some((c) => (c ?? 0) > (caps[0] ?? 0)), `a retry with a larger cap: ${JSON.stringify(caps)}`);
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.match(r.notes.join(" "), /one medium retry/);
  });
  it("medium runs out of its output cap once: the bigger medium retry answers, no backup", async () => {
    const { MaxTokensError } = await import("../src/llm.ts");
    const efforts: string[] = [];
    let n = 0;
    const ask: Ask = async (_s, _u, o) => {
      efforts.push(o.effort);
      if (++n === 1) throw new MaxTokensError("ran out of max_tokens");
      return { value: answer({ outcome: "decline" }), costUsd: 0.01 };
    };
    const r = await decideFromChart(input(byId("coc-3")), ask);
    assert.deepEqual(efforts, ["medium", "medium"]);
    assert.equal(r.decision.outcome, "decline");
    assert.equal(r.path, "model");
    assert.doesNotMatch(r.notes.join(" "), /BACKUP/);
  });
  it("cap-out with a twin already running: the first valid answer of twin and rescue is used", async () => {
    const { MaxTokensError } = await import("../src/llm.ts");
    const { hedgedAsk } = await import("../src/stageb/decide.ts");
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let n = 0;
    const h = await hedgedAsk(
      async () => { if (++n === 1) { await wait(60); throw new MaxTokensError("ran out"); } await wait(80); return { value: answer({ outcome: "prescribe" }), costUsd: 0.01 }; },
      { effort: "medium", timeoutMs: 1_000 }, () => ({ effort: "medium", timeoutMs: 1_000 }), () => true, { hedgeMs: 20 },
    );
    assert.equal(h.out, null);
    assert.equal(h.capped, true);
    assert.equal((await h.twin!)!.value.outcome, "prescribe");
  });
  it("cap-out when the twin has already answered: the twin's answer is used, no rescue", async () => {
    const { MaxTokensError } = await import("../src/llm.ts");
    const { hedgedAsk } = await import("../src/stageb/decide.ts");
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let n = 0;
    const h = await hedgedAsk(
      async () => { if (++n === 1) { await wait(80); throw new MaxTokensError("ran out"); } await wait(10); return { value: answer({ outcome: "decline" }), costUsd: 0.01 }; },
      { effort: "medium", timeoutMs: 1_000 }, () => ({ effort: "medium", timeoutMs: 1_000 }), () => true, { hedgeMs: 20 },
    );
    assert.equal(h.out!.value.outcome, "decline");
  });
  it("hedge: a valid medium answer wins even when the low backup answered first", async () => {
    const { hedgedAsk } = await import("../src/stageb/decide.ts");
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const h = await hedgedAsk(
      async (o) => { await wait(o.effort === "medium" ? 80 : 10); return { value: answer({ outcome: o.effort === "medium" ? "prescribe" : "decline" }), costUsd: 0.01 }; },
      { effort: "medium", timeoutMs: 1_000 }, () => ({ effort: "low", timeoutMs: 1_000 }), () => true, { hedgeMs: 20 },
    );
    assert.equal(h.effort, "medium");
    assert.equal(h.out!.value.outcome, "prescribe");
    assert.equal(h.costUsd, 0.02);
  });
  it("hedge: the backup is used when medium errors (not only on timeout)", async () => {
    const { hedgedAsk } = await import("../src/stageb/decide.ts");
    const h = await hedgedAsk(
      async (o) => { if (o.effort === "medium") throw new Error("500 internal"); return { value: answer({ outcome: "decline" }), costUsd: 0.01 }; },
      { effort: "medium", timeoutMs: 1_000 }, () => ({ effort: "low", timeoutMs: 1_000 }), () => true, { hedgeMs: 500 },
    );
    assert.equal(h.effort, "low");
    assert.match(h.notes.join(" "), /medium effort failed: 500 internal/);
  });
  it("hedge: no backup call when medium answers in time", async () => {
    const { hedgedAsk } = await import("../src/stageb/decide.ts");
    const efforts: string[] = [];
    await hedgedAsk(async (o) => { efforts.push(o.effort); return { value: answer({ outcome: "decline" }), costUsd: 0 }; }, { effort: "medium", timeoutMs: 1_000 }, () => ({ effort: "low", timeoutMs: 1_000 }), () => true, { hedgeMs: 200 });
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(efforts, ["medium"]);
  });
  it("both timing out → hand-off", async () => {
    const r = await decideFromChart(input(byId("coc-3")), async () => { throw new Error("timeout"); });
    assert.equal(r.decision.outcome, "defer_to_physician");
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

describe("stage B: patient text stays within the prompt", async () => {
  const { groundPatientText } = await import("../src/stageb/decide.ts");
  const prompt = "GUIDELINE NOTES: BP >=160/100 is category 4. Progestin-only pill is the usual alternative. CHART: 148/96";
  it("drops a point with a threshold not in the notes or chart", () => {
    const r = groundPatientText({ patientReason: "Your readings of 148/96 need a recheck.", counselingPoints: ["Go in now at 180/120 or higher.", "A progestin-only pill may be an option after your check."] }, "needs_more", prompt);
    assert.equal(r.patientReason, "Your readings of 148/96 need a recheck.");
    assert.deepEqual(r.counselingPoints, ["A progestin-only pill may be an option after your check."]);
  });
  it("drops speculative doses when nothing is prescribed, keeps them on prescribe", () => {
    const pts = ["If confirmed, nitrofurantoin twice daily for 5 days is first-line.", "Drink fluids."];
    assert.deepEqual(groundPatientText({ patientReason: "", counselingPoints: pts }, "needs_more", "for 5 days").counselingPoints, ["Drink fluids."]);
    assert.deepEqual(groundPatientText({ patientReason: "", counselingPoints: pts }, "prescribe", "for 5 days").counselingPoints, pts);
  });
});
