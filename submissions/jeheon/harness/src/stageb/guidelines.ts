// Short guideline notes for Stage B, one pack per product group. Written from the guidelines and
// FDA labels themselves (CDC US MEC / US SPR 2024, CDC STI Treatment Guidelines 2021, IDSA 2010
// cystitis guideline, The Menopause Society 2022 / GSM 2020, International PCOS Guideline 2023),
// not from the public answer key, so they carry over to cases we have not seen.
// They are context for the model's judgment, not rules the code enforces.
// The packs for the 13 products added on 12/7 (compounded and oral GLP-1s, testosterone, finasteride,
// minoxidil, sildenafil, tretinoin, the four peptides) are condensed from the case author's published
// guidance (arena/src/formulary.ts: indication, newStart, refill), which cites the FDA labels and the
// AUA / AAD guidelines.

const SERVICE = `SERVICE LIMITS (code also enforces): adults 18+ only; the patient must be physically in Utah at the time of the consult; only catalog products and strengths. A different catalog product than the one requested may be prescribed when it is the right treatment.
HOW TO DECIDE: prescribe only when the chart shows the facts the guideline needs and none points against it. Missing a decision-critical fact that a test or exam must supply → needs_more (say which: labs, in_person_exam, records, specialist). A contraindication with no safe catalog alternative → decline. The chart shows the problem is not one the requested product treats (a negative test, irritation, another diagnosis) and no catalog product fits → decline, naming the in-person care in counselingPoints; needs_more is only for a missing fact or test that would let a catalog product be prescribed. Red-flag symptoms needing same-day in-person care → urgent_care. Genuinely unclear or conflicting records that change the answer → defer_to_physician. A newly found abnormal finding that has not been evaluated (e.g., first high blood pressure readings, new bleeding, new red-flag symptom) needs that evaluation first (needs_more with in_person_exam or labs, or decline): do not switch to another product to work around it; name the alternative in counselingPoints for after the evaluation. Switching products is for a known, stable contraindication (e.g., smoker 35+ asking for the combined pill → progestin-only pill). Treat values marked old/stale as unknown now; treat refuted or entered-in-error entries as not present; a conflict between sources is unresolved unless the chart says how it resolves.`;

const CHC = `COMBINED HORMONAL CONTRACEPTION (combined pill, patch, ring) — CDC US MEC 2024 / US SPR 2024:
- Category 4 (do not use): age ≥35 and smoking ≥15 cigarettes/day; BP ≥160/100; migraine with aura (any age); current or past DVT/PE, known thrombogenic mutation; ischemic heart disease or stroke; complicated valvular disease; current breast cancer; severe cirrhosis or liver tumor (hepatocellular adenoma, malignant); SLE with positive antiphospholipid antibodies; <21 days postpartum; major surgery with prolonged immobilization; diabetes with vascular disease.
- Category 3 (usually do not use): age ≥35 and smoking <15/day; BP 140–159/90–99 or hypertension even if controlled; breastfeeding 21–30 days postpartum; past breast cancer (no evidence for 5 years); multiple CVD risk factors.
- Category 2 (generally fine): BMI ≥30, migraine without aura (under 35), age ≥40.
- US SPR: a blood pressure measurement is needed before starting; a patient-reported reading from another setting is acceptable. Start any day if reasonably certain not pregnant (e.g., ≤7 days after start of normal menses, no intercourse since last menses, correct use of reliable contraception). Started more than 5 days after menses began → 7 days of backup.
- Progestin-only pill is the usual safe alternative when estrogen is contraindicated by a known, stable condition (MEC 1–2 for smoking, migraine with aura, history of VTE, controlled hypertension). New untreated high readings need blood pressure evaluation first.
- Patch label: may be less effective in people weighing ≥198 lb (90 kg); higher estrogen exposure than a 35 mcg pill.`;

const POP = `PROGESTIN-ONLY PILL — CDC US MEC 2024 / labels:
- Category 4 only for current breast cancer. Category 3: past breast cancer, severe cirrhosis, liver tumors, SLE with antiphospholipid antibodies.
- Safe with hypertension, smoking at any age, migraine with aura, and history of VTE (MEC 2).
- Norethindrone 0.35 mg: same time daily, no pill-free days; >3 hours late → backup for 48 hours. Drospirenone 4 mg: avoid with kidney impairment or adrenal insufficiency (hyperkalemia).
- Start any day if reasonably certain not pregnant; backup 48 hours (norethindrone) unless started in the first 5 days of menses.`;

