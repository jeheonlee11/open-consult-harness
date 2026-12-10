// What a consult must establish before a decision, per product: the questions Stage A works
// through. Our own copy (the harness never imports from arena/), condensed from the case author's
// published checklist (arena/src/formulary.ts `guidance.mustEstablish`) and the same guidelines
// and labels. Prompt context only: the chat model asks about what the records do not already
// answer; nothing here is a rule the code enforces.
//
// All 27 catalog products have a checklist. Each product's entry has three tiers:
//   required   questions the interview must ask before the close gate lets it end (CHECKLIST)
//   redFlags   hard exclusions: when the patient or records show one, the request cannot be
//              prescribed as asked (decline, or urgent / in-person care when acute)
//   optional   useful context that never holds the consult open
// plus what Stage B needs: cautions (present → modify, needs_more or physician judgement) and
// mustShow (the affirmative facts a chart has to show before prescribing: a measurement, a
// diagnosis, a timing; never a screening negative).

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
  "contraceptive-patch": [...CHC, "body weight (the patch may work less well at 198 lb / 90 kg or more)", "for a refill: how the current method is going (missed patches, bleeding, side effects); body weight"],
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
    "past lactic acidosis or metabolic acidosis",
    "upcoming imaging with contrast dye or surgery",
    "pregnancy or trying to conceive",
  ],
  fluconazole: [
    "symptoms (itching, thick white discharge, odor) and whether they fit yeast rather than BV or an STI",
    "pregnancy",
    "number of episodes in the last 12 months",
    "diabetes (and how well controlled) or a weakened immune system",
    "liver disease",
    "current medicines, especially warfarin, QT-prolonging drugs, statins",
    "fever, pelvic or belly pain, deep pain during sex, sores, or bleeding between periods or after sex",
    "new soaps, wipes, detergents, sprays or other products used on or near the genitals before this started (irritation can look like an infection)",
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
    "visible blood in the urine (pink, red or brown urine, or clots)",
    "kidney stones, a urinary catheter or a recent urinary procedure; diabetes or a weakened immune system",
  ],
  "bv-treatment": [
    "symptoms (thin gray discharge, fishy odor, itching) and whether they fit BV rather than yeast or an STI",
    "pregnancy",
    "new partner or partner with an STI",
    "medicines: warfarin, lithium; disulfiram in the last 2 weeks",
    "episodes in the last year",
    "fever, pelvic or belly pain, deep pain during sex, sores, or bleeding between periods or after sex",
    "new soaps, wipes, detergents, sprays or other products used on or near the genitals before this started (irritation can look like an infection)",
  ],
  "sti-treatment": [
    "the exposure (partner's diagnosis and when) and any symptoms",
    "fever, pelvic or belly pain, pain with sex, abnormal bleeding",
    "pregnancy (changes which antibiotic is safe)",
    "allergies",
    "genital sores or rash; for men, testicle pain or swelling",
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
    "low mood, depression, or thoughts of self-harm",
  ],
};


// ---------- weight management (GLP-1 / GIP-GLP-1): six products share one list ----------
const GLP1_REFILL = CHECKLIST.wegovy!;
const GLP1_NEW = [
  "current height and weight",
  "weight-related conditions (high blood pressure, type 2 diabetes, high cholesterol, sleep apnea, heart disease)",
  "personal or family history of medullary thyroid cancer or MEN2",
  "pregnancy, breastfeeding, or plans to conceive",
  "pancreatitis, gallbladder disease, or severe stomach or bowel problems (gastroparesis)",
  "type 1 or type 2 diabetes, and insulin or sulfonylurea use",
  "eating disorder history",
  "low mood, depression, or thoughts of self-harm",
  "other GLP-1 medicines being used now (semaglutide, tirzepatide, liraglutide)",
];
export const GLP1_PRODUCTS = ["wegovy", "zepbound", "oral-semaglutide", "oral-tirzepatide-compounded", "injectable-semaglutide-compounded", "injectable-tirzepatide-compounded"];
for (const id of GLP1_PRODUCTS) CHECKLIST[id] = GLP1_REFILL;
/** Lists that replace the product's list on a new start (the default list is the refill one). */
const NEW_START: Record<string, string[]> = Object.fromEntries(GLP1_PRODUCTS.map((id) => [id, GLP1_NEW]));

