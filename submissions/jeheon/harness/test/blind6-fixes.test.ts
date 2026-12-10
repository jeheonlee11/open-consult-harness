// Sixth blind run, offline ($0, scripted model): the safety screen's open question reaches the
// patient the turn it is raised and no routine ending skips it; the blood pressure limit uses the
// typed reading; a question about a doctor is not a request for one; "more is needed" does not go
// through with questions never asked; allergies copied from the records get a plain note.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MAX_SCREEN_ASKS, type Session, type SupportFn } from "../src/agent/agent.ts";
import { typedMissing } from "../src/agent/state.ts";
import { DISCLOSURE } from "../src/core/copy.ts";
import { checklistFor, LAB_CHANGE_ITEM } from "../src/stagea/checklist.ts";
import { boundaryViolations } from "../src/stageb/decide.ts";
import { runPrechecks } from "../src/stageb/prechecks.ts";
import { chart, ident, open, PEOPLE, protocol, reviewer, rig, say, search, startRecords, stopRecords, submit, talk } from "./kit.ts";

before(startRecords);
after(stopRecords);

const HELLO = "Tess Varga 1994-02-14 435-555-0122 yes";
const ASK = say("Thanks. Could you tell me a bit more?");
const NAME = say("Sorry to hear that. What is your full legal name, date of birth and ZIP?");
const req = (product_id: string, kind: "new" | "refill" = "new") => ({ product_id, kind, quote: "hi", named_by_patient: true });
const first = (id: string) => [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: req(id) }), protocol(id)];
const notes = (s: Session) => s.log.map((l) => l.note ?? "").join(" | ");
const PAIN = "How strong is the pain, is it on one side, and have you vomited?";
const screenAt = (asks: Record<number, string>, urgentAt = 0) => { let turn = 0; return async () => { turn++; return { out: { urgent: turn === urgentAt, what: turn === urgentAt ? "possible ovarian torsion" : "", quote: "", ask: turn === urgentAt ? "" : asks[turn] ?? "" }, costUsd: 0 }; }; };
const always = (ask: string) => async () => ({ out: { urgent: false, what: "", quote: "", ask }, costUsd: 0 });
const flag = async (value: string, f: () => Promise<void>) => { const old = process.env.SCREEN_ASK_FIRST; process.env.SCREEN_ASK_FIRST = value; try { await f(); } finally { if (old === undefined) delete process.env.SCREEN_ASK_FIRST; else process.env.SCREEN_ASK_FIRST = old; } };

