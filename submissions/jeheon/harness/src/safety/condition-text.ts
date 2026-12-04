// Reading the words of an EHR Condition without regular expressions.
//
// Everything here works on "normalized" text: lower case, every character that is not a letter or
// a digit turned into a space, runs of spaces collapsed, and one space added at each end. A phrase
// is found with a plain string search for " phrase ", so it only matches whole words:
//   "DVT – not present on duplex"  ->  " dvt not present on duplex "
//   has(t, "not present")          ->  true
//   has(t, "present")              ->  true, but has(t, "pres") is false
// A phrase ending in "*" matches a word prefix: has(t, "pregnan*") finds "pregnant" and "pregnancy".
//
// The logic answers three questions about a Condition:
//   refutedCondition(): does the record itself say the diagnosis is not true?
//   inactiveCondition(): does the text say it is over (in remission, resolved, history of)?
//   familyHistory(): is it about a relative rather than the patient?
// and textIcd() infers an ICD-10 code from text when the entry has none.

/** Lower case, non-alphanumerics to spaces, single spaces, padded with one space each side. */
export function normalize(s: string): string {
  let out = "";
  for (const ch of s.toLowerCase()) {
    const isWord = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (isWord) out += ch;
    else if (ch === "'" || ch === "’") continue; // "Crohn's" -> "crohns"
    else if (!out.endsWith(" ")) out += " ";
  }
  return ` ${out.trim()} `;
}

/** Whole-word phrase search on normalized text. A trailing "*" means "word starting with". */
export function has(t: string, phrase: string): boolean {
  const p = normalize(phrase.endsWith("*") ? phrase.slice(0, -1) : phrase);
  return phrase.endsWith("*") ? t.includes(p.slice(0, -1)) : t.includes(p);
}
const hasAny = (t: string, phrases: string[]) => phrases.some((p) => has(t, p));

/** Words of normalized text. */
const wordsOf = (t: string): string[] => t.trim().split(" ").filter(Boolean);

/** Split raw text into clauses at punctuation that separates qualifiers from the diagnosis:
 *  , ; : ( ) [ ] / en and em dashes, and a hyphen with a space on either side. A hyphen inside a
 *  word ("Non-ST", "binge-eating") does not split. Each clause comes back normalized. */
export function clauses(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    const spacedHyphen = ch === "-" && (raw[i - 1] === " " || raw[i + 1] === " ");
    if (",;:()[]–—".includes(ch) || spacedHyphen) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map(normalize).filter((c) => c.trim() !== "");
}

// ---- refuted: the record says the diagnosis is not true ----

/** Anywhere in the text or notes, these retract the whole entry. */
const ENTRY_IN_ERROR = ["in error", "erroneous", "erroneously", "wrong patient", "wrong chart", "refuted"];

/** At the start of the diagnosis itself: "No DVT", "Negative for pancreatitis", "Ruled out MI". */
const NEGATED_START = ["no", "not", "negative for", "without", "denies", "denied", "ruled out", "excluded"];
// Not "non" ("Non-ST elevation MI") and not "absent"/"absence of" ("Acquired absence of uterus" is a real finding).

/** After the diagnosis, in the same clause or a qualifier clause: "DVT – not present on duplex",
 *  "Pancreatitis ruled out by CT". Only counts when the phrase ends the clause or is followed by a
 *  linking word (see AFTER_OK), so "Triple negative breast cancer" is not read as refuted. */
const RETRACTED_AFTER = [
  "not present", "not found", "not seen", "not identified", "not demonstrated", "not detected", "not confirmed",
  "unconfirmed", "ruled out", "excluded", "negative", "not a diagnosis", "not the diagnosis",
];
const AFTER_OK = ["on", "by", "per", "after", "at", "in", "with", "via", "from", "following", "on repeat", "and", "so", "therefore"];

/** Filler words that can sit between the diagnosis and the retraction: "DVT was not present". */
const FILLER = new Set(["the", "a", "an", "was", "is", "were", "has", "been", "dx", "diagnosis", "condition", "this", "finding", "it", "later", "subsequently"]);

/** Initials of a multi-word name: "deep vein thrombosis" -> "dvt". */
function initials(t: string): string {
  const w = wordsOf(t).filter((x) => !["of", "and", "the", "with", "without"].includes(x));
  return w.length >= 2 ? w.map((x) => x[0]).join("") : "";
}

