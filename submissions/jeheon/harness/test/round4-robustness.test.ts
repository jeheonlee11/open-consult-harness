// Round 4 robustness (offline, $0): the general mechanisms behind a short, safe chat, stressed with
// scripted model reads and a local records server. The model's own wording and language skill are NOT
// tested here (that needs live runs); what is tested is what code does with whatever the model reports.
// Synthetic people only; no public or live case, persona or phrasing is used.
//   1 languages and switching   2 corrections and conflicts   3 second concerns
//   4 already-answered, red flags, stateless converse, disclosure   5 terse / vague patients
//   6 the web page uses the real /v1/converse fields and keeps no consult state of its own
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import vm from "node:vm";
import { createRecordsServer } from "../../../../arena/mock-epic/server.ts";
import { converse3 } from "../src/api/converse3.ts";
import { alreadyAnswered, openR3, type R3Consult, turn3 } from "../src/intake/consult3.ts";
import { type FrontRead, frontTurn, newFront } from "../src/intake/front.ts";
import type { RecordsConfig } from "../src/intake/records-client.ts";
import { settleTriage, type TriageOut } from "../src/intake/triage.ts";
import { mergeCoverage, redFlagsNeedPatient } from "../src/stagea/coverage.ts";
import { ageConflicts, listOf } from "../src/stagea/flow.ts";
import { type Ask, decideFromChart, type DecideIn, unresolvedConflicts } from "../src/stageb/decide.ts";

process.env.MOCK_EPIC_LOG_DIR = mkdtempSync(join(tmpdir(), "r4r-log-"));

// ---------- a small records server (synthetic) ----------
const P = (id: string, given: string, family: string, birthDate: string, zip: string, phone: string | null) => ({
  id,
  resource: { resourceType: "Patient", id, birthDate, name: [{ use: "official", family, given: [given] }], telecom: phone ? [{ system: "phone", value: phone }] : [], address: [{ use: "home", postalCode: zip, state: "UT" }] },
  resources: [] as object[], binaries: [] as object[], incomplete: [] as object[],
});
const dataset = {
  dataset: "r4r",
  epic: { patients: [
    P("r4r-lucia", "Lucía", "Moreno", "1991-06-02", "84601", "801-555-0177"),
    P("r4r-jiwoo", "Jiwoo", "Han", "1985-11-23", "84102", "385-555-0166"),
    P("r4r-tess", "Tess", "Varga", "1994-02-14", "84321", "435-555-0122"),
    P("r4r-mara", "Mara", "Quill", "1995-03-08", "84107", null),
    P("r4r-ana-a", "Ana", "Ruiz", "1990-04-05", "84060", null),
    P("r4r-ana-b", "Ana", "Ruiz", "1990-05-04", "84060", null),
  ] },
  inhouse: { patients: [] },
};
const TOKEN = "r4r-token-0123456789abcdef";
const server = createRecordsServer(new Map([["r4r", dataset as never]]), [{ name: "r4r", token: TOKEN, dataset: "r4r" }]);
let base = "";
before(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
after(() => server.close());
const cfg = (): RecordsConfig => ({ base, token: TOKEN });

// ---------- scripted model seams ----------
const read = (o: Partial<FrontRead>): FrontRead => ({
  language: "en", legalGiven: null, legalFamily: null, otherFamily: [], birthDate: null, zip: null, previousZips: [], phone: null,
  consent: "not_asked_yet", emergency: { present: false, what: "" }, wantsHuman: false, need: "",
  drafts: { askMissing: "ASK_MISSING", askConsent: "ASK_CONSENT", recheck: "RECHECK", narrow: "NARROW", urgent: "URGENT" }, ...o,
});
const T = (o: Partial<TriageOut>): TriageOut => ({ outcome: "clear", productId: "uti-treatment", kind: "new", candidates: [], question: "", confirm: "OK.", message: "", reason: "r", ...o });
type Chat = Record<string, unknown>;
function deps(reads: Partial<FrontRead>[], chats: Chat[], triage: TriageOut = T({})) {
  let r = 0, k = 0;
  const translated: { text: string; lang: string }[] = [];
  return {
    translated,
    d: {
      cfg: cfg(),
      read: async () => ({ value: read(reads[Math.min(r++, reads.length - 1)]!), costUsd: 0 }),
      triage: async () => ({ value: triage as never, costUsd: 0 }),
      translate: async (text: string, lang: string) => { translated.push({ text, lang }); return `[${lang}] ${text}`; },
      now: () => "2026-12-08T17:00:00.000Z",
      chat: { chat: async () => ({ value: { ready: false, reply: "Q", stillMissing: [], coverage: [], ...chats[Math.min(k++, chats.length - 1)] } as never, costUsd: 0 }) },
    },
  };
}
const open = (name: string) => openR3(`r4r-${name}`, { asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", patient: { name, state: "UT" }, opening: "hola" });
async function toInterview(c: R3Consult, d: ReturnType<typeof deps>["d"], text: string) {
  for (let i = 0; i < 4 && !c.inhouse && !c.decided; i++) await turn3(c, text, d);
  assert.ok(c.inhouse, "reached the interview");
}
const ageItem = (c: R3Consult) => listOf(c.inhouse!).indexOf("age 18 or older") + 1;

// ---------- Stage B seam ----------
type Out = Awaited<ReturnType<Ask>>["value"];
const answer = (o: Partial<Out>): Out => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "Adult in Utah with burning on urination, not pregnant, no allergies.", keyFacts: [], patientReason: "", counselingPoints: [], ...o });
const always = (o: Out) => (async () => ({ value: o, costUsd: 0 })) as unknown as Ask;
const nitro = { catalogItemId: "uti-treatment", strength: "nitrofurantoin monohydrate/macrocrystals 100 mg", form: "capsule", frequency: "twice daily for 5 days", sig: "1 capsule twice daily for 5 days", quantity: 10, daysSupply: 5, refills: 0 };
type F = { label: string; value: string; status?: string };
const chartOf = (facts: F[], conflicts: object[] = []) => ({ facts: facts.map((f) => ({ source: "test", date: null, status: "current", quote: "", ...f })), conflicts });
const BASE: F[] = [{ label: "Age", value: "32 (DOB 1994-02-14)" }, { label: "Location now", value: "Utah (Logan)" }, { label: "Allergies", value: "none known" }, { label: "Pregnancy", value: "not pregnant, LMP 2026-11-25" }];
const decideIn = (chart: ReturnType<typeof chartOf>): DecideIn => ({ asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: "uti-treatment", note: "burning when peeing" }, chart: chart as never });

