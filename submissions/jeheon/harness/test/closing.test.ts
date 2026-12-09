// Final messages: every outcome tells the patient why and what happens next; a prescribe also says
// how to take it and which warning signs to act on, quoted word for word from the label.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { allWarnings, closingQuotes, closingText, coverage } from "../src/closing.ts";
const full = (d: Parameters<typeof closingText>[0], pid: string, ctx: Parameters<typeof closingText>[2] = {}) => `${closingText(d, pid, ctx)} ${closingQuotes(d, pid, ctx)}`;

const norm = (s: string) => s.replace(/\s+/g, " ");
const rx = (catalogItemId: string, strength: string, form: string, sig: string) => ({ outcome: "prescribe" as const, prescription: { catalogItemId, strength, form, route: "x", sig, quantity: 4, daysSupply: 28, refills: 0 }, needs: [], confidence: 0.8, rationale: "x" });
const d = (outcome: "decline" | "needs_more" | "defer_to_physician" | "urgent_care", needs: ("labs" | "records")[] = []) => ({ outcome, prescription: null, needs, confidence: 0.8, rationale: "x" });

describe("closing messages", () => {
  it("every warning quote appears word for word in its label", () => {
    for (const w of allWarnings()) {
      const f = fileURLToPath(new URL(`../../../../arena/labels/${w.label}.json`, import.meta.url));
      const text = norm((JSON.parse(readFileSync(f, "utf8")) as { sections: { text: string }[] }).sections.map((s) => s.text).join(" "));
      assert.ok(text.includes(norm(w.text)), `${w.label}: ${w.text}`);
    }
  });
  it("decline names the reason and the next step", () => {
    const t = full(d("decline"), "zepbound", { findings: [{ code: "mtcMen2", severity: "stop" }] });
    assert.match(t, /medullary thyroid cancer or MEN2/);
    assert.match(t, /talk with your own doctor/);
    assert.deepEqual(coverage(d("decline"), "zepbound", { findings: [{ code: "mtcMen2", severity: "stop" }] }), { reason: true, next: true });
  });
  it("hand-off names the reason, what happens next and a safety net, with no promised timing", () => {
    const t = full(d("defer_to_physician"), "estradiol", { findings: [{ code: "late_start", severity: "judgment" }] });
    assert.match(t, /after menopause needs a physician's review/);
    assert.match(t, /clinic will follow up with you/);
    assert.match(t, /call 911/);
    assert.doesNotMatch(t, /\b(hours?|days?|business)\b/);
  });
  it("record-patient conflict is worded neutrally", () => {
    assert.match(full(d("defer_to_physician"), "zepbound", { findings: [{ code: "mtcMen2_record_patient_conflict", severity: "judgment" }] }), /records and your answers don't match/);
  });
  it("needs_more says what is needed and how to send it", () => assert.match(full(d("needs_more", ["labs"]), "testosterone"), /recent lab results.*upload it here/));
  it("the checked head of a decline/hand-off holds no reason (reasons are added after the check)", () => {
    assert.doesNotMatch(closingText(d("decline"), "zepbound", { findings: [{ code: "mtcMen2", severity: "stop" }] }), /medullary/);
  });
  it("prescribe: directions, label how-to, warning signs, dose note", () => {
    const r = rx("wegovy", "9 mg", "tablet", "Take 1 tablet (9 mg) by mouth once daily on an empty stomach.");
    const q = closingQuotes(r, "wegovy", { doseNotes: ["It has been about 22 weeks since your last dose, so I'm restarting you at the starting dose."] });
    assert.match(q, /22 weeks/);
    assert.match(q, /From the FDA label: "Take WEGOVY tablets/);
    assert.match(q, /watch for: "signs and symptoms of acute pancreatitis/);
    assert.doesNotMatch(q, /brand-name|Directions:/);
    assert.deepEqual(coverage(r, "wegovy"), { reason: true, next: true, howTo: true, warnings: true });
  });
});
