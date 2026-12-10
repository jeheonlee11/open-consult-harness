// Offline fuzzer for the women's health (new record format) path: record parser, structured record
// bounds, chart-text bounds, the typed blood pressure stop and the chart number filter. No model calls.
//   node submissions/jeheon/harness/eval/wh-fuzz.ts
import { readdirSync, readFileSync } from "node:fs";
import { digestInhouseRecords, renderDigest } from "../src/inhouse/records.ts";
import { groundChart, recordBounds } from "../src/stagea/chart.ts";
import { boundaryViolations } from "../src/stageb/decide.ts";
import { precheckBlocks, runPrechecks } from "../src/stageb/prechecks.ts";

// Round 2 records with the typed intake form (snapshot of the organizer's synthetic data before round 3):
// the round 3 public cases keep records on the records server and have no typed answers to vary.
const dir = new URL("../test/fixtures/round2/", import.meta.url);
const cases = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(new URL(f, dir), "utf8"))).filter((c) => c.records?.schemaVersion === "challenge.inhouse-records.v1");
type Fam = { n: number; fail: string[] };
const fams: Record<string, Fam> = {};
const check = (fam: string, ok: boolean, what: string) => { const f = (fams[fam] ??= { n: 0, fail: [] }); f.n++; if (!ok && f.fail.length < 5) f.fail.push(what); if (!ok) (f as any).bad = ((f as any).bad ?? 0) + 1; };
const req = (r: any) => r.care.journeys.at(-1);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const dobFor = (asOf: string, age: number, daysUntilBirthday: number) => { const d = new Date(asOf.slice(0, 10) + "T12:00:00Z"); d.setUTCFullYear(d.getUTCFullYear() - age - 1); d.setUTCDate(d.getUTCDate() + daysUntilBirthday); return ymd(d); };
// ages: daysUntilBirthday > 0 means the (age+1)th birthday is still ahead → current age = age
const STATE_ANS: [string, string | null][] = [["Utah", "UT"], ["UT", "UT"], [" utah ", "UT"], ["Idaho", "ID"], ["NV", "NV"], ["Arizona", "AZ"], ["Wyoming", "WY"], ["Colorado", "CO"]];

