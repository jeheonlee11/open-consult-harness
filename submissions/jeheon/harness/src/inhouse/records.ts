// Reads the new record format (schemaVersion "challenge.inhouse-records.v1": Inhouse Care journeys plus
// the raw Epic FHIR snapshot) into one flat list of source items for Stage A.
//
// Code only, and no clinical verdicts: it copies what each source says, with its status, date and
// own words. It never decides what an entry means ("ruled out", "family history", "old enough to
// ignore"); the chart writer reads that in context. What code does here:
//   - keeps every status field as written (verificationStatus, clinicalStatus, status)
//   - drops rows whose subject is another patient (by FHIR reference id), counted separately
//   - dates every item and computes its age in days (for the harness only: computed numbers are
//     never written into the chart, the rough Stage A scorer counts them as made up)
//   - pairs each intake answer with its question text (arena/questionnaires.json)
//   - lists identity values side by side when sources disagree (no pick)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type FhirResource = { resourceType: string; id?: string; [k: string]: unknown };

/** One fact as a source states it. */
export type SourceItem = {
  /** Where it came from, e.g. "epic Condition/c3a6" or "care answers.C5". */
  ref: string;
  kind: string;
  label: string;
  value: string;
  date: string | null;
  /** Days between date and asOf. Harness-internal: never copy into the chart. */
  ageDays: number | null;
  /** Status fields exactly as written, joined (e.g. "verification refuted · clinical active"). */
  status: string;
  /** The source's own words (code text, value text, notes, note body). */
  quote: string;
};

export type Answer = { id: string; question: string; answer: string };

export type JourneySummary = {
  journeyId: string;
  kind: string;
  statusCode: string;
  createdAt: string;
  medication: string;
  /** What the clinician wrote, as written (null when nothing was prescribed). */
  prescribed: { name: string; strength: string; form: string; route: string; directions: string; quantity: number; daysSupply: number; refills: number } | null;
  pickupStatus: string | null;
  priorAuthStatus: string | null;
  declinedReason: string | null;
  renewalOpensAt: string | null;
  /** Last timeline event time (best available "when it happened"). */
  lastEventAt: string | null;
  answers: Answer[];
  /** Round 3: the request under review built from this conversation (not an Inhouse care record). */
  fromConversation: boolean;
};

export type InhouseDigest = {
  asOf: string;
  identity: {
    names: { source: string; value: string }[];
    birthDates: { source: string; value: string; age: number | null }[];
    sex: { source: string; value: string }[];
    /** True when the sources give different birth dates (both are kept; no pick). */
    birthDateConflict: boolean;
  };
  location: { homeState: string | null; /** createdAt of the journey the address answer came from. */ homeStateFrom: string | null; currentState: string | null; epicHomeStates: string[] };
  request: JourneySummary;
  history: JourneySummary[];
  epic: { status: string; fetchedAt: string | null; unavailable: string[] };
  items: SourceItem[];
  /** Rows whose subject is another patient: never in the chart, only counted. */
  otherPatient: { ref: string; subject: string }[];
  /** Rows left out when the records were cleaned on load (cleanRecords): only counted here. A
   *  result that is not final keeps its name and date (never its value), so a reader knows a newer
   *  result exists. */
  withheld?: Withheld[];
};
export type Withheld = { ref: string; why: "entered in error" | "refuted" | "cancelled" | "not final" | "another patient"; /** Name and date of a result that is not final. */ pending?: { label: string; date: string | null } };

export const isInhouseRecords = (r: unknown): r is Record<string, unknown> =>
  !!r && typeof r === "object" && (r as { schemaVersion?: unknown }).schemaVersion === "challenge.inhouse-records.v1";

