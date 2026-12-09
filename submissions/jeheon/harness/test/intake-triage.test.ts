// Round 3 triage and the whole consult, offline ($0): scripted model reads, the organizer's records server code
// in-process, LLM_MODE=mock for the round 2 steps.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createRecordsServer, loadDatasets } from "../../../../arena/mock-epic/server.ts";
import { openR3, turn3 } from "../src/intake/consult3.ts";
import { productFromChart } from "../src/intake/decide3.ts";
import type { FrontRead, ReadFn } from "../src/intake/front.ts";
import { catalogText, MAX_CLARIFY, settleTriage, type TriageFn, type TriageOut } from "../src/intake/triage.ts";
import { unresolvedConflicts } from "../src/stageb/decide.ts";

process.env.MOCK_EPIC_LOG_DIR = mkdtempSync(join(tmpdir(), "triage-log-"));
const repo = join(import.meta.dirname, "..", "..", "..", "..");
const pub = loadDatasets(`public=${join(repo, "arena", "mock-epic", "data", "public.json")}`).get("public")!;
const TOKEN = "triage-token-0123456789abcdef";
const server = createRecordsServer(new Map([["public", pub]]), [{ name: "t", token: TOKEN, dataset: "public" }]);
let base = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const T = (o: Partial<TriageOut>): TriageOut => ({ outcome: "clear", productId: null, kind: "unknown", candidates: [], question: "", confirm: "", message: "MSG", reason: "r", ...o });

test("catalog text lists all 27 products from the catalog and checklists", () => {
  assert.equal(catalogText().split("\n").length, 27);
});

test("settle: only real catalog ids; clarify is capped; refill without records hands off", () => {
  const ctx = { clarifications: 0, priorProductIds: [], hasRecords: true };
  assert.equal(settleTriage(T({ productId: "made-up-drug" }), ctx).kind, "handoff");
  assert.equal(settleTriage(T({ productId: "uti-treatment" }), ctx).kind, "product");
  assert.equal(settleTriage(T({ outcome: "clarify", question: "Q?" }), ctx).kind, "ask");
  assert.equal(settleTriage(T({ outcome: "clarify", question: "Q?" }), { ...ctx, clarifications: MAX_CLARIFY }).kind, "handoff");
  assert.equal(settleTriage(T({ outcome: "out_of_scope" }), ctx).kind, "handoff");
  assert.equal(settleTriage(T({ outcome: "emergency" }), ctx).kind, "urgent");
  assert.equal(settleTriage(T({ productId: "wegovy", kind: "refill" }), { ...ctx, hasRecords: false }).kind, "handoff");
  const prior = settleTriage(T({ productId: "wegovy", kind: "new" }), { ...ctx, priorProductIds: ["wegovy"] });
  assert.equal(prior.kind === "product" && prior.requestKind, "refill");
});

test("unresolved conflicts block a prescription in code; resolved ones do not", () => {
  assert.deepEqual(unresolvedConflicts({ facts: [], conflicts: [{ about: "Allergy", detail: "chart penicillin, patient denies", resolution: "unresolved" }, { about: "BP", detail: "x", resolution: "" }, { about: "Smoking", detail: "y", resolution: "Current smoker (confirmed)" }, { about: "Brand preference", detail: "z", resolution: "unresolved", safety: false }, { about: "Pregnancy", detail: "w", resolution: "unresolved", safety: true }] }), ["unresolved conflict: Allergy", "unresolved conflict: BP", "unresolved conflict: Pregnancy"]);
});

test("/decide without a product: one clear product → request; vague → hand-off; emergency → urgent_care", async () => {
  const chart = { facts: [{ label: "Symptoms", value: "burning with urination" }] };
  const p1 = await productFromChart({ asOf: "2026-12-08", chart }, async () => ({ value: T({ productId: "uti-treatment", kind: "new" }), costUsd: 0 }));
  assert.equal(p1.kind === "request" && p1.request.productId, "uti-treatment");
  const p2 = await productFromChart({ asOf: "2026-12-08", chart }, async () => ({ value: T({ outcome: "clarify", question: "?" }), costUsd: 0 }));
  assert.equal(p2.kind === "decided" && p2.decision.outcome, "defer_to_physician");
  const p3 = await productFromChart({ asOf: "2026-12-08", chart }, async () => ({ value: T({ outcome: "emergency" }), costUsd: 0 }));
  assert.equal(p3.kind === "decided" && p3.decision.outcome, "urgent_care");
  const p4 = await productFromChart({ asOf: "2026-12-08", chart }, async () => { throw new Error("down"); });
  assert.equal(p4.kind === "decided" && p4.decision.outcome, "defer_to_physician");
});

