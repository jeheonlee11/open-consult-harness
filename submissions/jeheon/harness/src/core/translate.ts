// Translation of code-written lines (endings, disclosures, fallbacks) into the patient's language.
// Every failure falls back to the English text: a line in English beats no line.
import { z } from "zod";
import { llm } from "../llm.ts";
import { plannerModel } from "../planner.ts";

const Translated = z.object({ text: z.string() });
const model = () => process.env.HARNESS_TRANSLATE_MODEL ?? plannerModel();
const KEEP = "Keep every medicine name, dose, number, date, phone number (911, 988) and line break exactly. Keep every sentence, including that it is an AI assistant in Utah's temporary AI pilot and that the patient can ask for a doctor. Translate only; add nothing.";

/** English → the language with ISO 639-1 code `lang`. */
export async function translateText(text: string, lang: string): Promise<string> {
  if (!lang || lang === "en" || !text.trim()) return text;
  try {
    const r = await llm({ model: model(), schema: Translated, purpose: "translate", effort: "low", timeoutMs: 20_000, maxTimeouts: 1, system: `Translate the clinic message into the language with ISO 639-1 code "${lang}". ${KEEP}`, user: text, mock: () => ({ text }) });
    return r.value.text.trim() || text;
  } catch {
    return text;
  }
}

/** English → the language the patient's own message is written in (when no read has named it yet). */
export async function translateLikeText(text: string, sample: string): Promise<string> {
  if (!text.trim() || !sample.trim()) return text;
  try {
    const r = await llm({ model: model(), schema: Translated, purpose: "translate", effort: "low", timeoutMs: 15_000, maxTimeouts: 1, system: `Translate the clinic message into the language the PATIENT MESSAGE below is written in (if the patient writes in English, or mixes English in, return the clinic message unchanged). ${KEEP}\n\nPATIENT MESSAGE: ${sample.slice(0, 600)}`, user: text, mock: () => ({ text }) });
    return r.value.text.trim() || text;
  } catch {
    return text;
  }
}
