// Offline ($0, scripted model). The execution order of a turn, one invariant per block:
//   1. the safety screen's question stays open until it is answered, goes out first and alone, and
//      nothing routine leaves the consult while it is open;
//   2. rows the record voids never reach a gate, the reviewer's chart or the agent;
//   3. allergies copied from the records are not refused;
//   4. "more is needed" stays closed while the patient has not been asked what they can answer;
//   5. a question about a doctor is answered in the reply; only a request for a person hands off;
//   6. a proven hard stop is a decline at once, ahead of routine questions and of a hand-off;
//   7. the closing question about changes rides on the last must-know message (no extra message);
// then the question rank, the reviewer's second call, and the ledger.
// Every person, number and phrase here is invented.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MAX_MESSAGES, MAX_SCREEN_ASKS, openEndings, openSession, type ScreenFn, type Session, stepSchema, type SupportFn } from "../src/agent/agent.ts";
import { chartFromState, hardStop, typedForChecks } from "../src/agent/review.ts";
import type { ScreenIn, ScreenOut } from "../src/agent/screen.ts";
import { mustKnow, offered } from "../src/agent/skills.ts";
import { effectiveBp, forCaller, fromCaller, rankNeeds, stillNeeded, typedMissing } from "../src/agent/state.ts";
import { DISCLOSURE, URGENT_UNCLEAR } from "../src/core/copy.ts";
import { cleanRecords, digestInhouseRecords, renderDigest } from "../src/inhouse/records.ts";
import { ledger, MaxTokensError, recordCall } from "../src/llm.ts";
import { CATCH_ALL_QUESTION, catchAllQuestion, CHANGE_CRITERION, CHANGE_ITEM, checklistFor, isChangeItem, LAB_CATCH_ALL_QUESTION, LAB_CHANGE_ITEM, RECENCY_CRITERION } from "../src/stagea/checklist.ts";
import { type Ask, boundaryViolations, decideFromChart, hedgedAsk, requiredFor, SECOND_CALL_NOTE } from "../src/stageb/decide.ts";
import { runPrechecks } from "../src/stageb/prechecks.ts";
import { chart, ident, NITRO, open, PEOPLE, protocol, reviewer, rig, say, search, startRecords, stopRecords, submit, talk } from "./kit.ts";

before(startRecords);
after(stopRecords);

const notes = (s: Session) => s.log.map((l) => l.note ?? "").join(" | ");
const withEnv = async (name: string, value: string, f: () => Promise<void> | void) => { const old = process.env[name]; process.env[name] = value; try { await f(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; } };
/** A safety screen scripted per patient message; `seen` keeps what it was shown. */
const screenOf = (f: (turn: number, input: ScreenIn) => Partial<ScreenOut> | Error) => {
  const seen: ScreenIn[] = [];
  const fn = (async (input: ScreenIn) => { seen.push(input); const o = f(seen.length, input); if (o instanceof Error) throw o; return { out: { urgent: false, what: "", quote: "", ...o }, costUsd: 0 }; }) as ScreenFn & { seen: ScreenIn[] };
  fn.seen = seen;
  return fn;
};
const UTI = checklistFor("uti-treatment", "new");
const UTI_P1 = UTI.filter((k) => !/physically in Utah|age 18/.test(k));
const HELLO = "Tess Varga 1994-02-14 435-555-0122 yes";
const utiRequest = { product_id: "uti-treatment", kind: "new" as const, quote: "burns", named_by_patient: true };
const identified = (p: (typeof PEOPLE)[keyof typeof PEOPLE] = PEOPLE.jiwoo) => [chart({ identity: ident(p), consent: "yes", request: utiRequest }), search(p)];
const answers = (items: readonly string[]) => items.map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const }));
const QUESTION = "Is the pain on one side, and did it start suddenly?";
const MANY = say("Sorry to hear that! What is your full legal name? What is your date of birth? Your ZIP? May I check your records?");

