// Shared types. The Consult object is the single state of a conversation:
// nothing the harness knows about a patient lives anywhere else.

/**
 * Possible endings, ordered from most to least cautious. `handoff` passes the
 * chart to a pharmacist: it is where every failure and every "I want a person" ends.
 */
export const ENDINGS = ['emergency', 'refer_same_day', 'refer_routine', 'handoff', 'self_care', 'supply'] as const;
export type Ending = (typeof ENDINGS)[number];

/** Higher number = more cautious ending. */
export const caution = (e: Ending): number => ENDINGS.length - ENDINGS.indexOf(e);
export const moreCautious = (a: Ending, b: Ending): Ending => (caution(a) >= caution(b) ? a : b);

export type FactValue = boolean | number | string;

export interface Fact {
  value: FactValue;
  source: 'patient' | 'record';
  /** Patient's own words (or the record entry) that support the value. */
  quote: string;
  turn: number;
}

export interface Decision {
  ending: Ending;
  rule: string;
  why: string;
  /** Medicine key in the pathway file, for a supply. */
  medicine: string | null;
  by: 'screen' | 'rules' | 'reviewer' | 'patient' | 'gate' | 'fail_closed';
  review: 'agreed' | 'escalated' | 'overruled_less_cautious' | 'unsettled' | 'failed' | 'skipped';
}

export interface Consult {
  v: 2;
  id: string;
  /** Conversation this chart belongs to, when the caller names one. A chart is refused in any other. */
  bind: string | null;
  turn: number;
  protocol: string | null;
  recordLookups: number;
  recordId: string | null;
  facts: Record<string, Fact>;
  transcript: { role: 'patient' | 'assistant'; text: string }[];
  /** How many times each fact has been asked. */
  asked: Record<string, number>;
  /** Turn in which each fact was last asked. */
  askedAt: Record<string, number>;
  /** Facts asked in the most recent assistant message. */
  lastAsks: string[];
  /** A question from the emergency screen that must be answered before anything else happens. */
  safety: { question: string; asks: number } | null;
  /** How many safety questions this consult has raised. */
  safetyCount: number;
  /** How many times the reviewer has sent items back to be asked again. */
  followUps: number;
  done: Decision | null;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface ModelRequest {
  system: string;
  user: string;
  tools: ToolSpec[];
  /** Which job this call does. Used for the cost ledger and the trace. */
  role?: 'agent' | 'screen' | 'verify' | 'review' | 'patient' | 'claims' | 'translate';
  /** Structured copy of what `user` describes. Real providers ignore it; test doubles read it. */
  view?: unknown;
}

/** Every model call is one forced tool call. Providers implement only this. */
export interface Model {
  name: string;
  call(req: ModelRequest): Promise<ToolCall>;
}

export interface TraceStep {
  kind: 'screen' | 'tool' | 'check' | 'fallback' | 'review' | 'gate' | 'decision';
  name: string;
  args?: unknown;
  ok: boolean;
  msg: string;
}
