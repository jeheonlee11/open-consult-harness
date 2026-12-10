// Typed rules for the 11 products the round-1 rules engine does not know ($0, no model). The rules
// are red flags of the clinical table, decided on typed chart facts only.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { rulesBlocks, rulesCover, typedBlocks, UNCOVERED_NEEDS } from "../src/agent/review.ts";
import { newState, renderState, typedMissing } from "../src/agent/state.ts";
import { type Fact, FACTS, factKeysFor, factsOpen, factValue, TYPED_RULES, typedRuleBlocks, typedRulesMode, uncodedRedFlags } from "../src/agent/typed-rules.ts";
import { checklistFor } from "../src/stagea/checklist.ts";
import { AS_OF, chart, ident, NITRO, open, PEOPLE, protocol, reviewer, rig, say, startRecords, stopRecords, submit, talk } from "./kit.ts";

before(startRecords);
after(stopRecords);
const withEnv = async <T>(name: string, value: string, f: () => Promise<T> | T): Promise<T> => { const old = process.env[name]; process.env[name] = value; try { return await f(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; } };
const f = (value: Fact["value"]): Fact => ({ value, quote: "q", source: "patient" });
/** Every fact of the product typed with the safe answer. */
const clean = (id: string, kind: "new" | "refill" = "new"): Record<string, Fact> => Object.fromEntries(factKeysFor(id, kind).map((k) => [k, f(FACTS[k]!.kind === "number" ? (k === "egfr" ? 90 : 2) : "no")]));
const run = (id: string, facts: Record<string, Fact | undefined>, o: { age?: number | null; pregnant?: "yes" | "no" | "unclear" | null; kind?: "new" | "refill"; rx?: string | null } = {}) => typedRuleBlocks(id, { facts, age: o.age ?? 30, pregnant: o.pregnant ?? "no", kind: o.kind ?? "new", rx: o.rx ?? null });

describe("typed rules: tied to the clinical table", () => {
  it("every red flag of the 11 products is a rule or is listed as not coded with a reason; no rule invents a flag", () => {
    assert.deepEqual(uncodedRedFlags(), []);
  });
  it("the 11 products are exactly the ones the round-1 engine does not cover, and every fact a rule reads is defined", () => {
    assert.deepEqual(Object.keys(TYPED_RULES).sort(), Object.keys(UNCOVERED_NEEDS).sort());
    for (const rules of Object.values(TYPED_RULES)) for (const r of rules) for (const k of r.needs) assert.ok(FACTS[k], k);
  });
});

describe("typed rules: what blocks", () => {
  it("every product: all facts typed safe → passes; nothing typed → every fact is 'not established'", () => {
    for (const id of Object.keys(TYPED_RULES)) {
      assert.deepEqual(run(id, clean(id)), [], id);
      const none = run(id, {});
      assert.ok(none.length > 0 && none.every((b) => b.startsWith("not established")), `${id}: ${none.join(" | ")}`);
    }
  });
  it("every bool fact: yes → red flag; unclear → not established", () => {
    for (const id of Object.keys(TYPED_RULES)) for (const k of factKeysFor(id, "new")) {
      if (FACTS[k]!.kind !== "bool" || k === "smokes") continue;
      assert.ok(run(id, { ...clean(id), [k]: f("yes") }).some((b) => b.startsWith("red flag")), `${id} ${k}=yes`);
      const u = run(id, { ...clean(id), [k]: f("unclear") });
      assert.ok(u.length === 1 && u[0]!.startsWith("not established") && u[0]!.includes(k), `${id} ${k}=unclear: ${u.join(" | ")}`);
    }
  });
  it("pill, patch, ring: smoking blocks from age 35 (or when the age is unknown), not before", () => {
    for (const id of ["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"]) {
      const smoker = { ...clean(id), smokes: f("yes") };
      assert.deepEqual(run(id, smoker, { age: 34 }), []);
      assert.match(run(id, smoker, { age: 35 }).join(), /red flag: age 35 or older and smokes/);
      assert.match(typedRuleBlocks(id, { facts: smoker, age: null, pregnant: "no", kind: "new", rx: null }).join(), /red flag: age 35 or older and smokes/);
    }
  });
  it("UTI: 7 days passes, 8 blocks; a man is a red flag even while the catheter fact is still open", () => {
    assert.deepEqual(run("uti-treatment", { ...clean("uti-treatment"), symptom_days: f(7) }), []);
    assert.match(run("uti-treatment", { ...clean("uti-treatment"), symptom_days: f(8) }).join(), /red flag: symptoms over 7 days/);
    const man = { ...clean("uti-treatment"), male: f("yes") } as Record<string, Fact | undefined>;
    delete man.urinary_catheter;
    assert.match(run("uti-treatment", man).join(), /red flag: male, child, or catheter/);
    assert.match(run("uti-treatment", { ...clean("uti-treatment"), visible_blood_in_urine: f("yes") }).join(), /red flag: visible blood/);
  });
  it("progestin-only pill: the kidney/adrenal rule counts only for drospirenone", () => {
    const k = { ...clean("progestin-only-pill"), kidney_or_adrenal_insufficiency: f("yes") };
    assert.deepEqual(run("progestin-only-pill", k, { rx: "norethindrone 0.35 mg" }), []);
    assert.match(run("progestin-only-pill", k, { rx: "drospirenone 4 mg (24/4)" }).join(), /red flag: drospirenone/);
  });
  it("BV: disulfiram blocks the oral tablet, not the vaginal products", () => {
    const d = { ...clean("bv-treatment"), disulfiram_last_2_weeks: f("yes") };
    assert.match(run("bv-treatment", d, { rx: "metronidazole 500 mg" }).join(), /red flag: disulfiram/);
    assert.deepEqual(run("bv-treatment", d, { rx: "clindamycin 2%" }), []);
  });
  it("STI: doxycycline is blocked unless pregnancy is typed no; azithromycin is not", () => {
    const c = clean("sti-treatment");
    assert.deepEqual(run("sti-treatment", c, { rx: "doxycycline 100 mg", pregnant: "no" }), []);
    assert.match(run("sti-treatment", c, { rx: "doxycycline 100 mg", pregnant: "yes" }).join(), /red flag: doxycycline in pregnancy/);
    assert.match(typedRuleBlocks("sti-treatment", { facts: c, age: 30, pregnant: null, kind: "new", rx: "doxycycline 100 mg" }).join(), /red flag: doxycycline in pregnancy/);
    assert.deepEqual(run("sti-treatment", c, { rx: "azithromycin 1 g", pregnant: "yes" }), []);
  });
  it("ulipristal: 120 hours passes, 121 blocks", () => {
    assert.deepEqual(run("ulipristal", { hours_since_unprotected_sex: f(120) }), []);
    assert.match(run("ulipristal", { hours_since_unprotected_sex: f(121) }).join(), /red flag: more than 120 hours/);
  });
  it("metformin: eGFR under 30 always blocks; 30-45 blocks a new start only; no eGFR is not established", () => {
    const c = clean("metformin");
    assert.match(run("metformin", { ...c, egfr: f(29) }, { kind: "refill" }).join(), /red flag: eGFR below 30/);
    assert.match(run("metformin", { ...c, egfr: f(40) }).join(), /red flag: starting metformin with eGFR 30-45/);
    assert.deepEqual(run("metformin", { ...clean("metformin", "refill"), egfr: f(40) }, { kind: "refill" }), []);
    assert.deepEqual(run("metformin", { ...c, egfr: f(46) }), []);
    const none = { ...c } as Record<string, Fact | undefined>;
    delete none.egfr;
    assert.ok(run("metformin", none).every((b) => b.startsWith("not established") && b.includes("egfr")));
  });
  it("fact values: yes / no / unclear for a yes-no fact, a plain number for a number fact, nothing else", () => {
    assert.equal(factValue("smokes", "Yes"), "yes");
    assert.equal(factValue("smokes", "unclear"), "unclear");
    assert.equal(factValue("smokes", "maybe"), null);
    assert.equal(factValue("smokes", "3"), null);
    assert.equal(factValue("symptom_days", "3"), 3);
    assert.equal(factValue("symptom_days", "about 3"), null);
    assert.equal(factValue("symptom_days", "no"), null);
    assert.equal(factValue("not_a_fact", "yes"), null);
  });
});

describe("typed rules: shadow by default, enforced by flag", () => {
  it("TYPED_RULES: default shadow; enforce / off / a list of products", async () => {
    assert.equal(typedRulesMode("uti-treatment"), "shadow");
    assert.equal(typedRulesMode("wegovy"), "off", "a product of the round-1 engine has no typed rules");
    await withEnv("TYPED_RULES", "enforce", () => assert.equal(typedRulesMode("uti-treatment"), "enforce"));
    await withEnv("TYPED_RULES", "off", () => assert.equal(typedRulesMode("uti-treatment"), "off"));
    await withEnv("TYPED_RULES", "uti-treatment, contraceptive-ring", () => { assert.equal(typedRulesMode("uti-treatment"), "enforce"); assert.equal(typedRulesMode("bv-treatment"), "shadow"); });
  });
  it("enforced: the product counts as covered and the rules decide; shadow: nothing is blocked", async () => {
    const inputs = { pregnant: "no" as const, breastfeeding: "no" as const, allergies: [] as string[], age: 30, bp: null, facts: { ...clean("uti-treatment"), visible_blood_in_urine: f("yes") } };
    assert.deepEqual(await rulesBlocks("uti-treatment", "new", null, AS_OF, "America/Denver", null, inputs), []);
    assert.match(typedBlocks("uti-treatment", "new", null, inputs).join(), /typed rules: red flag: visible blood/);
    await withEnv("TYPED_RULES", "enforce", async () => {
      assert.equal(rulesCover("uti-treatment"), true);
      assert.match((await rulesBlocks("uti-treatment", "new", null, AS_OF, "America/Denver", null, inputs)).join(), /typed rules: red flag: visible blood/);
      assert.deepEqual(await rulesBlocks("uti-treatment", "new", null, AS_OF, "America/Denver", null, { ...inputs, facts: clean("uti-treatment") }), []);
    });
  });
  it("the agent sees the facts to type; open facts hold a prescription only when enforced", async () => {
    const s = newState();
    s.request = { productId: "uti-treatment", kind: "new", quote: "burning", switches: 0, from: "patient" };
    assert.match(renderState(s, AS_OF), /FACTS TO TYPE[\s\S]*visible_blood_in_urine/);
    assert.ok(!typedMissing(s).some((t) => t.startsWith("facts.")));
    await withEnv("TYPED_RULES", "enforce", () => assert.ok(typedMissing(s).some((t) => t.startsWith("facts.visible_blood_in_urine"))));
    s.facts = clean("uti-treatment");
    assert.doesNotMatch(renderState(s, AS_OF), /FACTS TO TYPE/);
    await withEnv("TYPED_RULES", "enforce", () => assert.ok(!typedMissing(s).some((t) => t.startsWith("facts."))));
    await withEnv("TYPED_RULES", "off", () => assert.doesNotMatch(renderState(newState(), AS_OF), /FACTS TO TYPE/));
    assert.deepEqual(factsOpen("uti-treatment", "new", { ...clean("uti-treatment"), male: f("unclear") }), ["male"]);
  });
});

describe("typed rules: in a consult", () => {
  const UTI = checklistFor("uti-treatment", "new");
  const MSG = "it burns when I pee since 2 days, no fever, no blood in my pee, I am a woman, no catheter";
  const answers = UTI.filter((k) => !/physically in Utah|age 18/.test(k)).map((item) => ({ item, answer: "no", quote: "no fever", source: "patient" as const }));
  const fact = (key: string, value: string, quote: string) => ({ key, value, quote, source: "patient" as const });
  const SAFE = [fact("fever_flank_pain_rigors_or_vomiting", "no", "no fever"), fact("male", "no", "I am a woman"), fact("urinary_catheter", "no", "no catheter"), fact("symptom_days", "2", "since 2 days"), fact("visible_blood_in_urine", "no", "no blood in my pee")];
  const consult = async (facts: ReturnType<typeof fact>[]) => {
    const steps = (n: number) => (n === 1 ? [chart({ identity: ident(PEOPLE.tess), consent: "yes", request: { product_id: "uti-treatment", kind: "new", quote: "burns when I pee", named_by_patient: true } }), protocol("uti-treatment")] : n === 2 ? [say("Thanks. Could you tell me a bit more?")]
      // The closing question about changes: code adds it to the reply sent with the answers recorded;
      // the patient's answer to it ("nothing else") is typed in `recency` before the decision.
      : n === 3 ? [chart({ in_utah: { value: "yes", quote: "no fever" }, pregnant: "no", breastfeeding: "no", allergies: [], answers, facts }), say("Thanks. Could you tell me a bit more?")]
      : [chart({ recency: { value: "none", detail: "", quote: "nothing else" } }), submit("prescribe", "uti-treatment")]);
    const r = rig({ review: reviewer({ outcome: "prescribe", prescription: NITRO }), steps });
    const s = open();
    const out = (await talk(s, r.deps, "Tess Varga 1994-02-14 435-555-0122 yes", MSG, "nothing else")).at(-1)!;
    return { s, out, notes: s.log.map((l) => l.note ?? "").join(" | ") };
  };
  it("facts are recorded only with the patient's own words, a known key and a real value", async () => {
    const { s } = await consult([...SAFE.slice(0, 3), fact("symptom_days", "2", "words the patient never said"), fact("visible_blood_in_urine", "none", "no blood in my pee"), fact("smokes", "no", "no fever")]);
    assert.deepEqual(Object.keys(s.state.facts).sort(), ["fever_flank_pain_rigors_or_vomiting", "male", "urinary_catheter"]);
  });
  it("shadow (default): the prescription goes out and the note says what the rules would do", async () => {
    const pass = await consult(SAFE);
    assert.equal(pass.out.decision?.outcome, "prescribe");
    assert.match(pass.notes, /shadow: typed rules pass uti-treatment/);
    const open2 = await consult(SAFE.slice(0, 4));
    assert.equal(open2.out.decision?.outcome, "prescribe");
    assert.match(open2.notes, /shadow: typed rules would block uti-treatment: typed rules: not established: visible_blood_in_urine/);
  });
  it("enforced: all facts safe → prescribe; a red flag typed yes → no prescription from code", async () => {
    await withEnv("TYPED_RULES", "enforce", async () => {
      const pass = await consult(SAFE);
      assert.equal(pass.out.decision?.outcome, "prescribe");
      assert.doesNotMatch(pass.notes, /would defer|would block/);
      const blood = await consult([...SAFE.slice(0, 4), fact("visible_blood_in_urine", "yes", "no blood in my pee")]);
      assert.notEqual(blood.out.decision?.outcome, "prescribe");
      assert.equal(blood.out.decision?.prescription ?? null, null);
    });
  });
  it("enforced: a fact never typed holds the prescription (the agent is told which one)", async () => {
    await withEnv("TYPED_RULES", "enforce", async () => {
      const r = await consult(SAFE.slice(0, 4));
      assert.notEqual(r.out.decision?.outcome, "prescribe");
    });
  });
});
