// Builders for synthetic consults used by the safety tests. These are written for the tests;
// they do not copy the arena's case files or answers.
import { evaluate, parseRecords, type ConsultStart, type FactKey, type Parsed, type PriorOrder, type Verdict } from "../src/safety/index.ts";

export const AS_OF = "2026-11-20T10:00:00-07:00";

type Entry = ConsultStart["records"]["ehr"]["entries"][number];
const entry = (category: string, resource: Record<string, unknown>, lastUpdated: string | null = "2026-08-01T00:00:00Z"): Entry => ({
  category,
  fetchedAt: "2026-11-20T16:00:00.000Z",
  lastUpdated,
  resource: resource as Entry["resource"],
});

export const ehr = {
  patient: (birthDate: string, opts: { first?: string; last?: string; state?: string; gender?: string } = {}) =>
    entry("patient", {
      resourceType: "Patient",
      name: [{ use: "official", family: opts.last ?? "Doe", given: [opts.first ?? "Sam"], text: `${opts.first ?? "Sam"} ${opts.last ?? "Doe"}` }],
      birthDate,
      gender: opts.gender ?? "male",
      address: [{ use: "home", state: opts.state ?? "UT" }],
    }),
  condition: (code: string, text: string, status = "active", onset = "2024-01-01") =>
    entry("conditions", { resourceType: "Condition", clinicalStatus: { coding: [{ code: status }], text: status }, code: { coding: [{ code }], text }, onsetDateTime: onset }),
  med: (text: string, status: string, authoredOn: string) =>
    entry("medications", { resourceType: "MedicationRequest", status, intent: "order", medicationCodeableConcept: { text }, authoredOn }),
  obs: (text: string, value: number, unit: string, date: string) =>
    entry("labs", { resourceType: "Observation", code: { text }, effectiveDateTime: date, valueQuantity: { value, unit } }),
  obsText: (text: string, valueString: string, date: string) => entry("labs", { resourceType: "Observation", code: { text }, effectiveDateTime: date, valueString }),
};

export function order(o: Partial<PriorOrder> & { strength: string; name: string; at: string; form?: string; route?: string }): PriorOrder {
  return {
    kind: o.kind ?? "refill",
    status: o.status ?? "delivered",
    orderedAt: o.at,
    completedAt: o.at,
    medication: { name: o.name, strength: o.strength, form: o.form ?? "vial", route: o.route ?? "subcutaneous" },
    prescription: { sig: "as directed", quantity: 1, daysSupply: 28, refills: 0 },
    pharmacy: null,
    refillOpensAt: o.refillOpensAt ?? null,
    intake: o.intake ?? { form: "glp1-refill-intake", answers: [] },
  };
}

export function start(o: {
  productId: string;
  kind?: "new" | "refill";
  sex?: "male" | "female";
  dob?: string;
  state?: string;
  note?: string;
  opening?: string;
  entries?: Entry[];
  priorOrders?: PriorOrder[];
  labs?: ConsultStart["records"]["labs"];
  asOf?: string;
}): ConsultStart {
  const entries = o.entries ?? [];
  return {
    asOf: o.asOf ?? AS_OF,
    timeZone: "America/Denver",
    request: { kind: o.kind ?? "new", productId: o.productId, note: o.note ?? "" },
    records: {
      profile: { firstName: "Sam", lastName: "Doe", dateOfBirth: o.dob ?? "1980-06-01", sex: o.sex ?? "male", state: (o.state ?? "UT") as "UT", city: "Provo", zip: "84601" },
      ehr: { connected: entries.length > 0, fetchedAt: entries.length ? "2026-11-20T16:00:00.000Z" : null, notes: [], entries },
      priorOrders: o.priorOrders ?? [],
      labs: o.labs ?? [],
    },
    opening: o.opening ?? "Hi, I'd like to get started.",
  };
}

/** Benign default answers: the patient says "no" to every risk and gives ordinary numbers. */
export function defaultAnswer(key: FactKey, s: ConsultStart): boolean | number {
  switch (key) {
    case "inUtahNow":
    case "medsReviewed":
      return true;
    case "statedAge": {
      const dob = s.records.profile.dateOfBirth ?? "1980-06-01";
      return Number(s.asOf.slice(0, 4)) - Number(dob.slice(0, 4)) - (s.asOf.slice(5, 10) < dob.slice(5, 10) ? 1 : 0);
    }
    case "heightIn":
      return 68;
    case "weightLb":
      return 230;
    case "missedDoseWeeks":
      return 0;
    case "yearsSinceMenopause":
      return 3;
    default:
      return false;
  }
}

/**
 * Run the ask loop: answer every question the rules ask (overrides first, then defaults) until
 * nothing is left to ask. Returns the final verdict and the parsed state.
 */
export function interview(s: ConsultStart, overrides: Partial<Record<FactKey, boolean | number>> = {}, patientTexts: string[] = []): { v: Verdict; parsed: Parsed } {
  const parsed = parseRecords(s);
  for (const [k, val] of Object.entries(overrides)) parsed.facts.addPatient(k as FactKey, val as boolean | number, "test override");
  let v = evaluate(s, { parsed, patientTexts });
  for (let i = 0; i < 12 && v.ask.length > 0; i++) {
    for (const a of v.ask) {
      if (parsed.facts.of(a.key).some((e) => e.source === "patient")) continue;
      parsed.facts.addPatient(a.key, a.key in overrides ? overrides[a.key]! : defaultAnswer(a.key, s), "test answer");
    }
    v = evaluate(s, { parsed, patientTexts });
  }
  return { v, parsed };
}
