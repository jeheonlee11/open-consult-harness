// The reply check (src/core/check.ts) and the code-written copy (src/core/copy.ts). Each rule is tested
// in both directions: a bad draft is caught, and an ordinary good draft in several languages passes
// (a check that rejects good drafts costs the patient a code-written question). $0, no model.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dropOpener, hasDisclosure, MEDICINE_WORDS, violations } from "../src/core/check.ts";
import { DISCLOSURE, FEEDBACK_LINE, FIRST_FALLBACK, HANDOFF, OUT_OF_STATE, URGENT, WITHDRAWN } from "../src/core/copy.ts";

const later = (language = "en", patientText = "it burns when I pee") => ({ first: false, language, patientText });

describe("reply check: good drafts pass", () => {
  const GOOD: [string, string, string][] = [
    ["en", "Any fever, chills, or pain in your back or side?", "it burns when I pee"],
    ["es", "¿Tiene fiebre, escalofríos o dolor en la espalda o el costado?", "me arde al orinar"],
    ["ko", "열이나 오한, 또는 허리나 옆구리 통증이 있나요?", "소변 볼 때 따가워요"],
    ["zh", "您有发烧、发冷或者腰部疼痛吗？", "小便的时候很痛"],
    ["ar", "هل لديك حمى أو قشعريرة أو ألم في الظهر؟", "أشعر بحرقة عند التبول"],
    ["tl", "May lagnat po ba kayo, panginginig, o sakit sa likod?", "masakit po kapag umiihi"],
    ["vi", "Bạn có bị sốt, ớn lạnh hoặc đau lưng không?", "tôi bị rát khi đi tiểu"],
  ];
  for (const [lang, reply, said] of GOOD) it(`${lang}: one plain question passes`, () => assert.deepEqual(violations(reply, later(lang, said)), []));
  it("the patient may hear back a medicine they named themselves", () => {
    assert.deepEqual(violations("How long have you been on Wegovy, and how is it going?", later("en", "I need my wegovy refill")), []);
  });
  it("a first message of three sentences with the disclosure passes", () => {
    const r = `I can help with that. ${DISCLOSURE} Could you share your full legal name, date of birth, phone or ZIP, and if I can check your records?`;
    assert.deepEqual(violations(r, { first: true, language: "en", patientText: "need a refill" }), []);
  });
});

describe("reply check: each rule catches its problem", () => {
  it("empty", () => assert.deepEqual(violations("  ", later()), ["the reply is empty"]));
  it("too long", () => assert.match(violations("Could you tell me more? ".repeat(21), later()).join(), /too long/));
  it("too many questions at once (any script's question mark)", () => {
    assert.match(violations("Fever? Chills? Back pain?", later()).join(), /too many/);
    assert.match(violations("发烧吗？发冷吗？腰疼吗？", later("zh", "小便痛")).join(), /too many/);
  });
  it("lists", () => assert.match(violations("A few things:\n- fever\n- chills", later()).join(), /lists/));
  it("a medicine the patient did not name (catalog names and well-known brands)", () => {
    assert.match(violations("Have you taken nitrofurantoin before?", later()).join(), /nitrofurantoin/);
    assert.match(violations("Are you on Ozempic now?", later("en", "want to lose weight")).join(), /ozempic/);
    assert.ok(MEDICINE_WORDS.length > 10 && !MEDICINE_WORDS.includes("treatment"));
  });
  it("a promise of a prescription", () => {
    for (const r of ["Great, I'll prescribe that for you. Any allergies?", "You will get a prescription today. Any allergies?", "We can send your prescription now, any allergies?"]) assert.match(violations(r, later()).join(), /promises/, r);
    assert.deepEqual(violations("Any allergies to medicines?", later()), []);
  });
  it("the wrong language: English to a Spanish or Korean patient, Korean to an English patient", () => {
    assert.match(violations("Do you have any fever, and is this your first time with these symptoms?", later("es", "me arde al orinar")).join(), /English/);
    assert.match(violations("Do you have any fever or chills?", later("ko", "소변 볼 때 따가워요")).join(), /language/);
    assert.match(violations("열이나 오한이 있나요?", later("en", "it burns")).join(), /English/);
  });
  it("a Spanish patient who writes in English gets English without complaint", () => {
    assert.deepEqual(violations("Do you have any fever or chills, and is this the first time?", later("es", "Hi, I have burning when I pee and you know it hurts")), []);
  });
});

describe("disclosure and opener", () => {
  it("English: the code disclosure and the first-message fallback carry all three parts (AI, temporary pilot, ask for a doctor)", () => {
    for (const t of [DISCLOSURE, FIRST_FALLBACK]) assert.equal(hasDisclosure(t, "", "en"), true, t);
    assert.equal(hasDisclosure("Hi! What is your name and date of birth?", "", "en"), false);
    assert.doesNotMatch(DISCLOSURE, /review|physician(s)? (approve|check)/i, "never implies physician review");
  });
  it("other languages: the sentence the writer reports must really be in the reply", () => {
    const line = "Ako ay AI assistant sa pansamantalang AI pilot ng Utah, at maaari kang humingi ng doktor anumang oras.";
    assert.equal(hasDisclosure(`Pasensya na po. ${line} Ano po ang pangalan ninyo?`, line, "tl"), true);
    assert.equal(hasDisclosure("Ano po ang pangalan ninyo?", line, "tl"), false);
    assert.equal(hasDisclosure("Ano po ang pangalan ninyo?", "", "tl"), false);
  });
  it("the reported sympathy opener is removed in any language; the question stays", () => {
    assert.equal(dropOpener("Sorry to hear that. Any fever or back pain?", "Sorry to hear that."), "Any fever or back pain?");
    assert.equal(dropOpener("자주 화장실에 가야 해서 많이 불편하시겠습니다. 열이나 오한이 있나요?", "자주 화장실에 가야 해서 많이 불편하시겠습니다."), "열이나 오한이 있나요?");
    assert.equal(dropOpener("Lamento que te sientas así, ¿tienes fiebre?", "Lamento que te sientas así"), "¿tienes fiebre?");
    assert.equal(dropOpener("听起来很不舒服。您有发烧吗？", "听起来很不舒服。"), "您有发烧吗？");
  });
  it("nothing removed when the report does not match the start, is empty, or would leave nothing", () => {
    assert.equal(dropOpener("Any fever?", ""), "Any fever?");
    assert.equal(dropOpener("Any fever? Sorry to ask.", "Sorry to ask."), "Any fever? Sorry to ask.");
    assert.equal(dropOpener("Sorry to hear that.", "Sorry to hear that."), "Sorry to hear that.");
  });
});

describe("code-written copy", () => {
  it("the code-written first message passes the same reply check the model's drafts face", () => {
    assert.deepEqual(violations(FIRST_FALLBACK, { first: true, language: "en", patientText: "hi" }), []);
  });
  it("endings say what happens next without promising an outcome; only the feedback line names Utah's AI office", () => {
    for (const t of [HANDOFF, WITHDRAWN, OUT_OF_STATE, URGENT]) assert.doesNotMatch(t, /Office of Artificial Intelligence Policy/);
    assert.match(FEEDBACK_LINE, /Office of Artificial Intelligence Policy/);
    assert.match(URGENT, /911/);
  });
});
