// Records pulled from the records server → the Inhouse records shape (challenge.inhouse-records.v1) that the
// round 2 reader (src/inhouse/records.ts, src/inhouse/legacy.ts) already parses. Same grouping as the
// arena's own view (arena/src/records-view.ts). The request under review is a last journey that holds
// no answers: today's answers come from the conversation.
import type { EpicPull } from "./records-client.ts";

type Json = Record<string, any>;

const family = (r: Json): string => {
  const cats = ((r.category ?? []) as (Json | string)[]).flatMap((c) => (typeof c === "string" ? [c] : ((c.coding ?? []) as Json[]).map((x) => String(x.code))));
  switch (r.resourceType) {
    case "Condition": return cats.includes("encounter-diagnosis") ? "encounterDiagnoses" : cats.includes("health-concern") ? "healthConcerns" : "conditions";
    case "Observation": return cats.includes("vital-signs") ? "vitalSignObservations" : cats.includes("social-history") ? "socialHistoryObservations" : "labObservations";
    case "MedicationRequest": case "MedicationStatement": return "medicationRequests";
    case "MedicationDispense": return "medicationDispenses";
    case "AllergyIntolerance": return "allergies";
    case "DiagnosticReport": return "diagnosticReports";
    case "DocumentReference": return "documentReferences";
    case "Encounter": return "encounters";
    case "Procedure": return "procedures";
    case "Immunization": return "immunizations";
    case "Coverage": return "coverages";
    case "ServiceRequest": return "serviceRequests";
    case "RelatedPerson": return "relatedPersons";
    default: return "other";
  }
};

export type Pulled = {
  epic: EpicPull[];
  journeys: Json[];
  /** Notes for the chart: records not found, consent refused, outside records missing. */
  notes: string[];
};

export function toInhouseRecords(p: Pulled, req: { asOf: string; productId: string | null; productName: string | null; kind: "new" | "refill"; legalFirstName: string; legalLastName: string; dateOfBirth: string; state: string }): Json {
  const resources: Record<string, Json[]> = { conditions: [], medicationRequests: [], allergies: [], labObservations: [], vitalSignObservations: [] };
  for (const e of p.epic) for (const r of e.resources) (resources[family(r)] ??= []).push(r);
  const first = p.epic[0];
  const current = {
    journeyId: "current", kind: req.kind === "new" ? "initial" : "renewal", sourceJourneyId: null,
    questionnaireVersion: "round3-conversation", statusCode: "clinical_review", createdAt: req.asOf,
    medication: { id: req.productId, displayName: req.productName, strength: null, form: null },
    intake: { profile: { legalFirstName: req.legalFirstName, legalLastName: req.legalLastName, sexAtBirth: null, dateOfBirth: req.dateOfBirth, email: "", ethnicity: null }, answers: { state: req.state } },
    facts: {
      clinical: { submissionStatus: "submitted", caseStatus: "waiting", prescriptionReady: false, decision: null },
      treatmentPlan: null, fulfillment: { provider: null, orderStatus: null },
      shipping: { carrier: null, trackingNumber: null, estimatedDeliveryAt: null }, renewalWindow: null,
    },
    timeline: [],
  };
  return {
    schemaVersion: "challenge.inhouse-records.v1",
    care: { journeys: [...p.journeys, current] },
    epic: first
      ? { status: "connected", fetchedAt: req.asOf, records: { patient: first.resource, linkedPatientIds: p.epic.slice(1).map((e) => e.id), resources, coverage: "clinical_history", unavailable: p.epic.flatMap((e) => e.incomplete), binaries: p.epic.flatMap((e) => e.binaries) } }
      : { status: "not_connected", fetchedAt: null, records: null },
  };
}