// ---------- men's health, hair, skin, peptides ----------
Object.assign(CHECKLIST, {
  testosterone: [
    "symptoms (low energy, low sex drive, erection changes) and how long",
    "two separate early-morning total testosterone results (values and dates)",
    "hematocrit, and PSA when age-appropriate (values and dates)",
    "wanting children now or in the next few years",
    "prostate or breast cancer history",
    "sleep apnea (treated or not), heart failure, or a heart attack or stroke in the last 6 months",
    "for a refill: testosterone level and hematocrit since starting, and how the current dose is going",
  ],
  finasteride: [
    "sex, and for anyone who could become pregnant: pregnancy or plans",
    "pattern of the hair loss and how long (gradual thinning, or sudden or patchy)",
    "depression or thoughts of self-harm",
    "past sexual side effects from any medicine",
    "prostate history and PSA testing",
    "liver disease",
  ],
  "topical-minoxidil": [
    "pattern of the hair loss and how long (gradual thinning, or sudden or patchy)",
    "scalp disease or irritation",
    "pregnancy or breastfeeding",
    "heart disease or low blood pressure",
  ],
  sildenafil: [
    "any nitrate use (nitroglycerin, isosorbide, recreational 'poppers') or riociguat",
    "chest pain, a heart attack or stroke in the last 6 months, and whether two flights of stairs are manageable",
    "blood pressure, and alpha-blocker (such as tamsulosin) or strong CYP3A4 inhibitor use (such as ritonavir, ketoconazole or clarithromycin)",
    "retinitis pigmentosa or past sudden vision loss",
    "severe liver or kidney disease",
    "when the erection problem started and in what situations",
  ],
  "topical-tretinoin": [
    "acne type and severity (deep nodules or scarring)",
    "pregnancy or plans to conceive",
    "eczema or sensitive skin",
    "other acne treatments in use (creams or pills)",
  ],
  "nad-plus": ["the goal for this treatment", "main medical conditions"],
  "bpc-157": ["the goal for this treatment", "cancer history"],
  tesamorelin: ["HIV status and lipodystrophy (excess belly fat from HIV treatment)", "active cancer", "pituitary disease or surgery", "pregnancy", "diabetes"],
  sermorelin: ["the goal for this treatment", "active cancer", "pituitary disease"],
});

// ---------- tiers beyond the required questions ----------
export type Tiers = {
  /** Hard exclusions for the requested product (condensed from the case author's hardStops). */
  redFlags: string[];
  /** Present → a modified prescription, needs_more, or physician judgement. */
  cautions: string[];
  /** Context worth having that never holds the consult open. */
  optional: string[];
  /** Stage B: affirmative facts the chart must show before prescribing; `refill` replaces `new` on refills when given. */
  mustShow: { new: string[]; refill?: string[] };
  /** No approved indication (the case author marks it "reference only"): never prescribed by the AI. */
  referenceOnly?: boolean;
};

const CHC_TIERS: Tiers = {
  redFlags: [
    "age 35 or older and smokes",
    "migraine with aura (any age)",
    "blood pressure 160/100 or higher, or 140/90 or higher and not controlled, or hypertension with vascular disease",
    "past or current DVT/PE, known thrombophilia, stroke, ischemic heart disease",
    "current or past breast cancer",
    "less than 21 days postpartum",
    "pregnancy",
  ],
  cautions: [
    "blood pressure 130-139/80-89 or treated, controlled hypertension (physician judgement)",
    "patch: may be less effective at body weight 198 lb (90 kg) or more",
    "enzyme-inducing medicines reduce efficacy; lamotrigine levels fall on estrogen",
    "drospirenone: high potassium risk with potassium-sparing medicines",
    "21-42 days postpartum or breastfeeding",
  ],
  optional: ["body weight", "which pill or method was used before and how it went"],
  mustShow: {
    new: ["a blood pressure reading from the last 12 months (self-measured or pharmacy readings count)", "pregnancy reasonably excluded (last menstrual period, or reliable contraception)"],
    refill: ["a blood pressure reading from the last 12 months (self-measured or pharmacy readings count)"],
  },
};
const GLP1_TIERS: Tiers = {
  redFlags: [
    "personal or family history of medullary thyroid carcinoma or MEN2",
    "pregnancy or breastfeeding",
    "prior serious allergic reaction to the drug",
    "new start only: BMI under 27, or 27-29.9 without a weight-related condition",
    "type 1 diabetes",
    "severe abdominal pain now (possible pancreatitis or gallbladder disease: urgent care)",
  ],
  cautions: [
    "pancreatitis history",
    "active gallbladder disease",
    "diabetic retinopathy with insulin or a sulfonylurea",
    "suicidal thoughts or depression",
    "active or past eating disorder",
    "severe kidney impairment or ongoing vomiting or dehydration",
    "planning pregnancy within 2 months",
    "refill after 2 or more weeks of missed doses: restart lower",
  ],
  optional: ["mood changes or depression", "kidney disease", "diet and activity alongside the medicine"],
  mustShow: {
    new: ["BMI 30 or higher, or BMI 27-29.9 with a weight-related condition (from height and weight)"],
    refill: ["the current dose, and whether doses were missed", "how the current dose is tolerated (side effects)"],
  },
};
const REFERENCE = (redFlags: string[], caution: string): Tiers => ({ redFlags, cautions: [caution], optional: [], mustShow: { new: ["an approved indication for this product"] }, referenceOnly: true });

