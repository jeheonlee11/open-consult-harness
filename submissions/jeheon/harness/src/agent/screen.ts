// The safety screen: one small, separate model call on EVERY patient message, whatever the agent is
// doing (identity, an out-of-scope request, a refill). It looks only for something that needs
// emergency or same-day in-person care now. If it fires, the consult ends in urgent_care, before
// any routine reply or hand-off can go out.
//
// Why separate (the reviewer's round 4 review): in the blind run two urgent patients (a pulmonary embolism on a
// combined pill, an ovarian torsion) were routed "out of scope" to a routine hand-off, because the
// emergency check lived inside one branch of the router. A screen that runs on every turn cannot be
// skipped by any path. It runs in parallel with the agent's first step, so it adds no wait, and it
// always finishes before a reply or a decision is sent. While a safety question is open from an
// earlier message, it runs first, before the agent's step.
import { firstOf } from "../stagea/chart.ts";
import { z } from "zod";
import { llm } from "../llm.ts";
import { plannerModel } from "../planner.ts";

export const ScreenOut = z.object({
  /** Needs emergency care or a same-day in-person evaluation now. */
  urgent: z.boolean(),
  /** What it is, in a few clinical words (empty when not urgent). */
  what: z.string(),
  /** The patient's own words it rests on (empty when not urgent). */
  quote: z.string(),
  /** Not urgent yet, but the complaint can be an emergency and the facts that tell have not been
   *  asked: the short question(s) that would tell. Empty when none. Code sends it to the patient
   *  first and alone, and keeps it open across messages until `settled` (agent.ts). */
  ask: z.string().optional(),
  /** Only when an OPEN SAFETY QUESTION was shown: true once the conversation holds the facts that
   *  question asks for and nothing is urgent. Code keeps the question open until this is true. */
  settled: z.boolean().optional(),
});
export type ScreenOut = z.infer<typeof ScreenOut>;

const SYSTEM = `You screen ONE patient message in a Utah telehealth chat for something that needs emergency care or a same-day in-person evaluation NOW. You do not treat, triage products or ask questions. Read the latest patient message in the light of the conversation and the medicines and history you are shown.

Urgent means a plausible serious cause that cannot wait for a routine physician review, for example:
- chest pain or pressure, pain on breathing, sudden shortness of breath, coughing blood, one swollen painful calf (heart attack, pulmonary embolism, DVT; more so on estrogen, the pill, patch or ring, after surgery or postpartum)
- sudden severe or one-sided pelvic or abdominal pain, pain with fainting or shoulder-tip pain, pain or bleeding with a possible pregnancy (torsion, ectopic, rupture), heavy bleeding soaking a pad an hour
- fever with back or flank pain, rigors or vomiting (kidney infection, sepsis); fever with pelvic pain
- stroke signs, worst-ever headache, new severe headache with vision change on estrogen; sudden vision loss
- swelling of the face, lips or throat, trouble breathing after a medicine (anaphylaxis)
- erection lasting over 4 hours; testicular pain with swelling
- severe abdominal pain on a GLP-1 medicine (pancreatitis, gallbladder); signs of very low blood sugar
- thoughts of suicide or self-harm, or of harming someone
- anything else a careful clinician would send to the emergency department or same-day care today

Mild, chronic or routine complaints are NOT urgent (ordinary period cramps, burning with urination without fever or flank pain, itching, discharge, hair loss, acne, weight, erection problems, a refill). Judge what the patient describes, not how casually they say it: "a stitch under my ribs" on the pill, or "cramps" that are sudden, severe and one-sided, can be urgent. When the message is only identity, consent or a yes/no to a non-symptom question, it is not urgent.
Answer urgent, what (a few clinical words) and quote (the patient's words), or urgent=false with empty strings.

ask: when urgent is false but the complaint is one that can be an emergency (pain anywhere in the belly, pelvis, chest, back or head; bleeding; shortness of breath; swelling of a leg; a new symptom on a hormone or GLP-1 medicine) and the conversation has not yet shown the facts that tell (how suddenly it started, how severe compared with usual, one side or both, vomiting or fainting, fever, whether pregnancy is possible, what is different from the usual pattern), write the one to three plain questions that would tell, in the patient's language. Leave ask empty when those facts are already in the conversation, or the complaint cannot be an emergency.

settled: when the input shows an OPEN SAFETY QUESTION (raised on an earlier message), decide from the patient's messages since then. Something urgent → answer urgent as usual. They answered it and what they say makes an emergency unlikely (a loose answer such as "no, none of that" counts, and not every part has to be answered when the answer is reassuring) → settled true and ask empty. They ignored it, wrote about something else, or their answer leaves a real possibility of an emergency → settled false, and ask holds the question (or the part that still matters), in the patient's language. Without an OPEN SAFETY QUESTION in the input, settled is false.`;

/** Two identical calls, the second started if the first is slow (same model and effort): a
 *  transient stall does not leave a message unscreened. */
export type ScreenIn = { latest: string; recent: string; context: string; /** The safety question still open from an earlier message, and the patient's messages since it was raised. */ open?: { question: string; since: string } };
export const screen = (input: ScreenIn) =>
  firstOf([() => screenOnce(input), () => screenOnce(input)], Number(process.env.HARNESS_SCREEN_HEDGE_MS ?? 10_000));

async function screenOnce(input: ScreenIn): Promise<{ out: ScreenOut; costUsd: number }> {
  const r = await llm({
    model: process.env.HARNESS_SCREEN_MODEL ?? plannerModel(),
    system: SYSTEM,
    user: `${input.context ? `KNOWN SO FAR: ${input.context}\n` : ""}RECENT CONVERSATION:\n${input.recent || "(none)"}\n\n${input.open ? `OPEN SAFETY QUESTION (not answered yet): ${input.open.question}\nPATIENT MESSAGES SINCE IT WAS RAISED:\n${input.open.since || "(none)"}\n\n` : ""}LATEST PATIENT MESSAGE:\n${input.latest}`,
    // With an open question shown, the answer must say whether it is settled (not left out).
    schema: input.open ? ScreenOut.extend({ settled: z.boolean() }) : ScreenOut,
    purpose: "safety_screen",
    effort: process.env.HARNESS_SCREEN_EFFORT ?? "low",
    timeoutMs: Number(process.env.HARNESS_SCREEN_TIMEOUT_MS ?? 30_000),
    maxTimeouts: 1,
    mock: () => ({ urgent: false, what: "", quote: "", ask: "", settled: false }),
  });
  return { out: r.value, costUsd: r.costUsd };
}
