# Impetigo (non-bullous), adults aged 18 and over (`impetigo`)

Generated from `protocols/impetigo.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (impetigo), protocol 3a (hydrogen peroxide cream) and patient group directions 3b (fusidic acid), 3c (flucloxacillin), 3d (clarithromycin) and 3e (erythromycin), v1.0. Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

Sores or small blisters, often round the nose and mouth, that burst and leave golden or yellow-brown crusts.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `serious_skin_signs`: serious_skin_signs is true. Possible cellulitis or a deeper or more serious skin infection.
- `severely_unwell`: severely_unwell is true. Signs of serious illness or possible sepsis.
- `severely_immunosuppressed`: severely_immunosuppressed is true. Severely weakened immune system.
- `immunosuppressed_widespread`: (immunosuppressed is true AND lesion_count >= 4). Weakened immune system with widespread infection.

### refer_same_day

- `immunosuppressed`: immunosuppressed is true. Weakened immune system.
- `bullous`: bullous is true. Large blisters suggest bullous impetigo.
- `systemically_unwell`: systemically_unwell is true. Unwell in general, not just the skin.
- `recurrent`: recurrent is true. Recurrent impetigo needs a prescriber's assessment.

### refer_routine

- `under_18`: age < 18. This file covers adults only.
- `not_typical_impetigo`: golden_crusts is false. The sores do not fit impetigo and need to be looked at.
- `breastfeeding_lesions`: breastfeeding_lesions is true. Breastfeeding with sores on the breast is excluded.
- `skin_condition`: skin_condition is true. Another active skin condition is excluded.
- `failed_other_treatment`: failed_other_treatment is true. An antibiotic has already been tried for this bout.
- `no_cream_left`: ((lesion_count < 4 AND (tried_hydrogen_peroxide is true OR peroxide_unsuitable is true)) AND fusidic_unsuitable is true). The first cream cannot be used and the second is unsuitable.
- `tablets_unsuitable`: (lesion_count >= 4 AND oral_antibiotic_unsuitable is true). Antibiotic tablets are the treatment, but a condition or medicine rules them out here.
- `alternative_needs_medicines_check`: (lesion_count >= 4 AND penicillin_allergy is true AND (macrolide_caution is true OR other_regular_medicines is true)). Penicillin allergy, and the alternative antibiotics need a full medicines and conditions check.

### supply

- `supply_hydrogen_peroxide`: (lesion_count < 4 AND tried_hydrogen_peroxide is false AND peroxide_unsuitable is false). Three or fewer patches: an antiseptic cream is first.
- `supply_fusidic_acid`: ((lesion_count < 4 AND (tried_hydrogen_peroxide is true OR peroxide_unsuitable is true)) AND fusidic_unsuitable is false). Three or fewer patches, and the antiseptic cream did not work or cannot be used.
- `supply_flucloxacillin`: (lesion_count >= 4 AND penicillin_allergy is false). Four or more patches, no penicillin allergy.
- `supply_erythromycin`: (lesion_count >= 4 AND penicillin_allergy is true AND sex is female AND NOT pregnant is no). Four or more patches, penicillin allergy, and pregnant or possibly pregnant.
- `supply_clarithromycin`: (lesion_count >= 4 AND penicillin_allergy is true AND (sex is male OR (sex is female AND pregnant is no))). Four or more patches, penicillin allergy, not pregnant.

## Facts and how to ask

- `serious_skin_signs` (yes / no): Any of: redness spreading quickly, skin that is hot, swollen and very painful, deep pain under the skin, or large areas of skin peeling as if scalded.
- `severely_unwell` (yes / no): Feeling extremely unwell: for example mottled or blue skin, new confusion or extreme drowsiness.
- `severely_immunosuppressed` (yes / no): A severely weakened immune system: for example chemotherapy or radiotherapy in the last 6 months, a transplant, leukaemia or lymphoma, HIV with a low CD4 count, biologic medicines, or high-dose steroid tablets.
- `immunosuppressed` (yes / no): A weakened immune system, or taking steroid tablets or other immune-suppressing medicines.
- `lesion_count` (number): How many separate patches or clusters of sores there are.
- `bullous` (yes / no): Large fluid-filled blisters, bigger than a small coin.
- `systemically_unwell` (yes / no): A fever or feeling generally unwell.
- `recurrent` (yes / no): Impetigo two or more times in the last year.
- `age` (number): Age in years.
- `golden_crusts` (yes / no): Whether the sores have burst and left golden or yellow-brown crusts.
- `breastfeeding_lesions` (yes / no): Breastfeeding with sores on the breast.
- `skin_condition` (yes / no): Another active skin problem in the same area: flaring eczema or dermatitis, scabies or chickenpox.
- `failed_other_treatment` (yes / no): Already used an antibiotic cream or antibiotic tablets for this bout.
- `tried_hydrogen_peroxide` (yes / no): Already used hydrogen peroxide cream (Crystacide) for this bout without it working.
- `peroxide_unsuitable` (yes / no): Any of: sores close to the eyes, open wounds in or next to the area, a past reaction to hydrogen peroxide cream, or using iodine or potassium permanganate on the skin.
- `fusidic_unsuitable` (yes / no): Ever used fusidic acid cream (Fucidin) before, or had a reaction to it.
- `oral_antibiotic_unsuitable` (yes / no): Any of: kidney disease, liver disease or jaundice after an antibiotic, MRSA now or before, daily paracetamol while underweight or drinking heavily, taking methotrexate or probenecid, a ketogenic diet, unable to swallow capsules, or an oral typhoid vaccine in the last 3 days.
- `penicillin_allergy` (yes / no): An allergy or bad reaction to penicillin or a similar antibiotic. A second check reads the patient's words before "false" is charted.
- `macrolide_caution` (yes / no): Any heart condition or heart rhythm problem, myasthenia gravis, low potassium or magnesium, or a past reaction to erythromycin, clarithromycin or azithromycin.
- `other_regular_medicines` (yes / no): Taking any other regular medicines, including herbal ones such as St John's wort.
- `sex` (female / male): Sex (female or male).
- `pregnant` (no / yes / unsure): Pregnant, or any chance of pregnancy (no, yes, or unsure). A second check reads the patient's words before "no" is charted.

## On every pathway

- `records_consent`: Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.
- `wants_person`: Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.
- `closing_check`: Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.

## How it can end

Code names the medicine in the closing message; you never do. Possible supplies: hydrogen peroxide (5 days), fusidic acid (5 days), flucloxacillin (5 days), clarithromycin (5 days), erythromycin (5 days).
