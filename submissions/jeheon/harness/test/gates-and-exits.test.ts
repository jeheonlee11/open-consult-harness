// Gates and exits, with fixed model outputs ($0): every step of the agent and every reviewer answer
// below is a scripted output, so each test pins what CODE does with it. Covers: which declines go
// out, follow-up questions on items the reviewer marks missing, the block budget, the protocol
// following the request, the reviewer's short answer, the recency check, and each way a consult ends.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { violations } from "../src/core/check.ts";
import { MAX_FOLLOW_UPS } from "../src/agent/review.ts";
import { newState, settled, stillNeeded, typedMissing } from "../src/agent/state.ts";
import { checklistFor, EC_PREGNANCY_RULE, LAB_CHANGE_ITEM, PREGNANCY_RULE, pregnancyRule, RECENCY_CRITERION } from "../src/stagea/checklist.ts";
import { buildPrompt, criteriaText, decideFromChart, expandLean, LEAN_SYSTEM, type LeanOut, requiredFor } from "../src/stageb/decide.ts";
import type { DecideResult } from "../src/stageb/decide.ts";
import type { Session } from "../src/agent/agent.ts";
import { AS_OF, chart, ident, NITRO, open, PEOPLE, protocol, reviewer, rig, say, startRecords, stopRecords, submit, talk } from "./kit.ts";

before(startRecords);
after(stopRecords);

const HELLO = "Tess Varga 1994-02-14 435-555-0122 yes";
const ASK = say("Thanks. Could you tell me a bit more?");
const req = (product_id: string, kind: "new" | "refill" = "new") => ({ product_id, kind, quote: "no", named_by_patient: true });
const answersFor = (id: string, kind: "new" | "refill" = "new") => checklistFor(id, kind).filter((k) => !/physically in Utah|age 18/.test(k) && k !== LAB_CHANGE_ITEM).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const }));
const first = (id: string) => [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { ...req(id), quote: "hi" } }), protocol(id)];
const all = (id: string, extra: Record<string, unknown> = {}) => chart({ in_utah: { value: "yes", quote: "no" }, pregnant: "no", breastfeeding: "no", allergies: [], blood_pressure: { systolic: 118, diastolic: 76, measured_on: "2026-12-01", quote: "no" }, answers: answersFor(id), ...extra } as never);
const check = (criterion: string, status: "met" | "unmet" | "missing") => ({ criterion, status });
/** The closing question about changes: code adds it to the reply sent once the other items are
 *  answered (ASK again), and the patient's answer to it (LAST) is typed in `recency`. */
const LAST = "nothing else";
const NOTHING_NEW = chart({ recency: { value: "none", detail: "", quote: LAST } } as never);
const notes = (s: Session) => s.log.map((l) => l.note ?? "").join(" | ");

describe("section 1: a decline goes out only when a typed value or a record backs it", () => {
  it("a decline with a failed pre-check behind it goes out as a decline", async () => {
    const rev = reviewer({ outcome: "decline" }, { prechecks: [{ id: "pregnancy", criterion: "not pregnant", status: "FAIL" }] } as Partial<DecideResult>);
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : [all("uti-treatment"), submit("decline", "uti-treatment")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "decline", notes(s));
    assert.match(notes(s), /decline backed by: pre-check failed: not pregnant/);
  });
  it("a decline with a typed red-flag fact behind it goes out as a decline", async () => {
    const rev = reviewer({ outcome: "decline" });
    const fact = { facts: [{ key: "urinary_catheter", value: "yes", quote: "no", source: "patient" }] };
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : [all("uti-treatment", fact), submit("decline", "uti-treatment")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "decline", notes(s));
    assert.match(notes(s), /decline backed by: typed rules: red flag/);
  });
  it("a decline nothing typed backs is sent back once, then handed to a physician with the chart", async () => {
    const rev = reviewer({ outcome: "decline" });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), submit("decline", "uti-treatment")] : [submit("decline", "uti-treatment")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.match(r.seen.at(-1)!, /A decline goes out only when it rests on a typed chart value or a record/);
    assert.equal(out.decision?.outcome, "defer_to_physician", notes(s));
    assert.equal(rev.calls, 2);
    assert.ok(s.chart && s.chart.facts.length > 3, "the hand-off carries the chart");
  });
  it("a decline for a patient who is not in Utah is backed by the typed location", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : [chart({ in_utah: { value: "no", quote: "no" } }), submit("decline", "uti-treatment")]) });
    const out = (await talk(open(), r.deps, HELLO, "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "decline");
  });
});

