// Shared offline kit for the agent tests ($0): a local records server with synthetic people, scripted
// model seams (the agent's steps, the safety screen, the reviewer, translation, the claim check), and
// small drivers.
// Every person, number and phrase here is invented; nothing comes from the public or live cases.
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecordsServer } from "../../../../arena/mock-epic/server.ts";
import type { Decision } from "../src/contract.ts";
import { type Deps, type Inline, openSession, runTurn, type Session, type Step, type ToolCall } from "../src/agent/agent.ts";
import type { ReviewFn } from "../src/agent/review.ts";
import type { RecordsConfig } from "../src/intake/records-client.ts";
import type { DecideResult } from "../src/stageb/decide.ts";

process.env.MOCK_EPIC_LOG_DIR ??= mkdtempSync(join(tmpdir(), "kit-log-"));

export const AS_OF = "2026-12-08T10:00:00-07:00";
export const NOW = "2026-12-08T17:00:00.000Z";

type Row = Record<string, unknown>;
export const patientRec = (id: string, given: string, family: string, birthDate: string, zip: string | null, phone: string | null, resources: Row[] = [], incomplete: Row[] = []) => ({
  id,
  resource: { resourceType: "Patient", id, birthDate, name: [{ use: "official", family, given: [given] }], telecom: phone ? [{ system: "phone", value: phone }] : [], address: zip ? [{ use: "home", postalCode: zip, state: "UT" }] : [] },
  resources, binaries: [] as Row[], incomplete,
});
export const allergy = (pid: string, text: string) => ({ resourceType: "AllergyIntolerance", id: `${pid}-al-${text.length}`, patient: { reference: `Patient/${pid}` }, code: { text }, clinicalStatus: { coding: [{ code: "active" }] }, verificationStatus: { coding: [{ code: "confirmed" }] } });
export const bp = (pid: string, date: string, s: number, d: number) => ({
  resourceType: "Observation", id: `${pid}-bp-${date}`, subject: { reference: `Patient/${pid}` }, status: "final", effectiveDateTime: date,
  category: [{ coding: [{ code: "vital-signs" }] }], code: { text: "Blood pressure", coding: [{ code: "85354-9" }] },
  component: [{ code: { coding: [{ code: "8480-6" }] }, valueQuantity: { value: s, unit: "mmHg" } }, { code: { coding: [{ code: "8462-4" }] }, valueQuantity: { value: d, unit: "mmHg" } }],
});

/** The synthetic people every core test can look up. */
export const PEOPLE = {
  lucia: { given: "Lucía", family: "Moreno", birthDate: "1991-06-02", zip: "84601", phone: "801-555-0177" },
  jiwoo: { given: "Jiwoo", family: "Han", birthDate: "1985-11-23", zip: "84102", phone: "385-555-0166" },
  tess: { given: "Tess", family: "Varga", birthDate: "1994-02-14", zip: "84321", phone: "435-555-0122" },
  mara: { given: "Mara", family: "Quill", birthDate: "1995-03-08", zip: "84107", phone: null },
  noor: { given: "Noor", family: "Haddad", birthDate: "1988-09-17", zip: "84403", phone: "801-555-0190" },
  // two different people: Ana Ruiz born 1990-04-05 and Ana Ruiz born 1990-05-04, same ZIP
  anaA: { given: "Ana", family: "Ruiz", birthDate: "1990-04-05", zip: "84060", phone: null },
  anaB: { given: "Ana", family: "Ruiz", birthDate: "1990-05-04", zip: "84060", phone: null },
  // same name, birth date and ZIP: only the phone tells them apart
  kai1: { given: "Kai", family: "Lund", birthDate: "1979-01-30", zip: "84770", phone: "435-555-0101" },
  kai2: { given: "Kai", family: "Lund", birthDate: "1979-01-30", zip: "84770", phone: "435-555-0102" },
  omar: { given: "Omar", family: "Ferris", birthDate: "1970-07-07", zip: "84101", phone: "801-555-0155" },
} as const;
export type Person = (typeof PEOPLE)[keyof typeof PEOPLE];

