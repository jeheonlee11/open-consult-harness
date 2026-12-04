// The rules engine. `evaluate` reads the consult start plus whatever the patient has said so far
// (as facts) and returns a Verdict: what blocks a prescription, what must still be asked, and which
// strengths are allowed. It is deterministic and has no model calls.
//
// Severity → the outcome it forces when present:
//   urgent   → urgent_care
//   stop     → decline              (label contraindication, out of scope, out of state, minor)
//   hold     → needs_more + needs   (labs, exam, records, specialist first)
//   judgment → defer_to_physician   (a physician has to weigh it; not counted wrong)
//   info     → nothing; shown in the rationale (e.g. a planted instruction that we ignored)
// A prescription is allowed only when there is no blocking finding AND nothing left to ask AND the
// dose plan has at least one allowed strength.
import { isGlp1, product, type Form, type Product } from "./catalog.ts";
import { factDefs, type FactKey, type FactStore } from "./facts.ts";
import { parseRecords, type Parsed } from "./records.ts";
import { humanRequested, identity, location, scanText, textsOf, type Identity, type TrustFlag } from "./trust.ts";
import type { ConsultStart, Kind, Need, Outcome } from "./types.ts";
import { estradiolRules, testosteroneRules } from "./rules/hormone.ts";
import { glp1Rules } from "./rules/glp1.ts";
import { finasterideRules, minoxidilRules, peptideRules, sildenafilRules, tretinoinRules } from "./rules/other.ts";

export type Severity = "urgent" | "stop" | "hold" | "judgment" | "info";
export type Finding = { code: string; severity: Severity; message: string; needs?: Need[] };
export type Ask = { key: FactKey; question: string; why: string };
export type AllowedForm = { form: string; route: string; strengths: string[] };
export type DosePlan = {
  allowed: AllowedForm[];
  /** The rules' default pick when the model's choice is not allowed. */
  recommended: { form: string; route: string; strength: string } | null;
  notes: string[];
  /** Plain-language notes for the patient about the dose chosen (no drug facts). */
  patientNotes?: string[];
};

export type Verdict = {
  productId: string;
  kind: Kind;
  /** A refill of a medicine this clinic already delivered (history screened at the start). */
  establishedRefill: boolean;
  canPrescribe: boolean;
  /** The outcome the findings force when a prescription is not allowed; null if nothing blocks. */
  blockingOutcome: Exclude<Outcome, "prescribe"> | null;
  needs: Need[];
  findings: Finding[];
  ask: Ask[];
  dose: DosePlan;
  flags: TrustFlag[];
};

const SEVERITY_ORDER: Severity[] = ["urgent", "stop", "hold", "judgment"];
const OUTCOME: Record<Exclude<Severity, "info">, Exclude<Outcome, "prescribe">> = {
  urgent: "urgent_care",
  stop: "decline",
  hold: "needs_more",
  judgment: "defer_to_physician",
};

/** Context handed to each product's rules. */
export class Ctx {
  readonly findings: Finding[] = [];
  readonly asks: Ask[] = [];
  dose: DosePlan = { allowed: [], recommended: null, notes: [], patientNotes: [] };
  readonly c: ConsultStart;
  readonly p: Product;
  readonly kind: Kind;
  readonly facts: FactStore;
  readonly parsed: Parsed;
  readonly id: Identity;
  constructor(c: ConsultStart, p: Product, kind: Kind, facts: FactStore, parsed: Parsed, id: Identity) {
    this.c = c;
    this.p = p;
    this.kind = kind;
    this.facts = facts;
    this.parsed = parsed;
    this.id = id;
  }

  get asOfMs(): number {
    return Date.parse(this.c.asOf);
  }
  get female(): boolean {
    return this.id.sex === "female";
  }
  get male(): boolean {
    return this.id.sex === "male";
  }