// ---------- small readers ----------
type O = Record<string, unknown>;
const obj = (v: unknown): O => (v && typeof v === "object" && !Array.isArray(v) ? (v as O) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const DAY = 86_400_000;

const codeText = (cc: unknown): string => {
  const c = obj(cc);
  return str(c.text) || arr(c.coding).map(obj).map((x) => str(x.display) || str(x.code)).find(Boolean) || "";
};
const codes = (cc: unknown): string =>
  arr(obj(cc).coding).map(obj).map((x) => str(x.code)).filter(Boolean).join(", ");
const statusCode = (cc: unknown): string => {
  const c = obj(cc);
  return arr(c.coding).map(obj).map((x) => str(x.code)).find(Boolean) || str(c.text);
};
const notes = (r: O): string => arr(r.note).map(obj).map((n) => str(n.text)).filter(Boolean).join(" ");
const ref = (v: unknown): string => str(obj(v).reference);

const quantity = (q: unknown): string => {
  const x = obj(q);
  return x.value === undefined ? "" : `${str(x.value)}${str(x.unit) ? ` ${str(x.unit)}` : ""}`;
};
const observationValue = (r: O): string => {
  const direct = quantity(r.valueQuantity) || str(r.valueString) || codeText(r.valueCodeableConcept) || (typeof r.valueBoolean === "boolean" ? String(r.valueBoolean) : "");
  if (direct) return direct;
  const comps = arr(r.component).map(obj).map((c) => ({ loinc: codes(c.code), name: codeText(c.code), value: quantity(c.valueQuantity) || str(c.valueString) || codeText(c.valueCodeableConcept) }));
  // Blood pressure by LOINC component codes (8480-6 systolic, 8462-4 diastolic): written "118/74".
  const sys = arr(r.component).map(obj).find((c) => codes(c.code).split(", ").includes("8480-6"));
  const dia = arr(r.component).map(obj).find((c) => codes(c.code).split(", ").includes("8462-4"));
  if (sys && dia && obj(sys.valueQuantity).value !== undefined && obj(dia.valueQuantity).value !== undefined) {
    return `${str(obj(sys.valueQuantity).value)}/${str(obj(dia.valueQuantity).value)} ${str(obj(sys.valueQuantity).unit)}`.trim();
  }
  return comps.filter((c) => c.value).map((c) => `${c.name} ${c.value}`).join("; ");
};

const ageDays = (date: string | null, asOf: string): number | null => {
  if (!date) return null;
  const t = Date.parse(date.length === 10 ? `${date}T12:00:00Z` : date);
  return Number.isNaN(t) ? null : Math.floor((Date.parse(asOf) - t) / DAY);
};

/** Whole years on the asOf calendar date (the asOf string carries the local date). */
export function ageOnDate(dob: string, asOf: string): number | null {
  const m = dob.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const n = asOf.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m || !n) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [ay, amo, ad] = [Number(n[1]), Number(n[2]), Number(n[3])];
  return ay - y - (amo < mo || (amo === mo && ad < d) ? 1 : 0);
}

const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE",
  "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
  mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR",
  pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT",
  vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};
/** "Utah" / "utah" / "UT" → "UT"; anything else unchanged (kept as written, never guessed). */
export const stateCode = (s: string): string => {
  const t = s.trim();
  if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  return STATES[t.toLowerCase()] ?? t;
};

// ---------- questionnaires ----------
type Questionnaire = { questionnaireVersion: string; questions: { id: string; prompt: string }[] };
let questionnaires: Map<string, Map<string, string>> | undefined;
const questionnairePath = () => process.env.QUESTIONNAIRES_PATH ?? fileURLToPath(new URL("../../../../../arena/questionnaires.json", import.meta.url));
function questionText(version: string, id: string): string {
  if (!questionnaires) {
    questionnaires = new Map();
    try {
      const q = JSON.parse(readFileSync(questionnairePath(), "utf8")) as { questionnaires: Questionnaire[] };
      for (const v of q.questionnaires) questionnaires.set(v.questionnaireVersion, new Map(v.questions.map((x) => [x.id, x.prompt])));
    } catch {
      // Without the file the answers still go through, keyed by id.
    }
  }
  return questionnaires.get(version)?.get(id) ?? id;
}

