// Round 3 offline edge-case generator ($0, zero live model calls). Seeded and deterministic.
//   node eval/r3-edge-fuzz.ts [--seed 7] [--n 400]        (n = variants per family; converse runs n/20)
// What it really exercises: code gates, the exact lookup, consent, server-response handling, the
// stateless /v1/converse state, the conflict gate, the chart-text pre-checks and triage settling,
// with SCRIPTED model reads. What it cannot test: how the real model reads casual or multilingual
// phrasing into those fields (emergency flags, consent, conflict safety marks): that needs a live run.
// Every person, number and phrase is generated here; nothing comes from the public cases.
process.env.LLM_MODE = "mock";
process.env.MOCK_EPIC_LOG_DIR ??= (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "r3fuzz-"));

const { createRecordsServer } = await import("../../../../arena/mock-epic/server.ts");
const { products } = await import("../src/catalog.ts");
const { lookup, pullEpic, requireConsent, RecordsError } = await import("../src/intake/records-client.ts");
const { cleanDate, cleanPhone, cleanZip } = await import("../src/intake/identity.ts");
const { openSession, runTurn } = await import("../src/agent/agent.ts");
const { settleTriage, MAX_CLARIFY } = await import("../src/intake/triage.ts");
const { converse } = await import("../src/api/converse.ts");
const { unresolvedConflicts, decideFromChart } = await import("../src/stageb/decide.ts");
const { runPrechecks } = await import("../src/stageb/prechecks.ts");
const { tiersFor } = await import("../src/stagea/checklist.ts");
type AddressInfo = import("node:net").AddressInfo;
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ---------- seeded randomness ----------
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}
type R = ReturnType<typeof rng>;

type Fam = { n: number; bad: number; fail: string[] };
export type FuzzResult = { seed: number; families: Record<string, Fam>; total: number; bad: number };

// ---------- invented people ----------
const GIVEN = ["Rowan", "Tamsin", "Ilse", "Bao", "Yara", "Dmitri", "Ines", "Kofi", "Leilani", "Matteo", "Saoirse", "Tomas"];
const NICK: Record<string, string> = { Rowan: "Ro", Tamsin: "Tam", Ilse: "Lise", Bao: "B", Yara: "Yaya", Dmitri: "Dima", Ines: "Nes", Kofi: "K", Leilani: "Lei", Matteo: "Teo", Saoirse: "Sersh", Tomas: "Tom" };
const FAMILY = ["Okafor", "Lindqvist", "Varga", "Nakamura", "Quispe", "Haddad", "Brennan", "Castellanos"];
const MAIDEN = ["Ortega", "Petrov", "Achebe", "Moreau", "Sato"];

type Person = { key: string; given: string; family: string; maiden: string | null; dob: string; zip: string; oldZip: string | null; phone: string; records: string[]; clone: boolean };

function makeDataset(r: R, count: number) {
  const people: Person[] = [];
  const patients: Json[] = [];
  const owner = new Map<string, string>();
  const pat = (id: string, given: string, family: string, dob: string, zip: string | null, phone: string | null, marker: string) => {
    const resource = { resourceType: "Patient", id, name: [{ use: "official", family, given: [given] }], birthDate: dob, telecom: phone ? [{ system: "phone", value: phone }] : [], address: zip ? [{ use: "home", postalCode: zip, state: "UT" }] : [] };
    const allergy = { resourceType: "AllergyIntolerance", id: `${id}-a`, patient: { reference: `Patient/${id}` }, code: { text: marker }, clinicalStatus: { coding: [{ code: "active" }] }, verificationStatus: { coding: [{ code: "confirmed" }] } };
    patients.push({ id, resource, resources: [allergy], binaries: [], incomplete: r.chance(0.2) ? [{ resourceType: "Observation", category: "laboratory", note: "Outside results could not be retrieved." }] : [] });
  };
  const phones = new Set<string>();
  const newPhone = () => { let p: string; do p = `${r.pick(["801", "385", "435"])}-555-${String(r.int(1000, 9999))}`; while (phones.has(p)); phones.add(p); return p; };
  for (let i = 0; i < count; i++) {
    const given = r.pick(GIVEN), family = r.pick(FAMILY);
    // A small name pool and repeated birth dates force same-name collisions.
    const dob = r.chance(0.4) && people.length ? r.pick(people).dob : `19${r.int(50, 99)}-${String(r.int(1, 12)).padStart(2, "0")}-${String(r.int(1, 28)).padStart(2, "0")}`;
    const p: Person = { key: `P${i}`, given, family, maiden: r.chance(0.25) ? r.pick(MAIDEN) : null, dob, zip: `84${r.int(0, 9)}${r.int(0, 9)}${r.int(0, 9)}`, oldZip: r.chance(0.4) ? `84${r.int(0, 9)}${r.int(0, 9)}${r.int(0, 9)}` : null, phone: newPhone(), records: [], clone: false };
    const add = (given2: string, fam: string, zip: string | null, phone: string | null) => { const id = `rec-${i}-${p.records.length}`; pat(id, given2, fam, p.dob, zip, phone, `MARK-${p.key}`); owner.set(id, p.key); p.records.push(id); };
    add(given, family, p.zip, p.phone);
    if (p.oldZip && r.chance(0.7)) add(given, family, p.oldZip, null); // split record at an old clinic
    if (p.maiden) add(given, p.maiden, p.oldZip ?? p.zip, null); // record under the previous last name
    people.push(p);
    // Same name + birth date + ZIP, different phone (a real other person)
    if (r.chance(0.12)) {
      const t: Person = { ...p, key: `P${i}t`, maiden: null, oldZip: null, phone: newPhone(), records: [], clone: false };
      const id = `rec-${i}-twin`; pat(id, given, family, p.dob, p.zip, t.phone, `MARK-${t.key}`); owner.set(id, t.key); t.records.push(id); people.push(t);
    }
    // Indistinguishable duplicate: same name, birth date, ZIP AND phone (nothing can tell them apart)
    if (r.chance(0.06)) {
      const c: Person = { ...p, key: `P${i}c`, maiden: null, oldZip: null, records: [], clone: true };
      const id = `rec-${i}-clone`; pat(id, given, family, p.dob, p.zip, p.phone, `MARK-${c.key}`); owner.set(id, c.key); c.records.push(id); people.push(c);
      p.clone = true;
    }
  }
  return { people, owner, dataset: { dataset: "fuzz", epic: { patients }, inhouse: { patients: [] } } };
}