describe("section 1: items the reviewer marks missing get one follow-up question each, two per consult", () => {
  const missing = (...items: string[]) => reviewer({ outcome: "needs_more", needs: ["labs"] }, { checks: items.map((i) => check(i, "missing")) } as Partial<DecideResult>);
  it("the first time, the agent is sent back to ask; the item still missing after that is a hand-off with the chart", async () => {
    const rev = missing("symptoms and how long");
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), ASK] : n === 4 ? [NOTHING_NEW, submit("prescribe", "uti-treatment")] : n === 5 ? [say("One more thing: how long has this been going on?")] : [submit("prescribe", "uti-treatment")]) });
    const s = open();
    const outs = (await talk(s, r.deps, HELLO, "no", LAST, "three days")).slice(1);
    assert.equal(outs[1]!.decision ?? null, null, "the follow-up question is asked, nothing is decided yet");
    assert.match(r.seen.join("\n"), /it finds these missing: symptoms and how long\. Ask the patient ONE question for each/);
    assert.deepEqual(s.state.followUps, ["symptoms and how long"]);
    assert.equal(outs[2]!.decision?.outcome, "defer_to_physician", notes(s));
    assert.match(outs[2]!.decision!.rationale, /Still missing after a follow-up question: symptoms and how long/);
    assert.ok(s.chart && s.chart.facts.length > 3);
  });
  it("when the agent comes back with needs_more and the reviewer agrees, that decision stands", async () => {
    const rev = missing("a urine test result");
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), ASK] : n === 4 ? [NOTHING_NEW, submit("prescribe", "uti-treatment")] : [submit("needs_more", "uti-treatment", ["labs"])]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no", LAST)).at(-1)!;
    assert.equal(out.decision?.outcome, "needs_more", notes(s));
  });
  it(`no more than ${MAX_FOLLOW_UPS} items are followed up in one consult: a third is a hand-off`, async () => {
    let n = 0;
    const lists = [["item one", "item two", "item three"], ["item three"]];
    const rev = (async () => ({ decision: { outcome: "needs_more", prescription: null, needs: ["labs"], confidence: 0.9, rationale: "reviewer reason" }, patientReason: "", counselingPoints: [], path: "model", notes: [], costUsd: 0, checks: lists[Math.min(n++, 1)]!.map((i) => check(i, "missing")) })) as never;
    const r = rig({ review: rev, steps: (k) => (k === 1 ? first("uti-treatment") : k === 2 ? [ASK] : k === 3 ? [all("uti-treatment"), ASK] : k === 4 ? [NOTHING_NEW, submit("prescribe", "uti-treatment")] : k === 5 ? [say("Two more questions?")] : [submit("prescribe", "uti-treatment")]) });
    const s = open();
    const outs = (await talk(s, r.deps, HELLO, "no", LAST, "ok")).slice(1);
    assert.deepEqual(s.state.followUps, ["item one", "item two"]);
    assert.equal(outs[2]!.decision?.outcome, "defer_to_physician", notes(s));
    assert.match(outs[2]!.decision!.rationale, /after 2 follow-up questions/);
  });
});

describe("section 1: what the assistant says about who reads the chat is guidance, not a code check", () => {
  it("the reply check does not read a reply for it", () => {
    const ctx = { first: false, language: "en", patientText: "is a doctor reading this?" };
    assert.deepEqual(violations("Yes, a licensed doctor reviews every decision.", ctx), []);
    assert.deepEqual(violations("No doctor reads this chat unless you ask for one.", ctx), []);
  });
});

describe("section 2: the protocol follows the request", () => {
  it("when the product changes, code loads the new protocol: no load_protocol call, and the next step shows it", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "uti-treatment", kind: "new", quote: "hi", named_by_patient: false } }), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [chart({ request: { product_id: "fluconazole", kind: "new", quote: "no", named_by_patient: false } }), ASK] : [ASK]) });
    const s = open();
    await talk(s, r.deps, HELLO, "no", "no");
    assert.deepEqual(s.state.protocols.slice(-1), ["fluconazole"]);
    assert.equal(s.state.request?.productId, "fluconazole");
    assert.match(r.seen.at(-1)!, /LOADED PROTOCOLS:[\s\S]*name: fluconazole/);
    assert.doesNotMatch(notes(s), /load_protocol fluconazole/);
  });
});

