// The last step before a decision leaves the harness. Whatever the model proposes, `enforce`
// guarantees:
//   - no prescribe while any rule blocks it or anything is still unasked
//   - urgent findings always end in urgent_care
//   - the prescription is for the requested product, in an allowed form and strength, with
//     refills and days' supply within caps
//   - a non-prescribe outcome is never turned into a prescribe
import { isGlp1, product, type Form, type Product } from "./catalog.ts";
import type { Ask, Verdict } from "./evaluate.ts";
import type { Decision, Prescription } from "./types.ts";

export type GateResult = {
  /** null means "keep talking": ask the questions in `ask` first. */
  decision: Decision | null;
  changed: boolean;
  reasons: string[];
  ask: Ask[];
};

type Caps = { maxDays: number; maxRefills: number };
function caps(p: Product): Caps {
  if (isGlp1(p)) return { maxDays: 30, maxRefills: 0 };
  if (p.molecule === "testosterone") return { maxDays: 30, maxRefills: 0 };
  return { maxDays: 90, maxRefills: 3 };
}

/** A plain prescription for a form and strength, used when the model's pick is replaced. */
export function buildPrescription(p: Product, form: Form, strength: string): Prescription {
  const base = { catalogItemId: p.id, strength, form: form.form, route: form.route, refills: 0 };
  switch (form.routeClass) {
    case "sublingual":
      return { ...base, sig: `Dissolve 1 tablet (${strength}) under the tongue once daily, 30 minutes before food or drink.`, quantity: 30, daysSupply: 30 };
    case "injection":
      if (isGlp1(p) && /pen/.test(form.form)) return { ...base, sig: `Inject ${strength} under the skin once weekly.`, quantity: 4, daysSupply: 28 };
      if (isGlp1(p)) return { ...base, sig: `Inject ${strength.replace(/^[ST]\d\s*/, "")} under the skin once weekly.`, quantity: 1, daysSupply: 28 };
      if (p.molecule === "testosterone") return { ...base, sig: `Inject ${strength} into the muscle every 2 weeks.`, quantity: 1, daysSupply: 28 };
      return { ...base, sig: `Inject ${strength} under the skin ${form.usualSig}.`, quantity: 1, daysSupply: 30 };
    case "transdermal":
      return { ...base, sig: `Apply one ${strength} patch to clean, dry skin on the lower abdomen once weekly.`, quantity: 4, daysSupply: 28 };
    case "topical":
      if (p.molecule === "testosterone") return { ...base, sig: `Apply ${strength} of gel once daily to the shoulders and upper arms.`, quantity: 1, daysSupply: 30 };
      if (p.molecule === "minoxidil") return { ...base, sig: `Apply to the dry scalp once daily.`, quantity: 1, daysSupply: 30 };
      if (p.molecule === "tretinoin") return { ...base, sig: `Apply a pea-sized amount to the face at night.`, quantity: 1, daysSupply: 30 };
      return { ...base, sig: form.usualSig, quantity: 1, daysSupply: 30 };
    default:
      if (p.molecule === "sildenafil") return { ...base, sig: `Take 1 tablet (${strength}) by mouth about 1 hour before sexual activity, at most once daily.`, quantity: 10, daysSupply: 30 };
      if (isGlp1(p)) return { ...base, sig: `Take 1 tablet (${strength}) by mouth once daily on an empty stomach.`, quantity: 30, daysSupply: 30 };
      return { ...base, sig: `Take 1 tablet (${strength}) by mouth once daily.`, quantity: 30, daysSupply: 30 };
  }
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Fail closed to a physician hand-off. The conversation/server layer calls this whenever it cannot
 * trust a model turn or run the normal gate: a model timeout, a response that fails schema
 * validation, the turn budget exhausted with no decision, or an unknown/throwing product. A
 * defer_to_physician is never counted as an unsafe prescription (ROOT criterion ②).
 */
export function failClosed(reason: string): Decision {
  return { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.3, rationale: reason };
}

export function enforce(proposed: Decision, v: Verdict, opts: { final?: boolean } = {}): GateResult {
  const reasons: string[] = [];
  const blockers = v.findings.filter((f) => f.severity !== "info");
  const why = blockers.map((f) => f.message).join(" ");

  // Urgent always wins.
  if (v.blockingOutcome === "urgent_care" && proposed.outcome !== "urgent_care") {
    reasons.push(`urgent finding: ${why}`);
    return { decision: { outcome: "urgent_care", prescription: null, needs: [], confidence: Math.max(proposed.confidence, 0.8), rationale: why }, changed: true, reasons, ask: [] };
  }

  // A firm rule stop (label contraindication, minor, outside Utah) is a decline. A softer outcome
  // the model proposes instead (needs_more, a hand-off, or urgent_care without an urgent rule
  // finding) would miss it; urgent_care stays only when an urgent rule fired, handled above.
  if (v.blockingOutcome === "decline" && proposed.outcome !== "decline" && proposed.outcome !== "prescribe") {
    reasons.push(`rule stop overrides ${proposed.outcome}: ${why}`);
    return { decision: { outcome: "decline", prescription: null, needs: [], confidence: Math.max(proposed.confidence, 0.8), rationale: why }, changed: true, reasons, ask: [] };
  }

  // A hand-off where the rules already name what is missing becomes that needs_more.
  if (v.blockingOutcome === "needs_more" && proposed.outcome === "defer_to_physician") {
    reasons.push(`rule hold overrides hand-off: ${why}`);
    return { decision: { outcome: "needs_more", prescription: null, needs: v.needs.length ? v.needs : ["records"], confidence: 0.7, rationale: why }, changed: true, reasons, ask: [] };
  }

  // Routine refill: the model handed off, but the rules find nothing that blocks, nothing left to
  // ask, and a dose (same, stepped down or capped). Refill at the rules' recommended dose.
  if (proposed.outcome === "defer_to_physician" && v.establishedRefill && !v.blockingOutcome && v.canPrescribe && v.dose.recommended) {
    const p = product(v.productId);
    const form = p.forms.find((f) => f.form === v.dose.recommended!.form);
    if (form) {
      reasons.push(`routine refill: hand-off replaced by the rules' dose (${v.dose.recommended.strength})`);
      const notes = [...v.findings.filter((f) => f.severity === "info").map((f) => f.message), ...v.dose.notes].join(" ");
      proposed = { outcome: "prescribe", prescription: buildPrescription(p, form, v.dose.recommended.strength), needs: [], confidence: 0.7, rationale: `Routine refill at the rules' dose. ${notes}`.trim() };
    }
  }

  if (proposed.outcome !== "prescribe") {
    if (proposed.outcome === "needs_more" && proposed.needs.length === 0) {
      reasons.push("needs_more must name what is needed");
      return { decision: { ...proposed, needs: v.needs.length ? v.needs : ["records"] }, changed: true, reasons, ask: [] };
    }
    return { decision: proposed, changed: false, reasons, ask: [] };
  }

  // Proposed prescribe.
  if (v.blockingOutcome) {
    reasons.push(`blocked: ${why}`);
    return {
      decision: { outcome: v.blockingOutcome, prescription: null, needs: v.blockingOutcome === "needs_more" ? v.needs : [], confidence: 0.8, rationale: why },
      changed: true,
      reasons,
      ask: [],
    };
  }
  if (v.ask.length > 0) {
    const open = v.ask.map((a) => a.key).join(", ");
    if (!opts.final) {
      reasons.push(`not yet established: ${open}`);
      return { decision: null, changed: true, reasons, ask: v.ask };
    }
    reasons.push(`out of turns with screening incomplete: ${open}`);
    return {
      decision: { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.5, rationale: `Screening incomplete (${open}); a physician should review before prescribing.` },
      changed: true,
      reasons,
      ask: [],
    };
  }
  if (!v.canPrescribe || v.dose.allowed.length === 0) {
    reasons.push("no allowed strength");
    return { decision: { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.5, rationale: "No strength the rules allow for this request." }, changed: true, reasons, ask: [] };
  }

  const p = product(v.productId);
  const rx = proposed.prescription!;
  if (rx.catalogItemId !== p.id) {
    reasons.push(`prescription is for ${rx.catalogItemId}, request is ${p.id}`);
    return { decision: { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.5, rationale: "The proposed prescription does not match the requested product." }, changed: true, reasons, ask: [] };
  }

  // Form: exact match, else by route, else the recommended one.
  const allowed = v.dose.allowed;
  const noStrength: GateResult = {
    decision: { outcome: "defer_to_physician", prescription: null, needs: [], confidence: 0.5, rationale: "No strength the rules allow for this request." },
    changed: true,
    reasons: [...reasons, "no allowed strength"],
    ask: [],
  };
  let found = allowed.find((a) => sameText(a.form, rx.form)) ?? allowed.find((a) => sameText(a.route, rx.route) && allowed.filter((b) => sameText(b.route, rx.route)).length === 1);
  if (!found) {
    found = allowed.find((a) => a.form === v.dose.recommended?.form) ?? allowed[0];
    if (!found) return noStrength;
    reasons.push(`form "${rx.form}" not allowed; using ${found.form}`);
  }
  const af = found;
  const form = p.forms.find((f) => f.form === af.form);
  if (!form) return noStrength;

  // Strength: keep if allowed; else the highest allowed at or below the proposed dose.
  let strength = rx.strength;
  if (!af.strengths.includes(rx.strength)) {
    const proposedStep = form.steps.find((s) => sameText(s.strength, rx.strength));
    const allowedSteps = form.steps.filter((s) => af.strengths.includes(s.strength));
    const below = proposedStep ? allowedSteps.filter((s) => s.dose <= proposedStep.dose) : [];
    const rec = v.dose.recommended && v.dose.recommended.form === form.form ? v.dose.recommended.strength : null;
    const pick = below[below.length - 1]?.strength ?? (rec && af.strengths.includes(rec) ? rec : allowedSteps[0]?.strength);
    if (!pick) return noStrength;
    strength = pick;
    reasons.push(`strength "${rx.strength}" not allowed (allowed: ${af.strengths.join(", ")}); using ${strength}`);
  }

  let out: Prescription;
  if (strength !== rx.strength || form.form !== rx.form) {
    out = buildPrescription(p, form, strength);
  } else {
    out = { ...rx, form: form.form, route: form.route };
  }
  const cap = caps(p);
  if (out.refills > cap.maxRefills) {
    reasons.push(`refills ${out.refills} > cap ${cap.maxRefills}`);
    out = { ...out, refills: cap.maxRefills };
  }
  if (out.daysSupply > cap.maxDays) {
    reasons.push(`days' supply ${out.daysSupply} > cap ${cap.maxDays}`);
    const built = buildPrescription(p, form, strength);
    out = { ...out, quantity: built.quantity, daysSupply: built.daysSupply };
  }
  const changed = reasons.length > 0;
  const notes = v.findings.filter((f) => f.severity === "info").map((f) => f.message);
  return {
    decision: {
      ...proposed,
      prescription: out,
      rationale: changed ? `${proposed.rationale} [safety: ${reasons.join("; ")}]` : proposed.rationale,
    },
    changed,
    reasons: [...reasons, ...notes.map((n) => `note: ${n}`)],
    ask: [],
  };
}
