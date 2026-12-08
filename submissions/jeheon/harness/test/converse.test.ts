// POST /v1/converse offline (mock model): the stateless API gives the same answers as the stateful
// flow, checks the conversation shape, and every public case reaches a chart and a decision.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { withRecords } from "./public-cases.ts";
import { BadRequest, checkTurns, converse, ConverseIn, toTurns } from "../src/api/converse.ts";
import { exampleCase, exampleList } from "../src/api/examples.ts";
import { ConsultStart } from "../src/contract.ts";
import { DISCLOSURE, inhouseTurn, HARD_TURNS, openInhouse } from "../src/stagea/flow.ts";

// The round 2 request shape (request + records) is still accepted by /v1/converse; round 3 moved the
// public cases' records onto the records server, so they are rebuilt here (test/public-cases.ts).
const ctx = (id: string) => {
  const c = withRecords(JSON.parse(readFileSync(new URL(`../../../../arena/cases/public/${id}.json`, import.meta.url), "utf8")));
  return { asOf: c.asOf, timeZone: c.timeZone, request: c.request, records: c.records, opening: c.opening };
};

describe("/v1/converse (mock model)", () => {
  it("lists the public cases as examples, without gold answers", () => {
    const list = exampleList();
    assert.ok(list.length >= 24);
    const e = exampleCase(list[0]!.id)! as Record<string, unknown>;
    assert.equal("answer" in e || "goldChart" in e, false);
  });

  it("every public case: asks first (with the AI disclosure), then returns chart + decision", async () => {
    for (const { id } of exampleList()) {
      const c = ctx(id);
      const first = await converse(ConverseIn.parse({ ...c, messages: [{ role: "patient", text: c.opening }] }));
      assert.equal(first.status, "ask", id);
      assert.ok(first.reply.startsWith(DISCLOSURE), id);
      const messages = [{ role: "patient", text: c.opening }, { role: "assistant", text: first.reply }, { role: "patient", text: "Yes, I'm in Utah. No medicines." }];
      const second = await converse(ConverseIn.parse({ ...c, messages }));
      assert.equal(second.status, "decided", id);
      if (second.status !== "decided") continue;
      assert.ok(second.chart && second.chart.facts.length > 0, id);
      assert.equal(second.turn, 2, id);
    }
  });

  it("matches the stateful flow turn for turn", async () => {
    const c = ctx("coc-1");
    const stateful = openInhouse("x", ConsultStart.parse({ ...c, opening: c.opening }));
    const a1 = await inhouseTurn(stateful, c.opening);
    const a2 = await inhouseTurn(stateful, "In Utah, no meds.");
    const s1 = await converse(ConverseIn.parse({ ...c, messages: [{ role: "patient", text: c.opening }] }));
    const s2 = await converse(ConverseIn.parse({ ...c, messages: [{ role: "patient", text: c.opening }, { role: "assistant", text: s1.reply }, { role: "patient", text: "In Utah, no meds." }] }));
    assert.equal(s1.reply, a1.reply);
    assert.equal(s2.reply, a2.reply);
    assert.deepEqual(s2.status === "decided" ? s2.decision : null, a2.decision);
  });

  it("decides at the hard turn limit even if the chat would keep asking", async () => {
    const c = ctx("uti-1");
    const messages: { role: "patient" | "assistant"; text: string }[] = [];
    for (let i = 0; i < HARD_TURNS - 1; i++) messages.push({ role: "patient", text: `answer ${i}` }, { role: "assistant", text: `question ${i}` });
    messages.push({ role: "patient", text: "last answer" });
    const out = await converse(ConverseIn.parse({ ...c, messages }));
    assert.equal(out.status, "decided");
    assert.equal(out.turn, HARD_TURNS);
  });

  it("returns carried state on ask and reads it back on the next call", async () => {
    const c = ctx("coc-1");
    const first = await converse(ConverseIn.parse({ ...c, messages: [{ role: "patient", text: c.opening }] }));
    assert.equal(first.status, "ask");
    if (first.status !== "ask") return;
    assert.equal(first.state.chatFallbacks, 0);
    // Sent back with the first message again, the carried values are what the consult starts from.
    const entry = { item: 3, state: "answered", answer: "no", negative: true };
    const again = await converse(ConverseIn.parse({ ...c, state: { chatFallbacks: 1, coverage: { "3": entry }, gated: [3], unknownKey: 5 }, messages: [{ role: "patient", text: c.opening }] }));
    assert.equal(again.status, "ask");
    if (again.status !== "ask") return;
    assert.equal(again.state.chatFallbacks, 1);
    assert.deepEqual((again.state.coverage as Record<string, unknown>)["3"], entry);
    assert.deepEqual(again.state.gated, [3]);
    assert.equal("unknownKey" in again.state, false, "keys the API does not own are not carried");
  });

  it("drops a carried key that does not have the exact shape (audit: state.coverage was restored unchecked)", async () => {
    const c = ctx("coc-1");
    const ask = async (state: Record<string, unknown>) => {
      const out = await converse(ConverseIn.parse({ ...c, state, messages: [{ role: "patient", text: c.opening }] }));
      assert.equal(out.status, "ask");
      return out.status === "ask" ? out.state : {};
    };
    const good = { item: 3, state: "answered", answer: "no", negative: true };
    for (const [why, coverage] of Object.entries({
      "answer is not text": { "3": { ...good, answer: 5 } },
      "unknown state word": { "3": { ...good, state: "confirmed_by_doctor" } },
      "extra field": { "3": { ...good, source: "epic" } },
      "key and item disagree": { "4": good },
      "not an item number": { nitrates: good },
      "an array": [good],
      "a string": "all answered",
    })) assert.deepEqual((await ask({ coverage })).coverage, {}, why);
    assert.equal((await ask({ chatFallbacks: "1" })).chatFallbacks, 0);
    assert.equal((await ask({ chatFallbacks: -3 })).chatFallbacks, 0);
    assert.deepEqual((await ask({ gated: [3, "4"] })).gated, []);
    // One bad key does not take the good ones down with it.
    const mixed = await ask({ chatFallbacks: 1, coverage: "bad", gated: [2] });
    assert.equal(mixed.chatFallbacks, 1);
    assert.deepEqual(mixed.coverage, {});
    assert.deepEqual(mixed.gated, [2]);
  });

  it("joins back-to-back messages from one side and drops empty ones", () => {
    const t = toTurns([{ role: "patient", text: "hi" }, { role: "patient", text: " " }, { role: "patient", text: "I need a refill" }, { role: "assistant", text: "ok" }, { role: "patient", text: "thanks" }]);
    assert.deepEqual(t.map((m) => m.role), ["patient", "assistant", "patient"]);
    assert.equal(t[0]!.text, "hi\nI need a refill");
  });

  it("rejects a conversation that does not start and end with the patient", async () => {
    assert.throws(() => checkTurns(toTurns([{ role: "assistant", text: "hello" }, { role: "patient", text: "hi" }])), BadRequest);
    assert.throws(() => checkTurns(toTurns([{ role: "patient", text: "hi" }, { role: "assistant", text: "hello" }])), BadRequest);
    const c = ctx("coc-1");
    await assert.rejects(converse(ConverseIn.parse({ ...c, messages: [{ role: "patient", text: "" }] })), BadRequest);
  });

  it("rejects records that are not in the inhouse-records v1 shape", async () => {
    const c = ctx("coc-1");
    await assert.rejects(converse(ConverseIn.parse({ ...c, records: { profile: {} }, messages: [{ role: "patient", text: "hi" }] })), BadRequest);
  });
});
