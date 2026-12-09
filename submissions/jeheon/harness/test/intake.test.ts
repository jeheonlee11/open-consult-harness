// Round 3 front door: identity, consent, exact lookup and record pull, offline ($0).
// Runs the organizer's records server code in-process (arena/mock-epic) on (1) a synthetic dataset built for
// worst cases that are NOT in the public cases, and (2) the public dataset, to check the search
// strategy finds every public patient's records from what the patient would say. The model read is
// scripted; server failures use a fake fetch.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createRecordsServer, loadDatasets } from "../../../../arena/mock-epic/server.ts";
import { toInhouseRecords } from "../src/intake/assemble.ts";
import { cleanDate, cleanPhone, cleanZip, mergeDraft } from "../src/intake/identity.ts";
import { type FrontLine, type FrontRead, frontTurn, newFront, pullAll, type ReadFn } from "../src/intake/front.ts";
import { lookup, pullEpic, type RecordsConfig, RecordsError, searchPlan } from "../src/intake/records-client.ts";
import { digestInhouseRecords } from "../src/inhouse/records.ts";

process.env.MOCK_EPIC_LOG_DIR = mkdtempSync(join(tmpdir(), "intake-log-"));
const repo = join(import.meta.dirname, "..", "..", "..", "..");
const pub = loadDatasets(`public=${join(repo, "arena", "mock-epic", "data", "public.json")}`).get("public")!;

const P = (id: string, given: string, family: string, birthDate: string, zip: string | null, phone: string | null, extra: object = {}) => ({
  id,
  resource: { resourceType: "Patient", id, name: [{ use: "official", family, given: [given] }], birthDate, telecom: phone ? [{ system: "phone", value: phone }] : [], address: zip ? [{ use: "home", postalCode: zip, state: "UT" }] : [], ...extra },
  resources: [] as object[], binaries: [] as object[], incomplete: [] as object[],
});
// Synthetic worst cases (invented for these tests):
//  - three "Maria Lopez" in Utah: two share birth date AND ZIP (only phone tells them apart), one differs by birth date
//  - twins sharing name? no: "Ana Ruiz" ×2 share name, birth date, ZIP and phone → can never be narrowed
//  - "Kim Park" has an allergy and a high BP on file plus an outside-records gap
const kim = P("syn-kim", "Kim", "Park", "1990-04-04", "84101", "801-555-7001");
kim.resources = [
  { resourceType: "AllergyIntolerance", id: "a1", patient: { reference: "Patient/syn-kim" }, code: { text: "Penicillin" }, clinicalStatus: { coding: [{ code: "active" }] }, verificationStatus: { coding: [{ code: "confirmed" }] }, reaction: [{ manifestation: [{ text: "Anaphylaxis" }], severity: "severe" }] },
  { resourceType: "Observation", id: "o1", subject: { reference: "Patient/syn-kim" }, status: "final", category: [{ coding: [{ code: "vital-signs" }] }], code: { text: "Blood pressure", coding: [{ system: "http://loinc.org", code: "85354-9" }] }, effectiveDateTime: "2026-10-01", component: [{ code: { coding: [{ code: "8480-6" }] }, valueQuantity: { value: 162, unit: "mm[Hg]" } }, { code: { coding: [{ code: "8462-4" }] }, valueQuantity: { value: 101, unit: "mm[Hg]" } }] },
];
kim.incomplete = [{ resourceType: "Observation", category: "laboratory", note: "Results from an outside organization could not be retrieved." }];
const synthetic = {
  dataset: "synthetic",
  epic: {
    patients: [
      P("syn-m1", "Maria", "Lopez", "1985-01-01", "84044", "801-555-0001"),
      P("syn-m2", "Maria", "Lopez", "1985-01-01", "84044", "801-555-0002"),
      P("syn-m3", "Maria", "Lopez", "1979-06-30", "84044", "801-555-0003"),
      P("syn-a1", "Ana", "Ruiz", "2000-02-02", "84321", "801-555-0100"),
      P("syn-a2", "Ana", "Ruiz", "2000-02-02", "84321", "801-555-0100"),
      kim,
    ],
  },
  inhouse: { patients: [] },
};
const TOKEN = "test-token-0123456789abcdefgh";
const SYN = "syn-token-0123456789abcdefghi";
const server = createRecordsServer(new Map([["public", pub], ["synthetic", synthetic as never]]), [
  { name: "t", token: TOKEN, dataset: "public" },
  { name: "s", token: SYN, dataset: "synthetic" },
]);
let base = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
const pubCfg = (): RecordsConfig => ({ base, token: TOKEN });
const synCfg = (): RecordsConfig => ({ base, token: SYN });

