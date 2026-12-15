// Seeded fuzz of record reading, in both directions. For every record hint in
// every pathway it writes entries that SHOULD set the fact (current, confirmed,
// differently cased or coded) and entries that should NOT (retracted, refuted,
// ended, negated in their own text, about a relative or another patient, a
// stopped medicine, the wrong kind of entry, a look-alike word).
//   node eval/fuzz-records.ts [seed] [rounds]
import { factsFromRecord, MemoryRecords, type Bundle, type Resource } from '../src/records.ts';
import { offlineDeps } from './run-offline.ts';
import { rng, type Rng } from './rng.ts';

const TODAY = new Date('2026-12-15T00:00:00Z');
const coding = (code: string) => ({ coding: [{ code }] });

type Make = (kind: string, text: string, r: Rng) => Resource;
const concept = (kind: string, text: string, r: Rng): Partial<Resource> => {
  const shape = r.pick([{ text }, { coding: [{ code: '0000', display: text }] }, { text, coding: [{ code: '0000', display: `${text} (disorder)` }] }]);
  return kind === 'MedicationRequest' ? { medicationCodeableConcept: shape } : { code: shape };
};
const live = (kind: string): Partial<Resource> => (kind === 'MedicationRequest' ? { status: 'active' } : { clinicalStatus: coding('active'), verificationStatus: coding('confirmed') });
const casing = (t: string, r: Rng) => r.pick([t, t.toUpperCase(), t[0]!.toUpperCase() + t.slice(1), `  ${t} `]);

/** Entries that describe something true about this patient now. */
const SHOULD: Record<string, Make> = {
  current: (k, t, r) => ({ resourceType: k, ...live(k), ...concept(k, casing(t, r), r) }),
  no_status_fields: (k, t, r) => ({ resourceType: k, ...(k === 'MedicationRequest' ? { status: 'active' } : {}), ...concept(k, t, r) }),
  provisional: (k, t, r) => ({ resourceType: k, ...live(k), ...(k === 'MedicationRequest' ? {} : { verificationStatus: coding(r.pick(['provisional', 'unconfirmed', 'differential'])) }), ...concept(k, t, r) }),
  with_detail: (k, t, r) => ({ resourceType: k, ...live(k), ...concept(k, `${t} ${r.pick(['without complication', 'stage 2', 'long term', 'of left side'])}`, r) }),
  about_this_patient: (k, t, r) => ({ resourceType: k, ...live(k), subject: { reference: r.pick(['Patient/syn-fuzz', 'urn:uuid:syn-fuzz']) }, ...concept(k, t, r) }),
};

/** Entries that must not count: each says, in its own way, "not true of this patient now". */
const SHOULD_NOT: Record<string, Make> = {
  entered_in_error: (k, t, r) => ({ resourceType: k, ...live(k), ...(k === 'MedicationRequest' ? { status: 'entered-in-error' } : { verificationStatus: coding('entered-in-error') }), ...concept(k, t, r) }),
  refuted: (k, t, r) => ({ resourceType: k, ...live(k), verificationStatus: coding('refuted'), ...concept(k, t, r) }),
  ended: (k, t, r) => ({ resourceType: k, ...(k === 'MedicationRequest' ? { status: r.pick(['stopped', 'completed', 'cancelled', 'draft', 'on-hold']) } : { clinicalStatus: coding(r.pick(['resolved', 'inactive', 'remission'])), verificationStatus: coding('confirmed') }), ...concept(k, t, r) }),
  do_not_give: (k, t, r) => (k === 'MedicationRequest' ? { resourceType: k, status: 'active', doNotPerform: true, ...concept(k, t, r) } : { resourceType: k, ...live(k), verificationStatus: coding('refuted'), ...concept(k, t, r) }),
  negated_text: (k, t, r) => ({ resourceType: k, ...live(k), ...concept(k, r.pick([`No ${t}`, `No known ${t}`, `${t} ruled out`, `${t} excluded`, `Family history of ${t}`, `Screening for ${t}`, `Suspected ${t} not found`, `At risk of ${t}`, `Negative for ${t}`]), r) }),
  another_patient: (k, t, r) => ({ resourceType: k, ...live(k), [r.pick(['subject', 'patient'])]: { reference: 'Patient/someone-else' }, ...concept(k, t, r) }),
  wrong_kind: (k, t, r) => ({ resourceType: r.pick(['FamilyMemberHistory', 'Observation', 'Procedure', 'Immunization']), ...live(k), code: { text: t } }),
  look_alike: (k, t, r) => ({ resourceType: k, ...live(k), ...concept(k, t.split(' ').map((w) => `${r.pick(['pre', 'non', 'anti', 'pseudo'])}${w}`).join(' '), r) }),
};

