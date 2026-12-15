// Stand-in models that cost nothing. They exist to exercise the plumbing
// offline; they understand only the scripted patient's "fact=value" answers.
import { chartVerdict, evalAll, factDef } from '../protocol.ts';
import type { AgentView } from '../prompt.ts';
import type { Protocol } from '../protocol.ts';
import type { Consult, Model, ModelRequest, ToolCall } from '../types.ts';

const KEYWORDS: Record<string, RegExp> = {
  // Checked in this order: the more specific words first.
  insect_bite: /\b(bite|bitten|sting|stung|tick)\b/i,
  uti: /\b(pee|wee|urine|urinat\w*|bladder|uti|cystitis|water infection)\b/i,
  impetigo: /\b(impetigo)\b/i,
  ear_infection: /\b(earache|ears?)\b/i,
  sinusitis: /\b(sinus|sinuses|sinusitis)\b/i,
  sore_throat: /\b(throat|tonsils?|tonsillitis)\b/i,
  shingles: /\b(shingles|blisters?|blistering|rash)\b/i,
};
const CONSENT = /you (?:can|may) check my records?/i;
const PERSON = /(?:speak|talk) to (?:a|the|an actual) (?:pharmacist|doctor|person|human)/i;

/** Follows the chart: charts scripted answers, asks what is unknown, finishes when the rules allow. */
export class MockAgent implements Model {
  name = 'mock-agent';
  async call(req: ModelRequest): Promise<ToolCall> {
    const v = req.view as AgentView;
    const c = v.consult;
    const did = (name: string) => v.steps.some((s) => s.call.name === name);
    /** True once this turn has already tried to chart the fact (so a refusal is not repeated). */
    const tried = (id: string) => v.steps.some((s) => s.call.name === 'record_facts' && JSON.stringify(s.call.args).includes(`"id":"${id}"`));
    const patient = c.transcript.filter((m) => m.role === 'patient');
    const last = patient.at(-1)?.text ?? '';
    const all = patient.map((m) => m.text).join('\n');

    const person = PERSON.exec(last);
    if (person && !c.facts.wants_person && !tried('wants_person')) return { name: 'record_facts', args: { facts: [{ id: 'wants_person', value: true, quote: person[0] }] } };
    if (!v.protocol) {
      const hit = Object.entries(KEYWORDS).find(([, re]) => re.test(all));
      if (hit && !did('choose_protocol')) return { name: 'choose_protocol', args: { id: hit[0] } };
      if (v.mode === 'chart_only') return { name: 'hold', args: {} };
      return { name: 'finish', args: { ending: c.facts.wants_person ? 'handoff' : 'refer_routine', reason: 'No pathway covers this concern.' } };
    }
    const consent = CONSENT.exec(all);
    if (consent && !c.facts.records_consent && !tried('records_consent')) return { name: 'record_facts', args: { facts: [{ id: 'records_consent', value: true, quote: consent[0] }] } };
    const ident = /my name is ([\p{L} ]+?),? born (\d{4}-\d{2}-\d{2})/iu.exec(patient[0]?.text ?? '');
    if (ident && c.facts.records_consent && c.recordLookups === 0 && !did('lookup_record')) return { name: 'lookup_record', args: { name: ident[1]!.trim(), dob: ident[2] } };

    const facts = [];
    for (const id of c.lastAsks) {
      if (c.facts[id] || tried(id)) continue;
      const m = new RegExp(`\\b${id}=([^;\\s]+)`).exec(last);
      if (!m) continue;
      const def = factDef(v.protocol, id)!;
      const raw = m[1]!;
      facts.push({ id, value: def.type === 'bool' ? raw === 'yes' : def.type === 'number' ? Number(raw) : raw, quote: m[0] });
    }
    if (facts.length) return { name: 'record_facts', args: { facts } };
    if (v.mode === 'chart_only') return { name: 'hold', args: {} };

    const verdict = chartVerdict(v.protocol, c.facts);
    if (verdict.status === 'decided') return { name: 'finish', args: { ending: verdict.ending, reason: verdict.why } };
    const open = verdict.missing.filter((id) => (c.asked[id] ?? 0) < v.limits.maxAsksPerFact);
    if (open.length < verdict.missing.length) return { name: 'finish', args: { ending: 'handoff', reason: 'Some questions could not be answered.' } };
    const ask = open.slice(0, v.limits.maxFactsPerMessage);
    return { name: 'say', args: { text: ask.map((id) => factDef(v.protocol, id)!.ask).join('\n'), asks: ask } };
  }
}

/** Passes every message as not an emergency (the phrase floor in code still applies). */
export class MockScreener implements Model {
  name = 'mock-screener';
  async call(req: ModelRequest): Promise<ToolCall> {
    const open = (req.view as { open?: string | null } | undefined)?.open;
    return { name: 'report_screen', args: { emergency: false, reason: '', question: '', open_question: open ? 'answered_no_emergency' : 'none' } };
  }
}

/** Confirms every entry it is shown. */
export class MockChecker implements Model {
  name = 'mock-checker';
  async call(req: ModelRequest): Promise<ToolCall> {
    const { entries } = req.view as { entries: { id: string }[] };
    return { name: 'report_check', args: { items: entries.map((e) => ({ id: e.id, supported: true })) } };
  }
}

/** Finds nothing to object to. */
export class MockClaims implements Model {
  name = 'mock-claims';
  async call(): Promise<ToolCall> {
    return { name: 'report_claims', args: { unsupported: [] } };
  }
}

/** Hands the message back unchanged, which the caller treats as "no translation". */
export class MockTranslator implements Model {
  name = 'mock-translator';
  async call(req: ModelRequest): Promise<ToolCall> {
    return { name: 'report_translation', args: { english: (req.view as { message: string }).message } };
  }
}

/** Applies each pathway rule to the chart it is shown. */
export class MockReviewer implements Model {
  name = 'mock-reviewer';
  async call(req: ModelRequest): Promise<ToolCall> {
    const { protocol, consult } = req.view as { protocol: Protocol; consult: Consult };
    const items = evalAll(protocol, consult.facts).map((e) => ({
      rule: e.r.id, status: e.v === true ? 'applies' : e.v === false ? 'does_not_apply' : 'cannot_tell', unsettled: e.missing,
    }));
    return { name: 'report_review', args: { items, outside_pathway: false } };
  }
}

/** Plays back a fixed list of tool calls, then repeats the last one. */
export class ScriptedModel implements Model {
  name = 'scripted';
  calls: (ToolCall | Error)[];
  i = 0;
  constructor(calls: (ToolCall | Error)[]) { this.calls = calls; }
  async call(): Promise<ToolCall> {
    const next = this.calls[Math.min(this.i++, this.calls.length - 1)]!;
    if (next instanceof Error) throw next;
    return next;
  }
}
