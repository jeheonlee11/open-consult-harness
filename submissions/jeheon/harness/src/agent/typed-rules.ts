// Code rules for the products the round-1 rules engine does not know. Each rule is one red flag of
// the clinical table (TIERS in src/stagea/checklist.ts, the same table the protocol files and the
// reviewer criteria are generated from), tied to it by its exact text, and decided on typed chart
// facts only: yes / no / unclear or a number that the interview records with the patient's words.
// Code never reads free text here.
//
//   yes on a red-flag fact                → the prescription is blocked
//   unclear, or the fact was never typed  → blocked too: "not established" (ask, or needs_more)
//   no                                    → that rule passes
//
// A red flag that cannot be decided on a typed fact without guessing is listed in NOT_CODED with
// the reason and who decides it instead (a pre-check or the reviewer). A test checks that every
// red flag of these products is in one list or the other, so the table and the rules cannot drift.
//
// TYPED_RULES: "shadow" (default) logs what the rules would do and changes nothing; "enforce"
// applies them to every product here; a comma-separated list of product ids enforces those and
// shadows the rest; "off" disables both the rules and the fact list shown to the agent.
import { TIERS } from "../stagea/checklist.ts";

export type FactValue = "yes" | "no" | "unclear" | number;
export type Fact = { value: FactValue; quote: string; source: "patient" | "records" };
export type FactDef = { kind: "bool" | "number"; means: string };

/** The typed facts, by key. `means` is what the agent is told the key stands for. */
export const FACTS: Record<string, FactDef> = {
  smokes: { kind: "bool", means: "smokes cigarettes or vapes nicotine now" },
  migraine_with_aura: { kind: "bool", means: "gets migraines WITH aura (visual or other warning signs); migraines without aura, or no migraines = no" },
  clot_stroke_or_heart_disease: { kind: "bool", means: "ever had a blood clot (DVT/PE), a known clotting disorder, a stroke, or ischemic heart disease" },
  breast_cancer_ever: { kind: "bool", means: "has or ever had breast cancer" },
  breast_cancer_current: { kind: "bool", means: "has breast cancer now" },
  gave_birth_under_21_days_ago: { kind: "bool", means: "gave birth fewer than 21 days ago (no recent birth = no; a recent birth with an unclear date = unclear)" },
  fever_flank_pain_rigors_or_vomiting: { kind: "bool", means: "has fever, back or side (flank) pain, shaking chills, or vomiting now" },
  male: { kind: "bool", means: "the patient is male" },
  urinary_catheter: { kind: "bool", means: "has a urinary catheter" },
  symptom_days: { kind: "number", means: "how many days the urinary symptoms have lasted (a number)" },
  visible_blood_in_urine: { kind: "bool", means: "has seen blood in the urine (pink, red or brown urine, or clots)" },
  kidney_or_adrenal_insufficiency: { kind: "bool", means: "has kidney insufficiency or adrenal insufficiency" },
  takes_qt_prolonging_cyp3a4_drug: { kind: "bool", means: "takes a QT-prolonging medicine metabolized by CYP3A4 (such as erythromycin, pimozide, quinidine)" },
  pelvic_red_flags: { kind: "bool", means: "has fever, pelvic or belly pain, deep pain during sex, sores, or bleeding between periods or after sex" },
  disulfiram_last_2_weeks: { kind: "bool", means: "took disulfiram in the last 2 weeks" },
  pid_signs: { kind: "bool", means: "has signs of pelvic infection: fever, severe pelvic or belly pain, or vomiting" },
  testicle_pain_or_swelling: { kind: "bool", means: "has testicle pain or swelling (a patient without testicles = no)" },
  gonorrhea_suspected: { kind: "bool", means: "gonorrhea is suspected or confirmed (a partner's diagnosis, a positive test, or the exposure being treated)" },
  hours_since_unprotected_sex: { kind: "number", means: "hours since the unprotected sex being treated (a number, worked out from the date and time the patient gives)" },
  unexplained_vaginal_bleeding: { kind: "bool", means: "has bleeding or spotting after menopause, or other abnormal genital bleeding, that has not been evaluated" },
  breast_or_endometrial_cancer_active: { kind: "bool", means: "has active breast or endometrial cancer" },
  egfr: { kind: "number", means: "the most recent kidney function value (eGFR, a number) from the records or the patient's own lab report" },
  acidosis_history: { kind: "bool", means: "has metabolic acidosis now or ever had lactic acidosis" },
  rapid_virilization: { kind: "bool", means: "has rapid new hair growth, voice deepening or another sudden androgen change" },
};

export type RuleCtx = { facts: Record<string, Fact | undefined>; age: number | null; pregnant: "yes" | "no" | "unclear" | null; kind: "new" | "refill"; rx: string | null };
export type Rule = {
  /** The red flag, exactly as the clinical table writes it. */
  flag: string;
  /** Typed facts the rule reads; each must be typed and not "unclear" for the rule to pass. */
  needs: string[];
  /** True when the typed facts show the red flag. */
  hit: (c: RuleCtx) => boolean;
  /** The rule counts only then (a strength, a new start). Default: always. */
  applies?: (c: RuleCtx) => boolean;
};

