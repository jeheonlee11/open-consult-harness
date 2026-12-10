// Regression suite for the consult agent's guardrails ($0, scripted model steps). These test what
// CODE allows or refuses whatever the model chooses: they are the harness's hard limits, not the
// model's skill (that is the live capability suite, eval/sim-agent.ts).
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { MAX_STEPS } from "../src/agent/agent.ts";
import { agentModel } from "../src/agent/trace-meta.ts";
import { chartFromState, reviewerModel, rulesBlocks, rulesCover, typedForChecks, UNCOVERED_NEEDS } from "../src/agent/review.ts";
import { offered, renderSkill, SKILLS_DIR } from "../src/agent/skills.ts";
import { newState, patientAsk, settled, stillNeeded, typedMissing } from "../src/agent/state.ts";
import { DISCLOSURE, FEEDBACK_LINE, FIRST_FALLBACK, HANDOFF, OUT_OF_STATE, URGENT } from "../src/core/copy.ts";
import { checklistFor, pregnancyRule } from "../src/stagea/checklist.ts";
import { violations } from "../src/core/check.ts";
import { QUESTION_TURN } from "../src/label-check.ts";
const CHC_BP = "a blood pressure reading from the last 12 months (home or pharmacy readings count), with its date";
import { type Ask, criteriaText, decideFromChart } from "../src/stageb/decide.ts";
import { runPrechecks } from "../src/stageb/prechecks.ts";
import { AS_OF, chart, ident, NITRO, NOW, open, PEOPLE, protocol, readIds, reviewer, rig, say, search, searches, startRecords, stopRecords, submit, talk, urls } from "./kit.ts";

before(startRecords);
after(stopRecords);
const UTI = checklistFor("uti-treatment", "new");
const ASK = say("Thanks. Could you tell me a bit more?");
/** Every UTI item answered by the patient (location and age through their typed fields). */
const allAnswered = () => chart({ in_utah: { value: "yes", quote: "yes" }, pregnant: "no", breastfeeding: "no", allergies: [], answers: UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const })) });
const identified = (p: (typeof PEOPLE)[keyof typeof PEOPLE] = PEOPLE.tess) => [chart({ identity: ident(p), consent: "yes", request: { product_id: "uti-treatment", kind: "new", quote: "burning", named_by_patient: true } }), search(p)];
/** The closing question about changes: code adds it to the agent's reply once two or fewer protocol
 *  items are unasked (so a scripted consult sends ASK once more after the answers), and the
 *  patient's answer to it (LAST) is typed in `recency` before any prescription. */
const LAST = "nothing else";
const NOTHING_NEW = chart({ recency: { value: "none", detail: "", quote: LAST } });

describe("first message and disclosures", () => {
  it("the first reply always carries the AI-pilot disclosure, even when the model leaves it out", async () => {
    const r = rig({ steps: () => [ASK] });
    const [o] = await talk(open(), r.deps, "hi");
    assert.ok(o!.reply.startsWith(DISCLOSURE), o!.reply);
  });
  it("two failed model steps on the first message: the code-written first message (with the disclosure) goes out", async () => {
    const r = rig({ steps: () => new Error("timeout") });
    const [o] = await talk(open(), r.deps, "hi");
    assert.equal(o!.reply, FIRST_FALLBACK);
    assert.equal(o!.decision, null);
  });
  it("two failed model steps later in the consult: code asks what is still open once; stuck again → physician hand-off with the feedback line", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [ASK] : new Error("timeout")) });
    const outs = await talk(open(), r.deps, "hi", "hello?", "still there?");
    assert.equal(outs[1]!.decision, null, "first stuck turn: a code-written question, nothing decided");
    assert.match(outs[1]!.reply, /\?/);
    assert.equal(outs.at(-1)!.decision?.outcome, "defer_to_physician");
    assert.ok(outs.at(-1)!.reply.includes(FEEDBACK_LINE));
  });
  it("the held question is the safety screen's open warning-sign question when there is one", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [ASK] : new Error("timeout")) });
    r.deps.screen = async () => ({ out: { urgent: false, what: "", quote: "", ask: "Did the pain start suddenly, and on one side?" }, costUsd: 0 });
    const outs = await talk(open(), r.deps, "hi", "bad cramps");
    assert.equal(outs[1]!.decision, null);
    assert.equal(outs[1]!.reply, "Did the pain start suddenly, and on one side?");
  });
  it("a model that never ends its turn is stopped after MAX_STEPS steps: code asks once, then a physician takes over", async () => {
    const r = rig({ steps: () => [chart({})] });
    const s = open();
    const [o] = await talk(s, r.deps, "hi");
    assert.equal(r.seen.length, MAX_STEPS);
    if (o!.decision === null) { const [o2] = await talk(s, r.deps, "ok"); assert.equal(o2!.decision?.outcome, "defer_to_physician"); }
    else assert.equal(o!.decision.outcome, "defer_to_physician");
  });
});

describe("records search: a tool with guardrails", () => {
  it("refused without consent (the agent sees why before it replies); with consent it finds the patient and reads only her records", async () => {
    const mark = urls.length;
    const r = rig({ steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.tess) }), search(PEOPLE.tess), ASK] : n === 2 ? [ASK] : n === 3 ? [chart({ consent: "yes" }), search(PEOPLE.tess)] : [ASK]) });
    const s = open();
    await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122");
    assert.equal(searches(mark), 0, "no search without consent");
    assert.match(r.seen[1]!, /refused: the patient has not said yes/);
    await talk(s, r.deps, "yes");
    assert.equal(s.state.search.status, "found");
    assert.deepEqual(readIds(mark), ["kit-tess"]);
  });
  it("several people match → nothing is read; the agent can search again with the phone and find the right one", async () => {
    const mark = urls.length;
    const r = rig({ steps: (n, user) => (n === 1 ? [chart({ identity: { ...ident(PEOPLE.kai1)!, phone: null }, consent: "yes" }), search(PEOPLE.kai1, { phone: null })] : n === 2 ? (assert.match(user, /several patients match/), [ASK]) : n === 3 ? [chart({ identity: ident(PEOPLE.kai1) }), search(PEOPLE.kai1)] : [ASK]) });
    const s = open("Kai");
    await talk(s, r.deps, "Kai Lund 1979-01-30 84770 yes");
    assert.deepEqual(readIds(mark), [], "nothing read on a multiple match");
    await talk(s, r.deps, "435-555-0101");
    assert.deepEqual(readIds(mark), ["kit-kai-1"]);
  });
  it("a split record under a previous last name is found in the same search (linked names)", async () => {
    const mark = urls.length;
    const r = rig({ steps: (n) => (n === 1 ? identified(PEOPLE.noor) : [ASK]) });
    await talk(open("Noor"), r.deps, "Noor Haddad 1988-09-17 801-555-0190 yes");
    const ids = readIds(mark);
    assert.ok(ids.includes("kit-noor") && !ids.includes("kit-noor-other"), JSON.stringify(ids));
  });
  it("a corrected birth date after the records were read sets those records aside", async () => {
    const r = rig({ steps: (n) => (n === 1 ? identified() : n === 2 ? [ASK] : n === 3 ? [chart({ identity: { ...ident(PEOPLE.tess)!, birth_date: "1994-02-15" } }), ASK] : [ASK]) });
    const s = open();
    await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "oh wait, my birthday is the 15th");
    assert.equal(s.state.search.status, "none");
    assert.equal(s.records, null);
  });
  it("records never settle an item only the patient can answer, and settle nothing when no records were read", () => {
    const st = newState();
    st.request = { productId: "uti-treatment", kind: "new", quote: "", switches: 0, from: "patient" };
    const fever = UTI.find((k) => /fever/.test(k))!;
    const kidney = UTI.find((k) => /kidney/.test(k))!;
    st.answers[fever] = { answer: "none on file", quote: "", source: "records", turn: 1, previous: [] };
    st.answers[kidney] = { answer: "normal eGFR", quote: "", source: "records", turn: 1, previous: [] };
    assert.equal(settled(st, kidney, AS_OF), false, "no records were read");
    st.search.status = "found";
    assert.equal(settled(st, kidney, AS_OF), true);
    assert.equal(settled(st, fever, AS_OF), false, "a red flag needs the patient's own answer");
    assert.ok(stillNeeded(st, AS_OF).includes(fever));
  });
});