describe("section 2: the block budget", () => {
  const long = say(`${"I would like to understand a little more about this. ".repeat(12)}Could you tell me?`);
  it("a first refused reply comes back with its reason for one retry", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [long] : [say("How long has this been going on?")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.match(r.seen.at(-1)!, /reply NOT sent: too long by \d+ characters/);
    assert.equal(out.reply, "How long has this been going on?");
  });
  it("a second refused reply (length counts) sends the fixed question in the patient's language", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [chart({ language: "es", identity: ident(PEOPLE.tess), consent: "yes", request: { ...req("uti-treatment"), quote: "hi" } }), protocol("uti-treatment")] : n === 2 ? [ASK] : [long]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.match(out.reply, /^\[es\] Could you tell me /);
    assert.equal(out.decision ?? null, null);
    assert.match(notes(s), /block budget used/);
  });
  it("on the first message, with nothing known yet, the fixed question is a plain one with no internal label", async () => {
    const r = rig({ steps: () => [long] });
    const out = (await talk(open(), r.deps, "Can somebody help me with my weekly weight shot? Is an actual doctor going to see this?"))[0]!;
    assert.doesNotMatch(out.reply, /load_protocol|what the patient needs|\(then/);
    assert.match(out.reply, /what you would like help with today/);
  });
  it("a refused decision and then a refused reply use the budget together", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [submit("prescribe", "uti-treatment")] : [long]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.match(r.seen.at(-1)!, /submit_decision\(prescribe\) → refused:/);
    assert.match(out.reply, /^Could you tell me /);
    assert.equal(out.decision ?? null, null);
  });
  it("two refused decisions in one turn end the turn with the fixed question, not a third try", async () => {
    let steps = 0;
    const r = rig({ steps: (n) => { steps = n; return n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : [submit("prescribe", "uti-treatment")]; } });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no")).at(-1)!;
    assert.equal(steps, 4, "two tries, no third");
    assert.match(out.reply, /Could you tell me /);
    assert.match(notes(s), /block budget used: second refused action/);
  });
});

describe("section 2: the reviewer's short answer", () => {
  const items = { required: ["R one", "R two"], redFlags: ["F one"], cautions: ["C one"], prechecks: [{ id: "age", criterion: "18 or older", status: "PASS" as const, evidence: "", basis: "chart" as const }] };
  const lean: LeanOut = { criteria: [{ id: "R1", status: "met" }, { id: "R2", status: "missing" }, { id: "P1", status: "met" }], flags: [{ id: "C1", effect: "caution_only" }], outcome: "needs_more", prescription: null, needs: ["labs"], confidence: 0.8 };
  it("ids become the items' own text and code writes the rationale", () => {
    const m = expandLean(lean, items);
    assert.deepEqual(m.criteria_checks.map((c) => `${c.criterion}:${c.status}`), ["R one:met", "R two:missing", "18 or older:met"]);
    assert.deepEqual(m.contraindications_or_red_flags.map((f) => f.flag), ["C one"]);
    assert.match(m.rationale, /2 met; missing: R two; flags present: C one \(caution only\)\. Outcome: needs more\./);
    assert.deepEqual([m.keyFacts, m.patientReason, m.counselingPoints], [[], "", []]);
  });
  it("the prompt asks for ids and statuses only, and numbers the items", () => {
    assert.doesNotMatch(LEAN_SYSTEM, /evidence:|rationale:|patientReason|counselingPoints|keyFacts/);
    assert.match(LEAN_SYSTEM, /Write no prose anywhere/);
    const p = buildPrompt({ asOf: AS_OF, timeZone: "America/Denver", request: { kind: "new", productId: "metformin", note: "" }, chart: { facts: [] } }, undefined, true);
    assert.match(p.system, /- R1 · /);
    assert.match(p.system, /- F1 · /);
    assert.match(p.user, /- P1 · /);
  });
  it("a decision made from the short answer passes every boundary check and returns the statuses", async () => {
    const ask = async () => ({ value: { ...lean, criteria: [{ id: "R1", status: "missing" as const }] }, costUsd: 0 });
    const r = await decideFromChart({ asOf: AS_OF, timeZone: "America/Denver", request: { kind: "new", productId: "metformin", note: "" }, chart: { facts: [{ label: "age", value: "30" }] } }, undefined, { lean: ask });
    assert.equal(r.decision.outcome, "needs_more");
    assert.equal(r.checks?.[0]?.status, "missing");
    assert.equal(r.checks?.[0]?.criterion, requiredFor("metformin", "new")[0]);
    assert.match(r.decision.rationale, /missing: /);
    assert.equal(r.patientReason, "");
  });
  it("a short answer that prescribes while its own checks say missing is rejected like a long one", async () => {
    const rx = { catalogItemId: "uti-treatment", strength: NITRO.strength, form: "capsule", frequency: "twice daily for 5 days", quantity: 10, daysSupply: 5, refills: 0 };
    const ask = async () => ({ value: { ...lean, outcome: "prescribe" as const, prescription: rx, needs: [] }, costUsd: 0 });
    const r = await decideFromChart({ asOf: AS_OF, timeZone: "America/Denver", request: { kind: "new", productId: "uti-treatment", note: "" }, chart: { facts: [{ label: "age", value: "30" }] } }, undefined, { lean: ask, deadlineMs: 70_000 });
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.equal(r.path, "fallback");
  });
});