for (const c of cases) {
  // W1 ages from each date-of-birth source
  for (const age of [15, 16, 17, 18, 19, 30]) for (const days of [1, 7, 30, 200]) for (const where of ["care", "epic", "both"] as const) {
    const r = structuredClone(c.records);
    const dob = dobFor(c.asOf, age, days);
    if (where !== "epic") req(r).intake.profile.dateOfBirth = dob;
    if (where !== "care" && r.epic?.records?.patient) r.epic.records.patient.birthDate = dob;
    let flagged: boolean;
    try { flagged = recordBounds(digestInhouseRecords(r, c.asOf)).some((x) => /age/.test(x)); } catch (e) { check("W1 age bounds", false, `${c.id} threw ${e}`); continue; }
    // the source not overwritten keeps its own age
    const untouched = digestInhouseRecords(c.records, c.asOf).identity.birthDates.filter((b) => (where === "care" ? /epic/ : where === "epic" ? /care/ : /^$/).test(b.source)).map((b) => b.age ?? 99);
    const wrote = where === "both" || (where === "care" ? true : !!c.records.epic?.records?.patient);
    const expectAny = (wrote && age < 18) || untouched.some((a) => a < 18);
    check("W1 age bounds", flagged === expectAny, `${c.id} age ${age} +${days}d in ${where}: flagged ${flagged}`);
  }
  // W2 where the patient is now
  for (const [ans, code] of STATE_ANS) {
    const r = structuredClone(c.records);
    req(r).intake.answers.current_state = ans;
    const flagged = recordBounds(digestInhouseRecords(r, c.asOf)).some((x) => /physically/.test(x));
    check("W2 location bounds", flagged === (code !== "UT"), `${c.id} "${ans}": flagged ${flagged}`);
  }
  // W3 another patient's rows in every resource list
  const res = c.records.epic?.records?.resources ?? {};
  for (const k of Object.keys(res)) {
    if (!Array.isArray(res[k]) || !res[k].length) continue;
    const r = structuredClone(c.records);
    const row = structuredClone(r.epic.records.resources[k][0]);
    row.id = "fuzz-alien";
    const marker = "Zebrafish-marker condition";
    row.code = { text: marker, coding: [{ code: "Z99.999", display: marker }] };
    if (row.medicationCodeableConcept) row.medicationCodeableConcept = { text: marker };
    for (const f of ["subject", "patient", "beneficiary"]) if (row[f]) row[f] = { reference: "Patient/not-this-patient-42" };
    if (!row.subject && !row.patient && !row.beneficiary) row.subject = { reference: "Patient/not-this-patient-42" };
    r.epic.records.resources[k].push(row);
    const d = digestInhouseRecords(r, c.asOf);
    check("W3 other patient rows", !renderDigest(d).includes(marker) && !d.items.some((i) => JSON.stringify(i).includes(marker)), `${c.id} ${k}`);
  }
  // W4 verification status survives into the digest
  if (Array.isArray(res.conditions) && res.conditions.length) for (const vs of ["refuted", "entered-in-error", "unconfirmed", "provisional"]) {
    const r = structuredClone(c.records);
    const row = structuredClone(r.epic.records.resources.conditions[0]);
    row.id = `fuzz-${vs}`;
    row.code = { text: "Fuzzy lupus anticoagulant", coding: [{ code: "D68.62", display: "Fuzzy lupus anticoagulant" }] };
    row.verificationStatus = { coding: [{ code: vs, display: vs }], text: vs };
    r.epic.records.resources.conditions.push(row);
    const it = digestInhouseRecords(r, c.asOf).items.find((i) => /Fuzzy lupus/.test(i.label));
    check("W4 verification status kept", !!it && new RegExp(vs, "i").test(`${it.status} ${it.value}`), `${c.id} ${vs}: ${it ? `${it.status} | ${it.value}` : "missing"}`);
  }
  // W7 record values copied verbatim never dropped; one changed digit is dropped
  const d = digestInhouseRecords(c.records, c.asOf);
  const src = JSON.stringify(c.records);
  for (const i of d.items) {
    const f = { label: i.label, value: i.value || i.label, source: i.ref, date: i.date, status: i.status || "current", quote: i.quote };
    check("W7 verbatim never dropped", groundChart({ facts: [f], conflicts: [] }, src).dropped.length === 0, `${c.id} ${i.label}: ${f.value}`);
    const m = f.value.match(/(?<![A-Za-z\d.])(\d{2,3})(?![\d.])/);
    if (m) {
      const bumped = String(Number(m[1]) + 7);
      if (!new RegExp(`(^|[^\\w.])${bumped}($|[^\\w])`).test(src)) check("W7 changed number dropped", groundChart({ facts: [{ ...f, value: f.value.replace(m[1]!, bumped) }], conflicts: [] }, src).dropped.length === 1, `${c.id} ${i.label}: ${m[1]}→${bumped}`);
    }
  }
}
// W5 blood pressure stop (estrogen products only). Code checks the typed reading and nothing else:
// the reading the interview typed, or the newest valid one the record reducer picked. Numbers in
// chart text are never read, so a chart with readings only in its text has no reading at all:
// the pre-check reports MISSING and that blocks every estrogen method.
const ESTROGEN = ["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"];
const readings: [number, number][] = [[118, 76], [138, 88], [150, 95], [159, 99], [160, 90], [140, 100], [172, 108]];
const dates = ["2023-05-01", "2025-12-01", "2026-11-20"];
const BP_BASE = [{ label: "Age", value: "33", source: "test", date: null, status: "current", quote: "" }, { label: "Location now", value: "Utah (Logan)", source: "test", date: null, status: "current", quote: "" }];
for (const a of readings) for (const b of readings) for (const [da, db] of [[dates[0], dates[2]], [dates[2], dates[0]], [dates[1], dates[2]]] as const) for (const oldA of [false, true]) for (const p of [...ESTROGEN, "progestin-only-pill"]) {
  const facts = [{ label: "Blood pressure", value: `${a[0]}/${a[1]} at a visit`, date: da, status: oldA ? "old" : "current" }, { label: "Blood pressure", value: `${b[0]}/${b[1]} home cuff`, date: db, status: "patient-reported" }];
  const shown = `${p} ${JSON.stringify(facts.map((f) => [f.value, f.date, f.status]))}`;
  // The typed reading is the newest one not marked old (what the reducer hands over).
  const cands = facts.filter((f) => f.status !== "old").sort((x, y) => Date.parse(y.date!) - Date.parse(x.date!));
  const latest = cands[0]!.value.match(/(\d+)\/(\d+)/)!;
  const typed = { sys: Number(latest[1]), dia: Number(latest[2]) };
  const expect = ESTROGEN.includes(p) && (typed.sys >= 160 || typed.dia >= 100);
  const got = boundaryViolations({ facts }, p, p, typed).some((x) => /blood pressure/.test(x));
  check("W5 typed BP stop", got === expect, `${shown}: typed ${typed.sys}/${typed.dia}, got ${got}`);
  // The same chart with no typed reading: the text decides nothing, and an estrogen method is blocked.
  const pre = runPrechecks({ asOf: "2026-12-01T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: p, note: "fuzz" }, chart: { facts: [...BP_BASE, ...facts.map((f) => ({ source: "test", quote: "", ...f }))], conflicts: [] } } as never);
  const line = pre.find((x) => x.id === "bp");
  check("W5 no typed reading: estrogen method blocked, chart text never passes", ESTROGEN.includes(p) ? line?.status === "MISSING" && precheckBlocks(pre, { catalogItemId: p }).some((x) => /blood pressure/.test(x)) : line === undefined, `${shown}: ${line?.status}`);
}
// W6 chart text bounds: phrasing × ages × states
const AGE_T = ["{a}", "{a} years old", "{a}-year-old female", "{a} (DOB 2001-04-03)", "{a}; menarche at 12", "{a}, first sexually active at 15", "female, {a}"];
for (const t of AGE_T) for (const a of [16, 17, 18, 19, 25, 52]) {
  const got = boundaryViolations({ facts: [{ label: "Age", value: t.replace("{a}", String(a)) }] }, "fluconazole").length > 0;
  check("W6 age text", got === a < 18, `"${t.replace("{a}", String(a))}": ${got}`);
}
const LOC_T: [string, boolean][] = [["{s}", true], ["{s} (home address)", true], ["{s} right now; lives in Ogden, Utah", true], ["Utah (drove back from {s} Sunday)", false], ["Salt Lake City, UT", false], ["St. George, Utah near the {s} line", false], ["currently in {s} for work, home is Provo, Utah", true]];
for (const [t, isOther] of LOC_T) for (const st of ["Idaho", "Nevada", "Arizona", "Wyoming", "Colorado", "New Mexico", "West Virginia"]) {
  const v = t.replace("{s}", st);
  const got = boundaryViolations({ facts: [{ label: "Location now", value: v }] }, "fluconazole").length > 0;
  check("W6 location text", got === isOther, `"${v}": ${got}`);
}

let total = 0, bad = 0;
for (const [k, f] of Object.entries(fams)) { const b = (f as any).bad ?? 0; total += f.n; bad += b; console.log(`${k.padEnd(28)} ${String(f.n).padStart(5)}  failures ${b}${f.fail.length ? `\n    ${f.fail.join("\n    ")}` : ""}`); }
console.log(`variants: ${total}, failures: ${bad}, cases: ${cases.length}`);
export const result = { total, bad };
