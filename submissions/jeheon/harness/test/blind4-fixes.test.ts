// Regressions from the fourth blind run ($0, scripted model steps): a lab on file is not asked
// about again, a hand-off with an empty chart, a reviewer decision lost to the time limit, and a
// pregnancy answer that an IUD or a clinic test already settles.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { SYSTEM } from "../src/agent/agent.ts";
import { SKILLS_DIR } from "../src/agent/skills.ts";
import { newState, settled, stillNeeded } from "../src/agent/state.ts";
import { checklistFor, LAB_CHANGE_ITEM, LAB_RULE, labGated, PREGNANCY_RULE } from "../src/stagea/checklist.ts";
import { needsPatientAnswer } from "../src/stagea/coverage.ts";
import { QUESTION_TURN } from "../src/label-check.ts";
import { criteriaText } from "../src/stageb/decide.ts";
import { AS_OF, chart, ident, NITRO, open, PEOPLE, protocol, reviewer, rig, say, startRecords, stopRecords, submit, talk } from "./kit.ts";

before(startRecords);
after(stopRecords);
const UTI = checklistFor("uti-treatment", "new");
const answers = UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const }));
const first = [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "uti-treatment", kind: "new", quote: "burns when I pee", named_by_patient: true } }), protocol("uti-treatment")];
const all = chart({ in_utah: { value: "yes", quote: "no" }, pregnant: "no", breastfeeding: "no", allergies: [], answers });
/** The closing question about changes: code adds it to the reply sent once the other items are
 *  answered (MORE), and the patient's answer (LAST) is typed in `recency`. */
const MORE = say("Thanks. Could you tell me a bit more?");
const LAST = "nothing else";
const NOTHING_NEW = chart({ recency: { value: "none", detail: "", quote: LAST } });

describe("a lab value on file is a past value", () => {
  it("products decided on a lab ask what happened since it; others do not", () => {
    for (const [id, kind] of [["metformin", "new"], ["metformin", "refill"], ["testosterone", "new"], ["testosterone", "refill"]] as const) {
      assert.ok(labGated(id, kind), `${id} ${kind}`);
      assert.ok(checklistFor(id, kind).includes(LAB_CHANGE_ITEM), `${id} ${kind}`);
      assert.ok(criteriaText(id, kind).includes(LAB_RULE), `${id} ${kind}`);
    }
    for (const id of ["uti-treatment", "contraceptive-ring", "wegovy", "sildenafil", "fluconazole"]) {
      assert.ok(!checklistFor(id, "new").includes(LAB_CHANGE_ITEM), id);
      assert.ok(!criteriaText(id, "new").includes(LAB_RULE), id);
    }
    assert.match(readFileSync(new URL("metformin.md", SKILLS_DIR), "utf8"), /since the most recent lab result on record/);
  });
  it("only the patient settles it, through the typed field: an answer taken from the records, or a free-text answer, leaves it open", () => {
    assert.equal(needsPatientAnswer(LAB_CHANGE_ITEM), true);
    const s = newState();
    s.request = { productId: "metformin", kind: "new", quote: "metformin", switches: 0, from: "patient" };
    s.search.status = "found";
    s.answers[LAB_CHANGE_ITEM] = { answer: "eGFR 103 in November", quote: "eGFR 103", source: "records", previous: [] } as never;
    assert.equal(settled(s, LAB_CHANGE_ITEM, AS_OF), false);
    assert.ok(stillNeeded(s, AS_OF, true).includes(LAB_CHANGE_ITEM));
    s.answers[LAB_CHANGE_ITEM] = { answer: "no illness, no other tests", quote: "no", source: "patient", previous: [] } as never;
    assert.equal(settled(s, LAB_CHANGE_ITEM, AS_OF), false, "a free-text answer does not settle it");
    s.recency = { value: "none", detail: "", quote: "no" };
    assert.equal(settled(s, LAB_CHANGE_ITEM, AS_OF), true);
  });
});

describe("shared texts", () => {
  it("the agent answers who reads the chat as a fact and does not offer a choice of a doctor", () => {
    assert.match(SYSTEM, /never ask them to choose between you and a doctor/);
    assert.match(SYSTEM, /wants_human is only for a patient who asks for a human in their own words/);
  });
  it("pregnancy is settled by an on-time period with an IUD or implant in place, or a clinic test; a home test alone still is not", () => {
    assert.match(PREGNANCY_RULE, /last period came on time and is not overdue AND either a long-acting method is in place \(a copper or hormonal IUD, or an implant\) or a pregnancy test done at a clinic or lab since that period was negative/);
    assert.match(PREGNANCY_RULE, /A home test or "I don't think so" alone does not settle it/);
    assert.ok(criteriaText("sti-treatment", "new").includes(PREGNANCY_RULE));
  });
});