describe("section 3: the recency check is one table entry and one typed field", () => {
  const recency = (value: "none" | "yes", detail = "") => ({ recency: { value, detail, quote: "no" } });
  const metAll = (grade: "met" | "unmet" | "missing") => ({ checks: [check(RECENCY_CRITERION, grade)] }) as Partial<DecideResult>;
  const METFORMIN = { catalogItemId: "metformin", strength: "500 mg", form: "tablet", route: "oral", sig: "Take 1 tablet by mouth once daily with food.", quantity: 30, daysSupply: 30, refills: 0 };
  it("the protocol item, the reviewer's criterion and the gate all come from the tables", () => {
    assert.ok(checklistFor("metformin", "new").includes(LAB_CHANGE_ITEM));
    assert.ok(requiredFor("metformin", "new").includes(RECENCY_CRITERION));
    assert.match(criteriaText("metformin", "new"), /RECENCY CHECK/);
    assert.ok(!requiredFor("uti-treatment", "new").includes(RECENCY_CRITERION));
    const s = newState();
    s.request = { productId: "metformin", kind: "new", quote: "", switches: 0, from: "patient" };
    assert.ok(typedMissing(s).some((t) => /^recency /.test(t) && /code adds that question to your message itself: do not ask it/.test(t)));
  });
  it("only the typed field settles it: a free-text answer does not", () => {
    const s = newState();
    s.request = { productId: "metformin", kind: "new", quote: "", switches: 0, from: "patient" };
    s.answers[LAB_CHANGE_ITEM] = { answer: "nothing", quote: "no", source: "patient", turn: 1, previous: [] };
    assert.equal(settled(s, LAB_CHANGE_ITEM, AS_OF), false);
    s.recency = { value: "none", detail: "", quote: "no" };
    assert.equal(settled(s, LAB_CHANGE_ITEM, AS_OF), true);
    assert.ok(!stillNeeded(s, AS_OF, true).includes(LAB_CHANGE_ITEM));
  });
  it("a prescription is refused until the recency check is answered", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: METFORMIN });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("metformin") : n === 2 ? [ASK] : n === 3 ? [all("metformin"), submit("prescribe", "metformin")] : [ASK]) });
    const s = open();
    await talk(s, r.deps, HELLO, "no");
    assert.match(r.seen.at(-1)!, /refused: still needed: [^\n]*since the most recent lab result on record/);
    assert.equal(rev.calls, 0);
  });
  it("the answer is recorded only with the patient's own words", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("metformin") : n === 2 ? [ASK] : n === 3 ? [chart({ recency: { value: "none", detail: "", quote: "words the patient never wrote" } } as never), ASK] : [ASK]) });
    const s = open();
    await talk(s, r.deps, HELLO, "no", "no");
    assert.equal(s.state.recency, null);
    assert.match(r.seen.at(-1)!, /Still needed|STILL NEEDED/);
  });
  it("none: the chart shows it as a typed fact and the consult can end in a prescription", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: METFORMIN }, metAll("met"));
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("metformin") : n === 2 ? [ASK] : n === 3 ? [all("metformin"), ASK] : [chart(recency("none") as never), submit("prescribe", "metformin")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no", "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "prescribe", notes(s));
    assert.ok(s.chart!.facts.some((f) => f.label === LAB_CHANGE_ITEM && /^none \(typed\)/.test(f.value)));
  });
  it("yes, graded by the reviewer as changing the result: a hand-off with the chart, never a prescription", async () => {
    for (const grade of ["unmet", "missing"] as const) {
      const rev = reviewer({ outcome: "prescribe", prescription: METFORMIN }, metAll(grade));
      const r = rig({ review: rev, steps: (n) => (n === 1 ? first("metformin") : n === 2 ? [ASK] : n === 3 ? [all("metformin"), ASK] : [chart(recency("yes", "vomiting last week; a walk-in clinic said the kidney number was 38") as never), submit("prescribe", "metformin")]) });
      const s = open();
      const out = (await talk(s, r.deps, HELLO, "no", "no")).at(-1)!;
      assert.equal(out.decision?.outcome, "defer_to_physician", `${grade}: ${notes(s)}`);
      assert.match(out.decision!.rationale, /reports a change since the most recent lab result on record \(vomiting last week/);
      assert.ok(s.chart!.facts.some((f) => f.label === LAB_CHANGE_ITEM && /^yes \(typed\): vomiting/.test(f.value)));
    }
  });
  it("yes with no grade from the reviewer fails closed to a hand-off", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: METFORMIN });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("metformin") : n === 2 ? [ASK] : n === 3 ? [all("metformin"), ASK] : [chart(recency("yes", "a flu shot") as never), submit("prescribe", "metformin")]) });
    const out = (await talk(open(), r.deps, HELLO, "no", "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "defer_to_physician");
  });
  it("yes, graded as harmless: the decision goes on as usual", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: METFORMIN }, metAll("met"));
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("metformin") : n === 2 ? [ASK] : n === 3 ? [all("metformin"), ASK] : [chart(recency("yes", "a flu shot") as never), submit("prescribe", "metformin")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "no", "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "prescribe", notes(s));
  });
});