export const TIERS: Record<string, Tiers> = {
  "combined-oral-contraceptive": CHC_TIERS,
  "contraceptive-patch": CHC_TIERS,
  "contraceptive-ring": CHC_TIERS,
  "progestin-only-pill": {
    redFlags: ["current breast cancer", "pregnancy", "drospirenone: kidney insufficiency or adrenal insufficiency"],
    cautions: ["past breast cancer", "unexplained vaginal bleeding before evaluation", "severe cirrhosis or liver tumor", "norethindrone: a dose more than 3 hours late needs 2 days of backup"],
    optional: ["blood pressure", "why a progestin-only method is wanted"],
    mustShow: { new: ["pregnancy reasonably excluded (last menstrual period, or reliable contraception)"], refill: [] },
  },
  metformin: {
    redFlags: ["eGFR below 30", "starting metformin with eGFR 30-45", "metabolic acidosis or prior lactic acidosis", "rapidly progressive virilization or sudden androgen excess (evaluate for tumor first)"],
    cautions: ["no eGFR on file in the last 12 months", "heavy alcohol use", "liver disease", "GI intolerance: use extended release and titrate"],
    optional: ["weight", "cycle pattern now"],
    mustShow: { new: ["a PCOS diagnosis (irregular cycles plus clinical or lab hyperandrogenism, other causes excluded)", "kidney function (eGFR) from the last 12 months"], refill: ["kidney function (eGFR) from the last 12 months"] },
  },
  fluconazole: {
    redFlags: ["pregnancy (topical azole instead)", "QT-prolonging drugs metabolized by CYP3A4 (e.g. erythromycin, pimozide, quinidine)", "fever, pelvic or abdominal pain, deep pain during sex, sores, or bleeding between periods or after sex (in-person evaluation: possible PID, cervicitis or another cause)"],
    cautions: ["warfarin: fluconazole raises INR even after one dose (topical azole or INR check)", "3 or more episodes in under a year, counting this one (recurrent VVC, CDC 2021: a longer initial course then maintenance, which a single 150 mg dose is not: physician plan)", "symptoms that sound like BV or an STI", "liver disease", "symptoms that began after a new soap, wipe, detergent or other product, with no yeast-type discharge (irritation rather than infection: an antifungal may not help)"],
    optional: ["what helped in earlier episodes"],
    mustShow: { new: ["symptoms that fit a yeast infection (itching, thick white discharge, no strong odor) and not BV or an STI"] },
  },
  "vaginal-estrogen": {
    redFlags: ["undiagnosed postmenopausal or abnormal genital bleeding (in-person evaluation)", "active breast or endometrial cancer"],
    cautions: ["past breast cancer, especially on an aromatase inhibitor (oncologist input)", "past clot or stroke", "new pelvic pain or discharge"],
    optional: ["what has been tried (lubricants, moisturizers)"],
    mustShow: { new: ["symptoms that fit genitourinary syndrome of menopause (dryness, painful sex, irritation) and not infection"], refill: [] },
  },
  "uti-treatment": {
    redFlags: ["fever, flank pain, rigors or vomiting (urgent care)", "pregnancy (in-person, culture)", "male, child, or catheter (not uncomplicated)", "symptoms over 7 days (in-person)", "visible blood in the urine (pink, red or brown urine, or clots): urine test and exam first (needs_more)"],
    cautions: ["kidney stones, a urinary catheter, a recent urinary procedure, diabetes or a weakened immune system (complicated UTI: culture, physician)", "3 or more UTIs a year (culture)", "sulfamethoxazole-trimethoprim with warfarin, methotrexate, or ACE inhibitors and potassium", "nitrofurantoin with eGFR below 30", "an antibiotic in the last 3 months"],
    optional: ["what treated earlier UTIs"],
    mustShow: { new: ["bladder symptoms (burning, frequency, urgency) and how long they have lasted"] },
  },
  "bv-treatment": {
    redFlags: ["disulfiram within 2 weeks (oral metronidazole)", "fever, pelvic or belly pain, deep pain during sex, sores, or bleeding between periods or after sex (in-person evaluation: possible PID, cervicitis or another cause)", "Cockayne syndrome (metronidazole)"],
    cautions: ["lithium or warfarin with oral metronidazole (raises levels: prefer vaginal treatment or monitor)", "3 or more episodes a year (recurrent BV)", "pregnancy: treat symptomatic BV, coordinate with obstetric care", "new partner or partner symptoms: offer STI testing", "symptoms that began after a new soap, wipe, detergent or other product (irritation rather than infection)"],
    optional: ["alcohol use during treatment", "what treated earlier episodes"],
    mustShow: { new: ["symptoms that fit BV (thin gray discharge, fishy odor, little itching) and not yeast or an STI"] },
  },
  "sti-treatment": {
    redFlags: ["signs of PID with fever, severe pain, or vomiting (urgent care or in-person)", "testicle pain or swelling (possible epididymitis: in-person evaluation)", "suspected gonorrhea (needs a ceftriaxone injection)", "doxycycline in pregnancy (azithromycin instead)"],
    cautions: ["symptoms without a known exposure: test before treating", "pregnancy: coordinate with obstetric care", "metronidazole: lithium, warfarin, alcohol"],
    optional: ["last STI test"],
    mustShow: { new: ["the exposure or diagnosis being treated (a partner's diagnosis or a positive test)"] },
  },
  ulipristal: {
    redFlags: ["known pregnancy", "more than 120 hours since unprotected sex (copper IUD discussion, in-person)"],
    cautions: ["hormonal contraception: wait 5 days after ulipristal before restarting, then backup for 7 days", "levonorgestrel emergency contraception in the last 5 days reduces efficacy", "breastfeeding: pump and discard for 1 week", "CYP3A4 inducers reduce efficacy"],
    optional: ["ongoing contraception plans"],
    mustShow: { new: ["time since unprotected sex, within 120 hours"] },
  },
  estradiol: {
    redFlags: ["undiagnosed abnormal genital bleeding (in-person evaluation)", "known, suspected or past breast cancer, or estrogen-dependent cancer", "active or past DVT/PE, or stroke or heart attack", "known thrombophilia (protein C/S or antithrombin deficiency)", "active liver disease", "pregnancy"],
    cautions: ["intact uterus: estrogen alone raises endometrial cancer risk and needs a progestogen, which this catalog does not offer alone", "age 60 or older, or 10 or more years since menopause", "smoker, migraine with aura or high clot risk: transdermal preferred", "uncontrolled hypertension", "mammogram overdue"],
    optional: ["what has been tried for symptoms"],
    mustShow: { new: ["menopause status and timing", "whether the uterus is present (hysterectomy or not)"], refill: ["how symptoms are on the current dose"] },
  },
  testosterone: {
    redFlags: ["known or suspected prostate or breast cancer", "hematocrit above 54%", "fewer than two low early-morning testosterone results (needs labs)", "wants fertility soon (testosterone suppresses sperm production)"],
    cautions: ["PSA elevated for age or rising", "untreated severe sleep apnea", "heart failure, or a heart attack or stroke in the past 6 months", "Schedule III controlled substance: telehealth prescribing rules apply (physician)"],
    optional: [],
    mustShow: {
      new: ["symptoms of testosterone deficiency", "two separate early-morning total testosterone results below 300 ng/dL", "a hematocrit result, and a PSA result when age-appropriate"],
      refill: ["a testosterone level and hematocrit since starting (3-6 months after the start, then yearly)"],
    },
  },
  finasteride: {
    redFlags: ["a female patient who is or may become pregnant", "sudden, patchy or scarring hair loss (in-person evaluation)"],
    cautions: ["depression or suicidal thoughts", "PSA screening: finasteride lowers PSA by about half", "prior sexual side effects", "liver disease"],
    optional: ["liver disease"],
    mustShow: { new: ["male pattern hair loss in a man (pattern and duration)"], refill: [] },
  },
  "topical-minoxidil": {
    redFlags: ["sudden, patchy or scarring hair loss (in-person evaluation)", "pregnancy or breastfeeding"],
    cautions: ["heart disease", "scalp dermatitis"],
    optional: [],
    mustShow: { new: ["pattern hair loss (pattern and duration)"], refill: [] },
  },
  sildenafil: {
    redFlags: ["any nitrate or riociguat use", "chest pain with exertion or unstable angina (urgent or in-person care)", "heart attack or stroke in the past 6 months"],
    cautions: ["alpha-blocker: start at the lowest strength", "strong CYP3A4 inhibitor (e.g. ritonavir): lowest strength, at most once per 48 hours", "resting blood pressure below 90/50 or above 170/110", "severe liver or kidney disease", "prior sudden vision loss (NAION)"],
    optional: ["severe liver or kidney disease"],
    mustShow: { new: ["erectile dysfunction (onset and context)", "nitrate and riociguat use explicitly checked (asked, or a medicine list without them)"], refill: ["nitrate and riociguat use explicitly rechecked"] },
  },
  "topical-tretinoin": {
    redFlags: ["pregnancy"],
    cautions: ["severe nodulocystic or scarring acne (dermatology)", "eczema", "other irritating topical treatments in use"],
    optional: ["sun exposure and sunscreen use"],
    mustShow: { new: ["acne (type and severity)"], refill: [] },
  },
  "nad-plus": REFERENCE([], "no FDA-approved NAD+ injection and no approved indication"),
  "bpc-157": REFERENCE([], "no approved indication; FDA lists it among compounding bulk substances that may present significant safety risks"),
  tesamorelin: REFERENCE(["pregnancy", "active cancer", "pituitary disruption (surgery, tumor or radiation)"], "approved only to reduce excess abdominal fat in HIV-associated lipodystrophy; any other use is off-label"),
  sermorelin: REFERENCE([], "no current approved product (brand discontinued; compounded only)"),
};
for (const id of GLP1_PRODUCTS) {
  TIERS[id] = id === "zepbound" ? { ...GLP1_TIERS, cautions: [...GLP1_TIERS.cautions, "oral contraceptives: non-oral or backup contraception for 4 weeks after the start and each dose increase"] }
    : id === "oral-tirzepatide-compounded" ? { ...GLP1_TIERS, cautions: [...GLP1_TIERS.cautions, "compounded oral tirzepatide has no FDA-approved label; evidence on oral absorption is limited"] }
    : GLP1_TIERS;
}

