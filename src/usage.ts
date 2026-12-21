/**
 * What a run cost, read from the engine's own event stream (stdout, one JSON object per line). Tolerant by design:
 * the three engines name things differently and change between versions, so it looks for known field names at any
 * depth instead of matching exact event shapes.
 *
 *   Claude Code stream-json: final {"type":"result", total_cost_usd, usage:{input_tokens, output_tokens,
 *     cache_read_input_tokens, cache_creation_input_tokens}, session_id, modelUsage:{<model>:{...}}}
 *   Codex exec --json: {"type":"thread.started", thread_id} and {"type":"turn.completed", usage:{input_tokens,
 *     cached_input_tokens, output_tokens}} per turn
 *   Antigravity: events nest as {event, <event>:{...}}; usage is per conversation (summed the same way)
 */
export type Usage = {session?: string; model?: string; input: number; output: number; cached: number; usd?: number; turns: number; error?: string};
export type Prices = Record<string, {input: number; output: number; cached?: number}>; // USD per million tokens

const walk = (x: unknown, f: (o: Record<string, unknown>) => void, depth = 0) => {
  if (!x || typeof x !== 'object' || depth > 6) return;
  if (Array.isArray(x)) { x.forEach((y) => walk(y, f, depth + 1)); return; }
  f(x as Record<string, unknown>);
  for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v, f, depth + 1);
};
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export const parseUsage = (stdout: string): Usage => {
  const u: Usage = {input: 0, output: 0, cached: 0, turns: 0};
  let finalTotals: {input: number; output: number; cached: number} | undefined;
  for (const line of stdout.split('\n')) {
    const t = line.trim(); if (!t.startsWith('{')) continue;
    let e: Record<string, unknown>; try { e = JSON.parse(t); } catch { continue; }
    const type = String(e.type ?? e.event ?? '');
    walk(e, (o) => {
      for (const k of ['session_id', 'thread_id', 'conversation_id', 'sessionId', 'conversationId']) if (typeof o[k] === 'string' && !u.session) u.session = o[k] as string;
      if (typeof o.model === 'string' && !u.model) u.model = o.model;
      if (typeof o.total_cost_usd === 'number') u.usd = o.total_cost_usd;
      if (typeof o.is_error === 'boolean' && o.is_error && typeof o.result === 'string') u.error = o.result;
    });
    if (type === 'result' && e.usage && typeof e.usage === 'object') { // Claude: the result carries the whole run's totals
      const x = e.usage as Record<string, unknown>;
      finalTotals = {input: num(x.input_tokens) + num(x.cache_creation_input_tokens), output: num(x.output_tokens), cached: num(x.cache_read_input_tokens)};
      if (e.modelUsage && typeof e.modelUsage === 'object') u.model = Object.keys(e.modelUsage).join('+') || u.model;
      u.turns = num(e.num_turns) || u.turns;
      continue;
    }
    // per-turn usage (Codex turn.completed, Antigravity per-conversation): sum it
    let x: Record<string, unknown> | undefined;
    walk(e, (o) => { if (!x && o.usage && typeof o.usage === 'object') x = o.usage as Record<string, unknown>; });
    if (x && /turn|complete|usage|result|done|end/i.test(type)) {
      u.turns++;
      u.input += num(x.input_tokens) + num(x.prompt_tokens) + num(x.inputTokens) + num(x.promptTokenCount);
      u.output += num(x.output_tokens) + num(x.completion_tokens) + num(x.outputTokens) + num(x.candidatesTokenCount);
      u.cached += num(x.cached_input_tokens) + num(x.cache_read_input_tokens) + num(x.cachedContentTokenCount);
    }
  }
  if (finalTotals) Object.assign(u, finalTotals);
  return u;
};

/** USD for a run: the engine's own figure when it gives one, else tokens x the price table, else undefined (unpriced). */
export const priceUsage = (u: Usage, prices: Prices = {}): number | undefined => {
  if (u.usd !== undefined) return u.usd;
  const p = u.model && (prices[u.model] ?? Object.entries(prices).find(([k]) => u.model!.startsWith(k))?.[1]);
  if (!p) return undefined;
  const fresh = Math.max(0, u.input - (p.cached !== undefined ? u.cached : 0));
  return (fresh * p.input + u.output * p.output + (p.cached !== undefined ? u.cached * p.cached : 0)) / 1e6;
};