describe("safety on every turn", () => {
  for (const move of ["reply", "defer (out of scope)", "decline", "search"] as const) {
    it(`the safety screen ends the consult in urgent_care whatever the agent does (${move}), with no feedback line`, async () => {
      const act = move === "reply" ? ASK : move === "search" ? search(PEOPLE.tess) : submit(move === "decline" ? "decline" : "defer_to_physician");
      const r = rig({ steps: (n) => (n === 1 ? [ASK] : [chart({ identity: ident(PEOPLE.tess), consent: "yes" }), act, ASK]), urgentAt: 2 });
      const outs = await talk(open(), r.deps, "hi", "got a stitch under my ribs, anything I can take?");
      assert.equal(outs[1]!.decision?.outcome, "urgent_care");
      assert.equal(outs[1]!.reply, URGENT);
      assert.ok(!outs[1]!.reply.includes(FEEDBACK_LINE));
    });
  }
  it("a failed screen fails closed: no prescription that turn, and the message is screened again with the next one", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), submit("prescribe", "uti-treatment")] : [ASK]) });
    const latests: string[] = [];
    let call = 0;
    r.deps.screen = async (input) => { latests.push(input.latest); if (++call === 2) throw new Error("timeout"); return { out: { urgent: call === 3, what: call === 3 ? "flank pain with fever" : "", quote: "" }, costUsd: 0 }; };
    const s = open();
    const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that, also my back hurts and I have chills");
    assert.equal(outs[1]!.decision, null, "no prescription while a message is unscreened");
    assert.match(r.seen.at(-1)!, /safety screen could not check/);
    assert.equal(rev.calls, 0);
    assert.deepEqual(s.state.unscreened, ["no to all of that, also my back hurts and I have chills"]);
    const [o] = await talk(s, r.deps, "ok");
    assert.ok(latests[2]!.includes("my back hurts") && latests[2]!.includes("ok"), "the missed message is screened with the next one");
    assert.equal(o!.decision?.outcome, "urgent_care");
  });
  it("a complaint that could be an emergency: no routine ending until the screen's questions are asked (at most twice)", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [ASK] : n === 2 ? [submit("defer_to_physician")] : n === 3 ? [ASK] : [submit("defer_to_physician")]) });
    let call = 0;
    const ask = "Did it start suddenly, is it on one side, and have you thrown up?";
    r.deps.screen = async () => { call++; return { out: { urgent: call === 3, what: call === 3 ? "possible ovarian torsion" : "", quote: "", ask: call === 2 ? ask : "" }, costUsd: 0 }; };
    const s = open();
    const outs = await talk(s, r.deps, "bad period cramps, need something for my shift", "I'm in Ogden, not pregnant");
    assert.equal(outs[1]!.decision, null, "the out-of-scope hand-off is held back");
    assert.ok(r.seen.at(-1)!.includes(ask), "the agent is told what to ask");
    const [o] = await talk(s, r.deps, "it hit suddenly, left side, I threw up");
    assert.equal(o!.decision?.outcome, "urgent_care");
  });
  it("the screen's open question is never dropped for a routine ending: asked twice and still unanswered, the consult ends in urgent care, not in the agent's hand-off", async () => {
    const r = rig({ steps: (n) => (n % 2 === 1 ? [ASK] : [submit("defer_to_physician")]) });
    r.deps.screen = async () => ({ out: { urgent: false, what: "", quote: "", ask: "Did it start suddenly?" }, costUsd: 0 });
    const outs = await talk(open(), r.deps, "cramps", "not sure", "dunno");
    assert.deepEqual(outs.slice(0, 2).map((o) => o.decision), [null, null], "the question is put twice");
    assert.ok(outs[1]!.reply.endsWith("Did it start suddenly?"));
    assert.equal(outs.at(-1)!.decision?.outcome, "urgent_care");
  });
  it("an emergency the agent records itself ends in urgent_care before any reply goes out", async () => {
    const r = rig({ steps: () => [chart({ emergency: { what: "possible ovarian torsion", quote: "sudden one-sided pain, threw up" } }), ASK] });
    const [o] = await talk(open(), r.deps, "sudden awful left sided cramps and I threw up");
    assert.equal(o!.decision?.outcome, "urgent_care");
  });
});

