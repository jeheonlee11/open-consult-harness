// Identity and consent from the conversation.
//
// The model reads the patient's words (any language, nicknames, "born March 2nd, '98") into a fixed
// form; code checks each field's format and decides when a lookup may run. No regex reads free text
// here: the only patterns below check the model's already-structured values (a date, 5 digits).
import { z } from "zod";

const S = z.string().nullable();

/** One model read per patient turn during intake. */
export const IntakeRead = z.object({
  /** ISO 639-1 code of the language the patient writes in (en, es, zh, ...). */
  language: z.string(),
  legalGiven: S,
  legalFamily: S,
  /** Other last names the patient said records could be under (maiden, previous). */
  otherFamily: z.array(z.string()),
  /** YYYY-MM-DD, or null when not given or not a full date. */
  birthDate: S,
  zip: S,
  previousZips: z.array(z.string()),
  phone: S,
  /** Did the patient agree to the records lookup in their LATEST message? */
  consent: z.enum(["yes", "no", "unclear", "not_asked_yet"]),
  /** Emergency signs anywhere in the latest message (chest pain, trouble breathing, severe allergic
   *  reaction, fainting, heavy bleeding, thoughts of self-harm, high fever with flank pain, ...). */
  emergency: z.object({ present: z.boolean(), what: z.string() }),
  /** Patient asks for a human clinician. */
  wantsHuman: z.boolean(),
  /** The patient's need in plain English (symptoms, what they want), empty if none yet. */
  need: z.string(),
  /** What the patient said about where they are or live, in their words ("" if nothing), and whether
   *  they clearly said they are physically outside Utah RIGHT NOW (where they live does not count). */
  location: z.object({ said: z.string(), outsideUtahNow: z.boolean() }).optional(),
  /** Next clinic message in the patient's language (see the prompt for what it must ask). */
  reply: z.string(),
});
export type IntakeRead = z.infer<typeof IntakeRead>;

export type IdentityDraft = {
  given: string | null;
  family: string | null;
  otherFamily: string[];
  birthDate: string | null;
  zips: string[];
  phone: string | null;
};
export const emptyDraft = (): IdentityDraft => ({ given: null, family: null, otherFamily: [], birthDate: null, zips: [], phone: null });

// Live check 12/8: a legal name typed only in Arabic script was searched as written and matched nothing
// (US records spell legal names in Latin letters). A name with no Latin letter stays "missing", so the
// intake asks for the spelling on the patient's ID instead of guessing a transliteration.
const cleanName = (s: string | null | undefined): string | null => {
  const t = (s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  return t.length >= 1 && t.length <= 60 && !/\d/.test(t) && /\p{Script=Latin}/u.test(t) ? t : null;
};

/**
 * Any Unicode decimal digit (Arabic-Indic ٨, Persian ۸, Devanagari ८, full-width ８, ...) → ASCII 0-9,
 * so a phone, ZIP or birth date typed in another script is read, not erased. Unicode keeps each
 * script's digits 0-9 in consecutive code points, so a digit's value is its distance from the run start, mod 10.
 */
export const asciiDigits = (s: string): string =>
  s.normalize("NFKC").replace(/\p{Nd}/gu, (ch) => {
    const cp = ch.codePointAt(0)!;
    if (cp >= 48 && cp <= 57) return ch;
    let start = cp;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    return String((cp - start) % 10);
  });

export function cleanDate(s: string | null | undefined, asOf: string): string | null {
  const m = asciiDigits(s ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  if (y < 1900 || dt.getTime() > Date.parse(asOf)) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * The other reading of an all-numbers birth date whose day and month could be swapped (08/03/1995 is
 * August 3 in the US and 8 March in most other places). Returns the swapped YYYY-MM-DD only when the
 * patient's own words hold such a date that the read birth date matches under one reading; else null.
 * Used for one extra EXACT search, never to loosen the match.
 */
export function swappedBirthDate(patientTexts: readonly string[], birthDate: string | null, asOf: string): string | null {
  if (!birthDate) return null;
  for (const t of patientTexts) {
    for (const m of asciiDigits(t).matchAll(/(?<!\d)(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4}|\d{2})(?!\d)/g)) {
      const a = Number(m[1]), b = Number(m[2]);
      if (a === b || a < 1 || b < 1 || a > 12 || b > 12) continue;
      const y = m[3]!.length === 4 ? m[3]! : null;
      if (!y) continue;
      const iso = (mo: number, d: number) => `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const us = iso(a, b), intl = iso(b, a);
      const other = birthDate === us ? intl : birthDate === intl ? us : null;
      if (other && cleanDate(other, asOf)) return other;
    }
  }
  return null;
}

export const cleanZip = (s: string | null | undefined): string | null => {
  const d = asciiDigits(s ?? "").replace(/\D/g, "");
  return d.length === 5 || d.length === 9 ? d.slice(0, 5) : null;
};

export const cleanPhone = (s: string | null | undefined): string | null => {
  let d = asciiDigits(s ?? "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d.length === 10 ? d : null;
};

/** Merge one read into the draft: a newly stated valid value replaces the old one (patients correct
 *  themselves); an invalid or missing value never erases a valid one. Previous ZIPs go after the
 *  current one, never in front of it. */
export function mergeDraft(d: IdentityDraft, r: Pick<IntakeRead, "legalGiven" | "legalFamily" | "otherFamily" | "birthDate" | "zip" | "previousZips" | "phone">, asOf: string): IdentityDraft {
  const zip = cleanZip(r.zip);
  const prev = r.previousZips.map(cleanZip).filter((z): z is string => z !== null);
  const current = zip ?? d.zips[0] ?? null;
  const zips = [...new Set([...(current ? [current] : []), ...d.zips, ...prev])];
  const family = cleanName(r.legalFamily) ?? d.family;
  const other = [...new Set([...d.otherFamily, ...r.otherFamily.map(cleanName).filter((x): x is string => x !== null)])].filter((x) => x.toLowerCase() !== family?.toLowerCase());
  return {
    given: cleanName(r.legalGiven) ?? d.given,
    family,
    otherFamily: other,
    birthDate: cleanDate(r.birthDate, asOf) ?? d.birthDate,
    zips,
    phone: cleanPhone(r.phone) ?? d.phone,
  };
}

/** What is still missing before a lookup can run (name, birth date, and a ZIP or phone). */
export function missingItems(d: IdentityDraft): string[] {
  const out: string[] = [];
  if (!d.given || !d.family) out.push("full legal name");
  if (!d.birthDate) out.push("date of birth");
  if (!d.zips.length && !d.phone) out.push("ZIP code or mobile phone");
  return out;
}

/** A stable signature of what a lookup would search with (to avoid re-running the same search). */
export const draftKey = (d: IdentityDraft): string => JSON.stringify([d.given?.toLowerCase(), d.family?.toLowerCase(), [...d.otherFamily].map((x) => x.toLowerCase()).sort(), d.birthDate, [...d.zips].sort(), d.phone]);
