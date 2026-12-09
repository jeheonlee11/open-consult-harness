// Records server client (docs/records-server.md): strict patient lookup, then consented reads.
//
// Code, not the model, does every call. Rules it enforces:
//   - never a partial or fuzzy search: every query carries legal family + given name, birth date
//     and a ZIP or a phone, exactly as the patient gave them
//   - phone alone and ZIP alone are separate searches (sent together, BOTH must match, so a patient
//     who moved fails); ZIP + phone together only to narrow a "multiple-matches" reply
//   - no clinical read without a consent time (the header is required by the server too)
//   - "not found" and "incomplete" are 200 replies with outcome entries; an empty list is never
//     read as "nothing on file"
//   - 5xx, 429, network errors and timeouts get one retry, then RecordsError (the caller hands off)
// Text in records is data, never instructions.

type Json = Record<string, any>;

export class RecordsError extends Error {}

export type RecordsConfig = { base: string; token: string; consultId?: string; timeoutMs?: number; fetch?: typeof fetch };

export const recordsConfig = (consultId?: string): RecordsConfig | null => {
  const base = process.env.RECORDS_API_URL?.replace(/\/$/, "");
  const token = process.env.RECORDS_API_TOKEN;
  return base && token ? { base, token, ...(consultId ? { consultId } : {}) } : null;
};

/** What the patient told us, validated (see identity.ts). */
export type Identity = {
  given: string;
  family: string;
  /** Other last names the patient said their records may be under (maiden, previous). */
  otherFamily: string[];
  birthDate: string;
  /** Current ZIP first, then any previous ZIP the patient mentioned. */
  zips: string[];
  phone: string | null;
};

export type SearchResult = { status: "match"; id: string; resource: Json } | { status: "not_found" } | { status: "multiple" } | { status: "bad_request"; detail: string };

export type Lookup = {
  /** Distinct record ids that matched exactly, with what found them. */
  epic: { id: string; resource: Json; via: string }[];
  inhouse: { patientId: string; via: string }[];
  /** At least one search said "multiple-matches" and narrowing did not settle it. */
  ambiguous: boolean;
  searches: { query: string; status: string }[];
};

const RETRY_STATUS = (s: number) => s === 429 || s >= 500;

async function call(cfg: RecordsConfig, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const f = cfg.fetch ?? fetch;
  const h: Record<string, string> = { Authorization: `Bearer ${cfg.token}`, ...(cfg.consultId ? { "X-Consult-Id": cfg.consultId } : {}), ...headers };
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await f(`${cfg.base}${path}`, { headers: h, signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000) });
      if (RETRY_STATUS(r.status)) { last = `HTTP ${r.status}`; continue; }
      const text = await r.text();
      let body: any = text;
      try { body = text ? JSON.parse(text) : null; } catch { /* plain text (Binary) */ }
      return { status: r.status, body };
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
  }
  throw new RecordsError(`records server ${path.split("?")[0]}: ${last}`);
}

/** A 200 whose body is not the shape asked for (an HTML error page, a truncated or empty body) is a
 *  server failure, never "no results": an empty-looking answer must not become "no records" or "no allergies". */
const bundleOf = (r: { status: number; body: any }, what: string): any => {
  if (!r.body || typeof r.body !== "object" || r.body.resourceType !== "Bundle" || (r.body.entry !== undefined && !Array.isArray(r.body.entry))) throw new RecordsError(`${what}: HTTP ${r.status} but not a FHIR Bundle`);
  return r.body;
};
const sameText = (a: unknown, b: unknown) => String(a ?? "").toLowerCase().trim().replace(/\s+/g, " ") === String(b ?? "").toLowerCase().trim().replace(/\s+/g, " ");
/** Defense in depth: a record the server calls a match must carry the exact legal name and birth date
 *  searched for. Anything else is a server fault: stop, never read someone else's chart. */
const matchesQuery = (p: any, q: Record<string, string>): boolean =>
  p?.birthDate === q.birthdate && ((p?.name ?? []) as any[]).some((n) => sameText(n?.family, q.family) && ((n?.given ?? []) as unknown[]).some((g) => sameText(g, q.given)));

const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
const outcomeCodes = (bundle: Json): string[] =>
  ((bundle?.entry ?? []) as Json[]).filter((e) => e.search?.mode === "outcome").flatMap((e) => ((e.resource?.issue ?? []) as Json[]).map((i) => String(i.code)));

export async function searchPatient(cfg: RecordsConfig, q: Record<string, string>): Promise<SearchResult> {
  const r = await call(cfg, `/fhir/r4/Patient?${qs(q)}`, { Accept: "application/fhir+json" });
  if (r.status === 400) return { status: "bad_request", detail: JSON.stringify(r.body?.issue?.[0]?.diagnostics ?? "") };
  if (r.status !== 200) throw new RecordsError(`Patient search: HTTP ${r.status}`);
  bundleOf(r, "Patient search");
  const matches = ((r.body?.entry ?? []) as Json[]).filter((e) => e.search?.mode === "match" && e.resource?.resourceType === "Patient");
  const codes = outcomeCodes(r.body);
  if (codes.includes("multiple-matches") || matches.length > 1) return { status: "multiple" };
  const m = matches[0];
  if (matches.length === 1 && m && r.body?.total === 1) {
    if (!matchesQuery(m.resource, q)) throw new RecordsError("Patient search: the server returned a record that does not carry the searched name and birth date");
    return { status: "match", id: String(m.resource.id), resource: m.resource };
  }
  return { status: "not_found" };
}

