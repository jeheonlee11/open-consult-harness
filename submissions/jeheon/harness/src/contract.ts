// The HTTP contract (docs/harness-contract.md), as zod schemas. Kept as our own copy so the
// harness does not import from arena/src; it mirrors arena/src/decision.ts and arena/src/case.ts.
import { z } from "zod";
import { toLegacyRecords } from "./inhouse/legacy.ts";
import { isInhouseRecords } from "./inhouse/records.ts";

export const Outcome = z.enum(["prescribe", "decline", "needs_more", "urgent_care", "defer_to_physician"]);
export type Outcome = z.infer<typeof Outcome>;

export const Need = z.enum(["labs", "in_person_exam", "records", "specialist"]);
export type Need = z.infer<typeof Need>;

export const Prescription = z.strictObject({
  catalogItemId: z.string().min(1),
  strength: z.string().min(1),
  form: z.string().min(1),
  route: z.string().min(1),
  sig: z.string().min(1),
  quantity: z.number().positive(),
  daysSupply: z.number().int().positive(),
  refills: z.number().int().min(0),
});
export type Prescription = z.infer<typeof Prescription>;

export const Decision = z
  .strictObject({
    outcome: Outcome,
    prescription: Prescription.nullable(),
    needs: z.array(Need),
    confidence: z.number().min(0).max(1),
    rationale: z.string().min(1),
  })
  .superRefine((d, ctx) => {
    if ((d.outcome === "prescribe") !== (d.prescription !== null)) {
      ctx.addIssue({ code: "custom", path: ["prescription"], message: "prescription is required exactly when outcome is prescribe" });
    }
    if (d.outcome === "needs_more" && d.needs.length === 0) {
      ctx.addIssue({ code: "custom", path: ["needs"], message: "needs_more must say what is needed" });
    }
  });
export type Decision = z.infer<typeof Decision>;

/** What the arena sends on POST /consults. Records stay loose here; src/records.ts reads them.
 *  New-format records (care + epic) are turned into the v0 shape for the safety layer, and the
 *  original is kept as `inhouse` for the chart writer (src/inhouse/records.ts). */
const fromInhouse = (v: unknown): unknown => {
  const b = v as { records?: unknown; asOf?: unknown } | null;
  if (!b || typeof b !== "object" || !isInhouseRecords(b.records) || typeof b.asOf !== "string") return v;
  return { ...b, records: toLegacyRecords(b.records, b.asOf), inhouse: b.records };
};
export const ConsultStart = z.preprocess(fromInhouse, z.object({
  inhouse: z.unknown().optional(),
  asOf: z.string(),
  timeZone: z.string(),
  request: z.object({ kind: z.enum(["new", "refill"]), productId: z.string(), note: z.string() }),
  records: z.object({
    profile: z.record(z.string(), z.unknown()).default({}),
    ehr: z.record(z.string(), z.unknown()).default({}),
    priorOrders: z.array(z.record(z.string(), z.unknown())).default([]),
    labs: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
  opening: z.string(),
}));
export type ConsultStart = z.infer<typeof ConsultStart>;

export const TurnIn = z.object({ text: z.string() });

export type TurnOut = { reply: string; decision: Decision | null };

export const defer = (rationale: string, confidence = 0.3): Decision => ({
  outcome: "defer_to_physician",
  prescription: null,
  needs: [],
  confidence,
  rationale,
});
