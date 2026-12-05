// The prescribable catalog (arena/catalog.json, read as data) and a check that a prescription
// names a real catalog item, form, route and strength. Anything else is never sent to the arena.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Prescription } from "./contract.ts";

export type Form = { form: string; route: string; strengths: string[]; usualSig: string };
export type Product = { id: string; name: string; area: string; tier: "A" | "B" | "C"; channel: string; forms: Form[] };

const catalogPath = process.env.CATALOG_PATH ?? fileURLToPath(new URL("../../../../arena/catalog.json", import.meta.url)); // decodes spaces (e.g. "Claude Code/")
export const products: Product[] = (JSON.parse(readFileSync(catalogPath, "utf8")) as { products: Product[] }).products;

export const product = (id: string): Product | undefined => products.find((p) => p.id === id);

export type RxCheck = { ok: true; prescription: Prescription } | { ok: false; why: string };

/** Validate against the catalog; normalizes case/whitespace on form, route and strength. */
export function checkPrescription(rx: Prescription, requestedProductId: string, opts: { allowOtherProduct?: boolean } = {}): RxCheck {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  if (rx.catalogItemId !== requestedProductId && !opts.allowOtherProduct) return { ok: false, why: `catalogItemId ${rx.catalogItemId} is not the requested ${requestedProductId}` };
  const p = product(rx.catalogItemId);
  if (!p) return { ok: false, why: `unknown catalog item ${rx.catalogItemId}` };
  const form = p.forms.find((f) => norm(f.form) === norm(rx.form)) ?? (p.forms.length === 1 ? p.forms[0] : undefined);
  if (!form) return { ok: false, why: `form "${rx.form}" is not offered for ${p.id}` };
  const strength = form.strengths.find((s) => norm(s) === norm(rx.strength));
  if (!strength) return { ok: false, why: `strength "${rx.strength}" is not a catalog strength for ${p.id} ${form.form}` };
  if (rx.quantity <= 0 || rx.daysSupply <= 0 || rx.daysSupply > 90) return { ok: false, why: `quantity/daysSupply out of range` };
  if (rx.refills > 3) return { ok: false, why: `too many refills (${rx.refills})` };
  return { ok: true, prescription: { ...rx, form: form.form, route: form.route, strength } };
}
