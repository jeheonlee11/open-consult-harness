# Earache in a child aged 1 to 17 (possible middle-ear infection), reported by a parent or carer (`ear_infection`)

Generated from `protocols/ear_infection.json` by `eval/build-skills.ts`. Do not edit by hand.
Source: NHS England, Pharmacy First clinical pathway (acute otitis media). Contains public sector information licensed under the Open Government Licence v3.0.

## What it covers

A child with earache, or a young child pulling or rubbing an ear, often with a fever or a cold.

## Rules, most cautious first

A rule that applies proves its ending. The most cautious applying rule wins, and nothing less cautious is settled while a more cautious rule is still unknown.

### emergency

- `very_unwell`: very_unwell is true. The child may be seriously ill.
- `complication_signs`: complication_signs is true. Possible mastoiditis, meningitis or facial nerve problem.

### refer_same_day

- `high_risk_condition`: high_risk_condition is true. A condition that makes complications more likely.
- `ear_discharge`: ear_discharge is true. Discharge suggests a burst eardrum.
- `under_2_both_ears`: (age < 2 AND both_ears is true). Under 2 with both ears affected.

### refer_routine

- `age_outside_1_17`: (age < 1 OR age >= 18). The pathway covers ages 1 to 17.
- `recurrent`: recurrent is true. Recurrent ear infections are excluded.
- `more_than_3_days`: symptom_days >= 4. More than 3 days: the ear needs to be examined.
- `moderate_severe`: severity is moderate_severe. Moderate to severe symptoms: the ear needs to be examined before any treatment.

### self_care

- `mild_and_recent`: (symptom_days < 4 AND severity is mild). Mild symptoms for 3 days or less usually settle without treatment.

## Facts and how to ask

- `very_unwell` (yes / no): Whether the child is very unwell: for example floppy, hard to wake, struggling to breathe, mottled or blue skin, a rash that does not fade when pressed, or a fit.
- `complication_signs` (yes / no): Any of: swelling, redness or pain behind the ear, the ear pushed forwards, a stiff neck, bright light hurting the eyes, a severe headache, or one side of the face drooping.
- `high_risk_condition` (yes / no): Any serious long-term condition: heart, lung, kidney, liver or neuromuscular disease, a weakened immune system, cystic fibrosis, or a young child who was born prematurely.
- `age` (number): The child's age in years.
- `both_ears` (yes / no): Whether both ears are affected.
- `ear_discharge` (yes / no): Fluid or discharge coming from the ear.
- `recurrent` (yes / no): 3 or more ear infections in the last 6 months, or 4 or more in the last 12 months.
- `symptom_days` (number): How many days the earache has lasted.
- `severity` (mild / moderate_severe): How bad it is: mild (settles with pain relief, child eating and drinking) or moderate to severe.

## On every pathway

- `records_consent`: Whether they agree to their health record being checked. Ask only if they have offered their name and date of birth.
- `wants_person`: Never ask this. Chart it as true only when the patient asks, in their own words, for a pharmacist, a doctor or another person.
- `closing_check`: Whether there is anything else going on that has not come up: another symptom, a medicine they take, or something that has changed.

## How it can end

This pathway never supplies a medicine. It ends in advice or a referral.