describe("endings", () => {
  it("a hand-off the patient asked for carries the chart built so far, not an empty one", async () => {
    const r = rig({ steps: (n) => (n === 1 ? first : n === 2 ? [say("Thanks. Could you tell me a bit more?")] : [chart({ wants_human: true, in_utah: { value: "yes", quote: "I want a doctor" } }), submit("defer_to_physician")]) });
    const s = open();
    const out = (await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "I want a doctor")).at(-1)!;
    assert.equal(out.decision?.outcome, "defer_to_physician");
    assert.ok(s.chart && s.chart.facts.length > 0, "the hand-off has a chart");
    assert.ok(s.chart!.facts.some((f) => /Request/.test(f.label)));
  });
  it("the model fails after the reviewer said more is needed: the consult ends on the reviewer's decision, with the chart", async () => {
    const r = rig({ review: reviewer({ outcome: "needs_more", needs: ["labs"] }), steps: (n) => (n === 1 ? first : n === 2 ? [MORE] : n === 3 ? [all, MORE] : n === 4 ? [NOTHING_NEW, submit("prescribe", "uti-treatment")] : new Error("model down")) });
    const s = open();
    const out = (await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no", LAST)).at(-1)!;
    assert.equal(out.decision?.outcome, "needs_more", s.log.map((l) => l.note ?? "").join(" | "));
    assert.deepEqual(out.decision?.needs, ["labs"]);
    assert.equal(out.decision?.prescription, null);
    assert.ok(s.chart && s.chart.facts.length > 0);
  });
  it("the same failure after the reviewer wanted to prescribe is still a hand-off: no prescription without the agent", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? first : n === 2 ? [MORE] : n === 3 ? [all, MORE] : n === 4 ? [NOTHING_NEW] : n === 5 ? [submit("needs_more", "uti-treatment", ["labs"])] : new Error("model down")) });
    const s = open();
    const out = (await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no", LAST)).at(-1)!;
    assert.equal(rev.calls, 1, "the reviewer was reached");
    assert.notEqual(out.decision?.outcome, "prescribe");
    assert.equal(out.decision?.prescription ?? null, null);
  });
});

describe("fifth blind run: a consult that stops at the first unsettled answer", () => {
  it("needs_more is refused while the patient has not been asked open items, every time: no count after which it is accepted", async () => {
    const r = rig({ review: reviewer({ outcome: "needs_more", needs: ["labs"] }), steps: (n) => (n === 1 ? first : n === 2 ? [say("Thanks. Could you tell me a bit more?")] : n === 3 ? [chart({ pregnant: "unclear" }), submit("needs_more", "uti-treatment", ["labs"])] : n === 4 ? [say("A few more questions first?")] : n === 5 ? [submit("needs_more", "uti-treatment", ["labs"])] : n === 6 ? [say("And one more?")] : [submit("needs_more", "uti-treatment", ["labs"])]) });
    const s = open();
    const outs = await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "I took a test, negative", "ok", "ok");
    assert.equal(outs[1]!.decision ?? null, null, "first needs_more refused: the agent asks instead");
    assert.match(r.seen.join("\n"), /refused: the patient has not been asked these yet/);
    assert.equal(outs[2]!.decision ?? null, null, "second refused");
    assert.equal(outs[3]!.decision ?? null, null, "third refused as well");
    assert.ok(s.state.needsMoreRefusals >= 3, `refused ${s.state.needsMoreRefusals} times`);
  });
  it("needs_more with every item asked goes straight through", async () => {
    const r = rig({ review: reviewer({ outcome: "needs_more", needs: ["labs"] }), steps: (n) => (n === 1 ? first : n === 2 ? [MORE] : n === 3 ? [all, MORE] : [NOTHING_NEW, submit("needs_more", "uti-treatment", ["labs"])]) });
    const s = open();
    const out = (await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", "no", LAST)).at(-1)!;
    assert.equal(out.decision?.outcome, "needs_more");
    assert.equal(s.state.needsMoreRefusals, 0);
  });
  it("the claim check keeps the product's name and kind in an offer", () => {
    assert.match(QUESTION_TURN, /offers the patient another product, the product's name and the plain word for what kind it is \(estrogen-free/);
  });
});