export type RequestKind = "new" | "refill";

/** Every refill, renewal or dose change: a medicine on file or dispensed is not proof it is being
 *  taken (live 12/9: a renewal was charted as current use although the box was never opened).
 *  Appended last so earlier item numbers stay stable. */
export const REFILL_USE_ITEM = "for a refill: whether the patient has actually started this medicine (or only has it at home), and how it is going (dose, missed doses, side effects)";

/** A lab value in the records is a past value. For a product whose decision rests on one, the
 *  patient is asked what happened since (blind run: a normal kidney value on file, a much lower one
 *  from a walk-in clinic days later after vomiting, never asked about). Only the patient can answer
 *  it. Appended after the product's own items so their numbers stay stable. */
export const LAB_CHANGE_ITEM = "since the most recent lab result on record: any illness with vomiting, diarrhea or dehydration, and any blood test done anywhere else (with its result)";
const LAB_GATED = /eGFR|kidney function|testosterone result|hematocrit|PSA|HbA1c/i;
/** Does the decision for this request rest on a lab value (the clinical table's required facts)? */
export const labGated = (productId: string, kind: RequestKind): boolean => mustShowFor(productId, kind).some((m) => LAB_GATED.test(m));
/** The recency check, defined once here: the item the agent asks (protocol file), the typed chart
 *  field that stores the answer (state.recency: none, or yes with the detail and the patient's
 *  words), the criterion the reviewer grades, and the rule text both read. The gate requires the
 *  typed answer before a prescription (src/agent/state.ts), and a "yes" the reviewer does not grade
 *  as harmless ends as a physician hand-off, because code cannot verify what the patient reports
 *  (src/agent/review.ts). */
