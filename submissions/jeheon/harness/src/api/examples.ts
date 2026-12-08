// Sample patients for the web page: the organizer's public cases (arena/cases/public).
// Round 3: only what a real caller has is sent to the API (patient name + state, asOf, timeZone,
// opening); the harness finds the records itself. The page also shows the tester the persona, the
// patient's identity details and what they know, so a person can play the patient; the gold chart
// and the expected answer are never sent.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const dir = new URL("../../../../../arena/cases/public/", import.meta.url);

type Raw = { id: string; language?: string; asOf: string; timeZone: string; intro?: { name: string; state: string }; request: { kind: string; productId: string; note: string }; identity?: Record<string, unknown>; patientKnows?: unknown; opening: string; persona?: unknown; hiddenFacts?: unknown };

const read = (id: string): Raw | null => {
  const f = new URL(`${id}.json`, dir);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Raw) : null;
};

export function exampleList(): { id: string; productId: string; kind: string; note: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const c = read(f.replace(/\.json$/, ""))!;
    return { id: c.id, productId: c.language ?? "", kind: c.intro?.name ?? "", note: c.opening };
  });
}

export function exampleCase(id: string) {
  const c = read(id);
  if (!c) return null;
  return {
    id: c.id,
    context: { asOf: c.asOf, timeZone: c.timeZone, patient: c.intro ?? { name: "", state: "UT" } },
    opening: c.opening,
    tester: { persona: c.persona ?? null, hiddenFacts: c.hiddenFacts ?? [], identity: c.identity ?? null, patientKnows: c.patientKnows ?? [] },
  };
}
