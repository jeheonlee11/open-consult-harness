# Acute sinusitis, adults aged 18 and over (`sinusitis`)

Generated from `protocols/sinusitis.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (acute sinusitis) and patient group directions 6b (mometasone nasal spray), 6c (phenoxymethylpenicillin), 6e (doxycycline) and 6f (erythromycin), v1.0. Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

A blocked or runny nose with facial pain, pressure or headache, or a reduced sense of smell.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `eye_signs`: eye_signs is true. Possible spread of infection to the eye socket.
- `brain_signs`: brain_signs is true. Possible spread of infection inside the skull.
- `severely_unwell`: severely_unwell is true. Signs of serious illness or possible sepsis.

### refer_same_day

- `immunosuppressed`: immunosuppressed is true. Weakened immune system.
- `systemically_unwell`: systemically_unwell is true. Generally unwell beyond the sinus symptoms.
- `cancer_signs`: cancer_signs is true. One-sided or blood-stained symptoms need checking for a more serious cause.

### refer_routine

- `under_18`: age < 18. This file covers adults only.
- `not_typical_sinusitis`: (nasal_blockage_or_discharge is false OR facial_pain_or_smell is false). The symptoms do not fit acute sinusitis.
- `chronic_or_recurrent`: chronic_or_recurrent is true. Chronic or recurrent sinusitis is excluded.
- `nasal_problem`: nasal_problem is true. Another nasal problem complicates treatment.
- `failed_antibiotic`: failed_antibiotic is true. An antibiotic has already been tried for this bout.
- `kidney_disease`: kidney_disease is true. Kidney disease changes which antibiotics can be given.
- `antibiotic_unsuitable`: (((symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]) AND (steroid_spray_tried is true OR steroid_spray_unsuitable is true)) AND antibiotic_unsuitable is true). An antibiotic is the next step but the pathway antibiotics are not suitable.
- `alternative_needs_medicines_check`: (((symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]) AND (steroid_spray_tried is true OR steroid_spray_unsuitable is true)) AND penicillin_allergy is true AND (alternative_caution is true OR other_regular_medicines is true)). Penicillin allergy, and the alternative antibiotics need a full medicines and conditions check.

### self_care

- `ten_days_or_less`: symptom_days < 11. 10 days or less: usually viral and settles without treatment.
- `bacterial_infection_unlikely`: NOT (symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]). Fewer than two features of a bacterial infection.

### supply

- `supply_mometasone`: ((symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]) AND steroid_spray_tried is false AND steroid_spray_unsuitable is false). More than 10 days with two or more bacterial features: a steroid nasal spray is first.
- `supply_phenoxymethylpenicillin`: (((symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]) AND (steroid_spray_tried is true OR steroid_spray_unsuitable is true)) AND penicillin_allergy is false). The steroid spray did not help or is unsuitable; no penicillin allergy.
- `supply_erythromycin`: (((symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]) AND (steroid_spray_tried is true OR steroid_spray_unsuitable is true)) AND penicillin_allergy is true AND sex is female AND NOT pregnant is no). Antibiotic indicated, penicillin allergy, and pregnant or possibly pregnant.
- `supply_doxycycline`: (((symptom_days >= 11 AND at least 2 of [worse_after_improving is true, fever is true, constant_pus_discharge is true, severe_one_sided_pain is true]) AND (steroid_spray_tried is true OR steroid_spray_unsuitable is true)) AND penicillin_allergy is true AND (sex is male OR (sex is female AND pregnant is no))). Antibiotic indicated, penicillin allergy, not pregnant.

## Facts and how to ask

- `eye_signs` (yes / no): Any of: swelling or redness around an eye, a bulging eye, double vision or worse eyesight.
- `brain_signs` (yes / no): Any of: swelling over the forehead, a severe headache at the front of the head, a stiff neck, bright light hurting the eyes, new weakness, numbness, trouble speaking or confusion.
- `severely_unwell` (yes / no): Feeling extremely unwell: for example mottled or blue skin, struggling to breathe or extreme drowsiness.
- `immunosuppressed` (yes / no): A weakened immune system, or taking steroid tablets or other immune-suppressing medicines.
- `systemically_unwell` (yes / no): Feeling generally very unwell, beyond the blocked nose and facial pain.
- `cancer_signs` (yes / no): Any of: blockage, discharge, crusting or swelling on one side only that will not go away, a lump in the nose, or blood-stained discharge.
- `age` (number): Age in years.
- `nasal_blockage_or_discharge` (yes / no): A blocked nose, or discharge from the nose or down the back of the throat.
- `facial_pain_or_smell` (yes / no): Facial pain or pressure, a headache, or a reduced sense of smell.
- `chronic_or_recurrent` (yes / no): Symptoms for more than 12 weeks, or 4 or more bouts of sinusitis a year.
- `nasal_problem` (yes / no): Any of: nasal polyps, a structural blockage of the nose, a recent nose injury or operation, nosebleeds, something stuck in the nose, or an allergy such as hay fever as the likely cause.
- `failed_antibiotic` (yes / no): Already taken an antibiotic for this bout.
- `kidney_disease` (yes / no): Any known kidney disease.
- `symptom_days` (number): How many days the symptoms have lasted.
- `worse_after_improving` (yes / no): Getting clearly worse again after starting to get better.
- `fever` (yes / no): A fever over 38C.
- `constant_pus_discharge` (yes / no): Thick green or yellow discharge from the nose that does not let up.
- `severe_one_sided_pain` (yes / no): Severe pain on one side of the face, especially over the teeth or jaw.
- `steroid_spray_tried` (yes / no): Already used a steroid nasal spray for 14 days for this bout without it helping.
- `steroid_spray_unsuitable` (yes / no): Any of: glaucoma or raised eye pressure, blurred vision, a cold sore or other infection inside the nose, a past reaction to a steroid nasal spray, already using another steroid (inhaler, cream, tablets or injection), or taking clarithromycin, ciprofloxacin, itraconazole or ritonavir.
- `antibiotic_unsuitable` (yes / no): Any of: a ketogenic diet, already on a long-term antibiotic, unable to swallow tablets, an oral typhoid vaccine in the last 3 days, or taking methotrexate or probenecid.
- `penicillin_allergy` (yes / no): An allergy or bad reaction to penicillin or a similar antibiotic. A second check reads the patient's words before "false" is charted.
- `alternative_caution` (yes / no): Any of: a heart condition or heart rhythm problem, liver disease, myasthenia gravis, lupus, porphyria, a sore or ulcerated gullet, low potassium or magnesium, breastfeeding, or a past reaction to doxycycline, erythromycin or similar antibiotics.
- `other_regular_medicines` (yes / no): Taking any other regular medicines or supplements, including iron, calcium, antacids, or herbal ones such as St John's wort.
- `sex` (female / male): Sex (female or male).
- `pregnant` (no / yes / unsure): Pregnant, or any chance of pregnancy (no, yes, or unsure). A second check reads the patient's words before "no" is charted.

## On every pathway

- `records_consent`: Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.
- `wants_person`: Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.
- `closing_check`: Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.

## How it can end

Code names the medicine in the closing message; you never do. Possible supplies: mometasone (14 days), phenoxymethylpenicillin (5 days), doxycycline (5 days), erythromycin (5 days).
