// Round 3 Stage B alone: POST /decide with a chart and no requested product. The product is picked
// from the chart by the same catalog triage the consult uses; anything but one clear product ends
// here (urgent_care, or a physician hand-off), and Stage B then runs as before on that product.
import { type Decision, defer } from "../contract.ts";
import type { ChartIn } from "../stageb/decide.ts";
import { runTriage, settleTriage, type TriageFn } from "./triage.ts";

export type Picked =
  | { kind: "request"; request: { kind: "new" | "refill"; productId: string; note: string }; costUsd: number }
  | { kind: "decided"; decision: Decision; costUsd: number };

export async function productFromChart(input: { asOf: string; chart: ChartIn }, fn?: TriageFn): Promise<Picked> {
  const facts = input.chart.facts.map((f) => `- ${f.label}: ${f.value}${f.date ? ` (${f.date})` : ""}${f.status ? ` [${f.status}]` : ""}${f.source ? ` · ${f.source}` : ""}`).join("\n");
  const conflicts = (input.chart.conflicts ?? []).map((c) => `- ${JSON.stringify(c)}`).join("\n");
  try {
    const r = await runTriage({ asOf: input.asOf, language: "en", need: [], recordsText: `CHART (the physician's chart for this request):\n${facts}${conflicts ? `\nCONFLICTS:\n${conflicts}` : ""}`, conversation: "(no conversation: decide the product from the chart only; never ask a question, choose clear or out_of_scope)", clarifications: 99 }, fn);
    const t = settleTriage(r.value, { clarifications: 99, priorProductIds: [], hasRecords: true });
    if (t.kind === "product") return { kind: "request", request: { kind: t.requestKind, productId: t.productId, note: t.reason }, costUsd: r.costUsd };
    if (t.kind === "urgent") return { kind: "decided", decision: { outcome: "urgent_care", prescription: null, needs: [], confidence: 0.85, rationale: `Emergency signs in the chart: ${t.reason}`.slice(0, 500) }, costUsd: r.costUsd };
    return { kind: "decided", decision: defer(`No single product fits this chart: ${t.kind === "handoff" ? t.reason : "unclear"}`.slice(0, 500)), costUsd: r.costUsd };
  } catch (e) {
    return { kind: "decided", decision: defer(`Could not pick a product from the chart (${e instanceof Error ? e.message : String(e)}); handed to a physician.`), costUsd: 0 };
  }
}