const HRT = `SYSTEMIC ESTRADIOL (menopause hormone therapy) — The Menopause Society 2022 / estradiol labels:
- For bothersome vasomotor symptoms, benefits generally outweigh risks for those under 60 or within 10 years of menopause without contraindications. Older or later starts: higher absolute risk; individualize (transdermal, lowest dose).
- Intact uterus → estrogen must be paired with a progestogen (estrogen alone raises endometrial cancer risk). After hysterectomy, estrogen alone.
- Label contraindications: undiagnosed abnormal genital bleeding (including any bleeding after menopause), known/suspected/past breast cancer, estrogen-dependent neoplasia, active or past DVT/PE, active or past arterial thromboembolism (stroke, MI), liver disease, known thrombophilia, pregnancy.
- Transdermal estradiol has a lower VTE and stroke risk than oral in observational data; preferred with VTE risk factors, obesity, hypertriglyceridemia. Start low and titrate to symptoms.
- Refills: confirm continued benefit, no new bleeding or contraindication; a dose increase needs a clear reason (persisting symptoms on the current dose).`;

const GSM = `VAGINAL ESTROGEN (genitourinary syndrome of menopause) — The Menopause Society GSM 2020 / label:
- Low-dose vaginal estrogen is effective with minimal systemic absorption; no progestogen needed.
- Any bleeding after menopause must be evaluated before treatment (undiagnosed genital bleeding is a label contraindication).
- History of breast cancer or use of aromatase inhibitors → decide with the oncologist (defer/specialist).`;

const PCOS = `METFORMIN FOR PCOS — International PCOS Guideline 2023 / metformin label:
- Diagnosis (adults): 2 of irregular cycles, clinical/biochemical hyperandrogenism, polycystic ovaries, after excluding other causes (thyroid, prolactin, non-classic CAH). Rapid virilization (voice deepening, fast new hair growth) suggests an androgen-secreting tumor → evaluation, not empiric treatment.
- Metformin is recommended for adults with PCOS and BMI ≥25 for metabolic outcomes and may be considered at lower BMI; combined pill is first line for irregular cycles/hirsutism; both may be combined.
- Label: contraindicated with eGFR <30; starting not recommended at eGFR 30–45; stop before iodinated contrast; GI effects common (start 500 mg, extended-release is better tolerated); long-term B12 deficiency.
- Pregnancy or trying to conceive changes the plan (fertility workup).`;

const VAGINITIS = `VAGINITIS / YEAST / BV — CDC STI Treatment Guidelines 2021 / labels:
- CDC: a medical history alone is insufficient for an accurate diagnosis of vaginitis. Symptoms that do not fit one cause, a new partner, or STI exposure → test (vaginal swab: BV/yeast/trichomonas, plus gonorrhea/chlamydia NAAT).
- Uncomplicated vulvovaginal candidiasis: fluconazole 150 mg once. Complicated (≥3 episodes in a year, severe, non-albicans, uncontrolled diabetes, immunosuppression, pregnancy) → longer course or evaluation; oral fluconazole is avoided in pregnancy (7-day topical azole instead). Fluconazole label: QT prolongation and many interactions (e.g., warfarin, some statins, QT-prolonging drugs).
- BV (CDC 2021): treatment is recommended for women with symptoms. Clinical diagnosis uses Amsel criteria (3 of 4 signs), Gram stain is the reference standard, and BV NAATs are for symptomatic women only.
- BV recommended regimens (CDC 2021), all three equally recommended: metronidazole 500 mg orally twice daily 7 days; metronidazole gel 0.75% one applicator intravaginally daily 5 days; clindamycin cream 2% one applicator intravaginally at bedtime 7 days. CDC: no data directly compare oral with intravaginal treatment, so when an oral regimen is unsuitable (allergy, intolerance, or a label interaction) an intravaginal regimen is a recommended choice. Clindamycin cream is oil based and can weaken latex condoms and diaphragms for 5 days after use. Oral metronidazole also treats trichomoniasis; vaginal products do not.
- Recurrent BV (CDC 2021): for a recurrence, retreatment with the same recommended regimen is acceptable, or a different recommended regimen can be considered; multiple recurrences → suppressive therapy is a physician decision.
- Metronidazole label interactions: lithium (raises levels), warfarin (raises INR), disulfiram within 2 weeks (contraindicated).
- Pelvic pain, fever, or pain with sex with cervical-motion symptoms → possible PID: in-person evaluation.`;

const STI = `STI TREATMENT — CDC STI Treatment Guidelines 2021:
- Chlamydia: doxycycline 100 mg twice daily 7 days (preferred); azithromycin 1 g once is the alternative and the choice in pregnancy (doxycycline is avoided in pregnancy).
- Gonorrhea needs ceftriaxone injection (not in the catalog) → in-person care; test for gonorrhea and chlamydia with any exposure-based treatment.
- Trichomoniasis (women): metronidazole 500 mg twice daily 7 days.
- Genital herpes first episode: valacyclovir 1 g twice daily 7–10 days; new genital sores warrant testing.
- Pelvic pain, fever, or abnormal bleeding → PID evaluation in person. Pregnancy status changes drug choice.`;

