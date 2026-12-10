// jeheon's harness: HTTP server for the arena contract (docs/harness-contract.md).
//
//   PORT=4802 node --env-file-if-exists=.env.local submissions/jeheon/harness/server.ts
//   LLM_MODE=mock PORT=4802 node submissions/jeheon/harness/server.ts      (offline plumbing check)
//
// Modules (submissions/jeheon/harness/src/):
//   contract.ts     request/response/decision schemas (own copy of the arena's)
//   catalog.ts      catalog data + prescription check (strength/form/route must exist)
//   records.ts      record parser -> computed summary for the planner
//   rules.ts        adapter to the deterministic safety rules in src/safety/ (fallback built in)
//   planner.ts      intake planner and reply writer (one model call per turn)
//   reply-check.ts  adapter to the claim check in src/label-check.ts (passthrough until it lands)
//   guard.ts        turn-budget guard so every consult ends in a decision
//   llm.ts          model client with its own request/spend counter (HARNESS_SPEND_CAP_USD)
//   consult.ts      one turn, start to finish
//   inhouse/           reader for the new record format (care journeys + Epic FHIR)
//   stagea/         full consult for the new record format: chat, chart, then Stage B
//   stageb/         POST /decide: decision from a chart alone, guideline notes, boundary gate
//   metrics.ts      latency / cost / outcome metrics (GET /stats)
//   api/            POST /v1/converse: the stateless conversational decision API (see API.md)
//   web/            the thin web client on /v1/converse, served at GET /
//
// Extra endpoint: GET /stats -> model calls by call type (tokens, latency P50/P95/P99), spend,
// consult latency and cost, outcome and hand-off rates. HARNESS_METRICS_LOG=<file> also writes
// one JSON line per model call.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { BadRequest, converse, ConverseIn } from "./src/api/converse.ts";
import { exampleCase, exampleList } from "./src/api/examples.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type Consult, initRules, openConsult, turn } from "./src/consult.ts";
import { ConsultStart, defer, TurnIn } from "./src/contract.ts";
import { metrics } from "./src/metrics.ts";
import { DecideIn3, decideFromChart, decideModel } from "./src/stageb/decide.ts";
import { openSession, runTurn, Start, type Session } from "./src/agent/agent.ts";
import { reviewerModel } from "./src/agent/review.ts";
import { agentModel } from "./src/agent/trace-meta.ts";
import { recordsConfig } from "./src/intake/records-client.ts";
import { HANDOFF } from "./src/core/copy.ts";
import { productFromChart } from "./src/intake/decide3.ts";
import { HARD_LIMIT, SOFT_LIMIT } from "./src/guard.ts";
import { ledger, mode } from "./src/llm.ts";
import { plannerModel } from "./src/planner.ts";
import { replyCheckSource } from "./src/reply-check.ts";

const consults = new Map<string, Consult>();
const sessions = new Map<string, Session>();
const rulesSource = await initRules();
const checkSource = await replyCheckSource();

const body = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(ch as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
};
const send = (res: ServerResponse, status: number, v: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
};

const decidedCount = () => [...consults.values(), ...sessions.values()].filter((c) => c.decided).length;

const webPage = new URL("./web/index.html", import.meta.url);
const apiKey = process.env.HARNESS_API_KEY ?? "";
const authorized = (req: IncomingMessage) => !apiKey || req.headers.authorization === `Bearer ${apiKey}`;

createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(readFileSync(webPage));
    }
    if (path.startsWith("/v1/") && !authorized(req)) return send(res, 401, { error: "missing or wrong Authorization: Bearer <HARNESS_API_KEY>" });
    if (req.method === "GET" && path === "/v1/examples") return send(res, 200, { examples: exampleList() });
    const ex = path.match(/^\/v1\/examples\/([a-z0-9-]+)$/);
    if (req.method === "GET" && ex?.[1]) {
      const e = exampleCase(ex[1]);
      return e ? send(res, 200, e) : send(res, 404, { error: "unknown example" });
    }
    if (req.method === "POST" && path === "/v1/converse") {
      const input = ConverseIn.safeParse(await body(req));
      if (!input.success) return send(res, 400, { error: input.error.issues.slice(0, 3) });
      try {
        const out = await converse(input.data);
        metrics.request("converse", out.ms);
        if (out.status === "decided") {
          metrics.decision(out.decision.outcome, out.ms, out.costUsd);
          console.log(`[harness] converse → ${out.decision.outcome} at turn ${out.turn} · ${out.ms} ms · $${out.costUsd.toFixed(4)}`);
        }
        return send(res, 200, out);
      } catch (e) {
        if (e instanceof BadRequest) return send(res, 400, { error: e.message });
        throw e;
      }
    }
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, mode: mode(), rules: rulesSource, claimCheck: checkSource });
    if (req.method === "GET" && path === "/stats") return send(res, 200, { consults: consults.size + sessions.size, decided: decidedCount(), ...ledger(), ...metrics.report() });
    if (req.method === "POST" && path === "/decide") {
      const t0 = Date.now();
      const raw = DecideIn3.safeParse(await body(req));
      if (!raw.success) return send(res, 400, { error: raw.error.issues.slice(0, 3) });
      // Round 3: no requested product → pick it from the chart (same catalog triage as the consult).
      const picked = raw.data.request ? null : await productFromChart(raw.data);
      if (picked && picked.kind === "decided") {
        metrics.request("decide", Date.now() - t0);
        metrics.decision(picked.decision.outcome, Date.now() - t0, picked.costUsd);
        console.log(`[harness] decide (triage) → ${picked.decision.outcome}: ${picked.decision.rationale.slice(0, 160)}`);
        return send(res, 200, { decision: picked.decision });
      }
      const input = { success: true as const, data: { ...raw.data, request: raw.data.request ?? picked!.request } };
      // Standalone /decide has no chat before it: medium gets up to 90 s, then low in the rest of 170 s.
      const r = await decideFromChart(input.data, undefined, { firstTimeoutMs: Number(process.env.HARNESS_DECIDE_STANDALONE_TIMEOUT_MS ?? 90_000) });
      const ms = Date.now() - t0;
      metrics.request("decide", ms);
      if (r.path === "fallback") metrics.fallback();
      metrics.decision(r.decision.outcome, ms, r.costUsd);
      console.log(`[harness] decide ${input.data.request.productId} → ${r.decision.outcome} (${r.path}) ${ms} ms · $${r.costUsd.toFixed(4)}${r.notes.length ? ` · ${r.notes.join(" | ").slice(0, 200)}` : ""}`);
      return send(res, 200, { decision: r.decision });
    }
    if (req.method === "POST" && path === "/consults") {
      const t0 = Date.now();
      const b = await body(req);
      const id = randomUUID();
      // Round 3+: name + state + opening only. Round 2: the request and the records come with the case.
      // Both run the same consult agent (src/agent/agent.ts). Round 1 (records without the inhouse format) keeps
      // its own planner (src/consult.ts).
      const s3 = b && typeof b === "object" && "patient" in b && !("request" in b) ? Start.safeParse(b) : null;
      const start = s3 ? null : ConsultStart.safeParse(b);
      if (s3 && !s3.success) return send(res, 400, { error: s3.error.issues.slice(0, 3) });
      if (start && !start.success) return send(res, 400, { error: start.error.issues.slice(0, 3) });
      try {
        if (s3?.success || start?.data?.inhouse) {
          const sess = s3?.success
            ? openSession(id, s3.data)
            : openSession(id, { asOf: start!.data!.asOf, timeZone: start!.data!.timeZone, patient: { name: "", state: "" }, opening: start!.data!.opening }, { request: start!.data!.request, inhouse: start!.data!.inhouse as Record<string, unknown> });
          sessions.set(id, sess);
          const out = await runTurn(sess, sess.start.opening, { cfg: recordsConfig(id) });
          metrics.request("consult_open", Date.now() - t0);
          if (out.decision) metrics.decision(out.decision.outcome, Date.now() - sess.openedAt, sess.log.reduce((a, l) => a + l.costUsd, 0));
          return send(res, 200, { consultId: id, ...out });
        }
        const { consult, out } = await openConsult(id, start!.data!);
        consults.set(id, consult);
        metrics.request("consult_open", Date.now() - t0);
        return send(res, 200, { consultId: id, ...out });
      } catch (e) {
        // Fail closed: a consult the harness cannot open goes to a physician, never a 500.
        metrics.error();
        metrics.fallback();
        metrics.decision("defer_to_physician", Date.now() - t0, 0);
        console.warn(`[harness] could not open consult: ${e instanceof Error ? e.message : String(e)}`);
        return send(res, 200, { consultId: id, reply: HANDOFF, decision: defer("The harness could not open this consult; handed to a physician.") });
      }
    }
    const m = path.match(/^\/consults\/([^/]+)\/turns$/);
    if (req.method === "POST" && m?.[1]) {
      const cid = decodeURIComponent(m[1]);
      const sess = sessions.get(cid);
      const legacy = sess ? null : consults.get(cid);
      if (!sess && !legacy) return send(res, 404, { error: "unknown consult" });
      const t = TurnIn.safeParse(await body(req));
      if (!t.success) return send(res, 400, { error: "body must be { text }" });
      const t0 = Date.now();
      if (sess) {
        const out = await runTurn(sess, t.data.text, { cfg: recordsConfig(cid) }); // never throws: failures hand off inside the loop
        metrics.request("consult_turn", Date.now() - t0);
        if (out.decision) {
          const cost = sess.log.reduce((a, l) => a + l.costUsd, 0);
          metrics.decision(out.decision.outcome, Date.now() - sess.openedAt, cost);
          console.log(`[harness] ${sess.state.request?.productId ?? "(no product)"} ${cid.slice(0, 8)} → ${out.decision.outcome} after ${sess.lines.filter((l) => l.role === "patient").length} patient messages · $${cost.toFixed(4)}`);
        }
        return send(res, 200, out);
      }
      const c = legacy!;
      let out;
      try {
        out = await turn(c, t.data.text);
      } catch (e) {
        metrics.error();
        console.warn(`[harness] turn failed: ${e instanceof Error ? e.message : String(e)}`);
        c.decided = defer("Unexpected error during the consult; handed to a physician.");
        out = { reply: HANDOFF, decision: c.decided };
      }
      metrics.request("consult_turn", Date.now() - t0);
      if (out.decision) metrics.decision(out.decision.outcome, Date.now() - c.openedAt, c.log.reduce((a, l) => a + l.costUsd, 0));
      return send(res, 200, out);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    metrics.error();
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
}).listen(Number(process.env.PORT ?? 4802), process.env.HOST ?? "127.0.0.1", () => {
  console.log(`jeheon harness on http://${process.env.HOST ?? "127.0.0.1"}:${process.env.PORT ?? 4802} · mode ${mode()} · agent ${agentModel()} · reviewer ${reviewerModel()} · other calls ${plannerModel()} · rules ${rulesSource} · claim check ${checkSource} · turns soft ${SOFT_LIMIT} hard ${HARD_LIMIT}`);
});