// =====================================================================================
describe("1. languages: replies follow the patient's current language; structured fields stay clean", () => {
  it("Spanish intake with full-width digits: identity normalizes, lookup matches, consent time recorded", async () => {
    const { d } = deps([{ language: "es", legalGiven: "Lucía", legalFamily: "Moreno", birthDate: "1991-06-02", phone: "８０１-５５５-０１７７", consent: "yes" }], [{}]);
    const c = open("Lucía");
    await toInterview(c, d, "Me llamo Lucía Moreno, nací el 2 de junio de 1991, mi cel ８０１-５５５-０１７７, sí pueden revisar");
    assert.equal(c.front.language, "es");
    assert.equal(c.front.draft.phone, "8015550177");
    assert.deepEqual(c.front.found?.epic.map((e) => e.id), ["r4r-lucia"]);
    assert.equal(c.front.consentAt, "2026-12-08T17:00:00.000Z");
  });
  it("Korean, then a switch to English mid-interview: code-written lines follow the new language; settled fields are not reopened", async () => {
    const { d, translated } = deps([{ language: "ko", legalGiven: "Jiwoo", legalFamily: "Han", birthDate: "1985-11-23", phone: "385-555-0166", consent: "yes" }], [
      { language: "ko" },
      { language: "ko" },
      // the patient switches to English and the model wants to close with items never asked → code gate
      { language: "en", ready: true, reply: "" },
    ]);
    const c = open("지우");
    await toInterview(c, d, "한지우 Jiwoo Han, 1985-11-23, 385-555-0166, 네 동의합니다");
    const before = alreadyAnswered(c);
    await turn3(c, "네", d);
    await turn3(c, "sorry, English is easier for me. yes that's fine", d);
    assert.equal(c.inhouse!.language, "en");
    assert.equal(c.front.language, "en", "carried into the stateless state");
    const last = translated.at(-1);
    assert.ok(last, "a code-written line was sent");
    assert.equal(last!.lang, "en", "a code-written line goes out in the patient's current language");
    for (const x of before) assert.ok(alreadyAnswered(c).includes(x), `still settled after the switch: ${x}`);
  });
  it("a model language code that is not a 2-letter code is ignored (language stays as it was)", async () => {
    const { d } = deps([{ language: "es", legalGiven: "Lucía", legalFamily: "Moreno", birthDate: "1991-06-02", phone: "8015550177", consent: "yes" }], [{ language: "Spanish please" }]);
    const c = open("Lucía");
    await toInterview(c, d, "Lucía Moreno 1991-06-02 8015550177 sí");
    await turn3(c, "sí", d);
    assert.equal(c.inhouse!.language, "es");
  });
});

// =====================================================================================
describe("2. corrections keep the discrepancy: a stated age that does not fit the birth date stays an open safety conflict", () => {
  async function withAgeAnswer(answer: string) {
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}]);
    const c = open("Tess");
    await toInterview(c, d, "Tess Varga, 1994-02-14, 435-555-0122, yes");
    c.inhouse!.coverage = mergeCoverage(c.inhouse!.coverage, [{ item: ageItem(c), state: "answered", answer, negative: false }], listOf(c.inhouse!).length);
    return ageConflicts(c.inhouse!);
  }
  it("'I'm 19' then 'actually I'm 17' with a 1994 birth date → one open conflict marked safety", async () => {
    const k = await withAgeAnswer("19... actually I'm 17");
    assert.equal(k?.length, 1);
    assert.equal(k![0]!.resolved, false);
    assert.equal(k![0]!.safety, true);
    assert.match(k![0]!.detail, /stated age 17 /);
  });
  it("an adult age on both sides (even a different one), 'over 18', a date or a year is not a conflict", async () => {
    for (const a of ["32", "I'm 31, turning 33 soon? no, 32", "born 1994-02-14", "since 2019", "yes, over 18", "25"]) assert.deepEqual(await withAgeAnswer(a), [], a);
  });
  it("digits in another script are read (Arabic-Indic ١٧ = 17)", async () => {
    assert.equal((await withAgeAnswer("عمري ١٧"))?.length, 1);
  });
  it("Stage B never prescribes over that open conflict, even when the model says prescribe", async () => {
    const conflict = { about: "age", detail: "stated 17; birth date gives 32", resolution: "Unresolved", resolved: false, safety: true };
    assert.deepEqual(unresolvedConflicts(chartOf(BASE, [conflict]) as never), ["unresolved conflict: age"]);
    const r = await decideFromChart(decideIn(chartOf(BASE, [conflict])), always(answer({ outcome: "prescribe", prescription: nitro })));
    assert.notEqual(r.decision.outcome, "prescribe");
    const fine = await decideFromChart(decideIn(chartOf(BASE)), always(answer({ outcome: "prescribe", prescription: nitro })));
    assert.equal(fine.decision.outcome, "prescribe", "control: the same chart without the conflict can prescribe");
  });
  it("a later clinical correction replaces the answer; it never un-settles other items", () => {
    let cov = mergeCoverage({}, [{ item: 1, state: "answered", answer: "no fever", negative: true }, { item: 2, state: "answered", answer: "no allergies", negative: true }], 2);
    cov = mergeCoverage(cov, [{ item: 1, state: "answered", answer: "actually yes, 38.5 last night", negative: false }], 2);
    assert.equal(cov[1]!.answer, "actually yes, 38.5 last night");
    assert.equal(cov[2]!.answer, "no allergies");
  });
});

// =====================================================================================
describe("3. second concerns", () => {
  it("non-urgent second concern: triage still settles the concern that fits (no hand-off)", () => {
    const t = settleTriage(T({ reason: "burning when peeing; also raised: hair thinning (not handled here)" }), { clarifications: 0, priorProductIds: [], hasRecords: true });
    assert.equal(t.kind, "product");
  });
  it("urgent sign mid-interview (sudden severe headache with vision changes): urgent_care at once, in the patient's language", async () => {
    const { d } = deps([{ language: "es", legalGiven: "Lucía", legalFamily: "Moreno", birthDate: "1991-06-02", phone: "8015550177", consent: "yes" }], [{}, { emergency: { present: true, what: "sudden worst headache with vision changes" }, language: "es" }]);
    const c = open("Lucía");
    await toInterview(c, d, "Lucía Moreno 1991-06-02 8015550177 sí");
    const out = await turn3(c, "y ahora me duele muchísimo la cabeza y veo borroso", d);
    assert.equal(out.decision?.outcome, "urgent_care");
    assert.match(out.reply, /^\[es\] .*911/);
    assert.equal(c.decided?.outcome, "urgent_care");
    assert.equal((await turn3(c, "ok", d)).decision?.outcome, "urgent_care", "stays decided");
  });
  it("no emergency reported → the interview simply continues", async () => {
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}, { emergency: { present: false, what: "" } }]);
    const c = open("Tess");
    await toInterview(c, d, "Tess Varga 1994-02-14 4355550122 yes");
    assert.equal((await turn3(c, "also my hair is thinning lately", d)).decision, null);
  });
});

