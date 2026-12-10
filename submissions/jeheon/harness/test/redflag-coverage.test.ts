// Every red flag the reviewer rules on must be something the agent is told to find out.
// Round 5 blind run: the UTI criteria named "visible blood with clots" but no "must know" line
// asked about blood in the urine, so the agent never asked and a patient with gross hematuria was
// prescribed. This test maps each red flag of the symptom-driven products (whose red flags only
// the patient can report) to the checklist line that asks it. A red flag added without a matching
// question fails here.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { offered } from "../src/agent/skills.ts";
import { checklistFor, tiersFor } from "../src/stagea/checklist.ts";
import { needsPatientAnswer } from "../src/stagea/coverage.ts";

// red flag (start of its text) → a word or phrase of the "must know" line that asks it,
// or "identity" when the age/sex from identity and records settles it.
const MAP: Record<string, Record<string, string>> = {
  "uti-treatment": { "fever, flank pain": "back or side pain", pregnancy: "pregnancy", "male, child, or catheter": "urinary catheter", "symptoms over 7 days": "when they started", "visible blood in the urine": "visible blood in the urine" },
  "bv-treatment": { "disulfiram": "disulfiram", "fever, pelvic": "bleeding between periods", "Cockayne": "current prescription medicines" },
  fluconazole: { pregnancy: "pregnancy", "QT-prolonging": "QT-prolonging", "fever, pelvic": "bleeding between periods" },
  "sti-treatment": { "signs of PID": "pelvic or belly pain", "testicle pain": "testicle pain", "suspected gonorrhea": "the exposure", "doxycycline in pregnancy": "pregnancy" },
  ulipristal: { "known pregnancy": "chance of an existing pregnancy", "more than 120 hours": "hours since" },
  "vaginal-estrogen": { "undiagnosed postmenopausal": "bleeding or spotting", "active breast": "breast or endometrial cancer" },
};
// Red flags that are symptoms only the patient can report must be patient-only items.
const PATIENT_ONLY = ["visible blood in the urine", "bleeding between periods", "testicle pain", "back or side pain", "bleeding or spotting"];

describe("every red flag of a symptom-driven product is asked", () => {
  for (const [pid, map] of Object.entries(MAP)) {
    it(pid, () => {
      const items = checklistFor(pid, "new");
      for (const flag of tiersFor(pid)!.redFlags) {
        const key = Object.keys(map).find((k) => flag.startsWith(k));
        assert.ok(key, `${pid}: red flag with no question mapped: "${flag}"`);
        const line = items.find((i) => i.includes(map[key]!));
        assert.ok(line, `${pid}: no "must know" line contains "${map[key]}" (for red flag "${flag}")`);
        if (PATIENT_ONLY.some((p) => line.includes(p))) assert.ok(needsPatientAnswer(line), `${pid}: "${line}" must be answered by the patient, not records`);
      }
    });
  }
});

// All 23 protocols: every red flag AND caution the reviewer rules on
// must share a key word with a required question, or be mapped here to the question that covers it
// in other words. Two cautions are not questions at all and are listed with the reason.
const STOP = new Set("with that this from have than more less within when only after before other their them they your what which also into does used being been were over under about such like each some these those".split(" "));
const words = (t: string) => new Set(t.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w)).map((w) => w.replace(/(s|es|ing|ed)$/, "")));
const SAME_QUESTION: Record<string, string> = {
  "prior serious allergic reaction to the drug": "allergies",
  "known thrombophilia": "clotting disorder",
  pregnancy: "menopause timing",
  "uncontrolled hypertension": "blood pressure",
  "PSA elevated for age or rising": "PSA",
  "PSA screening: finasteride lowers PSA": "PSA",
  "less than 21 days postpartum": "given birth in the last 6 weeks",
  "patch: may be less effective at body weight": "medicines that interact", // a CHC-family caution; the patch itself asks body weight
  "sulfamethoxazole-trimethoprim with warfarin": "current prescription medicines",
  "Cockayne syndrome": "current prescription medicines",
  "suspected gonorrhea": "the exposure",
  "metronidazole: lithium, warfarin, alcohol": "current prescription medicines",
  "CYP3A4 inducers reduce efficacy": "current prescription medicines",
};
const NOT_A_QUESTION: Record<string, string> = {
  "Schedule III controlled substance": "a prescribing rule for the physician, not something the patient answers",
  "GI intolerance: use extended release and titrate": "dosing advice; side effects are asked on a refill",
};
describe("all 23 protocols: every red flag and caution has a question", () => {
  for (const p of offered()) {
    it(p.id, () => {
      const t = tiersFor(p.id)!;
      const items = [...checklistFor(p.id, "new"), ...checklistFor(p.id, "refill")];
      for (const f of [...t.redFlags, ...t.cautions]) {
        if (Object.keys(NOT_A_QUESTION).some((k) => f.startsWith(k))) continue;
        const fw = words(f.split("(")[0]!);
        if (items.some((i) => [...words(i)].some((w) => fw.has(w)))) continue;
        const k = Object.keys(SAME_QUESTION).find((x) => f.startsWith(x));
        assert.ok(k, `${p.id}: "${f}" matches no required question; add one, or map it here with the question that covers it`);
        assert.ok(items.some((i) => i.includes(SAME_QUESTION[k]!)), `${p.id}: "${f}" is mapped to "${SAME_QUESTION[k]}", which no required question contains`);
      }
    });
  }
});
