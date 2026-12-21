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
 *   Antigravity (checked, 1.6.1): totals from the final {event:"result"}; thinking tokens count as output.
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
    // agy (checked, 1.6.1): {event:"init", conversation_id}; {event:"step_update", step_update:{..., usage}} per step;
    // final {event:"result", result:{conversation_id, status, usage:{input_tokens (cache reads not included),
    // output_tokens, thinking_tokens, cache_read_tokens, total_tokens}, denied_actions:[...]}}
    if (type === 'init' && typeof e.conversation_id === 'string') u.session = e.conversation_id;
    if (type === 'result') {
      const r = obj(e.result) ?? {}, x = obj(r.usage) ?? {};
      const read = num(x.cache_read_tokens);
      u.input = num(x.input_tokens) + read; u.cached = read; u.output = num(x.output_tokens) + num(x.thinking_tokens);
      u.turns = num(r.num_turns);
      if (typeof r.conversation_id === 'string') u.session = r.conversation_id;
      if (typeof r.model === 'string') u.model = r.model;
      const denied = Array.isArray(r.denied_actions) ? r.denied_actions as Record<string, unknown>[] : [];
      if (r.status && r.status !== 'SUCCESS') u.error = `agy ended with ${String(r.status)}`;
      else if (denied.length) u.error = `agy denied ${denied.map((d) => String(d.display_name ?? d.action)).join(', ')}`;
    }
  }
}

export const parseUsage = (stdout: string, engine: EngineId): Usage => { const p = new UsageParser(engine); p.write(stdout); return p.end(); };

/**
 * A model's price: exact name, then the longest name prefix, then `re:<source>` keys (vp's table) tested the way vp
 * tests them, unanchored, first match in vp's order, so the harness and vp's ledger price a model the same.
 */
export const priceFor = (model: string, prices: Prices) => {
  if (prices[model]) return prices[model];
  const plain = Object.keys(prices).filter((k) => !k.startsWith('re:'));
  const pre = plain.filter((k) => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (pre) return prices[pre];
  return Object.entries(prices).find(([k]) => { if (!k.startsWith('re:')) return false; try { return new RegExp(k.slice(3)).test(model); } catch { return false; } })?.[1];
};

/** USD for a run: the engine's own figure when it gives one, else tokens x the price table, else undefined (unpriced). */
export const priceUsage = (u: Usage, prices: Prices | Prices[] = {}, model = u.model): number | undefined => {
  if (u.usd !== undefined) return u.usd;
  // several tables: the first that prices the model wins (the owner's prices.json before vp's table)
  const p = model ? (Array.isArray(prices) ? prices : [prices]).map((t) => priceFor(model, t)).find(Boolean) : undefined;
  if (!p) return undefined;
  const cachedPrice = p.cached ?? p.input;
  return ((u.input - u.cached) * p.input + u.cached * cachedPrice + u.output * p.output) / 1e6;
};