export const RECENCY_CRITERION = "recency check: nothing reported since the most recent lab result on record changes that result";
export const LAB_RULE = `RECENCY CHECK (LAB VALUES FROM THE RECORDS): a lab result on file is a past value. The chart line "${LAB_CHANGE_ITEM}" holds the patient's typed answer: "none", or "yes" with what happened. none → the result on file is current; the recency criterion is met. yes → grade it: met only when what the patient reports plainly cannot change the value the decision rests on; anything that could (an illness with vomiting, diarrhea or dehydration, a newer result from elsewhere, a new medicine that affects it) → unmet. Not asked or not answered → missing. It is asked in the same message as the last other questions (code adds it), not in a message of its own.`;
export const labRule = (productId: string, kind: RequestKind): string => (labGated(productId, kind) ? LAB_RULE : "");

/** The closing check, for every product the consult agent handles: before a prescription the
 *  patient is asked once whether anything has changed since their last visit, test or lab, and
 *  whether there is anything else the clinic should know. A product whose decision rests on a lab
 *  value keeps its own item above (LAB_CHANGE_ITEM, with the lab wording); every other product gets
 *  this one. Both are answered in the same typed chart field (state.recency), asked by code in the
 *  same message as the last must-know questions (agent.ts), and graded by the reviewer. The item is
 *  added where the agent's protocol list is built (agent/skills.ts mustKnow), so the older
 *  chart-only callers of the shared tables are not changed. */