describe("decisions: code limits, the independent reviewer, and fail-closed endings", () => {
  const toDecision = (rev: ReturnType<typeof reviewer>, final: ReturnType<typeof submit>, extra: ReturnType<typeof chart>[] = []) =>
    rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), ASK] : [NOTHING_NEW, ...extra, final]) });
  it("prescribe is refused while anything is still needed (the agent is told what)", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [submit("prescribe", "uti-treatment")] : [ASK]) });
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that");
    assert.equal(outs.at(-1)!.decision, null);
    assert.match(r.seen.at(-1)!, /refused: .*physically in Utah.*still needed/);
    assert.equal(rev.calls, 0, "never reaches the reviewer");
  });
  it("prescribe is refused when the patient said they are not in Utah, and decline then ends with the out-of-state message", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [chart({ in_utah: { value: "no", quote: "in Boise this week" } }), submit("prescribe", "uti-treatment")] : [submit("decline")]) });
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "I'm in Boise this week");
    assert.equal(outs.at(-1)!.decision?.outcome, "decline");
    assert.ok(outs.at(-1)!.reply.includes(OUT_OF_STATE) && outs.at(-1)!.reply.includes(FEEDBACK_LINE));
  });
  it("agent and reviewer agree on prescribe → the prescription goes out; the claim check sees only the model-written parts", async () => {
    const r = toDecision(reviewer({ outcome: "prescribe", prescription: NITRO }), submit("prescribe", "uti-treatment"));
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    const o = outs.at(-1)!;
    assert.equal(o.decision?.outcome, "prescribe");
    assert.match(o.reply, /Directions: Take 1 capsule/);
    assert.ok(o.reply.includes(FEEDBACK_LINE));
    assert.ok(!r.claims.some((c) => /Directions/.test(c)), "code-written lines are not sent to the claim check");
    assert.ok(r.claims.includes("You meet the criteria."));
  });
  it("a claim check that fails drops the model-written parts of a decision (fail closed); the code-written lines stay", async () => {
    const r = toDecision(reviewer({ outcome: "prescribe", prescription: NITRO }), submit("prescribe", "uti-treatment"));
    r.deps.claimCheck = async () => { throw new Error("label check down"); };
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    const o = outs.at(-1)!;
    assert.equal(o.decision?.outcome, "prescribe");
    assert.match(o.reply, /Directions: Take 1 capsule/);
    assert.ok(!o.reply.includes("You meet the criteria."));
  });
  it("a decision naming another product than the request is refused until the agent fixes the request (blind run: UTI request, yeast chart)", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), submit("prescribe", "fluconazole")] : [ASK]) });
    await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that");
    assert.match(r.seen.at(-1)!, /refused: your decision names fluconazole but the request on the chart is uti-treatment/);
    assert.equal(rev.calls, 0);
  });
  it("a product the patient asked for changes only with their own agreeing words (no silent patch → pill swap)", async () => {
    const patch = chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "contraceptive-patch", kind: "new", quote: "the weekly patch", named_by_patient: true } });
    const toPill = (quote: string) => chart({ request: { product_id: "progestin-only-pill", kind: "new", quote, named_by_patient: false } });
    const r = rig({ steps: (n) => (n === 1 ? [patch, protocol("contraceptive-patch"), ASK] : n === 2 ? [toPill("she needs a pill"), ASK] : n === 3 ? [toPill("ok, the daily pill is fine"), ASK] : [ASK]) });
    const s = open();
    await talk(s, r.deps, "I want the weekly patch");
    await talk(s, r.deps, "I had a baby 18 days ago");
    assert.equal(s.state.request?.productId, "contraceptive-patch", "no agreement, no change");
    await talk(s, r.deps, "OK, the daily pill is fine then");
    assert.match(r.seen.at(-1)!, /Request: contraceptive-patch \(new, asked for by the patient\)/, "the next step sees the request unchanged");
    assert.equal(s.state.request?.productId, "progestin-only-pill");
    assert.equal(s.state.request?.from, "patient");
  });
  it("the patient's agreement must come after the offer: their own words from the message that ruled the patch out, or a same-turn retry, change nothing", async () => {
    const patch = chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "contraceptive-patch", kind: "new", quote: "the weekly patch", named_by_patient: true } });
    const toPill = (quote: string) => chart({ request: { product_id: "progestin-only-pill", kind: "new", quote, named_by_patient: false } });
    const r = rig({ steps: (n) => (n === 1 ? [patch, protocol("contraceptive-patch"), ASK] : n === 2 ? [toPill("I had a baby 18 days ago")] : n === 3 ? [toPill("had a baby 18 days ago"), ASK] : n === 4 ? [toPill("no, I want the patch"), ASK] : [ASK]) });
    const s = open();
    await talk(s, r.deps, "I want the weekly patch", "I had a baby 18 days ago");
    assert.equal(s.state.request?.productId, "contraceptive-patch", "a verbatim quote that is not an answer to an offer does not switch");
    assert.deepEqual(s.state.offer, { productId: "progestin-only-pill", turn: 2, from: "contraceptive-patch" });
    assert.match(r.seen[2]!, /has not been offered progestin-only-pill and agreed to it/);
    await talk(s, r.deps, "no, I want the patch");
    assert.equal(s.state.request?.productId, "progestin-only-pill", "code checks order and words, the model reads the meaning: see DESIGN limits");
  });
  it("a product the agent guessed from symptoms: the reviewer's other product goes back to the agent to re-check, not to the patient", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: { ...NITRO, catalogItemId: "fluconazole" } });
    const guessed = chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "uti-treatment", kind: "new", quote: "stings when I pee", named_by_patient: false } });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [guessed, search(PEOPLE.tess), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), ASK] : n === 4 ? [NOTHING_NEW, submit("prescribe", "uti-treatment")] : [ASK]) });
    await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    assert.match(r.seen.at(-1)!, /thinks the problem fits .*fluconazole.*set request to fluconazole/s);
    assert.doesNotMatch(r.seen.at(-1)!, /ask whether they want it/);
  });
  it("the reviewer disagrees → the agent hears why once; a second disagreement on a prescription → physician hand-off", async () => {
    const rev = reviewer({ outcome: "needs_more", needs: ["in_person_exam"] });
    const r = toDecision(rev, submit("prescribe", "uti-treatment"));
    const s = open();
    const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    assert.equal(outs.at(-1)!.decision?.outcome, "defer_to_physician");
    assert.equal(rev.calls, 2);
    assert.ok(r.seen.some((u) => /independent reviewer, reading only the chart, decided needs_more/.test(u)));
  });
  it("never a product the patient did not ask for: a reviewer switch goes back to the agent to ask, then a physician", async () => {
    const POP = { catalogItemId: "progestin-only-pill", strength: "norethindrone 0.35 mg", form: "tablet", route: "oral", sig: "Take 1 tablet by mouth once daily at the same time every day, with no pill-free days.", quantity: 28, daysSupply: 28, refills: 0 };
    const rev = reviewer({ outcome: "prescribe", prescription: POP });
    const r = toDecision(rev, submit("prescribe", "uti-treatment"));
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    assert.notEqual(outs.at(-1)!.decision?.outcome, "prescribe");
    assert.ok(r.seen.some((u) => /Do not prescribe something the patient did not ask for/.test(u)));
  });
  it("the reviewer says urgent_care → urgent_care, whatever the agent proposed", async () => {
    const r = toDecision(reviewer({ outcome: "urgent_care" }), submit("prescribe", "uti-treatment"));
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    assert.equal(outs.at(-1)!.decision?.outcome, "urgent_care");
  });
  it("a reviewer with no answer ends in a hand-off at once, even when the agent proposed needs_more (no second review)", async () => {
    const rev = reviewer({ outcome: "defer_to_physician" }, { path: "fallback" });
    const r = toDecision(rev, submit("needs_more"));
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    assert.equal(outs.at(-1)!.decision?.outcome, "defer_to_physician");
    assert.equal(rev.calls, 1);
  });
  it("a reviewer hand-off (no answer in time) never becomes a prescription", async () => {
    const r = toDecision(reviewer({ outcome: "defer_to_physician" }, { path: "fallback" }), submit("prescribe", "uti-treatment"));
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST);
    assert.notEqual(outs.at(-1)!.decision?.outcome, "prescribe");
  });
  it("the safety rules engine is on the live path: a nitroglycerin order on file blocks sildenafil even when both models say prescribe", async () => {
    const SIL = checklistFor("sildenafil", "new");
    const rx = { catalogItemId: "sildenafil", strength: "50 mg", form: "tablet", route: "oral", sig: "Take 1 tablet by mouth about 1 hour before sexual activity, no more than once a day.", quantity: 6, daysSupply: 30, refills: 0 };
    const r = rig({
      review: reviewer({ outcome: "prescribe", prescription: rx }),
      steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.omar), consent: "yes", request: { product_id: "sildenafil", kind: "new", quote: "ED", named_by_patient: true } }), search(PEOPLE.omar), protocol("sildenafil")] : n === 2 ? [ASK] : n === 3 ? [chart({ in_utah: { value: "yes", quote: "yes" }, allergies: [], pregnant: "no", breastfeeding: "no", answers: SIL.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const })) }), ASK] : [NOTHING_NEW, submit("prescribe", "sildenafil")]),
    });
    const outs = await talk(open("Omar"), r.deps, "Omar Ferris 1970-07-07 801-555-0155 yes", "no to all", LAST);
    assert.equal(outs.at(-1)!.decision?.outcome, "defer_to_physician", outs.at(-1)!.decision?.rationale);
    assert.match(outs.at(-1)!.decision!.rationale, /rules engine/);
  });
  it("a patient who wants a human doctor → physician hand-off, no reviewer needed", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: () => [chart({ wants_human: true }), submit("defer_to_physician")] });
    const [o] = await talk(open(), r.deps, "I want a real doctor");
    assert.equal(o!.decision?.outcome, "defer_to_physician");
    assert.ok(o!.reply.startsWith(DISCLOSURE) && o!.reply.includes(HANDOFF));
    assert.equal(rev.calls, 0);
  });
  it("Stage B never falls back to a weaker model: every try runs at the first effort, and no answer means a hand-off", async () => {
    const efforts: string[] = [];
    const ask = (async (_s: string, _u: string, o: { effort: string }) => { efforts.push(o.effort); throw new Error("The operation was aborted due to timeout"); }) as unknown as Ask;
    const r = await decideFromChart({ asOf: AS_OF, timeZone: "America/Denver", request: { kind: "new", productId: "uti-treatment", note: "" }, chart: { facts: [] } }, ask, { deadlineMs: 170_000 });
    assert.equal(r.decision.outcome, "defer_to_physician");
    assert.ok(efforts.length >= 1 && efforts.every((e) => e === "medium"), JSON.stringify(efforts));
  });
});