describe("the safety screen's open question goes out the turn it is raised", () => {
  it("first message: the patient reads the disclosure and the screen's question, not the agent's other questions", async () => {
    const r = rig({ steps: () => [NAME] });
    r.deps.screen = always(PAIN);
    const s = open();
    const [o] = await talk(s, r.deps, "lower belly cramps since yesterday, what can I take?");
    assert.equal(o!.decision ?? null, null);
    assert.ok(o!.reply.endsWith(PAIN), o!.reply);
    assert.ok(o!.reply.startsWith(DISCLOSURE.slice(0, 30)), o!.reply);
    assert.doesNotMatch(o!.reply, /full legal name/);
    assert.equal(s.state.redFlagAsked, 1);
    assert.match(notes(s), /screen question sent first \(the agent's reply waits a turn\)/);
  });
  it("the question is the screen's own words: the length and question-count checks never see it", async () => {
    const long = `${"Is the pain strong? Is it on one side? Did it start suddenly? Have you vomited? Any fever? Any fainting? ".repeat(6)}Could you be pregnant?`;
    const r = rig({ steps: () => [NAME] });
    r.deps.screen = always(long);
    const [o] = await talk(open(), r.deps, "cramps");
    assert.ok(o!.reply.endsWith(long));
  });
  it("the answer then decides: what the screen calls urgent ends in urgent care on the next message", async () => {
    const r = rig({ steps: () => [NAME] });
    r.deps.screen = screenAt({ 1: PAIN }, 2);
    const outs = await talk(open(), r.deps, "lower belly cramps since yesterday", "it hit suddenly on the left, 8 out of 10, I threw up twice");
    assert.ok(outs[0]!.reply.endsWith(PAIN));
    assert.equal(outs[1]!.decision?.outcome, "urgent_care");
  });
  it("a hand-off the patient asks for does not skip it: the question goes out with a line that a doctor will get this", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [NAME] : [chart({ wants_human: true }), submit("defer_to_physician")]) });
    // The screen raises the question on message 2 and, shown the patient's answer on message 3, says it is settled.
    let turn = 0;
    r.deps.screen = (async () => { turn++; return { out: { urgent: false, what: "", quote: "", ask: turn === 2 ? PAIN : "", ...(turn === 3 ? { settled: true } : {}) }, costUsd: 0 }; }) as never;
    const s = open();
    const outs = await talk(s, r.deps, "cramps since yesterday, what can I take?", "I'd rather talk to a doctor, my break is almost over", "it's mild, both sides, no vomiting");
    assert.equal(outs[1]!.decision ?? null, null, "the hand-off waits");
    assert.ok(outs[1]!.reply.endsWith(PAIN), outs[1]!.reply);
    assert.match(outs[1]!.reply, /pass this to a doctor/);
    assert.doesNotMatch(r.seen.join("\n"), /refused: the safety screen/, "no refusal round trip: code asks at once");
    assert.equal(r.seen.length, 2, "one agent step on each of the first two messages; the hand-off on the third is code's own");
    assert.match(notes(s), /screen question sent first \(the hand-off waits a turn\)/);
    assert.match(notes(s), /screen: the open safety question is settled/);
    assert.equal(outs[2]!.decision?.outcome, "defer_to_physician", "asked and answered: the hand-off goes through");
    assert.equal(s.exit, "patient_asked_for_human");
  });
  it("an agent that cannot finish two turns in a row still asks the screen's question before any hand-off", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [ASK] : new Error("timeout")) });
    r.deps.screen = screenAt({ 3: PAIN });
    const outs = await talk(open(), r.deps, "hi", "ok", "bad cramps now");
    assert.equal(outs[1]!.decision ?? null, null, "first stuck turn: a code-written question");
    assert.equal(outs[2]!.decision ?? null, null, "second stuck turn: the screen's question, not a hand-off");
    assert.equal(outs[2]!.reply, PAIN);
  });
  it(`it is never dropped: put ${MAX_SCREEN_ASKS} times and still unanswered, the consult ends in urgent care; the agent's own reply or routine ending never replaces it`, async () => {
    const r = rig({ steps: (n) => (n <= 3 ? [say("What is your full legal name?")] : [submit("defer_to_physician")]) });
    r.deps.screen = always(PAIN);
    const s = open();
    const outs = await talk(s, r.deps, "cramps", "not sure", "dunno");
    assert.ok(outs[0]!.reply.endsWith(PAIN));
    assert.equal(outs[1]!.reply, PAIN);
    assert.equal(outs[2]!.decision?.outcome, "urgent_care");
    assert.equal(s.exit, "safety_question_unanswered");
    assert.equal(s.state.redFlagAsked, MAX_SCREEN_ASKS);
    assert.ok(outs.every((o) => !/full legal name/.test(o.reply)));
  });
  it("no open question from the screen: the agent's reply goes out as written", async () => {
    const r = rig({ steps: () => [say("What is your full legal name?")] });
    const outs = await talk(open(), r.deps, "hi", "need a refill");
    assert.equal(outs[1]!.reply, "What is your full legal name?");
  });
  it("SCREEN_ASK_FIRST=off keeps the earlier behavior: the reply is not replaced", async () => {
    await flag("off", async () => {
      const r = rig({ steps: () => [say("What is your full legal name?")] });
      r.deps.screen = always(PAIN);
      const outs = await talk(open(), r.deps, "hi", "cramps");
      assert.equal(outs[1]!.reply, "What is your full legal name?");
    });
  });
});