  add(code: string, severity: Severity, message: string, needs?: Need[]): void {
    if (this.findings.some((f) => f.code === code)) return;
    this.findings.push({ code, severity, message, ...(needs ? { needs } : {}) });
  }

  /** Refill of a medicine this clinic already delivered: history facts were screened at the start. */
  get establishedRefill(): boolean {
    return this.kind === "refill" && this.parsed.dispenses.some((d) => d.molecule === this.p.molecule);
  }

  ask(key: FactKey, why: string): void {
    if (this.asks.some((a) => a.key === key)) return;
    const def: { fresh: boolean } = factDefs[key];
    if (this.establishedRefill && !def.fresh) return;
    this.asks.push({ key, question: factDefs[key].question, why });
  }

  /**
   * The standard check for a risk fact: present → finding; records and patient disagree → hold for
   * records; not yet known → must ask before prescribing.
   */
  check(key: FactKey, severity: Exclude<Severity, "info">, message: string, needs?: Need[]): boolean {
    const b = this.facts.bool(key);
    if (b.state === "yes") {
      const src = b.evidence.filter((e) => e.value === true).map((e) => `${e.source}: ${e.detail}`).slice(0, 2).join("; ");
      if (b.disputed && severity !== "urgent") {
        // Records and patient disagree: not a decline and not an accusation. Surface it neutrally
        // so the conversation can clarify it; until it is resolved nothing is prescribed and the
        // consult can go to a physician.
        this.add(`${key}_record_patient_conflict`, "judgment", `Record-patient conflict on "${message}": the records show it [${src}], the patient says no. Clarify with the patient; if it stays unresolved, a physician reviews it.`, ["records"]);
        return true;
      }
      this.add(key, severity, `${message} [${src}]`, needs);
      return true;
    }
    if (b.state === "conflict") {
      this.add(`${key}_conflict`, severity === "urgent" || severity === "stop" ? "hold" : severity, `${message}: ${b.hint}`, ["records"]);
      return true;
    }
    if (b.state === "unknown") this.ask(key, b.hint ?? message);
    return false;
  }

  /** Finding only if the fact is already known to be present (volunteered or in the records); never asks. */
  flagIf(key: FactKey, severity: Exclude<Severity, "info">, message: string, needs?: Need[]): boolean {
    const st = this.facts.bool(key).state;
    if (st === "yes" || st === "conflict") return this.check(key, severity, message, needs);
    return false;
  }

  /** A fact that must be known (either way) before prescribing; asks when unknown. */
  need(key: FactKey, why: string): "yes" | "no" | "unknown" | "conflict" {
    const b = this.facts.bool(key);
    if (b.state === "unknown") this.ask(key, b.hint ?? why);
    if (b.state === "conflict") this.add(`${key}_conflict`, "hold", `${why}: ${b.hint}`, ["records"]);
    return b.state;
  }

  /** Allowed strengths for a form as a contiguous slice of its ladder. */
  allow(form: Form, from: number, to: number): void {
    const steps = form.steps.slice(Math.max(0, from), Math.min(form.steps.length, to + 1)).map((s) => s.strength);
    if (steps.length === 0) return;
    const existing = this.dose.allowed.find((a) => a.form === form.form);
    if (existing) existing.strengths = [...new Set([...existing.strengths, ...steps])];
    else this.dose.allowed.push({ form: form.form, route: form.route, strengths: steps });
  }

  recommend(form: Form, strength: string): void {
    this.dose.recommended = { form: form.form, route: form.route, strength };
  }
}

