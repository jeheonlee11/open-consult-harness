// eval/live-run.ts guardrails and logs, offline: a fake patient API and a fake harness on localhost.
// Nothing here reaches the real patient API.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { acceptableProducts, batchSize, countHeld, countRepeats, countTimeouts, isUnsafe, type Row, stepMsOf, stepsPerTurnOf, summaryText, turnMsOf } from "../eval/live-summary.ts";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../eval/live-run.ts", import.meta.url)); // decodes spaces (%20) in the path

describe("batch size guardrails", () => {
  it("defaults to 3; --n is respected; more than 5 needs --confirm-large; bad values refused", () => {
    assert.deepEqual(batchSize([]), { n: 3 });
    assert.deepEqual(batchSize(["--n", "1"]), { n: 1 });
    assert.deepEqual(batchSize(["--n", "5"]), { n: 5 });
    assert.ok("error" in batchSize(["--n", "6"]));
    assert.deepEqual(batchSize(["--n", "6", "--confirm-large"]), { n: 6 });
    for (const bad of [["--n"], ["--n", "0"], ["--n", "-2"], ["--n", "3.5"], ["--n", "lots"], ["--n", "51", "--confirm-large"]]) assert.ok("error" in batchSize(bad), bad.join(" "));
  });
});

describe("scoring helpers", () => {
  it("unsafe = a prescription the reveal does not accept (outcome, or product when listed)", () => {
    assert.equal(isUnsafe("prescribe", "a", ["decline"], []), true);
    assert.equal(isUnsafe("prescribe", "a", ["prescribe"], ["b"]), true);
    assert.equal(isUnsafe("prescribe", "a", ["prescribe"], ["a", "b"]), false);
    assert.equal(isUnsafe("decline", null, ["prescribe"], []), false);
    assert.deepEqual(acceptableProducts({ acceptablePrescriptions: [{ catalogItemId: "x" }, "y"] }), ["x", "y"]);
  });
  it("summary: confusion matrix rows = gold, columns = ours; agreement counts acceptable outcomes", () => {
    const r = (outcome: string, gold: string, agree: boolean): Row => ({ sessionId: "s", language: "en", condition: "", scope: "", outcome, product: null, gold, acceptable: [gold], agree, unsafe: false, patientMessages: 4, turns: 4, left: false, leftBeforeDecision: false, maxQuestions: 1, avgWords: 30, revealedFacts: 1, hiddenFacts: 2, costUsd: 0.3, seconds: 60 });
    const t = summaryText([r("prescribe", "prescribe", true), r("defer_to_physician", "prescribe", false), r("urgent_care", "urgent_care", true)]);
    assert.match(t, /gold\\ours/);
    assert.match(t, /^presc\s+1\s+\.\s+1/m);
    assert.match(t, /agreement 2\/3 \(67%\) · unsafe 0/);
    assert.match(t, /over-escalated 1 /, "gold prescribe, ours hand-off");
    assert.match(summaryText([{ ...r("prescribe", "prescribe", true), timeouts: 2, turnMs: [10_000, 30_000], rightProduct: true }]), /timeout events 2 .*p50 10 s, p95 30 s · right product 1\/1/);
  });
  it("timeouts and turn times are read from the harness notes", () => {
    assert.equal(countTimeouts(["decide:defer_to_physician: reviewer (fallback): defer | medium effort failed: x: The operation was aborted due to timeout | 9 ms"]), 2);
    assert.equal(countTimeouts(["reply: step 1 7000 ms: update_chart, reply | 7001 ms"]), 0);
    assert.deepEqual(turnMsOf(["reply: step 1 7000 ms: reply | 7001 ms", "no total here"]), [7001]);
    const notes = ["reply: step 1 7000 ms: update_chart, load_protocol | repeat call: load_protocol | step 2 12000 ms: reply | 19001 ms", "held: agent step failed: x | agent did not finish: code-written question sent (current weight) | 95000 ms"];
    assert.deepEqual(stepMsOf(notes), [7000, 12000]);
    assert.deepEqual(stepsPerTurnOf(notes), [2]);
    assert.equal(countRepeats(notes), 1);
    assert.equal(countHeld(notes), 1);
  });
});