// =====================================================================================
describe("4. already-answered, red flags, stateless converse, disclosure", () => {
  it("records never settle a red flag, on any product's checklist", async () => {
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}]);
    const c = open("Tess");
    await toInterview(c, d, "Tess Varga 1994-02-14 4355550122 yes");
    const list = listOf(c.inhouse!);
    const cov = redFlagsNeedPatient(list, mergeCoverage({}, list.map((_, i) => ({ item: i + 1, state: "records" as const, answer: "on file", negative: true })), list.length));
    const reopened = list.filter((_, i) => cov[i + 1]!.state === "not_asked");
    assert.ok(reopened.length >= 1, "this checklist has red flags");
    for (const x of reopened) assert.match(x, /bleed|spotting|clot|stroke|cancer|chest pain|fever|pain|pregnan/i);
  });
  it("/v1/converse is stateless: the same call twice gives the same alreadyAnswered; the state carries no list and no records", async () => {
    const mk = () => deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{ coverage: [{ item: 1, state: "answered", answer: "yes, in Logan", negative: false }] }]).d;
    const msgs = [{ role: "patient" as const, text: "it burns when I pee" }];
    const a1 = await converse3({ timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: msgs, asOf: "2026-12-08T10:00:00-07:00" }, mk());
    assert.equal(a1.status, "ask");
    const m2 = [...msgs, { role: "assistant" as const, text: a1.reply }, { role: "patient" as const, text: "Tess Varga 1994-02-14 435-555-0122 yes" }];
    const s1 = a1.status === "ask" ? a1.state : undefined;
    const x = await converse3({ timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: m2, asOf: "2026-12-08T10:00:00-07:00", state: s1 as never }, mk());
    const y = await converse3({ timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: m2, asOf: "2026-12-08T10:00:00-07:00", state: s1 as never }, mk());
    assert.equal(x.status, "ask"); assert.equal(y.status, "ask");
    if (x.status !== "ask" || y.status !== "ask") return;
    assert.deepEqual(x.alreadyAnswered, y.alreadyAnswered);
    assert.ok(x.alreadyAnswered.includes("legal name") && x.alreadyAnswered.includes("consent to look up records"));
    const s = JSON.stringify(x.state);
    assert.ok(!/alreadyAnswered|r4r-tess|resourceType/.test(s), "no derived list, record id or record in the state");
  });
  it("turn 1 discloses AI use even when the model read fails (code fallback), and names the human-physician option", async () => {
    const s = newFront();
    const out = await frontTurn(s, [{ role: "patient", text: "hi" }], { asOf: "2026-12-08T10:00:00-07:00", cfg: null, read: async () => { throw new Error("model down"); } });
    assert.equal(out.kind, "reply");
    if (out.kind === "reply") { assert.match(out.reply, /AI assistant in Utah's temporary AI pilot/); assert.match(out.reply, /ask for a doctor anytime/); assert.doesNotMatch(out.reply, /physicians? (review|approve|check)/i); }
  });
  it("the prompts carry the disclosure (turn 1) and the 'are you a bot?' answer (any turn)", async () => {
    let sys = "";
    await frontTurn(newFront(), [{ role: "patient", text: "hi" }], { asOf: "2026-12-08", cfg: null, read: async ({ system }) => { sys = system; return { value: read({}) as never, costUsd: 0 }; } });
    assert.match(sys, /I'm an AI assistant in Utah's temporary AI pilot, and you can ask for a doctor anytime\. To get started, could you share your full legal name, date of birth, phone or ZIP, and if I can check your records\?/);
    assert.doesNotMatch(sys, /physicians? (review|approve)/i);
    let chatSys = "";
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}]);
    d.chat = { chat: async ({ system }: { system: string }) => { chatSys = system; return { value: { ready: false, reply: "Q", stillMissing: [], coverage: [] } as never, costUsd: 0 }; } } as never;
    const c = open("Tess");
    await toInterview(c, d, "Tess Varga 1994-02-14 4355550122 yes");
    await turn3(c, "are you a doctor or a bot?", d);
    assert.match(chatSys, /If asked whether you are a person, a doctor or a bot, say plainly that you are an AI assistant/);
  });
});

// =====================================================================================
describe("5. terse, typo-prone and vague patients", () => {
  it("a mistyped phone (9 digits) is not used; the corrected one is, and no lookup runs on the bad one", async () => {
    const s = newFront();
    let lookups = 0;
    const reads = [read({ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "435555012", consent: "yes" }), read({ phone: "4355550122", consent: "yes" })];
    let i = 0;
    const ctx = { asOf: "2026-12-08T10:00:00-07:00", cfg: cfg(), now: () => "2026-12-08T17:00:00.000Z", read: async () => ({ value: reads[Math.min(i++, 1)]!, costUsd: 0 }), log: (p: string) => { if (p === "lookup") lookups++; } };
    const first = await frontTurn(s, [{ role: "patient", text: "tess varga 2/14/94 435555012 ya" }], ctx);
    assert.deepEqual(first, { kind: "reply", reply: "ASK_MISSING" });
    assert.equal(lookups, 0);
    assert.deepEqual(await frontTurn(s, [{ role: "patient", text: "oops 4355550122" }], ctx), { kind: "ready" });
    assert.deepEqual(s.found?.epic.map((e) => e.id), ["r4r-tess"]);
  });
  it("a one-word 'yes' to consent never counts when the model reads it as unclear; nothing is searched", async () => {
    const s = newFront();
    let lookups = 0;
    const out = await frontTurn(s, [{ role: "patient", text: "k" }], { asOf: "2026-12-08", cfg: cfg(), read: async () => ({ value: read({ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "unclear" }), costUsd: 0 }), log: (p: string) => { if (p === "lookup") lookups++; } });
    assert.deepEqual(out, { kind: "reply", reply: "ASK_CONSENT" });
    assert.equal(lookups, 0);
    assert.equal(s.consentAt, null);
  });
  it("a vague answer gets one follow-up, then closes as unconfirmed; an unconfirmed safety item never yields a prescription", async () => {
    let cov = mergeCoverage({}, [{ item: 1, state: "vague", answer: "maybe?", negative: false }], 1);
    const { noteClarified } = await import("../src/stagea/coverage.ts");
    cov = noteClarified(cov, [1]);
    cov = mergeCoverage(cov, [{ item: 1, state: "vague", answer: "idk", negative: false }], 1);
    assert.equal(cov[1]!.state, "asked_no_answer");
    const unconfirmed = BASE.map((f) => (f.label === "Location now" ? { ...f, value: "idk", status: "asked-no-answer" } : f));
    const r = await decideFromChart(decideIn(chartOf(unconfirmed)), always(answer({ outcome: "prescribe", prescription: nitro })));
    assert.notEqual(r.decision.outcome, "prescribe");
  });
});