// ---------- care ----------
function journey(j: O): JourneySummary {
  const facts = obj(j.facts);
  const plan = facts.treatmentPlan ? obj(facts.treatmentPlan) : null;
  const med = obj(j.medication);
  const retail = obj(facts.retailPickup);
  const timeline = arr(j.timeline).map(obj).map((t) => str(t.occurredAt)).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
  const version = str(j.questionnaireVersion);
  const answers = Object.entries(obj(obj(j.intake).answers)).map(([id, a]) => ({ id, question: questionText(version, id), answer: str(a) }));
  return {
    journeyId: str(j.journeyId),
    kind: str(j.kind),
    statusCode: str(j.statusCode),
    createdAt: str(j.createdAt),
    medication: [str(med.displayName), str(med.strength), str(med.form)].filter(Boolean).join(" "),
    prescribed: plan
      ? { name: str(plan.medicationName), strength: str(plan.strength), form: str(plan.form), route: str(plan.route), directions: str(plan.directions), quantity: Number(plan.quantity), daysSupply: Number(plan.daysSupply), refills: Number(plan.refills) }
      : null,
    pickupStatus: str(retail.prescriptionStatus) || null,
    priorAuthStatus: str(retail.priorAuthStatus) || null,
    declinedReason: facts.clinical && obj(obj(facts.clinical).decision).outcome ? str(obj(obj(facts.clinical).decision).reason) || "declined (no reason given)" : null,
    renewalOpensAt: facts.renewalWindow ? str(obj(facts.renewalWindow).opensAt) || null : null,
    lastEventAt: timeline.at(-1) ?? null,
    answers,
    fromConversation: version === "round3-conversation",
  };
}

// ---------- epic ----------
type Reader = (r: O) => { label: string; value: string; date: string | null; status: string; quote: string };
const statusOf = (r: O): string => {
  const parts: string[] = [];
  if (r.verificationStatus) parts.push(`verification ${statusCode(r.verificationStatus)}`);
  if (r.clinicalStatus) parts.push(`clinical ${statusCode(r.clinicalStatus)}`);
  if (str(r.status)) parts.push(str(r.status));
  if (str(r.docStatus)) parts.push(`doc ${str(r.docStatus)}`);
  return parts.join(" · ");
};
const withNotes = (q: string, r: O) => [q, notes(r)].filter(Boolean).join(" | ");
/** A row the record itself says is not a usable fact about this patient, by its structured status
 *  fields only (notes and other free text are not read here): entered in error or voided, a refuted
 *  diagnosis or allergy, a cancelled row, or a reading or result that is not final yet. */
export function voidedWhy(row: O): Withheld["why"] | null {
  const code = (v: string) => v.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const vs = code(statusCode(row.verificationStatus));
  const st = code(str(row.status));
  if (vs === "entered-in-error" || st === "entered-in-error" || st === "voided") return "entered in error";
  if (vs === "refuted") return "refuted";
  if (st === "cancelled") return "cancelled";
  if ((st === "preliminary" || st === "registered") && (row.resourceType === "Observation" || row.resourceType === "DiagnosticReport")) return "not final";
  return null;
}

/** Records are cleaned ONCE, when they are loaded, before the agent, a gate or the reviewer reads
 *  them: a row about another patient, or one voided by its own status fields (voidedWhy), is taken
 *  out of the record set itself, so every reader (the digest, the blood-pressure reader, the rules
 *  engine) sees the same cleaned records and none has to recognise such a row again. Returns a
 *  copy; the input is not changed. */
export function cleanRecords(records: unknown): { records: Record<string, unknown>; withheld: Withheld[] } {
  const rec = obj(records);
  const epic = obj(rec.epic);
  const er = obj(epic.records);
  const patientId = str(obj(er.patient).id);
  const ownIds = new Set([patientId, ...arr(er.linkedPatientIds).map(str)].filter(Boolean));
  const withheld: Withheld[] = [];
  const resources: Record<string, unknown[]> = {};
  for (const [group, rows] of Object.entries(obj(er.resources))) {
    resources[group] = arr(rows).filter((raw) => {
      const row = obj(raw);
      const where = `epic ${str(row.resourceType)}/${str(row.id)}`;
      const subject = subjectOf(row);
      if (subject && patientId && !ownIds.has(subject.split("/").pop()!)) { withheld.push({ ref: where, why: "another patient" }); return false; }
      const why = voidedWhy(row);
      if (!why) return true;
      withheld.push({ ref: where, why, ...(why === "not final" ? { pending: { label: codeText(row.code) || str(row.resourceType), date: (str(row.effectiveDateTime) || str(row.issued) || "").slice(0, 10) || null } } : {}) });
      return false;
    });
  }
  return { records: { ...rec, epic: { ...epic, records: { ...er, resources } } }, withheld };
}