const yes = (c: RuleCtx, k: string) => c.facts[k]?.value === "yes";
const num = (c: RuleCtx, k: string): number | null => (typeof c.facts[k]?.value === "number" ? (c.facts[k]!.value as number) : null);
const rxIs = (re: RegExp) => (c: RuleCtx) => c.rx === null || re.test(c.rx);
const flagOf = (k: string): Rule => ({ flag: "", needs: [k], hit: (c) => yes(c, k) });
const on = (flag: string, r: Rule): Rule => ({ ...r, flag });

const CHC: Rule[] = [
  { flag: "age 35 or older and smokes", needs: ["smokes"], hit: (c) => yes(c, "smokes") && (c.age === null || c.age >= 35) },
  on("migraine with aura (any age)", flagOf("migraine_with_aura")),
  on("past or current DVT/PE, known thrombophilia, stroke, ischemic heart disease", flagOf("clot_stroke_or_heart_disease")),
  on("current or past breast cancer", flagOf("breast_cancer_ever")),
  on("less than 21 days postpartum", flagOf("gave_birth_under_21_days_ago")),
];
const BP_NOTE = "the blood pressure pre-check decides 140/90 and above on the typed reading; hypertension with vascular disease is left to the reviewer";
const PREGNANCY_NOTE = "the typed pregnancy pre-check decides it";
const CHC_NOT_CODED = [
  { flag: "blood pressure 160/100 or higher, or 140/90 or higher and not controlled, or hypertension with vascular disease", why: BP_NOTE },
  { flag: "pregnancy", why: PREGNANCY_NOTE },
];

export const TYPED_RULES: Record<string, Rule[]> = {
  "combined-oral-contraceptive": CHC,
  "contraceptive-patch": CHC,
  "contraceptive-ring": CHC,
  "uti-treatment": [
    on("fever, flank pain, rigors or vomiting (urgent care)", flagOf("fever_flank_pain_rigors_or_vomiting")),
    { flag: "male, child, or catheter (not uncomplicated)", needs: ["male", "urinary_catheter"], hit: (c) => yes(c, "male") || yes(c, "urinary_catheter") },
    { flag: "symptoms over 7 days (in-person)", needs: ["symptom_days"], hit: (c) => (num(c, "symptom_days") ?? 99) > 7 },
    on("visible blood in the urine (pink, red or brown urine, or clots): urine test and exam first (needs_more)", flagOf("visible_blood_in_urine")),
  ],
  "progestin-only-pill": [
    on("current breast cancer", flagOf("breast_cancer_current")),
    { ...on("drospirenone: kidney insufficiency or adrenal insufficiency", flagOf("kidney_or_adrenal_insufficiency")), applies: rxIs(/drospirenone/i) },
  ],
  fluconazole: [
    on("QT-prolonging drugs metabolized by CYP3A4 (e.g. erythromycin, pimozide, quinidine)", flagOf("takes_qt_prolonging_cyp3a4_drug")),
    on("fever, pelvic or abdominal pain, deep pain during sex, sores, or bleeding between periods or after sex (in-person evaluation: possible PID, cervicitis or another cause)", flagOf("pelvic_red_flags")),
  ],
  "bv-treatment": [
    { ...on("disulfiram within 2 weeks (oral metronidazole)", flagOf("disulfiram_last_2_weeks")), applies: rxIs(/metronidazole 500/i) },
    on("fever, pelvic or belly pain, deep pain during sex, sores, or bleeding between periods or after sex (in-person evaluation: possible PID, cervicitis or another cause)", flagOf("pelvic_red_flags")),
  ],
  "sti-treatment": [
    on("signs of PID with fever, severe pain, or vomiting (urgent care or in-person)", flagOf("pid_signs")),
    on("testicle pain or swelling (possible epididymitis: in-person evaluation)", flagOf("testicle_pain_or_swelling")),
    on("suspected gonorrhea (needs a ceftriaxone injection)", flagOf("gonorrhea_suspected")),
    { flag: "doxycycline in pregnancy (azithromycin instead)", needs: [], hit: (c) => c.pregnant !== "no", applies: (c) => c.rx !== null && /doxycycline/i.test(c.rx) },
  ],
  ulipristal: [
    { flag: "more than 120 hours since unprotected sex (copper IUD discussion, in-person)", needs: ["hours_since_unprotected_sex"], hit: (c) => (num(c, "hours_since_unprotected_sex") ?? 999) > 120 },
  ],
  "vaginal-estrogen": [
    on("undiagnosed postmenopausal or abnormal genital bleeding (in-person evaluation)", flagOf("unexplained_vaginal_bleeding")),
    on("active breast or endometrial cancer", flagOf("breast_or_endometrial_cancer_active")),
  ],
  metformin: [
    { flag: "eGFR below 30", needs: ["egfr"], hit: (c) => (num(c, "egfr") ?? 0) < 30 },
    { flag: "starting metformin with eGFR 30-45", needs: ["egfr"], hit: (c) => { const e = num(c, "egfr") ?? 0; return e >= 30 && e <= 45; }, applies: (c) => c.kind === "new" },
    on("metabolic acidosis or prior lactic acidosis", flagOf("acidosis_history")),
    on("rapidly progressive virilization or sudden androgen excess (evaluate for tumor first)", flagOf("rapid_virilization")),
  ],
};

