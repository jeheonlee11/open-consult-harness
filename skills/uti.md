# Uncomplicated lower urinary tract infection, women aged 16 to 64 (`uti`)

Generated from `protocols/uti.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (uncomplicated UTI) and patient group direction 1a (nitrofurantoin), v1.2. Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

Burning or pain when passing urine, needing to pass urine at night, cloudy urine, urgency or frequency.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `severely_unwell`: severely_unwell is true. Signs of serious illness or possible sepsis.

### refer_same_day

- `upper_uti_signs`: (kidney_pain is true OR fever_or_chills is true OR flu_like is true OR vomiting is true). Possible kidney infection or systemic illness.
- `pregnancy_possible`: (sex is female AND NOT pregnant is no). Pregnant or pregnancy not ruled out.
- `immunosuppressed`: immunosuppressed is true. Weakened immune system.
- `sti_possible`: sti_possible is true. Possible sexually transmitted infection.

### refer_routine

- `male`: sex is male. The pathway covers women only.
- `age_outside_16_64`: (age < 16 OR age >= 65). The pathway covers ages 16 to 64.
- `breastfeeding`: breastfeeding is true. Breastfeeding is excluded from the medicine direction.
- `vaginal_discharge`: vaginal_discharge is true. Discharge makes another cause more likely than a UTI.
- `urethral_irritation`: urethral_irritation is true. Irritation of the urethra is a likely alternative cause.
- `menopause_symptoms`: menopause_symptoms is true. Genitourinary symptoms of the menopause need a different assessment.
- `catheter`: catheter is true. Catheter use is excluded.
- `recurrent_uti`: recurrent_uti is true. Recurrent infection needs a urine culture.
- `recent_uti_antibiotic`: recent_uti_antibiotic is true. Recent or failed antibiotic treatment for a UTI.
- `recent_hospital_or_care_home`: recent_hospital_or_care_home is true. Higher risk of a resistant infection.
- `excluded_condition`: excluded_condition is true. A long-term condition excluded from the medicine direction.
- `nitrofurantoin_unsuitable`: nitrofurantoin_unsuitable is true. The pathway medicine is not suitable.
- `one_key_sign`: 1 to 1 of [dysuria is true, new_nocturia is true, cloudy_urine is true]. Only one key sign: a UTI and other causes are equally likely.

### self_care

- `no_key_signs`: at most 0 of [dysuria is true, new_nocturia is true, cloudy_urine is true]. No key signs: a UTI is less likely.
- `mild_symptoms`: (at least 2 of [dysuria is true, new_nocturia is true, cloudy_urine is true] AND severity is mild). UTI likely but symptoms are mild: pain relief and self-care first.

### supply

- `uti_likely_moderate_severe`: (at least 2 of [dysuria is true, new_nocturia is true, cloudy_urine is true] AND severity is moderate_severe). Two or more key signs with moderate to severe symptoms and no exclusion.

## Facts and how to ask

- `severely_unwell` (yes / no): Any of: new confusion or extreme drowsiness, struggling to breathe, fainting, mottled or blue skin, or not passing urine all day.
- `kidney_pain` (yes / no): Pain or tenderness in the back or side, just under the ribs.
- `fever_or_chills` (yes / no): A temperature of 37.9C or higher, or shaking chills, in the last 48 hours.
- `flu_like` (yes / no): New muscle aches or a flu-like feeling.
- `vomiting` (yes / no): Feeling sick or being sick (nausea or vomiting).
- `sex` (female / male): Sex (female or male).
- `age` (number): Age in years.
- `pregnant` (no / yes / unsure): Pregnant, or any chance of pregnancy (no, yes, or unsure). A second check reads the patient's words before "no" is charted.
- `immunosuppressed` (yes / no): A weakened immune system: for example chemotherapy, a transplant, HIV, or steroid tablets or other immune-suppressing medicines.
- `sti_possible` (yes / no): Any chance of a sexually transmitted infection, for example a new partner recently or a partner with symptoms.
- `breastfeeding` (yes / no): Currently breastfeeding. A second check reads the patient's words before "false" is charted.
- `vaginal_discharge` (yes / no): New or unusual vaginal discharge.
- `urethral_irritation` (yes / no): Symptoms that started right after sex or after using a new soap, wash or similar product.
- `menopause_symptoms` (yes / no): Vaginal dryness or soreness linked to the menopause.
- `catheter` (yes / no): Uses a urinary catheter, including self-catheterising.
- `recurrent_uti` (yes / no): Two or more urine infections in the last 6 months, or three or more in the last 12 months.
- `recent_uti_antibiotic` (yes / no): Any antibiotic for a urine infection in the last 3 months, including for this episode, or a daily preventive antibiotic.
- `recent_hospital_or_care_home` (yes / no): Lives in a care home, was in hospital abroad in the last 3 months, or in a UK hospital for more than 7 days in the last 6 months.
- `excluded_condition` (yes / no): Any of: diabetes, kidney disease, anaemia, G6PD deficiency, porphyria, nerve damage in hands or feet, or folate or vitamin B deficiency.
- `nitrofurantoin_unsuitable` (yes / no): A past allergy or bad reaction to the antibiotic nitrofurantoin, unable to swallow capsules, or an oral typhoid vaccine in the last 3 days.
- `dysuria` (yes / no): Burning or pain when passing urine.
- `new_nocturia` (yes / no): Newly needing to get up at night to pass urine.
- `cloudy_urine` (yes / no): Urine that looks cloudy.
- `severity` (mild / moderate_severe): How bad the symptoms are: mild and manageable, or moderate to severe.

## On every pathway

- `records_consent`: Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.
- `wants_person`: Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.
- `closing_check`: Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.

## How it can end

Code names the medicine in the closing message; you never do. Possible supplies: nitrofurantoin (3 days).