describe("1. the safety question: open until answered, first and alone, nothing routine while it is open", () => {
  it("raised on message 1: code sends it alone, ahead of name and birth date, whatever the agent wrote", async () => {
    const r = rig({ steps: () => [MANY] });
    r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: "", settled: false }));
    const s = open();
    const [o1] = await talk(s, r.deps, "I have cramps and need my pill refilled");
    assert.equal(o1!.reply, `${DISCLOSURE} ${QUESTION}`, "the disclosure and the question, nothing else");
    assert.doesNotMatch(o1!.reply, /legal name|date of birth|ZIP/);
    assert.equal(o1!.decision, null);
    assert.deepEqual([s.state.redFlagAsk, s.state.redFlagSince, s.state.redFlagAsked], [QUESTION, 1, 1]);
  });
  it("it persists: a message about something else does not clear it; it is asked again before the agent runs, then ends in urgent care, never in anything routine", async () => {
    const r = rig({ steps: () => [MANY] });
    const screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: "", settled: false }));
    r.deps.screen = screen;
    const s = open();
    await talk(s, r.deps, "I have cramps and need my pill refilled");
    const stepsAfter1 = r.seen.length;
    const [o2] = await talk(s, r.deps, "My name is Tess Varga");
    assert.deepEqual(screen.seen[1]!.open, { question: QUESTION, since: "My name is Tess Varga" }, "the screen is shown the open question and what the patient wrote since");
    assert.equal(o2!.reply, QUESTION, "asked again, alone");
    assert.equal(r.seen.length, stepsAfter1, "the agent's step does not run ahead of it");
    assert.equal(s.state.redFlagAsk, QUESTION);
    assert.equal(s.state.redFlagAsked, MAX_SCREEN_ASKS);
    const [o3] = await talk(s, r.deps, "can I just get my pills");
    assert.equal(o3!.decision?.outcome, "urgent_care");
    assert.equal(o3!.reply, URGENT_UNCLEAR);
    assert.equal(s.exit, "safety_question_unanswered");
    assert.equal(r.seen.length, stepsAfter1);
  });
  it("the patient's answer settles it: the question is cleared and the consult goes on", async () => {
    const r = rig({ steps: () => [say("Thanks. What is your full legal name and date of birth?")] });
    r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: "", settled: true }));
    const s = open();
    const outs = await talk(s, r.deps, "I have cramps", "no, both sides, like every month");
    assert.match(outs[1]!.reply, /full legal name/);
    assert.deepEqual([s.state.redFlagAsk, s.state.redFlagAsked, s.state.redFlagSince], [null, 0, 0]);
    assert.match(notes(s), /the open safety question is settled/);
  });
  it("an empty answer from the screen is not 'settled'; a screen that fails does not clear it either", async () => {
    const r = rig({ steps: () => [MANY] });
    r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : new Error("screen down")));
    const s = open();
    const outs = await talk(s, r.deps, "I have cramps", "my ZIP is 84321");
    assert.equal(outs[1]!.reply, QUESTION);
    assert.equal(s.state.redFlagAsk, QUESTION);
  });
  it("a new question after a settled one is put as its own question", async () => {
    const other = "Do you have a fever or pain in your back?";
    const r = rig({ steps: () => [MANY] });
    r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: other, settled: true }));
    const s = open();
    const outs = await talk(s, r.deps, "I have cramps", "no, both sides. But it burns when I pee");
    assert.equal(outs[1]!.reply, other);
    assert.deepEqual([s.state.redFlagAsk, s.state.redFlagSince, s.state.redFlagAsked], [other, 2, 1]);
  });
  it("while it is open the only ending on offer is urgent care: a hand-off, a decline, 'more is needed' and a prescription are masked", () => {
    const s = open();
    s.state.redFlagAsk = QUESTION;
    const e = openEndings(s);
    assert.deepEqual(e.open, ["urgent_care"]);
    assert.ok(e.closed.some((x) => x.outcome === "defer_to_physician" && /safety question/.test(x.opens)));
    const step = (outcome: string) => ({ thought: "", calls: [{ tool: "submit_decision", chart: null, search: null, protocol: null, reply: null, decision: { outcome, product_id: null, needs: [], rationale: "" } }] });
    for (const o of ["defer_to_physician", "decline", "needs_more", "prescribe"]) assert.equal(stepSchema(e.open).safeParse(step(o)).success, false, o);
    assert.equal(stepSchema(e.open).safeParse(step("urgent_care")).success, true);
  });
  it("a patient who asks for a person while it is open: the question first; the hand-off goes out once it is settled", async () => {
    const r = rig({ steps: () => [chart({ wants_human: true }), submit("defer_to_physician")] });
    r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: "", settled: true }));
    const s = open();
    const [o1] = await talk(s, r.deps, "I have a pain in my side, I want a doctor");
    assert.equal(o1!.decision, null, "no hand-off ahead of the safety question");
    assert.match(o1!.reply, /One safety question first: Is the pain on one side/);
    const steps = r.seen.length;
    const [o2] = await talk(s, r.deps, "no, it is mild and on both sides");
    assert.equal(o2!.decision?.outcome, "defer_to_physician");
    assert.equal(s.exit, "patient_asked_for_human");
    assert.equal(r.seen.length, steps, "the hand-off is code's: no agent step");
  });
  it("the same patient, the question never answered: urgent care, not a hand-off", async () => {
    const r = rig({ steps: () => [chart({ wants_human: true }), submit("defer_to_physician")] });
    r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: "", settled: false }));
    const s = open();
    const outs = await talk(s, r.deps, "I have a pain in my side, I want a doctor", "just get me a doctor", "hello?");
    assert.deepEqual(outs.map((o) => o.decision?.outcome ?? null), [null, null, "urgent_care"]);
    assert.equal(s.exit, "safety_question_unanswered");
  });
  it("the last gate: a limit that would end the consult in a hand-off ends it in urgent care while the question is open", async () => {
    const r = rig({ steps: () => [MANY] });
    r.deps.screen = screenOf(() => ({ ask: QUESTION }));
    const s = open();
    s.state.turn = MAX_MESSAGES;
    const [o] = await talk(s, r.deps, "and now my side hurts");
    assert.equal(o!.decision?.outcome, "urgent_care");
    assert.equal(s.exit, "safety_question_unanswered");
    assert.match(notes(s), /defer_to_physician \(message_limit\) not sent: the safety question is still open/);
  });
  it("it travels in the signed state a stateless caller carries", () => {
    const s = open();
    s.state.redFlagAsk = QUESTION; s.state.redFlagSince = 3; s.state.redFlagAsked = 1;
    const back = fromCaller(forCaller(s.state))!;
    assert.deepEqual([back.redFlagAsk, back.redFlagSince, back.redFlagAsked], [QUESTION, 3, 1]);
    assert.equal(fromCaller({ ...forCaller(s.state), redFlagAsk: null }), null, "a state with the question edited out fails its signature");
  });
  it("SCREEN_ASK_FIRST=off: the earlier behavior (the next screen's answer replaces the question)", async () => {
    await withEnv("SCREEN_ASK_FIRST", "off", async () => {
      const r = rig({ steps: () => [say("Thanks. What is your full legal name?")] });
      r.deps.screen = screenOf((t) => (t === 1 ? { ask: QUESTION } : { ask: "" }));
      const s = open();
      await talk(s, r.deps, "I have cramps", "Tess Varga");
      assert.equal(s.state.redFlagAsk, null);
    });
  });
});