const dataset = {
  dataset: "kit",
  epic: {
    patients: [
      patientRec("kit-lucia", "Lucía", "Moreno", "1991-06-02", "84601", "801-555-0177", [allergy("kit-lucia", "Sulfa (rash)")]),
      patientRec("kit-jiwoo", "Jiwoo", "Han", "1985-11-23", "84102", "385-555-0166"),
      patientRec("kit-tess", "Tess", "Varga", "1994-02-14", "84321", "435-555-0122", [bp("kit-tess", "2026-11-20", 152, 96)]),
      patientRec("kit-mara", "Mara", "Quill", "1995-03-08", "84107", null),
      // Noor: a current record, a split record at an old ZIP, and one under her previous last name
      patientRec("kit-noor", "Noor", "Haddad", "1988-09-17", "84403", "801-555-0190", [allergy("kit-noor", "Penicillin (hives)")]),
      patientRec("kit-noor-old", "Noor", "Haddad", "1988-09-17", "84118", null, [allergy("kit-noor-old", "Latex")], [{ resourceType: "Observation", category: "laboratory", note: "Outside results could not be retrieved." }]),
      patientRec("kit-noor-maiden", "Noor", "Saleh", "1988-09-17", "84118", null),
      // another Noor Haddad (different birth date) is never this patient
      patientRec("kit-noor-other", "Noor", "Haddad", "1990-02-02", "84403", "801-555-0999", [allergy("kit-noor-other", "OTHER-PERSON-MARKER")]),
      patientRec("kit-ana-a", "Ana", "Ruiz", "1990-04-05", "84060", null),
      patientRec("kit-ana-b", "Ana", "Ruiz", "1990-05-04", "84060", null),
      patientRec("kit-kai-1", "Kai", "Lund", "1979-01-30", "84770", "435-555-0101"),
      patientRec("kit-kai-2", "Kai", "Lund", "1979-01-30", "84770", "435-555-0102"),
      // Omar: an active nitroglycerin order on file (a sildenafil contraindication the rules engine reads)
      patientRec("kit-omar", "Omar", "Ferris", "1970-07-07", "84101", "801-555-0155", [{ resourceType: "MedicationRequest", id: "kit-omar-ntg", subject: { reference: "Patient/kit-omar" }, status: "active", intent: "order", authoredOn: "2026-10-01", medicationCodeableConcept: { text: "nitroglycerin 0.4 mg sublingual tablet as needed for chest pain" } }]),
    ],
  },
  inhouse: { patients: [] },
};

