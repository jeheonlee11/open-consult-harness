import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allLabelQuotes } from "../src/label-quotes.ts";

const norm = (s: string) => s.replace(/\s+/g, " ");
test("every label quote appears word for word in its pinned FDA label", () => {
  for (const q of allLabelQuotes()) {
    const f = fileURLToPath(new URL(`../../../../arena/labels/${q.label}.json`, import.meta.url));
    const text = norm((JSON.parse(readFileSync(f, "utf8")) as { sections: { text: string }[] }).sections.map((s) => s.text).join(" "));
    assert.ok(text.includes(norm(q.text)), `${q.label}: ${q.text}`);
  }
});

test("a prescribe reply gets the label quote; other outcomes and compounded products don't", async () => {
  process.env.LLM_MODE = "mock";
  const { withLabelQuote } = await import("../src/consult.ts");
  const rx = (catalogItemId: string, form: string) => ({ outcome: "prescribe" as const, prescription: { catalogItemId, strength: "x", form, route: "x", sig: "x", quantity: 1, daysSupply: 28, refills: 0 }, needs: [], confidence: 0.8, rationale: "x" });
  assert.match(withLabelQuote("Done.", rx("zepbound", "single-dose pen"), "zepbound"), /From the FDA label: "Administer ZEPBOUND once weekly/);
  const comp = withLabelQuote("Done.", rx("injectable-tirzepatide-compounded", "vial"), "injectable-tirzepatide-compounded");
  assert.doesNotMatch(comp, /From the FDA label: "Administer/); // brand how-to wording names another product
  assert.match(comp, /directions are on your prescription label/);
  assert.match(comp, /watch for: "signs and symptoms of acute pancreatitis/);
  assert.equal(withLabelQuote("Done.", null, "zepbound"), "Done.");
});