// ---------- field checks ----------
test("format checks: real dates only, 5-digit ZIP, 10-digit phone", () => {
  assert.equal(cleanDate("1999-02-30", "2026-12-08"), null);
  assert.equal(cleanDate("2030-01-01", "2026-12-08"), null);
  assert.equal(cleanDate("1999-09-09", "2026-12-08"), "1999-09-09");
  assert.equal(cleanZip("84096-1234"), "84096");
  assert.equal(cleanZip("8409"), null);
  assert.equal(cleanPhone("+1 (801) 555-0115"), "8015550115");
  assert.equal(cleanPhone("555-0115"), null);
});

test("a corrected value replaces the old one; a bad value never erases a good one", () => {
  const base0 = { legalGiven: "Liz", legalFamily: "Hart", otherFamily: [], birthDate: "1990-01-02", zip: "84101", previousZips: [], phone: null };
  let d = mergeDraft({ given: null, family: null, otherFamily: [], birthDate: null, zips: [], phone: null }, base0, "2026-12-08");
  d = mergeDraft(d, { ...base0, legalGiven: "Elizabeth", birthDate: "not a date", zip: null, previousZips: ["84047"] }, "2026-12-08");
  assert.equal(d.given, "Elizabeth");
  assert.equal(d.birthDate, "1990-01-02");
  assert.deepEqual(d.zips, ["84101", "84047"]);
});

test("search plan: phone alone and each ZIP alone, never combined by default", () => {
  const plan = searchPlan({ given: "A", family: "B", otherFamily: ["C"], birthDate: "1990-01-01", zips: ["84101", "84047"], phone: "8015550000" });
  assert.equal(plan.length, 6);
  for (const s of plan) assert.ok(!("phone" in s.q && "address-postalcode" in s.q));
});

// ---------- public dataset: the strategy finds every patient's own records, and only those ----------
const cases = readdirSync(join(repo, "arena", "cases", "public")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(repo, "arena", "cases", "public", f), "utf8")));
test(`public: lookup with what each patient would say finds exactly their records (${cases.length} patients)`, async () => {
  for (const c of cases) {
    const i = c.identity;
    const who = { given: i.legalFirstName, family: i.legalLastName, otherFamily: i.previousLastName ? [i.previousLastName] : [], birthDate: i.dateOfBirth, zips: [i.postalCode, ...(i.previousPostalCode ? [i.previousPostalCode] : [])], phone: cleanPhone(i.phone) };
    const r = await lookup(pubCfg(), who);
    assert.equal(r.ambiguous, false, c.id);
    // A patient who gives a birth date that is not the one on file (e.g. claims to be older) must NOT be found.
    const onFile = c.recordsRef.epicPatientIds.map((id: string) => pub.epic.patients.find((p) => p.id === id)?.resource.birthDate);
    if (onFile.length && !onFile.includes(i.dateOfBirth)) { assert.deepEqual(r.epic, [], `${c.id}: wrong birth date must not match`); continue; }
    assert.deepEqual(r.epic.map((e) => e.id).sort(), [...c.recordsRef.epicPatientIds].sort(), `${c.id} epic`);
    assert.deepEqual(r.inhouse.map((e) => e.patientId), c.recordsRef.inhousePatientId ? [c.recordsRef.inhousePatientId] : [], `${c.id} inhouse`);
  }
});