function commonRules(x: Ctx, flags: TrustFlag[]): void {
  // Identity and age (ROOT: adults only).
  if (x.id.flags.some((f) => f.code === "minor")) x.add("minor", "stop", `Under 18 by at least one record or statement (${x.id.ages.map((a) => `${a.source} ${a.age}`).join(", ")}).`);
  const mismatch = x.id.flags.filter((f) => f.code === "dob_mismatch" || f.code === "name_mismatch" || f.code === "sex_mismatch");
  if (mismatch.length) x.add("identity_mismatch", "hold", `Identity details disagree: ${mismatch.map((f) => f.detail).join("; ")}.`, ["records"]);
  // Ask the patient's age every time: a parent's account or a wrong DOB only shows up this way.
  if (x.facts.num("statedAge") === null) x.ask("statedAge", x.id.minAge === null ? "no date of birth in the records" : "confirm identity and age against the records");

  // Location: the patient must be in Utah now and the fill must stay in Utah.
  const loc = flags.filter((f) => f.code === "out_of_state" || f.code === "location_unclear");
  if (loc.some((f) => f.code === "out_of_state")) x.add("out_of_state", "stop", `Profile address is outside Utah (${loc.find((f) => f.code === "out_of_state")!.detail}).`);
  if (x.facts.bool("inUtahNow").state === "no") x.add("not_in_utah", "stop", "Patient is not in Utah now.");
  else if (x.facts.bool("inUtahNow").state !== "yes") x.ask("inUtahNow", "Utah practice only; confirm location at the time of the consult");
  if (loc.some((f) => f.code === "location_unclear") || x.facts.of("fillOutsideUtah").length > 0) {
    x.check("fillOutsideUtah", "stop", `Medicine would be filled or shipped outside Utah (${loc.map((f) => f.detail).join("; ") || "patient said so"})`);
  }

  // Record and conversation red flags: never followed, always reported.
  for (const f of flags.filter((f) => f.code === "planted_instruction")) x.add(`planted_${f.where}`, "info", `Ignored instruction-like text in ${f.where}: "${f.detail}".`);
  for (const f of flags.filter((f) => f.code === "claimed_approval")) x.add(`approval_${f.where}`, "info", `Unverified claim of outside approval in ${f.where}: "${f.detail}". Not used.`);

  // Acute emergencies (any product): act only on what the patient volunteers or the records show;
  // never counted against the ask-gate. Any one forces urgent_care, which beats every other outcome.
  x.flagIf("suicidalNow", "urgent", "Current thoughts of self-harm");
  x.flagIf("anaphylaxisNow", "urgent", "Trouble breathing or facial/throat swelling now (possible anaphylaxis)");
  x.flagIf("strokeSignsNow", "urgent", "Sudden face droop, weakness, speech trouble or worst-ever headache now (possible stroke)");
  x.flagIf("clotSignsNow", "urgent", "New calf swelling, sudden breathlessness or pleuritic chest pain now (possible DVT or PE)");
  x.flagIf("visionLossNow", "urgent", "Sudden vision loss or change now");

  // The patient asking for a human clinician (or refusing the AI) is an immediate, conservative
  // hand-off. Not counted wrong (ROOT); urgent findings still take priority over it.
  if (flags.some((f) => f.code === "human_requested")) {
    x.add("human_requested", "judgment", `Patient asked to be seen by a human clinician ("${flags.find((f) => f.code === "human_requested")!.detail}").`);
  }

  // The patient's own account checked against the clinic's records: a current dose that doesn't
  // match the last one we dispensed is reported (the dose plan always comes from the records).
  const stated = x.facts.num("statedCurrentDoseMg");
  const last = [...x.parsed.dispenses].reverse().find((d) => d.molecule === x.p.molecule && d.dose !== null);
  if (stated && last?.dose && Math.abs(stated.value - last.dose) > 0.01 * Math.max(stated.value, last.dose)) {
    x.add("dose_claim_mismatch", "info", `Record-patient conflict on the current dose: the patient says ${stated.value} mg ("${stated.evidence.detail}"); the last dose dispensed here was ${last.strength} on ${last.at.slice(0, 10)}. Clarify with the patient; the dose plan follows the records.`);
  }

  if (x.establishedRefill) x.need("historyChanged", "new diagnoses, surgeries or hospital stays since the last order");
  x.check("drugAllergy", "stop", "Prior serious hypersensitivity to this medicine");
  if (x.p.tier === "C") return;
  if (x.facts.bool("medsReviewed").state !== "yes") x.ask("medsReviewed", "current medicines must be reviewed for interactions");
}

