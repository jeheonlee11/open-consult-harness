// Round 3 (organizer PRs 7 and 8) moved the public cases' records onto the records server. The
// round 2 tests below still check the chart, checklist and Stage B logic on the full records, so they
// rebuild them with the organizer's own view (arena/src/records-view.ts fullRecords: the patient's
// Epic ids + Inhouse journeys + the request under review, with the answers the patient would give).
import { fullRecords } from "../../../../arena/src/records-view.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const withRecords = <T>(c: T): T => {
  const x = c as any;
  if (!(x && !x.records && x.recordsRef)) return c;
  const records = fullRecords(x) as any;
  // Same shape the live assembler (src/intake/assemble.ts) builds: every matched record id is this patient.
  const ids: string[] = x.recordsRef.epicPatientIds ?? [];
  if (records.epic?.records && ids.length > 1) records.epic.records.linkedPatientIds = ids.slice(1);
  return { ...x, records } as T;
};

// Round 2 records with the typed intake form (answer ids, state, height/weight), snapshotted from main
// before round 3 (organizer's synthetic data, commit b11aece). The round 2 /decide and /v1/converse paths
// still accept this shape, so the parser, pre-check and fuzzer tests for typed answers run on these.
import { readdirSync as _rd, readFileSync as _rf } from "node:fs";
const typedDir = new URL("./fixtures/round2/", import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const typedCase = (id: string): any => JSON.parse(_rf(new URL(`${id}.json`, typedDir), "utf8"));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const typedCases = (): any[] => _rd(typedDir).filter((f) => f.endsWith(".json")).sort().map((f) => typedCase(f.replace(/\.json$/, "")));