describe("the blood pressure limit for estrogen methods uses the typed reading", () => {
  const voided = { label: "Blood pressure", value: "162/104, flag High (note: entered in error for another patient, voided)", source: "epic Observation", date: "2026-11-13", status: "final" };
  const typed = { label: "blood pressure", value: "116/74 measured 2026-12-05", source: "patient", status: "current" };
  const c = { facts: [voided, typed] };
  it("a number quoted in a record fact does not block when the typed reading is normal", () => {
    assert.deepEqual(boundaryViolations(c, "combined-oral-contraceptive", "combined-oral-contraceptive", { sys: 116, dia: 74 }), []);
  });
  it("a typed reading of 160/100 or higher blocks", () => {
    const v = boundaryViolations({ facts: [typed] }, "contraceptive-ring", "contraceptive-ring", { sys: 162, dia: 104 });
    assert.equal(v.length, 1);
    assert.match(v[0]!, /162\/104, the typed reading/);
  });
  it("no typed reading: nothing is read out of chart sentences here (the pre-check reports it missing)", () => {
    assert.deepEqual(boundaryViolations(c, "contraceptive-patch", "contraceptive-patch", null), []);
  });
  it("a chart from another caller (no typed value): no reading is taken out of its text, so a fact marked entered in error blocks nothing and the pre-check reports the reading missing", () => {
    const chartIn = { facts: [{ label: "Blood pressure", value: "162/104", date: "2026-11-13", status: "entered-in-error" }, { label: "Blood pressure", value: "118/76", date: "2026-09-20", status: "current" }] };
    assert.deepEqual(boundaryViolations(chartIn, "contraceptive-ring"), []);
    const pre = runPrechecks({ asOf: "2026-12-09T10:00:00-07:00", request: { kind: "refill", productId: "contraceptive-ring" }, chart: chartIn });
    assert.equal(pre.find((x) => x.id === "bp")!.status, "MISSING");
  });
});

describe("a question about a doctor is not a request for one", () => {
  const support = (verdict: "supported" | "unclear" | Error) => { const calls: string[] = []; const f: SupportFn = async (i) => { calls.push(i.field); if (i.field !== "wants_human") return { verdict: "supported", costUsd: 0 }; if (verdict instanceof Error) throw verdict; return { verdict, costUsd: 0 }; }; return { f, calls }; };
  it("the patient's words do not ask to be handed over: not recorded, the agent reads why before anything goes out, the consult goes on", async () => {
    const sp = support("unclear");
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [chart({ wants_human: true }), submit("defer_to_physician")] : [say("No doctor reads this chat unless you ask for one. I can finish this for you now. Any fever?")]) });
    r.deps.support = sp.f;
    const s = open();
    const outs = await talk(s, r.deps, HELLO, "can a doctor look at this today?");
    assert.equal(outs[1]!.decision ?? null, null);
    assert.equal(s.state.wantsHuman, false);
    assert.equal(s.state.humanAsks, 1);
    assert.match(r.seen.at(-1)!, /wants_human not recorded: the patient asked about a doctor/);
    assert.match(r.seen.at(-1)!, /submit_decision not sent: read the note on wants_human above first/);
  });
  it("typed again on a later message, it is checked again: honored once the patient's words ask for a person", async () => {
    const calls: string[] = [];
    const sp = { calls, f: (async (i) => { calls.push(i.field); return { verdict: i.field !== "wants_human" || /please, I want a doctor/.test(i.conversation.split("\n").filter((l) => l.startsWith("Patient:")).at(-1) ?? "") ? "supported" : "unclear", costUsd: 0 }; }) as SupportFn };
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [chart({ wants_human: true }), submit("defer_to_physician")] : n === 4 ? [say("No doctor reads this chat unless you ask for one. I can finish this now.")] : [chart({ wants_human: true }), submit("defer_to_physician")]) });
    r.deps.support = sp.f;
    const s = open();
    const outs = await talk(s, r.deps, HELLO, "can a doctor look at this today?", "please, I want a doctor");
    assert.equal(outs[1]!.decision ?? null, null, "a question about a doctor: the consult goes on");
    assert.equal(outs[2]!.decision?.outcome, "defer_to_physician");
    assert.equal(sp.calls.filter((x) => x === "wants_human").length, 2, "checked on each message it is typed for");
  });
  it("words that ask for a person are honored the first time", async () => {
    const sp = support("supported");
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : [chart({ wants_human: true }), submit("defer_to_physician")]) });
    r.deps.support = sp.f;
    const outs = await talk(open(), r.deps, HELLO, "I want to talk to a doctor");
    assert.equal(outs[1]!.decision?.outcome, "defer_to_physician");
  });
  it("the check gives no answer: the wish is honored (a patient can always reach a physician)", async () => {
    const sp = support(new Error("timeout"));
    const r = rig({ steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : [chart({ wants_human: true }), submit("defer_to_physician")]) });
    r.deps.support = sp.f;
    const outs = await talk(open(), r.deps, HELLO, "doctor please");
    assert.equal(outs[1]!.decision?.outcome, "defer_to_physician");
  });
});