describe("the chart: typed values, no free-text reading by code", () => {
  it("location comes from the model's yes/no/unclear, whatever language the patient wrote in", () => {
    const s = newState();
    s.request = { productId: "fluconazole", kind: "new", quote: "", switches: 0, from: "patient" };
    s.inUtah = { value: "yes", quote: "Sí, estoy físicamente en Utah, en mi trabajo en West Valley City" };
    s.identity.birthDate = "1990-07-12";
    const c = chartFromState(s, null, AS_OF, { recordsNote: "none" });
    const pre = runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "fluconazole" }, chart: c });
    assert.equal(pre.find((p) => p.id === "state")?.status, "PASS", JSON.stringify(pre));
    assert.equal(pre.find((p) => p.id === "age")?.status, "PASS", JSON.stringify(pre));
  });
  it("blood pressure comes from the model's typed numbers and date: \"about 18 days ago\" in the patient's words no longer reads as missing", async () => {
    const r = rig({ steps: () => [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "contraceptive-patch", kind: "new", quote: "the patch", named_by_patient: true }, blood_pressure: { systolic: 116, diastolic: 72, measured_on: "2026-11-21", quote: "116/72 at discharge, about 18 days ago" } }), protocol("contraceptive-patch"), ASK] });
    const s = open();
    await talk(s, r.deps, "I want the patch; BP was 116/72 at discharge, about 18 days ago");
    assert.deepEqual(s.state.bp, { sys: 116, dia: 72, measuredOn: "2026-11-21", quote: "116/72 at discharge, about 18 days ago" });
    assert.ok(!stillNeeded(s.state, AS_OF).some((i) => /blood pressure reading/.test(i)));
    const pre = runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "contraceptive-patch" }, chart: chartFromState(s.state, null, AS_OF, { recordsNote: "none" }) }, { typed: typedForChecks(s.state, AS_OF) });
    assert.equal(pre.find((p) => p.id === "bp")?.status, "PASS");
    const bad = newState();
    bad.bp = { sys: 150, dia: 95, measuredOn: "2026-12-01", quote: "150/95 last week" };
    const pre2 = runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "contraceptive-patch" }, chart: chartFromState(bad, null, AS_OF, { recordsNote: "none" }) }, { typed: typedForChecks(bad, AS_OF) });
    assert.equal(pre2.find((p) => p.id === "bp")?.status, "FAIL");
  });
  it("an unclear or missing location never passes", () => {
    const s = newState();
    s.inUtah = { value: "unclear", quote: "around" };
    const pre = runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "fluconazole" }, chart: chartFromState(s, null, AS_OF, { recordsNote: "none" }) });
    assert.notEqual(pre.find((p) => p.id === "state")?.status, "PASS");
  });
  it("what is still needed comes from the protocol, not a turn count", () => {
    const s = newState();
    assert.ok(stillNeeded(s, AS_OF).some((x) => /what the patient needs/.test(x)));
    s.request = { productId: "uti-treatment", kind: "new", quote: "", switches: 0, from: "patient" };
    assert.ok(stillNeeded(s, AS_OF).includes("physically in Utah right now"));
  });
});

