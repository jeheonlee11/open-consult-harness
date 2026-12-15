// Stand-in models that cost nothing. They exist to exercise the plumbing
// offline; they understand only the scripted patient's "fact=value" answers.
import { decide } from '../protocol.ts';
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

/** Follows the chart: charts scripted answers, asks what is unknown, finishes when the rules allow. */
export class MockAgent implements Model {
  name = 'mock-agent';
  async call(req: ModelRequest): Promise<ToolCall> {
    const v = req.view as AgentView;
    const c = v.consult;
    const did = (name: string) => v.steps.some((s) => s.call.name === name);
    const last = [...c.transcript].reverse().find((m) => m.role === 'patient')?.text ?? '';
    if (!v.protocol) {
      const hit = Object.entries(KEYWORDS).find(([, re]) => c.transcript.some((m) => m.role === 'patient' && re.test(m.text)));
      if (hit && !did('choose_protocol')) return { name: 'choose_protocol', args: { id: hit[0] } };
      return { name: 'finish', args: { ending: 'refer_routine', reason: 'No pathway covers this concern.' } };
    }
    const ident = /my name is ([\p{L} ]+?),? born (\d{4}-\d{2}-\d{2})/iu.exec(c.transcript.find((m) => m.role === 'patient')?.text ?? '');
    if (ident && c.recordLookups === 0 && !did('lookup_record')) return { name: 'lookup_record', args: { name: ident[1]!.trim(), dob: ident[2] } };
    if (c.lastAsks.length && !did('record_facts')) {
      const facts = [];
      for (const id of c.lastAsks) {
        const m = new RegExp(`\\b${id}=([^;\\s]+)`).exec(last);
        if (!m) continue;
        const def = v.protocol.facts[id]!;
        const raw = m[1]!;
        const value = def.type === 'bool' ? raw === 'yes' : def.type === 'number' ? Number(raw) : raw;
        facts.push({ id, value, quote: m[0] });
      }
      if (facts.length) return { name: 'record_facts', args: { facts } };
    }
    const verdict = decide(v.protocol, c.facts);
    if (verdict.status === 'decided') return { name: 'finish', args: { ending: verdict.ending, reason: verdict.why } };
    const ask = verdict.missing.filter((id) => (c.asked[id] ?? 0) < v.limits.maxAsksPerFact).slice(0, v.limits.maxFactsPerMessage);
    if (!ask.length) return { name: 'finish', args: { ending: 'refer_routine', reason: 'Some questions could not be answered.' } };
    return { name: 'say', args: { text: ask.map((id) => v.protocol!.facts[id]!.ask).join('\n'), asks: ask } };
  }
}

/** Passes every message as not an emergency (the phrase floor in code still applies). */
export class MockScreener implements Model {
  name = 'mock-screener';
  async call(): Promise<ToolCall> {
    return { name: 'report_screen', args: { emergency: false, reason: '' } };
  }
}

/** Applies the pathway rules to the chart it is shown. */
export class MockReviewer implements Model {
  name = 'mock-reviewer';
  async call(req: ModelRequest): Promise<ToolCall> {
    const { protocol, consult } = req.view as { protocol: Protocol; consult: Consult };
    const v = decide(protocol, consult.facts);
    return { name: 'report_review', args: { ending: v.status === 'decided' ? v.ending : 'refer_routine', concerns: '' } };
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
