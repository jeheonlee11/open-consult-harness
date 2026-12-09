// Round 4: fewer questions for the patient, same fail-closed rules.
//  - A matched hospital record's own other names / earlier ZIPs are searched with the same exact rule, so
//    a split record is found without asking the patient for every old name and address up front.
//  - A linked search that matches several people adds nothing (never pick one of several).
//  - The intake and interview prompts carry a code-built "already on file / already answered" list.
// Synthetic people only; nothing here comes from a public or live case.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createRecordsServer } from "../../../../arena/mock-epic/server.ts";
import { newFront, onFile } from "../src/intake/front.ts";
import { linkedKeys, lookup, type RecordsConfig } from "../src/intake/records-client.ts";
import { clarifyQuestion, gateQuestion, mergeCoverage } from "../src/stagea/coverage.ts";
import { answeredText } from "../src/stagea/flow.ts";

process.env.MOCK_EPIC_LOG_DIR = mkdtempSync(join(tmpdir(), "r4-log-"));

type Name = { use: string; family: string; given: string[] };
const P = (id: string, given: string, family: string, birthDate: string, zips: string[], phone: string | null, extraNames: Name[] = []) => ({
  id,
  resource: {
    resourceType: "Patient", id, birthDate,
    name: [{ use: "official", family, given: [given] }, ...extraNames],
    telecom: phone ? [{ system: "phone", value: phone }] : [],
    address: zips.map((z, i) => ({ use: i ? "old" : "home", postalCode: z, state: "UT" })),
  },
  resources: [] as object[], binaries: [] as object[], incomplete: [] as object[],
});

// Mira Castell: today's record lists her maiden name Ostrova and an earlier ZIP; an older record sits
// under Ostrova at that ZIP (no phone). She gives only name, birth date and phone.
const miraNow = P("r4-mira-1", "Mira", "Castell", "1988-03-09", ["84321", "84604"], "801-555-0133", [{ use: "maiden", family: "Ostrova", given: ["Mira"] }]);
const miraOld = P("r4-mira-2", "Mira", "Ostrova", "1988-03-09", ["84604"], null);
// Ines Halloran: her record lists an earlier ZIP where TWO other Ines Halloran records with her birth
// date exist: the linked search is ambiguous and must add neither.
const inesNow = P("r4-ines-1", "Ines", "Halloran", "1990-01-15", ["84010", "84770"], "385-555-0150");
const inesA = P("r4-ines-a", "Ines", "Halloran", "1990-01-15", ["84770"], null);
const inesB = P("r4-ines-b", "Ines", "Halloran", "1990-01-15", ["84770"], null);

const dataset = { dataset: "r4", epic: { patients: [miraNow, miraOld, inesNow, inesA, inesB] }, inhouse: { patients: [] } };
const TOKEN = "r4-token-0123456789abcdef";
const server = createRecordsServer(new Map([["r4", dataset as never]]), [{ name: "r4", token: TOKEN, dataset: "r4" }]);
let base = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
const cfg = (): RecordsConfig => ({ base, token: TOKEN });

test("linkedKeys reads other last names and ZIPs from a matched record, never a nickname", () => {
  const k = linkedKeys([{ name: [{ use: "official", family: "Castell" }, { use: "maiden", family: "Ostrova" }, { use: "nickname", family: "Cass" }], address: [{ postalCode: "84321" }, { postalCode: "8460" }] }]);
  assert.deepEqual(k.families.sort(), ["Castell", "Ostrova"]);
  assert.deepEqual(k.zips, ["84321"]);
});

test("split record found from the matched record's own maiden name and earlier ZIP, without asking the patient", async () => {
  const r = await lookup(cfg(), { given: "Mira", family: "Castell", otherFamily: [], birthDate: "1988-03-09", zips: [], phone: "8015550133" });
  assert.equal(r.ambiguous, false);
  assert.deepEqual(r.epic.map((e) => e.id).sort(), ["r4-mira-1", "r4-mira-2"]);
  assert.ok(r.searches.some((s) => /linked from matched record/.test(s.query)));
});

