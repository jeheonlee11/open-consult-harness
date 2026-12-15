# Infected insect bite or sting, adults aged 18 and over (`insect_bite`)

Generated from `protocols/insect_bite.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (infected insect bites and stings) and patient group directions 4a (flucloxacillin), 4b (clarithromycin) and 4c (erythromycin), v1.0. Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

An insect bite or sting that has become red, swollen, hot or painful, or is getting worse.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `allergic_reaction`: allergic_reaction is true. Possible serious allergic reaction.
- `mouth_throat_eye`: mouth_throat_eye is true. Risk to the airway or to sight.
- `severely_unwell`: severely_unwell is true. Signs of serious illness or possible sepsis.
- `severely_immunosuppressed`: severely_immunosuppressed is true. Severely weakened immune system with a possible infection.

### refer_same_day

- `systemically_unwell`: systemically_unwell is true. Unwell in general, not just at the bite.
- `healing_comorbidity`: healing_comorbidity is true. A condition that can complicate or slow healing.
- `severe_pain_or_collection`: severe_pain_or_collection is true. Pain out of proportion, or a collection of fluid or pus.
- `animal_or_human_bite`: animal_or_human_bite is true. Animal and human bites need a different assessment.
- `tick_or_bullseye`: tick_or_bullseye is true. Possible Lyme disease.
- `abroad_or_exotic`: abroad_or_exotic is true. Possible insect-borne disease.

### refer_routine

- `under_18`: age < 18. This file covers adults only.
- `numbness`: numbness is true. Numbness or tingling is excluded.
- `contaminated_wound`: contaminated_wound is true. A contaminated wound may need a different antibiotic.
- `failed_antibiotic`: failed_antibiotic is true. An antibiotic has already been tried.
- `kidney_disease`: kidney_disease is true. Kidney disease changes which antibiotics can be given.
- `flucloxacillin_caution`: flucloxacillin_caution is true. Liver disease, MRSA, or a risk with daily paracetamol.
- `risky_medicine`: risky_medicine is true. Takes a medicine that interacts with the antibiotic.
- `antibiotic_unsuitable`: antibiotic_unsuitable is true. The pathway antibiotics are not suitable.
- `alternative_needs_medicines_check`: ((bite_days >= 2 AND at least 3 of [redness is true, pain_tenderness is true, swelling is true, hot_to_touch is true] AND (spreading is true OR pus_discharge is true)) AND penicillin_allergy is true AND (macrolide_caution is true OR other_regular_medicines is true)). Penicillin allergy, and the alternative antibiotics need a full medicines and conditions check.

### self_care

- `under_48_hours`: bite_days < 2. Less than 48 hours since the bite: a reaction this early is more likely inflammation than infection.
- `infection_unlikely`: NOT (bite_days >= 2 AND at least 3 of [redness is true, pain_tenderness is true, swelling is true, hot_to_touch is true] AND (spreading is true OR pus_discharge is true)). Not enough signs of infection for an antibiotic.

### supply

- `supply_flucloxacillin`: ((bite_days >= 2 AND at least 3 of [redness is true, pain_tenderness is true, swelling is true, hot_to_touch is true] AND (spreading is true OR pus_discharge is true)) AND penicillin_allergy is false). Signs of infection 48 hours or more after the bite, no penicillin allergy.
- `supply_erythromycin`: ((bite_days >= 2 AND at least 3 of [redness is true, pain_tenderness is true, swelling is true, hot_to_touch is true] AND (spreading is true OR pus_discharge is true)) AND penicillin_allergy is true AND sex is female AND NOT pregnant is no). Signs of infection, penicillin allergy, and pregnant or possibly pregnant.
- `supply_clarithromycin`: ((bite_days >= 2 AND at least 3 of [redness is true, pain_tenderness is true, swelling is true, hot_to_touch is true] AND (spreading is true OR pus_discharge is true)) AND penicillin_allergy is true AND (sex is male OR (sex is female AND pregnant is no))). Signs of infection, penicillin allergy, not pregnant.

## Facts and how to ask

- `allergic_reaction` (yes / no): Any of: swelling of the lips, face or throat, wheezing or trouble breathing, a widespread rash, feeling faint, or a serious allergic reaction to this kind of bite or sting before.
- `mouth_throat_eye` (yes / no): A bite or sting in the mouth, on the tongue or throat, or around an eye.
- `severely_unwell` (yes / no): Feeling extremely unwell: for example mottled or blue skin, new confusion or extreme drowsiness.
- `severely_immunosuppressed` (yes / no): A severely weakened immune system: for example chemotherapy or radiotherapy in the last 6 months, a transplant, leukaemia or lymphoma, HIV with a low CD4 count, biologic medicines, or high-dose steroid tablets.
- `systemically_unwell` (yes / no): A fever, chills or feeling generally unwell.
- `healing_comorbidity` (yes / no): Poor circulation in the legs, long-term leg swelling or vein problems, lymphoedema, or severe obesity.
- `severe_pain_or_collection` (yes / no): Pain far worse than the bite looks, or a large build-up of fluid or pus under the skin.
- `animal_or_human_bite` (yes / no): Whether it was a bite or scratch from an animal or a person rather than an insect.
- `tick_or_bullseye` (yes / no): A tick bite, or a round rash that looks like a bullseye.
- `abroad_or_exotic` (yes / no): Whether it happened abroad, or was from an unusual or exotic insect.
- `age` (number): Age in years.
- `numbness` (yes / no): Numbness or tingling around the bite.
- `contaminated_wound` (yes / no): A wound that got soil, manure, or sea, river or pond water in it.
- `failed_antibiotic` (yes / no): Already taken an antibiotic for this bite.
- `kidney_disease` (yes / no): Any known kidney disease.
- `flucloxacillin_caution` (yes / no): Any of: liver disease or jaundice after an antibiotic in the past, an MRSA infection now or before, or taking paracetamol every day while underweight or drinking heavily.
- `risky_medicine` (yes / no): Taking methotrexate or probenecid.
- `antibiotic_unsuitable` (yes / no): On a ketogenic diet, unable to swallow capsules, or an oral typhoid vaccine in the last 3 days.
- `bite_days` (number): How many days ago the bite or sting happened (0 for today).
- `redness` (yes / no): Redness of the skin around the bite.
- `pain_tenderness` (yes / no): Pain or tenderness at the bite.
- `swelling` (yes / no): Swelling at the bite.
- `hot_to_touch` (yes / no): Skin that feels hot to touch at the bite.
- `spreading` (yes / no): Redness or swelling that is spreading outwards.
- `pus_discharge` (yes / no): Pus coming from the bite.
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

Code names the medicine in the closing message; you never do. Possible supplies: flucloxacillin (5 days), clarithromycin (5 days), erythromycin (5 days).
