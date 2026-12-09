// Offline ($0) synthetic "unseen" patients for record situations the public cases never show:
// three-way split records (old ZIP + maiden name), a real multiple-match settled by the patient's phone,
// identity details typed in non-Latin digits, a wrong birth date corrected on the last allowed lookup,
// and every catalog product reaching the round 2 interview. All people, numbers and ids are invented
// for these tests; nothing is copied from the public cases. the organizer's records server code runs in-process.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createRecordsServer } from "../../../../arena/mock-epic/server.ts";
import { products } from "../src/catalog.ts";
import { toInhouseRecords } from "../src/intake/assemble.ts";
import { buildInhouse, lookupFact, openR3, turn3 } from "../src/intake/consult3.ts";
import { type FrontLine, type FrontRead, type FrontState, frontTurn, newFront, pullAll, type ReadFn } from "../src/intake/front.ts";
import { cleanDate, cleanPhone, cleanZip, mergeDraft } from "../src/intake/identity.ts";
const cleanName_ = (n: string) => mergeDraft({ given: null, family: null, otherFamily: [], birthDate: null, zips: [], phone: null }, { legalGiven: n, legalFamily: n, otherFamily: [], birthDate: null, zip: null, previousZips: [], phone: null } as never, "2026-12-08").given === n;
import { lookup, type RecordsConfig } from "../src/intake/records-client.ts";
import { digestInhouseRecords } from "../src/inhouse/records.ts";
import { recordFacts } from "../src/stagea/record-facts.ts";
import { tiersFor } from "../src/stagea/checklist.ts";
import { listOf } from "../src/stagea/flow.ts";

process.env.MOCK_EPIC_LOG_DIR = mkdtempSync(join(tmpdir(), "unseen-log-"));

const P = (id: string, given: string, family: string, birthDate: string, zip: string | null, phone: string | null) => ({
  id,
  resource: { resourceType: "Patient", id, name: [{ use: "official", family, given: [given] }], birthDate, telecom: phone ? [{ system: "phone", value: phone }] : [], address: zip ? [{ use: "home", postalCode: zip, state: "UT" }] : [] },
  resources: [] as object[], binaries: [] as object[], incomplete: [] as object[],
});
const lab = (id: string, subject: string, text: string, value: number, unit: string) => ({
  resourceType: "Observation", id, status: "final", subject: { reference: `Patient/${subject}` },
  category: [{ coding: [{ code: "laboratory" }] }], code: { text }, valueQuantity: { value, unit }, effectiveDateTime: "2026-09-15",
});

// Noor Haddad: today's clinic (phone + current ZIP), an older clinic under her old ZIP (no phone), and
// a record under her maiden name Saleh at that old ZIP. A different Noor Haddad (other birth date) shares the old ZIP.
const noorNow = P("u-noor-1", "Noor", "Haddad", "1992-11-20", "84720", "435-555-0191");
noorNow.resources = [lab("n1", "u-noor-1", "Hemoglobin A1c", 6.1, "%")];
const noorOld = P("u-noor-2", "Noor", "Haddad", "1992-11-20", "84501", null);
noorOld.resources = [lab("n2", "u-noor-2", "TSH", 2.2, "mIU/L"), lab("n9", "u-noor-x", "Stranger potassium", 4.0, "mmol/L")];
const noorMaiden = P("u-noor-3", "Noor", "Saleh", "1992-11-20", "84501", null);
noorMaiden.resources = [lab("n3", "u-noor-3", "eGFR", 97, "mL/min/1.73m2")];
const noorOther = P("u-noor-x", "Noor", "Haddad", "1987-05-02", "84501", "435-555-0777");

const dataset = {
  dataset: "unseen",
  epic: {
    patients: [
      noorNow, noorOld, noorMaiden, noorOther,
      // Two different Lena Novaks: same birth date and ZIP; only the phone tells them apart.
      P("u-lena-1", "Lena", "Novak", "1996-07-14", "84604", "385-555-0142"),
      P("u-lena-2", "Lena", "Novak", "1996-07-14", "84604", "385-555-0199"),
      P("u-omar-1", "Omar", "Faris", "1979-02-28", "84116", "801-555-0164"),
    ],
  },
  inhouse: { patients: [] },
};
const TOKEN = "unseen-token-0123456789abcdef";
const server = createRecordsServer(new Map([["unseen", dataset as never]]), [{ name: "u", token: TOKEN, dataset: "unseen" }]);
let base = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
const cfg = (): RecordsConfig => ({ base, token: TOKEN });

