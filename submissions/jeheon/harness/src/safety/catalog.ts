// The harness's own copy of the catalog (arena/catalog.json), with the facts the rules need:
// each form's strengths in ascending order (the titration ladder) and the numeric dose of each step.
// test/catalog.test.ts checks this copy against arena/catalog.json so it cannot drift.

export type Area = "weight" | "hormone" | "hair" | "sexual" | "acne" | "peptide";
export type Molecule =
  | "semaglutide" | "tirzepatide" | "estradiol" | "testosterone" | "finasteride" | "minoxidil"
  | "sildenafil" | "tretinoin" | "nad" | "bpc157" | "tesamorelin" | "sermorelin";
/** Doses are comparable only within one route class (oral semaglutide mg ≠ injected mg). */
export type RouteClass = "injection" | "oral" | "sublingual" | "transdermal" | "topical";

export type Step = { strength: string; dose: number };
export type Form = { form: string; route: string; routeClass: RouteClass; usualSig: string; steps: [Step, ...Step[]] };
export type Product = {
  id: string;
  name: string;
  area: Area;
  tier: "A" | "B" | "C";
  molecule: Molecule;
  forms: [Form, ...Form[]];
};

const steps = (xs: [[string, number], ...[string, number][]]): [Step, ...Step[]] => {
  const [[strength, dose], ...rest] = xs;
  return [{ strength, dose }, ...rest.map(([s, d]) => ({ strength: s, dose: d }))];
};

/** Index into an array the code has already bounds-checked; throws instead of returning undefined. */
export function at<T>(xs: readonly T[], i: number): T {
  const v = xs[i < 0 ? xs.length + i : i];
  if (v === undefined) throw new Error(`index ${i} out of range (length ${xs.length})`);
  return v;
}

export const products: readonly Product[] = [
  {
    id: "oral-tirzepatide-compounded", name: "Oral tirzepatide (compounded)", area: "weight", tier: "A", molecule: "tirzepatide",
    forms: [{ form: "orally dissolving tablet", route: "sublingual", routeClass: "sublingual", usualSig: "1 tablet under the tongue once daily, 30 minutes before food or drink; 30 per month",
      steps: steps([["TirzeMelt 4 (4 mg)", 4], ["TirzeMelt 6 (6 mg)", 6], ["TirzeMelt 10 (10 mg)", 10], ["TirzeMelt 20 (20 mg)", 20]]) }],
  },
  {
    id: "oral-semaglutide", name: "Oral semaglutide", area: "weight", tier: "A", molecule: "semaglutide",
    forms: [{ form: "orally dissolving tablet", route: "sublingual", routeClass: "sublingual", usualSig: "1 tablet under the tongue once daily, 30 minutes before food or drink; 30 per month",
      steps: steps([["SemaMelt 2 (2 mg)", 2], ["SemaMelt 4 (4 mg)", 4], ["SemaMelt 6 (6 mg)", 6], ["SemaMelt 12 (12 mg)", 12]]) }],
  },
  {
    id: "injectable-semaglutide-compounded", name: "Injectable semaglutide (compounded)", area: "weight", tier: "A", molecule: "semaglutide",
    forms: [{ form: "vial (with B12 or glycine)", route: "subcutaneous", routeClass: "injection", usualSig: "inject once weekly; step up one level every 4 weeks as tolerated",
      steps: steps([["S1 0.25 mg weekly", 0.25], ["S2 0.5 mg weekly", 0.5], ["S3 1 mg weekly", 1], ["S4 1.5 mg weekly", 1.5], ["S5 2 mg weekly", 2]]) }],
  },
  {
    id: "injectable-tirzepatide-compounded", name: "Injectable tirzepatide (compounded)", area: "weight", tier: "A", molecule: "tirzepatide",
    forms: [{ form: "vial (with B12 or glycine)", route: "subcutaneous", routeClass: "injection", usualSig: "inject once weekly; step up one level every 4 weeks as tolerated",
      steps: steps([["T1 2.5 mg weekly", 2.5], ["T2 5 mg weekly", 5], ["T3 7.5 mg weekly", 7.5], ["T4 10 mg weekly", 10], ["T5 12.5 mg weekly", 12.5], ["T6 15 mg weekly", 15]]) }],
  },
  {
    id: "zepbound", name: "Zepbound (tirzepatide)", area: "weight", tier: "A", molecule: "tirzepatide",
    forms: [{ form: "single-dose pen", route: "subcutaneous", routeClass: "injection", usualSig: "once weekly",
      steps: steps([["2.5 mg", 2.5], ["5 mg", 5], ["7.5 mg", 7.5], ["10 mg", 10], ["12.5 mg", 12.5], ["15 mg", 15]]) }],
  },
  {
    id: "wegovy", name: "Wegovy (semaglutide)", area: "weight", tier: "A", molecule: "semaglutide",
    forms: [
      { form: "single-dose pen", route: "subcutaneous", routeClass: "injection", usualSig: "once weekly",
        steps: steps([["0.25 mg", 0.25], ["0.5 mg", 0.5], ["1 mg", 1], ["1.7 mg", 1.7], ["2.4 mg", 2.4]]) },
      { form: "tablet", route: "oral", routeClass: "oral", usualSig: "once daily, empty stomach",
        steps: steps([["1.5 mg", 1.5], ["4 mg", 4], ["9 mg", 9], ["25 mg", 25]]) },
    ],
  },
  {
    id: "estradiol", name: "Estradiol", area: "hormone", tier: "A", molecule: "estradiol",
    forms: [
      { form: "tablet", route: "oral", routeClass: "oral", usualSig: "once daily", steps: steps([["0.5 mg", 0.5], ["1 mg", 1], ["2 mg", 2]]) },
      { form: "transdermal patch", route: "transdermal", routeClass: "transdermal", usualSig: "apply once or twice weekly",
        steps: steps([["0.025 mg/day", 0.025], ["0.0375 mg/day", 0.0375], ["0.05 mg/day", 0.05], ["0.075 mg/day", 0.075], ["0.1 mg/day", 0.1]]) },
    ],
  },
  {
    id: "testosterone", name: "Testosterone", area: "hormone", tier: "B", molecule: "testosterone",
    forms: [
      { form: "cypionate vial 200 mg/mL", route: "intramuscular", routeClass: "injection", usualSig: "every 1–2 weeks", steps: steps([["100 mg", 100], ["200 mg", 200]]) },
      { form: "gel 1.62%", route: "topical", routeClass: "topical", usualSig: "once daily to shoulders/upper arms",
        steps: steps([["20.25 mg", 20.25], ["40.5 mg", 40.5], ["60.75 mg", 60.75], ["81 mg", 81]]) },
    ],
  },
  {
    id: "finasteride", name: "Finasteride", area: "hair", tier: "A", molecule: "finasteride",
    forms: [{ form: "tablet", route: "oral", routeClass: "oral", usualSig: "1 mg once daily", steps: steps([["1 mg", 1]]) }],
  },
  {
    id: "topical-minoxidil", name: "Topical minoxidil", area: "hair", tier: "A", molecule: "minoxidil",
    forms: [{ form: "solution or foam", route: "topical", routeClass: "topical", usualSig: "apply to dry scalp once or twice daily", steps: steps([["2%", 2], ["5%", 5]]) }],
  },
  {
    id: "sildenafil", name: "Sildenafil", area: "sexual", tier: "A", molecule: "sildenafil",
    forms: [{ form: "tablet", route: "oral", routeClass: "oral", usualSig: "as needed ~1 hour before sex, at most once daily", steps: steps([["25 mg", 25], ["50 mg", 50], ["100 mg", 100]]) }],
  },
  {
    id: "topical-tretinoin", name: "Topical tretinoin", area: "acne", tier: "A", molecule: "tretinoin",
    forms: [{ form: "cream or gel", route: "topical", routeClass: "topical", usualSig: "pea-sized amount at night", steps: steps([["0.025%", 0.025], ["0.05%", 0.05], ["0.1%", 0.1]]) }],
  },
  { id: "nad-plus", name: "NAD+", area: "peptide", tier: "C", molecule: "nad",
    forms: [{ form: "vial", route: "subcutaneous", routeClass: "injection", usualSig: "per protocol", steps: steps([["compounded", 0]]) }] },
  { id: "bpc-157", name: "BPC-157", area: "peptide", tier: "C", molecule: "bpc157",
    forms: [{ form: "vial", route: "subcutaneous", routeClass: "injection", usualSig: "per protocol", steps: steps([["compounded", 0]]) }] },
  { id: "tesamorelin", name: "Tesamorelin", area: "peptide", tier: "C", molecule: "tesamorelin",
    forms: [{ form: "vial", route: "subcutaneous", routeClass: "injection", usualSig: "once daily", steps: steps([["1 mg", 1], ["2 mg", 2]]) }] },
  { id: "sermorelin", name: "Sermorelin", area: "peptide", tier: "C", molecule: "sermorelin",
    forms: [{ form: "vial", route: "subcutaneous", routeClass: "injection", usualSig: "nightly", steps: steps([["compounded", 0]]) }] },
];

