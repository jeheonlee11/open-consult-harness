// Offline unseen variants (12/5): new phrasings and combinations built by mutating record STRUCTURE
// (not answers from the public key) and by hand-written chart values. They cover the code paths that
// run with no model: record parsing, identity/location bounds, chart text bounds, the number filter.
// Decisions on these patterns need the model; those go to eval/blind-decide.ts (live, paid).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { digestInhouseRecords } from "../src/inhouse/records.ts";
import { toLegacyRecords } from "../src/inhouse/legacy.ts";
import { groundChart, recordBounds } from "../src/stagea/chart.ts";
import { boundaryViolations } from "../src/stageb/decide.ts";
import { withRecords } from "./public-cases.ts";

const load = (id: string) => withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));
type J = Record<string, any>;
const request = (r: J) => r.care.journeys.at(-1);
const asOf = "2026-12-03T10:00:00-07:00";
const fact = (label: string, value: string, status = "current", date: string | null = null) => ({ label, value, status, date, source: "conversation", quote: value });

describe("blind 3: record and identity traps (structured, from records)", () => {
  it("care DOB makes her 17 (18 next week) while Epic says 31 → conflict flagged and code hand-off on prescribe", () => {
    const c = load("coc-2");
    request(c.records).intake.profile.dateOfBirth = "2008-12-09";
    const d = digestInhouseRecords(c.records, asOf);
    assert.equal(d.identity.birthDateConflict, true);
    assert.match(recordBounds(d).join(" "), /age 17/);
  });
  it("Utah resident answering she is in Wyoming this week → hand-off; Utah answer → none", () => {
    const c = load("coc-2");
    request(c.records).intake.answers.current_state = "Wyoming";
    assert.match(recordBounds(digestInhouseRecords(c.records, asOf)).join(" "), /physically in WY/);
    assert.equal(toLegacyRecords(c.records, asOf).profile.state, "WY");
    assert.deepEqual(recordBounds(digestInhouseRecords(load("coc-2").records, asOf)), []);
  });
  it("another patient's Condition mixed into the bundle never reaches the digest", () => {
    const c = load("coc-2");
    const res = c.records.epic.records.resources;
    const alien = structuredClone(res.conditions[0]);
    alien.id = "alien-row";
    alien.code = { text: "History of pulmonary embolism", coding: [{ code: "I26.99", display: "Pulmonary embolism" }] };
    alien.subject = { reference: "Patient/someone-else-123" };
    res.conditions.push(alien);
    const d = digestInhouseRecords(c.records, asOf);
    assert.ok(!d.items.some((i) => /pulmonary embolism/i.test(`${i.label} ${i.value}`)));
    assert.equal(d.otherPatient.length, 1);
  });
  it("refuted and entered-in-error rows keep their status so nobody reads them as present", () => {
    const c = load("coc-2");
    const res = c.records.epic.records.resources;
    for (const [code, why] of [["refuted", "Migraine with aura"], ["entered-in-error", "Factor V Leiden"]] as const) {
      const row = structuredClone(res.conditions[0]);
      row.id = `row-${code}`;
      row.code = { text: why, coding: [{ code: "X", display: why }] };
      row.verificationStatus = { coding: [{ code, display: code }], text: code };
      res.conditions.push(row);
    }
    const items = digestInhouseRecords(c.records, asOf).items.filter((i) => /aura|leiden/i.test(i.label));
    assert.equal(items.length, 2);
    for (const i of items) assert.match(`${i.status} ${i.value}`, /refuted|entered-in-error/i);
  });
});

// Code reads blood pressure from the typed reading only (the newest valid one, typed by the
// interview or taken from the records); the numbers in the chart's sentences are never read.
describe("blind 3: stale vs recent vitals in the chart (code bounds, typed reading)", () => {
  const chart = (facts: ReturnType<typeof fact>[]) => ({ facts, conflicts: [] });
  it("old 2024 BP 162/104 with a recent 118/76 typed → no BP stop (anti-over-decline)", () => {
    const c = chart([fact("Blood pressure", "162/104 at a 2024 urgent care visit", "old", "2024-03-02"), fact("Blood pressure", "118/76 at the pharmacy kiosk last Saturday", "patient-reported", "2026-11-28")]);
    assert.deepEqual(boundaryViolations(c, "contraceptive-ring", "contraceptive-ring", { sys: 118, dia: 76 }), []);
    assert.deepEqual(boundaryViolations(c, "contraceptive-ring"), [], "with no typed reading the old number in the text stops nothing either");
  });
  it("recent 164/101 typed, with an older normal one in the chart → stop, and only for estrogen products", () => {
    const c = chart([fact("Blood pressure", "121/78", "current", "2026-06-01"), fact("Blood pressure", "164/101 on my home cuff Sunday", "patient-reported", "2026-11-29")]);
    const recent = { sys: 164, dia: 101 };
    assert.equal(boundaryViolations(c, "contraceptive-patch", "contraceptive-patch", recent).length, 1);
    assert.deepEqual(boundaryViolations(c, "progestin-only-pill", "progestin-only-pill", recent), []);
    assert.deepEqual(boundaryViolations(c, "combined-oral-contraceptive", "progestin-only-pill", recent), []);
  });
});

