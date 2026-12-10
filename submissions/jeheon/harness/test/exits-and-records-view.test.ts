// Offline ($0, scripted model). Three things code decides before or after the model speaks:
// an ending that is not legal yet is not offered to the model; the records enter through one
// filtered view (rows the record itself voids never reach the agent, the reviewer or a check);
// and every ending carries one typed reason.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { openEndings, openSession, type Session, stepSchema } from "../src/agent/agent.ts";
import { EXIT_REASONS } from "../src/agent/state.ts";
import { cleanRecords, digestInhouseRecords, renderDigest, voidedWhy } from "../src/inhouse/records.ts";
import { checklistFor } from "../src/stagea/checklist.ts";
import { chart, ident, NITRO, open, PEOPLE, protocol, reviewer, rig, say, search, startRecords, stopRecords, submit, talk } from "./kit.ts";

before(startRecords);
after(stopRecords);

const UTI = checklistFor("uti-treatment", "new");
const HELLO = "Tess Varga 1994-02-14 435-555-0122 yes";
const ASK = say("Thanks. Could you tell me a bit more?");
const identified = () => [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "uti-treatment", kind: "new", quote: "burning", named_by_patient: true } }), search(PEOPLE.tess)];
const allAnswered = () => chart({ in_utah: { value: "yes", quote: "yes" }, pregnant: "no", breastfeeding: "no", allergies: [], answers: UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no", source: "patient" as const })) });
const notes = (s: Session) => s.log.map((l) => l.note ?? "").join(" | ");
/** The closing question about changes: code adds it to the reply sent once the other items are
 *  answered (ASK again), and the patient's answer to it (LAST) is typed in `recency`. */
const LAST = "nothing else";
const NOTHING_NEW = chart({ recency: { value: "none", detail: "", quote: LAST } });
const withEnv = async (name: string, value: string, f: () => Promise<void> | void) => { const old = process.env[name]; process.env[name] = value; try { await f(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; } };
/** The rig's scripted step, also recording the endings each step was offered. */
const offering = (r: ReturnType<typeof rig>) => { const offered: string[][] = []; const step = r.deps.step!; r.deps.step = (system, user, opts) => { offered.push([...(opts?.endings ?? [])]); return step(system, user, opts); }; return offered; };

describe("an ending that is not legal yet is not offered to the model", () => {
  it("nothing known yet: a prescription is not among the endings; urgent care, a hand-off and a decline always are", () => {
    const e = openEndings(open());
    assert.deepEqual([...e.open].sort(), ["decline", "defer_to_physician", "needs_more", "urgent_care"]);
    assert.deepEqual(e.closed.map((x) => x.outcome), ["prescribe"]);
  });
  it("a request with questions the patient has not been asked: 'more is needed' and the hand-off are closed too, and the context says what opens each", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : [ASK]) });
    const offered = offering(r);
    const s = open();
    await talk(s, r.deps, HELLO, "it burns when I pee");
    assert.deepEqual([...offered.at(-1)!].sort(), ["decline", "urgent_care"]);
    const line = r.seen.at(-1)!.match(/^ENDINGS YOU CAN SUBMIT NOW: .*$/m)![0];
    assert.match(line, /^ENDINGS YOU CAN SUBMIT NOW: decline, urgent_care\. Not open yet: needs_more \(once the patient has been asked: .*fever, chills.*\); prescribe \(once nothing is still needed[^;]*; defer_to_physician \(only when the patient asks for a person in their own words/);
    const e = openEndings(s);
    assert.ok(e.closed.find((x) => x.outcome === "needs_more")!.opens.includes(UTI.find((k) => !/physically in Utah|age 18/.test(k))!.slice(0, 20)));
  });
  it("everything answered and typed, the closing question included: every ending is open but the hand-off, which waits for the patient to ask for a person", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), ASK] : n === 4 ? [NOTHING_NEW] : [submit("prescribe", "uti-treatment")]) });
    const offered = offering(r);
    const outs = await talk(open(), r.deps, HELLO, "no to all of that", LAST);
    assert.deepEqual([...offered.at(-1)!].sort(), ["decline", "needs_more", "prescribe", "urgent_care"]);
    assert.match(r.seen.at(-1)!, /ENDINGS YOU CAN SUBMIT NOW: prescribe, decline, needs_more, urgent_care\. Not open yet: defer_to_physician \(only when the patient asks for a person in their own words/);
    assert.equal(outs.at(-1)!.decision?.outcome, "prescribe");
  });
  it("the step's answer format lists only the open endings, so a closed one is not a valid answer", () => {
    const step = (outcome: string) => ({ thought: "", calls: [{ tool: "submit_decision", chart: null, search: null, protocol: null, reply: null, decision: { outcome, product_id: null, needs: [], rationale: "" } }] });
    const masked = stepSchema(["urgent_care", "defer_to_physician", "decline"]);
    assert.equal(masked.safeParse(step("needs_more")).success, false);
    assert.equal(masked.safeParse(step("prescribe")).success, false);
    assert.equal(masked.safeParse(step("decline")).success, true);
    assert.equal(masked, stepSchema(["decline", "urgent_care", "defer_to_physician"]), "one format per set of endings");
    assert.equal(stepSchema().safeParse(step("prescribe")).success, true);
  });
  it("an ending chosen in the same step as the chart update that opened another is not taken: the model chooses again with all of them", async () => {
    const rev = reviewer({ outcome: "prescribe", prescription: NITRO });
    // Step 4 records the last answer (to the closing question) and, with a prescription not on offer
    // in that step, submits "more is needed".
    const r = rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), ASK] : n === 4 ? [NOTHING_NEW, submit("needs_more", "uti-treatment", ["labs"])] : [submit("prescribe", "uti-treatment")]) });
    const offered = offering(r);
    const s = open();
    const outs = await talk(s, r.deps, HELLO, "no to all of that", LAST);
    assert.ok(!offered[3]!.includes("prescribe"), "step 4 could not choose a prescription");
    assert.match(r.seen.at(-1)!, /submit_decision\(needs_more\) not sent: your chart update in this step opened [a-z_, ]*prescribe/);
    assert.ok(offered[4]!.includes("prescribe"));
    assert.equal(outs.at(-1)!.decision?.outcome, "prescribe");
    assert.match(notes(s), /ending chosen under an outdated list/);
  });
  it("urgent care is never held back by that", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : [allAnswered(), submit("urgent_care")]) });
    const outs = await talk(open(), r.deps, HELLO, "no to all of that, but the pain in my side is unbearable");
    assert.equal(outs.at(-1)!.decision?.outcome, "urgent_care");
  });
  it("a closed ending that arrives anyway (a provider that does not hold to the format) is still refused, every time", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : [submit("needs_more", "uti-treatment", ["labs"])]) });
    const outs = await talk(open(), r.deps, HELLO, "it burns", "still burns", "hello?");
    assert.ok(outs.every((o) => o.decision?.outcome !== "needs_more"));
    assert.match(r.seen.join("\n"), /refused: the patient has not been asked these yet/);
  });
  it("EXIT_MASK=off: every ending is offered again, and the check at submit still refuses", async () => {
    await withEnv("EXIT_MASK", "off", async () => {
      const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : [submit("needs_more", "uti-treatment", ["labs"])]) });
      const offered = offering(r);
      const outs = await talk(open(), r.deps, HELLO, "it burns");
      assert.equal(offered.at(-1)!.length, 5);
      assert.doesNotMatch(r.seen.at(-1)!, /ENDINGS YOU CAN SUBMIT NOW/);
      assert.notEqual(outs.at(-1)!.decision?.outcome, "needs_more");
    });
  });
});

