/**
 * What a run cost, read from the engine's own event stream (stdout, one JSON object per line), line by line as it
 * streams, so a long run's early turns are never lost to a capped buffer.
 *
 * One meaning for every engine: input = all input tokens, cache reads included; cached = the part read from cache.
 *
 *   Claude Code stream-json (checked on the Mac, 2.1.347): init {type:"system", subtype:"init", session_id, model};
 *     final {type:"result", is_error, result, total_cost_usd, num_turns, session_id, usage:{input_tokens,
 *     cache_creation_input_tokens, cache_read_input_tokens, output_tokens}, modelUsage:{<model>:{...}}}
 *   Codex exec --json (checked, 0.177.4): {type:"thread.started", thread_id}; per turn {type:"turn.completed",
 *     usage:{input_tokens (cached included), cached_input_tokens, output_tokens}}. No model, no cost.
 *   Antigravity: not checked yet (MCP setup failed first). Per-turn events named like "turn_complete" are summed.
 */
import type {EngineId} from './engines';

export type Usage = {session?: string; model?: string; input: number; output: number; cached: number; usd?: number; turns: number; error?: string};
export type Prices = Record<string, {input: number; output: number; cached?: number}>; // USD per million tokens

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

export class UsageParser {
  readonly u: Usage = {input: 0, output: 0, cached: 0, turns: 0};
  private partial = '';
  constructor(readonly engine: EngineId) {}

  /** Feed raw stdout; whole lines are parsed as they complete. */
  write(chunk: string) {
    const lines = (this.partial + chunk).split('\n');
    this.partial = lines.pop() ?? '';
    for (const l of lines) this.line(l);
  }
  end(): Usage { if (this.partial) this.line(this.partial); this.partial = ''; return this.u; }

  line(raw: string) {
    const t = raw.trim(); if (!t.startsWith('{')) return;
    let e: Record<string, unknown>; try { e = JSON.parse(t); } catch { return; }
    const u = this.u, type = String(e.type ?? e.event ?? '');
    if (this.engine === 'claude') {
      if (type === 'system' && e.subtype === 'init') { if (typeof e.session_id === 'string') u.session = e.session_id; if (typeof e.model === 'string') u.model = e.model; }
      if (type === 'result') {
        const x = obj(e.usage) ?? {};
        const read = num(x.cache_read_input_tokens);
        u.input = num(x.input_tokens) + num(x.cache_creation_input_tokens) + read; u.cached = read; u.output = num(x.output_tokens);
        u.turns = num(e.num_turns);
        if (typeof e.total_cost_usd === 'number') u.usd = e.total_cost_usd;
        if (typeof e.session_id === 'string') u.session = e.session_id;
        const mu = obj(e.modelUsage); if (mu && Object.keys(mu).length) u.model = Object.keys(mu).join('+');
        if (e.is_error === true) u.error = typeof e.result === 'string' ? e.result : 'the engine reported an error';
      }
      return;
    }
    if (this.engine === 'codex') {
      if (type === 'thread.started' && typeof e.thread_id === 'string') u.session = e.thread_id;
      if (type === 'turn.completed') { const x = obj(e.usage) ?? {}; u.turns++; u.input += num(x.input_tokens); u.cached += num(x.cached_input_tokens); u.output += num(x.output_tokens); }
      if (type === 'turn.failed' || type === 'error') u.error = String(obj(e.error)?.message ?? e.message ?? 'the engine reported an error');
      return;
    }
    // agy: events nest as {event: name, [name]: {...}}
    const body = obj(e[type]) ?? e;
    for (const k of ['conversationId', 'conversation_id', 'sessionId', 'session_id']) if (!u.session && typeof body[k] === 'string') u.session = body[k] as string;
    if (!u.model && typeof body.model === 'string') u.model = body.model;
    if (/^turn[._]?(complete|completed|end)$/i.test(type)) {
      const x = obj(body.usage) ?? {};
      u.turns++;
      u.input += num(x.input_tokens) + num(x.inputTokens) + num(x.promptTokenCount);
      u.output += num(x.output_tokens) + num(x.outputTokens) + num(x.candidatesTokenCount);
      u.cached += num(x.cached_input_tokens) + num(x.cachedContentTokenCount);
    }
    if (/^error$/i.test(type)) u.error = String(body.message ?? 'the engine reported an error');
  }
}

export const parseUsage = (stdout: string, engine: EngineId): Usage => { const p = new UsageParser(engine); p.write(stdout); return p.end(); };

/** USD for a run: the engine's own figure when it gives one, else tokens x the price table, else undefined (unpriced). */
export const priceUsage = (u: Usage, prices: Prices = {}, model = u.model): number | undefined => {
  if (u.usd !== undefined) return u.usd;
  const p = model && (prices[model] ?? Object.entries(prices).find(([k]) => model.startsWith(k))?.[1]);
  if (!p) return undefined;
  const cachedPrice = p.cached ?? p.input;
  return ((u.input - u.cached) * p.input + u.cached * cachedPrice + u.output * p.output) / 1e6;
};