const READERS: Record<string, Reader> = {
  Condition: (r) => {
    const text = codeText(r.code);
    const category = arr(r.category).map(codeText).filter(Boolean).join(", ");
    return {
      label: text || "Condition",
      value: [codes(r.code), category, str(r.abatementDateTime) && `abated ${str(r.abatementDateTime)}`].filter(Boolean).join(" · "),
      date: str(r.onsetDateTime) || str(r.recordedDate) || null,
      status: statusOf(r),
      quote: withNotes(text, r),
    };
  },
  MedicationRequest: (r) => {
    const text = codeText(r.medicationCodeableConcept) || str(obj(r.medicationReference).display);
    const sig = arr(r.dosageInstruction).map(obj).map((d) => str(d.text)).filter(Boolean).join("; ");
    return { label: text || "Medication order", value: ["order", sig, str(r.intent) !== "order" ? str(r.intent) : ""].filter(Boolean).join(" · "), date: str(r.authoredOn) || null, status: statusOf(r), quote: withNotes([text, sig].filter(Boolean).join(" — "), r) };
  },
  MedicationDispense: (r) => {
    const text = codeText(r.medicationCodeableConcept) || str(obj(r.medicationReference).display);
    const sig = arr(r.dosageInstruction).map(obj).map((d) => str(d.text)).filter(Boolean).join("; ");
    const qty = quantity(r.quantity);
    const days = quantity(r.daysSupply);
    return {
      label: text || "Dispense",
      value: ["dispensed", qty && `qty ${qty}`, days && `${days} supply`, sig].filter(Boolean).join(" · "),
      date: str(r.whenHandedOver) || str(r.whenPrepared) || null,
      status: statusOf(r),
      quote: withNotes([text, sig].filter(Boolean).join(" — "), r),
    };
  },
  AllergyIntolerance: (r) => {
    const text = codeText(r.code);
    const reactions = arr(r.reaction).map(obj).flatMap((x) => arr(x.manifestation).map(codeText)).filter(Boolean).join(", ");
    return { label: `Allergy: ${text}`, value: [reactions && `reaction ${reactions}`, str(r.criticality)].filter(Boolean).join(" · "), date: str(r.recordedDate) || str(r.onsetDateTime) || null, status: statusOf(r), quote: withNotes([text, reactions].filter(Boolean).join(" — "), r) };
  },
  Observation: (r) => {
    const text = codeText(r.code);
    const value = observationValue(r);
    const range = arr(r.referenceRange).map(obj).map((x) => str(x.text) || [quantity(x.low), quantity(x.high)].filter(Boolean).join("–")).filter(Boolean).join("; ");
    const flag = arr(r.interpretation).map(codeText).filter(Boolean).join(", ");
    return {
      label: text || "Observation",
      value: [value, flag && `flag ${flag}`, range && `range ${range}`].filter(Boolean).join(" · "),
      date: str(r.effectiveDateTime) || str(obj(r.effectivePeriod).start) || str(r.issued) || null,
      status: statusOf(r),
      quote: withNotes([text, value].filter(Boolean).join(": "), r),
    };
  },
  Procedure: (r) => {
    const text = codeText(r.code);
    return { label: text || "Procedure", value: codes(r.code), date: str(r.performedDateTime) || str(obj(r.performedPeriod).start) || null, status: statusOf(r), quote: withNotes(text, r) };
  },
  Coverage: (r) => {
    const plan = codeText(r.type);
    const payor = arr(r.payor).map(obj).map((p) => str(p.display)).filter(Boolean).join(", ");
    const rel = codeText(r.relationship);
    const sub = str(obj(r.subscriber).display);
    const period = obj(r.period);
    return {
      label: "Insurance coverage",
      value: [plan, payor, rel && `relationship to subscriber: ${rel}`, sub && `subscriber ${sub}`, str(period.end) && `ends ${str(period.end)}`].filter(Boolean).join(" · "),
      date: str(period.start) || null,
      status: statusOf(r),
      quote: [plan, payor, rel, sub].filter(Boolean).join(" — "),
    };
  },
  DocumentReference: (r) => {
    const text = codeText(r.type);
    return { label: `Note: ${text || "document"}`, value: str(r.description), date: str(r.date) || null, status: statusOf(r), quote: str(r.description) };
  },
  Encounter: (r) => ({ label: `Encounter: ${arr(r.type).map(codeText).filter(Boolean).join(", ") || "visit"}`, value: arr(r.reasonCode).map(codeText).filter(Boolean).join(", "), date: str(obj(r.period).start) || null, status: statusOf(r), quote: arr(r.reasonCode).map(codeText).join(", ") }),
  Immunization: (r) => ({ label: `Immunization: ${codeText(r.vaccineCode)}`, value: "", date: str(r.occurrenceDateTime) || null, status: statusOf(r), quote: codeText(r.vaccineCode) }),
  ServiceRequest: (r) => ({ label: `Order: ${codeText(r.code)}`, value: str(r.intent), date: str(r.authoredOn) || null, status: statusOf(r), quote: withNotes(codeText(r.code), r) }),
  DiagnosticReport: (r) => ({ label: `Report: ${codeText(r.code)}`, value: str(r.conclusion), date: str(r.effectiveDateTime) || str(r.issued) || null, status: statusOf(r), quote: str(r.conclusion) }),
  RelatedPerson: (r) => ({ label: `Related person: ${codeText(arr(r.relationship)[0])}`, value: arr(r.name).map(obj).map((n) => str(n.text)).join(", "), date: null, status: statusOf(r), quote: "" }),
};
const fallbackReader: Reader = (r) => ({ label: str(r.resourceType), value: codeText(r.code), date: null, status: statusOf(r), quote: codeText(r.code) });