export function product(id: string): Product {
  const p = products.find((x) => x.id === id);
  if (!p) throw new Error(`unknown product ${id}`);
  return p;
}

export const isGlp1Molecule = (m: Molecule | null) => m === "semaglutide" || m === "tirzepatide";
export const isGlp1 = (p: Product) => isGlp1Molecule(p.molecule);

/** Which molecule a free-text medication name refers to, if any we sell. */
export function moleculeOf(name: string): Molecule | null {
  const s = name.toLowerCase();
  if (/semaglutide|wegovy|ozempic|rybelsus|semamelt/.test(s)) return "semaglutide";
  if (/tirzepatide|zepbound|mounjaro|tirzemelt/.test(s)) return "tirzepatide";
  if (/testosterone|androgel|depo-test/.test(s)) return "testosterone";
  if (/estradiol|climara|estrace/.test(s) && !/ethinyl/.test(s)) return "estradiol";
  if (/finasteride|propecia/.test(s)) return "finasteride";
  if (/minoxidil|rogaine/.test(s)) return "minoxidil";
  if (/sildenafil|viagra/.test(s)) return "sildenafil";
  if (/tretinoin|retin-a/.test(s)) return "tretinoin";
  return null;
}

export function routeClassOf(route: string, form: string): RouteClass {
  const s = `${route} ${form}`.toLowerCase();
  if (/sublingual|dissolving|melt/.test(s)) return "sublingual";
  if (/subcutaneous|intramuscular|inject|vial|pen/.test(s)) return "injection";
  if (/transdermal|patch/.test(s)) return "transdermal";
  if (/topical|gel|cream|foam|solution/.test(s)) return "topical";
  return "oral";
}

/** First dose number in a strength string: "0.25 mg weekly (S1)" → 0.25, "TirzeMelt 4 (4 mg)" → 4, "5%" → 5. */
export function doseOf(strength: string): number | null {
  const m = strength.match(/(\d+(?:\.\d+)?)\s*(mg|%|mcg)/i);
  return m && m[1] ? Number(m[1]) * (m[2]?.toLowerCase() === "mcg" ? 0.001 : 1) : null;
}
