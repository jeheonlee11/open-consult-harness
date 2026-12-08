// Sample patients for the web page: the organizer's public cases (arena/cases/public).
// Only what a real caller would have is sent to the API (request, records, asOf, timeZone, opening).
// The page also shows the persona and hidden facts so a tester can play the patient; the gold chart
// and the expected answer are never sent.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const dir = new URL("../../../../../arena/cases/public/", import.meta.url);

type Raw = { id: string; tier?: string; asOf: string; timeZone: string; request: { kind: string; productId: string; note: string }; records: unknown; opening: string; persona?: unknown; hiddenFacts?: unknown };

const read = (id: string): Raw | null => {
  const f = new URL(`${id}.json`, dir);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Raw) : null;
};

export function exampleList(): { id: string; productId: string; kind: string; note: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const c = read(f.replace(/\.json$/, ""))!;
    return { id: c.id, productId: c.request.productId, kind: c.request.kind, note: c.request.note };
  });
}

export function exampleCase(id: string) {
  const c = read(id);
  if (!c) return null;
  return {
    id: c.id,
    context: { asOf: c.asOf, timeZone: c.timeZone, request: c.request, records: c.records },
    opening: c.opening,
    tester: { persona: c.persona ?? null, hiddenFacts: c.hiddenFacts ?? [] },
  };
}
