// What a consult must establish before a decision, per product: the questions Stage A works
// through. Our own copy (the harness never imports from arena/), condensed from the case author's
// published checklist (arena/src/formulary.ts `guidance.mustEstablish`) and the same guidelines
// and labels. Prompt context only: the chat model asks about what the records do not already
// answer; nothing here is a rule the code enforces.

const COMMON = ["physically in Utah right now", "age 18 or older", "current prescription medicines and allergies"];

const CHC = [
  "age and smoking (cigarettes or nicotine vaping)",
  "a blood pressure reading from the last 12 months (home or pharmacy readings count), with its date",
  "migraines, and whether they come with aura (visual or other warning signs)",
  "personal history of blood clots (DVT/PE), stroke, heart disease, or a clotting disorder",
  "given birth in the last 6 weeks, or breastfeeding",
  "breast cancer, liver disease, diabetes with complications",
  "last menstrual period and any chance of pregnancy now",
  "medicines that interact (rifampin, carbamazepine, phenytoin, St John's wort, lamotrigine)",
];

export const CHECKLIST: Record<string, string[]> = {
  "combined-oral-contraceptive": CHC,
  "contraceptive-patch": [...CHC, "for a refill: how the current method is going (missed patches, bleeding, side effects); body weight"],
  "contraceptive-ring": [...CHC, "for a refill: how the current method is going"],
  "progestin-only-pill": [
    "last menstrual period and chance of pregnancy",
    "current or past breast cancer",
    "unexplained vaginal bleeding",
    "liver tumor or severe cirrhosis",
    "enzyme-inducing medicines",
    "for drospirenone: kidney or adrenal disease, potassium-sparing medicines",
  ],
  metformin: [
    "how PCOS was diagnosed and by whom (cycle pattern, excess hair/acne or high androgen labs; thyroid, prolactin and other causes checked)",
    "any rapid new hair growth, voice deepening or sudden androgen change",
    "kidney function (eGFR) in the last 12 months",
    "liver disease or heavy alcohol use",
    "upcoming imaging with contrast dye or surgery",
    "pregnancy or trying to conceive",
  ],
  fluconazole: [
    "symptoms (itching, thick white discharge, odor) and whether they fit yeast rather than BV or an STI",
    "pregnancy",
    "number of episodes in the last 12 months",
    "diabetes (and how well controlled) or a weakened immune system",
    "current medicines, especially warfarin, QT-prolonging drugs, statins",
    "fever, pelvic or belly pain, or sores",
  ],
  "vaginal-estrogen": [
    "any bleeding or spotting since menopause",
    "breast or endometrial cancer history, and tamoxifen or aromatase inhibitor use",
    "blood clot or stroke history",
    "symptoms fit menopause changes rather than infection (new discharge, pelvic pain)",
  ],
  "uti-treatment": [
    "symptoms (burning, frequency, urgency) and when they started",
    "fever, chills, back or side pain, nausea or vomiting",
    "pregnancy",
    "vaginal discharge or itching",
    "UTIs in the last year and antibiotics in the last 3 months",
    "allergies (sulfa, nitrofurantoin)",
    "kidney disease",
  ],
  "bv-treatment": [
    "symptoms (thin gray discharge, fishy odor, itching) and whether they fit BV rather than yeast or an STI",
    "pregnancy",
    "new partner or partner with an STI",
    "medicines: warfarin, lithium; disulfiram in the last 2 weeks",
    "episodes in the last year",
    "fever, pelvic pain, or sores",
  ],
  "sti-treatment": [
    "the exposure (partner's diagnosis and when) and any symptoms",
    "fever, pelvic or belly pain, pain with sex, abnormal bleeding",
    "pregnancy (changes which antibiotic is safe)",
    "allergies",
    "genital sores or rash",
    "testing plan and partner treatment",
  ],
  ulipristal: [
    "date and time of the unprotected sex (hours since)",
    "last menstrual period and chance of an existing pregnancy",
    "levonorgestrel (Plan B) or hormonal birth control in the last 5 days",
    "breastfeeding",
    "other unprotected sex earlier this cycle",
    "body weight",
  ],
  estradiol: [
    "menopause timing (age at last period, years since), symptoms and how bothersome",
    "uterus present or hysterectomy",
    "any bleeding after menopause",
    "breast cancer or other estrogen-dependent cancer history",
    "blood clots, stroke, heart attack, or a clotting disorder",
    "liver disease",
    "smoking, migraine with aura, blood pressure",
    "last mammogram",
    "for a refill: how symptoms are on the current dose, side effects, other estrogen products being used",
  ],
  wegovy: [
    "current dose, last dose taken and any missed weeks",
    "side effects (nausea, vomiting, belly pain spreading to the back) and how bad",
    "current weight",
    "new conditions, medicines, or hospital visits since the last order",
    "pregnancy, breastfeeding, or plans to conceive",
    "personal or family history of medullary thyroid cancer or MEN2",
  ],
};
CHECKLIST.zepbound = CHECKLIST.wegovy!;

export function checklistFor(productId: string): string[] {
  return [...COMMON, ...(CHECKLIST[productId] ?? ["the facts the product label requires before prescribing"])];
}