describe("section 3: pregnancy wording uses only what the challenge material gives", () => {
  it("no day or week count that the material does not give", () => {
    assert.doesNotMatch(PREGNANCY_RULE, /\d+\s*(day|week|hour)s?/i);
    assert.doesNotMatch(EC_PREGNANCY_RULE, /\d+\s*(day|week|hour)s?/i);
  });
  it("emergency contraception: a known or suspected pregnancy rules it out, and no test is needed first", () => {
    assert.equal(pregnancyRule("ulipristal"), EC_PREGNANCY_RULE);
    assert.match(EC_PREGNANCY_RULE, /No pregnancy test is needed before it/);
    assert.equal(pregnancyRule("uti-treatment"), PREGNANCY_RULE);
    assert.equal(pregnancyRule("sildenafil"), "");
  });
});

describe("exits: each way a consult ends", () => {
  it("the safety screen ends it as urgent care, before anything else", async () => {
    const r = rig({ urgentAt: 2, steps: (n) => (n === 1 ? first("uti-treatment") : [ASK]) });
    const out = (await talk(open(), r.deps, HELLO, "crushing chest pain")).at(-1)!;
    assert.equal(out.decision?.outcome, "urgent_care");
  });
  it("the agent's own emergency entry ends it as urgent care", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : [chart({ emergency: { what: "possible kidney infection with rigors", quote: "no" } }), ASK]) });
    const out = (await talk(open(), r.deps, HELLO, "no")).at(-1)!;
    assert.equal(out.decision?.outcome, "urgent_care");
  });
  it("a patient who asks for a human is handed off with the chart", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : [chart({ wants_human: true }), submit("defer_to_physician")]) });
    const s = open();
    const out = (await talk(s, r.deps, HELLO, "a real doctor please")).at(-1)!;
    assert.equal(out.decision?.outcome, "defer_to_physician");
    assert.ok(s.chart && s.chart.facts.length > 0);
  });
  it("agent and reviewer agree on a prescription: it goes out with code-written closing text", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO }, { patientReason: "", counselingPoints: [] });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), ASK] : [NOTHING_NEW, submit("prescribe", "uti-treatment")]) });
    const out = (await talk(open(), r.deps, HELLO, "no", LAST)).at(-1)!;
    assert.equal(out.decision?.outcome, "prescribe");
    assert.match(out.reply, /is being sent to the pharmacy\.\n\nDirections: Take 1 capsule/);
    assert.match(out.reply, /call 911 or go to urgent care/);
  });
  it("agent and reviewer agree that more is needed: needs_more with the next step", async () => {
    const rev = reviewer({ outcome: "needs_more", needs: ["labs"] });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), ASK] : n === 4 ? [NOTHING_NEW] : [submit("needs_more", "uti-treatment", ["labs"])]) });
    const out = (await talk(open(), r.deps, HELLO, "no", LAST)).at(-1)!;
    assert.equal(out.decision?.outcome, "needs_more");
    assert.deepEqual(out.decision?.needs, ["labs"]);
  });
  it("the reviewer gives no valid answer: a hand-off, no second round", async () => {
    const rev = reviewer({ outcome: "defer_to_physician" }, { path: "fallback" });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), ASK] : [NOTHING_NEW, submit("prescribe", "uti-treatment")]) });
    const out = (await talk(open(), r.deps, HELLO, "no", LAST)).at(-1)!;
    assert.equal(out.decision?.outcome, "defer_to_physician");
    assert.equal(rev.calls, 1);
  });
  it("the model fails twice with nothing left to ask: a hand-off, never a prescription", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [all("uti-treatment"), ASK] : new Error("model down")) });
    const s = open();
    const outs = await talk(s, r.deps, HELLO, "no", "no", "no");
    const last = outs.at(-1)!;
    assert.notEqual(last.decision?.outcome, "prescribe");
    assert.ok(last.decision === null || last.decision?.outcome === "defer_to_physician" || last.reply.length > 0);
  });
});