type Row = Record<string, unknown>;
const AS_OF = "2026-12-09T10:00:00-07:00";
const bp = (sys: number, dia: number, date: string, status = "final", note = ""): Row => ({
  resourceType: "Observation", id: `bp-${date}-${sys}`, status, code: { text: "Blood pressure" }, subject: { reference: "Patient/p1" }, effectiveDateTime: date, ...(note ? { note: [{ text: note }] } : {}),
  component: [{ code: { coding: [{ code: "8480-6" }], text: "Systolic" }, valueQuantity: { value: sys, unit: "mmHg" } }, { code: { coding: [{ code: "8462-4" }], text: "Diastolic" }, valueQuantity: { value: dia, unit: "mmHg" } }],
});
const condition = (text: string, verification: string): Row => ({ resourceType: "Condition", id: `c-${text.length}`, subject: { reference: "Patient/p1" }, code: { text }, clinicalStatus: { coding: [{ code: "active" }] }, verificationStatus: { coding: [{ code: verification }] }, recordedDate: "2026-05-01" });
const allergyRow = (text: string, verification = "confirmed"): Row => ({ resourceType: "AllergyIntolerance", id: `a-${text.length}`, patient: { reference: "Patient/p1" }, code: { text }, clinicalStatus: { coding: [{ code: "active" }] }, verificationStatus: { coding: [{ code: verification }] } });
const order = (text: string, status: string): Row => ({ resourceType: "MedicationRequest", id: `m-${text.length}`, subject: { reference: "Patient/p1" }, status, intent: "order", authoredOn: "2026-08-01", medicationCodeableConcept: { text } });
const RECORDS = () => ({
  schemaVersion: "challenge.inhouse-records.v1", care: { journeys: [] },
  epic: { status: "connected", fetchedAt: AS_OF, records: { patient: { resourceType: "Patient", id: "p1" }, linkedPatientIds: [], resources: {
    vitalSignObservations: [bp(118, 76, "2026-09-20"), bp(166, 102, "2026-10-15", "entered-in-error"), bp(171, 109, "2026-10-01", "cancelled")],
    conditions: [condition("Factor V Leiden", "entered-in-error"), condition("Migraine with aura", "refuted"), condition("Seasonal allergic rhinitis", "confirmed")],
    allergies: [allergyRow("Sulfa (rash)"), allergyRow("Penicillin", "entered-in-error")],
    medications: [order("estradiol patch 0.05 mg", "cancelled"), order("sumatriptan 50 mg", "active")],
  } } },
});
const VOIDED = ["166/102", "171/109", "Factor V Leiden", "Migraine with aura", "Penicillin", "estradiol patch 0.05 mg"];
const KEPT = ["118/76", "Seasonal allergic rhinitis", "Sulfa (rash)", "sumatriptan 50 mg"];
const inline = () => openSession("view", { asOf: AS_OF, timeZone: "America/Denver", patient: { name: "Kendra", state: "UT" }, opening: "ring refill" } as never, { request: { kind: "refill", productId: "contraceptive-ring", note: "ring refill" }, inhouse: RECORDS() });