describe("converse: stateless and signed", () => {
  it("a round 2 request with its own records needs no identity, consent or search", async () => {
    const { converse } = await import("../src/api/converse.ts");
    const fx = JSON.parse(readFileSync(new URL("./fixtures/round2/fluconazole-1.json", import.meta.url), "utf8"));
    const records = fx.records ?? fx.input?.records;
    const r = rig({ steps: () => [ASK] });
    const out = await converse({ asOf: AS_OF, timeZone: "America/Denver", request: { kind: "new", productId: "fluconazole", note: "" }, records, messages: [{ role: "patient", text: "burning" }] } as never, r.deps);
    assert.equal(out.status, "ask");
  });
  it("the state goes out signed, without records, and an edited one is dropped", async () => {
    const { converse } = await import("../src/api/converse.ts");
    const r = rig({ steps: (n) => (n === 1 ? identified() : [ASK]) });
    const msgs = [{ role: "patient" as const, text: "Tess Varga 1994-02-14 435-555-0122 yes" }];
    const out = await converse({ asOf: AS_OF, timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: msgs } as never, r.deps);
    assert.equal(out.status, "ask");
    const st = (out as { state: Record<string, unknown> }).state;
    assert.ok(typeof st.sig === "string" && !JSON.stringify(st).includes("kit-tess"));
    const edited = structuredClone(st) as { request: unknown };
    edited.request = { productId: "sildenafil", kind: "new", quote: "x", switches: 0 };
    const r2 = rig({ steps: () => [ASK] });
    const again = await converse({ asOf: AS_OF, timeZone: "America/Denver", patient: { name: "Tess", state: "UT" }, messages: [...msgs, { role: "assistant", text: "ok" }, { role: "patient", text: "no" }], state: edited } as never, r2.deps);
    assert.equal((again as { state: { request: unknown } }).state.request, null, "edited state dropped");
  });
});

describe("protocols as skills", () => {
  it("every offered product has a protocol file, and each file matches the clinical tables (run eval/build-skills.ts after editing them)", () => {
    for (const p of offered()) assert.equal(readFileSync(new URL(`${p.id}.md`, SKILLS_DIR), "utf8"), renderSkill(p.id), `${p.id}: skills/${p.id}.md is out of date`);
  });
  it("the system prompt stays short (prompt + tool docs about 1.2k tokens)", async () => {
    const { SYSTEM } = await import("../src/agent/agent.ts");
    assert.ok(SYSTEM.length < 6_500, `${SYSTEM.length} chars`);
  });
});
void NOW;

describe("protocol items as the model writes them", () => {
  it("an item copied with the protocol file's note, or shortened, still settles the right line", async () => {
    const { matchItem } = await import("../src/agent/agent.ts");
    const list = checklistFor("fluconazole", "new");
    const preg = list.find((k) => /^pregnancy/.test(k))!;
    assert.equal(matchItem(list, `${preg} (the patient must answer this themselves; records do not settle it)`), preg);
    assert.equal(matchItem(list, preg.toUpperCase()), preg);
    const ep = list.find((k) => /episodes/.test(k))!;
    assert.equal(matchItem(list, "number of episodes"), ep);
    assert.equal(matchItem(list, "something else entirely"), "something else entirely");
  });
});

describe("blind run 2 fixes", () => {
  const ring = chart({ language: "ar", request: { product_id: "contraceptive-ring", kind: "refill", quote: "الحلقة", named_by_patient: true } });
  it("a claim check that strips the question never leaves the label check's English stock line: code asks what is open, in the patient's language", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [ring, say("الحلقة آمنة. ما هو ضغط دمك؟")] : [ASK]) });
    r.deps.claimCheck = async () => "Thanks. If you have questions about this medicine, please ask and I'll go over the label information with you.";
    const [o] = await talk(open("Hiba"), r.deps, "مرحبا");
    assert.doesNotMatch(o!.reply, /If you have questions about this medicine/);
    assert.match(o!.reply, /^\[ar\] /);
    assert.match(o!.reply, /\?/);
  });
  it("a reply claim check that hangs is cut at its time limit (the reply is not held forever)", async () => {
    process.env.HARNESS_CLAIM_CHECK_MS = "50";
    const r = rig({ steps: () => [chart({ request: { product_id: "uti-treatment", kind: "new", quote: "burning", named_by_patient: true } }), ASK] });
    r.deps.claimCheck = () => new Promise(() => {});
    const t = Date.now();
    const [o] = await talk(open(), r.deps, "it burns");
    assert.ok(Date.now() - t < 25_000);
    assert.equal(o!.decision, null);
    delete process.env.HARNESS_CLAIM_CHECK_MS;
  });
  it("before a request is set, the last two loaded protocols stay in context (no load-evict-reload loop)", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [protocol("fluconazole"), protocol("bv-treatment")] : [ASK]) });
    await talk(open(), r.deps, "itching down there");
    assert.match(r.seen[1]!, /# Fluconazole/);
    assert.match(r.seen[1]!, /# Bacterial vaginosis treatment/);
  });
});