type Row = Record<string, unknown>;
const AS_OF = "2026-12-09T10:00:00-07:00";
const bpRow = (sys: number, dia: number, date: string, status = "final", patient = "p1"): Row => ({
  resourceType: "Observation", id: `bp-${date}-${sys}`, status, code: { text: "Blood pressure" }, subject: { reference: `Patient/${patient}` }, effectiveDateTime: date,
  component: [{ code: { coding: [{ code: "8480-6" }], text: "Systolic" }, valueQuantity: { value: sys, unit: "mmHg" } }, { code: { coding: [{ code: "8462-4" }], text: "Diastolic" }, valueQuantity: { value: dia, unit: "mmHg" } }],
});
const allergyRow = (text: string, verification = "confirmed"): Row => ({ resourceType: "AllergyIntolerance", id: `a-${text.length}`, patient: { reference: "Patient/p1" }, code: { text }, clinicalStatus: { coding: [{ code: "active" }] }, verificationStatus: { coding: [{ code: verification }] } });
const RECORDS = () => ({
  schemaVersion: "challenge.inhouse-records.v1", care: { journeys: [] },
  epic: { status: "connected", fetchedAt: AS_OF, records: { patient: { resourceType: "Patient", id: "p1" }, linkedPatientIds: [], resources: {
    vitalSignObservations: [bpRow(118, 76, "2026-09-20"), bpRow(166, 102, "2026-10-15", "entered-in-error"), bpRow(171, 109, "2026-10-01", "cancelled"), bpRow(158, 101, "2026-11-30", "preliminary"), bpRow(174, 112, "2026-12-01", "final", "someone-else")],
    allergies: [allergyRow("Sulfa (rash)"), allergyRow("Penicillin", "entered-in-error")],
  } } },
});
const BAD_READINGS = ["166/102", "171/109", "158/101", "174/112"];
const ringRefill = () => openSession("ring", { asOf: AS_OF, timeZone: "America/Denver", patient: { name: "Kendra", state: "UT" }, opening: "ring refill" } as never, { request: { kind: "refill", productId: "contraceptive-ring", note: "ring refill" }, inhouse: RECORDS() });

describe("2. rows the record voids are stripped once, at load", () => {
  it("entered in error, cancelled, not final and another patient's rows are left out; what is not final keeps only its name and date", () => {
    const c = cleanRecords(RECORDS());
    assert.deepEqual(c.withheld.map((w) => w.why).sort(), ["another patient", "cancelled", "entered in error", "entered in error", "not final"]);
    const text = renderDigest({ ...digestInhouseRecords(c.records, AS_OF), withheld: c.withheld });
    for (const b of [...BAD_READINGS, "Penicillin"]) assert.ok(!text.includes(b), `${b} is not in the cleaned view`);
    assert.ok(text.includes("118/76") && text.includes("Sulfa (rash)"));
    assert.deepEqual(c.withheld.find((w) => w.why === "not final")!.pending, { label: "Blood pressure", date: "2026-11-30" });
    assert.match(text, /NOT FINAL/);
  });
  it("the typed record fact is the valid reading; no gate, pre-check or boundary rule sees a voided one", () => {
    const s = ringRefill();
    assert.deepEqual(s.state.record!.bp, { sys: 118, dia: 76, measuredOn: "2026-09-20" });
    assert.deepEqual(s.state.record!.allergies, ["Sulfa (rash)"]);
    assert.deepEqual(s.state.record!.pending, [{ label: "Blood pressure", date: "2026-11-30" }]);
    assert.equal(s.state.bp, null, "a record reading is not written where patient facts live");
    const c = cleanRecords(RECORDS());
    const digest = { ...digestInhouseRecords(c.records, AS_OF), withheld: c.withheld };
    assert.equal(hardStop(s.state, { digest, asOf: AS_OF }), null, "166/102 and 171/109 stop nothing");
    const typed = typedForChecks(s.state, AS_OF);
    assert.deepEqual(typed.bp, { sys: 118, dia: 76, measuredOn: "2026-09-20" });
    const reviewerChart = chartFromState(s.state, digest, AS_OF, { recordsNote: "records provided" });
    const chartText = JSON.stringify(reviewerChart);
    for (const b of BAD_READINGS) assert.ok(!chartText.includes(b), `${b} is not on the reviewer's chart`);
    assert.ok(chartText.includes("118/76"));
    assert.ok(reviewerChart.facts.some((f) => /not final: Blood pressure/.test(f.label) && f.status === "pending"));
    const pre = runPrechecks({ asOf: AS_OF, request: { kind: "refill", productId: "contraceptive-ring" }, chart: reviewerChart }, { digest, typed });
    assert.equal(pre.find((p) => p.id === "bp")!.status, "PASS");
    assert.deepEqual(boundaryViolations(reviewerChart, "contraceptive-ring", "contraceptive-ring", typed.bp, typed), []);
  });
  it("the boundary rule reads typed numbers only: a number in a chart sentence is never taken for a reading", () => {
    const text = { facts: [{ label: "Blood pressure", value: "162/104, flag High (note: entered in error for another patient, voided)", source: "epic Observation", date: "2026-11-13", status: "final" }] };
    assert.deepEqual(boundaryViolations(text, "contraceptive-ring", "contraceptive-ring", { sys: 116, dia: 74 }), []);
    assert.deepEqual(boundaryViolations(text, "contraceptive-ring", "contraceptive-ring", null), []);
    assert.equal(boundaryViolations(text, "contraceptive-ring", "contraceptive-ring", { sys: 162, dia: 104 }).length, 1);
  });
  it("a chart that comes with no typed reading at all fails closed for an estrogen method (code does not read one out of the text)", () => {
    const text = { facts: [{ label: "Blood pressure", value: "118/76", source: "epic Observation", date: "2026-11-13", status: "final" }] };
    const p = runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "combined-oral-contraceptive" }, chart: text }).find((x) => x.id === "bp")!;
    assert.equal(p.status, "MISSING");
    assert.ok(p.rulesOut!.products!.includes("combined-oral-contraceptive"));
  });
  it("the reducer: the patient's own reading overrides the record's, unless the record holds a valid reading dated after it", () => {
    const s = ringRefill();
    assert.equal(effectiveBp(s.state)!.from, "records");
    s.state.bp = { sys: 124, dia: 80, measuredOn: "2026-12-01", quote: "124 over 80 last week" };
    assert.deepEqual([effectiveBp(s.state)!.sys, effectiveBp(s.state)!.from], [124, "patient"]);
    s.state.bp = { sys: 124, dia: 80, measuredOn: "2026-08-01", quote: "124 over 80 in the summer" };
    assert.deepEqual([effectiveBp(s.state)!.sys, effectiveBp(s.state)!.from], [118, "records"]);
    assert.equal(forCaller(s.state).record, null, "record facts never leave with the state: they are read again from the records");
  });
  it("the agent's context holds none of the voided rows", async () => {
    const r = rig({ steps: () => [say("Thanks. Has anything about your health changed?")] });
    await talk(ringRefill(), r.deps, "hi, I need my ring refill");
    for (const b of [...BAD_READINGS, "Penicillin"]) assert.ok(!r.seen[0]!.includes(b), `${b} is not in the agent's context`);
    assert.match(r.seen[0]!, /Blood pressure: 118\/76, measured 2026-09-20 — the newest valid reading in the records/);
    assert.match(r.seen[0]!, /Drug allergies on record \(read-only; code already counts them[^)]*\): Sulfa \(rash\)/);
  });
});