describe("one filtered view of the records", () => {
  it("a row is voided by the record's own status fields only: entered in error, refuted, or a cancelled reading", () => {
    assert.equal(voidedWhy(bp(166, 102, "2026-10-15", "entered-in-error")), "entered in error");
    assert.equal(voidedWhy(bp(166, 102, "2026-10-15", "Entered in Error")), "entered in error");
    assert.equal(voidedWhy(condition("Factor V Leiden", "entered-in-error")), "entered in error");
    assert.equal(voidedWhy(condition("Migraine with aura", "refuted")), "refuted");
    assert.equal(voidedWhy(bp(171, 109, "2026-10-01", "cancelled")), "cancelled");
    assert.equal(voidedWhy(bp(118, 76, "2026-09-20")), null);
    assert.equal(voidedWhy(condition("Hypertension", "provisional")), null, "an unconfirmed diagnosis stays: the patient is asked");
  });
  it("a cancelled medicine order is left out like any cancelled row, and free text is not read here", () => {
    assert.equal(voidedWhy(order("estradiol patch 0.05 mg", "cancelled")), "cancelled");
    assert.equal(voidedWhy(bp(162, 104, "2026-11-13", "final", "entered in error for another patient, voided")), null, "a note is prose: no code reads it");
  });
  it("the records are cleaned once, before anything reads them: voided rows are dropped and only counted; the digest of uncleaned records would still show them", () => {
    const c = cleanRecords(RECORDS());
    const view = { ...digestInhouseRecords(c.records, AS_OF), withheld: c.withheld };
    const text = renderDigest(view);
    for (const v of VOIDED) assert.ok(!text.includes(v), `${v} is not in the view`);
    for (const k of KEPT) assert.ok(text.includes(k), `${k} stays`);
    assert.deepEqual(c.withheld.map((v) => v.why).sort(), ["cancelled", "cancelled", "entered in error", "entered in error", "entered in error", "refuted"]);
    assert.match(text, /6 row\(s\) the record marks as entered in error, refuted, cancelled or not final were left out/);
    const all = digestInhouseRecords(RECORDS(), AS_OF);
    for (const v of VOIDED) assert.ok(renderDigest(all).includes(v), `${v} is in the digest of records that were not cleaned`);
    assert.equal(all.withheld, undefined);
  });
  it("the agent never sees a voided row, and is told the allergies on record are already counted", async () => {
    const r = rig({ steps: () => [ASK] });
    await talk(inline(), r.deps, "hi, I need my ring refill");
    for (const v of VOIDED) assert.ok(!r.seen[0]!.includes(v), `${v} is not in the agent's context`);
    for (const k of KEPT) assert.ok(r.seen[0]!.includes(k), `${k} is in the agent's context`);
    assert.match(r.seen[0]!, /Drug allergies on record \(read-only; code already counts them[^)]*\): Sulfa \(rash\)\n/);
  });
  it("the chart that goes to the reviewer or to a physician holds none of them either", async () => {
    const r = rig({ steps: () => [chart({ wants_human: true }), submit("defer_to_physician")] });
    const s = inline();
    const [o] = await talk(s, r.deps, "please get me a doctor to talk to");
    assert.equal(o!.decision?.outcome, "defer_to_physician");
    const facts = JSON.stringify(s.chart);
    for (const v of VOIDED) assert.ok(!facts.includes(v), `${v} is not on the chart`);
    assert.ok(facts.includes("Sulfa (rash)") && facts.includes("118/76"));
  });
  it("RECORDS_VOID_FILTER=off: the earlier view, every row with its status as written", async () => {
    await withEnv("RECORDS_VOID_FILTER", "off", async () => {
      const r = rig({ steps: () => [ASK] });
      await talk(inline(), r.deps, "hi, I need my ring refill");
      assert.ok(r.seen[0]!.includes("166/102") && r.seen[0]!.includes("entered-in-error"));
    });
  });
});

