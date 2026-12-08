// Round 3 (organizer PRs 7 and 8) moved the public cases' records onto the records server. The
// round 2 tests below still check the chart, checklist and Stage B logic on the full records, so they
// rebuild them with the organizer's own view (arena/src/records-view.ts fullRecords: the patient's
// Epic ids + Inhouse journeys + the request under review, with the answers the patient would give).
import { fullRecords } from "../../../../arena/src/records-view.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const withRecords = <T>(c: T): T => {
  const x = c as any;
  return (x && !x.records && x.recordsRef ? { ...x, records: fullRecords(x) } : c) as T;
};