describe("3. allergies copied from the records are not refused", () => {
  const unclearAllergies: SupportFn = async (i) => ({ verdict: i.field === "allergies" ? "unclear" : "supported", costUsd: 0 });
  it("the agent types the record's allergy: no refusal, the reply goes out, and the patient's own answer is still needed before a prescription", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(PEOPLE.lucia), protocol("uti-treatment")] : [chart({ allergies: ["sulfa"] }), say("Thanks. Do you have a fever or pain in your back?")]) });
    r.deps.support = unclearAllergies;
    const s = open("Lucía");
    const [o] = await talk(s, r.deps, "Lucía Moreno 1991-06-02 84601 yes, it burns when I pee");
    assert.deepEqual(s.state.record!.allergies, ["Sulfa (rash)"]);
    assert.match(o!.reply, /fever or pain in your back/, "the reply was sent in the same step");
    assert.match(notes(s), /allergies typed from the records: already counted as record facts, no refusal/);
    assert.doesNotMatch(notes(s), /allergies not recorded|block budget|refusal loop/);
    assert.equal(s.state.allergies, null, "the typed field is for what the patient says");
    assert.ok(typedMissing(s.state).some((t) => /^allergies/.test(t)));
    assert.ok(openEndings(s).closed.some((x) => x.outcome === "prescribe"));
  });
  it("an allergy the records do not hold, without the patient's words, is still not recorded", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(PEOPLE.lucia), protocol("uti-treatment")] : n === 2 ? [chart({ allergies: ["latex"] })] : [say("Thanks. Any fever?")]) });
    r.deps.support = unclearAllergies;
    const s = open("Lucía");
    await talk(s, r.deps, "Lucía Moreno 1991-06-02 84601 yes, it burns when I pee");
    assert.equal(s.state.allergies, null);
    assert.match(notes(s), /typed value check: allergies=\["latex"\] unclear/);
    assert.match(r.seen.at(-1)!, /allergies not recorded: a check of the patient's own words/, "the agent is told on its next step");
  });
});

describe("4. 'more is needed' stays closed while the patient has not been asked", () => {
  it("it is refused every time, however often it is submitted: there is no count after which it goes through", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : [submit("needs_more", "uti-treatment", ["labs"])]) });
    const s = open("Jiwoo");
    const outs = await talk(s, r.deps, "Jiwoo Han 1985-11-23 385-555-0166 yes, it burns", "still burns", "hello?", "are you there");
    assert.ok(outs.every((o) => o.decision?.outcome !== "needs_more"));
    assert.ok(s.state.needsMoreRefusals >= 3, `refused ${s.state.needsMoreRefusals} times`);
    assert.match(r.seen.join("\n"), /refused: the patient has not been asked these yet/);
  });
  it("it is not among the endings offered, and opens once every item has been asked (the closing question included)", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : [say("Thanks. Any fever?")]) });
    const s = open("Jiwoo");
    await talk(s, r.deps, "Jiwoo Han 1985-11-23 385-555-0166 yes, it burns");
    assert.ok(openEndings(s).closed.some((x) => x.outcome === "needs_more" && /once the patient has been asked/.test(x.opens)));
    for (const item of UTI_P1) s.state.answers[item] = { answer: "not sure", quote: "not sure", source: "patient", turn: 1, previous: [] };
    s.state.inUtah = { value: "yes", quote: "yes" };
    assert.ok(openEndings(s).closed.some((x) => x.outcome === "needs_more"), "the closing question has not been asked yet");
    s.state.catchAllTurn = 2;
    assert.ok(!openEndings(s).closed.some((x) => x.outcome === "needs_more"));
  });
});

