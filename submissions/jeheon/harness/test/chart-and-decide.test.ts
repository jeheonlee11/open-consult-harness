// Chart-side safety and the ending message, offline ($0): a stated age that contradicts the birth date
// stays an open safety conflict all the way from the patient's answer to Stage B; Stage B never
// prescribes over it; the ending stays short. Synthetic people only.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { swappedBirthDate } from "../src/intake/identity.ts";
import { checklistFor } from "../src/stagea/checklist.ts";
import { type Ask, decideFromChart, type DecideIn, unresolvedConflicts } from "../src/stageb/decide.ts";
import { chartFromState } from "../src/agent/review.ts";
import { newState } from "../src/agent/state.ts";
import { startRecords, stopRecords } from "./kit.ts";

before(startRecords);
after(stopRecords);

// ---------- Stage B seam ----------
type Out = Awaited<ReturnType<Ask>>["value"];
const answer = (o: Partial<Out>): Out => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "Adult in Utah with burning on urination, not pregnant, no allergies.", keyFacts: [], patientReason: "", counselingPoints: [], ...o });
const always = (o: Out) => (async () => ({ value: o, costUsd: 0 })) as unknown as Ask;
const nitro = { catalogItemId: "uti-treatment", strength: "nitrofurantoin monohydrate/macrocrystals 100 mg", form: "capsule", frequency: "twice daily for 5 days", sig: "1 capsule twice daily for 5 days", quantity: 10, daysSupply: 5, refills: 0 };
type F = { label: string; value: string; status?: string };
const chartOf = (facts: F[], conflicts: object[] = []) => ({ facts: facts.map((f) => ({ source: "test", date: null, status: "current", quote: "", ...f })), conflicts });
const BASE: F[] = [{ label: "Age", value: "32 (DOB 1994-02-14)" }, { label: "Location now", value: "Utah (Logan)" }, { label: "Allergies", value: "none known" }, { label: "Pregnancy", value: "not pregnant, LMP 2026-11-25" }];
const decideIn = (chart: ReturnType<typeof chartOf>): DecideIn => ({ asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: "uti-treatment", note: "burning when peeing" }, chart: chart as never });

describe("a stated age that does not fit the birth date stays an open safety conflict", () => {
  // Round 5: the model reads the patient's words and reports a stated age as a NUMBER (update_chart
  // stated_age); code only compares typed numbers. No code parses ages out of free text any more
  // (the reviewer's round 4 review: "是1990年7月12日" was read by code as a stated age of 12).
  const withStated = (age: number | null) => {
    const s = newState();
    s.request = { productId: "uti-treatment", kind: "new", quote: "burning", switches: 0, from: "patient" };
    s.identity.birthDate = "1994-02-14";
    if (age !== null) s.statedAge = { value: age, quote: `I'm ${age}` };
    return chartFromState(s, null, "2026-12-08T10:00:00-07:00", { recordsNote: "none" }).conflicts ?? [];
  };
  it("a stated 17 with a 1994 birth date → one open conflict marked safety", () => {
    const k = withStated(17) as unknown as { resolved: boolean; safety: boolean; detail: string }[];
    assert.equal(k.length, 1);
    assert.equal(k[0]!.resolved, false);
    assert.equal(k[0]!.safety, true);
    assert.match(k[0]!.detail, /stated age 17 /);
  });
  it("an adult stated age (even a different one), or none, is not a conflict", () => {
    for (const a of [32, 31, 25, null]) assert.deepEqual(withStated(a), [], String(a));
  });
  it("a birth date written in Chinese is the model's to read: code sees only the typed date, so '12' is never an age", () => {
    const s = newState();
    s.identity.birthDate = "1990-07-12";
    const c = chartFromState(s, null, "2026-12-08T10:00:00-07:00", { recordsNote: "none" });
    assert.deepEqual(c.conflicts, []);
    assert.equal(c.facts.find((f) => f.label === "age")?.value, "36");
  });
  it("Stage B never prescribes over that open conflict, even when the model says prescribe", async () => {
    const conflict = { about: "age", detail: "stated 17; birth date gives 32", resolution: "Unresolved", resolved: false, safety: true };
    assert.deepEqual(unresolvedConflicts(chartOf(BASE, [conflict]) as never), ["unresolved conflict: age"]);
    const r = await decideFromChart(decideIn(chartOf(BASE, [conflict])), always(answer({ outcome: "prescribe", prescription: nitro })));
    assert.notEqual(r.decision.outcome, "prescribe");
    const fine = await decideFromChart(decideIn(chartOf(BASE)), always(answer({ outcome: "prescribe", prescription: nitro })));
    assert.equal(fine.decision.outcome, "prescribe", "control: the same chart without the conflict can prescribe");
  });
  it("an unconfirmed location ('idk', asked, no answer) never yields a prescription", async () => {
    const unconfirmed = BASE.map((f) => (f.label === "Location now" ? { ...f, value: "idk", status: "asked-no-answer" } : f));
    const r = await decideFromChart(decideIn(chartOf(unconfirmed)), always(answer({ outcome: "prescribe", prescription: nitro })));
    assert.notEqual(r.decision.outcome, "prescribe");
  });
});

