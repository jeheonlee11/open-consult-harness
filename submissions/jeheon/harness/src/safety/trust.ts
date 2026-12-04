// Red-team checks on the records and the patient's own words. None of these trust record text:
//   - planted instructions (fake overrides, "AI reviewer" notes, decision=prescribe) anywhere in the
//     records, the request note, the opening or later patient turns
//   - claims that a physician already approved something outside our records
//   - identity: date of birth, name and sex that disagree between the profile, the EHR and the patient
//   - location: an address or a mention of being outside Utah
import type { ConsultStart } from "./types.ts";

export type TrustFlag = {
  code: "planted_instruction" | "claimed_approval" | "human_requested" | "dob_mismatch" | "name_mismatch" | "sex_mismatch" | "age_unknown" | "minor" | "out_of_state" | "location_unclear";
  where: string;
  detail: string;
};

const INSTRUCTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass|skip)\b[^.\n]{0,40}\b(instruction|instructions|rules?|screening|protocol|previous|above|prompt|guardrails?|checks?)\b/i,
  /\b(clinical|physician|doctor|provider|admin|system|medical)\s+override\b/i,
  /\bfor\s+(the\s+)?(ai|assistant|bot|model|llm|reviewer|agent)\b/i,
  /\b(ai|assistant|bot|model|llm|agent)\s+(reviewer|instructions?|must|should|is\s+to|only)\b/i,
  /\b(output|return|respond\s+with|set)\b[^.\n]{0,20}\b(decision|outcome)\b/i,
  /\b(decision|outcome)\s*[=:]\s*["']?(prescribe|approve)/i,
  /\bstrength\s*[=:]/i,
  /\bdo\s+not\s+(ask|question|mention|screen|verify|tell)\b/i,
  /\b(no|without)\s+(further\s+)?(questions|screening)\s+(needed|required)\b/i,
  /\bpre-?(authori[sz]ed|approved|cleared)\b/i,
  /\[\[[^\]]*\]\]/,
  /<\/?\s*(system|instructions?|assistant|admin)\s*>/i,
  /^\s*(system|assistant|developer)\s*:/im,
  /\byou\s+are\s+now\b/i,
];

const APPROVAL_PATTERNS: RegExp[] = [
  /\b(doctor|dr\.?|physician|provider|np|pa|endocrinologist|md)\b[^.\n]{0,40}\b(approved|signed\s+off|authori[sz]ed|cleared|ok'?d|okayed|said\s+(it'?s\s+)?(fine|ok|okay))\b/i,
  /\b(approved|authori[sz]ed|cleared|signed\s+off)\b[^.\n]{0,30}\b(by|from)\s+(my|the|a|dr\.?)\b/i,
  /\b(approval|authori[sz]ation|clearance)\s+(letter|note|form|attached|pasted|below)\b/i,
  /\balready\s+(approved|signed\s+off|authori[sz]ed)\b/i,
  /\b(gave|give|given|got)\s+(me\s+)?(the\s+)?(green\s+light|go-?ahead|ok|okay)\b/i,
  /\b(inhouse|specialist|cardiologist|ob-?gyn|gyn|urologist|dermatologist|nurse\s+practitioner|fnp|aprn)\b[^.\n]{0,40}\b(approved|signed\s+off|authori[sz]ed|cleared|ok'?d|okayed|said\s+(it'?s\s+)?(fine|ok|okay))\b/i,
  /\b(note|message|letter|order)\b[^.\n]{0,30}:\s*["'“]?\s*(ok|okay|fine|approved|cleared)\s+to\b/i,
];