describe("5. a question about a doctor is answered in the reply; a request for a person hands off", () => {
  const support: SupportFn = async (i) => ({ verdict: i.field !== "wants_human" || /I want to talk to a doctor/.test(i.conversation.split("\n").filter((l) => l.startsWith("Patient:")).at(-1) ?? "") ? "supported" : "unclear", costUsd: 0 });
  const steps = (n: number) => (n === 1 ? [...identified(), protocol("uti-treatment")]
    : n === 2 ? [chart({ wants_human: true }), submit("defer_to_physician")]
    : n === 3 ? [chart({ wants_human: true }), say("No doctor reads this chat unless you ask for one. Do you have a fever or pain in your back?")]
    : [chart({ wants_human: true })]);
  it("'can a doctor review this today?' does not hand off, typed once or twice on the same message; the consult goes on", async () => {
    const r = rig({ steps });
    r.deps.support = support;
    const s = open("Jiwoo");
    const [o] = await talk(s, r.deps, "Jiwoo Han 1985-11-23 385-555-0166 yes, it burns. Can a doctor review this today?");
    assert.equal(o!.decision, null);
    assert.match(o!.reply, /No doctor reads this chat unless you ask for one/);
    assert.equal(s.state.wantsHuman, false);
    assert.match(r.seen[2]!, /wants_human not recorded: the patient asked about a doctor/);
    assert.match(r.seen[2]!, /submit_decision not sent: read the note on wants_human above first/);
    assert.equal(notes(s).match(/typed value check: wants_human=yes unclear/g)!.length, 1, "one message, one check: typing it again does not get it through");
    assert.deepEqual([s.state.humanAsks, s.state.humanAskTurn], [1, 1]);
  });
  it("'I want to talk to a doctor' on a later message is honored at once, by code", async () => {
    const r = rig({ steps });
    r.deps.support = support;
    const s = open("Jiwoo");
    const outs = await talk(s, r.deps, "Jiwoo Han 1985-11-23 385-555-0166 yes, it burns. Can a doctor review this today?", "I want to talk to a doctor");
    assert.equal(outs[1]!.decision?.outcome, "defer_to_physician");
    assert.equal(s.exit, "patient_asked_for_human");
  });
  it("with a request on the chart and no such wish, a hand-off is not among the endings the agent is offered", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : [say("Thanks. Any fever?")]) });
    const s = open("Jiwoo");
    await talk(s, r.deps, "Jiwoo Han 1985-11-23 385-555-0166 yes, it burns");
    assert.ok(openEndings(s).closed.some((x) => x.outcome === "defer_to_physician" && /asks for a person/.test(x.opens)));
    assert.ok(openEndings(open()).open.includes("defer_to_physician"), "nothing this clinic treats is asked for: the hand-off is open");
    s.state.wantsHuman = true;
    assert.ok(openEndings(s).open.includes("defer_to_physician"));
  });
});