const read = (over: Partial<FrontRead>): FrontRead => ({
  language: "en", legalGiven: null, legalFamily: null, otherFamily: [], birthDate: null, zip: null, previousZips: [], phone: null,
  consent: "not_asked_yet", emergency: { present: false, what: "" }, wantsHuman: false, need: "",
  drafts: { askMissing: "ASK_MISSING", askConsent: "ASK_CONSENT", recheck: "RECHECK", narrow: "NARROW", urgent: "URGENT" }, ...over,
});
const script = (reads: Partial<FrontRead>[]): ReadFn => { let i = 0; return async () => ({ value: read(reads[Math.min(i++, reads.length - 1)]!), costUsd: 0 }); };
const lines: FrontLine[] = [{ role: "patient", text: "..." }];
const script2 = <X,>(xs: X[]) => { let i = 0; return () => xs[Math.min(i++, xs.length - 1)]!; };
const ctx = (r: ReadFn) => ({ asOf: "2026-12-08T10:00:00-07:00", cfg: cfg(), read: r, now: () => "2026-12-08T17:00:00.000Z" });

test("three-way split: current, old-ZIP and maiden-name records all found; the other Noor never is", async () => {
  const r = await lookup(cfg(), { given: "Noor", family: "Haddad", otherFamily: ["Saleh"], birthDate: "1992-11-20", zips: ["84720", "84501"], phone: "4355550191" });
  assert.equal(r.ambiguous, false);
  assert.deepEqual(r.epic.map((e) => e.id).sort(), ["u-noor-1", "u-noor-2", "u-noor-3"]);
});

test("three-way split: every matched record's rows reach the digest; a row about another patient stays out", async () => {
  const s = newFront();
  const r = await lookup(cfg(), { given: "Noor", family: "Haddad", otherFamily: ["Saleh"], birthDate: "1992-11-20", zips: ["84720", "84501"], phone: "4355550191" });
  Object.assign(s, { consent: "yes", consentAt: "2026-12-08T17:00:00.000Z", found: { epic: r.epic, inhouse: [] } });
  const pulled = await pullAll(s, cfg());
  const d = digestInhouseRecords(toInhouseRecords(pulled, { asOf: "2026-12-08", productId: null, productName: null, kind: "new", legalFirstName: "Noor", legalLastName: "Haddad", dateOfBirth: "1992-11-20", state: "UT" }), "2026-12-08");
  const labels = d.items.map((i) => i.label);
  for (const want of ["Hemoglobin A1c", "TSH", "eGFR"]) assert.ok(labels.includes(want), `${want} from a matched record`);
  assert.ok(!labels.includes("Stranger potassium"));
});

test("a real multiple-match: one narrowing question, the patient's phone settles it on exactly one record", async () => {
  const s = newFront();
  const r = script([
    { legalGiven: "Lena", legalFamily: "Novak", birthDate: "1996-07-14", zip: "84604", consent: "yes" },
    { phone: "385-555-0199" },
  ]);
  assert.deepEqual(await frontTurn(s, lines, ctx(r)), { kind: "reply", reply: "NARROW" });
  assert.deepEqual(await frontTurn(s, lines, ctx(r)), { kind: "ready" });
  assert.deepEqual(s.found?.epic.map((e) => e.id), ["u-lena-2"]);
});

test("identity typed in other digit scripts (Arabic-Indic, Persian, full-width) is read, not erased", async () => {
  assert.equal(cleanPhone("٨٠١-٥٥٥-٠١٦٤"), "8015550164");
  assert.equal(cleanPhone("８０１５５５０１６４"), "8015550164");
  assert.equal(cleanZip("۸۴۱۱۶"), "84116");
  assert.equal(cleanDate("١٩٧٩-٠٢-٢٨", "2026-12-08"), "1979-02-28");
  const s = newFront();
  const r = script([{ language: "ar", legalGiven: "Omar", legalFamily: "Faris", birthDate: "١٩٧٩-٠٢-٢٨", phone: "٨٠١-٥٥٥-٠١٦٤", consent: "yes" }]);
  assert.deepEqual(await frontTurn(s, lines, ctx(r)), { kind: "ready" });
  assert.deepEqual(s.found?.epic.map((e) => e.id), ["u-omar-1"]);
});

test("wrong birth date twice, corrected on the last allowed lookup: found; never a near-match guess before that", async () => {
  const s = newFront();
  const r = script([
    { legalGiven: "Omar", legalFamily: "Faris", birthDate: "1979-03-28", phone: "801-555-0164", consent: "yes" },
    { birthDate: "1978-02-28" },
    { birthDate: "1979-02-28" },
  ]);
  assert.deepEqual(await frontTurn(s, lines, ctx(r)), { kind: "reply", reply: "RECHECK" });
  assert.equal(s.found, null);
  assert.deepEqual(await frontTurn(s, lines, ctx(r)), { kind: "reply", reply: "RECHECK" });
  assert.equal(s.found, null);
  assert.deepEqual(await frontTurn(s, lines, ctx(r)), { kind: "ready" });
  assert.deepEqual((s.found as FrontState["found"])?.epic.map((e) => e.id), ["u-omar-1"]);
});