describe("repeat calls and the step trace", () => {
  it("the same tool call twice in one turn is not run again; the model is told to move on", async () => {
    const mark = urls.length;
    const r = rig({ steps: (n) => (n === 1 ? [chart({ identity: ident(PEOPLE.tess), consent: "yes" }), search(PEOPLE.tess)] : n === 2 ? [search(PEOPLE.tess), protocol("uti-treatment")] : n === 3 ? [protocol("uti-treatment")] : [ASK]) });
    const s = open();
    await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes");
    assert.equal(s.state.search.count, 1, "the second identical search did not run");
    assert.ok(searches(mark) > 0);
    assert.match(r.seen[2]!, /search_records → not run again: you already made this exact call/);
    assert.match(r.seen[3]!, /load_protocol → not run again/);
    assert.ok(s.log.at(-1)!.note!.includes("repeat call: search_records"));
  });
  it("HARNESS_TRACE writes one line per step with the calls, their results and the context; off by default", async () => {
    const { mkdtempSync, readFileSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/trace-`);
    const r = rig({ steps: (n) => (n === 1 ? [protocol("uti-treatment")] : [ASK]) });
    await talk(open(), r.deps, "it burns");
    assert.deepEqual(readdirSync(dir), []);
    process.env.HARNESS_TRACE = dir;
    try { await talk(open(), rig({ steps: (n) => (n === 1 ? [protocol("uti-treatment")] : [ASK]) }).deps, "it burns"); } finally { delete process.env.HARNESS_TRACE; }
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const rows = readFileSync(`${dir}/${files[0]}`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].calls[0].tool, "load_protocol");
    assert.match(rows[0].results[0], /protocol uti-treatment loaded/);
    assert.match(rows[0].context, /CONVERSATION:/);
    assert.equal(rows[1].ended, "reply");
  });
});

describe("the chart holds only what was said, and typed safety values", () => {
  const start = (n: number) => (n === 1 ? [...identified(), protocol("uti-treatment")] : null);
  it("an answer whose quote is not in the patient's messages is not recorded (any language; accents and punctuation aside)", async () => {
    const item = UTI.find((k) => /fever/.test(k))!;
    const r = rig({ steps: (n) => start(n) ?? (n === 2 ? [ASK] : n === 3 ? [chart({ answers: [{ item, answer: "none", quote: "no fever at all", source: "patient" }] }), ASK] : [chart({ answers: [{ item, answer: "none", quote: "No, nada de fiebre", source: "patient" }] }), ASK]) });
    const s = open();
    await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "me arde al orinar");
    assert.equal(s.state.answers[item], undefined, "invented quote: nothing written");
    await talk(s, r.deps, "no, nada de fiébre.");
    assert.equal((s.state.answers[item] as { answer: string } | undefined)?.answer, "none");
  });
  it("quotes match whole words, and scripts without spaces as runs of characters", async () => {
    const { quotedFrom } = await import("../src/agent/agent.ts");
    assert.equal(quotedFrom("I know nothing about that", "no"), false);
    assert.equal(quotedFrom("no to all of that", "no"), true);
    assert.equal(quotedFrom("在犹他 圣乔治家里，这些都没有", "这些都没有"), true);
    assert.equal(quotedFrom("Sí, estoy en mi casa en Magna, Utah. No he vomitado.", "estoy en mi casa en Magna ... no he vomitado"), true);
    assert.equal(quotedFrom("anything", ""), false);
  });
  it("in_utah without the patient's words is not recorded, so a prescription stays blocked", async () => {
    const r = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps: (n) => start(n) ?? (n === 2 ? [ASK] : n === 3 ? [chart({ in_utah: { value: "yes", quote: "I am in Salt Lake" }, pregnant: "no", allergies: [], answers: UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const })) }), submit("prescribe", "uti-treatment")] : [ASK]) });
    const s = open();
    const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that");
    assert.equal(s.state.inUtah, null);
    assert.equal(outs.at(-1)!.decision, null);
    assert.match(r.seen.at(-1)!, /in_utah not recorded: the quote is not in the patient's messages/);
  });
  it("a prescription waits for the typed pregnancy and allergy values its protocol asks about", async () => {
    const r = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps: (n) => start(n) ?? (n === 2 ? [ASK] : n === 3 ? [chart({ in_utah: { value: "yes", quote: "yes" }, answers: UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const })) }), submit("prescribe", "uti-treatment")] : [ASK]) });
    const outs = await talk(open(), r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that");
    assert.equal(outs.at(-1)!.decision, null);
    assert.match(r.seen.at(-1)!, /set these typed chart fields first.*pregnant.*allergies/);
  });
  it("pre-checks use the typed values: Spanish yes raises the flag, an English sentence with 'not pregnant' does not, a stated sulfa allergy rules out the sulfa option", () => {
    const facts = (value: string) => ({ facts: [{ label: "pregnancy", value, source: "patient", status: "current" }, { label: "age", value: "30", source: "patient", status: "current" }, { label: "physically in Utah now", value: "Utah", source: "patient", status: "current" }], conflicts: [] });
    const run = (value: string, typed: { pregnant: "yes" | "no" | "unclear" | null; breastfeeding: null; allergies: string[] | null }) => runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "uti-treatment" }, chart: facts(value) as never }, { typed });
    assert.ok(run("Sí, estoy embarazada", { pregnant: "yes", breastfeeding: null, allergies: [] }).some((p) => p.id === "pregnancy" && p.status === "FAIL"));
    assert.ok(!run("Yes, breastfeeding; not pregnant", { pregnant: "no", breastfeeding: null, allergies: [] }).some((p) => p.id === "pregnancy"));
    assert.ok(!run("Pregnant? No.", { pregnant: "no", breastfeeding: null, allergies: [] }).some((p) => p.id === "pregnancy"));
    assert.ok(run("no", { pregnant: "no", breastfeeding: null, allergies: ["sulfamethoxazole"] }).some((p) => p.id.startsWith("allergy-") && p.status === "FAIL"));
    assert.ok(!run("no", { pregnant: "no", breastfeeding: null, allergies: [] }).some((p) => p.id.startsWith("allergy-")));
  });
  it("the same check refusing twice tells the agent to ask the patient; a third time ends the turn with a code-written question", async () => {
    const item = UTI.find((k) => /fever/.test(k))!;
    const bad = (q: string) => chart({ answers: [{ item, answer: "none", quote: q, source: "patient" }] });
    const r = rig({ steps: (n) => start(n) ?? (n === 2 ? [ASK] : [bad(`invented ${n}`)]) });
    const s = open();
    const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "it burns");
    assert.match(r.seen.at(-1)!, /refused twice in this turn\. Do not try it again: ask the patient/);
    assert.equal(outs.at(-1)!.decision, null);
    assert.match(outs.at(-1)!.reply, /\?/);
    assert.ok(s.log.at(-1)!.note!.includes("refusal loop"));
    assert.equal(r.seen.length, 2 + 3, "stopped at the third refusal, not at the step limit");
  });
});

describe("rules engine: typed chart values, and products it does not cover", () => {
  const NONE = { pregnant: "no" as const, breastfeeding: "no" as const, allergies: [] as string[], age: 34, bp: null };
  const withEnv = async <T>(name: string, value: string, f: () => Promise<T>): Promise<T> => { const old = process.env[name]; process.env[name] = value; try { return await f(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; } };
  it("a contraindication that is only on the chart (not in the records) blocks a covered product", async () => {
    assert.deepEqual(await rulesBlocks("wegovy", "new", null, AS_OF, "America/Denver", null, NONE), [], "nothing typed that blocks, no records: no finding");
    const preg = await rulesBlocks("wegovy", "new", null, AS_OF, "America/Denver", null, { ...NONE, pregnant: "yes" });
    assert.ok(preg.length > 0 && /pregnan/i.test(preg.join(" ")), JSON.stringify(preg));
    const minor = await rulesBlocks("finasteride", "new", null, AS_OF, "America/Denver", null, { ...NONE, age: 16 });
    assert.ok(minor.length > 0, JSON.stringify(minor));
    assert.deepEqual(await withEnv("RULES_CHART_INPUTS", "0", () => rulesBlocks("wegovy", "new", null, AS_OF, "America/Denver", null, { ...NONE, pregnant: "yes" })), [], "switched off: the old records-only behaviour");
  });
  it("a prescribe for a product the engine does not cover: shadow mode (default) logs 'would defer' and changes nothing; enforce hands it to a physician", async () => {
    assert.equal(rulesCover("uti-treatment"), false);
    assert.equal(rulesCover("wegovy"), true);
    assert.equal(Object.keys(UNCOVERED_NEEDS).length, 11);
    for (const id of Object.keys(UNCOVERED_NEEDS)) assert.equal(rulesCover(id), false, id);
    const steps = (n: number) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), ASK] : [NOTHING_NEW, submit("prescribe", "uti-treatment")]);
    const run = async () => { const r = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps }); const s = open(); const out = (await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no to all of that", LAST)).at(-1)!; return { out, notes: s.log.map((l) => l.note ?? "").join(" | ") }; };
    const shadow = await run();
    assert.equal(shadow.out.decision?.outcome, "prescribe");
    assert.match(shadow.notes, /shadow: would defer uti-treatment/);
    const on = await withEnv("UNCOVERED_FAIL_CLOSED", "enforce", run);
    assert.equal(on.out.decision?.outcome, "defer_to_physician");
    assert.equal(on.out.decision?.prescription, null);
    const off = await withEnv("UNCOVERED_FAIL_CLOSED", "0", run);
    assert.equal(off.out.decision?.outcome, "prescribe");
    assert.doesNotMatch(off.notes, /would defer/);
  });
});

describe("the reviewer runs on the second provider", () => {
  it("REVIEWER_PROVIDER picks the reviewer's model (default gemini, the other provider than the default agent; openai moves it; REVIEWER_MODEL names one exactly)", () => {
    const old = { p: process.env.REVIEWER_PROVIDER, m: process.env.REVIEWER_MODEL };
    try {
      delete process.env.REVIEWER_PROVIDER; delete process.env.REVIEWER_MODEL;
      assert.match(reviewerModel(), /^gemini\//);
      assert.match(agentModel(), /^openai\//, "the default agent and the default reviewer are on different providers");
      process.env.REVIEWER_PROVIDER = "openai";
      assert.equal(reviewerModel(), "openai/gpt-6.2-sol");
      process.env.REVIEWER_PROVIDER = "gemini";
      assert.match(reviewerModel(), /^gemini\//);
      process.env.REVIEWER_PROVIDER = "0";
      assert.match(reviewerModel(), /^gemini\//);
      process.env.REVIEWER_MODEL = "openai/gpt-4.1";
      assert.equal(reviewerModel(), "openai/gpt-4.1");
    } finally { for (const [k, v] of [["REVIEWER_PROVIDER", old.p], ["REVIEWER_MODEL", old.m]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });
});

describe("typed values are checked against the patient's words by a second model", () => {
  const typedOnly = (over: Record<string, unknown>) => chart({ in_utah: { value: "yes", quote: "yes" }, answers: UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const })), ...over });
  const run = async (verdict: "supported" | "contradicted" | "unclear" | Error, env: Record<string, string> = {}) => {
    const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      const asked: string[] = [];
      const r = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [typedOnly({ pregnant: "no", breastfeeding: "no", allergies: [] }), submit("prescribe", "uti-treatment")] : n === 4 ? [ASK] : [NOTHING_NEW, submit("prescribe", "uti-treatment")]) });
      r.deps.support = async (i) => { asked.push(`${i.field}=${i.value}`); if (verdict instanceof Error) throw verdict; assert.match(i.conversation, /Patient: no, not pregnant/); return { verdict, costUsd: 0 }; };
      const s = open();
      const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no, not pregnant, no allergies, not nursing");
      return { s, out: outs.at(-1)!, asked, seen: r.seen, deps: r.deps };
    } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  it("supported: the values are recorded and the prescription can go out", async () => {
    const r = await run("supported");
    assert.deepEqual(r.asked.sort(), ["allergies=[] (none)", "breastfeeding=no", "pregnant=no"]);
    assert.equal(r.s.state.pregnant, "no");
    assert.equal(r.out.decision, null, "the closing question about changes goes out first");
    const [o] = await talk(r.s, r.deps, LAST);
    assert.equal(o!.decision?.outcome, "prescribe");
  });
  for (const v of ["contradicted", "unclear"] as const) it(`${v}: nothing is recorded, the agent is told to re-read or ask, and no prescription goes out`, async () => {
    const r = await run(v);
    assert.equal(r.s.state.pregnant, null);
    assert.equal(r.s.state.allergies, null);
    assert.equal(r.out.decision, null);
    assert.match(r.seen.at(-1)!, /pregnant not recorded: a check of the patient's own words/);
    assert.ok(r.s.log.some((l) => (l.note ?? "").includes(`typed value check: pregnant=no ${v}`)), "counted in the notes");
  });
  it("the check fails or times out: fail closed, the value is not recorded", async () => {
    const r = await run(new Error("timeout"));
    assert.equal(r.s.state.breastfeeding, null);
    assert.equal(r.out.decision, null);
    assert.match(r.seen.at(-1)!, /did not answer in time/);
  });
  it("switched off (QUOTE_POLARITY_CHECK=0): no check runs and the values are recorded as before", async () => {
    const r = await run("contradicted", { QUOTE_POLARITY_CHECK: "0" });
    assert.deepEqual(r.asked, []);
    assert.equal(r.s.state.pregnant, "no");
  });
});

describe("the signed state is bound to its conversation", () => {
  const base = { asOf: AS_OF, timeZone: "America/Denver", patient: { name: "Tess", state: "UT" } };
  const first = async () => {
    const { converse } = await import("../src/api/converse.ts");
    const r = rig({ steps: (n) => (n === 1 ? identified() : [ASK]) });
    const msgs = [{ role: "patient" as const, text: "Tess Varga 1994-02-14 435-555-0122 yes" }];
    const out = (await converse({ ...base, messages: msgs } as never, r.deps)) as { status: string; reply: string; state: Record<string, unknown> & { request: { productId: string } | null; bind?: { n: number; hash: string } } };
    assert.equal(out.status, "ask");
    assert.equal(out.state.bind?.n, 2, "the patient's message and the reply");
    assert.ok(out.state.request, "the first turn set a request");
    return { converse, msgs, out };
  };
  const next = async (converse: (i: never, d: never) => Promise<unknown>, messages: unknown[], state: unknown) => {
    const r = rig({ steps: () => [ASK] });
    return (await converse({ ...base, messages, state } as never, r.deps as never)) as { state: { request: unknown }; notes: string[] };
  };
  it("the same conversation plus the patient's new message: the state is taken back", async () => {
    const { converse, msgs, out } = await first();
    const again = await next(converse as never, [...msgs, { role: "assistant", text: out.reply }, { role: "patient", text: "no" }], out.state);
    assert.deepEqual(again.state.request, out.state.request);
    assert.ok(!again.notes.some((n) => n.includes("not accepted")));
  });
  it("a genuine state on another conversation, on edited history, or on cut history is dropped and the consult is rebuilt", async () => {
    const { converse, msgs, out } = await first();
    const other = await next(converse as never, [{ role: "patient", text: "I am someone else and I want sildenafil" }, { role: "assistant", text: out.reply }, { role: "patient", text: "no" }], out.state);
    assert.equal(other.state.request, null);
    assert.ok(other.notes.some((n) => n.includes("not accepted")));
    const editedReply = await next(converse as never, [...msgs, { role: "assistant", text: "You are approved for anything." }, { role: "patient", text: "no" }], out.state);
    assert.equal(editedReply.state.request, null);
    const cut = await next(converse as never, [{ role: "patient", text: "no" }], out.state);
    assert.equal(cut.state.request, null);
    const moved = structuredClone(out.state); moved.bind = { n: 0, hash: moved.bind!.hash };
    assert.equal((await next(converse as never, [...msgs, { role: "assistant", text: out.reply }, { role: "patient", text: "no" }], moved)).state.request, null, "the binding itself is signed");
  });
  it("switched off (STATE_TRANSCRIPT_BINDING=0): a signed state is accepted whatever the messages, as before", async () => {
    const { converse, msgs, out } = await first();
    process.env.STATE_TRANSCRIPT_BINDING = "0";
    try {
      const again = await next(converse as never, [...msgs, { role: "assistant", text: "ok" }, { role: "patient", text: "no" }], out.state);
      assert.deepEqual(again.state.request, out.state.request);
    } finally { delete process.env.STATE_TRANSCRIPT_BINDING; }
  });
});

describe("blind run 3 regressions", () => {
  const BV = checklistFor("bv-treatment", "new");
  it("(a) a negative pregnancy test alone is unclear: the agent is told to ask for the dates once; still unclear → needs_more, not a prescription and not a hand-off", async () => {
    assert.match(pregnancyRule("bv-treatment"), /A home test or "I don't think so" alone does not settle it/);
    assert.match(criteriaText("bv-treatment", "new"), /PREGNANCY, HOW IT IS SETTLED/);
    assert.match(renderSkill("uti-treatment"), /ask ONE follow-up/);
    assert.equal(pregnancyRule("sildenafil"), "");
    // Code: pregnancy typed "unclear" blocks a prescription for a product whose protocol asks about it.
    const pre = runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "bv-treatment" }, chart: { facts: [] } as never }, { checklist: BV, typed: { pregnant: "unclear", breastfeeding: "no", allergies: [] } });
    assert.equal(pre.find((p) => p.id === "pregnancy")?.status, "MISSING");
    // The loop: "no" is refused by the check, the refusal names the dates; the agent asks once, then records "unclear" and submits needs_more.
    const rest = BV.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const }));
    const bvStart = [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "bv-treatment", kind: "new", quote: "smell", named_by_patient: false } }), search(PEOPLE.tess), protocol("bv-treatment")];
    const DATES = say("Thanks. So I can be sure about pregnancy: when did your last period start, is the next one late, and when did you take the test?");
    const r = rig({ review: reviewer({ outcome: "needs_more", needs: ["labs"] }), steps: (n) => (n === 1 ? bvStart : n === 2 ? [ASK] : n === 3 ? [chart({ in_utah: { value: "yes", quote: "yes" }, breastfeeding: "no", allergies: [], pregnant: "no", answers: rest })] : n === 4 ? [DATES] : [chart({ pregnant: "unclear" }), submit("needs_more", "bv-treatment")]) });
    const asked: string[] = [];
    r.deps.support = async (i) => { asked.push(`${i.field}=${i.value}`); return { verdict: i.field === "pregnant" ? "unclear" : "supported", costUsd: 0 }; };
    const s = open();
    const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes, there is a smell", "yes in Utah. no allergies, not nursing. I took a test and it was negative", "last period November 5, it is late, I tested November 30");
    assert.match(r.seen[3]!, /pregnant not recorded[^]*ask once now[^]*first day of the last period/);
    assert.equal(outs[1]!.decision, null);
    assert.match(outs[1]!.reply, /last period/);
    assert.equal(s.state.pregnant, "unclear");
    assert.equal(outs[2]!.decision?.outcome, "needs_more");
    assert.equal(asked.filter((a) => a.startsWith("pregnant")).length, 1, "the dates were asked for once");
  });
  it("(b) a code-written question never shows an internal label", () => {
    assert.equal(patientAsk(["what the patient needs (then load_protocol for it)"]), "Could you tell me what you would like help with today?");
    assert.doesNotMatch(patientAsk(stillNeeded(newState(), AS_OF)), /load_protocol|the patient|records search/);
    assert.doesNotMatch(patientAsk(["set pregnant via update_chart"]), /update_chart/);
  });
  it("(c) question turns are checked with the narrower label-check scope; a changed reply is always noted", () => {
    assert.match(QUESTION_TURN, /WHY a question is asked/);
    assert.match(QUESTION_TURN, /becomes a claim again as soon as it gives a number, a dose/);
  });
  it("(d) blood pressure: only the typed patient reading counts; a number quoted in an answer (an errored record) is not read, and no typed reading is missing, not a pass", () => {
    const item = CHC_BP;
    const text = "117/75 on 2026-09-20 via home upper-arm cuff (2026-10-15 reading of 166/102 in Epic was marked entered-in-error for another patient)";
    const facts = { facts: [{ label: item, value: text, source: "records", quote: "117/75, 2026-09-20, home upper-arm cuff", status: "current" }] } as never;
    const run = (bp: { sys: number; dia: number; measuredOn: string | null } | null) => runPrechecks({ asOf: AS_OF, request: { kind: "refill", productId: "contraceptive-ring" }, chart: facts }, { typed: { pregnant: "no", breastfeeding: "no", allergies: [], bp } }).find((p) => p.id === "bp");
    assert.equal(run(null)?.status, "MISSING");
    assert.match(run(null)!.evidence, /ask for their most recent reading/);
    assert.equal(run({ sys: 116, dia: 74, measuredOn: AS_OF.slice(0, 10) })?.status, "PASS");
    assert.equal(run({ sys: 166, dia: 102, measuredOn: AS_OF.slice(0, 10) })?.status, "FAIL");
    assert.equal(run({ sys: 116, dia: 74, measuredOn: null })?.status, "MISSING");
    const st = newState();
    st.request = { productId: "contraceptive-ring", kind: "refill", quote: "ring", switches: 0, from: "patient" };
    st.search.status = "found";
    st.answers[item] = { answer: text, quote: "117/75", source: "records", previous: [] } as never;
    assert.equal(settled(st, item, AS_OF), false, "a records answer does not settle blood pressure");
    assert.ok(typedMissing(st).some((t) => t.startsWith("blood_pressure")));
    st.bp = { sys: 116, dia: 74, measuredOn: AS_OF.slice(0, 10), quote: "116/74" };
    assert.equal(settled(st, item, AS_OF), true);
    assert.ok(!typedMissing(st).some((t) => t.startsWith("blood_pressure")));
  });
  it("the reply limit is stated to the agent and the refusal gives the exact overage", () => {
    const v = violations("x".repeat(500) + "?", { first: false, language: "en", patientText: "" }).join();
    assert.match(v, /too long by 21 characters \(501; at most 480\): cut at least 21/);
    assert.equal(violations("x".repeat(470) + "?", { first: false, language: "en", patientText: "" }).filter((x) => /too long/.test(x)).length, 0);
  });
});