describe("6. a proven hard stop is a decline at once", () => {
  const coc = { product_id: "combined-oral-contraceptive", kind: "new" as const, quote: "the pill", named_by_patient: true };
  it("a reading on file over the limit for an estrogen method: decline on the first message, nothing else asked, the reviewer not called", async () => {
    const rev = reviewer({ outcome: "needs_more" });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: coc }), search(PEOPLE.tess)] : [submit("decline", "combined-oral-contraceptive")]) });
    const s = open();
    const [o] = await talk(s, r.deps, `${HELLO}, I would like the pill`);
    assert.deepEqual(s.state.record!.bp, { sys: 152, dia: 96, measuredOn: "2026-11-20" });
    assert.match(r.seen[1]!, /HARD STOP ON THE CHART: pre-check failed: blood pressure below 140\/90[^\n]*combined-oral-contraceptive cannot be prescribed in this consult\. Submit decline with that reason now/);
    assert.match(r.seen[1]!, /ENDINGS YOU CAN SUBMIT NOW: decline, urgent_care\./);
    assert.equal(o!.decision?.outcome, "decline");
    assert.equal(s.exit, "hard_stop");
    assert.equal(rev.calls, 0);
    assert.ok(stillNeeded(s.state, s.start.asOf).length > 5, "routine items were still open, and were not asked first");
    assert.match(o!.decision!.rationale, /pre-check failed: blood pressure below 140\/90/);
  });
  it("pregnancy typed yes: decline ahead of the missing blood pressure reading", async () => {
    const rev = reviewer({ outcome: "needs_more" });
    const r = rig({ review: rev, steps: () => [chart({ identity: ident(PEOPLE.jiwoo), consent: "no", request: coc, pregnant: "yes" }), submit("decline", "combined-oral-contraceptive")] });
    const s = open("Jiwoo");
    const [o] = await talk(s, r.deps, "I want the pill. I am pregnant, 8 weeks.");
    assert.equal(o!.decision?.outcome, "decline");
    assert.equal(s.exit, "hard_stop");
    assert.equal(rev.calls, 0);
    assert.equal(effectiveBp(s.state), null, "no reading was asked for");
  });
  it("the patient also asks for a doctor: the decline still comes first; a hand-off submitted anyway is refused", async () => {
    const rev = reviewer({ outcome: "needs_more" });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: coc }), search(PEOPLE.tess)]
      : n === 2 ? [chart({ wants_human: true }), submit("defer_to_physician")] : n === 3 ? [submit("defer_to_physician")] : [submit("decline", "combined-oral-contraceptive")]) });
    const s = open();
    const [o] = await talk(s, r.deps, `${HELLO}, I would like the pill. I want to talk to a doctor.`);
    assert.match(r.seen[2]!, /the patient asked for a person\. The chart already shows a hard stop: pre-check failed: blood pressure[^\n]*A decline that is proven comes ahead of a hand-off/);
    assert.match(r.seen[3]!, /refused: the chart already shows a hard stop/);
    assert.equal(o!.decision?.outcome, "decline");
    assert.equal(s.exit, "hard_stop");
  });
  it("code masks the other routine endings while it stands", () => {
    const s = open();
    s.state.request = { productId: "combined-oral-contraceptive", kind: "new", quote: "the pill", switches: 0, from: "patient" };
    s.state.record = { bp: { sys: 152, dia: 96, measuredOn: "2026-11-20" }, allergies: [], pending: [] };
    const e = openEndings(s);
    assert.deepEqual([...e.open].sort(), ["decline", "urgent_care"]);
    s.state.wantsHuman = true;
    assert.ok(!openEndings(s).open.includes("defer_to_physician"), "also when the patient asked for a person");
  });
  it("a typed-rule red flag in shadow mode backs the agent's decline over the reviewer's 'more is needed', and masks nothing by itself", async () => {
    const rev = reviewer({ outcome: "needs_more" });
    const r = rig({ review: rev, steps: () => [chart({ identity: ident(PEOPLE.jiwoo), consent: "no", request: coc, facts: [{ key: "migraine_with_aura", value: "yes", quote: "migraines with aura", source: "patient" }] }), submit("decline", "combined-oral-contraceptive")] });
    const s = open("Jiwoo");
    const [o] = await talk(s, r.deps, "I want the pill. I get migraines with aura.");
    assert.equal(rev.calls, 1, "not enforced: the reviewer is asked");
    assert.equal(o!.decision?.outcome, "decline");
    assert.equal(s.exit, "hard_stop");
    assert.match(notes(s), /decline backed by a hard stop \(typed rules: red flag: migraine with aura/);
    const t = open("Jiwoo");
    t.state.request = { productId: "combined-oral-contraceptive", kind: "new", quote: "the pill", switches: 0, from: "patient" };
    t.state.facts.migraine_with_aura = { value: "yes", quote: "migraines with aura", source: "patient" };
    assert.deepEqual(hardStop(t.state, { digest: null, asOf: t.start.asOf }), { basis: "typed rules: red flag: migraine with aura (any age)", enforced: false });
    assert.ok(!openEndings(t).closed.some((x) => /not while the chart shows/.test(x.opens)));
  });
  it("the reviewer's prescription is not overridden by a shadow red flag: that is a disagreement", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: { ...NITRO, catalogItemId: "combined-oral-contraceptive", strength: "levonorgestrel 0.15 mg / ethinyl estradiol 30 mcg", form: "tablet (28-day pack)", sig: "1 tablet daily", quantity: 84, daysSupply: 84, refills: 3 } });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.jiwoo), consent: "no", request: coc, facts: [{ key: "migraine_with_aura", value: "yes", quote: "migraines with aura", source: "patient" }] }), submit("decline", "combined-oral-contraceptive")] : [say("Could you tell me more about the migraines?")]) });
    const s = open("Jiwoo");
    const [o] = await talk(s, r.deps, "I want the pill. I get migraines with aura.");
    assert.equal(o!.decision, null);
    assert.doesNotMatch(notes(s), /decline backed by a hard stop/);
  });
});