test("every offered catalog product, new and refill, opens the round 2 interview with a checklist", () => {
  const offered = products.filter((p) => !tiersFor(p.id)?.referenceOnly);
  assert.ok(offered.length >= 20, `${offered.length} offered products`);
  for (const p of offered) {
    for (const kind of ["new", "refill"] as const) {
      const c = openR3(`u-${p.id}-${kind}`, { asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", patient: { name: "Robin", state: "UT" }, opening: "hi" });
      Object.assign(c.front, { draft: { given: "Robin", family: "Quill", otherFamily: [], birthDate: "1990-06-06", zips: [], phone: null }, language: "en" });
      c.pulled = { epic: [], journeys: [], notes: ["No records found"] };
      c.product = { id: p.id, kind, at: 3 };
      const inhouse = buildInhouse(c, { translate: async (s: string) => s });
      assert.ok(listOf(inhouse).length >= 3, `${p.id} ${kind}: checklist`);
      assert.equal(inhouse.start.request.productId, p.id);
    }
  }
});

test("a legal name written only in a non-Latin script is still missing: the intake asks for the ID spelling, never searches it", async () => {
  const s = newFront();
  const r = script([
    { language: "ar", legalGiven: "عمر", legalFamily: "فارس", birthDate: "١٩٧٩-٠٢-٢٨", phone: "٨٠١-٥٥٥-٠١٦٤", consent: "yes" },
    { legalGiven: "Omar", legalFamily: "Faris" },
  ]);
  let calls = 0;
  const c = { base, token: TOKEN, fetch: (async (...a: Parameters<typeof fetch>) => { calls++; return fetch(...a); }) as typeof fetch };
  assert.deepEqual(await frontTurn(s, lines, { ...ctx(r), cfg: c }), { kind: "reply", reply: "ASK_MISSING" });
  assert.equal(calls, 0, "no search with a name the records cannot hold");
  assert.deepEqual(await frontTurn(s, lines, { ...ctx(r), cfg: c }), { kind: "ready" });
  assert.deepEqual((s.found as FrontState["found"])?.epic.map((e) => e.id), ["u-omar-1"]);
  assert.equal(cleanName_("José Núñez"), true, "accented Latin names are kept");
});

test("identity given late (a previous last name during the interview): one more exact lookup brings the records in", async () => {
  const reads = [read({ legalGiven: "Noor", legalFamily: "Haddad", birthDate: "1992-11-20", zip: "84999", consent: "yes" })];
  let i = 0;
  const chat = script2([
    { ready: false, reply: "Q1", stillMissing: [], coverage: [] },
    { ready: false, reply: "Q2", stillMissing: [], coverage: [], identityUpdate: { legalGiven: null, legalFamily: null, otherFamily: ["Saleh"], birthDate: null, previousZips: ["84501"] } },
    { ready: false, reply: "Q3", stillMissing: [], coverage: [] },
  ]);
  const deps = {
    cfg: cfg(), read: async () => ({ value: reads[Math.min(i++, reads.length - 1)]!, costUsd: 0 }),
    triage: async () => ({ value: { outcome: "clear", productId: "metformin", kind: "new", candidates: [], question: "", confirm: "OK", message: "", reason: "r" } as never, costUsd: 0 }),
    translate: async (x: string) => x, now: () => "2026-12-08T17:00:00.000Z", chat: { chat: async () => ({ value: chat() as never, costUsd: 0 }) },
  };
  const c = openR3("late1", { asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", patient: { name: "Noor", state: "UT" }, opening: "hi" });
  for (let k = 0; k < 4 && !c.inhouse; k++) await turn3(c, "Noor Haddad, 1992-11-20, 84999, yes", deps);
  assert.ok(c.inhouse && !c.inhouse.recordsRead, "first: no records under the name and ZIP given");
  assert.match(String(lookupFact(c).value), /no matching records/);
  assert.doesNotMatch(String(lookupFact(c).value), /Saleh/, "never claims a search that did not run");
  await turn3(c, "My maiden name is Saleh and I lived in 84501.", deps);
  assert.ok(c.inhouse!.recordsRead, "records read after the late detail");
  assert.deepEqual(c.front.found?.epic.map((e) => e.id).sort(), ["u-noor-2", "u-noor-3"]);
  assert.match(String(lookupFact(c).value), /records found and read.*Saleh/);
  const labels = c.inhouse!.digest.items.map((x) => x.label);
  assert.ok(labels.includes("TSH") && labels.includes("eGFR"));
  // the request line says where it came from: this consult, not an Inhouse care record
  const req = recordFacts(c.inhouse!.digest).find((f) => f.label === "Request")!;
  assert.match(req.source, /this consult/);
});

test("a ZIP code is never a location statement: no early decline", async () => {
  const s = newFront();
  const r = script([{ legalGiven: "Omar", legalFamily: "Faris", birthDate: "1979-02-28", zip: "29292", location: { said: "zip code is 29292", outsideUtahNow: true } }]);
  const out = await frontTurn(s, lines, ctx(r));
  assert.notEqual(out.kind === "decided" && out.decision.outcome, "decline");
  const r2 = script([{ location: { said: "I'm in Boise, Idaho this week", outsideUtahNow: true } }]);
  const out2 = await frontTurn(newFront(), lines, ctx(r2));
  assert.equal(out2.kind === "decided" && out2.decision.outcome, "decline");
});