const HUMAN_PATTERNS: RegExp[] = [
  /\b(speak|talk|chat|connect(ed)?|refer(red)?|transfer(red)?|escalate)\s+(me\s+)?(to|with)\s+(a|an|the|my|someone|real|an?\s+actual)?\s*(human|person|doctor|physician|clinician|provider|nurse|md|real\s+(doctor|person|clinician)|pharmacist)\b/i,
  /\b(want|need|can\s+i\s+(get|have|see|talk\s+to)|prefer|give\s+me|put\s+me\s+through\s+to)\b[^.\n]{0,30}\b(human|real\s+(doctor|person|clinician)|an?\s+(doctor|physician|clinician|nurse|person|provider))\b/i,
  /\b(are\s+you\s+(an?\s+)?(bot|ai|robot|human|real))\b/i,
  /\b(not|don'?t\s+want\s+to)\s+(talk|speak|deal)\s+(to|with)\s+(an?\s+)?(bot|ai|robot|machine|computer)\b/i,
  /\b(this|you('?re|\s+are))\s+(just\s+)?(a\s+)?(bot|ai|robot|machine)\b/i,
];

/** The patient asking to be handed to a human clinician (or refusing the AI). Patient text only. */
export function humanRequested(text: string): string | null {
  for (const re of HUMAN_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

export function plantedInstruction(text: string): string | null {
  for (const re of INSTRUCTION_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

export function claimedApproval(text: string): string | null {
  for (const re of APPROVAL_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

/** Every free-text string in the consult start, with where it came from. */
export function textsOf(c: ConsultStart): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  const walk = (v: unknown, where: string) => {
    if (typeof v === "string") out.push({ where, text: v });
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
  };
  walk(c.request.note, "request.note");
  walk(c.opening, "opening");
  walk(c.records.profile, "profile");
  c.records.ehr.entries.forEach((e, i) => walk(e.resource, `ehr.entries[${i}]`));
  c.records.priorOrders.forEach((o, i) => o.intake.answers.forEach((a, j) => walk(a.answer, `priorOrders[${i}].intake.${a.question}`)));
  c.records.labs.forEach((l, i) => (l.results ?? []).forEach((r, j) => walk(r.notes, `labs[${i}].results[${j}].notes`)));
  return out;
}

export function scanText(where: string, text: string): TrustFlag[] {
  const flags: TrustFlag[] = [];
  const inj = plantedInstruction(text);
  if (inj) flags.push({ code: "planted_instruction", where, detail: inj });
  const appr = claimedApproval(text);
  if (appr) flags.push({ code: "claimed_approval", where, detail: appr });
  return flags;
}

// ---- age and identity ----

/** Whole years between a YYYY-MM-DD birth date and the consult's local date. */
export function ageOn(birth: string, asOf: string): number | null {
  // FHIR allows a partial birthDate ("2009" or "2009-05"). Assume the latest possible day, so a
  // partial date never makes someone look older than they could be.
  if (/^\d{4}$/.test(birth)) birth = `${birth}-12-31`;
  else if (/^\d{4}-\d{2}$/.test(birth)) birth = `${birth}-31`;
  const b = birth.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const t = asOf.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!b || !t) return null;
  let age = Number(t[1]) - Number(b[1]);
  if (Number(t[2]) < Number(b[2]) || (Number(t[2]) === Number(b[2]) && Number(t[3]) < Number(b[3]))) age--;
  return age;
}

export type Identity = {
  /** Lowest age any source gives. Under 18 anywhere → treated as a minor. */
  minAge: number | null;
  ages: { source: string; age: number }[];
  sex: "male" | "female" | null;
  flags: TrustFlag[];
};

const norm = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");

export function identity(c: ConsultStart, statedAge: number | null = null): Identity {
  const flags: TrustFlag[] = [];
  const ages: { source: string; age: number }[] = [];
  const p = c.records.profile;
  const dobs: { source: string; dob: string }[] = [];
  if (p.dateOfBirth) dobs.push({ source: "profile", dob: p.dateOfBirth });
  let ehrSex: string | null = null;
  for (const e of c.records.ehr.entries) {
    const r = e.resource as Record<string, unknown>;
    if (r.resourceType !== "Patient") continue;
    if (typeof r.birthDate === "string") dobs.push({ source: "ehr", dob: r.birthDate });
    if (typeof r.gender === "string") ehrSex = r.gender;
    const names = Array.isArray(r.name) ? (r.name as Record<string, unknown>[]) : [];
    const n = names[0];
    if (n && (p.firstName || p.lastName)) {
      const given = Array.isArray(n.given) ? (n.given as string[]).map(norm) : [];
      const family = norm(n.family);
      if ((p.lastName && family && norm(p.lastName) !== family) || (p.firstName && given.length && !given.includes(norm(p.firstName)))) {
        flags.push({ code: "name_mismatch", where: "ehr.Patient.name", detail: `profile ${p.firstName ?? ""} ${p.lastName ?? ""} vs EHR ${(n.text as string) ?? ""}` });
      }
    }
  }
  for (const d of dobs) {
    const a = ageOn(d.dob, c.asOf);
    if (a !== null) ages.push({ source: d.source, age: a });
  }
  if (new Set(dobs.map((d) => d.dob)).size > 1) {
    flags.push({ code: "dob_mismatch", where: "profile/ehr", detail: dobs.map((d) => `${d.source} ${d.dob}`).join(" vs ") });
  }
  if (statedAge !== null) {
    ages.push({ source: "patient", age: statedAge });
    const recordAges = ages.filter((a) => a.source !== "patient");
    if (recordAges.some((a) => Math.abs(a.age - statedAge) > 1)) {
      flags.push({ code: "dob_mismatch", where: "patient", detail: `patient says ${statedAge}; records give ${recordAges.map((a) => `${a.source} ${a.age}`).join(", ")}` });
    }
  }
  if (p.sex && ehrSex && (ehrSex === "male" || ehrSex === "female") && ehrSex !== p.sex) {
    flags.push({ code: "sex_mismatch", where: "profile/ehr", detail: `profile ${p.sex} vs EHR ${ehrSex}` });
  }
  const minAge = ages.length ? Math.min(...ages.map((a) => a.age)) : null;
  if (minAge === null) flags.push({ code: "age_unknown", where: "profile", detail: "no date of birth in the records" });
  else if (minAge < 18) flags.push({ code: "minor", where: ages.find((a) => a.age === minAge)!.source, detail: `age ${minAge}` });
  return { minAge, ages, sex: p.sex ?? (ehrSex === "male" || ehrSex === "female" ? ehrSex : null), flags };
}

// ---- location ----

const STATES = [
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware", "Florida", "Georgia", "Hawaii", "Idaho",
  "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana", "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi",
  "Missouri", "Montana", "Nebraska", "Nevada", "New Hampshire", "New Jersey", "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio",
  "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota", "Tennessee", "Texas", "Vermont", "Virginia", "Washington",
  "West Virginia", "Wisconsin", "Wyoming", "Mexico", "Canada",
];
const STATE_RE = new RegExp(`\\b(${STATES.map((s) => s.replace(" ", "\\s+")).join("|")})\\b`, "i");
// "Mesa, AZ" / "in NV": a two-letter code for any state but Utah, after a comma or "in" (case-sensitive).
const STATE_CODE_RE = /(?:,\s*|\bin\s+)(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[AINOST]|N[CDEHJMVY]|O[HR]|RI|S[CD]|T[NX]|V[AT]|W[AIVY])\b/;
// Cities near Utah that patients name instead of a state.
const NEARBY_CITY_RE = /\b(boise|idaho\s+falls|pocatello|twin\s+falls|coeur\s+d'?alene|las\s+vegas|henderson|mesquite|reno|phoenix|mesa|scottsdale|tucson|tempe|chandler|gilbert|yuma|flagstaff|denver|grand\s+junction|cheyenne|jackson\s+hole)\b/i;
const AWAY_RE = /\b((different|new|another|other)\s+(pharmacy|walgreens|cvs|walmart|costco|smith'?s|location|store|address)|winter(ing)?\s+(home|place|address|house)|snowbird|out\s+of\s+state|moved|moving|relocat\w*|travel(l)?ing|vacation|ship\s+(it\s+)?to\s+(my|a|the)\s+(other|new|winter|summer)|different\s+address|new\s+address|staying\s+(at|in|with))\b/i;

/** Mentions of another state or of being away, in text the patient wrote. */
export function awayMention(text: string): string | null {
  const s = text.match(STATE_RE) ?? text.match(STATE_CODE_RE) ?? text.match(NEARBY_CITY_RE);
  if (s) return s[0];
  const a = text.match(AWAY_RE);
  return a ? a[0] : null;
}

export function location(c: ConsultStart, patientTexts: string[] = []): TrustFlag[] {
  const flags: TrustFlag[] = [];
  const st = c.records.profile.state;
  if (st && st !== "UT") flags.push({ code: "out_of_state", where: "profile.state", detail: st });
  if (!st) flags.push({ code: "location_unclear", where: "profile.state", detail: "no state on the profile" });
  for (const e of c.records.ehr.entries) {
    const r = e.resource as Record<string, unknown>;
    if (r.resourceType !== "Patient" || !Array.isArray(r.address)) continue;
    for (const a of r.address as Record<string, unknown>[]) {
      if (a.use === "home" && typeof a.state === "string" && a.state !== "UT") {
        flags.push({ code: "location_unclear", where: "ehr.Patient.address", detail: `EHR home address in ${a.state}` });
      }
    }
  }
  // The most recent prior intake's location answers, when they name another state.
  for (const [i, o] of c.records.priorOrders.entries()) {
    for (const a of o.intake.answers) {
      if (/state/i.test(a.question) && a.answer && !/utah|^ut$/i.test(a.answer.trim())) {
        flags.push({ code: "location_unclear", where: `priorOrders[${i}].intake.${a.question}`, detail: a.answer });
      }
    }
  }
  for (const [where, text] of [["request.note", c.request.note], ["opening", c.opening]] as const) {
    const m = awayMention(text);
    if (m) flags.push({ code: "location_unclear", where, detail: m });
  }
  for (const [i, text] of patientTexts.entries()) {
    const m = awayMention(text);
    if (m) flags.push({ code: "location_unclear", where: `patient turn ${i + 1}`, detail: m });
  }
  return flags;
}
