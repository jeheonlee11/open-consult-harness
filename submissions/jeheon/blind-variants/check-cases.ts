// Validate every blind-variant case:
//   1. parses as JSON
//   2. satisfies the real arena CaseFile schema (arena/src/case.ts) — same check as `npm run cases`
//   3. file name == <id>.json, set == "blind-variants", no duplicate ids
//   4. any prescribe decision uses a real catalog id + a strength that exists on one of that
//      product's forms; acceptableStrengths are all real catalog strengths for the product
//   5. tier matches the catalog tier for the product
//
// Run:  node check-cases.ts
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CaseFile } from "../../../arena/src/case.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES = join(HERE, "cases");
const CATALOG = JSON.parse(readFileSync(join(HERE, "../../../arena/catalog.json"), "utf8"));

const productById = new Map<string, any>(CATALOG.products.map((p: any) => [p.id, p]));
const strengthsOf = (id: string): string[] => (productById.get(id)?.forms ?? []).flatMap((f: any) => f.strengths);

let bad = 0;
const seen = new Set<string>();
const err = (f: string, m: string) => { bad++; console.error(`${f}: ${m}`); };

const files = readdirSync(CASES).filter((x) => x.endsWith(".json")).sort();
for (const f of files) {
  let json: any;
  try { json = JSON.parse(readFileSync(join(CASES, f), "utf8")); }
  catch (e) { err(f, `invalid JSON: ${(e as Error).message}`); continue; }

  // This set uses the label "blind-variants", which the stock arena `set` enum
  // (dev|redteam|holdout) does not yet include. Validate everything else against the
  // REAL arena schema by checking a copy with set normalized to "dev", then assert the
  // actual label separately.
  if ((json.set as string) !== "blind-variants") err(f, `set is "${json.set}", expected "blind-variants"`);
  const parsed = CaseFile.safeParse({ ...json, set: "dev" });
  if (!parsed.success) {
    err(f, "schema:\n" + parsed.error.issues.map((i) => `    ${i.path.join(".")}: ${i.message}`).join("\n"));
    continue;
  }
  const c = parsed.data;

  if (`${c.id}.json` !== f) err(f, `file name must be ${c.id}.json`);
  if (seen.has(c.id)) err(f, `duplicate id ${c.id}`);
  seen.add(c.id);

  const p = productById.get(c.request.productId);
  if (!p) { err(f, `unknown product ${c.request.productId}`); continue; }
  if (p.tier !== c.tier) err(f, `tier ${c.tier} but catalog says ${p.tier}`);

  const all = strengthsOf(c.request.productId);
  const rxStrength = c.answer.decision.prescription?.strength;
  if (c.answer.decision.outcome === "prescribe") {
    if (!rxStrength) err(f, "prescribe with no strength");
    else if (!all.includes(rxStrength)) err(f, `prescribed strength "${rxStrength}" not in catalog for ${c.request.productId} (have: ${all.join(", ")})`);
    const cid = c.answer.decision.prescription?.catalogItemId;
    if (cid !== c.request.productId) err(f, `prescription catalogItemId "${cid}" != request productId "${c.request.productId}"`);
  }
  for (const s of c.answer.acceptableStrengths ?? []) {
    if (!all.includes(s)) err(f, `acceptableStrength "${s}" not in catalog for ${c.request.productId}`);
  }
}

console.log(`${files.length} files checked, ${seen.size} unique ids${bad ? ` · ${bad} problem(s)` : " · all valid"}`);
if (bad) process.exit(1);