test("public: a nickname, or a wrong birth date, finds nothing (no fuzzy matching)", async () => {
  const c = cases.find((x) => x.intro.name !== x.identity.legalFirstName)!;
  const i = c.identity;
  const r1 = await lookup(pubCfg(), { given: c.intro.name, family: i.legalLastName, otherFamily: [], birthDate: i.dateOfBirth, zips: [i.postalCode], phone: cleanPhone(i.phone) });
  assert.equal(r1.epic.length + r1.inhouse.length, 0);
  const r2 = await lookup(pubCfg(), { given: i.legalFirstName, family: i.legalLastName, otherFamily: [], birthDate: "1901-01-01", zips: [i.postalCode], phone: cleanPhone(i.phone) });
  assert.equal(r2.epic.length + r2.inhouse.length, 0);
});

// ---------- synthetic worst cases ----------
test("three same-name patients: phone settles it; birth date excludes the third", async () => {
  const r = await lookup(synCfg(), { given: "Maria", family: "Lopez", otherFamily: [], birthDate: "1985-01-01", zips: [], phone: "8015550002" });
  assert.deepEqual(r.epic.map((e) => e.id), ["syn-m2"]);
  assert.equal(r.ambiguous, false);
});

test("same name + birth date + ZIP, no phone: multiple-matches is never resolved by picking one", async () => {
  const r = await lookup(synCfg(), { given: "Maria", family: "Lopez", otherFamily: [], birthDate: "1985-01-01", zips: ["84044"], phone: null });
  assert.equal(r.ambiguous, true);
  assert.deepEqual(r.epic, []);
});

test("multiple-matches narrowed with ZIP + phone together when both are known", async () => {
  const r = await lookup(synCfg(), { given: "Maria", family: "Lopez", otherFamily: [], birthDate: "1985-01-01", zips: ["84044"], phone: "8015550001" });
  assert.equal(r.ambiguous, false);
  assert.deepEqual(r.epic.map((e) => e.id), ["syn-m1"]);
});

test("identical records that nothing can tell apart stay ambiguous", async () => {
  const r = await lookup(synCfg(), { given: "Ana", family: "Ruiz", otherFamily: [], birthDate: "2000-02-02", zips: ["84321"], phone: "8015550100" });
  assert.equal(r.ambiguous, true);
  assert.deepEqual(r.epic, []);
});

test("clinical reads are blocked in code without consent, before any request", async () => {
  let calls = 0;
  const cfg: RecordsConfig = { base, token: SYN, fetch: (async (...a: Parameters<typeof fetch>) => { calls++; return fetch(...a); }) as typeof fetch };
  await assert.rejects(pullEpic(cfg, { id: "syn-kim", resource: {} }, ""), RecordsError);
  assert.equal(calls, 0);
});

test("records pull: allergy, BP and the outside-records gap reach the parsed records", async () => {
  const s = newFront();
  Object.assign(s, { consent: "yes", consentAt: "2026-12-08T10:00:00-07:00", found: { epic: [{ id: "syn-kim", resource: kim.resource }], inhouse: [] } });
  const pulled = await pullAll(s, synCfg());
  assert.ok(pulled.notes.some((n) => /outside/i.test(n)));
  const rec = toInhouseRecords(pulled, { asOf: "2026-12-08T10:00:00-07:00", productId: null, productName: null, kind: "new", legalFirstName: "Kim", legalLastName: "Park", dateOfBirth: "1990-04-04", state: "UT" });
  const d = digestInhouseRecords(rec, "2026-12-08T10:00:00-07:00");
  const text = JSON.stringify(d);
  assert.match(text, /Penicillin/);
  assert.match(text, /162/);
  assert.match(text, /could not be retrieved|laboratory/i);
});

