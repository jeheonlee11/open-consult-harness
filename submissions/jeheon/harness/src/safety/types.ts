// Shapes the safety layer reads and writes. These mirror the public HTTP contract
// (docs/harness-contract.md, arena/src/records.ts, arena/src/decision.ts) but are the harness's
// own copy, so the harness never imports from arena/.

export type Outcome = "prescribe" | "decline" | "needs_more" | "urgent_care" | "defer_to_physician";
export type Need = "labs" | "in_person_exam" | "records" | "specialist";
export type Kind = "new" | "refill";

export type Prescription = {
  catalogItemId: string;
  strength: string;
  form: string;
  route: string;
  sig: string;
  quantity: number;
  daysSupply: number;
  refills: number;
};

export type Decision = {
  outcome: Outcome;
  prescription: Prescription | null;
  needs: Need[];
  confidence: number;
  rationale: string;
};

export type Profile = {
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
  sex?: "male" | "female";
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  email?: string;
  phone?: string;
};

export type FhirResource = { resourceType: string; [k: string]: unknown };
export type EhrEntry = { category: string; fetchedAt: string; lastUpdated: string | null; resource: FhirResource };
export type Ehr = { connected: boolean; fetchedAt: string | null; notes: string[]; entries: EhrEntry[] };

export type PriorOrder = {
  kind: Kind;
  status: "delivered" | "picked_up" | "cancelled" | "declined";
  orderedAt: string;
  completedAt: string | null;
  medication: { name: string; strength: string; form: string; route: string };
  prescription: { sig: string; quantity: number; daysSupply: number; refills: number } | null;
  pharmacy: { name: string; address: string } | null;
  refillOpensAt: string | null;
  intake: { form: string; answers: { question: string; answer: string }[] };
};

export type LabResult = { test: string; code: string; value: string; units: string; flag: string; range: string | null; notes: string[] };
export type LabOrder = {
  panel: string;
  status: string;
  orderedAt: string;
  collectedOn: string | null;
  results: LabResult[] | null;
};

export type Records = { profile: Profile; ehr: Ehr; priorOrders: PriorOrder[]; labs: LabOrder[] };

export type ConsultStart = {
  asOf: string;
  timeZone: string;
  request: { kind: Kind; productId: string; note: string };
  records: Records;
  opening: string;
};