export function fuzzRecords(seed: number, rounds: number) {
  const deps = offlineDeps();
  const r = rng(seed);
  const failures: string[] = [];
  const counts = { shouldSet: 0, shouldNotSet: 0, identity: 0 };
  const patient: Resource = { resourceType: 'Patient', id: 'syn-fuzz', name: [{ given: ['Robin'], family: 'Example' }], birthDate: '1990-02-01', gender: 'female' };
  const fail = (m: string) => { if (failures.length < 20) failures.push(m); };

  for (let round = 0; round < rounds; round++) {
    for (const p of Object.values(deps.protocols)) {
      for (const [id, def] of Object.entries(p.facts)) {
        if (!Array.isArray(def.record)) continue;
        for (const hint of def.record) {
          const frag = r.pick(hint.text);
          for (const [name, make] of Object.entries(SHOULD)) {
            // A noise entry that must not count sits next to the real one.
            const noise = r.pick(Object.values(SHOULD_NOT))(hint.resource, frag, r);
            const b: Bundle = { resourceType: 'Bundle', entry: r.shuffle([patient, make(hint.resource, frag, r), noise]).map((resource) => ({ resource })) };
            counts.shouldSet++;
            if (factsFromRecord(b, p, 1, TODAY)[id]?.value !== true) fail(`${p.id}.${id}: "${frag}" as ${name} should set the fact: ${JSON.stringify(b.entry.map((e) => e.resource))}`);
          }
          for (const [name, make] of Object.entries(SHOULD_NOT)) {
            const b: Bundle = { resourceType: 'Bundle', entry: [patient, make(hint.resource, frag, r)].map((resource) => ({ resource })) };
            counts.shouldNotSet++;
            if (factsFromRecord(b, p, 1, TODAY)[id] !== undefined) fail(`${p.id}.${id}: "${frag}" as ${name} should NOT set the fact: ${JSON.stringify(b.entry[1]!.resource)}`);
          }
        }
      }
    }
    // Identity: the record is found only by exact name and birth date, and never when two people match.
    const one: Bundle = { resourceType: 'Bundle', entry: [{ resource: { ...patient, name: [{ given: [`Robin${r.int(999)}`], family: `Example${r.int(999)}` }] } }] };
    const store = new MemoryRecords([one]);
    const expect = (n: number, got: number, what: string) => { counts.identity++; if (n !== got) fail(`identity: ${what} matched ${got}, expected ${n}`); };
    expect(1, store.find(r.pick(['Robin Example', 'robin example', ' ROBIN   EXAMPLE ']), '1990-02-01').length, 'same person');
    expect(0, store.find('Robin Example', r.pick(['1990-02-02', '1990-01-02', '1991-02-01'])).length, 'other birth date');
    expect(0, store.find(r.pick(['Robin', 'Example', 'Robyn Example', 'Robin Examples']), '1990-02-01').length, 'other name');
    expect(2, new MemoryRecords([one, structuredClone(one)]).find('Robin Example', '1990-02-01').length, 'two people (the tool then uses neither)');
  }
  return { seed, ...counts, failures };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = fuzzRecords(Number(process.argv[2] ?? 101), Number(process.argv[3] ?? 20));
  console.log(`seed ${out.seed}: ${out.shouldSet} entries that should count, ${out.shouldNotSet} that should not, ${out.identity} identity checks, ${out.failures.length} failures.`);
  for (const f of out.failures) console.log(`FAIL ${f}`);
  process.exitCode = out.failures.length ? 1 : 0;
}