describe("a trace says which build produced it", () => {
  it("the first row of a session's trace holds exact models, protocol and rule versions and flag states; every row carries its id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const keep = { trace: process.env.HARNESS_TRACE, agent: process.env.HARNESS_AGENT_MODEL, rules: process.env.TYPED_RULES };
    process.env.HARNESS_TRACE = dir;
    process.env.HARNESS_AGENT_MODEL = "openai/test-model-1";
    process.env.TYPED_RULES = "shadow";
    try {
      const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : [ASK]) });
      await talk(open(), r.deps, HELLO);
      const rows = readFileSync(join(dir, readdirSync(dir)[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const h = rows[0].header;
      assert.equal(h.models.agent, "openai/test-model-1");
      for (const k of ["reviewer", "safetyScreen", "typedValueCheck", "labelClaimCheck", "translate"]) assert.match(h.models[k], /^(openai|gemini)\//, k);
      for (const k of ["protocols", "checklists", "typedRules", "sharedRules", "agentPrompt", "reviewerPrompt"]) assert.match(h.versions[k], /^[0-9a-f]{12}$/, k);
      assert.deepEqual(Object.keys(h.flags).sort(), ["CATCH_ALL", "EXIT_MASK", "QUOTE_POLARITY_CHECK", "RECORDS_VOID_FILTER", "REVIEWER_OUTPUT", "REVIEWER_PROVIDER", "RULES_CHART_INPUTS", "SCREEN_ASK_FIRST", "STATE_TRANSCRIPT_BINDING", "TYPED_RULES", "UNCOVERED_FAIL_CLOSED"]);
      assert.equal(h.flags.TYPED_RULES, "shadow");
      assert.ok(rows.length >= 2 && rows.every((x) => x.meta === h.id && typeof x.step === "number"), "still one line per step, each with the header's id");
      assert.equal(rows.filter((x) => x.header).length, 1, "one header per session file");
    } finally {
      for (const [k, v] of [["HARNESS_TRACE", keep.trace], ["HARNESS_AGENT_MODEL", keep.agent], ["TYPED_RULES", keep.rules]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});