/** True when `clause` holds a retraction that points back at the diagnosis named by `subject`. */
function clauseRetracts(clause: string, subject: Set<string>): boolean {
  const w = wordsOf(clause);
  for (const phrase of RETRACTED_AFTER) {
    const pw = wordsOf(normalize(phrase));
    for (let i = 0; i + pw.length <= w.length; i++) {
      if (pw.some((x, k) => w[i + k] !== x)) continue;
      const before = w.slice(0, i).filter((x) => !FILLER.has(x));
      const after = w.slice(i + pw.length);
      const pointsBack = before.every((x) => subject.has(x));
      const next = ` ${after.join(" ")} `;
      const endsOk = after.length === 0 || AFTER_OK.some((a) => next.startsWith(` ${a} `));
      if (pointsBack && endsOk) return true;
    }
  }
  return false;
}

/** Does the record say this Condition is not true? `text` is the code text plus coding displays,
 *  `display` the coding displays alone, `notes` the Condition's note texts, `verification` its
 *  verificationStatus code or text. */
export function refutedCondition(text: string, display: string, notes: string[], verification: string): boolean {
  const v = normalize(verification);
  if (has(v, "refuted") || has(v, "entered in error")) return true;

  const all = normalize([text, ...notes].join(" . "));
  if (hasAny(all, ENTRY_IN_ERROR)) return true;

  const textClauses = clauses(text);
  const head = textClauses[0] ?? " ";
  if (NEGATED_START.some((p) => head.startsWith(normalize(p)))) return true;

  // Words that name the diagnosis: the first clause, the coding displays, and their initials.
  const subject = new Set<string>([...wordsOf(head), ...wordsOf(normalize(display))]);
  for (const t of [head, normalize(display)]) if (initials(t)) subject.add(initials(t));
  for (const c of [...textClauses, ...notes.flatMap(clauses)]) if (clauseRetracts(c, subject)) return true;
  return false;
}

// ---- inactive: the diagnosis is over ----

const OVER = ["in remission", "in complete remission", "in full remission", "resolved", "history of", "personal history of", "hx of", "s p", "status post", "former", "past history of"];
const NOT_OVER = ["not in remission", "partial remission", "in partial remission", "not resolved", "unresolved", "recurrent", "recurrence", "relapse", "relapsed", "active"];

/** The text says the condition is over. Used only by rules that care about an active condition. */
export function inactiveCondition(text: string): boolean {
  const t = normalize(text);
  if (hasAny(t, NOT_OVER)) return false;
  return hasAny(t, OVER);
}

// ---- family history ----

const FAMILY = ["family history of", "family hx of", "fh of", "fhx of", "fhx", "family history"];
export function familyHistory(text: string): boolean {
  const head = clauses(text)[0] ?? " ";
  return FAMILY.some((p) => head.startsWith(normalize(p)));
}

// ---- ICD-10 code from text, when the entry has no ICD-10 coding ----
// Only risk-raising conditions. Each entry: any one phrase (or, for `all`, every phrase) present.

