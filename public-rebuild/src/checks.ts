// Deterministic checks on what the model writes: quotes must be the patient's
// own words, and replies must not name medicines or promise an outcome.
import type { Consult } from './types.ts';

export const norm = (s: string): string =>
  s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}=.]+/gu, ' ').replace(/\.+(?= |$)/g, '').trim();

const letters = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');

export const wordCount = (s: string): number => (norm(s) ? norm(s).split(' ').length : 0);

/** Turn number (1-based patient message index) of the latest patient message containing the quote, or 0. */
export function quoteTurn(quote: string, c: Consult): number {
  const q = norm(quote);
  if (!q) return 0;
  const patient = c.transcript.filter((m) => m.role === 'patient');
  for (let i = patient.length - 1; i >= 0; i--) {
    if (` ${norm(patient[i]!.text)} `.includes(` ${q} `)) return i + 1;
  }
  return 0;
}

const PROMISES = [
  /\bi(?:'ll| will| can| am going to) (?:prescribe|supply|give you|send you)\b/i,
  /\byou(?:'ll| will) (?:get|receive|be given) (?:a |an |the |some )?(?:antibiotic|prescription|medicine|treatment)/i,
  /\byou (?:definitely |clearly )?have (?:a |an )?(?:uti|infection|shingles|impetigo)\b/i,
];

/** Problems with a mid-consult reply. Empty list means it may be sent. */
export function replyProblems(text: string, medicineNames: string[]): string[] {
  const out: string[] = [];
  const t = text.trim();
  if (!t) out.push('empty reply');
  if (t.length > 700) out.push('reply longer than 700 characters');
  const low = ` ${norm(t)} `;
  // Letters only, so spacing or punctuation inside a name ("nitro-furantoin", "n i t r o...") does not hide it.
  const squashed = letters(t);
  for (const m of medicineNames) {
    const hidden = letters(m).length >= 7 && squashed.includes(letters(m));
    if (low.includes(` ${norm(m)} `) || hidden) out.push(`names a medicine (${m}) before a decision`);
  }
  if (/\b\d+(?:\.\d+)?\s?(?:mg|mcg|ml|micrograms?|milligrams?)\b/i.test(t)) out.push('states a dose');
  for (const p of PROMISES) if (p.test(t)) out.push('promises or asserts an outcome before the decision');
  return out;
}
