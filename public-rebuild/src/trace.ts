// Optional trace. With CONSULT_TRACE=<dir> every model call and every turn is
// appended to one JSONL file. The first row says which build, models and limits
// produced the rest, so a trace can always be matched to the code that made it.
import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TurnResult } from './converse.ts';
import type { CallRecord, Meter } from './models/meter.ts';

export interface Trace { file: string; turn(info: { consult: string; turn: number; message: string; ms: number }, r: TurnResult): void }

export function gitCommit(cwd: string): string {
  try { return execSync('git rev-parse --short HEAD', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return 'unknown'; }
}

export function openTrace(dir: string, meta: Record<string, unknown>, meter?: Meter): Trace {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `trace-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  const write = (row: Record<string, unknown>) => appendFileSync(file, `${JSON.stringify(row)}\n`);
  write({ kind: 'meta', at: new Date().toISOString(), ...meta });
  meter?.onCall((r: CallRecord) => write({ kind: 'call', ...r }));
  return {
    file,
    turn(info, r) {
      write({ kind: 'turn', at: new Date().toISOString(), ...info, reply: r.reply, asks: r.asks, safetyQuestion: r.safetyQuestion, done: r.done, decision: r.decision, steps: r.trace });
    },
  };
}