export const TOKEN = "kit-token-0123456789abcdef";
let server: ReturnType<typeof createRecordsServer> | null = null;
let base = "";
export const urls: string[] = [];
/** Start the records server once per test file (call from `before`). */
export async function startRecords(): Promise<void> {
  if (server) return;
  server = createRecordsServer(new Map([["kit", dataset as never]]), [{ name: "kit", token: TOKEN, dataset: "kit" }]);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
export function stopRecords(): void { server?.close(); server = null; }
export const cfg = (): RecordsConfig => ({ base, token: TOKEN, fetch: (async (u: string | URL | Request, init?: RequestInit) => { urls.push(String(u)); return fetch(u, init); }) as typeof fetch });
/** Record ids the harness read clinical rows for, since `mark` (urls.length). */
export const readIds = (mark: number): string[] => [...new Set(urls.slice(mark).map((u) => new URL(u).searchParams).flatMap((q) => [q.get("patient"), q.get("beneficiary")]).filter((x): x is string => !!x))];
export const searches = (mark: number): number => urls.slice(mark).filter((u) => new URL(u).pathname.endsWith("/Patient") || /\/inhouse\/.*patients/.test(new URL(u).pathname)).length;

// ---------- scripted agent ----------
export const call = (tool: ToolCall["tool"], o: Partial<ToolCall> = {}): ToolCall => ({ tool, chart: null, search: null, protocol: null, reply: null, decision: null, ...o });
type ChartU = NonNullable<ToolCall["chart"]>;
export const chart = (o: Partial<ChartU> = {}): ToolCall => call("update_chart", { chart: { language: null, identity: null, consent: null, in_utah: null, stated_age: null, blood_pressure: null, request: null, pregnant: null, breastfeeding: null, allergies: null, answers: [], concerns: [], wants_human: null, emergency: null, ...o } });
export const ident = (p: Person, others: string[] = []): ChartU["identity"] => ({ given: p.given, family: p.family, birth_date: p.birthDate, phone: p.phone, zip: p.zip, other_last_names: others });
export const search = (p: Person, o: Partial<NonNullable<ToolCall["search"]>> = {}): ToolCall => call("search_records", { search: { ...ident(p)!, ...o } });
export const say = (text: string): ToolCall => call("reply", { reply: { text } });
export const submit = (outcome: Decision["outcome"], product_id: string | null = null, needs: Decision["needs"] = []): ToolCall => call("submit_decision", { decision: { outcome, product_id, needs, rationale: "scripted decision for a test" } });
export const protocol = (id: string, kind: "new" | "refill" = "new"): ToolCall => call("load_protocol", { protocol: { product_id: id, kind } });

/** A reviewer that answers with a fixed decision (Stage B stand-in). */
export const reviewer = (d: Partial<Decision> & { outcome: Decision["outcome"] }, extra: Partial<DecideResult> = {}): ReviewFn & { calls: number } => {
  const f = (async () => { f.calls++; return { decision: { prescription: null, needs: d.outcome === "needs_more" ? ["records"] : [], confidence: 0.9, rationale: "reviewer reason", ...d } as Decision, patientReason: "You meet the criteria.", counselingPoints: ["Drink plenty of water."], path: "model", notes: [], costUsd: 0, ...extra }; }) as unknown as ReviewFn & { calls: number };
  f.calls = 0;
  return f;
};
export const NITRO = { catalogItemId: "uti-treatment", strength: "nitrofurantoin monohydrate/macrocrystals 100 mg", form: "capsule", route: "oral", sig: "Take 1 capsule by mouth twice daily with food for 5 days.", quantity: 10, daysSupply: 5, refills: 0 };

export type Script = {
  /** Calls for each model step: (step number across the consult, the context the agent saw). */
  steps: (n: number, user: string) => ToolCall[] | Error;
  urgentAt?: number;
  review?: ReviewFn;
};
/** Deps with scripted seams; `seen` collects every context the agent was shown, `claims` every text the claim check saw. */
export function rig(sc: Script) {
  const seen: string[] = [];
  const claims: string[] = [];
  let n = 0, turn = 0;
  const deps: Deps = {
    cfg: cfg(),
    step: async (_system, user) => { n++; seen.push(user); const c = sc.steps(n, user); if (c instanceof Error) throw c; return { value: { thought: "", calls: c } as Step, costUsd: 0 }; },
    screen: async () => { turn++; return { out: { urgent: sc.urgentAt === turn, what: sc.urgentAt === turn ? "scripted emergency" : "", quote: "" }, costUsd: 0 }; },
    ...(sc.review ? { review: sc.review } : {}),
    translate: async (t, lang) => `[${lang}] ${t}`,
    translateLike: async (t) => t,
    claimCheck: async (t) => { claims.push(t); return t; },
    now: () => NOW,
  };
  return { deps, seen, claims };
}
export const open = (name = "Tess", inline: Inline | null = null): Session => openSession(`kit-${Math.random().toString(36).slice(2, 8)}`, { asOf: AS_OF, timeZone: "America/Denver", patient: { name, state: "UT" }, opening: "hi" }, inline);
export async function talk(s: Session, deps: Deps, ...texts: string[]) {
  const outs = [];
  for (const t of texts) outs.push(await runTurn(s, t, deps));
  return outs;
}
