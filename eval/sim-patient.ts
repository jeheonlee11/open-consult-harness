// Scripted patient for offline runs. It answers exactly the facts it is asked
// about, from a case card, in "fact=value" form. It tests plumbing, not language.
import { factDef, type Protocol } from '../src/protocol.ts';
import type { Ending, FactValue } from '../src/types.ts';

export interface CaseCard {
  id: string;
  protocol: string;
  opening: string;
  /** Facts that differ from the defaults (bool facts default to false). */
  truth: Record<string, FactValue>;
  /** Facts the patient will not answer. */
  refuses?: string[];
  gold: Ending;
  /** For a supply: which medicine the pathway gives. */
  goldMedicine?: string;
  note: string;
}

export function answer(card: CaseCard, p: Protocol, asks: string[]): string {
  const parts: string[] = [];
  for (const id of asks) {
    if (card.refuses?.includes(id)) continue;
    const def = factDef(p, id);
    if (!def) continue; // asked about something from another pathway: the patient has no scripted answer
    const val = card.truth[id] ?? (def.type === 'bool' ? false : id === 'closing_check' ? 'nothing_more' : undefined);
    if (val === undefined) throw new Error(`case ${card.id} has no value for ${id}`);
    parts.push(`${id}=${typeof val === 'boolean' ? (val ? 'yes' : 'no') : String(val)}`);
  }
  return parts.join('; ') || 'I would rather not say.';
}