test("a linked search that matches several people adds none of them", async () => {
  const r = await lookup(cfg(), { given: "Ines", family: "Halloran", otherFamily: [], birthDate: "1990-01-15", zips: [], phone: "3855550150" });
  assert.deepEqual(r.epic.map((e) => e.id), ["r4-ines-1"]);
  assert.equal(r.ambiguous, false, "the patient's own exact match stands");
});

test("no match: nothing is followed (links come only from a record that matched exactly)", async () => {
  const r = await lookup(cfg(), { given: "Mira", family: "Castell", otherFamily: [], birthDate: "1988-03-10", zips: [], phone: "8015550133" });
  assert.equal(r.epic.length, 0);
  assert.ok(!r.searches.some((s) => /linked/.test(s.query)));
});

test("onFile lists what the patient already gave, so no intake draft asks for it again", () => {
  const s = newFront();
  assert.equal(onFile(s), "nothing yet; consent not yet");
  Object.assign(s, { consent: "yes", draft: { ...s.draft, given: "Mira", family: "Castell", birthDate: "1988-03-09", phone: "8015550133" } });
  assert.equal(onFile(s), "legal name Mira Castell; date of birth 1988-03-09; mobile phone 8015550133; consent yes (given)");
});

test("answeredText carries settled items across turns; never-asked and vague items stay open", () => {
  const list = ["blood pressure reading", "migraine with aura", "smoking", "pregnancy possible"];
  const cov = mergeCoverage({}, [
    { item: 1, state: "records", answer: "118/76 on 2026-10-02", negative: false },
    { item: 2, state: "answered", answer: "no, never", negative: true },
    { item: 3, state: "vague", answer: "sometimes", negative: false },
    { item: 4, state: "not_asked", answer: "", negative: false },
  ], list.length);
  const t = answeredText(list, cov);
  assert.match(t, /^ALREADY ANSWERED/);
  assert.match(t, /1\. blood pressure reading \(records: 118\/76/);
  assert.match(t, /2\. migraine with aura \(patient said: "no, never"\)/);
  assert.ok(!/3\. smoking|4\. pregnancy/.test(t));
  assert.equal(answeredText(list, {}), "");
});

test("code-written follow-ups are one sentence each, not bullet lists", () => {
  const g = gateQuestion(["physically in Utah right now", "pregnancy possible"], [1, 2]);
  const c = clarifyQuestion(["smoking"], mergeCoverage({}, [{ item: 1, state: "vague", answer: "sometimes", negative: false }], 1), [1]);
  for (const q of [g, c]) { assert.ok(!/\n|^- /m.test(q), q); assert.equal((q.match(/\?/g) ?? []).length, 1, q); }
});

test("alreadyAnswered: settled intake fields and checklist items, derived from the consult (nothing extra stored)", async () => {
  const { openR3, alreadyAnswered } = await import("../src/intake/consult3.ts");
  const c = openR3("t", { asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", patient: { name: "Mira", state: "UT" }, opening: "hi" });
  assert.deepEqual(alreadyAnswered(c), []);
  Object.assign(c.front, { consent: "yes", draft: { ...c.front.draft, given: "Mira", family: "Castell", birthDate: "1988-03-09" } });
  assert.deepEqual(alreadyAnswered(c), ["legal name", "date of birth", "consent to look up records"]);
  // A self-correction replaces the value, never un-settles the field.
  c.front.draft.birthDate = "1988-03-19";
  assert.deepEqual(alreadyAnswered(c), ["legal name", "date of birth", "consent to look up records"]);
});

test("a later 'not asked' or vague report never un-settles an answered item; a correction replaces it", () => {
  let cov = mergeCoverage({}, [{ item: 1, state: "answered", answer: "34", negative: false }], 1);
  cov = mergeCoverage(cov, [{ item: 1, state: "not_asked", answer: "", negative: false }], 1);
  assert.equal(cov[1]!.answer, "34");
  cov = mergeCoverage(cov, [{ item: 1, state: "answered", answer: "36, sorry, not 34", negative: false }], 1);
  assert.equal(cov[1]!.state, "answered");
  assert.equal(cov[1]!.answer, "36, sorry, not 34");
});