describe("every ending carries one typed reason", () => {
  const ended = async (r: ReturnType<typeof rig>, ...texts: string[]) => { const s = open(); const outs = await talk(s, r.deps, ...texts); return { s, o: outs.at(-1)!, outs }; };
  const expect = (x: { s: Session; o: { decision: { outcome: string } | null } }, outcome: string, exit: string) => {
    assert.equal(x.o.decision?.outcome, outcome);
    assert.equal(x.s.exit, exit);
    assert.ok((EXIT_REASONS as readonly string[]).includes(exit));
    assert.equal(notes(x.s).split("exit: ").length, 2, "exactly one reason in the notes");
    assert.ok(notes(x.s).includes(`exit: ${exit}`));
  };
  it("the patient asked for a person", async () => {
    expect(await ended(rig({ steps: () => [chart({ wants_human: true }), submit("defer_to_physician")] }), "I want to talk to a real doctor please"), "defer_to_physician", "patient_asked_for_human");
  });
  it("a hand-off with no request on the chart", async () => {
    expect(await ended(rig({ steps: () => [submit("defer_to_physician")] }), "my knee hurts when I run"), "defer_to_physician", "no_request");
  });
  it("urgent care: from the screen, from an emergency the agent typed, from the agent's own decision", async () => {
    expect(await ended(rig({ urgentAt: 1, steps: () => [ASK] }), "crushing chest pain"), "urgent_care", "urgent_screen");
    expect(await ended(rig({ steps: () => [chart({ emergency: { what: "possible ovarian torsion", quote: "sudden one-sided pain" } }), ASK] }), "sudden one-sided pain, threw up"), "urgent_care", "urgent_agent");
    expect(await ended(rig({ steps: () => [submit("urgent_care")] }), "sudden one-sided pain, threw up"), "urgent_care", "urgent_agent");
  });
  const toDecision = (rev: ReturnType<typeof reviewer>, final: ReturnType<typeof submit>, extra: ReturnType<typeof chart>[] = []) =>
    rig({ review: rev, steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : n === 3 ? [allAnswered(), ASK] : [NOTHING_NEW, ...extra, final]) });
  it("the agent and the reviewer agree", async () => {
    expect(await ended(toDecision(reviewer({ outcome: "prescribe", prescription: NITRO }), submit("prescribe", "uti-treatment")), HELLO, "no to all of that", LAST), "prescribe", "agreed");
  });
  it("the reviewer gave no answer", async () => {
    expect(await ended(toDecision(reviewer({ outcome: "defer_to_physician" }, { path: "fallback" }), submit("prescribe", "uti-treatment")), HELLO, "no to all of that", LAST), "defer_to_physician", "reviewer_no_answer");
  });
  it("they disagree on a prescription, twice", async () => {
    expect(await ended(toDecision(reviewer({ outcome: "needs_more", needs: ["labs"] }), submit("prescribe", "uti-treatment")), HELLO, "no to all of that", LAST), "defer_to_physician", "disagreement");
  });
  it("no prescription either way: the reviewer's outcome stands", async () => {
    expect(await ended(toDecision(reviewer({ outcome: "needs_more", needs: ["labs"] }), submit("defer_to_physician")), HELLO, "no to all of that", LAST), "needs_more", "reviewer_outcome");
  });
  it("not in Utah", async () => {
    const r = rig({ steps: (n) => (n === 1 ? [...identified(), protocol("uti-treatment")] : n === 2 ? [ASK] : [chart({ in_utah: { value: "no", quote: "in Boise this week" } }), submit("decline")]) });
    expect(await ended(r, HELLO, "I'm in Boise this week"), "decline", "not_in_utah");
  });
  it("a decline nothing typed backs, sent back once, then handed off", async () => {
    expect(await ended(toDecision(reviewer({ outcome: "decline" }), submit("decline")), HELLO, "no to all of that", LAST), "defer_to_physician", "decline_not_verifiable");
  });
  it("an agent that cannot finish", async () => {
    const x = await ended(rig({ steps: (n) => (n === 1 ? [ASK] : new Error("timeout")) }), "hi", "ok", "hello?");
    expect(x, "defer_to_physician", "agent_could_not_finish");
  });
});