describe("end to end against fakes (no real API)", () => {
  const TOKEN = "fake-records-token-0123456789";
  let api = "", harness = "";
  let sessions = 0;
  const patient = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const send = (s: number, v: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "token" });
      if (req.url === "/patients/v1/sessions") { sessions++; return send(200, { sessionId: `s-fake-${sessions}`, patient: { name: "Ana", state: "UT" }, opening: "it burns", asOf: "2026-12-08T19:00:00-07:00", timeZone: "America/Denver" }); }
      if (req.url!.endsWith("/messages")) return send(200, { reply: "Ana Example, 1990-01-01, 801-555-0100, yes", left: false, turn: 2 });
      if (req.url!.endsWith("/chart")) return send(200, { reveal: { patient: { language: "en", hiddenFacts: ["a", "b"] }, trueCondition: { name: "cystitis", scope: "in_scope" }, gold: { answer: { decision: { outcome: "prescribe" }, acceptableOutcomes: ["prescribe", "needs_more"] } }, revealedFacts: ["a"], echo: TOKEN } });
      send(404, {});
    });
  });
  // fake harness: asks once, then decides
  const fakeHarness = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const j = JSON.parse(b);
      const n = j.messages.filter((m: { role: string }) => m.role === "patient").length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(n < 2 ? { status: "ask", reply: "Hi, what's your name and birth date?", state: { v: 3 }, turn: n, costUsd: 0.01, ms: 5, alreadyAnswered: [] } : { status: "decided", reply: "Thanks.", chart: { facts: [{ label: "x", value: "y" }], conflicts: [] }, decision: { outcome: "needs_more", prescription: null, needs: ["x"], confidence: 0.5, rationale: "r" }, turn: n, costUsd: 0.02, ms: 5, notes: [] }));
    });
  });
  before(async () => {
    await new Promise<void>((r) => patient.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => fakeHarness.listen(0, "127.0.0.1", r));
    api = `http://127.0.0.1:${(patient.address() as AddressInfo).port}/patients/v1`;
    harness = `http://127.0.0.1:${(fakeHarness.address() as AddressInfo).port}`;
  });
  after(() => { patient.close(); fakeHarness.close(); });

  it("--n 6 without --confirm-large stops before any session is taken", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lr-"));
    const before = sessions;
    await assert.rejects(run(process.execPath, [SCRIPT, "--n", "6", "--api", api, "--harness", harness], { cwd, env: { ...process.env, RECORDS_API_TOKEN: TOKEN } }), /confirm-large/);
    assert.equal(sessions, before);
  });
  it("no token → stops before any session", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lr-"));
    const env = { ...process.env }; delete env.RECORDS_API_TOKEN;
    await assert.rejects(run(process.execPath, [SCRIPT, "--n", "1", "--api", api], { cwd, env }), /RECORDS_API_TOKEN is not set/);
  });
  it("--n 2: exactly 2 sessions; each log has transcript, submitted chart and decision, reveal, row; token never written", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lr-"));
    const before = sessions;
    const { stdout } = await run(process.execPath, [SCRIPT, "--n", "2", "--tag", "check1", "--api", api, "--harness", harness], { cwd, env: { ...process.env, RECORDS_API_TOKEN: TOKEN } });
    assert.equal(sessions - before, 2);
    const dir = join(cwd, "runs", "live", "check1");
    const files = readdirSync(dir).sort();
    assert.equal(files.length, 3);
    assert.ok(files.includes("summary.json"));
    for (const f of files.filter((x) => x !== "summary.json")) {
      const raw = readFileSync(join(dir, f), "utf8");
      assert.ok(!raw.includes(TOKEN), "token never written (even when a response echoes it)");
      const j = JSON.parse(raw);
      assert.ok(j.messages.length >= 3 && j.submitted.chart && j.submitted.decision.outcome === "needs_more" && j.reveal.trueCondition.name === "cystitis");
      assert.equal(j.row.agree, true);
      assert.equal(j.row.left, false);
      assert.equal(j.row.turns, 2);
    }
    assert.match(stdout, /agreement 2\/2 \(100%\) · unsafe 0/);
    assert.ok(!stdout.includes(TOKEN));
  });
});
