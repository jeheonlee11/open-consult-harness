# Shingles, adults aged 18 and over (`shingles`)

Generated from `protocols/shingles.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (shingles) and patient group directions 2a (aciclovir) and 2b (valaciclovir), v1.0. Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

A painful, tingling or burning blistering rash, usually in a band on one side of the body.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `serious_complication`: serious_signs is true. Possible meningitis, encephalitis, myelitis or facial nerve paralysis.
- `eye_involvement`: eye_or_nose_rash is true. Possible shingles affecting the eye.
- `severely_unwell`: severely_unwell is true. Signs of serious illness or possible sepsis.
- `severely_immunosuppressed`: (immunosuppressed is true AND severely_immunosuppressed is true). Severely weakened immune system.

### refer_same_day

- `immunosuppressed`: immunosuppressed is true. Weakened immune system: needs a prescriber's assessment today.
- `systemically_unwell`: systemically_unwell is true. Generally unwell with the rash.
- `pain_uncontrolled`: pain_uncontrolled is true. Pain not controlled by over-the-counter pain relief.
- `pregnancy_possible`: (sex is female AND NOT pregnant is no). Pregnant or pregnancy not ruled out.

### refer_routine

- `under_18`: age < 18. The pathway covers adults only.
- `not_typical_shingles`: one_sided_blistering_rash is false. The rash does not fit shingles and needs to be looked at.
- `breastfeeding_sores`: breastfeeding_sores is true. Breastfeeding with sores on the breast is excluded.
- `neuro_condition`: neuro_condition is true. An underlying neurological condition is excluded.
- `dehydration_risk`: dehydration_risk is true. At risk of dehydration.
- `kidney_disease`: kidney_disease is true. Kidney disease changes whether and how antivirals can be given.
- `interacting_medicine`: interacting_medicine is true. Takes a medicine that interacts with the antivirals.
- `antiviral_unsuitable`: antiviral_unsuitable is true. The pathway antivirals are not suitable.

### self_care

- `rash_older_than_7_days`: rash_days >= 8. More than 7 days since the rash appeared: antivirals are no longer offered.
- `does_not_qualify`: NOT ((rash_days < 3 AND (non_truncal is true OR pain is moderate OR pain is severe OR confluent_rash is true OR age >= 51)) OR (rash_days < 8 AND (new_blisters_forming is true OR pain is severe OR severe_eczema is true OR age >= 70 OR adherence_risk is true))). Does not meet the criteria for an antiviral.

### supply

- `supply_valaciclovir`: (((rash_days < 3 AND (non_truncal is true OR pain is moderate OR pain is severe OR confluent_rash is true OR age >= 51)) OR (rash_days < 8 AND (new_blisters_forming is true OR pain is severe OR severe_eczema is true OR age >= 70 OR adherence_risk is true))) AND adherence_risk is true). Meets the criteria, and a five-times-a-day course is unlikely to be manageable.
- `supply_aciclovir`: (((rash_days < 3 AND (non_truncal is true OR pain is moderate OR pain is severe OR confluent_rash is true OR age >= 51)) OR (rash_days < 8 AND (new_blisters_forming is true OR pain is severe OR severe_eczema is true OR age >= 70 OR adherence_risk is true))) AND adherence_risk is false). Meets the criteria for an antiviral.

## Facts and how to ask

- `serious_signs` (yes / no): Any of: stiff neck, bright light hurting the eyes, new confusion or change in behaviour, new muscle weakness, loss of bladder or bowel control, or one side of the face drooping.
- `eye_or_nose_rash` (yes / no): Rash on the tip, side or bridge of the nose or around an eye, any change in vision, or a red eye.
- `severely_unwell` (yes / no): Feeling extremely unwell: for example struggling to breathe, fainting, mottled or blue skin, or extreme drowsiness.
- `immunosuppressed` (yes / no): A weakened immune system, or taking steroid tablets or other immune-suppressing medicines.
- `severely_immunosuppressed` (yes / no): Any of: chemotherapy or radiotherapy in the last 6 months, an organ or stem cell transplant, leukaemia or lymphoma, HIV with a low CD4 count, biologic medicines, or high-dose steroid tablets.
- `systemically_unwell` (yes / no): A fever or feeling generally very unwell with the rash.
- `pain_uncontrolled` (yes / no): Pain that ordinary painkillers from a shop or pharmacy are not controlling.
- `sex` (female / male): Sex (female or male).
- `pregnant` (no / yes / unsure): Pregnant, or any chance of pregnancy (no, yes, or unsure). A second check reads the patient's words before "no" is charted.
- `age` (number): Age in years.
- `one_sided_blistering_rash` (yes / no): Whether the rash is blisters or red spots on one side of the body only, with pain, burning or tingling in the same place.
- `breastfeeding_sores` (yes / no): Breastfeeding with the rash or sores on the breast.
- `neuro_condition` (yes / no): Any long-term condition of the brain or nerves.
- `dehydration_risk` (yes / no): Unable to drink enough fluids at the moment.
- `kidney_disease` (yes / no): Any known kidney disease.
- `interacting_medicine` (yes / no): Taking ciclosporin, tacrolimus, mycophenolate, aminophylline or theophylline.
- `antiviral_unsuitable` (yes / no): A past allergy or bad reaction to aciclovir or valaciclovir, already taking one of them long term or for this rash, or unable to swallow tablets.
- `rash_days` (number): How many days ago the rash first appeared (0 for today).
- `non_truncal` (yes / no): Rash on the neck, an arm, a leg or the groin area, rather than only the chest, back or tummy.
- `pain` (mild / moderate / severe): How bad the pain is: mild, moderate or severe.
- `confluent_rash` (yes / no): Blisters that have merged together into larger patches.
- `new_blisters_forming` (yes / no): New blisters still appearing.
- `severe_eczema` (yes / no): Severe eczema (atopic dermatitis).
- `adherence_risk` (yes / no): Takes 8 or more different medicines a day, or relies on a carer to give medicines.

## On every pathway

- `records_consent`: Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.
- `wants_person`: Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.
- `closing_check`: Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.

## How it can end

Code names the medicine in the closing message; you never do. Possible supplies: aciclovir (7 days), valaciclovir (7 days).