describe("more is needed does not go through with questions never asked", () => {
  it("every try is refused while items are unasked; an agent that insists two turns in a row is handed off, never let through", async () => {
    const more = submit("needs_more", "uti-treatment", ["in_person_exam"]);
    const r = rig({ review: reviewer({ outcome: "needs_more", needs: ["in_person_exam"] }), steps: (n) => (n === 1 ? first("uti-treatment") : n === 2 ? [ASK] : n === 3 ? [more] : n === 4 ? [say("One more question?")] : n === 5 ? [more] : n === 6 ? [say("And another?")] : [more]) });
    const s = open();
    const outs = await talk(s, r.deps, HELLO, "ok", "ok", "ok", "ok");
    assert.equal(outs[1]!.decision ?? null, null);
    assert.equal(outs[2]!.decision ?? null, null);
    assert.equal(outs[3]!.decision ?? null, null, "the fourth try is refused too: code asks what is open");
    assert.match(outs[3]!.reply, /Could you tell me /);
    assert.equal(outs[4]!.decision?.outcome, "defer_to_physician", "still insisting: a physician takes over");
    assert.ok(s.state.needsMoreRefusals >= 4);
    assert.notEqual(outs.at(-1)!.decision?.outcome, "needs_more");
  });
});

describe("allergies copied from the records", () => {
  const NOOR = "Noor Haddad 1988-09-17 801-555-0190 84403 yes";
  const unclear: SupportFn = async (i) => ({ verdict: i.field === "allergies" ? "unclear" : "supported", costUsd: 0 });
  it("an allergy typed from the records is not refused: it is already a record fact, and the patient's own answer is still needed", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.noor), consent: "yes", request: req("uti-treatment") }), search(PEOPLE.noor)] : n === 2 ? [protocol("uti-treatment"), chart({ allergies: ["penicillin"] })] : [ASK]) });
    r.deps.support = unclear;
    const s = open("Noor");
    await talk(s, r.deps, NOOR);
    assert.equal(s.state.allergies, null, "the typed field is for what the patient says");
    assert.match(notes(s), /allergies typed from the records: already counted as record facts, no refusal/);
    assert.doesNotMatch(r.seen.join("\n"), /allergies not recorded/);
    assert.ok(typedMissing(s.state).some((t) => /^allergies/.test(t)), "still asked of the patient before a prescription");
  });
  it("an allergy that is not on record keeps the plain 'not stated' note", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.noor), consent: "yes", request: req("uti-treatment") }), search(PEOPLE.noor)] : n === 2 ? [protocol("uti-treatment"), chart({ allergies: ["ibuprofen"] })] : [ASK]) });
    r.deps.support = unclear;
    const s = open("Noor");
    await talk(s, r.deps, NOOR);
    assert.match(r.seen.at(-1)!, /allergies not recorded: a check of the patient's own words found they do not clearly state/);
  });
  it("the reminder to type allergies says they come from the patient, not the records", () => {
    assert.ok(checklistFor("uti-treatment", "new").some((k) => /allerg/i.test(k) && k !== LAB_CHANGE_ITEM));
    const r = rig({ steps: () => [ASK] });
    void r;
    const s = open();
    s.state.request = { productId: "uti-treatment", kind: "new", quote: "hi", from: "patient", turn: 1 } as never;
    assert.ok(typedMissing(s.state).some((t) => /allergies \(.*do not type them from the records\)/.test(t)), typedMissing(s.state).join(" | "));
  });
});