/** The reference that says whose row this is. */
const subjectOf = (r: O): string => ref(r.subject) || ref(r.patient) || ref(r.beneficiary);

/** Parse the new record format. asOf is the consult time (ISO with offset). */
export function digestInhouseRecords(records: unknown, asOf: string): InhouseDigest {
  const rec = obj(records);
  const journeys = arr(obj(rec.care).journeys).map(obj).map(journey);
  const request = journeys.at(-1) ?? journey({});
  const history = journeys.slice(0, -1);
  const epic = obj(rec.epic);
  const er = obj(epic.records);
  const patient = obj(er.patient);
  const patientId = str(patient.id);
  // Other chart ids that the identity lookup matched to this same person (split records at another clinic).
  const ownIds = new Set([patientId, ...arr(er.linkedPatientIds).map(str)].filter(Boolean));

  // identity, side by side
  const profile = obj(obj(arr(obj(rec.care).journeys).map(obj).at(-1)?.intake).profile);
  const names: { source: string; value: string }[] = [];
  const careName = [str(profile.legalFirstName), str(profile.legalLastName)].filter(Boolean).join(" ");
  if (careName) names.push({ source: "care intake.profile", value: careName });
  const epicName = str(obj(arr(patient.name)[0]).text) || [arr(obj(arr(patient.name)[0]).given).map(str).join(" "), str(obj(arr(patient.name)[0]).family)].filter(Boolean).join(" ");
  if (epicName) names.push({ source: "epic Patient.name", value: epicName });
  const birthDates: { source: string; value: string; age: number | null }[] = [];
  if (str(profile.dateOfBirth)) birthDates.push({ source: "care intake.profile.dateOfBirth", value: str(profile.dateOfBirth), age: ageOnDate(str(profile.dateOfBirth), asOf) });
  if (str(patient.birthDate)) birthDates.push({ source: "epic Patient.birthDate", value: str(patient.birthDate), age: ageOnDate(str(patient.birthDate), asOf) });
  const sex: { source: string; value: string }[] = [];
  if (str(profile.sexAtBirth)) sex.push({ source: "care intake.profile.sexAtBirth", value: str(profile.sexAtBirth) });
  if (str(patient.gender)) sex.push({ source: "epic Patient.gender", value: str(patient.gender) });

  const answer = (id: string) => request.answers.find((a) => a.id === id)?.answer ?? "";
  // Renewal intakes do not ask for the address: take it from the latest journey that has one.
  const addressFrom = [...journeys].reverse().find((j) => j.answers.some((a) => a.id === "state" && a.answer));
  const epicHomeStates = arr(patient.address).map(obj).filter((a) => !a.use || a.use === "home").map((a) => str(a.state)).filter(Boolean);

  // epic rows
  const items: SourceItem[] = [];
  const otherPatient: { ref: string; subject: string }[] = [];
  const binaries = arr(er.binaries).map(obj);
  for (const [group, rows] of Object.entries(obj(er.resources))) {
    for (const row of arr(rows).map(obj)) {
      const type = str(row.resourceType);
      const where = `epic ${type}/${str(row.id)}`;
      const subject = subjectOf(row);
      if (subject && patientId && !ownIds.has(subject.split("/").pop()!)) {
        otherPatient.push({ ref: where, subject });
        continue;
      }
      const read = (READERS[type] ?? fallbackReader)(row);
      let quote = read.quote;
      if (type === "DocumentReference" || type === "DiagnosticReport") {
        const body = binaries.filter((b) => str(b.sourceId) === str(row.id)).map((b) => str(b.text) || (str(b.omitted) ? `[note text not available: ${str(b.omitted)}]` : "")).filter(Boolean).join(" ");
        if (body) quote = [quote, body].filter(Boolean).join(" | ");
      }
      const date = read.date ?? (str(obj(row.meta).lastUpdated) || null);
      items.push({ ref: where, kind: group, label: read.label, value: read.value, date, ageDays: ageDays(date, asOf), status: read.status, quote });
    }
  }
  items.sort((a, b) => a.kind.localeCompare(b.kind) || (ageDays(a.date, asOf) ?? 1e9) - (ageDays(b.date, asOf) ?? 1e9));

  return {
    asOf,
    identity: { names, birthDates, sex, birthDateConflict: new Set(birthDates.map((b) => b.value)).size > 1 },
    location: { homeState: addressFrom ? stateCode(addressFrom.answers.find((a) => a.id === "state")!.answer) : null, homeStateFrom: addressFrom ? addressFrom.createdAt : null, currentState: answer("current_state") ? stateCode(answer("current_state")) : null, epicHomeStates: epicHomeStates.map(stateCode) },
    request,
    history,
    epic: { status: str(epic.status), fetchedAt: str(epic.fetchedAt) || null, unavailable: arr(er.unavailable).map(str) },
    items,
    otherPatient,
  };
}

