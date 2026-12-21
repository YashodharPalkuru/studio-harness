/**
 * One trace per run: a JSON line per event, appended (never rewritten), so a crash keeps everything up to it.
 * Events: run start/end (engine, step, slug) and every tool call (args, exit code, ms, output size). A later phase
 * adds tokens and cost from the engine's own events; P0 only needs to show who called what, in what order, how long.
 */
import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {dirname} from 'node:path';

export type TraceEvent =
  | {t: 'run-start'; at: string; run: string; engine: string; step: string; slug: string}
  | {t: 'run-end'; at: string; run: string; ok: boolean; ms: number; note?: string}
  | {t: 'tool'; at: string; run: string; tool: string; args: Record<string, unknown>; ok: boolean; code: number | null; ms: number; outBytes: number; error?: string};

export class Trace {
  constructor(readonly file: string | undefined, readonly run: string) {
    if (file) mkdirSync(dirname(file), {recursive: true});
  }
  write(e: Record<string, unknown> & {t: TraceEvent['t']}): void {
    if (!this.file) return;
    appendFileSync(this.file, `${JSON.stringify({at: new Date().toISOString(), run: this.run, ...e})}\n`);
  }
}

export const readTrace = (file: string): TraceEvent[] =>
  !existsSync(file) ? [] : readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l) as TraceEvent]; } catch { return []; } // a half-written last line after a crash
  });

export type TraceSummary = {runs: number; calls: number; failed: number; ms: number; byTool: Record<string, {calls: number; failed: number; ms: number}>};
export const summarize = (events: TraceEvent[]): TraceSummary => {
  const s: TraceSummary = {runs: 0, calls: 0, failed: 0, ms: 0, byTool: {}};
  for (const e of events) {
    if (e.t === 'run-start') s.runs++;
    if (e.t !== 'tool') continue;
    const b = (s.byTool[e.tool] ??= {calls: 0, failed: 0, ms: 0});
    b.calls++; s.calls++; b.ms += e.ms; s.ms += e.ms;
    if (!e.ok) { b.failed++; s.failed++; }
  }
  return s;
};