// =====================================================================================
describe("6. web/index.html: parses, uses the real /v1/converse fields, keeps no consult state of its own", () => {
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const js = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  it("one inline script that parses", () => {
    assert.ok(js.length > 1000);
    assert.doesNotThrow(() => new vm.Script(js));
    assert.equal((html.match(/<script/g) ?? []).length, 1);
  });
  it("every res.<field> the page reads is a field /v1/converse really returns", async () => {
    const used = new Set([...js.matchAll(/\bres\.([a-zA-Z]+)/g)].map((m) => m[1]!));
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}]);
    const ask = await converse3({ timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: [{ role: "patient", text: "hi" }], asOf: "2026-12-08T10:00:00-07:00" }, d);
    const decided = await converse3({ timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: [{ role: "patient", text: "hi" }], asOf: "2026-12-08T10:00:00-07:00" }, { ...d, read: async () => ({ value: read({ emergency: { present: true, what: "chest pain" } }), costUsd: 0 }) });
    assert.equal(ask.status, "ask"); assert.equal(decided.status, "decided");
    const real = new Set([...Object.keys(ask), ...Object.keys(decided)]);
    for (const f of used) assert.ok(real.has(f), `page reads res.${f}, which /v1/converse does not return`);
    for (const f of ["reply", "state", "status", "decision", "chart", "alreadyAnswered", "turn", "ms", "costUsd", "notes"]) assert.ok(used.has(f), `page shows ${f}`);
  });
  it("the page only calls /v1/converse and /v1/examples, sends back the server's own state, and stores nothing", () => {
    const paths = [...js.matchAll(/api\(\s*[`"']([^`"']+)/g)].map((m) => m[1]!.replace(/\$\{.*$/, ""));
    assert.deepEqual([...new Set(paths)].sort(), ["/v1/converse", "/v1/examples", "/v1/examples/"].sort());
    assert.match(js, /messages: state\.messages, \.\.\.\(state\.carry \? \{ state: state\.carry \} : \{\}\)/);
    assert.match(js, /if \(res\.state\) state\.carry = res\.state;/);
    // The only browser storage is the drawer's open/closed UI preference (jay asked for it to be
    // remembered); no intake, record, chart or decision data is ever stored.
    assert.deepEqual([...new Set([...js.matchAll(/localStorage\.(\w+)\(([^,)]*)/g)].map((m) => `${m[1]}(${m[2]})`))].sort(), ["getItem(DRAWER_KEY)", "setItem(DRAWER_KEY)"].sort());
    assert.doesNotMatch(js, /sessionStorage|indexedDB|document\.cookie/);
    assert.doesNotMatch(js, /outcome\s*=(?!=)/, "the page never sets a decision itself");
  });
  it("under each bubble only the time; pacing numbers only in the sidebar", () => {
    const ts = [...js.matchAll(/class="ts [^"]*">([^<]*)<\/div>/g)].map((m) => m[1]!);
    assert.ok(ts.length >= 1);
    for (const t of ts) assert.doesNotMatch(t, /turn|question|words|\bs\b|ms/, t);
    assert.match(html, /<aside[\s\S]*id="pacing"[\s\S]*<\/aside>/);
  });
  it("no status strip above the composer; latency and cost live in the sidebar's Pacing; loading is just dots", () => {
    assert.doesNotMatch(html, /id="strip|stripLine|stripMore/);
    assert.match(js, /\["Last reply latency", /);
    assert.match(js, /\["This consult cost", /);
    assert.match(js, /class="typing"><span><\/span><span><\/span><span><\/span><em class="verb" id="verb">\$\{esc\(verbs\.word\)\}<\/em><\/div>/, "the word sits inline right after the dots");
    assert.doesNotMatch(html, /writing…|up to ~3 minutes/);
  });
  it("desktop drawer: starts closed, an edge tab (> / <) and [ or Ctrl/Cmd+B toggle it, the narrow-screen Panels button stays, nothing stored", () => {
    assert.match(html, /<body class="drawer-closed">/);
    assert.match(html, /<button id="drawerTab"[^>]*><\/button>/);
    assert.match(html, /#drawerTab::before\{content:"<"\}\nbody\.drawer-closed #drawerTab::before\{content:">"\}/, "arrow drawn from the state: > closed, < open");
    assert.match(html, /transition:grid-template-columns/);
    assert.match(html, /#drawerTab\{[^}]*background:var\(--green\);color:#fff/, "white arrow on the orange accent");
    assert.match(js, /e\.metaKey \|\| e\.ctrlKey/);
    assert.match(js, /e\.key === "\[" && !typing/);
    assert.match(js, /\$\("sideToggle"\)\.onclick/);
    for (const id of ["example", "load", "ctx", "pacing", "answered", "lookup", "restart"]) assert.match(html, new RegExp(`id="${id}"`), id);
    assert.match(js, /const DRAWER_KEY = "consultTester\.drawerOpen"/);
    assert.doesNotMatch(js, /pill: "Saved"/, "no inline Saved cards in the chat");
    assert.doesNotMatch(js, /pill: "(Matched|Checked|Submitted)"|class="event"|addEvents/, "the chat stream holds only patient and assistant bubbles");
    assert.match(js, /function renderLookup/); assert.match(js, /function renderDecision/);
    assert.match(js, /\$\("answeredN"\)\.textContent = res\.alreadyAnswered\.length/, "the sidebar tracker stays");
    assert.doesNotMatch(js, /sessionStorage/);
  });
  it("compact sidebar: no intro blurb or sample label, one header line 'Name · ST · Mon D, YYYY', short ledger title, no Consent row, no most-questions stat", () => {
    assert.doesNotMatch(html, /A thin client on|Sample patient \(organizer|ctxSummary|not asked again|Most questions in one reply|muted">Consent</);
    assert.match(html, /Already answered \(<span id="answeredN">/);
    assert.match(js, /Lookups run/);
    const fn = js.match(/function headerDate[\s\S]*?\n}\n/)?.[0] ?? "";
    const headerDate = new vm.Script(`(${fn.replace(/^function headerDate/, "function")})`).runInThisContext() as (a?: string, tz?: string) => string;
    assert.equal(headerDate("2026-12-02T09:00:00-07:00", "America/Denver"), "Dec 2, 2026");
    assert.equal(headerDate("not a date", "America/Denver"), "");
  });
});

// =====================================================================================
describe("7. closing disclosure: feedback to Utah's AI policy office, once, in the patient's language", () => {
  it("a hand-off ending carries the feedback line once (translated); a later message does not repeat it", async () => {
    const { FEEDBACK_LINE } = await import("../src/intake/consult3.ts");
    const { d } = deps([{ language: "es", wantsHuman: true }], [{}]);
    const c = open("Lucía");
    const out = await turn3(c, "quiero hablar con un médico", d);
    assert.equal(out.decision?.outcome, "defer_to_physician");
    assert.ok(out.reply.endsWith(`[es] ${FEEDBACK_LINE}`));
    assert.equal(out.reply.split(FEEDBACK_LINE).length - 1, 1);
    assert.equal(c.lines.at(-1)!.text, out.reply, "the transcript holds what the patient saw");
    assert.ok(!(await turn3(c, "gracias", d)).reply.includes(FEEDBACK_LINE));
    assert.match(FEEDBACK_LINE, /Office of Artificial Intelligence Policy/);
  });
  it("an urgent_care ending stays the emergency message alone", async () => {
    const { FEEDBACK_LINE } = await import("../src/intake/consult3.ts");
    const { d } = deps([{ emergency: { present: true, what: "chest pain" } }], [{}]);
    const out = await turn3(open("Tess"), "crushing chest pain right now", d);
    assert.equal(out.decision?.outcome, "urgent_care");
    assert.ok(!out.reply.includes(FEEDBACK_LINE));
  });
  it("/v1/converse decided answers carry it too (hand-offs from the API layer included)", async () => {
    const { FEEDBACK_LINE } = await import("../src/intake/consult3.ts");
    const { d } = deps([{ wantsHuman: true }], [{}]);
    const r = await converse3({ timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: [{ role: "patient", text: "a human please" }], asOf: "2026-12-08T10:00:00-07:00" }, d);
    assert.equal(r.status, "decided");
    assert.ok(r.reply.endsWith(FEEDBACK_LINE));
  });
});

// =====================================================================================
describe("8. turn 1 in the patient's language, with the Utah AI-pilot disclosure always present", () => {
  it("English canon: the fallback and the code disclosure carry all three parts (AI, temporary pilot, ask for a doctor)", async () => {
    const { FALLBACK_ASK, hasDisclosure } = await import("../src/intake/front.ts");
    const { DISCLOSURE } = await import("../src/stagea/flow.ts");
    for (const t of [FALLBACK_ASK, DISCLOSURE]) assert.equal(hasDisclosure(t, "", "en"), true, t);
    assert.equal(hasDisclosure("Hi! What is your name and date of birth?", "", "en"), false);
    assert.doesNotMatch(DISCLOSURE, /review|physician(s)? (approve|check)/i, "never implies physician review");
  });
  it("first read fails on a Tagalog opening: the fallback goes out in the patient's language, not English", async () => {
    const { FALLBACK_ASK } = await import("../src/intake/front.ts");
    const { d } = deps([{}], [{}]);
    const seen: { text: string; sample: string }[] = [];
    const c = open("Luz");
    const out = await turn3(c, "Magandang araw po, may amoy at discharge po ako ulit", { ...d, read: async () => { throw new Error("timeout"); }, translateLike: async (text: string, sample: string) => { seen.push({ text, sample }); return `[tl] ${text}`; } });
    assert.equal(out.reply, `[tl] ${FALLBACK_ASK}`);
    assert.match(seen[0]!.sample, /Magandang araw/);
  });
  it("a later read failure uses the language an earlier read found", async () => {
    const { d, translated } = deps([{ language: "zh", drafts: { askMissing: "请告诉我您的全名。我是犹他州临时人工智能试点项目的AI助手，您随时可以要求医生。", askConsent: "A", recheck: "R", narrow: "N", urgent: "U", disclosure: "我是犹他州临时人工智能试点项目的AI助手，您随时可以要求医生。" } }], [{}]);
    const c = open("Li");
    await turn3(c, "你好，我想续开雌激素贴片", d);
    const out = await turn3(c, "李娟", { ...d, read: async () => { throw new Error("timeout"); } });
    assert.ok(out.reply.startsWith("[zh] "), out.reply);
    assert.ok(translated.some((t) => t.lang === "zh"));
  });
  it("a non-English first draft that carries its disclosure sentence is sent as is", async () => {
    const line = "Ako ay AI assistant sa pansamantalang AI pilot ng Utah, at maaari kang humingi ng doktor anumang oras.";
    const { d, translated } = deps([{ language: "tl", drafts: { askMissing: `Pasensya na po. ${line} Ano po ang buong legal na pangalan ninyo?`, askConsent: "A", recheck: "R", narrow: "N", urgent: "U", disclosure: line } }], [{}]);
    const out = await turn3(open("Luz"), "Magandang araw po", d);
    assert.equal(out.reply, `Pasensya na po. ${line} Ano po ang buong legal na pangalan ninyo?`);
    assert.equal(translated.length, 0);
  });
  it("a non-English first draft that dropped the disclosure (or copied a sentence it did not write) gets the code one, translated, in front", async () => {
    const { DISCLOSURE } = await import("../src/stagea/flow.ts");
    for (const disclosure of [undefined, "", "Ako ay AI assistant na hindi nakasulat dito."]) {
      const { d } = deps([{ language: "tl", drafts: { askMissing: "Ano po ang pangalan ninyo?", askConsent: "A", recheck: "R", narrow: "N", urgent: "U", ...(disclosure === undefined ? {} : { disclosure }) } }], [{}]);
      const out = await turn3(open("Luz"), "Magandang araw po", d);
      assert.equal(out.reply, `[tl] ${DISCLOSURE} Ano po ang pangalan ninyo?`);
    }
  });
  it("only the first message is checked; an emergency first message stays the 911 instruction alone", async () => {
    const { d } = deps([{ language: "tl", drafts: { askMissing: "Ano po ang pangalan ninyo?", askConsent: "A", recheck: "R", narrow: "N", urgent: "U" } }], [{}]);
    const c = open("Luz");
    await turn3(c, "Magandang araw po", d);
    assert.equal((await turn3(c, "Luz", d)).reply, "Ano po ang pangalan ninyo?");
    const e = deps([{ emergency: { present: true, what: "chest pain" } }], [{}]);
    assert.equal((await turn3(open("Tess"), "crushing chest pain", e.d)).reply, "URGENT");
  });
});

// =====================================================================================
describe("9. one sympathy line per consult; short endings (no label teaching), feedback line kept", () => {
  it("prompts: sympathy only in the first message; later intake drafts and every interview turn are told not to repeat it", async () => {
    let frontSystem = "";
    await frontTurn(newFront(), [{ role: "patient", text: "hi" }], { asOf: "2026-12-08T10:00:00-07:00", cfg: null, read: async ({ system }) => { frontSystem = system; return { value: read({}), costUsd: 0 }; } });
    assert.match(frontSystem, /only sympathy line of the whole consult/);
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}]);
    let chatSystem = "";
    const c = open("Tess");
    await toInterview(c, { ...d, chat: { chat: async ({ system }: { system: string }) => { chatSystem = system; return { value: { ready: false, reply: "Q", stillMissing: [], coverage: [] } as never, costUsd: 0 }; } } } as never, "Tess Varga 1994-02-14 4355550122 yes");
    await turn3(c, "it burns", { ...d, chat: { chat: async ({ system }: { system: string }) => { chatSystem = system; return { value: { ready: false, reply: "Q", stillMissing: [], coverage: [] } as never, costUsd: 0 }; } } } as never);
    assert.match(chatSystem, /never open with another apology or sympathy line/);
  });
  it("ending: one reason sentence, at most 2 one-sentence points, no questions or label lectures", async () => {
    const { finalReply, FINAL_MAX_POINTS } = await import("../src/stagea/flow.ts");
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
    const { firstSentences } = await import("../src/stagea/flow.ts");
    assert.equal(firstSentences("请说明您是否已经开始贴用。贴片上的数字表示每日释放率。", 1), "请说明您是否已经开始贴用。");
  });
  it("the Stage B prompt asks for one reason sentence and 1-2 short points, never label explanations", async () => {
    const src = readFileSync(new URL("../src/stageb/decide.ts", import.meta.url), "utf8");
    assert.match(src, /patientReason: ONE plain sentence/);
    assert.match(src, /counselingPoints: 1-2 points, ONE short sentence each/);
    assert.match(src, /Never explain how the product, its strength or its label works/);
  });
});

// =====================================================================================
describe("10. grouping: up to 3 closely related items share one question, never unrelated topics", async () => {
  const { questionGroups, GROUP_MAX } = await import("../src/stagea/flow.ts");
  const { checklistFor, CHECKLIST } = await import("../src/stagea/checklist.ts");
  it("every product: groups hold 2-3 open items, one topic each (warning symptoms OR medicines), never pregnancy, location or age", () => {
    for (const id of Object.keys(CHECKLIST)) for (const kind of ["new", "refill"] as const) {
      const l = checklistFor(id, kind);
      for (const g of questionGroups(l, {})) {
        assert.ok(g.length >= 2 && g.length <= GROUP_MAX, `${id}: ${g}`);
        const items = g.map((i) => l[i - 1]!);
        assert.ok(items.every((x) => !/pregnan|utah|18 or older/i.test(x)), `${id}: ${items}`);
        const meds = items.map((x) => /medicine|drugs?\b|allerg|warfarin|lithium|nitrate|interact/i.test(x) && !/fever|pain|bleed/i.test(x));
        assert.ok(meds.every(Boolean) || meds.every((m) => !m), `${id} mixes topics: ${items.join(" | ")}`);
      }
    }
  });
  it("answered items leave the group; a group shrinks below 2 → no group line at all", () => {
    const l = checklistFor("sti-treatment", "new");
    const g = questionGroups(l, {});
    const flags = g.find((x) => x.some((i) => /fever/.test(l[i - 1]!)))!;
    assert.ok(flags.length >= 2);
    const cov = Object.fromEntries(flags.slice(1).map((i) => [i, { state: "answered", answer: "no", negative: true }]));
    assert.ok(!questionGroups(l, cov as never).some((x) => x.includes(flags[0]!)));
  });
  it("the BV warning-symptom item asks fever, belly pain and deep pain during sex in one item (one question)", () => {
    const l = checklistFor("bv-treatment", "new");
    assert.ok(l.some((x) => /fever, pelvic or belly pain, deep pain during sex, or sores/.test(x)));
  });
  it("the interview prompt shows the groups and keeps 'one topic per message'", async () => {
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{}], T({ productId: "sti-treatment" }));
    let sys = "";
    const chat = { chat: async ({ system }: { system: string }) => { sys = system; return { value: { ready: false, reply: "Q", stillMissing: [], coverage: [] } as never, costUsd: 0 }; } };
    const c = open("Tess");
    await toInterview(c, { ...d, chat } as never, "Tess Varga 1994-02-14 4355550122 yes");
    await turn3(c, "my partner tested positive", { ...d, chat } as never);
    assert.match(sys, /One topic per message/);
    assert.match(sys, /ITEMS THAT CAN SHARE ONE QUESTION[^]*- items \d+, \d+/);
  });
});

// =====================================================================================
describe("11. birth dates typed as numbers that read both ways (08/03/1995)", async () => {
  const { swappedBirthDate } = await import("../src/intake/identity.ts");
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
  it("first reading finds nothing, the other reading matches exactly: records found in the same turn, no re-check, note kept", async () => {
    const s = newFront();
    const lines = [{ role: "patient" as const, text: "Mara Quill, 08/03/1995, ZIP 84107, yes you can check" }];
    const out = await frontTurn(s, lines, { asOf, cfg: cfg(), read: async () => ({ value: read({ legalGiven: "Mara", legalFamily: "Quill", birthDate: "1995-08-03", zip: "84107", consent: "yes" }), costUsd: 0 }), now: () => "2026-12-08T17:00:00.000Z" });
    assert.equal(out.kind, "ready");
    assert.equal(s.found?.epic[0]?.id, "r4r-mara");
    assert.equal(s.draft.birthDate, "1995-03-08");
    assert.equal(s.lookups, 1, "the other reading is not counted as a patient re-check");
    assert.ok(s.notes.some((n) => /read both ways; only 1995-03-08 matched/.test(n)));
  });
  it("both readings exist as different people: the reading the model gave is used; the other is never searched", async () => {
    const s = newFront();
    const searched: string[] = [];
    const lines = [{ role: "patient" as const, text: "Ana Ruiz 04/05/1990 84060 yes" }];
    const out = await frontTurn(s, lines, { asOf, cfg: cfg(), read: async () => ({ value: read({ legalGiven: "Ana", legalFamily: "Ruiz", birthDate: "1990-04-05", zip: "84060", consent: "yes" }), costUsd: 0 }), now: () => "2026-12-08T17:00:00.000Z", log: (_p, _c, n) => { if (n) searched.push(n); } });
    assert.equal(out.kind, "ready");
    assert.deepEqual(s.found?.epic.map((e) => e.id), ["r4r-ana-a"]);
    assert.ok(!searched.some((n) => /other date reading/.test(n)));
  });
  it("neither reading matches: one ordinary re-check (asking the month as a word), the other reading tried only once", async () => {
    const s = newFront();
    const lines = [{ role: "patient" as const, text: "Nora Vale 08/03/1995 84107 yes" }];
    const r = async () => ({ value: read({ legalGiven: "Nora", legalFamily: "Vale", birthDate: "1995-08-03", zip: "84107", consent: "yes" }), costUsd: 0 });
    const out = await frontTurn(s, lines, { asOf, cfg: cfg(), read: r, now: () => "2026-12-08T17:00:00.000Z" });
    assert.deepEqual(out, { kind: "reply", reply: "RECHECK" });
    assert.equal(s.triedKeys.length, 2);
    let system = "";
    await frontTurn(newFront(), lines, { asOf, cfg: null, read: async ({ system: sy }) => { system = sy; return r(); } });
    assert.match(system, /month as a word/);
  });
});

describe("12. web loading word: picked on the page from the patient's message, display only", () => {
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const js = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  const src = (js.match(/const VERBS = \{[\s\S]*?\n\};/)?.[0] ?? "") + "\n" + (js.match(/function pickVerbs[\s\S]*?\n}\n/)?.[0] ?? "");
  const ctx: Record<string, unknown> = {};
  vm.runInNewContext(`${src}\nthis.pick = pickVerbs; this.VERBS = VERBS;`, ctx);
  const pick = ctx.pick as (t: string, f?: unknown) => string[];
  const V = ctx.VERBS as Record<string, string[]>;
  it("identity, symptoms, medicines, fallback; lookup still pending counts as identity", () => {
    assert.equal(pick("Rachel Moss, 03/08/1990, ZIP 84101, yes"), V.identity);
    assert.equal(pick("I've had a fishy smell and discharge for 3 days"), V.symptoms);
    assert.equal(pick("I need a refill of my patch, 0.05 mg"), V.meds);
    assert.equal(pick("ok"), V.fallback);
    assert.equal(pick("yes", { stage: "identify" }), V.identity);
    assert.equal(JSON.stringify(V.long), JSON.stringify(["Synthesizing…", "Deliberating…", "Charting…", "Finalizing…"]));
  });
  it("the timer starts on send and is cleared on reply and on error (finally); no extra API call", () => {
    assert.match(js, /startVerbs\(text\); renderChat\(\);/);
    assert.match(js, /\} finally \{\n\s+stopVerbs\(\);/);
    assert.match(js, /Date\.now\(\) - verbs\.started > 10_000 \? VERBS\.long/);
    assert.doesNotMatch((js.match(/function startVerbs[\s\S]*?\n}\n/)?.[0] ?? ""), /api\(|fetch\(|state\.(carry|messages|done)\s*=/);
  });
});

// =====================================================================================
describe("13. records survive triage's clarifying question across stateless turns (live 12/9, Spanish 'sí, pero ¿para qué?')", () => {
  for (const [lang, yesBut] of [["es", "Sí, puede revisar mi expediente, pero ¿para qué lo necesita?"], ["en", "Yes you can check, but why do you need my records?"], ["zh", "可以查看我的记录，但是为什么需要？"]] as const) {
    it(`${lang}: identity + a yes-with-a-question, triage asks one clarifying question, the next turn still has the records`, async () => {
      const { d } = deps([{ language: lang }, { language: lang, legalGiven: "Lucía", legalFamily: "Moreno", birthDate: "1991-06-02", zip: "84601", consent: "yes" }], [{}]);
      const prompts: string[] = [];
      let n = 0;
      const triage = async ({ user }: { system: string; user: string }) => {
        prompts.push(user);
        return { value: (n++ === 0 ? T({ outcome: "clarify", productId: null as never, question: "¿Cómo es la molestia?" }) : T({ outcome: "out_of_scope", productId: null as never, reason: "lump needs an exam" })) as never, costUsd: 0 };
      };
      const base = { timeZone: "America/Denver", patient: { name: "Lucía", state: "UT" }, asOf: "2026-12-08T10:00:00-07:00" };
      const msgs: { role: "patient" | "assistant"; text: string }[] = [{ role: "patient", text: "Hola, tengo una molestia ahí abajo" }];
      const r1 = await converse3({ ...base, messages: msgs }, { ...d, triage } as never);
      assert.equal(r1.status, "ask");
      msgs.push({ role: "assistant", text: r1.reply }, { role: "patient", text: `Lucía Moreno, 1991-06-02, 84601. ${yesBut}` });
      const r2 = await converse3({ ...base, messages: msgs, state: (r1 as { state: unknown }).state as never }, { ...d, triage } as never);
      assert.equal(r2.status, "ask", "triage asked its clarifying question");
      assert.ok((r2 as { notes: string[] }).notes.some((x) => /^lookup: .*match/.test(x)), "matched on this turn");
      msgs.push({ role: "assistant", text: r2.reply }, { role: "patient", text: "Una bolita al lado izquierdo" });
      const r3 = await converse3({ ...base, messages: msgs, state: (r2 as { state: unknown }).state as never }, { ...d, triage } as never);
      assert.equal(r3.status, "decided");
      assert.ok((r3 as { notes: string[] }).notes.some((x) => /^records: re-read on resume: epic 1 id/.test(x)), JSON.stringify((r3 as { notes: string[] }).notes));
      assert.equal(prompts.length, 2);
      const recs = (u: string) => (u.match(/RECORDS:\n[\s\S]*?(?=\n\n[A-Z ]+:|\nCONVERSATION|$)/)?.[0] ?? "");
      assert.match(recs(prompts[0]!), /Lucía Moreno \(epic Patient\.name\)/);
      assert.equal(recs(prompts[1]!), recs(prompts[0]!), "turn 3's triage sees the same records as turn 2's");
    });
  }
  it("the intake prompt reads a yes with a question as yes, and 'no' only as a clear refusal", async () => {
    let system = "";
    await frontTurn(newFront(), [{ role: "patient", text: "hi" }], { asOf: "2026-12-08T10:00:00-07:00", cfg: null, read: async ({ system: s }) => { system = s; return { value: read({}), costUsd: 0 }; } });
    assert.match(system, /a yes that comes with a question or a condition about it .* is still "yes"/);
    assert.match(system, /"no" only if they clearly refuse/);
  });
});

// =====================================================================================
describe("14. one sympathy line per consult, enforced by code in any language", async () => {
  const { dropAcknowledgement } = await import("../src/stagea/flow.ts");
  it("the reported opener is removed (English, Korean, Spanish, Chinese); the question stays", () => {
    assert.equal(dropAcknowledgement("Sorry to hear that. Any fever or back pain?", "Sorry to hear that."), "Any fever or back pain?");
    assert.equal(dropAcknowledgement("자주 화장실에 가야 해서 많이 불편하시겠습니다. 열이나 오한이 있나요?", "자주 화장실에 가야 해서 많이 불편하시겠습니다."), "열이나 오한이 있나요?");
    assert.equal(dropAcknowledgement("Lamento que te sientas así, ¿tienes fiebre?", "Lamento que te sientas así"), "¿tienes fiebre?");
    assert.equal(dropAcknowledgement("听起来很不舒服。您有发烧吗？", "听起来很不舒服。"), "您有发烧吗？");
  });
  it("nothing removed when the report does not match the start, is empty, or would leave nothing", () => {
    assert.equal(dropAcknowledgement("Any fever?", ""), "Any fever?");
    assert.equal(dropAcknowledgement("Any fever? Sorry to ask.", "Sorry to ask."), "Any fever? Sorry to ask.");
    assert.equal(dropAcknowledgement("Sorry to hear that.", "Sorry to hear that."), "Sorry to hear that.");
  });
  it("an interview turn: the model's sympathy opener never reaches the patient", async () => {
    const { d } = deps([{ legalGiven: "Tess", legalFamily: "Varga", birthDate: "1994-02-14", phone: "4355550122", consent: "yes" }], [{ reply: "That sounds really uncomfortable. Any fever, chills, or back pain?", acknowledgement: "That sounds really uncomfortable." }]);
    const c = open("Tess");
    await toInterview(c, d, "Tess Varga 1994-02-14 4355550122 yes");
    const out = await turn3(c, "it burns when I pee", d);
    assert.ok(!/uncomfortable/.test(out.reply), out.reply);
    assert.match(out.reply, /Any fever, chills, or back pain\?/);
  });
  it("prompts: the interview reports its opener; triage's confirm is one sentence with no sympathy", () => {
    const flow = readFileSync(new URL("../src/stagea/flow.ts", import.meta.url), "utf8");
    const tri = readFileSync(new URL("../src/intake/triage.ts", import.meta.url), "utf8");
    assert.match(flow, /acknowledgement: if your reply opens with words that acknowledge feelings or say sorry/);
    assert.match(tri, /confirm is ONE short sentence that says what happens next .* with no apology or sympathy/);
  });
});

// =====================================================================================
describe("15. background history: 2-3 closely related items may share one question", async () => {
  const { questionGroups, GROUP_MAX } = await import("../src/stagea/flow.ts");
  const { checklistFor, CHECKLIST } = await import("../src/stagea/checklist.ts");
  const { isRedFlagItem } = await import("../src/stagea/coverage.ts");
  it("UTI: past infections/antibiotics and kidney disease are one history group; pregnancy and location stay alone", () => {
    const l = checklistFor("uti-treatment", "new");
    const h = questionGroups(l, {}).find((g) => g.some((i) => /UTIs in the last year/.test(l[i - 1]!)));
    assert.ok(h, "history group");
    assert.deepEqual(h!.map((i) => l[i - 1]), ["UTIs in the last year and antibiotics in the last 3 months", "kidney disease"]);
  });
  it("every product: no group over 3, no red-flag history item (clots, cancer, bleeding), no lab or reading mixed into history", () => {
    for (const id of Object.keys(CHECKLIST)) for (const kind of ["new", "refill"] as const) {
      const l = checklistFor(id, kind);
      for (const g of questionGroups(l, {})) {
        assert.ok(g.length <= GROUP_MAX);
        const items = g.map((i) => l[i - 1]!);
        const isHistory = !items.some((x) => /medicine|allerg|fever|pain|bleed|discharge|sores?/i.test(x));
        if (isHistory) for (const x of items) { assert.ok(!isRedFlagItem(x), `${id}: ${x}`); assert.doesNotMatch(x, /eGFR|reading|result/, `${id}: ${x}`); }
      }
    }
  });
});

// =====================================================================================
describe("16. vaginal itching or irritation: a short check for new soaps, wipes or products", async () => {
  const { checklistFor, tiersFor } = await import("../src/stagea/checklist.ts");
  const { needsPatientAnswer } = await import("../src/stagea/coverage.ts");
  const { questionGroups } = await import("../src/stagea/flow.ts");
  it("yeast and BV lists (new and refill) ask about new soaps, wipes, detergents or products; a caution tells Stage B what it means", () => {
    for (const id of ["fluconazole", "bv-treatment"]) {
      for (const kind of ["new", "refill"] as const) {
        const l = checklistFor(id, kind);
        const k = l.findIndex((x) => /new soaps, wipes, detergents/.test(x));
        assert.ok(k >= 0, `${id} ${kind}`);
        assert.equal(needsPatientAnswer(l[k]!), false, "a plain question, not a red flag");
        assert.ok(!questionGroups(l, {}).some((g) => g.includes(k + 1)), "its own short question, not stacked onto another topic");
      }
      assert.ok(tiersFor(id)!.cautions.some((x) => /new soap, wipe, detergent/.test(x)), `${id} caution`);
    }
  });
  it("earlier item numbers are unchanged (the new item is appended)", () => {
    assert.equal(checklistFor("fluconazole", "new")[3], "symptoms (itching, thick white discharge, odor) and whether they fit yeast rather than BV or an STI");
    assert.match(checklistFor("bv-treatment", "new").at(-1)!, /new soaps, wipes/);
  });
});