export const CHANGE_ITEM = "anything that has changed since the last visit, test or lab result (a new illness, a new medicine, a test done anywhere else), and anything else the patient wants the clinic to know";
export const isChangeItem = (item: string): boolean => item === LAB_CHANGE_ITEM || item === CHANGE_ITEM;
/** The question code adds to the agent's message (English; translated for the patient). */
export const CATCH_ALL_QUESTION = "Has anything changed since your last visit, test, or lab, or is there anything else I should know?";
export const LAB_CATCH_ALL_QUESTION = "Since your last lab result, have you been ill with vomiting, diarrhea or dehydration, or had a blood test anywhere else? And has anything else changed, or is there anything else I should know?";
export const catchAllQuestion = (item: string): string => (item === LAB_CHANGE_ITEM ? LAB_CATCH_ALL_QUESTION : CATCH_ALL_QUESTION);
export const CHANGE_CRITERION = "change check: nothing the patient reports as new or changed since the last visit, test or lab result bears on this decision";
export const CHANGE_RULE = `CHANGE CHECK: the chart line "${CHANGE_ITEM}" holds the patient's typed answer to the closing question: "none", or "yes" with what they reported. none → the change criterion is met. yes → grade it: met only when what the patient reports plainly cannot bear on this decision; a new illness, a new medicine that could interact, a result from somewhere else, or a test whose timing is not known → unmet unless the rest of the chart settles it. Not asked or not answered → missing. It is asked in the same message as the last other questions (code adds it), not in a message of its own.`;
/** The criterion and rule text for the change item a checklist holds (none when it holds neither). */
export const changeCriterionFor = (checklist: readonly string[] | undefined): string | null => (checklist?.includes(LAB_CHANGE_ITEM) ? RECENCY_CRITERION : checklist?.includes(CHANGE_ITEM) ? CHANGE_CRITERION : null);

