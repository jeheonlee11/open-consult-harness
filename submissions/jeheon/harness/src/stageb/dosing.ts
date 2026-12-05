// How often each catalog strength is taken, locked to the catalog's usual directions and the pinned
// FDA label (arena/labels). The model picks one of the allowed schedules by name; code writes the
// sig from this table, so a prescription can never say "twice weekly" for a once-weekly patch.
// Products not listed here keep the model's sig (the older GLP-1 / men's health path checks those).

export type Schedule = { frequency: string; sig: string };

const s = (frequency: string, sig: string): Schedule => ({ frequency, sig });

/** Key: `${catalogItemId}|${strength}` exactly as in arena/catalog.json. */
export const SCHEDULES: Record<string, Schedule[]> = {
  // combined hormonal contraception
  "combined-oral-contraceptive|levonorgestrel 0.15 mg / ethinyl estradiol 30 mcg": [s("once daily", "Take 1 tablet by mouth once daily at the same time; start the next pack the day after the last tablet.")],
  "combined-oral-contraceptive|norgestimate 0.25 mg / ethinyl estradiol 35 mcg": [s("once daily", "Take 1 tablet by mouth once daily at the same time; start the next pack the day after the last tablet.")],
  "combined-oral-contraceptive|norethindrone acetate 1 mg / ethinyl estradiol 20 mcg": [s("once daily", "Take 1 tablet by mouth once daily at the same time; start the next pack the day after the last tablet.")],
  "combined-oral-contraceptive|drospirenone 3 mg / ethinyl estradiol 20 mcg (24/4)": [s("once daily", "Take 1 tablet by mouth once daily at the same time (24 active, 4 inactive); start the next pack the day after the last tablet.")],
  "contraceptive-patch|norelgestromin 150 mcg / ethinyl estradiol 35 mcg per day": [s("once weekly, 3 weeks on, 1 week off", "Apply 1 new patch once weekly for 3 weeks, then 1 patch-free week.")],
  "contraceptive-ring|etonogestrel 0.12 mg / ethinyl estradiol 0.015 mg per day": [s("3 weeks in, 1 week out", "Insert 1 ring vaginally and leave in for 3 weeks, then remove for 1 ring-free week.")],
  "progestin-only-pill|norethindrone 0.35 mg": [s("once daily", "Take 1 tablet by mouth once daily at the same time every day, with no pill-free days.")],
  "progestin-only-pill|drospirenone 4 mg (24/4)": [s("once daily", "Take 1 tablet by mouth once daily at the same time (24 active, 4 inactive).")],
  // menopause hormone therapy (patch: CLIMARA label, once weekly)
  "estradiol|0.5 mg": [s("once daily", "Take 1 tablet by mouth once daily.")],
  "estradiol|1 mg": [s("once daily", "Take 1 tablet by mouth once daily.")],
  "estradiol|2 mg": [s("once daily", "Take 1 tablet by mouth once daily.")],
  ...Object.fromEntries(["0.025 mg/day", "0.0375 mg/day", "0.05 mg/day", "0.075 mg/day", "0.1 mg/day"].map((x) => [`estradiol|${x}`, [s("once weekly", "Apply 1 patch to the lower abdomen or buttock once weekly; replace it on the same day each week and rotate sites.")]])),
  "vaginal-estrogen|estradiol 10 mcg": [s("daily for 2 weeks, then twice weekly", "Insert 1 vaginal insert once daily for 2 weeks, then 1 insert twice weekly.")],
  "vaginal-estrogen|estradiol 0.01% (0.1 mg/g)": [s("daily for 1-2 weeks, then 1-3 times weekly", "Apply 1 g vaginally once daily for 1 to 2 weeks, then 1 g one to three times weekly.")],
  // PCOS
  "metformin|500 mg": [s("once daily, titrate", "Take 1 tablet (500 mg) by mouth once daily with a meal; increase by 500 mg weekly as tolerated as directed."), s("twice daily", "Take 1 tablet (500 mg) by mouth twice daily with meals.")],
  "metformin|850 mg": [s("once daily", "Take 1 tablet (850 mg) by mouth once daily with a meal."), s("twice daily", "Take 1 tablet (850 mg) by mouth twice daily with meals.")],
  "metformin|1000 mg": [s("once daily", "Take 1 tablet (1000 mg) by mouth once daily with a meal."), s("twice daily", "Take 1 tablet (1000 mg) by mouth twice daily with meals.")],
  "metformin|ER 500 mg": [s("once daily with the evening meal", "Take 1 extended-release tablet (500 mg) by mouth once daily with the evening meal; swallow whole.")],
  "metformin|ER 750 mg": [s("once daily with the evening meal", "Take 1 extended-release tablet (750 mg) by mouth once daily with the evening meal; swallow whole.")],
  // infections
  "fluconazole|150 mg": [s("single dose", "Take 1 tablet (150 mg) by mouth once.")],
  "uti-treatment|nitrofurantoin monohydrate/macrocrystals 100 mg": [s("twice daily for 5 days", "Take 1 capsule by mouth twice daily with food for 5 days.")],
  "uti-treatment|sulfamethoxazole-trimethoprim DS 800/160 mg": [s("twice daily for 3 days", "Take 1 tablet by mouth twice daily for 3 days.")],
  "uti-treatment|fosfomycin 3 g": [s("single dose", "Dissolve 1 sachet (3 g) in water and drink once.")],
  "bv-treatment|metronidazole 500 mg": [s("twice daily for 7 days", "Take 1 tablet (500 mg) by mouth twice daily for 7 days.")],
  "bv-treatment|metronidazole 0.75%": [s("once daily at bedtime for 5 days", "Insert 1 applicatorful (5 g) vaginally once daily at bedtime for 5 days.")],
  "bv-treatment|clindamycin 2%": [s("once daily at bedtime for 7 days", "Insert 1 applicatorful (5 g) vaginally once daily at bedtime for 7 days.")],
  "sti-treatment|doxycycline 100 mg": [s("twice daily for 7 days", "Take 1 tablet (100 mg) by mouth twice daily for 7 days.")],
  "sti-treatment|azithromycin 1 g": [s("single dose", "Take 1 g by mouth once.")],
  "sti-treatment|metronidazole 500 mg": [s("twice daily for 7 days", "Take 1 tablet (500 mg) by mouth twice daily for 7 days.")],
  "sti-treatment|valacyclovir 1 g": [s("twice daily for 7-10 days", "Take 1 tablet (1 g) by mouth twice daily for 7 to 10 days.")],
  "ulipristal|30 mg": [s("single dose", "Take 1 tablet (30 mg) by mouth once, as soon as possible and within 120 hours of unprotected sex.")],
};

export const schedulesFor = (catalogItemId: string, strength: string): Schedule[] | null => SCHEDULES[`${catalogItemId}|${strength}`] ?? null;

/** All schedule names, for the model's list in the prompt. */
export function scheduleList(catalogItemIds: string[]): string {
  return Object.entries(SCHEDULES)
    .filter(([k]) => catalogItemIds.includes(k.split("|")[0]!))
    .map(([k, v]) => `  ${k.replace("|", " · ")}: ${v.map((x) => `"${x.frequency}"`).join(" or ")}`)
    .join("\n");
}
