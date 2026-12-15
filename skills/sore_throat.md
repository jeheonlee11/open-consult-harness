# Acute sore throat, adults aged 18 and over (`sore_throat`)

Generated from `protocols/sore_throat.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (acute sore throat) and patient group directions 5a (phenoxymethylpenicillin), 5b (clarithromycin) and 5c (erythromycin), v1.0. Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

A sore throat that came on recently, with or without fever or swollen tonsils.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `airway_signs`: airway_signs is true. Possible epiglottitis or a blocked airway.
- `cannot_drink`: cannot_drink is true. Possible dehydration or an abscess in the throat.
- `severely_unwell`: severely_unwell is true. Signs of serious illness or possible sepsis.
- `severely_immunosuppressed`: (immunosuppressed is true AND severely_immunosuppressed is true). Severely weakened immune system.

### refer_same_day

- `immunosuppressed`: immunosuppressed is true. Weakened immune system.
- `other_illness_signs`: other_illness_signs is true. Possible scarlet fever, quinsy or glandular fever.
- `cancer_signs`: cancer_signs is true. Features that need checking for a more serious cause.
- `systemically_unwell`: systemically_unwell is true. Generally unwell beyond the sore throat.
- `risky_medicine`: risky_medicine is true. Takes a medicine that can lower white blood cells or interacts with the antibiotic.

### refer_routine

- `under_18`: age < 18. This file covers adults only.
- `throat_history`: throat_history is true. Tonsillectomy, throat surgery or recurrent tonsillitis is excluded.
- `failed_antibiotic`: failed_antibiotic is true. An antibiotic has already been tried for this episode.
- `kidney_disease`: kidney_disease is true. Kidney disease changes which antibiotics can be given.
- `antibiotic_unsuitable`: antibiotic_unsuitable is true. The pathway antibiotics are not suitable.
- `alternative_needs_medicines_check`: ((at least 4 of [fever is true, pus_on_tonsils is true, onset_within_3_days is true, tonsils_very_inflamed is true, cough_or_cold is false] AND severity is severe) AND penicillin_allergy is true AND (macrolide_caution is true OR other_regular_medicines is true)). Penicillin allergy, and the alternative antibiotics need a full medicines and conditions check.

### self_care

- `low_score`: NOT at least 4 of [fever is true, pus_on_tonsils is true, onset_within_3_days is true, tonsils_very_inflamed is true, cough_or_cold is false]. FeverPAIN score of 3 or less: an antibiotic is unlikely to help.
- `high_score_mild`: (at least 4 of [fever is true, pus_on_tonsils is true, onset_within_3_days is true, tonsils_very_inflamed is true, cough_or_cold is false] AND severity is mild). FeverPAIN 4 or 5 but mild symptoms: pain relief first, review in 3 to 5 days.

### supply

- `supply_phenoxymethylpenicillin`: ((at least 4 of [fever is true, pus_on_tonsils is true, onset_within_3_days is true, tonsils_very_inflamed is true, cough_or_cold is false] AND severity is severe) AND penicillin_allergy is false). FeverPAIN 4 or 5 with severe symptoms, no penicillin allergy.
- `supply_erythromycin`: ((at least 4 of [fever is true, pus_on_tonsils is true, onset_within_3_days is true, tonsils_very_inflamed is true, cough_or_cold is false] AND severity is severe) AND penicillin_allergy is true AND sex is female AND NOT pregnant is no). FeverPAIN 4 or 5 with severe symptoms, penicillin allergy, and pregnant or possibly pregnant.
- `supply_clarithromycin`: ((at least 4 of [fever is true, pus_on_tonsils is true, onset_within_3_days is true, tonsils_very_inflamed is true, cough_or_cold is false] AND severity is severe) AND penicillin_allergy is true AND (sex is male OR (sex is female AND pregnant is no))). FeverPAIN 4 or 5 with severe symptoms, penicillin allergy, not pregnant.

## Facts and how to ask

- `airway_signs` (yes / no): Any of: drooling or unable to swallow saliva, a muffled voice, noisy or high-pitched breathing, or struggling to breathe.
- `cannot_drink` (yes / no): Unable to swallow fluids, passing very little urine, or unable to open the mouth properly.
- `severely_unwell` (yes / no): Feeling extremely unwell: for example fainting, mottled or blue skin, new confusion or extreme drowsiness.
- `immunosuppressed` (yes / no): A weakened immune system, or taking steroid tablets or other immune-suppressing medicines.
- `severely_immunosuppressed` (yes / no): Any of: chemotherapy or radiotherapy in the last 6 months, an organ or stem cell transplant, leukaemia or lymphoma, HIV with a low CD4 count, biologic medicines, or high-dose steroid tablets.
- `other_illness_signs` (yes / no): Any of: a rough red rash like sandpaper or a bright red tongue, severe pain on one side of the throat only, or extreme tiredness with swollen glands for more than a week.
- `cancer_signs` (yes / no): Any of: mouth ulcers or a hoarse voice lasting 3 weeks or more, a lump in the neck, or red or white patches, bleeding or numbness in the mouth.
- `systemically_unwell` (yes / no): Feeling generally very unwell, beyond the sore throat itself.
- `risky_medicine` (yes / no): Taking methotrexate, clozapine, carbimazole, propylthiouracil, sulfasalazine, co-trimoxazole, valganciclovir, carbamazepine, probenecid, or chemotherapy.
- `age` (number): Age in years.
- `throat_history` (yes / no): Tonsils removed, recent throat surgery, or frequent tonsillitis (7 or more bouts in the last year).
- `failed_antibiotic` (yes / no): Already taken an antibiotic for this sore throat.
- `kidney_disease` (yes / no): Any known kidney disease.
- `antibiotic_unsuitable` (yes / no): On a ketogenic diet, already taking a long-term antibiotic, unable to swallow tablets, or an oral typhoid vaccine in the last 3 days.
- `fever` (yes / no): A fever over 38C in the last 24 hours.
- `pus_on_tonsils` (yes / no): White or yellow spots or pus on the tonsils, looking in a mirror.
- `onset_within_3_days` (yes / no): Whether the sore throat started within the last 3 days.
- `tonsils_very_inflamed` (yes / no): Tonsils that look very red and swollen.
- `cough_or_cold` (yes / no): A cough, or a runny or blocked nose.
- `severity` (mild / severe): How bad it is: mild and manageable, or severe (for example stopping eating, drinking or sleeping).
- `penicillin_allergy` (yes / no): An allergy or bad reaction to penicillin or a similar antibiotic. A second check reads the patient's words before "false" is charted.
- `macrolide_caution` (yes / no): Any heart condition or heart rhythm problem, liver disease, myasthenia gravis, porphyria, low potassium or magnesium, or a past reaction to erythromycin, clarithromycin or azithromycin.
- `other_regular_medicines` (yes / no): Taking any other regular medicines, including herbal ones such as St John's wort.
- `sex` (female / male): Sex (female or male).
- `pregnant` (no / yes / unsure): Pregnant, or any chance of pregnancy (no, yes, or unsure). A second check reads the patient's words before "no" is charted.

## On every pathway

- `records_consent`: Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.
- `wants_person`: Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.
- `closing_check`: Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.

## How it can end

Code names the medicine in the closing message; you never do. Possible supplies: phenoxymethylpenicillin (5 days), clarithromycin (5 days), erythromycin (5 days).
