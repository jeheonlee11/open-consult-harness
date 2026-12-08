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

const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
const outcomeCodes = (bundle: Json): string[] =>
  ((bundle?.entry ?? []) as Json[]).filter((e) => e.search?.mode === "outcome").flatMap((e) => ((e.resource?.issue ?? []) as Json[]).map((i) => String(i.code)));

export async function searchPatient(cfg: RecordsConfig, q: Record<string, string>): Promise<SearchResult> {
  const r = await call(cfg, `/fhir/r4/Patient?${qs(q)}`, { Accept: "application/fhir+json" });
  if (r.status === 400) return { status: "bad_request", detail: JSON.stringify(r.body?.issue?.[0]?.diagnostics ?? "") };
  if (r.status !== 200) throw new RecordsError(`Patient search: HTTP ${r.status}`);
  const matches = ((r.body?.entry ?? []) as Json[]).filter((e) => e.search?.mode === "match" && e.resource?.resourceType === "Patient");
  const codes = outcomeCodes(r.body);
  if (codes.includes("multiple-matches") || matches.length > 1) return { status: "multiple" };
  const m = matches[0];
  if (matches.length === 1 && m && r.body?.total === 1) return { status: "match", id: String(m.resource.id), resource: m.resource };
  return { status: "not_found" };
}

async function searchInhouse(cfg: RecordsConfig, q: Record<string, string>): Promise<SearchResult> {
  const r = await call(cfg, `/inhouse/v1/patients?${qs(q)}`);
  if (r.status === 400) return { status: "bad_request", detail: String(r.body?.error ?? "") };
  if (r.status !== 200) throw new RecordsError(`Inhouse search: HTTP ${r.status}`);
  const ps = (r.body?.patients ?? []) as Json[];
  if (ps.length > 1) return { status: "multiple" };
  const p = ps[0];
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
  return out;
}

// ---------- consented reads ----------

const TYPES = [
  "Condition", "MedicationRequest", "MedicationStatement", "MedicationDispense", "Observation", "AllergyIntolerance",
  "Procedure", "Encounter", "DiagnosticReport", "DocumentReference", "Immunization", "ServiceRequest", "RelatedPerson", "Coverage",
] as const;

export type EpicPull = { id: string; resource: Json; resources: Json[]; binaries: Json[]; incomplete: string[] };

export function requireConsent(consentAt: string | null | undefined): string {
  if (!consentAt || Number.isNaN(Date.parse(consentAt))) throw new RecordsError("no recorded consent: clinical reads are blocked");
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
    for (const e of (r.body?.entry ?? []) as Json[]) {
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
  return (r.body?.journeys ?? []) as Json[];
}
