// Patient records in FHIR R4 shape (the format Synthea writes). A record can
// only add caution: it may set an exclusion to true, never clear one. Entries
// that were retracted, refuted or are no longer active are ignored.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { norm } from './checks.ts';
import type { Protocol } from './protocol.ts';
import type { Fact } from './types.ts';

interface Coding { code?: string; display?: string }
interface Concept { text?: string; coding?: Coding[] }
export interface Resource {
  resourceType: string;
  id?: string;
  name?: { given?: string[]; family?: string }[];
  birthDate?: string;
  gender?: string;
  code?: Concept;
  medicationCodeableConcept?: Concept;
  status?: string;
  clinicalStatus?: Concept;
  verificationStatus?: Concept;
}
export interface Bundle { resourceType: 'Bundle'; entry: { resource: Resource }[] }

export interface RecordStore {
  find(name: string, dob: string): Bundle[];
}

const patientOf = (b: Bundle): Resource | undefined => b.entry.map((e) => e.resource).find((r) => r.resourceType === 'Patient');
const codes = (c?: Concept): string[] => (c?.coding ?? []).map((x) => (x.code ?? '').toLowerCase());
const textOf = (c?: Concept): string => norm([c?.text, ...(c?.coding ?? []).map((x) => x.display)].filter(Boolean).join(' '));

/** Synthea appends digits to names (e.g. "Maria123"); they are dropped for matching. */
const cleanName = (s: string): string => norm(s.replace(/\d+/g, ''));

export class MemoryRecords implements RecordStore {
  bundles: Bundle[];
  constructor(bundles: Bundle[]) { this.bundles = bundles; }

  static fromDir(dir: string): MemoryRecords {
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    return new MemoryRecords(files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Bundle));
  }

  find(name: string, dob: string): Bundle[] {
    const want = cleanName(name);
    return this.bundles.filter((b) => {
      const p = patientOf(b);
      if (!p || p.birthDate !== dob) return false;
      return (p.name ?? []).some((n) => cleanName(`${(n.given ?? []).join(' ')} ${n.family ?? ''}`) === want);
    });
  }
}

/** True when a record entry is current and stands as recorded. */
function stands(r: Resource): boolean {
  const ver = codes(r.verificationStatus);
  if (ver.includes('refuted') || ver.includes('entered-in-error')) return false;
  if (r.resourceType === 'MedicationRequest') return r.status === 'active';
  const clin = codes(r.clinicalStatus);
  return !clin.some((c) => c === 'resolved' || c === 'inactive' || c === 'remission');
}

export function ageOn(birthDate: string, today: Date): number {
  const b = new Date(`${birthDate}T00:00:00Z`);
  let age = today.getUTCFullYear() - b.getUTCFullYear();
  const before = today.getUTCMonth() < b.getUTCMonth() ||
    (today.getUTCMonth() === b.getUTCMonth() && today.getUTCDate() < b.getUTCDate());
  if (before) age--;
  return age;
}

/** Facts a record supports for this protocol. */
export function factsFromRecord(b: Bundle, p: Protocol, turn: number, today: Date): Record<string, Fact> {
  const out: Record<string, Fact> = {};
  const pat = patientOf(b);
  const entries = b.entry.map((e) => e.resource).filter(stands);
  for (const [id, def] of Object.entries(p.facts)) {
    if (!def.record) continue;
    if (def.record === 'age') {
      if (pat?.birthDate) out[id] = { value: ageOn(pat.birthDate, today), source: 'record', quote: `birthDate ${pat.birthDate}`, turn };
    } else {
      for (const hint of def.record) {
        const hit = entries.find((r) => {
          if (r.resourceType !== hint.resource) return false;
          const t = ` ${textOf(r.resourceType === 'MedicationRequest' ? r.medicationCodeableConcept : r.code)} `;
          return hint.text.some((frag) => t.includes(norm(frag)));
        });
        if (hit) {
          const t = textOf(hit.resourceType === 'MedicationRequest' ? hit.medicationCodeableConcept : hit.code);
          out[id] = { value: true, source: 'record', quote: `${hit.resourceType}: ${t}`, turn };
          break;
        }
      }
    }
  }
  return out;
}