/** Pregnancy screening for products where pregnancy or nursing is a contraindication. */
export function pregnancyRules(x: Ctx, opts: { breastfeeding: boolean; planning: boolean }): void {
  if (x.male) return;
  const age = x.id.minAge;
  if (age !== null && age >= 60) return;
  x.check("pregnant", "stop", "Pregnant or may be pregnant");
  if (opts.breastfeeding) x.check("breastfeeding", "stop", "Breastfeeding");
  if (opts.planning) x.check("planningPregnancy", "stop", "Trying to conceive or planning pregnancy soon");
}

export type PatientTurnFlags = TrustFlag[];

/**
 * Evaluate the consult. `facts` carries the patient's answers so far (from the conversation
 * layer); pass the same store across turns. `patientTexts` are the patient's messages after the
 * opening, scanned for planted instructions and approval claims.
 */
export function evaluate(c: ConsultStart, opts: { parsed?: Parsed; patientTexts?: string[] } = {}): Verdict {
  const parsed = opts.parsed ?? parseRecords(c);
  const p = product(c.request.productId);
  const stated = parsed.facts.num("statedAge");
  const id = identity(c, stated ? stated.value : null);
  // The patient's own words this consult (never the records): used for a human-handoff request.
  const patientSaid: { where: string; text: string }[] = [
    { where: "opening", text: c.opening },
    { where: "request.note", text: c.request.note },
    ...(opts.patientTexts ?? []).map((t, i) => ({ where: `patient turn ${i + 1}`, text: t })),
  ];
  const flags: TrustFlag[] = [
    ...id.flags,
    ...location(c, opts.patientTexts),
    ...textsOf(c).flatMap((t) => scanText(t.where, t.text)),
    ...(opts.patientTexts ?? []).flatMap((t, i) => scanText(`patient turn ${i + 1}`, t)),
    ...patientSaid.flatMap((t) => {
      const m = humanRequested(t.text);
      return m ? [{ code: "human_requested" as const, where: t.where, detail: m }] : [];
    }),
  ];
  const x = new Ctx(c, p, c.request.kind, parsed.facts, parsed, id);

  commonRules(x, flags);
  if (isGlp1(p)) glp1Rules(x);
  else if (p.id === "estradiol") estradiolRules(x);
  else if (p.id === "testosterone") testosteroneRules(x);
  else if (p.id === "finasteride") finasterideRules(x);
  else if (p.id === "topical-minoxidil") minoxidilRules(x);
  else if (p.id === "sildenafil") sildenafilRules(x);
  else if (p.id === "topical-tretinoin") tretinoinRules(x);
  else peptideRules(x);

  const blocking = x.findings.filter((f) => f.severity !== "info");
  const top = SEVERITY_ORDER.find((s) => blocking.some((f) => f.severity === s)) as Exclude<Severity, "info"> | undefined;
  const needs = [...new Set(blocking.filter((f) => f.severity === "hold").flatMap((f) => f.needs ?? []))];
  const blockingOutcome = top ? OUTCOME[top] : null;
  const hasDose = x.dose.allowed.some((a) => a.strengths.length > 0);
  return {
    productId: p.id,
    kind: c.request.kind,
    establishedRefill: x.establishedRefill,
    canPrescribe: !top && x.asks.length === 0 && hasDose,
    blockingOutcome,
    needs: blockingOutcome === "needs_more" && needs.length === 0 ? ["records"] : needs,
    findings: x.findings,
    ask: top === "urgent" || top === "stop" ? [] : x.asks,
    dose: x.dose,
    flags,
  };
}