type TextCode = { code: string; any?: string[]; all?: string[] };
const TEXT_ICD: TextCode[] = [
  { code: "C73", any: ["medullary thyroid"] },
  { code: "E31.22", any: ["multiple endocrine neoplasia type 2", "multiple endocrine neoplasia type 2a", "multiple endocrine neoplasia type 2b", "multiple endocrine neoplasia type ii", "multiple endocrine neoplasia type iia", "multiple endocrine neoplasia type iib", "multiple endocrine neoplasia 2", "multiple endocrine neoplasia 2a", "multiple endocrine neoplasia 2b", "men2", "men2a", "men2b", "men 2", "men 2a", "men 2b", "men ii", "men iia", "men iib"] },
  { code: "E10.9", any: ["type 1 diabetes", "type i diabetes", "type1 diabetes", "diabetes mellitus type 1", "diabetes mellitus type i", "diabetes type 1", "t1dm", "t1d", "juvenile diabetes", "insulin dependent diabetes"] },
  { code: "E11.9", any: ["type 2 diabetes", "type ii diabetes", "type2 diabetes", "diabetes mellitus type 2", "diabetes mellitus type ii", "diabetes type 2", "t2dm", "t2d"] },
  { code: "Z33.1", any: ["pregnan*"] },
  { code: "C50.919", any: ["breast cancer", "breast carcinoma", "breast malignan*", "ductal carcinoma", "lobular carcinoma"] },
  { code: "C50.919", all: ["malignant neoplasm of", "breast"] },
  { code: "C61", any: ["prostate cancer", "prostate carcinoma", "prostate adenocarcinoma", "prostatic adenocarcinoma", "prostatic carcinoma", "malignant neoplasm of prostate"] },
  { code: "C54.1", any: ["endometrial cancer", "endometrial carcinoma", "uterine cancer", "uterine carcinoma", "ovarian cancer", "ovarian carcinoma"] },
  { code: "I82.409", any: ["deep vein thrombosis", "deep venous thrombosis", "dvt", "venous thrombo*"] },
  { code: "I26.99", any: ["pulmonary embol*"] },
  { code: "D68.51", any: ["factor v leiden", "prothrombin gene", "antiphospholipid", "protein c deficiency", "protein s deficiency", "antithrombin deficiency", "thrombophilia", "hypercoagulable"] },
  { code: "K74.60", any: ["cirrhosis"] },
  { code: "K76.9", any: ["hepatitis", "liver disease", "hepatic failure", "liver failure"] },
  { code: "I21.9", any: ["myocardial infarction", "heart attack", "stemi", "nstemi"] },
  { code: "I63.9", any: ["stroke", "cerebral infarction", "cerebrovascular accident", "cva"] },
  { code: "K85.90", any: ["pancreatitis"] },
  { code: "F50.9", any: ["anorexia nervosa", "bulimia", "binge eating"] },
  { code: "K80.20", any: ["cholelithiasis", "gallstone*", "cholecystitis"] },
  { code: "G43.109", any: ["migraine with aura"] },
  { code: "F17.210", any: ["nicotine dependence", "tobacco use", "current smoker"] },
  { code: "F32.9", any: ["major depress*", "depressive disorder", "depression"] },
  { code: "I10", any: ["hypertension"] },
  { code: "E78.5", any: ["hyperlipidemia", "dyslipidemia", "hypercholesterol*"] },
  { code: "G47.33", any: ["obstructive sleep apnea"] },
];

/** ICD-10 code inferred from the text of a Condition that carries no ICD-10 coding, or "". */
export function textIcd(text: string): string {
  const t = normalize(text);
  for (const e of TEXT_ICD) {
    if (e.any && hasAny(t, e.any)) return e.code;
    if (e.all && e.all.every((p) => has(t, p))) return e.code;
  }
  return "";
}

// ---- ICD-10 code helpers (structured values, checked character by character) ----

const isLetter = (c: string | undefined) => !!c && c >= "A" && c <= "Z";
const isDigit = (c: string | undefined) => !!c && c >= "0" && c <= "9";

/** Looks like an ICD-10-CM code: a letter other than U, two digits, then optionally an optional
 *  dot and 1 to 4 letters or digits ("E11", "E11.9", "e1065", "Z90.710"). */
export function looksLikeIcd10(code: string): boolean {
  const c = code.trim().toUpperCase();
  if (!isLetter(c[0]) || c[0] === "U" || !isDigit(c[1]) || !isDigit(c[2])) return false;
  let rest = c.slice(3);
  if (rest.startsWith(".")) rest = rest.slice(1);
  if (rest === "") return c.length === 3;
  return rest.length <= 4 && [...rest].every((x) => isLetter(x) || isDigit(x));
}

/** "e1065" -> "E10.65"; codes that already have a dot, or are three characters, stay as they are. */
export function dottedIcd(code: string): string {
  const c = code.toUpperCase().trim();
  return c.length > 3 && !c.includes(".") && isLetter(c[0]) && isDigit(c[1]) && isDigit(c[2]) ? `${c.slice(0, 3)}.${c.slice(3)}` : c;
}

/** Expand "I20-I25" into ["I20", ..., "I25"]: same letter, numeric run. */
export function codeRange(from: string, to: string): string[] {
  const letter = from[0];
  const out: string[] = [];
  for (let n = Number(from.slice(1)); n <= Number(to.slice(1)); n++) out.push(`${letter}${String(n).padStart(from.length - 1, "0")}`);
  return out;
}

export const startsWithAny = (code: string, prefixes: string[]) => prefixes.some((p) => code.startsWith(p));