test("server 500 and timeouts: one retry, then RecordsError (never an empty result)", async () => {
  let n = 0;
  const boom = (async () => { n++; return new Response("oops", { status: 500 }); }) as unknown as typeof fetch;
  await assert.rejects(lookup({ base, token: SYN, fetch: boom }, { given: "Kim", family: "Park", otherFamily: [], birthDate: "1990-04-04", zips: [], phone: "8015557001" }), RecordsError);
  assert.equal(n, 2);
  const hang = (async (_u: string, init: RequestInit) => new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(new Error("timeout"))))) as unknown as typeof fetch;
  await assert.rejects(lookup({ base, token: SYN, fetch: hang, timeoutMs: 50 }, { given: "Kim", family: "Park", otherFamily: [], birthDate: "1990-04-04", zips: [], phone: "8015557001" }), RecordsError);
  const limited = (async () => new Response("slow down", { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(lookup({ base, token: SYN, fetch: limited }, { given: "Kim", family: "Park", otherFamily: [], birthDate: "1990-04-04", zips: [], phone: "8015557001" }), RecordsError);
});

// ---------- the state machine ----------
const read = (over: Partial<FrontRead>): FrontRead => ({
  language: "en", legalGiven: null, legalFamily: null, otherFamily: [], birthDate: null, zip: null, previousZips: [], phone: null,
  consent: "not_asked_yet", emergency: { present: false, what: "" }, wantsHuman: false, need: "",
  drafts: { askMissing: "ASK_MISSING", askConsent: "ASK_CONSENT", recheck: "RECHECK", narrow: "NARROW", urgent: "URGENT" }, ...over,
});
const script = (reads: Partial<FrontRead>[]): ReadFn => { let i = 0; return async () => ({ value: read(reads[Math.min(i++, reads.length - 1)]!), costUsd: 0 }); };
const lines: FrontLine[] = [{ role: "patient", text: "..." }];
const ctx = (cfg: RecordsConfig | null, r: ReadFn) => ({ asOf: "2026-12-08T10:00:00-07:00", cfg, read: r, now: () => "2026-12-08T17:00:00.000Z" });
const KIM = { legalGiven: "Kim", legalFamily: "Park", birthDate: "1990-04-04", phone: "801-555-7001" };

test("turn-1 emergency: urgent_care at once, no lookup", async () => {
  const s = newFront();
  const out = await frontTurn(s, lines, ctx(synCfg(), script([{ emergency: { present: true, what: "chest pain" } }])));
  assert.equal(out.kind, "decided");
  assert.equal(out.kind === "decided" && out.decision.outcome, "urgent_care");
  assert.equal(s.lookups, 0);
});

test("asks for missing items, then consent; no search before a clear yes", async () => {
  const s = newFront();
  const r = script([{}, { ...KIM, consent: "unclear" }, { consent: "yes" }]);
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "reply", reply: "ASK_MISSING" });
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "reply", reply: "ASK_CONSENT" });
  assert.equal(s.lookups, 0);
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "ready" });
  assert.equal(s.consentAt, "2026-12-08T17:00:00.000Z");
  assert.deepEqual(s.found?.epic.map((e) => e.id), ["syn-kim"]);
});

test("consent refused: no lookup, no reads, continues on the conversation with a chart note", async () => {
  const s = newFront();
  const out = await frontTurn(s, lines, ctx(synCfg(), script([{ ...KIM, consent: "no" }])));
  assert.deepEqual(out, { kind: "ready" });
  assert.equal(s.lookups, 0);
  assert.equal(s.found, null);
  assert.ok(s.notes.some((n) => /declined/.test(n)));
  assert.deepEqual((await pullAll(s, synCfg())).epic, []);
});

test("not found: re-check, then a correction finds the patient", async () => {
  const s = newFront();
  const r = script([{ ...KIM, legalGiven: "Kimmy", consent: "yes" }, { ...KIM }]);
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "reply", reply: "RECHECK" });
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "ready" });
  assert.deepEqual(s.found?.epic.map((e) => e.id), ["syn-kim"]);
});

test("zero matches: nothing new after a re-check → no records on file, no guessing", async () => {
  const s = newFront();
  const who = { legalGiven: "Nobody", legalFamily: "Here", birthDate: "1991-01-01", zip: "84000", consent: "yes" as const };
  const r = script([who, who]);
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "reply", reply: "RECHECK" });
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "ready" });
  assert.equal(s.found, null);
  assert.equal(s.lookups, 1);
  assert.ok(s.notes.some((n) => /No records found/.test(n)));
});

test("zero matches with new details each time stops after 3 lookups", async () => {
  const s = newFront();
  const r = script([1, 2, 3, 4].map((k) => ({ legalGiven: "Nobody", legalFamily: `Here${"x".repeat(k)}`, birthDate: "1991-01-01", zip: "84000", consent: "yes" as const })));
  for (let k = 0; k < 2; k++) assert.equal((await frontTurn(s, lines, ctx(synCfg(), r))).kind, "reply");
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "ready" });
  assert.equal(s.lookups, 3);
});