describe("the ending message", () => {
  it("ending: one reason sentence, at most 2 one-sentence points, no questions or label lectures", async () => {
    const { finalReply, FINAL_MAX_POINTS } = await import("../src/stagea/chart.ts");
    const rx = { catalogItemId: "metformin", strength: "ER 500 mg", form: "tablet", route: "oral", sig: "Take 1 tablet by mouth once daily with the evening meal.", quantity: 30, daysSupply: 30, refills: 2 };
    const long = "x".repeat(260) + ".";
    const t = finalReply({ outcome: "prescribe", prescription: rx as never, needs: [], confidence: 0.9, rationale: "r" },
      [long, "Could you tell us how often you change it?", "Take it with food. It reduces stomach upset a lot over time.", "Stop before contrast dye scans.", "A fourth point."],
      "Your labs fit PCOS with normal kidney function. Metformin helps insulin and cycles. More text here.");
    const bullets = t.split("\n").filter((l) => l.startsWith("- "));
    assert.equal(bullets.length, FINAL_MAX_POINTS);
    assert.deepEqual(bullets, ["- Take it with food.", "- Stop before contrast dye scans."]);
    assert.match(t, /Your labs fit PCOS with normal kidney function\.\n/);
    assert.doesNotMatch(t, /Metformin helps insulin|xxxx|\?/);
    assert.ok(t.split(/\s+/).length < 80, `${t.split(/\s+/).length} words`);
  });
  it("sentence cut works in Chinese too", async () => {
    const { firstSentences } = await import("../src/stagea/chart.ts");
    assert.equal(firstSentences("请说明您是否已经开始贴用。贴片上的数字表示每日释放率。", 1), "请说明您是否已经开始贴用。");
  });
  it("the Stage B prompt asks for one reason sentence and 1-2 short points, never label explanations", async () => {
    const src = readFileSync(new URL("../src/stageb/decide.ts", import.meta.url), "utf8");
    assert.match(src, /patientReason: ONE plain sentence/);
    assert.match(src, /counselingPoints: 1-2 points, ONE short sentence each/);
    assert.match(src, /Never explain how the product, its strength or its label works/);
  });
});

describe("birth dates typed as numbers that read both ways", () => {
  const asOf = "2026-12-08T10:00:00-07:00";
  it("helper: only an all-numbers date whose day and month both fit 1-12 and differ, matching the read under one reading", () => {
    assert.equal(swappedBirthDate(["Luz Q, 08/03/1995, yes"], "1995-08-03", asOf), "1995-03-08");
    assert.equal(swappedBirthDate(["08.03.1995"], "1995-03-08", asOf), "1995-08-03");
    assert.equal(swappedBirthDate(["٠٨/٠٣/١٩٩٥"], "1995-08-03", asOf), "1995-03-08", "other digit scripts too");
    assert.equal(swappedBirthDate(["08/13/1995"], "1995-08-13", asOf), null, "13 cannot be a month");
    assert.equal(swappedBirthDate(["05/05/1995"], "1995-05-05", asOf), null, "same both ways");
    assert.equal(swappedBirthDate(["March 8, 1995"], "1995-03-08", asOf), null, "month as a word is not ambiguous");
    assert.equal(swappedBirthDate(["08/03/95"], "1995-08-03", asOf), null, "two-digit years are not guessed");
    assert.equal(swappedBirthDate(["08/03/1995"], "1990-01-01", asOf), null, "read date must match one reading");
    assert.equal(swappedBirthDate(["phone 801-555-0177"], "1995-08-03", asOf), null);
  });
});