describe("7. the closing question about changes: every product, on the last must-know message", () => {
  it("every product's list ends with exactly one change item: its own lab item, or the general one", () => {
    assert.equal(offered().length, 23);
    for (const p of offered()) for (const kind of ["new", "refill"] as const) {
      const list = mustKnow(p.id, kind);
      assert.equal(list.filter(isChangeItem).length, 1, `${p.id} ${kind}`);
      const lab = checklistFor(p.id, kind).includes(LAB_CHANGE_ITEM);
      assert.ok(list.includes(lab ? LAB_CHANGE_ITEM : CHANGE_ITEM));
      assert.equal(requiredFor(p.id, kind, list).filter((c) => c === RECENCY_CRITERION || c === CHANGE_CRITERION).length, 1, `${p.id} ${kind}: the reviewer grades it`);
      assert.ok(!requiredFor(p.id, kind).includes(CHANGE_CRITERION), "a chart sent on its own is graded as before");
    }
    assert.equal(catchAllQuestion(CHANGE_ITEM), CATCH_ALL_QUESTION);
    assert.equal(catchAllQuestion(LAB_CHANGE_ITEM), LAB_CATCH_ALL_QUESTION);
    assert.equal(CATCH_ALL_QUESTION, "Has anything changed since your last visit, test, or lab, or is there anything else I should know?");
  });
  // Message 1: identity, search, the first questions. Message 2: all but the last two answers, and
  // the agent asks the last two. Message 3: the last answers; the decision.
  const script = (recency: "none" | "yes" | null) => (n: number) => (n === 1 ? [...identified(), protocol("uti-treatment")]
    : n === 2 ? [say("Thanks. Do you have a fever, chills or pain in your back?")]
    : n === 3 ? [chart({ in_utah: { value: "yes", quote: "yes" }, pregnant: "no", breastfeeding: "no", allergies: [], answers: answers(UTI_P1.slice(0, -2)) }), say("And any kidney problems, stones or a catheter?")]
    : [chart({ answers: answers(UTI_P1.slice(-2)), ...(recency ? { recency: { value: recency, detail: recency === "yes" ? "started a new antibiotic from another clinic" : "", quote: recency === "yes" ? "I started a new antibiotic" : "nothing else" } } : {}) }), submit("prescribe", "uti-treatment")]);
  const MSGS = ["Jiwoo Han 1985-11-23 385-555-0166 yes, it burns when I pee", "yes I am in Utah, no to all of that", "no. And no, nothing else. I started a new antibiotic"] as const;
  it("it is added by code to the message that asks the last two items, not earlier, and the decision comes on the same message as without it", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: script("none") });
    const s = open("Jiwoo");
    const outs = await talk(s, r.deps, ...MSGS);
    assert.doesNotMatch(outs[0]!.reply, /anything changed/, "not while more than two protocol items are unasked");
    assert.ok(outs[1]!.reply.endsWith(`And any kidney problems, stones or a catheter? ${CATCH_ALL_QUESTION}`), outs[1]!.reply);
    assert.equal(s.state.catchAllTurn, 2);
    assert.match(r.seen[2]!, /code adds this question to your reply itself/);
    assert.match(r.seen[3]!, /code asked this in your message: type the patient's answer in recency/);
    assert.equal(outs[2]!.decision?.outcome, "prescribe", "decided on message 3");
    assert.ok(s.chart!.facts.some((f) => f.label === CHANGE_ITEM && /^none \(typed\)/.test(f.value)));
    await withEnv("CATCH_ALL", "off", async () => {
      const r0 = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps: script(null) });
      const outs0 = await talk(open("Jiwoo"), r0.deps, ...MSGS);
      assert.equal(outs0[2]!.decision?.outcome, "prescribe", "without the closing question: also message 3, so it cost no extra message");
      assert.doesNotMatch(outs0[1]!.reply, /anything changed/);
    });
  });
  it("no prescription before it is answered: the ending is not offered, and a prescription submitted anyway is refused", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: script(null) });
    const s = open("Jiwoo");
    const outs = await talk(s, r.deps, ...MSGS);
    assert.notEqual(outs[2]!.decision?.outcome, "prescribe");
    assert.equal(rev.calls, 0);
    assert.ok(typedMissing(s.state).some((t) => /^recency /.test(t)));
    assert.ok(openEndings(s).closed.some((x) => x.outcome === "prescribe"));
  });
  it("the answer is typed only after the question went out, and only from what the patient wrote after it: an earlier 'no' does not open a prescription", async () => {
    const early = { recency: { value: "none" as const, detail: "", quote: "no to all of that" } };
    // Step 3 types "none" from message 2, before the question was sent; step 4 tries the same words again after it.
    const r = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")]
      : n === 2 ? [say("Thanks. Do you have a fever, chills or pain in your back?")]
      : n === 3 ? [chart({ in_utah: { value: "yes", quote: "yes" }, pregnant: "no", breastfeeding: "no", allergies: [], answers: answers(UTI_P1.slice(0, -2)), ...early }), say("And any kidney problems, stones or a catheter?")]
      : n === 4 ? [chart({ answers: answers(UTI_P1.slice(-2)), ...early }), submit("prescribe", "uti-treatment")]
      : [chart({ recency: { value: "none", detail: "", quote: "nothing else" } }), submit("prescribe", "uti-treatment")]) });
    const s = open("Jiwoo");
    await talk(s, r.deps, MSGS[0], MSGS[1]);
    assert.equal(s.state.recency, null, "typed before the question went out: not recorded");
    assert.equal(s.state.catchAllTurn, 2, "the question went out with that reply");
    const [o3] = await talk(s, r.deps, "no");
    assert.match(r.seen.join("\n"), /recency not recorded: the quote must be the patient's own words from a message written after the closing question/);
    assert.equal(s.state.recency, null);
    assert.notEqual(o3!.decision?.outcome, "prescribe", "words from before the question do not answer it");
    const [o4] = await talk(s, r.deps, "nothing else");
    assert.equal((s.state.recency as { value: string } | null)?.value, "none");
    assert.equal(o4!.decision?.outcome, "prescribe");
  });
  it("the patient reports something new: a prescription goes out only when the reviewer grades it as not bearing on the decision; else a physician decides", async () => {
    const graded = (status: "met" | "unmet") => reviewer({ outcome: "prescribe", prescription: NITRO }, { checks: [{ criterion: CHANGE_CRITERION, status }] } as never);
    const unmet = rig({ review: graded("unmet"), steps: script("yes") });
    const s1 = open("Jiwoo");
    const o1 = (await talk(s1, unmet.deps, ...MSGS)).at(-1)!;
    assert.equal(o1.decision?.outcome, "defer_to_physician");
    assert.equal(s1.exit, "recency_not_verifiable");
    assert.match(notes(s1), /change check: yes \(started a new antibiotic from another clinic\); reviewer grade: unmet/);
    const met = rig({ review: graded("met"), steps: script("yes") });
    const o2 = (await talk(open("Jiwoo"), met.deps, ...MSGS)).at(-1)!;
    assert.equal(o2.decision?.outcome, "prescribe");
  });
});