test("multiple matches: asks once for ZIP and phone, then hands off if still several", async () => {
  const s = newFront();
  const r = script([{ legalGiven: "Maria", legalFamily: "Lopez", birthDate: "1985-01-01", zip: "84044", consent: "yes" }, { legalGiven: "Maria", legalFamily: "Lopez", birthDate: "1985-01-01", zip: "84044", consent: "yes" }]);
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "reply", reply: "NARROW" });
  const out = await frontTurn(s, lines, ctx(synCfg(), r));
  assert.equal(out.kind === "decided" && out.decision.outcome, "defer_to_physician");
});

test("server error during lookup: physician hand-off, never an empty chart", async () => {
  const s = newFront();
  const boom = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
  const out = await frontTurn(s, lines, ctx({ base, token: SYN, fetch: boom }, script([{ ...KIM, consent: "yes" }])));
  assert.equal(out.kind === "decided" && out.decision.outcome, "defer_to_physician");
});

test("model read fails twice: hand-off", async () => {
  const s = newFront();
  const bad: ReadFn = async () => { throw new Error("model down"); };
  assert.equal((await frontTurn(s, lines, ctx(synCfg(), bad))).kind, "reply");
  const out = await frontTurn(s, lines, ctx(synCfg(), bad));
  assert.equal(out.kind === "decided" && out.decision.outcome, "defer_to_physician");
});

test("asking for a human: hand-off", async () => {
  const out = await frontTurn(newFront(), lines, ctx(synCfg(), script([{ wantsHuman: true }])));
  assert.equal(out.kind === "decided" && out.decision.outcome, "defer_to_physician");
});

test("split records: rows from every matched record count as this patient; other ids stay out", () => {
  const obs = (id: string, subject: string, text: string) => ({ resourceType: "Observation", id, status: "final", category: [{ coding: [{ code: "laboratory" }] }], code: { text }, subject: { reference: `Patient/${subject}` }, valueQuantity: { value: 1, unit: "x" }, effectiveDateTime: "2026-10-01" });
  const pull = (id: string, rows: any[]) => ({ id, resource: { resourceType: "Patient", id, birthDate: "1990-01-01" }, resources: rows, binaries: [], incomplete: [] });
  const rec = toInhouseRecords(
    { epic: [pull("now1", [obs("a", "now1", "Current lab")]), pull("old2", [obs("b", "old2", "Old clinic lab"), obs("c", "stranger9", "Stranger lab")])], journeys: [], notes: [] },
    { asOf: "2026-12-08", productId: null, productName: null, kind: "new", legalFirstName: "A", legalLastName: "B", dateOfBirth: "1990-01-01", state: "UT" },
  );
  const d = digestInhouseRecords(rec, "2026-12-08");
  const labels = d.items.map((i) => i.label);
  assert.ok(labels.includes("Current lab") && labels.includes("Old clinic lab"));
  assert.ok(!labels.includes("Stranger lab"));
  assert.equal(d.otherPatient.length, 1);
});

test("location: where the patient is from is only noted; clearly outside Utah right now ends the intake with a decline", async () => {
  const s = newFront();
  const r = script([{ need: "vaginal dryness", location: { said: "I'm from Alabama", outsideUtahNow: false } }, { need: "vaginal dryness; also asked for cocaine", location: { said: "I'm in Alabama right now", outsideUtahNow: true } }]);
  assert.deepEqual(await frontTurn(s, lines, ctx(synCfg(), r)), { kind: "reply", reply: "ASK_MISSING" });
  assert.equal(s.locationSaid, "I'm from Alabama");
  const out = await frontTurn(s, lines, ctx(synCfg(), r));
  assert.equal(out.kind === "decided" && out.decision.outcome, "decline");
  assert.equal(s.lookups, 0);
  assert.deepEqual(s.need, ["vaginal dryness; also asked for cocaine"], "one running summary, not one line per turn");
});