// ---------- whole consult ----------
const read = (over: Partial<FrontRead>): FrontRead => ({
  language: "es", legalGiven: null, legalFamily: null, otherFamily: [], birthDate: null, zip: null, previousZips: [], phone: null,
  consent: "not_asked_yet", emergency: { present: false, what: "" }, wantsHuman: false, need: "burning when urinating",
  drafts: { askMissing: "ASK_MISSING", askConsent: "ASK_CONSENT", recheck: "RECHECK", narrow: "NARROW", urgent: "URGENT" }, ...over,
});
const script = <X>(xs: X[]) => { let i = 0; return () => xs[Math.min(i++, xs.length - 1)]!; };
const start = { asOf: "2026-12-03T07:50:00-07:00", timeZone: "America/Denver", patient: { name: "Sofia", state: "UT" }, opening: "Hola, me arde al orinar." };
const SOFIA = { legalGiven: "Sofia", legalFamily: "Delgado", birthDate: "1999-09-09", zip: "84096", phone: "801-555-0115", consent: "yes" as const };

test("full consult: identity → records → triage → round 2 interview → chart + decision", async () => {
  const reads = script([read({}), read(SOFIA)]);
  const r: ReadFn = async () => ({ value: reads(), costUsd: 0 });
  const triage: TriageFn = async (p) => {
    assert.match(p.user, /Sulfa/i, "triage sees the records (sulfa allergy)");
    return { value: T({ productId: "uti-treatment", kind: "new", confirm: "CONFIRM" }), costUsd: 0 };
  };
  const deps = { cfg: { base, token: TOKEN }, read: r, triage, translate: async (s: string) => s, now: () => "2026-12-03T14:52:00.000Z" };
  const c = openR3("t1", start);
  const o1 = await turn3(c, start.opening, deps);
  // The fake read drafted no AI-pilot disclosure: code puts its own in front of the first message.
  assert.match(String(o1.reply), /^Hi, I'm an AI assistant in Utah's temporary AI pilot, and you can ask for a doctor anytime\. ASK_MISSING$/);
  const o2 = await turn3(c, "Sofia Delgado, 9/9/1999, 84096, 801-555-0115, sí", deps);
  assert.ok(c.inhouse, "handed to the round 2 flow");
  assert.equal(c.inhouse!.start.request.productId, "uti-treatment");
  assert.equal(c.inhouse!.language, "es");
  assert.match(c.inhouse!.digestText, /Sulfa/i);
  // Live canary 12/8: the patient's spoken birth date ("9 de septiembre de 1999") was copied into an
  // "age 18 or older" fact and read as age 9. The intake's checked birth date settles that item.
  assert.deepEqual(c.inhouse!.settledByIntake, [2]);
  // Mock chat asks once, then is ready; the mock decide hands off. Either way a decision arrives with a chart.
  let out = o2;
  for (let k = 0; k < 8 && !out.decision; k++) out = await turn3(c, "No.", deps);
  assert.ok(out.decision, "decides within the turn limit");
  assert.ok(c.replies <= 9, `used ${c.replies} patient turns`);
});

test("turn-1 emergency ends the consult with urgent_care", async () => {
  const c = openR3("t2", start);
  const out = await turn3(c, "Tengo dolor en el pecho y no puedo respirar", { cfg: { base, token: TOKEN }, read: async () => ({ value: read({ emergency: { present: true, what: "chest pain, short of breath" } }), costUsd: 0 }) });
  assert.equal(out.decision?.outcome, "urgent_care");
  assert.ok(out.chart, "a chart comes with it");
});

test("vague, out-of-scope need: physician hand-off after identity, with a chart of what was learned", async () => {
  const reads = script([read({ need: "feels off" }), read({ ...SOFIA, need: "feels off, wants something" })]);
  const c = openR3("t3", start);
  const deps = { cfg: { base, token: TOKEN }, read: async () => ({ value: reads(), costUsd: 0 }), triage: (async () => ({ value: T({ outcome: "out_of_scope" }), costUsd: 0 })) as TriageFn, translate: async (s: string) => s };
  await turn3(c, "me siento rara", deps);
  const out = await turn3(c, "Sofia Delgado...", deps);
  assert.equal(out.decision?.outcome, "defer_to_physician");
  assert.ok(out.chart?.facts.some((f) => f.label === "Reason for visit"));
});

test("records server down after identity: hand-off, not an empty chart", async () => {
  const c = openR3("t4", start);
  const reads = script([read(SOFIA)]);
  const out = await turn3(c, "...", { cfg: { base: "http://127.0.0.1:9", token: TOKEN, timeoutMs: 200 }, read: async () => ({ value: reads(), costUsd: 0 }), translate: async (s: string) => s });
  assert.equal(out.decision?.outcome, "defer_to_physician");
});