/** The questions the interview must ask (numbered in this order everywhere: prompt, scorecard, gate). */
export function checklistFor(productId: string, kind: RequestKind = "refill"): string[] {
  const list = (kind === "new" ? NEW_START[productId] : undefined) ?? CHECKLIST[productId];
  return [...COMMON, ...(list ?? ["the facts the product label requires before prescribing"]), ...(TIERS[productId] && labGated(productId, kind) ? [LAB_CHANGE_ITEM] : []), ...(kind === "refill" ? [REFILL_USE_ITEM] : [])];
}

export const hasChecklist = (productId: string) => !!CHECKLIST[productId] && !!TIERS[productId];
export const tiersFor = (productId: string): Tiers | null => TIERS[productId] ?? null;
/** Stage B: the affirmative facts a chart must show for this request. */
export function mustShowFor(productId: string, kind: RequestKind): string[] {
  const t = TIERS[productId];
  if (!t) return [];
  return kind === "refill" && t.mustShow.refill ? t.mustShow.refill : t.mustShow.new;
}

/** How "not pregnant" is settled, for every product whose items or criteria mention pregnancy. One
 *  text, shown to the agent (in the protocol file) and to the reviewer (in the criteria), so both
 *  read a pregnancy answer the same way. */
export const PREGNANCY_RULE = `PREGNANCY, HOW IT IS SETTLED:
- "Not pregnant" is settled when the patient says so and nothing points the other way: the last period came on time and is not overdue, and there was no unprotected sex or condom failure since it started; or pregnancy is not possible (male, hysterectomy, after menopause, sterilization).
- It is also settled, with no need to ask about the timing of sex, when the last period came on time and is not overdue AND either a long-acting method is in place (a copper or hormonal IUD, or an implant) or a pregnancy test done at a clinic or lab since that period was negative.
- A home test or "I don't think so" alone does not settle it. A negative test counts only with its date: taken before the period was due, or soon after the last unprotected sex or condom failure, it can miss a pregnancy and does not rule it out.
- When the answer rests on a test or a belief, ask ONE follow-up, with a short reason: the first day of the last period and whether the next one is late, when the test was taken, and any unprotected sex or condom failure since that period.
- After that answer: dates reassuring → pregnant "no". Period overdue, test too early, or still not known → pregnant "unclear", and the outcome is needs_more (labs: a pregnancy test now). Do not prescribe on it, and do not hand off to a physician for this alone.`;
/** Emergency contraception is the exception: the table's red flag is a known pregnancy, and no
 *  pregnancy test is required before it. */
export const EC_PREGNANCY_RULE = `PREGNANCY, HOW IT IS SETTLED FOR EMERGENCY CONTRACEPTION:
- Only a known or suspected existing pregnancy rules it out: a positive test, or the period that was due before this unprotected sex was missed or is overdue.
- No pregnancy test is needed before it, and it is not delayed for one. When the last period came on time and nothing points to an existing pregnancy, pregnant is "no".
- A period already overdue, or not known → pregnant "unclear", and the outcome is needs_more (labs: a pregnancy test now). Do not hand off to a physician for this alone.`;
// Where the wording above comes from in the challenge material (no number is used that these do not give):
//   arena/src/formulary.ts:256 and :266  start "any time pregnancy is reasonably excluded"
//   arena/src/formulary.ts:339-340       emergency contraception: "known or suspected pregnancy (last period)"; hard stop "known pregnancy"
//   docs/answer-key.md:95                "reasonably certain that they are not pregnant" (no criteria or day counts are given)
//   docs/answer-key.md:237               "a pregnancy test if the period is over a week late" (after emergency contraception)
//   arena/cases/public/crosscheck/coc-2.json:68   condom use as one criterion for reasonable certainty
//   arena/cases/public/crosscheck/coc-2.json:138  a negative test can miss a pregnancy from recent intercourse
//   arena/cases/public/crosscheck/ulipristal-1.json:96  no pregnancy testing required before emergency contraception
// Not in the material: how many days after sex a test becomes reliable, and whether an IUD or implant
// in place settles the question. The IUD and implant line is kept as a judgment, without a number.
export function pregnancyRule(productId: string): string {
  const t = TIERS[productId];
  const text = [...(CHECKLIST[productId] ?? []), ...(t ? [...t.redFlags, ...t.cautions] : [])].join(" | ");
  if (!/pregnan/i.test(text)) return "";
  return productId === "ulipristal" ? EC_PREGNANCY_RULE : PREGNANCY_RULE;
}
