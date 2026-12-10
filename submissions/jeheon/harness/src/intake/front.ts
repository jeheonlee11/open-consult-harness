// Intake state: who the patient is (as they told us, format-checked), their consent and its time,
// and how the exact records lookup went. The agent's search_records tool (src/agent/agent.ts) runs
// the lookup steps on it. Plain JSON with no records inside: a stateless
// caller holds it, and `found` is reduced to empty lists before it leaves the server.
import { z } from "zod";
import type { IdentityDraft } from "./identity.ts";
import { emptyDraft } from "./identity.ts";
import { type Identity, pullInhouse, pullEpic, type RecordsConfig, RecordsError } from "./records-client.ts";
import type { Pulled } from "./assemble.ts";

/** Exact lookups one consult may run (the first, plus re-checks and late details). */
export const MAX_LOOKUPS = 3;

export const FrontState = z.object({
  stage: z.enum(["identify", "ready"]),
  draft: z.object({ given: z.string().nullable(), family: z.string().nullable(), otherFamily: z.array(z.string()), birthDate: z.string().nullable(), zips: z.array(z.string()), phone: z.string().nullable() }),
  consent: z.enum(["yes", "no"]).nullable(),
  consentAt: z.string().nullable(),
  lookups: z.number().int(),
  triedKeys: z.array(z.string()),
  narrowAsked: z.boolean(),
  language: z.string(),
  need: z.array(z.string()),
  found: z.object({ epic: z.array(z.object({ id: z.string(), resource: z.record(z.string(), z.unknown()) })), inhouse: z.array(z.string()) }).nullable(),
  notes: z.array(z.string()),
  readFailures: z.number().int(),
  /** What the patient said about their location during the intake, in their words (latest). */
  locationSaid: z.string().default(""),
});
export type FrontState = z.infer<typeof FrontState>;

export const newFront = (): FrontState => ({ stage: "identify", draft: emptyDraft(), consent: null, consentAt: null, lookups: 0, triedKeys: [], narrowAsked: false, language: "", need: [], found: null, notes: [], readFailures: 0, locationSaid: "" });

/** What the patient already gave, in plain words, for the reader. */
export function onFile(s: FrontState): string {
  const d = s.draft;
  const parts = [
    d.given && d.family ? `legal name ${d.given} ${d.family}` : d.given ? `first name ${d.given}` : d.family ? `last name ${d.family}` : "",
    d.otherFamily.length ? `other last names ${d.otherFamily.join(", ")}` : "",
    d.birthDate ? `date of birth ${d.birthDate}` : "",
    d.phone ? `mobile phone ${d.phone}` : "",
    d.zips.length ? `ZIP ${d.zips.join(", ")}` : "",
  ].filter(Boolean);
  return `${parts.join("; ") || "nothing yet"}; consent ${s.consent === "yes" ? "yes (given)" : s.consent === "no" ? "refused" : "not yet"}`;
}

export const identityOf = (d: IdentityDraft): Identity => ({ given: d.given!, family: d.family!, otherFamily: d.otherFamily, birthDate: d.birthDate!, zips: d.zips, phone: d.phone });

/** Read everything the patient consented to. Throws RecordsError on a server failure (caller hands off). */
export async function pullAll(s: FrontState, cfg: RecordsConfig | null): Promise<Pulled> {
  const notes = [...s.notes];
  if (!s.found || s.consent !== "yes" || !s.consentAt) return { epic: [], journeys: [], notes };
  if (!cfg) throw new RecordsError("records server not configured");
  const epic = await Promise.all(s.found.epic.map((p) => pullEpic(cfg, p, s.consentAt!)));
  const journeys = (await Promise.all(s.found.inhouse.map((id) => pullInhouse(cfg, id, s.consentAt!)))).flat();
  for (const e of epic) for (const i of e.incomplete) notes.push(`Outside records missing: ${i}`);
  return { epic, journeys, notes };
}

export { RecordsError };
