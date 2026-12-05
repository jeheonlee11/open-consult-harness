// Turns the new record format into the v0 shape the existing safety layer reads
// (src/safety/records.ts, trust.ts, chart-reader.ts), so identity, location, Epic condition
// reading, wrong-patient filtering and GLP-1 dispense history keep working unchanged.
// Shape only: no clinical meaning is decided here.
import type { EhrEntry, FhirResource, PriorOrder, Records } from "../safety/types.ts";
import { digestInhouseRecords, stateCode, type JourneySummary } from "./records.ts";

type O = Record<string, unknown>;
const obj = (v: unknown): O => (v && typeof v === "object" && !Array.isArray(v) ? (v as O) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const CATEGORY: Record<string, string> = {
  conditions: "conditions", encounterDiagnoses: "conditions", healthConcerns: "conditions",
  medicationRequests: "medications", medicationDispenses: "medications",
  allergies: "allergies", labObservations: "labs", vitalSignObservations: "vitals", socialHistoryObservations: "vitals",
};

/** Inhouse Care journey → the v0 prior-order status. Only a filled prescription counts as dispensed. */
function orderStatus(h: JourneySummary): PriorOrder["status"] {
  if (h.declinedReason) return "declined";
  if (h.statusCode === "cancelled" || !h.prescribed) return "cancelled";
  if (h.pickupStatus === "completed") return "picked_up";
  if (h.pickupStatus === "cancelled") return "cancelled";
  return "delivered";
}

const answerText = (a: { id: string; question: string; answer: string }, all: { id: string; answer: string }[]): { question: string; answer: string } => {
  // v0 intakes asked "height" / "weight" with the unit in the answer.
  if (a.id === "height" || a.id === "weight") {
    const unit = all.find((x) => x.id === `${a.id}_unit`)?.answer ?? "";
    return { question: a.id, answer: `${a.answer} ${unit}`.trim() };
  }
  return { question: a.question, answer: a.answer };
};

export function toLegacyRecords(records: unknown, asOf: string): Records {
  const d = digestInhouseRecords(records, asOf);
  const rec = obj(records);
  const epic = obj(rec.epic);
  const er = obj(epic.records);
  const lastJourney = obj(arr(obj(rec.care).journeys).at(-1));
  const profile = obj(obj(lastJourney.intake).profile);
  const answer = (id: string) => d.request.answers.find((a) => a.id === id)?.answer ?? "";

  // Where the patient is now decides the service rule; the address state is the fallback.
  const now = answer("current_state") || d.location.homeState || d.location.epicHomeStates[0] || "";
  const sex = str(profile.sexAtBirth);

  const entries: EhrEntry[] = [];
  const fetchedAt = str(epic.fetchedAt);
  if (er.patient) entries.push({ category: "patient", fetchedAt, lastUpdated: str(obj(obj(er.patient).meta).lastUpdated) || null, resource: er.patient as FhirResource });
  for (const [group, rows] of Object.entries(obj(er.resources))) {
    for (const r of arr(rows).map(obj)) {
      entries.push({ category: CATEGORY[group] ?? group, fetchedAt, lastUpdated: str(obj(r.meta).lastUpdated) || null, resource: r as FhirResource });
    }
  }

  const priorOrders: PriorOrder[] = d.history.map((h) => ({
    kind: h.kind === "initial" ? "new" : "refill",
    status: orderStatus(h),
    orderedAt: h.createdAt,
    completedAt: h.lastEventAt,
    medication: h.prescribed
      ? { name: h.prescribed.name, strength: h.prescribed.strength, form: h.prescribed.form, route: h.prescribed.route }
      : { name: h.medication, strength: "", form: "", route: "" },
    prescription: h.prescribed ? { sig: h.prescribed.directions, quantity: h.prescribed.quantity, daysSupply: h.prescribed.daysSupply, refills: h.prescribed.refills } : null,
    pharmacy: null,
    refillOpensAt: h.renewalOpensAt,
    intake: { form: h.journeyId, answers: h.answers.filter((a) => !a.id.endsWith("_unit")).map((a) => answerText(a, h.answers)) },
  }));

  return {
    profile: Object.fromEntries(Object.entries({
      firstName: str(profile.legalFirstName),
      lastName: str(profile.legalLastName),
      dateOfBirth: str(profile.dateOfBirth),
      sex: sex === "male" || sex === "female" ? sex : "",
      street: answer("address"),
      city: answer("city"),
      state: now ? stateCode(now) : "",
      zip: answer("zip"),
      email: str(profile.email),
      phone: answer("phone_number"),
    }).filter(([, v]) => v)) as Records["profile"],
    ehr: { connected: epic.status === "connected", fetchedAt: fetchedAt || null, notes: [], entries },
    priorOrders,
    labs: [],
  };
}
