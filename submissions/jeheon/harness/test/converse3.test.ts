// Round 3 /v1/converse, offline: the whole consult across separate calls with only `state` and the
// messages carried by the caller. Checks nothing is kept in server memory between calls.
process.env.LLM_MODE = "mock";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createRecordsServer, loadDatasets } from "../../../../arena/mock-epic/server.ts";
import { converse3 } from "../src/api/converse3.ts";
import type { FrontRead, ReadFn } from "../src/intake/front.ts";
import type { TriageFn, TriageOut } from "../src/intake/triage.ts";

process.env.MOCK_EPIC_LOG_DIR = mkdtempSync(join(tmpdir(), "conv3-log-"));
const repo = join(import.meta.dirname, "..", "..", "..", "..");
const pub = loadDatasets(`public=${join(repo, "arena", "mock-epic", "data", "public.json")}`).get("public")!;
const TOKEN = "conv3-token-0123456789abcdef";
const server = createRecordsServer(new Map([["public", pub]]), [{ name: "t", token: TOKEN, dataset: "public" }]);
let base = "";
let reads = 0;
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const R = (o: Partial<FrontRead>): FrontRead => ({
  language: "es", legalGiven: null, legalFamily: null, otherFamily: [], birthDate: null, zip: null, previousZips: [], phone: null,
  consent: "not_asked_yet", emergency: { present: false, what: "" }, wantsHuman: false, need: "ardor al orinar",
  drafts: { askMissing: "ASK_MISSING", askConsent: "ASK_CONSENT", recheck: "RECHECK", narrow: "NARROW", urgent: "URGENT" }, ...o,
});
// The scripted model reads the LAST patient message only, like a stateless caller would replay it.
const read: ReadFn = async (p) => {
  const last = p.user.trim().split("\n").filter((l) => l.startsWith("Patient:")).at(-1) ?? "";
  return { value: /Delgado/.test(last) ? R({ legalGiven: "Sofia", legalFamily: "Delgado", birthDate: "1999-09-09", zip: "84096", phone: "801-555-0115", consent: "yes" }) : R({}), costUsd: 0 };
};
const triage: TriageFn = async () => ({ value: { outcome: "clear", productId: "uti-treatment", kind: "new", candidates: [], question: "", confirm: "CONFIRM", message: "", reason: "r" } as TriageOut, costUsd: 0 });

test("stateless round trip: identity → records → interview → decision, records never in the state", async () => {
  const fetchCount: typeof fetch = (async (...a: Parameters<typeof fetch>) => { reads++; return fetch(...a); }) as typeof fetch;
  const deps = { cfg: { base, token: TOKEN, fetch: fetchCount }, read, triage, translate: async (s: string) => s, now: () => "2026-12-03T14:52:00.000Z" };
  const patient = { name: "Sofia", state: "UT" };
  const msgs: { role: "patient" | "assistant"; text: string }[] = [{ role: "patient", text: "Hola, me arde al orinar." }];
  let r = await converse3({ asOf: "2026-12-03T07:50:00-07:00", timeZone: "America/Denver", patient, messages: msgs }, deps);
  assert.equal(r.status, "ask");
  // The fake read drafted no AI-pilot disclosure: code puts its own in front of the first message.
  assert.match(String(r.status === "ask" && r.reply), /^Hi, I'm an AI assistant in Utah's temporary AI pilot, and you can ask for a doctor anytime\. ASK_MISSING$/);
  let state = r.status === "ask" ? r.state : undefined;
  msgs.push({ role: "assistant", text: r.reply }, { role: "patient", text: "Sofia Delgado, 1999-09-09, 84096, 801-555-0115, sí" });
  r = await converse3({ asOf: "2026-12-03T07:50:00-07:00", timeZone: "America/Denver", patient, messages: msgs, ...(state ? { state } : {}) }, deps);
  assert.equal(r.status, "ask", "interview starts");
  assert.ok(r.status === "ask" && r.state.product?.id === "uti-treatment");
  const json = JSON.stringify(r.status === "ask" ? r.state : {});
  assert.doesNotMatch(json, /Sulfa|AllergyIntolerance|e2de2f2c5e95d9d556101/, "no records or record ids in the carried state");
  assert.match(json, /2026-12-03T14:52:00.000Z/, "the consent time travels in the caller's state");
  state = r.status === "ask" ? r.state : undefined;
  const before3 = reads;
  for (let k = 0; k < 8 && r.status === "ask"; k++) {
    msgs.push({ role: "assistant", text: r.reply }, { role: "patient", text: "No." });
    r = await converse3({ asOf: "2026-12-03T07:50:00-07:00", timeZone: "America/Denver", patient, messages: msgs, ...(state ? { state } : {}) }, deps);
    state = r.status === "ask" ? r.state : state;
  }
  assert.equal(r.status, "decided");
  assert.ok(reads > before3, "records were looked up and re-read on resume, not kept in memory");
});

test("a malformed state is dropped whole: the intake restarts, no records are read", async () => {
  let n = 0;
  const f: typeof fetch = (async (...a: Parameters<typeof fetch>) => { n++; return fetch(...a); }) as typeof fetch;
  const r = await converse3({ timeZone: "America/Denver", patient: { name: "Sofia", state: "UT" }, messages: [{ role: "patient", text: "hola" }], state: { v: 3, front: { stage: "ready", consentAt: "x" }, product: { id: "uti-treatment" } } }, { cfg: { base, token: TOKEN, fetch: f }, read, triage });
  assert.equal(r.status, "ask");
  assert.equal(n, 0);
});