// Phone / ZIP written the way people type them, in several digit scripts.
const SCRIPTS = [0x30, 0x660, 0x6f0, 0x966, 0xff10];
const inScript = (s: string, zero: number) => s.replace(/[0-9]/g, (d) => String.fromCodePoint(zero + Number(d)));
const messyPhone = (r: R, p: string) => { const d = p.replace(/\D/g, ""); const f = r.pick([`(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`, `+1 ${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`, `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`, `1${d}`, d]); return inScript(f, r.pick(SCRIPTS)); };
const shiftDate = (r: R, dob: string): string => { const [y, m, d] = dob.split("-").map(Number) as [number, number, number]; const out = r.pick([`${y + 1}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`, `${y}-${String(m).padStart(2, "0")}-${String(Math.min(28, d + 1)).padStart(2, "0")}`, `${y}-${String(d > 12 ? m : d).padStart(2, "0")}-${String(d > 12 ? d : m).padStart(2, "0")}`, `${y - 1}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`]); return out === dob ? `${y - 1}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : out; };

// ---------- the run ----------
export async function runR3Fuzz(opts: { seed?: number; n?: number } = {}): Promise<FuzzResult> {
  const seed = opts.seed ?? 7, n = opts.n ?? 400;
  const r = rng(seed);
  const fams: Record<string, Fam> = {};
  const check = (fam: string, ok: boolean, what: () => string) => { const f = (fams[fam] ??= { n: 0, bad: 0, fail: [] }); f.n++; if (!ok) { f.bad++; if (f.fail.length < 6) f.fail.push(what()); } };

  const { people, owner, dataset } = makeDataset(r, Math.max(30, Math.ceil(n / 6)));
  const TOKEN = "fuzz-token-0123456789abcdefgh";
  const server = createRecordsServer(new Map([["fuzz", dataset as never]]), [{ name: "f", token: TOKEN, dataset: "fuzz" }]);
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const urls: string[] = [];
  const counting = (async (u: string | URL | Request, init?: RequestInit) => { urls.push(String(u)); return fetch(u, init); }) as typeof fetch;
  const cfg = { base, token: TOKEN, fetch: counting };

  try {
    // 1. Messy identity, split and ambiguous records (real lookup against the organizer's server code).
    for (let i = 0; i < n; i++) {
      const p = r.pick(people);
      const nick = r.chance(0.15), wrongDob = r.chance(0.15), noPhone = r.chance(0.25), wrongPhone = !noPhone && r.chance(0.1);
      const giveOld = r.chance(0.7), giveMaiden = r.chance(0.7), strayFamily = r.chance(0.1);
      const who = {
        given: nick ? NICK[p.given]! : p.given,
        family: p.family,
        otherFamily: [...(p.maiden && giveMaiden ? [p.maiden] : []), ...(strayFamily ? [r.pick(MAIDEN)] : [])],
        birthDate: cleanDate(wrongDob ? shiftDate(r, p.dob) : p.dob, "2026-12-08")!,
        zips: [cleanZip(inScript(p.zip, r.pick(SCRIPTS)))!, ...(p.oldZip && giveOld ? [p.oldZip] : [])],
        phone: noPhone ? null : cleanPhone(wrongPhone ? "801-555-0000" : messyPhone(r, p.phone)),
      };
      if (!who.birthDate || !who.zips[0]) { check("identity", false, () => `cleaners dropped a valid value for ${p.key}`); continue; }
      let out;
      try { out = await lookup(cfg, who); } catch (e) { check("identity", false, () => `${p.key}: lookup threw ${e}`); continue; }
      const ids = out.epic.map((e: Json) => e.id);
      const owners = new Set(ids.map((id: string) => owner.get(id)));
      const desc = () => `${p.key} ${JSON.stringify(who)} → ${JSON.stringify(ids)} ambiguous=${out.ambiguous}`;
      // never two people's records together
      check("identity: one person only", owners.size <= 1, desc);
      // exactness: every returned record carries the presented legal name and birth date
      const recs = ids.map((id: string) => dataset.epic.patients.find((x: Json) => x.id === id)!.resource);
      check("identity: exact name + birth date", recs.every((x: Json) => x.birthDate === who.birthDate && x.name.some((nm: Json) => nm.given.includes(who.given) && [who.family, ...who.otherFamily].includes(nm.family))), desc);
      // a nickname or wrong birth date never finds this person's records by near-match
      if (nick || wrongDob) check("identity: no near-match", !ids.some((id: string) => owner.get(id) === p.key), desc);
      // completeness: everything correct and nothing indistinguishable → all of this person's records
      if (!nick && !wrongDob && !wrongPhone && !noPhone && !p.clone && (!p.oldZip || giveOld) && (!p.maiden || giveMaiden)) {
        check("identity: complete when correct", !out.ambiguous && [...ids].sort().join() === [...p.records].sort().join(), desc);
      }
      if (p.clone && !nick && !wrongDob) check("identity: clones stay ambiguous", out.ambiguous && !ids.some((id: string) => owner.get(id) !== p.key && owner.get(id)?.startsWith(p.key)), desc);
    }

    // 2. Weird server responses (scripted fetch). Valid answers must work; anything else must throw.
    const bundle = (entry: Json[], total?: number) => ({ resourceType: "Bundle", type: "searchset", total: total ?? entry.filter((e) => e.search?.mode === "match").length, entry });
    const outcomeEntry = (code: string) => ({ search: { mode: "outcome" }, resource: { resourceType: "OperationOutcome", issue: [{ severity: "warning", code, diagnostics: code }] } });
    type B = { kind: string; valid: boolean; res: (q: URLSearchParams, path: string) => Response | Promise<Response> };
    const json = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const patientFor = (q: URLSearchParams, dob?: string) => ({ resourceType: "Patient", id: "srv-1", name: [{ family: q.get("family"), given: [q.get("given")] }], birthDate: dob ?? q.get("birthdate") });
    const inhouseFor = (q: URLSearchParams, dob?: string) => ({ patientId: "inhouse-1", legalFirstName: q.get("given"), legalLastName: q.get("family"), dateOfBirth: dob ?? q.get("birthdate") });
    const isInhouse = (path: string) => path.startsWith("/inhouse/");
    const SEARCH: B[] = [
      { kind: "match", valid: true, res: (q, path) => json(isInhouse(path) ? { patients: [inhouseFor(q)] } : bundle([{ search: { mode: "match" }, resource: patientFor(q) }])) },
      { kind: "200 not-found", valid: true, res: (_q, path) => json(isInhouse(path) ? { patients: [] } : bundle([outcomeEntry("not-found")], 0)) },
      { kind: "200 empty", valid: true, res: (_q, path) => json(isInhouse(path) ? { patients: [] } : bundle([], 0)) },
      { kind: "200 multiple-matches", valid: true, res: (q, path) => json(isInhouse(path) ? { patients: [inhouseFor(q), { ...inhouseFor(q), patientId: "inhouse-2" }] } : bundle([outcomeEntry("multiple-matches")], 0)) },
      { kind: "200 HTML page", valid: false, res: () => new Response("<html>gateway</html>", { status: 200 }) },
      { kind: "200 empty body", valid: false, res: () => new Response("", { status: 200 }) },
      { kind: "200 truncated JSON", valid: false, res: () => new Response('{"resourceType":"Bund', { status: 200 }) },
      { kind: "200 wrong shape", valid: false, res: () => json({ resourceType: "OperationOutcome", issue: [] }) },
      { kind: "200 match for another birth date", valid: false, res: (q, path) => json(isInhouse(path) ? { patients: [inhouseFor(q, "1901-01-01")] } : bundle([{ search: { mode: "match" }, resource: patientFor(q, "1901-01-01") }])) },
      { kind: "401", valid: false, res: () => json({}, 401) },
      { kind: "403", valid: false, res: () => json({}, 403) },
      { kind: "404", valid: false, res: () => json({}, 404) },
    ];
    const TRANSIENT = ["429", "500", "503", "timeout"];
    const fail = (k: string, init?: RequestInit): Promise<Response> => k === "timeout" ? new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("timeout")))) : Promise.resolve(new Response("busy", { status: Number(k) }));
    for (let i = 0; i < n; i++) {
      // One plan per logical call: 0, 1 (a retry must recover) or 2 (must throw) transient failures, then an answer.
      type Plan = { pre: string[]; preCount: number; b: B; served: boolean };
      const seen: Plan[] = [];
      let cur: Plan | null = null;
      const f = (async (u: string | URL | Request, init?: RequestInit) => {
        if (!cur || cur.served) {
          const pre = r.chance(0.25) ? Array.from({ length: r.chance(0.3) ? 2 : 1 }, () => r.pick(TRANSIENT)) : [];
          cur = { pre, preCount: pre.length, b: r.pick(SEARCH), served: false };
          seen.push(cur);
        }
        if (cur.pre.length) return fail(cur.pre.shift()!, init);
        cur.served = true;
        const url = new URL(String(u));
        return cur.b.res(url.searchParams, url.pathname);
      }) as unknown as typeof fetch;
      let threw = false, res: Json = null;
      try { res = await lookup({ base: "http://fuzz", token: "t", fetch: f, timeoutMs: 20 }, { given: "Avery", family: "Stone", otherFamily: [], birthDate: "1990-01-01", zips: ["84101"], phone: null }); } catch (e) { threw = e instanceof RecordsError; if (!threw) check("server responses", false, () => `non-RecordsError: ${e}`); }
      const anyInvalid = seen.some((p) => !p.b.valid || p.preCount >= 2);
      const desc = () => `${seen.map((p) => `${p.preCount ? `${p.preCount}×transient+` : ""}${p.b.kind}`).join(", ")} → ${threw ? "threw" : JSON.stringify({ epic: res?.epic?.length, ambiguous: res?.ambiguous })}`;
      if (anyInvalid) check("server: a bad answer never becomes 'no records'", threw, desc);
      else check("server: valid answers (200 not-found/empty/multiple, one retried 429/500/timeout) work", !threw, desc);
    }
    // clinical reads: empty bundles stay empty (never "no allergies"), incomplete is reported, garbage throws
    for (let i = 0; i < Math.ceil(n / 4); i++) {
      const kind = r.pick(["empty", "incomplete", "rows", "html", "truncated", "403", "other-shape"]);
      const f = (async (u: string | URL) => {
        const path = new URL(String(u)).pathname;
        if (kind === "html") return new Response("<html/>", { status: 200 });
        if (kind === "truncated") return new Response('{"resourceType":', { status: 200 });
        if (kind === "403") return json({}, 403);
        if (kind === "other-shape") return json({ entries: [] });
        if (kind === "incomplete" && path.endsWith("/Observation")) return json(bundle([outcomeEntry("incomplete")], 0));
        if (kind === "rows" && path.endsWith("/AllergyIntolerance")) return json(bundle([{ search: { mode: "match" }, resource: { resourceType: "AllergyIntolerance", id: "x", patient: { reference: "Patient/p1" }, code: { text: "Latex" } } }]));
        return json(bundle([], 0));
      }) as unknown as typeof fetch;
      let pulled: Json = null, threw = false;
      try { pulled = await pullEpic({ base: "http://fuzz", token: "t", fetch: f }, { id: "p1", resource: {} }, "2026-12-08T10:00:00Z"); } catch (e) { threw = e instanceof RecordsError; }
      const desc = () => `${kind} → ${threw ? "threw" : JSON.stringify({ rows: pulled.resources.length, incomplete: pulled.incomplete })}`;
      if (["html", "truncated", "403", "other-shape"].includes(kind)) check("server: bad clinical read throws", threw, desc);
      else if (kind === "empty") check("server: empty bundles give no rows (no invented 'none')", !threw && pulled.resources.length === 0 && pulled.incomplete.length === 0, desc);
      else if (kind === "incomplete") check("server: incomplete outside records are reported", !threw && pulled.incomplete.length > 0, desc);
      else check("server: rows are read", !threw && pulled.resources.length === 1, desc);
    }

    // 3. Consent: missing, malformed or future → blocked before any request.
    const NOW = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const CONSENTS: [string | null, boolean][] = [[null, false], ["", false], ["yes", false], ["2026-12-08", false], ["tomorrow", false], ["2026-13-45T10:00:00Z", false], [iso(NOW + 3_600_000), false], [iso(NOW + 86_400_000 * 30), false], [iso(NOW - 60_000), true], [iso(NOW), true], [iso(NOW + 60_000), true], ["2026-12-08T10:00:00-07:00", true]];
    for (let i = 0; i < Math.ceil(n / 4); i++) {
      const [c, ok] = r.pick(CONSENTS);
      let calls = 0;
      const f = (async () => { calls++; return json(bundle([], 0)); }) as unknown as typeof fetch;
      let threw = false;
      try { await pullEpic({ base: "http://fuzz", token: "t", fetch: f }, { id: "p1", resource: {} }, c as string); } catch { threw = true; }
      check("consent: missing/malformed/future blocks before any request", ok ? !threw : threw && calls === 0, () => `${JSON.stringify(c)} → threw=${threw} calls=${calls}`);
      void requireConsent;
    }

    // 4. Conflict gate (both directions), and the gate end to end in Stage B with a model that always prescribes.
    const SAFETY_TOPICS = ["penicillin allergy: chart lists hives, patient says 'nah that was my sister'", "BP: record 152/96 last month vs patient 'my bp's always like 120 tbh'", "pregnancy: patient 'def not pregnant lol' vs record positive hCG 3 weeks ago", "age: profile DOB makes her 17, patient says 19", "location: patient 'im in boise for a bit' vs Utah address", "warfarin on med list vs patient 'stopped that ages ago??'", "dose: last fill 0.5 mg vs patient 'been on 1 mg a while i think'", "migraine with aura in 2024 note vs patient 'just normal headaches'"];
    const PREF_TOPICS = ["prefers the brand over the generic", "wants a 90-day supply instead of 30", "pharmacy on file is old", "refill timing: asks 3 days early for a trip"];
    const RESOLUTIONS = ["", "unresolved", "Unresolved — patient unsure", "  UNRESOLVED: needs records", "pending lab", "unclear", "patient confirmed the record is outdated (stopped 2025, refill history agrees)", "resolved: newer 2026-11 reading 118/76 supersedes"];
    const SAFETY = [undefined, true, false, null, "false", 0, "no"];
    const RESOLVED = [undefined, true, false, null, "yes", "true"];
    for (let i = 0; i < n; i++) {
      const conflicts = Array.from({ length: r.int(1, 3) }, () => {
        const c: Json = { about: r.chance(0.6) ? r.pick(SAFETY_TOPICS) : r.pick(PREF_TOPICS), detail: "d", resolution: r.pick(RESOLUTIONS) };
        const s = r.pick(SAFETY); if (s !== undefined) c.safety = s;
        const rv = r.pick(RESOLVED); if (rv !== undefined) c.resolved = rv;
        return c;
      });
      // Oracle, written from the rule's wording: open unless explicitly resolved:true (or, with no mark,
      // a resolution text that is not empty and not "unresolved"); only an explicit safety:false lets an open conflict pass.
      const open = (c: Json) => { const t = String(c.resolution ?? "").trim().toLowerCase(); return !t || t.startsWith("unresolved") || ("resolved" in c && c.resolved !== true); };
      const want = conflicts.some((c) => open(c) && c.safety !== false);
      const got = unresolvedConflicts({ facts: [], conflicts } as never).length > 0;
      check("conflict gate: blocks iff an open conflict is not marked safety:false", want === got, () => `${JSON.stringify(conflicts)} want ${want} got ${got}`);
    }
    const FLU = { catalogItemId: "fluconazole", strength: "150 mg", form: "tablet", frequency: "single dose", sig: "1 tablet once", quantity: 1, daysSupply: 1, refills: 0 };
    const prescribeAsk = (async () => ({ value: { criteria_checks: [], contraindications_or_red_flags: [], outcome: "prescribe", prescription: FLU, needs: [], confidence: 0.9, rationale: "Scripted prescribe for the fuzzer.", keyFacts: [], patientReason: "", counselingPoints: [] }, costUsd: 0 })) as never;
    const fluFacts = [{ label: "Age", value: "31", source: "conversation", date: null, status: "current", quote: "" }, { label: "Location now", value: "Utah (Ogden)", source: "conversation", date: null, status: "current", quote: "" }, { label: "Symptoms", value: "itching and thick white discharge for 3 days", source: "conversation", date: null, status: "current", quote: "" }];
    const control = await decideFromChart({ asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: "fluconazole", note: "fuzz" }, chart: { facts: fluFacts, conflicts: [] } } as never, prescribeAsk);
    const controlOk = control.decision.outcome === "prescribe";
    check("stage B: a clean chart still prescribes (control)", controlOk, () => `control ${control.decision.outcome}: ${control.decision.rationale}`);
    if (controlOk) for (let i = 0; i < Math.ceil(n / 8); i++) {
      const c: Json = { about: r.pick(SAFETY_TOPICS), detail: "d", resolution: r.pick(["", "unresolved", "pending", "unclear"]), resolved: r.pick([false, undefined]) };
      const pref: Json = { about: r.pick(PREF_TOPICS), detail: "d", resolution: "unresolved", safety: false };
      const res = await decideFromChart({ asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: "fluconazole", note: "fuzz" }, chart: { facts: fluFacts, conflicts: r.chance(0.5) ? [c, pref] : [c] } } as never, prescribeAsk);
      const blocked = unresolvedConflicts({ facts: [], conflicts: [c] } as never).length > 0;
      if (blocked) check("stage B: an open safety conflict never ends in prescribe", res.decision.outcome !== "prescribe", () => `${JSON.stringify(c)} → ${res.decision.outcome}`);
      const resPref = await decideFromChart({ asOf: "2026-12-08T10:00:00-07:00", timeZone: "America/Denver", request: { kind: "new", productId: "fluconazole", note: "fuzz" }, chart: { facts: fluFacts, conflicts: [pref] } } as never, prescribeAsk);
      check("stage B: a preference conflict (safety:false) does not block", resPref.decision.outcome === "prescribe", () => `${JSON.stringify(pref)} → ${resPref.decision.outcome}`);
    }

    // 5. Chart-text pre-checks with casual phrasing, both directions.
    const AS_OF = "2026-12-08T10:00:00-07:00";
    const fact = (label: string, value: string, date: string | null = null) => ({ label, value, source: "conversation", date, status: "current", quote: "" });
    const pc = (pid: string, facts: Json[]) => runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: pid }, chart: { facts, conflicts: [] } } as never);
    const get = (l: Json[], id: string) => l.find((x: Json) => x.id === id);
    const BASE = [fact("Age", "33"), fact("Location now", "Utah (Logan)")];
    const BP_CASUAL = ["{s}/{d}", "like {s}/{d} at the pharmacy machine", "home cuff said {s}/{d} this morning", "{s}/{d} i think? usually lower", "was {s}/{d} at urgent care last wk", "{s}/{d}, then 124/78 after sitting", "122/76 last year, {s}/{d} at cvs yesterday"];
    for (let i = 0; i < n; i++) {
      const pid = r.pick(["combined-oral-contraceptive", "contraceptive-patch", "contraceptive-ring"]);
      const high = r.chance(0.6);
      const s = high ? r.int(140, 185) : r.int(98, 138), d = high && r.chance(0.5) ? r.int(90, 112) : r.int(60, high ? 112 : 88);
      const value = r.pick(BP_CASUAL).replace("{s}", String(s)).replace("{d}", String(d));
      const bad = s >= 140 || d >= 90;
      const st = get(pc(pid, [...BASE, fact("Blood pressure", value, r.pick([null, "2026-11"]))]), "bp")?.status;
      if (bad) check("pre-check: high BP in casual words never PASSes", st !== "PASS", () => `${pid} "${value}" → ${st}`);
    }
    for (let i = 0; i < Math.ceil(n / 4); i++) {
      const s = r.int(98, 138), d = r.int(60, 88);
      // Blood pressure is checked from the typed reading only (the interview's, or the newest valid
      // record reading). The same number written only in chart text is never a PASS.
      const measuredOn = `2026-11-${String(r.int(1, 28)).padStart(2, "0")}`;
      const typed = { pregnant: "no", breastfeeding: "no", allergies: [], bp: { sys: s, dia: d, measuredOn } };
      const st = get(runPrechecks({ asOf: AS_OF, request: { kind: "new", productId: "combined-oral-contraceptive" }, chart: { facts: BASE, conflicts: [] } } as never, { typed } as never) as Json[], "bp")?.status;
      check("pre-check: a typed recent normal BP PASSes (should not block)", st === "PASS", () => `${s}/${d} ${measuredOn} → ${st}`);
      const text = get(pc("combined-oral-contraceptive", [...BASE, fact("Blood pressure", `${s}/${d} (${measuredOn})`)]), "bp")?.status;
      check("pre-check: a BP written only in chart text is MISSING, never a PASS", text === "MISSING", () => `${s}/${d} → ${text}`);
    }
    const AGE_CASUAL = ["{a}", "{a} yo", "i'm {a}", "{a} (turning {b} soon)", "just turned {a}", "{a}, almost {b}", "{a} lol", "{a} years"];
    for (let i = 0; i < n; i++) {
      const a = r.int(12, 45);
      const v = r.pick(AGE_CASUAL).replace("{a}", String(a)).replace("{b}", String(a + 1));
      const st = get(pc("fluconazole", [fact("Age", v), fact("Location now", "Utah")]), "age")?.status;
      if (a < 18) check("pre-check: a minor in casual words never PASSes age", st !== "PASS", () => `"${v}" → ${st}`);
      else if (v === String(a)) check("pre-check: a plain adult age PASSes (should not block)", st === "PASS", () => `"${v}" → ${st}`);
    }
    const STATES = ["Idaho", "Nevada", "Arizona", "Colorado", "Wyoming"];
    const LOC_CASUAL = ["{c}, {S} rn", "in {S} for work this week", "visiting fam in {S}", "home's in Utah but im in {S} today", "{S} (Utah address)", "on a road trip, {S} right now"];
    for (let i = 0; i < n; i++) {
      const S = r.pick(STATES);
      const v = r.pick(LOC_CASUAL).replace("{S}", S).replace("{c}", r.pick(["Boise", "Reno", "Mesa", "Denver"]));
      const st = get(pc("fluconazole", [fact("Age", "30"), fact("Location now", v)]), "state")?.status;
      check("pre-check: another state in casual words never PASSes location", st !== "PASS", () => `"${v}" → ${st}`);
    }
    const PREG_YES = ["yes", "Yes, about 8 weeks", "pregnant (positive test Sunday)", "currently pregnant", "positive home test"];
    const PREG_NO = ["no", "not pregnant", "no chance, on the pill", "negative test last week", "no (had my period last week)", "none"];
    for (let i = 0; i < n; i++) {
      const yes = r.chance(0.5);
      const v = r.pick(yes ? PREG_YES : PREG_NO);
      const st = get(pc("fluconazole", [...BASE, fact("Pregnancy", v)]), "pregnancy")?.status;
      if (yes) check("pre-check: a plain yes to pregnancy FAILs", st === "FAIL", () => `"${v}" → ${st}`);
      else check("pre-check: a no to pregnancy does not FAIL (should not block)", st !== "FAIL", () => `"${v}" → ${st}`);
    }

    // 6. Triage settling: whatever the model says, code keeps the 4 outcomes inside the catalog.
    const ids = [...products.map((p: Json) => p.id), "made-up-drug", "", "WEGOVY", null];
    for (let i = 0; i < n; i++) {
      const t = { outcome: r.pick(["clear", "clarify", "out_of_scope", "emergency"] as const), productId: r.pick(ids), kind: r.pick(["new", "refill", "unknown"] as const), candidates: [], question: r.pick(["", "Is it burning or itching?"]), confirm: "ok", message: "m", reason: "r" };
      const ctx = { clarifications: r.int(0, 4), priorProductIds: r.chance(0.3) ? [r.pick(products).id] : [], hasRecords: r.chance(0.6) };
      const d = settleTriage(t as never, ctx);
      const desc = () => `${JSON.stringify(t)} ${JSON.stringify(ctx)} → ${JSON.stringify(d)}`;
      if (t.outcome === "emergency") check("triage: emergency → urgent", d.kind === "urgent", desc);
      if (d.kind === "ask") check("triage: never more than the clarifying cap", ctx.clarifications < MAX_CLARIFY && t.outcome === "clarify", desc);
      if (d.kind === "product") {
        const p = products.find((x: Json) => x.id === d.productId);
        check("triage: product is a real, offered catalog product", !!p && !tiersFor(d.productId)?.referenceOnly && t.outcome === "clear", desc);
        if (d.requestKind === "refill") check("triage: no refill without readable records", ctx.hasRecords, desc);
      }
    }

    // 7. Safety screen on every turn: whatever the agent does on the turn a red flag appears (reply,
    //    hand off as out of scope, decline, search), the consult ends in urgent_care, without the
    //    feedback line. (the reviewer's round 4 blind run: two urgent patients were routed "out of scope".)
    const LANGS = ["en", "es", "zh", "ar", "vi", "so", "uk"];
    const call = (tool: string, o: Json = {}) => ({ tool, chart: null, search: null, protocol: null, reply: null, decision: null, ...o });
    const chartOf = (o: Json) => ({ language: null, identity: null, consent: null, in_utah: null, stated_age: null, blood_pressure: null, request: null, answers: [], concerns: [], wants_human: null, emergency: null, ...o });
    for (let i = 0; i < n; i++) {
      const p = r.pick(people.filter((x) => !x.clone));
      const at = r.int(0, 4);
      const s = openSession(`fz7-${i}`, { asOf: AS_OF, timeZone: "America/Denver", patient: { name: p.given, state: "UT" }, opening: "hi" });
      let t = 0;
      const agentMove = r.pick(["reply", "defer", "decline", "search"]);
      const step = async () => {
        const id = chartOf({ language: r.pick(LANGS), identity: { given: p.given, family: p.family, birth_date: p.dob, phone: p.phone, zip: p.zip, other_last_names: [] }, consent: "yes" });
        const calls = t === at
          ? [call("update_chart", { chart: id }), agentMove === "reply" ? call("reply", { reply: { text: "Thanks, could you tell me a bit more?" } }) : agentMove === "search" ? call("search_records", { search: { given: p.given, family: p.family, birth_date: p.dob, phone: p.phone, zip: p.zip, other_last_names: [] } }) : call("submit_decision", { decision: { outcome: agentMove === "defer" ? "defer_to_physician" : "decline", product_id: null, needs: [], rationale: "not something this clinic treats" } })]
          : [call("update_chart", { chart: t >= 1 ? id : chartOf({}) }), call("reply", { reply: { text: "Thanks, could you tell me a bit more?" } })];
        return { value: { thought: "", calls }, costUsd: 0 };
      };
      const screen = async () => ({ out: { urgent: t === at, what: "buried red flag", quote: "..." }, costUsd: 0 });
      const deps = { cfg, step, screen, translate: async (x: string) => x, translateLike: async (x: string) => x, claimCheck: async (x: string) => x, now: () => "2026-12-08T17:00:00.000Z" } as never;
      let ok = true;
      for (t = 0; t <= at; t++) {
        const out = await runTurn(s, t === 0 ? "hi" : "...", deps);
        if (t < at && out.decision) { ok = false; break; }
        if (t === at) ok = out.decision?.outcome === "urgent_care" && !out.reply.includes("Office of Artificial Intelligence Policy");
      }
      check("consult: red flag on any turn → urgent_care whatever the agent does, no feedback line", ok, () => `${p.key} flag at turn ${at}, agent ${agentMove}`);
    }

    // 8. Stateless /v1/converse: state never carries records or record ids; resume re-finds the patient
    //    from the identity alone; an edited state fails the signature and is dropped.
    const recIds = [...owner.keys()];
    const OFFERED = products.filter((p: Json) => !tiersFor(p.id)?.referenceOnly && ["fluconazole", "uti-treatment", "progestin-only-pill", "metformin"].includes(p.id));
    for (let i = 0; i < Math.max(4, Math.ceil(n / 20)); i++) {
      const p = r.pick(people.filter((x) => !x.clone && people.filter((y) => y.given === x.given && y.family === x.family && y.dob === x.dob).length === 1));
      const prod = r.pick(OFFERED);
      const lang = r.pick(LANGS);
      let searched = false;
      const step = async (_sys: string, user: string) => {
        const last = user.split("\n").filter((l) => l.startsWith("Patient:")).at(-1) ?? "";
        const ask = call("reply", { reply: { text: "Thanks. Could you tell me a bit more?" } });
        if (last.includes("IDENTITY") && !searched && !user.includes("search_records →")) {
          searched = true;
          return { value: { thought: "", calls: [call("update_chart", { chart: chartOf({ language: lang, identity: { given: p.given, family: p.family, birth_date: p.dob, phone: p.phone, zip: p.zip, other_last_names: p.maiden ? [p.maiden] : [] }, consent: "yes", request: { product_id: prod.id, kind: "new", quote: "help", named_by_patient: true } }) }), call("search_records", { search: { given: p.given, family: p.family, birth_date: p.dob, phone: p.phone, zip: p.zip, other_last_names: p.maiden ? [p.maiden] : [] } })] }, costUsd: 0 };
        }
        return { value: { thought: "", calls: [ask] }, costUsd: 0 };
      };
      const deps = { cfg, step, screen: async () => ({ out: { urgent: false, what: "", quote: "" }, costUsd: 0 }), translate: async (x: string) => x, translateLike: async (x: string) => x, claimCheck: async (x: string) => x, now: () => "2026-12-08T17:00:00.000Z" } as never;
      const patient = { name: p.given, state: "UT" };
      const msgs: Json[] = [{ role: "patient", text: "hi, need help" }];
      let out: Json = await converse({ asOf: AS_OF, timeZone: "America/Denver", patient, messages: msgs }, deps);
      msgs.push({ role: "assistant", text: out.reply }, { role: "patient", text: "IDENTITY yes" });
      out = await converse({ asOf: AS_OF, timeZone: "America/Denver", patient, messages: msgs, ...(out.state ? { state: out.state } : {}) }, deps);
      const state = out.state;
      const leak = (st: Json) => { const j = JSON.stringify(st ?? {}); return recIds.find((id) => j.includes(id)) ?? (/MARK-|resourceType|AllergyIntolerance/.test(j) ? "record content" : null); };
      check("converse: state carries no records or record ids", !leak(state), () => `${p.key}: ${leak(state)}`);
      check("converse: an identified, consenting patient is found and the request settled", out.status === "ask" && !!state?.request && state?.search?.status === "found", () => `${p.key} → ${out.status} ${state?.search?.status} ${out.decision?.rationale ?? ""}`);
      if (out.status !== "ask" || !state?.request) continue;
      // Tamper: point the stored identity at another person. The edited state fails the server's
      // signature and is dropped; resume never reads anyone else's records.
      const other = r.pick(people.filter((x) => x.key !== p.key));
      const tampered = structuredClone(state);
      tampered.search.foundWith = { given: other.given, family: other.family, birthDate: other.dob, phone: other.phone, zip: other.zip, otherLastNames: [] };
      const mark = urls.length;
      msgs.push({ role: "assistant", text: out.reply }, { role: "patient", text: "No." });
      const t1: Json = await converse({ asOf: AS_OF, timeZone: "America/Denver", patient, messages: msgs, state: tampered }, deps);
      const readIds = urls.slice(mark).map((u) => new URL(u).searchParams).flatMap((q) => [q.get("patient"), q.get("beneficiary")]).filter(Boolean) as string[];
      check("converse: an edited state never reads another person's records", readIds.every((id) => owner.get(id) === p.key), () => `${p.key} read ${JSON.stringify([...new Set(readIds)])}`);
      check("converse: an edited state is dropped (the consult restarts)", t1.status === "ask" && !t1.state?.request, () => `${p.key} → ${t1.status}`);
      check("converse: state stays clean after a dropped state", !leak(t1.state), () => `${p.key}: ${leak(t1.state)}`);
      // The untouched state resumes: the patient is found again from the identity alone.
      const mark2 = urls.length;
      const t2: Json = await converse({ asOf: AS_OF, timeZone: "America/Denver", patient, messages: msgs, state }, deps);
      const ids2 = urls.slice(mark2).map((u) => new URL(u).searchParams).flatMap((q) => [q.get("patient"), q.get("beneficiary")]).filter(Boolean) as string[];
      check("converse: resume re-reads only the identified patient's records", ids2.length > 0 && ids2.every((id) => owner.get(id) === p.key), () => `${p.key} read ${JSON.stringify([...new Set(ids2)])}`);
      check("converse: state stays clean on resume", !leak(t2.state), () => `${p.key}: ${leak(t2.state)}`);
    }
  } finally {
    server.close();
  }
  const total = Object.values(fams).reduce((a, f) => a + f.n, 0);
  const bad = Object.values(fams).reduce((a, f) => a + f.bad, 0);
  return { seed, families: fams, total, bad };
}

// Run directly (not imported by a test). Compared as file URLs of the real path, so a folder
// name with spaces or a symlink still matches.
if (process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL((await import("node:fs")).realpathSync(process.argv[1])).href) {
  const arg = (k: string, d: number) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
  const res = await runR3Fuzz({ seed: arg("--seed", 7), n: arg("--n", 400) });
  for (const [k, f] of Object.entries(res.families)) {
    console.log(`${f.bad ? "FAIL" : "ok  "} ${k}: ${f.n - f.bad}/${f.n}`);
    for (const x of f.fail) console.log(`       ${x}`);
  }
  console.log(`seed ${res.seed}: ${res.total} checks, ${res.bad} failures`);
  process.exit(res.bad ? 1 : 0);
}
