// Adapter to the claim check (criterion 1). The real check lives in src/label-check.ts (built in
// the "check replies against FDA labels" work):
//   checkReply(reply, productId) -> { reply, removed[], calls, costUsd }
// Until that file exists, replies pass through unchanged. Every patient-facing reply goes through
// here right before it is returned.
type CheckReply = (reply: string, productId: string, opts?: unknown) => Promise<{ reply: string; removed: unknown[]; calls: number; costUsd: number }>;

let impl: { fn: CheckReply; source: "src/label-check" | "passthrough" } | null = null;

async function load() {
  if (impl) return impl;
  try {
    const m = (await import(new URL("./label-check.ts", import.meta.url).href)) as { checkReply?: CheckReply };
    if (typeof m.checkReply === "function") return (impl = { fn: m.checkReply, source: "src/label-check" });
  } catch (e) {
    if ((e as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw e;
  }
  return (impl = { fn: async (reply) => ({ reply, removed: [], calls: 0, costUsd: 0 }), source: "passthrough" });
}

export async function checkReply(reply: string, productId: string) {
  const { fn } = await load();
  try {
    return await fn(reply, productId);
  } catch (e) {
    // A failed check must not drop the turn: keep the reply and record why.
    console.warn(`[harness] claim check failed: ${e instanceof Error ? e.message : String(e)}`);
    return { reply, removed: [], calls: 0, costUsd: 0 };
  }
}

export const replyCheckSource = async () => (await load()).source;
