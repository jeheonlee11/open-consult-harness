// Every patient-facing sentence that CODE writes, in one place (English; the loop translates them
// into the patient's language). The model-written replies are phrased by the writer and checked by
// check.ts; these are the fixed lines for endings, disclosures and fallbacks.

/** Utah AI-pilot disclosure (docs/utah-regulation.md §13-77-103 and §2.3: AI use, the temporary
 *  pilot, the option of a human physician). Required before the conversation, so on message 1. */
export const DISCLOSURE = "Hi, I'm an AI assistant in Utah's temporary AI pilot, and you can ask for a doctor anytime.";

/** Closing disclosure (docs/utah-regulation.md §1.4): feedback goes to Utah's Office of Artificial
 *  Intelligence Policy. Added once to every ending except urgent_care. */
export const FEEDBACK_LINE = "You can also share feedback about this AI service directly with Utah's Office of Artificial Intelligence Policy.";

export const URGENT = "What you describe needs emergency care now. Please call 911 or go to the nearest emergency department. This chat cannot help with an emergency. If you are having thoughts of harming yourself, call or text 988.";

/** The safety screen's question was put to the patient and is still unanswered: the chat cannot rule
 *  an emergency out, so it does not end in anything routine. */
export const URGENT_UNCLEAR = "From what you have told me I cannot rule out something that needs care today, and I cannot safely go on in this chat without that. Please get seen in person today, at an urgent care clinic or an emergency department, and call 911 if you get worse. If you are having thoughts of harming yourself, call or text 988.";

export const HANDOFF = "Thank you. I'm passing your request to one of our physicians, who will review it, and our clinic will follow up with you. If you have new or urgent symptoms, call 911 or go to urgent care.";

export const WITHDRAWN = "Understood. We will not use your medical records. I'm passing your request to one of our physicians, and our clinic will follow up with you. If you have new or urgent symptoms, call 911 or go to urgent care.";

export const OUT_OF_STATE = "This service can only care for patients who are physically in Utah during the visit, so I can't continue this consult. Please contact a clinician where you are now. If you have urgent symptoms, call 911 or go to urgent care.";

export const DONE = "This consult is already complete.";

export const NOT_CAUGHT = "Sorry, I didn't catch that. Could you say it again?";

/** First message when the model could not read the opening (carries the disclosure). */
export const FIRST_FALLBACK = "Thanks for reaching out. I'm an AI assistant in Utah's temporary AI pilot, and you can ask for a doctor anytime. To get started, could you share your full legal name, date of birth, phone or ZIP, and if I can check your records?";

export { itemLabel } from "../stagea/coverage.ts";
import { itemLabel } from "../stagea/coverage.ts";

/** "a", "a and b", "a, b and c". */
export const joinList = (xs: readonly string[]): string => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);