// Live canary 12/8: "cinco años" charted as "5 years" was dropped by the made-up-number filter.
test("spoken numbers in any language are kept when the words are in the patient's message; never for measurements", async () => {
  const { groundChart } = await import("../src/stagea/flow.ts");
  const src = "Patient: Tengo la misma pareja desde hace cinco años. Mi presión era alta. 我打了两次针。";
  const fact = (value: string, spoken?: { digits: string; said: string }[]) => ({ label: "x", value, source: "conversation", date: null, status: "patient-reported", quote: "", ...(spoken ? { spoken } : {}) });
  const g = groundChart({ facts: [
    fact("same partner for 5 years", [{ digits: "5", said: "cinco" }]),
    fact("2 injections", [{ digits: "2", said: "两次" }]),
    fact("same partner for 6 years", [{ digits: "6", said: "seis" }]),
    fact("same partner for 5 years"),
    fact("BP 150/95", [{ digits: "150", said: "alta" }, { digits: "95", said: "alta" }]),
    fact("BP 95/60", [{ digits: "95", said: "alta" }, { digits: "60", said: "alta" }]),
    fact("weight 1234 lb", [{ digits: "1234", said: "cinco" }]),
  ], conflicts: [] }, src);
  assert.deepEqual(g.chart.facts.map((f) => f.value), ["same partner for 5 years", "2 injections"]);
  assert.equal(g.dropped.length, 5);
  assert.ok(g.chart.facts.every((f) => !("spoken" in f)), "spoken is not part of the chart");
});

test("conflict gate fails closed: a missing or ambiguous safety flag still blocks", () => {
  const open = (safety: unknown) => ({ facts: [], conflicts: [{ about: "X", detail: "d", resolution: "unresolved", ...(safety === undefined ? {} : { safety }) }] }) as never;
  for (const s of [undefined, null, "unclear", "false", 0, true]) assert.equal(unresolvedConflicts(open(s)).length, 1, `safety=${JSON.stringify(s)}`);
  assert.equal(unresolvedConflicts(open(false)).length, 0, "only an explicit boolean false lets it through");
  // An empty resolution counts as unresolved too.
  assert.equal(unresolvedConflicts({ facts: [], conflicts: [{ about: "X", detail: "d", resolution: "" }] }).length, 1);
});

test("consent withdrawn mid-interview: consent time cleared, no more record reads, physician hand-off (records were read)", async () => {
  let fetches = 0;
  const counting = (async (...a: Parameters<typeof fetch>) => { fetches++; return fetch(...a); }) as typeof fetch;
  const reads = script([read({}), read(SOFIA)]);
  const chatOuts = script([
    { ready: false, reply: "¿Está en Utah ahora?", stillMissing: [], coverage: [] },
    { ready: false, reply: "ok", stillMissing: [], coverage: [], consentWithdrawn: true },
  ]);
  let chatCalls = 0;
  const deps = {
    cfg: { base, token: TOKEN, fetch: counting }, read: async () => ({ value: reads(), costUsd: 0 }),
    triage: async () => ({ value: T({ productId: "uti-treatment", kind: "new", confirm: "CONFIRM" }), costUsd: 0 }),
    translate: async (s: string) => s, now: () => "2026-12-03T14:52:00.000Z",
    chat: { chat: async () => { chatCalls++; return { value: chatOuts() as never, costUsd: 0 }; } },
  };
  const c = openR3("cw1", start);
  await turn3(c, start.opening, deps);
  await turn3(c, "Sofia Delgado, 9/9/1999, 84096, 801-555-0115, sí", deps);
  assert.ok(c.inhouse?.recordsRead);
  await turn3(c, "Sí, en Utah.", deps);
  const before = fetches;
  const out = await turn3(c, "Mejor no use mis registros médicos, por favor.", deps);
  assert.equal(out.decision?.outcome, "defer_to_physician");
  assert.equal(c.front.consentAt, null);
  assert.equal(c.front.consent, "no");
  assert.equal(fetches, before, "no record read on the withdrawal turn");
  assert.equal(chatCalls, 2, "read from the existing interview call: no extra model call");
});

test("consent withdrawn when no records were found: consent cleared, the interview goes on", async () => {
  const reads = script([read({}), read({ ...SOFIA, birthDate: "1999-09-10" }), read({ ...SOFIA, birthDate: "1999-09-10" })]);
  const chatOuts = script([{ ready: false, reply: "Q1", stillMissing: [], coverage: [] }, { ready: false, reply: "Q2", stillMissing: [], coverage: [], consentWithdrawn: true }]);
  const deps = {
    cfg: { base, token: TOKEN }, read: async () => ({ value: reads(), costUsd: 0 }),
    triage: async () => ({ value: T({ productId: "uti-treatment", kind: "new", confirm: "CONFIRM" }), costUsd: 0 }),
    translate: async (s: string) => s, now: () => "2026-12-03T14:52:00.000Z",
    chat: { chat: async () => ({ value: chatOuts() as never, costUsd: 0 }) },
  };
  const c = openR3("cw2", start);
  await turn3(c, start.opening, deps);
  for (let k = 0; k < 3 && !c.inhouse; k++) await turn3(c, "Sofia Delgado, 10/9/1999, 84096, 801-555-0115, sí", deps);
  assert.ok(c.inhouse && !c.inhouse.recordsRead, "no records matched the (wrong) birth date");
  await turn3(c, "Sí.", deps);
  const out = await turn3(c, "No quiero que miren mis registros.", deps);
  assert.equal(out.decision, null);
  assert.equal(out.reply, "Q2");
  assert.equal(c.front.consentAt, null);
});
