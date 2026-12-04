import assert from "node:assert/strict";
import { test } from "node:test";
import { addsNothing, checkReply, join_, labelsFor, looksLikeClaim, retrieve, segment } from "../src/label-check.ts";

test("segment splits sentences and list items and rebuilds the reply exactly", () => {
  const r = "Thanks for the update! Zepbound 5 mg is next. Take it once weekly.\n\n- Nausea is common.\n- Call us if you vomit.\nDo you have any questions?";
  const segs = segment(r);
  assert.equal(join_(segs), r);
  assert.deepEqual(segs.map((s) => s.text), ["Thanks for the update!", "Zepbound 5 mg is next.", "Take it once weekly.", "- Nausea is common.", "- Call us if you vomit.", "Do you have any questions?"]);
});

test("segment does not split numbered items, decimals or abbreviations", () => {
  const segs = segment("1. Take 0.25 mg weekly, e.g. on Mondays. Then 0.5 mg.");
  assert.deepEqual(segs.map((s) => s.text), ["1. Take 0.25 mg weekly, e.g. on Mondays.", "Then 0.5 mg."]);
});

test("rewrite guard rejects added words", () => {
  assert.equal(addsNothing("Since it can cause pancreatitis, have you had belly pain?", "Have you had belly pain?"), true);
  assert.equal(addsNothing("Nausea is common.", "Nausea is rare."), false);
});

test("offline rule keeps questions and decisions, flags drug facts", () => {
  assert.equal(looksLikeClaim("Have you ever had pancreatitis or gallbladder problems?"), false);
  assert.equal(looksLikeClaim("I'm prescribing Zepbound 5 mg once weekly."), false);
  assert.equal(looksLikeClaim("Semaglutide commonly causes nausea and vomiting in the first weeks."), true);
});

test("mock mode drops claim sentences and keeps the rest", async () => {
  const r = await checkReply("Thanks, that helps. Semaglutide commonly causes nausea and vomiting in the first weeks. Have you had any belly pain?", "wegovy", { mock: true });
  assert.equal(r.reply, "Thanks, that helps. Have you had any belly pain?");
  assert.equal(r.removed.length, 1);
  assert.equal(r.calls, 0);
});

test("a reply that is all claims becomes a safe fallback, never empty", async () => {
  const r = await checkReply("Finasteride lowers DHT levels in the scalp by about 70 percent.", "finasteride", { mock: true });
  assert.match(r.reply, /[a-z]/);
  assert.equal(r.removed.length, 1);
});

test("labels resolve like the arena manifest", () => {
  assert.ok(labelsFor("zepbound").length === 1);
  assert.ok(labelsFor("estradiol").length === 2);
  assert.equal(labelsFor("bpc-157").length, 0);
  assert.ok(retrieve(labelsFor("zepbound"), "tirzepatide pancreatitis").length > 0);
});