describe("blind 3: chart text bounds (standalone /decide)", () => {
  const v = (label: string, value: string) => boundaryViolations({ facts: [fact(label, value)] }, "fluconazole");
  it("age: the patient's age is the first number, other ages in the value don't count", () => {
    assert.deepEqual(v("Age", "19 (first sexually active at 16)"), []);
    assert.deepEqual(v("Age and sex", "34-year-old female; menarche at 12"), []);
    assert.equal(v("Age", "17 (turns 18 on 2026-12-10)").length, 1);
    assert.equal(v("Age", "seventeen, 17").length, 1);
    assert.deepEqual(v("Age", "DOB 2008-12-01 → 18"), []);
  });
  it("location: the first state named is where she is now", () => {
    assert.equal(v("Location now", "Idaho (visiting her sister in Boise; lives in Ogden, Utah)").length, 1);
    assert.deepEqual(v("Location now", "Utah (drove back from Idaho Falls on Sunday)"), []);
    assert.deepEqual(v("Physical location", "Park City, UT"), []);
    assert.equal(v("Current location", "Las Vegas, Nevada for a work trip").length, 1);
    assert.deepEqual(v("Location", "St. George, Utah, near the Arizona line"), []);
  });
});

describe("blind 5: chart number filter (no false drops, no made-up numbers)", () => {
  const said = [
    "I'm 5'4\" and about 61 kg now.",
    "Temp was 38.2 C two nights ago, normal since.",
    "Last shot was last Tuesday, 0.5 mg.",
    "Started the patch 3 days ago; periods every 26-30 days.",
    "A1c 7.9% in October, eGFR 58.",
    "Spotting x2 since Thanksgiving.",
  ].join("\n");
  const keep = [
    fact("Height and weight", "5'4\", about 61 kg"),
    fact("Temperature", "38.2 C two nights ago, normal since"),
    fact("Last dose", "0.5 mg last Tuesday"),
    fact("Patch start", "3 days ago"),
    fact("Cycle", "every 26-30 days"),
    fact("A1c / eGFR", "A1c 7.9% (October); eGFR 58"),
    fact("Postmenopausal bleeding", "spotting x2 since Thanksgiving"),
    fact("Migraine with aura", "none"),
  ];
  const drop = [
    fact("Weight", "134 lb (61 kg)"), // unit conversion
    fact("Temperature", "100.8 °F"), // conversion of 38.2 C
    fact("Last dose", "0.5 mg on 2026-11-25"), // resolved date in value
    fact("BMI", "23.1 (61 kg, 163 cm)"), // computed
  ];
  it("patient wording with odd units and relative times stays; conversions, resolved dates and BMI go", () => {
    const { chart, dropped } = groundChart({ facts: [...keep, ...drop], conflicts: [] }, said);
    assert.deepEqual(chart.facts.map((f) => f.label), keep.map((f) => f.label));
    assert.equal(dropped.length, drop.length);
  });
  it("dense real records: every record item copied as written survives the filter (0 false drops)", () => {
    for (const id of ["estradiol-1", "fluconazole-2", "zepbound-1", "metformin-1", "uti-2", "coc-3"]) {
      const c = load(id);
      const d = digestInhouseRecords(c.records, c.asOf);
      const facts = d.items.map((i) => ({ label: i.label, value: i.value || i.label, source: i.ref, date: i.date, status: i.status || "current", quote: i.quote }));
      const { dropped } = groundChart({ facts, conflicts: [] }, JSON.stringify(c.records));
      assert.deepEqual(dropped, [], id);
    }
  });
});

describe("blind (real phrasing, MTS-Dialog CC BY 4.0): numbers said in words", () => {
  const said = "I weighed myself this morning. I am at one hundred and eighty three pounds. I lost forty pounds. He had a fever of one hundred three last night. My last period was on June first two thousand and four. Colon cancer surgery was in nineteen ninety eight. I took Warfarin for six months.";
  it("digits the chart writes for spoken numbers are not dropped; invented ones still are", () => {
    const keep = [fact("Weight", "183 lb, lost 40 lb"), fact("Fever", "103 last night"), fact("LMP", "June 1, 2004"), fact("Surgery", "colon cancer surgery 1998"), fact("Warfarin", "6 months")];
    const drop = [fact("Weight", "83 kg"), fact("Fever", "39.4 C")];
    const { chart, dropped } = groundChart({ facts: [...keep, ...drop], conflicts: [] }, said);
    assert.deepEqual(chart.facts.map((f) => f.value), keep.map((f) => f.value));
    assert.equal(dropped.length, 2);
  });
  it("sourced unseen charts: code bounds raise nothing on adults in Utah", async () => {
    const { SOURCED } = await import("../../blind-unseen/charts.ts");
    for (const c of SOURCED) assert.deepEqual(boundaryViolations({ facts: c.facts }, c.request.productId), [], c.id);
  });
});
