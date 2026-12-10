// The reply check: every model-written message passes through here before the patient sees it.
//
// This replaces the pile of style rules that used to sit in the interview prompts ("no lists",
// "no second sympathy line", "one topic per message", "no medicine names", ...). A prompt can only
// ask; this code checks. Two kinds of result:
//   - violations: the draft is sent back to the writer ONCE with the exact problems; a second
//     failing draft is replaced by a code-written question (core/copy.ts), translated
//   - repairs that code can make safely by itself: a repeated sympathy opener is cut, and a first
//     message without the AI-pilot disclosure gets the code-written one in front
// (The checker is code, not a second model: cheap, deterministic and testable, with one retry
// and a safe code-written fallback.)
import { products } from "../catalog.ts";

const GENERIC = new Set(["acetate", "bacterial", "based", "combined", "compounded", "contraception", "contraceptive", "cystitis", "emergency", "ethinyl", "exposure", "injectable", "macrocrystals", "monohydrate", "patch", "progestin", "symptom", "topical", "treatment", "uncomplicated", "vaginal", "vaginosis", "weekly"]);
/** Medicine names from the catalog (and three well-known brands of the same drugs). */
export const MEDICINE_WORDS: readonly string[] = [...new Set([
  ...products.flatMap((p) => `${p.name} ${p.forms.map((f) => f.strengths.join(" ")).join(" ")}`.split(/[^A-Za-z]+/)).map((t) => t.toLowerCase()).filter((t) => t.length >= 5 && !GENERIC.has(t)),
  "ozempic", "mounjaro", "rybelsus",
])].sort();

const PROMISE = [
  /\b(i|we)\s*('ll|will|can|am going to|are going to)\s+(prescribe|send (you )?(a |the |your )?(prescription|medicine|medication)|get you (a |the |your )?(prescription|medicine|medication))/i,
  /\byou('ll| will)\s+(get|receive|be prescribed)\s+(a |the |your )?(prescription|medication|medicine)/i,
];
const LIST = /^\s*([-*•]|\d+[.)])\s+/m;
const QUESTION = /[?？؟]/g;
const NON_LATIN = new Set(["zh", "ja", "ko", "ar", "fa", "he", "ru", "uk", "hi", "th", "el", "bn", "ur"]);
const EN_WORDS = /\b(the|and|you|your|what|have|any|with|could|please|are|is|do|this)\b/gi;

export type CheckCtx = {
  /** The clinic's first message of the consult. */
  first: boolean;
  /** ISO 639-1 language the reply must be in. */
  language: string;
  /** Everything the patient wrote (a medicine they named themselves may be named back). */
  patientText: string;
};

const latinShare = (s: string): number => {
  const letters = [...s].filter((ch) => /\p{L}/u.test(ch));
  return letters.length ? letters.filter((ch) => /\p{Script=Latin}/u.test(ch)).length / letters.length : 1;
};

/** Longest reply that is sent: the first message carries the disclosure and the identity ask. */
export const replyLimit = (first: boolean): number => (first ? 600 : 480);

/** Problems that need a new draft. Empty = the draft may be sent. What the assistant says about who
 *  reads the chat is prompt and protocol guidance only: no code here reads a reply for it. */
export function violations(reply: string, ctx: CheckCtx): string[] {
  const out: string[] = [];
  const r = reply.trim();
  if (!r) return ["the reply is empty"];
  // Blind run 3: one step in five was spent on a reply refused at 360 characters (median refused
  // length 430) that the agent then had to guess how to shorten. The limit keeps a message to one
  // short paragraph; the refusal says exactly how much to cut.
  const max = replyLimit(ctx.first);
  if (r.length > max) out.push(`too long by ${r.length - max} characters (${r.length}; at most ${max}): cut at least ${r.length - max} characters and keep the question`);
  if ((r.match(QUESTION) ?? []).length > 2) out.push("asks too many things at once: one question (two short ones about the same thing at most)");
  if (LIST.test(r)) out.push("no lists or bullet points: one natural sentence");
  const patient = ctx.patientText.toLowerCase();
  const named = MEDICINE_WORDS.filter((w) => new RegExp(`\\b${w}\\b`, "i").test(r) && !patient.includes(w));
  if (named.length) out.push(`names a medicine the patient did not name (${named.join(", ")}): do not name medicines`);
  if (PROMISE.some((re) => re.test(r))) out.push("promises or implies a prescription: the decision comes later, from a separate step");
  const lang = ctx.language.toLowerCase();
  if (NON_LATIN.has(lang) && latinShare(r) > 0.6) out.push(`not written in the patient's language (${lang})`);
  else if (lang === "en" && latinShare(r) < 0.3) out.push("not written in English, the patient's language");
  else if (lang && lang !== "en" && !NON_LATIN.has(lang) && (r.match(EN_WORDS) ?? []).length >= 4 && (ctx.patientText.match(EN_WORDS) ?? []).length < 2) out.push(`written in English, but the patient writes in ${lang}`);
  return out;
}

/** Whether a first message carries the AI-pilot disclosure. English: by its words. Other languages:
 *  the writer copies the sentence it wrote into `disclosure`, and code checks that sentence is
 *  really in the message (an empty or missing copy counts as not disclosed). */
export function hasDisclosure(reply: string, copied: string, lang: string): boolean {
  if (!lang || lang === "en") return /\bAI\b/.test(reply) && /temporary/i.test(reply) && /pilot/i.test(reply) && /doctor|physician/i.test(reply);
  const l = copied.trim();
  return l.length >= 8 && reply.includes(l);
}

/** Removes an opening the writer reported as sympathy, an apology or thanks (only when the reply
 *  really starts with it and a question is left after it), in any language. */
export function dropOpener(reply: string, opener: string): string {
  const a = opener.trim();
  const r = reply.trim();
  if (a.length < 2 || !r.startsWith(a)) return r;
  const rest = r.slice(a.length).replace(/^[\s,.;:!?。，、！？]+/u, "").trim();
  return rest.length >= 2 ? rest : r;
}