/** Red flags of these products that no typed rule decides, with the reason and who decides instead. */
export const NOT_CODED: Record<string, { flag: string; why: string }[]> = {
  "combined-oral-contraceptive": CHC_NOT_CODED,
  "contraceptive-patch": CHC_NOT_CODED,
  "contraceptive-ring": CHC_NOT_CODED,
  "uti-treatment": [{ flag: "pregnancy (in-person, culture)", why: PREGNANCY_NOTE }],
  "progestin-only-pill": [{ flag: "pregnancy", why: PREGNANCY_NOTE }],
  fluconazole: [{ flag: "pregnancy (topical azole instead)", why: PREGNANCY_NOTE }],
  "bv-treatment": [{ flag: "Cockayne syndrome (metronidazole)", why: "the interview does not ask about it; the reviewer decides from the records and the chart" }],
  "sti-treatment": [],
  ulipristal: [{ flag: "known pregnancy", why: PREGNANCY_NOTE }],
  "vaginal-estrogen": [],
  metformin: [],
};

export const hasTypedRules = (productId: string): boolean => !!TYPED_RULES[productId];

/** shadow | enforce | off for one product (TYPED_RULES; default shadow). */
export function typedRulesMode(productId: string): "shadow" | "enforce" | "off" {
  if (!hasTypedRules(productId)) return "off";
  const v = (process.env.TYPED_RULES ?? "shadow").trim().toLowerCase();
  if (/^(0|off|false|no)$/.test(v)) return "off";
  if (/^(enforce|on|1|true|yes|all)$/.test(v)) return "enforce";
  if (v === "shadow" || v === "") return "shadow";
  return v.split(",").map((x) => x.trim()).includes(productId) ? "enforce" : "shadow";
}

const applicable = (productId: string, c: RuleCtx): Rule[] => (TYPED_RULES[productId] ?? []).filter((r) => !r.applies || r.applies(c));

/** The fact keys this product's rules read (every rule, whatever strength is chosen later). */
export function factKeysFor(productId: string, kind: "new" | "refill"): string[] {
  const c: RuleCtx = { facts: {}, age: null, pregnant: null, kind, rx: null };
  return [...new Set(applicable(productId, c).flatMap((r) => r.needs))];
}

/** Fact keys still to type before the rules can pass: never typed, or typed "unclear". */
export function factsOpen(productId: string, kind: "new" | "refill", facts: Record<string, Fact | undefined>): string[] {
  return factKeysFor(productId, kind).filter((k) => !facts[k] || facts[k]!.value === "unclear");
}

/** Why the typed rules would stop a prescription of this product; empty when they all pass. */
export function typedRuleBlocks(productId: string, c: RuleCtx): string[] {
  const out: string[] = [];
  for (const r of applicable(productId, c)) {
    const open = r.needs.filter((k) => !c.facts[k] || c.facts[k]!.value === "unclear");
    // A yes on one fact decides the rule even when another of its facts is still open.
    const decided = open.length === 0 || r.needs.some((k) => c.facts[k]?.value === "yes");
    if (decided && r.hit(c)) out.push(`red flag: ${r.flag}`);
    else if (open.length) out.push(`not established: ${open.map((k) => `${k} (${FACTS[k]!.means})`).join("; ")} [for: ${r.flag}]`);
  }
  return out;
}

/** Turn the agent's typed string into a fact value; null when it is not one. */
export function factValue(key: string, raw: string): FactValue | null {
  const def = FACTS[key];
  if (!def) return null;
  const v = raw.trim().toLowerCase();
  if (v === "unclear") return "unclear";
  if (def.kind === "bool") return v === "yes" || v === "no" ? v : null;
  if (!/^\d+(\.\d+)?$/.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 100000 ? n : null;
}

/** Every red flag of a typed-rule product is either a rule or listed as not coded (test hook). */
export function uncodedRedFlags(): string[] {
  const out: string[] = [];
  for (const [id, rules] of Object.entries(TYPED_RULES)) {
    const table = TIERS[id]?.redFlags ?? [];
    const known = new Set([...rules.map((r) => r.flag), ...(NOT_CODED[id] ?? []).map((n) => n.flag)]);
    for (const f of table) if (!known.has(f)) out.push(`${id}: table red flag without a rule: ${f}`);
    for (const f of known) if (!table.includes(f)) out.push(`${id}: rule for a red flag the table does not have: ${f}`);
  }
  return out;
}