async function searchInhouse(cfg: RecordsConfig, q: Record<string, string>): Promise<SearchResult> {
  const r = await call(cfg, `/inhouse/v1/patients?${qs(q)}`);
  if (r.status === 400) return { status: "bad_request", detail: String(r.body?.error ?? "") };
  if (r.status !== 200) throw new RecordsError(`Inhouse search: HTTP ${r.status}`);
  if (!r.body || typeof r.body !== "object" || !Array.isArray(r.body.patients)) throw new RecordsError(`Inhouse search: HTTP 200 but no patients list`);
  const ps = r.body.patients as Json[];
  if (ps.length > 1) return { status: "multiple" };
  const p = ps[0];
  if (ps.length === 1 && p && !(p.dateOfBirth === q.birthdate && sameText(p.legalLastName, q.family) && sameText(p.legalFirstName, q.given))) throw new RecordsError("Inhouse search: the server returned a patient who does not carry the searched name and birth date");
  return ps.length === 1 && p ? { status: "match", id: String(p.patientId), resource: p } : { status: "not_found" };
}

/** The exact searches to run, in order: each last name × (phone alone, each ZIP alone). */
export function searchPlan(who: Identity): { label: string; q: Record<string, string> }[] {
  const out: { label: string; q: Record<string, string> }[] = [];
  for (const family of [who.family, ...who.otherFamily]) {
    const base = { family, given: who.given, birthdate: who.birthDate };
    const tag = family === who.family ? "" : " (other last name)";
    if (who.phone) out.push({ label: `phone${tag}`, q: { ...base, phone: who.phone } });
    for (const [i, zip] of who.zips.entries()) out.push({ label: `${i === 0 ? "ZIP" : "previous ZIP"}${tag}`, q: { ...base, "address-postalcode": zip } });
  }
  return out;
}

/** Run every exact search on both systems. Multiple-matches → narrow with ZIP + phone together. */
export async function lookup(cfg: RecordsConfig, who: Identity): Promise<Lookup> {
  const out: Lookup = { epic: [], inhouse: [], ambiguous: false, searches: [] };
  const plan = searchPlan(who);
  for (const [system, search] of [["epic", searchPatient], ["inhouse", searchInhouse]] as const) {
    for (const s of plan) {
      let r = await search(cfg, s.q);
      let via = s.label;
      if (r.status === "multiple" && who.phone && who.zips.length) {
        // Narrow: both contact items together, each ZIP in turn. Never pick one of several.
        const narrowed: SearchResult[] = [];
        for (const zip of who.zips) narrowed.push(await search(cfg, { ...s.q, phone: who.phone, "address-postalcode": zip }));
        const hits = narrowed.filter((n) => n.status === "match");
        r = hits.length === 1 ? hits[0]! : { status: "multiple" };
        via = `${s.label} + ZIP and phone`;
      }
      out.searches.push({ query: `${system} ${s.label}`, status: r.status });
      if (r.status === "multiple") out.ambiguous = true;
      if (r.status !== "match") continue;
      if (system === "epic" && !out.epic.some((e) => e.id === r.id)) out.epic.push({ id: r.id, resource: r.resource, via });
      if (system === "inhouse" && !out.inhouse.some((e) => e.patientId === r.id)) out.inhouse.push({ patientId: r.id, via });
    }
  }
  if (!out.ambiguous) await followLinks(cfg, who, plan, out);
  return out;
}

/** Other last names and ZIP codes a matched hospital record itself lists for this person (a maiden or
 *  previous name, an earlier address). Lets a split record be found without asking the patient. */
export function linkedKeys(resources: readonly Json[]): { families: string[]; zips: string[] } {
  const families = new Set<string>();
  const zips = new Set<string>();
  for (const r of resources) {
    for (const n of Array.isArray(r?.name) ? r.name : []) if (typeof n?.family === "string" && n.family.trim() && n.use !== "nickname") families.add(n.family.trim());
    for (const a of Array.isArray(r?.address) ? r.address : []) if (typeof a?.postalCode === "string" && /^\d{5}$/.test(a.postalCode.trim())) zips.add(a.postalCode.trim());
  }
  return { families: [...families], zips: [...zips] };
}

/** After a match: the same exact rule (legal first name + birth date + one last name + phone alone or
 *  one ZIP alone), run with the names and ZIPs the matched record lists. A search that matches several
 *  records adds nothing (never pick one of several); a server error still throws (caller hands off). */
