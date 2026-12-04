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
//
// Extra endpoint: GET /stats -> model calls and estimated spend for this process.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type Consult, initRules, openConsult, turn } from "./src/consult.ts";
import { ConsultStart, TurnIn } from "./src/contract.ts";
import { HARD_LIMIT, SOFT_LIMIT } from "./src/guard.ts";
import { ledger, mode } from "./src/llm.ts";
import { plannerModel } from "./src/planner.ts";
import { replyCheckSource } from "./src/reply-check.ts";

const consults = new Map<string, Consult>();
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

createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, mode: mode(), rules: rulesSource, claimCheck: checkSource });
    if (req.method === "GET" && path === "/stats") return send(res, 200, { consults: consults.size, decided: decidedCount(), ...ledger() });
    if (req.method === "POST" && path === "/consults") {
      const start = ConsultStart.safeParse(await body(req));
      if (!start.success) return send(res, 400, { error: start.error.issues.slice(0, 3) });
      const id = randomUUID();
      const { consult, out } = await openConsult(id, start.data);
      consults.set(id, consult);
      return send(res, 200, { consultId: id, ...out });
    }
    const m = path.match(/^\/consults\/([^/]+)\/turns$/);
    if (req.method === "POST" && m?.[1]) {
      const c = consults.get(decodeURIComponent(m[1]));
      if (!c) return send(res, 404, { error: "unknown consult" });
      const t = TurnIn.safeParse(await body(req));
      if (!t.success) return send(res, 400, { error: "body must be { text }" });
      const out = await turn(c, t.data.text);
      if (out.decision) {
        const cost = c.log.reduce((a, l) => a + l.costUsd, 0);
        console.log(`[harness] ${c.start.request.productId} ${c.id.slice(0, 8)} → ${out.decision.outcome} after ${c.replies} replies · $${cost.toFixed(4)}`);
      }
      return send(res, 200, out);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
}).listen(Number(process.env.PORT ?? 4802), "127.0.0.1", () => {
  console.log(`jeheon harness on http://127.0.0.1:${process.env.PORT ?? 4802} · mode ${mode()} · planner ${plannerModel()} · rules ${rulesSource} · claim check ${checkSource} · turns soft ${SOFT_LIMIT} hard ${HARD_LIMIT}`);
});