/** Plain-text view for the chart writer's prompt. Ages in days are shown as hints; the prompt must
 *  tell the model to write dates, not day counts, into the chart. */
export function renderDigest(d: InhouseDigest): string {
  const out: string[] = [];
  out.push("IDENTITY");
  for (const n of d.identity.names) out.push(`- name: ${n.value} (${n.source})`);
  for (const b of d.identity.birthDates) out.push(`- date of birth: ${b.value} → age ${b.age ?? "?"} (${b.source})`);
  if (d.identity.birthDateConflict) out.push("- NOTE: the sources give different dates of birth");
  for (const s of d.identity.sex) out.push(`- sex: ${s.value} (${s.source})`);
  out.push(`- address state: ${d.location.homeState ?? "not given"}${d.location.homeStateFrom ? ` (care answers.state, journey of ${d.location.homeStateFrom.slice(0, 10)})` : ""}; physically now: ${d.location.currentState ?? "not asked in this request"}; Epic home address: ${d.location.epicHomeStates.join(", ") || "none"}`);

  const j = d.request;
  out.push("", `REQUEST UNDER REVIEW (care journey, ${j.kind}, created ${j.createdAt}): ${j.medication}`);
  for (const a of j.answers) if (!["phone_number", "address", "address2", "zip"].includes(a.id)) out.push(`- care answers.${a.id} "${a.question}" → ${a.answer}`);

  if (d.history.length) {
    out.push("", "EARLIER INHOUSE CARE ORDERS (oldest first)");
    for (const h of d.history) {
      const rx = h.prescribed ? `prescribed ${h.prescribed.name} ${h.prescribed.strength} ${h.prescribed.form}, "${h.prescribed.directions}", qty ${h.prescribed.quantity}, ${h.prescribed.daysSupply} days, ${h.prescribed.refills} refills` : "nothing prescribed";
      const extra = [h.pickupStatus && `pharmacy ${h.pickupStatus}`, h.priorAuthStatus && `prior auth ${h.priorAuthStatus}`, h.declinedReason && `declined: ${h.declinedReason}`, h.renewalOpensAt && `renewal opens ${h.renewalOpensAt}`].filter(Boolean).join("; ");
      out.push(`- ${h.createdAt.slice(0, 10)} ${h.kind} (${h.statusCode}): ${rx}${extra ? `; ${extra}` : ""}`);
      for (const a of h.answers) if (!["phone_number", "address", "address2", "city", "zip"].includes(a.id)) out.push(`    · ${a.id} "${a.question}" → ${a.answer}`);
    }
  }

  out.push("", `EPIC (${d.epic.status}${d.epic.fetchedAt ? `, fetched ${d.epic.fetchedAt}` : ""}). Rows as written; statuses are the source's own.`);
  if (d.epic.unavailable.length) out.push(`- could not be read this time: ${d.epic.unavailable.join(", ")}`);
  let kind = "";
  for (const it of d.items) {
    if (it.kind !== kind) out.push(`[${(kind = it.kind)}]`);
    const age = it.ageDays === null ? "" : ` (${it.ageDays} days before the consult)`;
    out.push(`- ${it.label}${it.value ? `: ${it.value}` : ""} — ${it.date ?? "no date"}${age}${it.status ? ` — status: ${it.status}` : ""} — ${it.ref}${it.quote && it.quote !== it.label ? `\n    quote: "${it.quote}"` : ""}`);
  }
  if (d.otherPatient.length) out.push(`- ${d.otherPatient.length} row(s) belong to another patient and were left out`);
  const left = (d.withheld ?? []).filter((w) => w.why !== "another patient");
  if (left.length) out.push(`- ${left.length} row(s) the record marks as entered in error, refuted, cancelled or not final were left out: they are not usable facts about this patient`);
  for (const w of left) if (w.pending) out.push(`- a result that is NOT FINAL exists and its value is not used: ${w.pending.label}${w.pending.date ? ` (${w.pending.date})` : ""}. An older value of the same test may be out of date.`);
  return out.join("\n");
}