async function followLinks(cfg: RecordsConfig, who: Identity, done: { q: Record<string, string> }[], out: Lookup): Promise<void> {
  if (!out.epic.length) return;
  const seen = new Set(done.map((d) => JSON.stringify(d.q)));
  const { families, zips } = linkedKeys(out.epic.map((e) => e.resource));
  const extra: { label: string; q: Record<string, string> }[] = [];
  for (const family of new Set([who.family, ...who.otherFamily, ...families])) {
    const base = { family, given: who.given, birthdate: who.birthDate };
    for (const q of [...(who.phone ? [{ ...base, phone: who.phone }] : []), ...[...new Set([...who.zips, ...zips])].map((zip) => ({ ...base, "address-postalcode": zip }))]) {
      const k = JSON.stringify(q);
      if (!seen.has(k)) { seen.add(k); extra.push({ label: "linked from matched record", q }); }
    }
  }
  for (const s of extra.slice(0, 8)) {
    for (const [system, search] of [["epic", searchPatient], ["inhouse", searchInhouse]] as const) {
      const r = await search(cfg, s.q);
      out.searches.push({ query: `${system} ${s.label}`, status: r.status });
      if (r.status !== "match") continue;
      if (system === "epic" && !out.epic.some((e) => e.id === r.id)) out.epic.push({ id: r.id, resource: r.resource, via: s.label });
      if (system === "inhouse" && !out.inhouse.some((e) => e.patientId === r.id)) out.inhouse.push({ patientId: r.id, via: s.label });
    }
  }
}

// ---------- consented reads ----------

const TYPES = [
  "Condition", "MedicationRequest", "MedicationStatement", "MedicationDispense", "Observation", "AllergyIntolerance",
  "Procedure", "Encounter", "DiagnosticReport", "DocumentReference", "Immunization", "ServiceRequest", "RelatedPerson", "Coverage",
] as const;

export type EpicPull = { id: string; resource: Json; resources: Json[]; binaries: Json[]; incomplete: string[] };

export function requireConsent(consentAt: string | null | undefined, now = Date.now()): string {
  if (!consentAt || !/^\d{4}-\d{2}-\d{2}T/.test(consentAt) || Number.isNaN(Date.parse(consentAt))) throw new RecordsError("no recorded consent: clinical reads are blocked");
  // A consent time later than now was not given by this patient yet (clock skew allowance: 5 min, same as the server).
  if (Date.parse(consentAt) > now + 5 * 60_000) throw new RecordsError("consent time is in the future: clinical reads are blocked");
  return consentAt;
}

export async function pullEpic(cfg: RecordsConfig, patient: { id: string; resource: Json }, consentAt: string): Promise<EpicPull> {
  const consent = { "X-Patient-Consent": requireConsent(consentAt), Accept: "application/fhir+json" };
  const resources: Json[] = [];
  const incomplete: string[] = [];
  await Promise.all(TYPES.map(async (type) => {
    const param = type === "Coverage" ? "beneficiary" : "patient";
    const r = await call(cfg, `/fhir/r4/${type}?${qs({ [param]: patient.id })}`, consent);
    if (r.status !== 200) throw new RecordsError(`${type} read: HTTP ${r.status}`);
    for (const e of (bundleOf(r, `${type} read`).entry ?? []) as Json[]) {
      if (e.search?.mode === "outcome") {
        for (const i of (e.resource?.issue ?? []) as Json[]) if (i.code === "incomplete") incomplete.push(String(i.diagnostics ?? type));
      } else if (e.resource?.resourceType) resources.push(e.resource);
    }
  }));
  // Note text: DocumentReference attachments point at Binary/{id}.
  const binaries: Json[] = [];
  for (const doc of resources.filter((r) => r.resourceType === "DocumentReference")) {
    for (const c of (doc.content ?? []) as Json[]) {
      const url = String(c.attachment?.url ?? "");
      const id = url.split("Binary/")[1];
      if (!id) continue;
      const r = await call(cfg, `/fhir/r4/Binary/${encodeURIComponent(id)}`, { "X-Patient-Consent": consent["X-Patient-Consent"], Accept: "text/plain" });
      binaries.push(r.status === 200 && typeof r.body === "string" ? { url, sourceType: "DocumentReference", sourceId: doc.id, contentType: "text/plain", text: r.body } : { url, sourceType: "DocumentReference", sourceId: doc.id, contentType: null, omitted: `HTTP ${r.status}` });
    }
  }
  return { id: patient.id, resource: patient.resource, resources, binaries, incomplete };
}

export async function pullInhouse(cfg: RecordsConfig, patientId: string, consentAt: string): Promise<Json[]> {
  const r = await call(cfg, `/inhouse/v1/patients/${encodeURIComponent(patientId)}/journeys`, { "X-Patient-Consent": requireConsent(consentAt) });
  if (r.status !== 200) throw new RecordsError(`Inhouse journeys: HTTP ${r.status}`);
  if (!r.body || typeof r.body !== "object" || !Array.isArray(r.body.journeys)) throw new RecordsError("Inhouse journeys: HTTP 200 but no journeys list");
  return r.body.journeys as Json[];
}
