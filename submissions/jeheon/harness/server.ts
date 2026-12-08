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
import { converse3, Converse3In } from "./src/api/converse3.ts";
import { exampleCase, exampleList } from "./src/api/examples.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type Consult, initRules, openConsult, turn } from "./src/consult.ts";
import { ConsultStart, defer, TurnIn } from "./src/contract.ts";
import { metrics } from "./src/metrics.ts";
import { DecideIn3, decideFromChart, decideModel } from "./src/stageb/decide.ts";
import { type InhouseConsult, inhouseTurn, openInhouse } from "./src/stagea/flow.ts";
import { openR3, type R3Consult, Start3, turn3 } from "./src/intake/consult3.ts";
import { productFromChart } from "./src/intake/decide3.ts";
import { HARD_LIMIT, SOFT_LIMIT } from "./src/guard.ts";
import { ledger, mode } from "./src/llm.ts";
import { plannerModel } from "./src/planner.ts";
import { replyCheckSource } from "./src/reply-check.ts";

const consults = new Map<string, Consult | InhouseConsult | R3Consult>();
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

const decidedCount = () => [...consults.values()].filter((c) => c.decided).length;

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
      const raw = await body(req);
      if (raw && typeof raw === "object" && "patient" in raw && !("request" in raw)) {
        // Round 3: name + state + the conversation; identity, consent, records and product inside.
        const in3 = Converse3In.safeParse(raw);
        if (!in3.success) return send(res, 400, { error: in3.error.issues.slice(0, 3) });
        try {
          const out = await converse3(in3.data);
          metrics.request("converse", out.ms);
          if (out.status === "decided") {
            metrics.decision(out.decision.outcome, out.ms, out.costUsd);
            console.log(`[harness] converse r3 → ${out.decision.outcome} at turn ${out.turn} · ${out.ms} ms · $${out.costUsd.toFixed(4)}`);
          }
          return send(res, 200, out);
        } catch (e) {
          if (e instanceof BadRequest) return send(res, 400, { error: e.message });
          throw e;
        }
      }
      const input = ConverseIn.safeParse(raw);
      if (!input.success) return send(res, 400, { error: input.error.issues.slice(0, 3) });
      try {
        const out = await converse(input.data);
        metrics.request("converse", out.ms);
        if (out.status === "decided") {
          metrics.decision(out.decision.outcome, out.ms, out.costUsd);
          console.log(`[harness] converse ${input.data.request.productId} → ${out.decision.outcome} at turn ${out.turn} · ${out.ms} ms · $${out.costUsd.toFixed(4)}`);
        }
        return send(res, 200, out);
      } catch (e) {
        if (e instanceof BadRequest) return send(res, 400, { error: e.message });
        throw e;
      }
    }
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, mode: mode(), rules: rulesSource, claimCheck: checkSource });
    if (req.method === "GET" && path === "/stats") return send(res, 200, { consults: consults.size, decided: decidedCount(), ...ledger(), ...metrics.report() });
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
      if (b && typeof b === "object" && "patient" in b && !("request" in b)) {
        // Round 3: name + state + opening only; identity, consent, records and the product come from the consult.
        const s3 = Start3.safeParse(b);
        if (!s3.success) return send(res, 400, { error: s3.error.issues.slice(0, 3) });
        const id = randomUUID();
        const c = openR3(id, s3.data);
        consults.set(id, c);
        try {
          const out = await turn3(c, s3.data.opening);
          metrics.request("consult_open", Date.now() - t0);
          if (out.decision) metrics.decision(out.decision.outcome, Date.now() - c.openedAt, c.log.reduce((a, l) => a + l.costUsd, 0));
          return send(res, 200, { consultId: id, ...out });
        } catch (e) {
          metrics.error();
          console.warn(`[harness] r3 open failed: ${e instanceof Error ? e.message : String(e)}`);
          c.decided = defer("The harness could not open this consult; handed to a physician.");
          return send(res, 200, { consultId: id, reply: "Thank you. I'm passing your request to one of our physicians, who will reply to you here. If you have new or urgent symptoms, call 911 or go to urgent care.", decision: c.decided });
        }
      }
      const start = ConsultStart.safeParse(b);
      if (!start.success) return send(res, 400, { error: start.error.issues.slice(0, 3) });
      const id = randomUUID();
      try {
        if (start.data.inhouse) {
          // New record format: Stage A (chat + chart) then Stage B from the chart.
          const c = openInhouse(id, start.data);
          consults.set(id, c);
          const out = await inhouseTurn(c, start.data.opening);
          metrics.request("consult_open", Date.now() - t0);
          if (out.decision) metrics.decision(out.decision.outcome, Date.now() - c.openedAt, c.log.reduce((a, l) => a + l.costUsd, 0));
          return send(res, 200, { consultId: id, ...out });
        }
        const { consult, out } = await openConsult(id, start.data);
        consults.set(id, consult);
        metrics.request("consult_open", Date.now() - t0);
        return send(res, 200, { consultId: id, ...out });
      } catch (e) {
        // Fail closed: a consult the harness cannot open goes to a physician, never a 500.
        metrics.error();
        metrics.fallback();
        metrics.decision("defer_to_physician", Date.now() - t0, 0);
        console.warn(`[harness] could not open consult for ${start.data.request.productId}: ${e instanceof Error ? e.message : String(e)}`);
        return send(res, 200, { consultId: id, reply: "Thank you. I'm passing your request to one of our physicians, who will review your records and reply to you here. If you have new or urgent symptoms, call 911 or go to urgent care.", decision: defer("The harness could not open this consult; handed to a physician.") });
      }
    }
    const m = path.match(/^\/consults\/([^/]+)\/turns$/);
    if (req.method === "POST" && m?.[1]) {
      const c = consults.get(decodeURIComponent(m[1]));
      if (!c) return send(res, 404, { error: "unknown consult" });
      const t = TurnIn.safeParse(await body(req));
      if (!t.success) return send(res, 400, { error: "body must be { text }" });
      const t0 = Date.now();
      let out;
      try {
        out = "kind" in c ? (c.kind === "r3" ? await turn3(c, t.data.text) : await inhouseTurn(c, t.data.text)) : await turn(c, t.data.text);
      } catch (e) {
        // Fail closed: an unexpected error mid-consult goes to a physician.
        metrics.error();
        console.warn(`[harness] turn failed: ${e instanceof Error ? e.message : String(e)}`);
        c.decided = defer("Unexpected error during the consult; handed to a physician.");
        out = { reply: "Thank you. I'm passing your request to one of our physicians, who will reply to you here. If you have new or urgent symptoms, call 911 or go to urgent care.", decision: c.decided };
      }
      metrics.request("consult_turn", Date.now() - t0);
      if (c.log.some((l) => l.reply === c.replies && l.note && /error|spend cap|fallback|timed out/i.test(l.note))) metrics.fallback();
      if (out.decision) {
        const cost = c.log.reduce((a, l) => a + l.costUsd, 0);
        metrics.decision(out.decision.outcome, Date.now() - c.openedAt, cost);
        console.log(`[harness] ${c.start.request.productId} ${c.id.slice(0, 8)} → ${out.decision.outcome} after ${c.replies} replies · $${cost.toFixed(4)}`);
      }
      return send(res, 200, out);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    metrics.error();
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
}).listen(Number(process.env.PORT ?? 4802), process.env.HOST ?? "127.0.0.1", () => {
  console.log(`jeheon harness on http://${process.env.HOST ?? "127.0.0.1"}:${process.env.PORT ?? 4802} · mode ${mode()} · planner ${plannerModel()} · decide ${decideModel()} · rules ${rulesSource} · claim check ${checkSource} · turns soft ${SOFT_LIMIT} hard ${HARD_LIMIT}`);
});