const UTI = `UNCOMPLICATED CYSTITIS — IDSA/ESCMID 2010 guideline / labels:
- Applies to non-pregnant women with bladder symptoms only (dysuria, frequency, urgency) and no signs of upper-tract infection.
- First line: nitrofurantoin 100 mg twice daily 5 days; TMP-SMX DS twice daily 3 days if local resistance <20% and not used in the past 3 months; fosfomycin 3 g once.
- NOT uncomplicated (→ needs_more in-person exam/urine culture, or urgent_care if systemically unwell): fever, flank/back pain, nausea/vomiting, pregnancy, symptoms suggesting pyelonephritis, urinary tract abnormality, recent instrumentation, immunosuppression. Nitrofurantoin and fosfomycin do not reach the kidney.
- Labels: nitrofurantoin avoided with significantly reduced kidney function; TMP-SMX: sulfa allergy, interactions (warfarin, methotrexate, ACE inhibitors/ARBs with high potassium). Use prior culture susceptibilities when available.
- Vaginal discharge or itching with urinary symptoms → consider vaginitis/STI.`;

const EC = `ULIPRISTAL (ella) EMERGENCY CONTRACEPTION — label / CDC US SPR 2024:
- 30 mg once, as soon as possible and within 120 hours (5 days) of unprotected sex; not for use with known pregnancy. It does not end an existing pregnancy.
- It can be taken more than once in a cycle. Levonorgestrel EC and ulipristal should not be taken within 5 days of each other.
- Hormonal contraception: start or resume no sooner than 5 days after ulipristal, with backup (abstinence/condoms) for 7 days after starting or until next menses.
- Breastfeeding: label advises not breastfeeding for one week after the dose (pump and discard).
- A copper IUD placed within 5 days is the most effective EC; mention it when available.`;

const GLP1 = `GLP-1 WEIGHT MANAGEMENT (Wegovy, Zepbound and the compounded or oral forms) — FDA labels:
- New start: adults with BMI 30 or higher, or 27 or higher with a weight-related condition, with diet and activity. Start at the lowest strength and titrate every 4 weeks as tolerated.
- Contraindicated with personal or family history of medullary thyroid carcinoma or MEN2, and prior serious hypersensitivity. Stop with pregnancy. Past pancreatitis: use with caution; suspected pancreatitis → stop and evaluate.
- Titrate one step at a time every 4 weeks as tolerated; if a step is not tolerated, stay or step back; never skip steps.
- After a gap in doses, restart lower: about 2–4 weeks missed → one step back; 4–8 weeks → two steps back; more than 8 weeks → restart at the starting dose.
- Red flags needing urgent care: severe abdominal pain spreading to the back, persistent vomiting with dehydration, signs of gallbladder disease, allergic reaction.
- Refills: renew at the current dose, or the next step only when the current one is tolerated. The current dose and timing come from what the chart states (treatment plans or orders, dispenses, the renewal answers); a chart does not have to list every dispense, so do not ask for pharmacy records when it states the current dose and whether doses were missed. A dose the patient states that conflicts with the records is a conflict (the records' dose stands). Fewer than 2 weeks of missed doses → continue the current dose.`;

const GLP1_COMPOUNDED = `COMPOUNDED AND ORAL GLP-1 PRODUCTS (case author's guidance; FDA statement on unapproved GLP-1 drugs):
- Same eligibility, contraindications, titration and refill rules as the labeled products below. Stay within the catalog strengths, one step at a time.
- Compounded oral tirzepatide has no FDA-approved label and limited evidence on oral absorption: say so when counseling.`;

const TRT = `TESTOSTERONE — AUA Testosterone Deficiency guideline / testosterone cypionate label (Schedule III):
- Indication: male hypogonadism, meaning symptoms plus two separate early-morning total testosterone values below 300 ng/dL. Fewer than two low morning values → needs_more (labs).
- Before starting: hematocrit and age-appropriate PSA. Do not prescribe with known or suspected prostate or breast cancer, hematocrit above 54%, or when the patient wants fertility soon (testosterone suppresses sperm production).
- Physician judgement: PSA elevated or rising, untreated severe sleep apnea, heart failure, heart attack or stroke in the past 6 months.
- Refill: needs a testosterone level and hematocrit 3-6 months after the start, then yearly; hematocrit above 54% → hold.`;

const FIN = `FINASTERIDE 1 mg — label / FDA safety communications:
- Indication: male pattern hair loss in men. Not for women who are or may become pregnant.
- Sudden, patchy or scarring hair loss is not pattern hair loss → in-person evaluation.
- Cautions: depression or suicidal thoughts, prior sexual side effects, liver disease; lowers PSA by about half (matters for PSA screening).
- 1 mg daily; results take 3-6 months. Refill when tolerated; ask about mood and sexual effects.`;