// ---------- blood pressure on file ----------
export type RecordBp = { sys: number; dia: number; measuredOn: string; ref: string };
const BP_OK_STATUS = new Set(["final", "amended", "corrected"]);
/**
 * The newest valid blood pressure reading in the hospital records, from structured fields only:
 * an Observation for this patient whose status is final / amended / corrected (entered-in-error,
 * cancelled, preliminary or no status never count), with a date not after the consult and numeric
 * systolic and diastolic components. Several readings on the newest day: the highest one.
 * Returns null when there is none, or when the newest valid one is older than 12 months
 * (then the patient is asked).
 */
export function latestValidBp(inhouse: unknown, asOf: string): RecordBp | null {
  const rec = obj(obj(obj(inhouse).epic).records);
  const mine = new Set([str(obj(rec.patient).id), ...arr(rec.linkedPatientIds).map(str)].filter(Boolean));
  const day = asOf.slice(0, 10);
  let best: RecordBp | null = null;
  for (const list of Object.values(obj(rec.resources))) for (const raw of arr(list)) {
    const r = obj(raw);
    if (r.resourceType !== "Observation" || !BP_OK_STATUS.has(str(r.status))) continue;
    const subject = ref(r.subject).split("/").pop() ?? "";
    if (subject && mine.size && !mine.has(subject)) continue;
    const comps = arr(r.component).map(obj);
    const pick = (loinc: string, name: RegExp) => comps.find((c) => codes(c.code).split(", ").includes(loinc)) ?? comps.find((c) => name.test(codeText(c.code)));
    const num = (c: O | undefined) => (c && typeof obj(c.valueQuantity).value === "number" ? (obj(c.valueQuantity).value as number) : null);
    const sys = num(pick("8480-6", /^systolic/i)), dia = num(pick("8462-4", /^diastolic/i));
    const on = (str(r.effectiveDateTime) || str(obj(r.effectivePeriod).start)).slice(0, 10);
    if (sys === null || dia === null || !/^\d{4}-\d{2}-\d{2}$/.test(on) || on > day) continue;
    if (!(sys >= 60 && sys <= 260 && dia >= 30 && dia <= 160 && sys > dia)) continue;
    if (!best || on > best.measuredOn || (on === best.measuredOn && (sys > best.sys || dia > best.dia))) best = { sys: Math.round(sys), dia: Math.round(dia), measuredOn: on, ref: `Observation/${str(r.id)}` };
  }
  if (!best) return null;
  const age = ageDays(best.measuredOn, asOf);
  return age !== null && age <= 366 ? best : null;
}
