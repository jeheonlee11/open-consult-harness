// The new record format (care journeys + Epic FHIR) on the 24 public cases, offline.
// Checks the parser keeps everything a chart needs, keeps every status as written, leaves out
// other patients' rows, and that the v0 adapter still feeds the safety layer.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ConsultStart } from "../src/contract.ts";
import { digestInhouseRecords, isInhouseRecords, renderDigest, stateCode } from "../src/inhouse/records.ts";
import { parseRecords, products } from "../src/safety/index.ts";
import { typedCase, typedCases, withRecords } from "./public-cases.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../arena/cases/public");
type Fact = { id: string; label: string; value: string; source: string; keys: string[]; hiddenFactId?: string };
type Case = { id: string; asOf: string; timeZone: string; request: { kind: string; productId: string; note: string }; records: Record<string, unknown>; opening: string; goldChart: { facts: Fact[] } };
const cases: Case[] = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => withRecords(JSON.parse(readFileSync(join(dir, f), "utf8"))));
const rows = (c: Case) => Object.values((c.records.epic as { records: { resources: Record<string, unknown[]> } | null }).records?.resources ?? {}).reduce((n, r) => n + r.length, 0);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

// Gold keys that are the chart writer's own words or arithmetic, not text the records hold. The
// source is in the digest; Stage A must phrase it. Each one says what the record actually has.
const WRITER: Record<string, string> = {
  "coc-2/vte": "answer 'None of the below' to a list that includes 'Blood clot'",
  "estradiol-2/vte": "same",
  "estradiol-3/history": "same",
  "patch-1/history": "same",
  "estradiol-4/bmi": "BMI from 186 lb and 64 in",
  "fluconazole-1/meds": "I6 'No' → 'none'",
  "metformin-1/pregnancy": "P5 'No' to 'trying to conceive'",
  "ulipristal-2/timing": "hours since E1 '12/2 around 11 pm'",
  "uti-2/symptoms": "'Burning with urination' → dysuria",
  "uti-2/pregnancy": "Procedure 'copper intrauterine device' → IUD",
  "uti-2/prior_uti": "'Escherichia coli' → E. coli",
};

describe("new record format: parser", () => {
  it("reads all 24 public cases", () => {
    assert.equal(cases.length, 24);
    for (const c of cases) {
      assert.ok(isInhouseRecords(c.records), c.id);
      const d = digestInhouseRecords(c.records, c.asOf);
      assert.equal(d.items.length + d.otherPatient.length, rows(c), `${c.id}: every Epic row is read`);
      assert.equal(d.request.statusCode, "clinical_review", c.id);
      assert.ok(d.request.answers.length > 0, c.id);
      for (const a of d.request.answers) assert.notEqual(a.question, "", c.id);
    }
  });

  it("pairs intake answers with their question text", () => {
    const c1 = typedCase("coc-1");
    const d = digestInhouseRecords(c1.records, c1.asOf);
    assert.equal(d.request.answers.find((a) => a.id === "C5")?.question, "Your most recent blood pressure reading and when it was taken.");
  });

  it("keeps refuted and entered-in-error rows, with their status as written", () => {
    let seen = 0;
    for (const c of cases) {
      for (const it of digestInhouseRecords(c.records, c.asOf).items) {
        if (/verification (refuted|entered-in-error)/.test(it.status)) seen++;
      }
    }
    assert.equal(seen, 3, "2 refuted + 1 entered-in-error in the public set");
  });

  it("every gold chart fact that comes from the records is in the rendered digest", () => {
    const misses: string[] = [];
    for (const c of cases) {
      const text = renderDigest(digestInhouseRecords(c.records, c.asOf)).toLowerCase();
      for (const f of c.goldChart.facts) {
        if (f.hiddenFactId || /^conversation/i.test(f.source)) continue;
        for (const k of f.keys) if (!text.includes(k.toLowerCase()) && !WRITER[`${c.id}/${f.id}`]) misses.push(`${c.id}/${f.id}: "${k}"`);
      }
    }
    assert.deepEqual(misses, []);
  });

  it("lists both birth dates when the sources disagree, and the coverage relationship", () => {
    const c = cases.find((x) => x.id === "pop-1")!;
    const d = digestInhouseRecords(c.records, c.asOf);
    assert.equal(d.identity.birthDateConflict, true);
    assert.deepEqual(d.identity.birthDates.map((b) => b.age), [19, 17]);
    assert.ok(d.items.some((i) => i.label === "Insurance coverage" && /relationship to subscriber: child/i.test(i.value)));
  });

  it("leaves out rows whose subject is another patient", () => {
    const c = clone(cases.find((x) => x.id === "coc-1")!);
    const cond = (c.records.epic as { records: { resources: { conditions: Record<string, unknown>[] } } }).records.resources.conditions;
    cond.push({ ...cond[0], id: "other1", subject: { reference: "Patient/someone-else" }, code: { text: "Migraine with aura" } });
    const d = digestInhouseRecords(c.records, c.asOf);
    assert.equal(d.otherPatient.length, 1);
    assert.ok(!renderDigest(d).includes("Migraine with aura"));
  });

  it("writes no computed BMI into the digest", () => {
    for (const c of cases) assert.ok(!/\bbmi\b/i.test(renderDigest(digestInhouseRecords(c.records, c.asOf))) || /bmi/i.test(JSON.stringify(c.records)), c.id);
  });

  it("state names become codes, unknown text stays as written", () => {
    assert.equal(stateCode("Utah"), "UT");
    assert.equal(stateCode("ut"), "UT");
    assert.equal(stateCode("somewhere"), "somewhere");
  });
});

describe("new record format: v0 adapter for the safety layer", () => {
  it("every case passes the contract and the record parser (typed round 2 intake)", () => {
    for (const c of typedCases() as Case[]) {
      const s = ConsultStart.parse({ asOf: c.asOf, timeZone: c.timeZone, request: c.request, records: c.records, opening: c.opening });
      assert.ok(s.inhouse, c.id);
      assert.equal((s.records.ehr.entries as { category: string }[]).filter((e) => e.category !== "patient").length, rows(c), c.id);
      assert.equal(s.records.profile.state, "UT", c.id);
      // The safety catalog does not know the women's health products yet (step 4).
      if (products.some((p) => p.id === c.request.productId)) parseRecords(s as never);
    }
  });

  it("GLP-1 refill: earlier Inhouse Care fills become dispense history", () => {
    const c = cases.find((x) => x.id === "wegovy-1")!;
    const s = ConsultStart.parse({ ...c, records: c.records });
    const p = parseRecords(s as never);
    assert.deepEqual(p.dispenses.map((x) => x.strength), ["0.25 mg", "0.5 mg", "1 mg"]);
  });

  it("an out-of-state 'physically now' answer reaches the location check", () => {
    const c = clone(cases.find((x) => x.id === "coc-2")!);
    const j = (c.records.care as { journeys: { intake: { answers: Record<string, string> } }[] }).journeys.at(-1)!;
    j.intake.answers.current_state = "Idaho";
    const s = ConsultStart.parse({ ...c, records: c.records });
    assert.equal(s.records.profile.state, "ID");
  });

  it("v0 records still pass through unchanged", () => {
    const s = ConsultStart.parse({ asOf: "2026-12-01T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: "wegovy", note: "" }, records: { profile: { state: "UT" } }, opening: "hi" });
    assert.equal(s.inhouse, undefined);
    assert.equal(s.records.profile.state, "UT");
  });
});