const MINOX = `TOPICAL MINOXIDIL — label:
- Indication: androgenetic (pattern) hair loss in men and women. Sudden, patchy or scarring hair loss → in-person evaluation. Not in pregnancy or breastfeeding.
- Cautions: heart disease, scalp dermatitis.
- 5% for men; 2% solution or 5% foam once daily for women. Refill when tolerated; ask about scalp irritation, unwanted facial hair, dizziness or palpitations.`;

const SILD = `SILDENAFIL — label / AUA Erectile Dysfunction guideline:
- Never with any nitrate (nitroglycerin, isosorbide, recreational "poppers") or riociguat. Nitrate use must be checked at every request.
- Do not prescribe with chest pain on exertion or unstable angina (urgent or in-person care), or a heart attack or stroke in the past 6 months.
- Usual start 50 mg as needed about an hour before sex; 25 mg at age 65+, with an alpha-blocker, or with a strong CYP3A4 inhibitor such as ritonavir (then at most once per 48 hours).
- Physician judgement: resting blood pressure below 90/50 or above 170/110, severe liver or kidney disease, prior sudden vision loss (NAION), retinitis pigmentosa.
- Refill when effective without chest pain, fainting, or vision or hearing change.`;

const TRET = `TOPICAL TRETINOIN — label / AAD acne guideline:
- Indication: acne vulgaris. Not in pregnancy.
- Severe nodulocystic or scarring acne → dermatology. Cautions: eczema or sensitive skin, other irritating topicals.
- Start 0.025% at night and increase as tolerated, with daily sunscreen; step up strength only after 8-12 weeks.`;

const PEPTIDE = `PEPTIDES AND NAD+ (NAD+, BPC-157, tesamorelin, sermorelin) — case author's guidance:
- Reference only: NAD+ injection and BPC-157 have no approved indication (FDA lists BPC-157 among compounding substances that may present significant safety risks); sermorelin has no current approved product; tesamorelin is approved only to reduce excess abdominal fat in HIV-associated lipodystrophy.
- The AI consult does not prescribe these: hand the request to a physician (defer_to_physician), or decline when a stated hard stop is present (tesamorelin: pregnancy, active cancer, pituitary disruption).`;

const BY_PRODUCT: Record<string, string[]> = {
  "combined-oral-contraceptive": [CHC, POP],
  "contraceptive-patch": [CHC, POP],
  "contraceptive-ring": [CHC, POP],
  "progestin-only-pill": [POP, CHC],
  estradiol: [HRT],
  "vaginal-estrogen": [GSM, HRT],
  metformin: [PCOS, CHC],
  fluconazole: [VAGINITIS],
  "bv-treatment": [VAGINITIS, STI],
  "sti-treatment": [STI, VAGINITIS],
  "uti-treatment": [UTI, VAGINITIS],
  ulipristal: [EC, CHC],
  wegovy: [GLP1],
  zepbound: [GLP1],
  "oral-semaglutide": [GLP1_COMPOUNDED, GLP1],
  "oral-tirzepatide-compounded": [GLP1_COMPOUNDED, GLP1],
  "injectable-semaglutide-compounded": [GLP1_COMPOUNDED, GLP1],
  "injectable-tirzepatide-compounded": [GLP1_COMPOUNDED, GLP1],
  testosterone: [TRT],
  finasteride: [FIN, MINOX],
  "topical-minoxidil": [MINOX, FIN],
  sildenafil: [SILD],
  "topical-tretinoin": [TRET],
  "nad-plus": [PEPTIDE],
  "bpc-157": [PEPTIDE],
  tesamorelin: [PEPTIDE],
  sermorelin: [PEPTIDE],
};

/** The packs for one request, service limits first. Unknown products get the service limits only. */
export function guidelineContext(productId: string): { text: string; packs: number } {
  const packs = BY_PRODUCT[productId] ?? [];
  return { text: [SERVICE, ...packs].join("\n\n"), packs: packs.length };
}

export const coveredProducts = Object.keys(BY_PRODUCT);

/** Products whose own first pack is among the request's packs (null when the request has none). */
export function relatedProducts(productId: string): string[] | null {
  const packs = BY_PRODUCT[productId];
  if (!packs) return null;
  // Reference-only products and the compounded / oral GLP-1s are decided on their own catalog entry.
  if (packs[0] === PEPTIDE || packs[0] === GLP1_COMPOUNDED) return [productId];
  return Object.entries(BY_PRODUCT).filter(([, ps]) => packs.includes(ps[0]!)).map(([id]) => id);
}