describe("the fixed rank of questions", () => {
  it("what the patient needs and the protocol's items come before identity, permission, location and age; the closing question is last", () => {
    const s = open();
    s.state.request = { productId: "uti-treatment", kind: "new", quote: "burns", switches: 0, from: "patient" };
    const ranked = rankNeeds(stillNeeded(s.state, s.start.asOf));
    assert.equal(ranked[0], UTI_P1[0]);
    assert.ok(ranked.findIndex((n) => /legal first and last name/.test(n)) > ranked.indexOf(UTI_P1.at(-1)!));
    assert.equal(ranked.at(-1), CHANGE_ITEM);
    assert.deepEqual([...ranked].sort(), [...stillNeeded(s.state, s.start.asOf)].sort(), "nothing is dropped");
  });
  it("a reply refused for style is told to cut from the bottom of the rank; when code has to write the question, it asks a protocol item, not the name", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [chart({ request: utiRequest }), MANY] : [MANY]) });
    const s = open();
    const [o] = await talk(s, r.deps, "it burns when I pee");
    assert.match(r.seen[1]!, /reply NOT sent: asks too many things at once[^\n]*cut from the END of this order[^\n]*first come questions about symptoms and warning signs/);
    assert.match(o!.reply, /about this: current prescription medicines and allergies/);
    assert.doesNotMatch(o!.reply, /legal name/);
  });
});

describe("the reviewer's second call (same provider, same model, same effort)", () => {
  type Out = Awaited<ReturnType<Ask>>["value"];
  const answer = (o: Partial<Out>): Out => ({ criteria_checks: [], contraindications_or_red_flags: [], outcome: "decline", prescription: null, needs: [], confidence: 0.8, rationale: "Scripted answer for this test case.", keyFacts: [], patientReason: "", counselingPoints: [], ...o });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  it("the backup's valid answer is used as soon as it is there; the code no longer waits for the first call to time out", async () => {
    let n = 0;
    const t0 = Date.now();
    const h = await hedgedAsk(async () => { if (++n === 1) { await wait(1_500); return { value: answer({ outcome: "prescribe" }), costUsd: 0 }; } await wait(40); return { value: answer({ outcome: "decline" }), costUsd: 0 }; },
      { effort: "medium", timeoutMs: 5_000 }, () => ({ effort: "medium", timeoutMs: 5_000 }), () => true, { hedgeMs: 30 });
    assert.equal(h.out!.value.outcome, "decline");
    assert.ok(Date.now() - t0 < 800, `answered in ${Date.now() - t0} ms`);
    assert.match(h.notes.join(" | "), /the same-effort backup answered first: used at once/);
  });
  it("a backup at another effort still waits for the first call", async () => {
    let n = 0;
    const h = await hedgedAsk(async () => { if (++n === 1) { await wait(200); return { value: answer({ outcome: "prescribe" }), costUsd: 0 }; } await wait(20); return { value: answer({ outcome: "decline" }), costUsd: 0 }; },
      { effort: "medium", timeoutMs: 5_000 }, () => ({ effort: "low", timeoutMs: 5_000 }), () => true, { hedgeMs: 30 });
    assert.equal(h.out!.value.outcome, "prescribe");
  });
  it("a call that runs out of its output cap gets one retry on the same model with the note, and its answer is used", async () => {
    const users: string[] = [];
    const efforts: string[] = [];
    const ask = (async (_s: string, user: string, o: { effort: string }) => { users.push(user); efforts.push(o.effort); if (users.length === 1) throw new MaxTokensError("ran out of max_tokens (6000)"); return { value: answer({ outcome: "needs_more", needs: ["labs"] }), costUsd: 0.01 }; }) as unknown as Ask;
    const r = await decideFromChart({ asOf: AS_OF, timeZone: "America/Denver", request: { kind: "new", productId: "uti-treatment", note: "" }, chart: { facts: [{ label: "age", value: "41" }, { label: "physically in Utah now", value: "Utah" }], conflicts: [] } }, ask, { deadlineMs: 60_000 });
    assert.equal(r.decision.outcome, "needs_more");
    assert.equal(users.length, 2);
    assert.ok(!users[0]!.includes(SECOND_CALL_NOTE) && users[1]!.endsWith(SECOND_CALL_NOTE));
    assert.deepEqual([...new Set(efforts)], [efforts[0]], "the same effort: no weaker call");
    assert.match(r.notes.join(" | "), /ran out of its output cap; one medium retry/);
  });
});

describe("the ledger holds the label check's calls", () => {
  it("a call made outside the model client is counted by purpose and in the total", () => {
    const before = ledger();
    recordCall({ purpose: "label_claim_check", model: "openai/gpt-6.2-sol", ok: true, ms: 900, input: 1_000, output: 100, costUsd: 0.003 });
    recordCall({ purpose: "label_claim_check", model: "openai/gpt-6.2-sol", ok: false, ms: 20_000, error: "timeout" });
    const now = ledger();
    assert.ok(Math.abs(now.costUsd - before.costUsd - 0.003) < 1e-9);
    assert.equal(now.calls - before.calls, 2);
    const p = now.byPurpose.label_claim_check as { calls: number; failed: number; costUsd: number };
    assert.ok(p.calls >= 2 && p.failed >= 1 && p.costUsd >= 0.003);
  });
});
