// Record facts carried into the chart by code, so the chart model cannot drop them.
//
// Every item the parser read from the records (age from each date of birth, the request and its
// intake answers, earlier orders, Epic rows) becomes a chart fact with the source's own words.
// The chart model never rewrites these: it only judges which are out of date, superseded, refuted
// or in error (by ref), and writes the facts that come from the conversation. Left out: names and
// contact details, and insurance rows (the chart model adds insurance only when it bears on the
// decision).
import type { InhouseDigest } from "../inhouse/records.ts";

export type RecordFact = { ref: string; label: string; value: string; source: string; date: string | null; status: string; quote: string };

const CONTACT = new Set(["phone_number", "address", "address2", "zip"]);
const day = (s: string | null) => (s ? s.slice(0, 10) : null);

export function recordFacts(d: InhouseDigest): RecordFact[] {
  const out: RecordFact[] = [];
  // One age fact per distinct date of birth (sources that agree are listed together; a mismatch
  // stays as two facts so the conflict is visible).
  const dobs = new Map<string, { age: number | null; sources: string[] }>();
  for (const b of d.identity.birthDates) {
    const e = dobs.get(b.value) ?? { age: b.age, sources: [] };
    e.sources.push(b.source);
    dobs.set(b.value, e);
  }
  [...dobs].forEach(([dob, e], i) =>
    out.push({ ref: `R-dob${i + 1}`, label: "Age", value: e.age === null ? `DOB ${dob}` : `${e.age} (DOB ${dob})`, source: e.sources.join("; "), date: dob, status: "current", quote: dob }),
  );
  const j = d.request;
  out.push({ ref: "R-request", label: "Request", value: `${j.kind}: ${j.medication}`, source: j.fromConversation ? "this consult (chosen from the patient's request)" : `care journey ${j.kind}`, date: day(j.createdAt), status: "current", quote: j.medication });
  for (const a of j.answers) {
    if (CONTACT.has(a.id) || !a.answer.trim()) continue;
    out.push({ ref: `R-ans-${a.id}`, label: a.question, value: a.answer, source: j.fromConversation ? (a.id === "state" ? "sign-up info (state)" : "this consult") : `care answers.${a.id}`, date: day(j.createdAt), status: "patient-reported", quote: a.answer });
  }
  d.history.forEach((h, i) => {
    const rx = h.prescribed ? `${h.prescribed.name} ${h.prescribed.strength} ${h.prescribed.form}, "${h.prescribed.directions}", qty ${h.prescribed.quantity}, ${h.prescribed.daysSupply} days, ${h.prescribed.refills} refills` : "nothing prescribed";
    const extra = [h.pickupStatus && `pharmacy ${h.pickupStatus}`, h.declinedReason && `declined: ${h.declinedReason}`].filter(Boolean).join("; ");
    out.push({ ref: `R-order${i + 1}`, label: `Earlier order (${h.kind}, ${h.statusCode})`, value: `${rx}${extra ? `; ${extra}` : ""}`, source: `care journey ${h.kind}`, date: day(h.createdAt), status: h.statusCode || "unknown", quote: h.prescribed ? `${h.prescribed.name} ${h.prescribed.strength}` : h.medication });
  });
  d.items.forEach((it, i) => {
    if (it.kind === "coverages") return;
    out.push({ ref: `R-epic${i + 1}`, label: it.label, value: it.value || it.label, source: it.ref, date: day(it.date), status: it.status || "unknown", quote: it.quote });
  });
  return out;
}

export const STATUS_UPDATES = ["old", "refuted", "entered-in-error", "resolved", "other-person"] as const;
export type StatusUpdate = { ref: string; status: (typeof STATUS_UPDATES)[number]; note: string };

/** Apply the chart model's judgments (by ref) to the carried facts. A fact about another person is
 *  removed; the others keep their words and get the new status, with the reason appended to the
 *  status so a reader sees why ("old: newer home readings"). Unknown refs are ignored. */
export function applyStatus(facts: RecordFact[], updates: StatusUpdate[]): RecordFact[] {
  const by = new Map(updates.map((u) => [u.ref, u]));
  return facts
    .filter((f) => by.get(f.ref)?.status !== "other-person")
    .map((f) => {
      const u = by.get(f.ref);
      return u ? { ...f, status: u.note.trim() ? `${u.status} (${u.note.trim()})` : u.status } : f;
    });
}

/** Prompt lines: the carried facts with their refs, for the chart model to judge. */
export const recordFactsText = (facts: RecordFact[]) => facts.map((f) => `${f.ref} | ${f.label}: ${f.value} | ${f.date ?? "no date"} | ${f.status} | ${f.source}`).join("\n");
