import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseUsage, priceUsage} from '../src/usage';

const lines = (...xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join('\n');

test('Claude: the result event carries totals, cost, session and model', () => {
  const u = parseUsage(lines(
    {type: 'system', subtype: 'init', session_id: 's1', model: 'claude-haiku-5-5'},
    {type: 'assistant', message: {usage: {input_tokens: 5, output_tokens: 5}}},
    {type: 'result', session_id: 's1', total_cost_usd: 0.0123, num_turns: 4, usage: {input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 900, output_tokens: 70}, modelUsage: {'claude-haiku-5-5': {}}}));
  assert.deepEqual({s: u.session, m: u.model, i: u.input, o: u.output, c: u.cached, usd: u.usd, t: u.turns}, {s: 's1', m: 'claude-haiku-5-5', i: 150, o: 70, c: 900, usd: 0.0123, t: 4});
});
test('Claude: an error result is reported', () => {
  assert.match(parseUsage(lines({type: 'result', is_error: true, result: 'Authentication error', usage: {}})).error ?? '', /Authentication/);
});
test('Codex: turns are summed; priced from the table', () => {
  const u = parseUsage(lines({type: 'thread.started', thread_id: 't9'}, {type: 'turn.started'},
    {type: 'turn.completed', usage: {input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200}},
    {type: 'turn.completed', usage: {input_tokens: 500, cached_input_tokens: 0, output_tokens: 100}}));
  assert.deepEqual([u.session, u.input, u.cached, u.output, u.turns], ['t9', 1500, 400, 300, 2]);
  assert.equal(priceUsage(u), undefined, 'no model, no table: unpriced');
  u.model = 'gpt-6.2-sol';
  assert.ok(Math.abs(priceUsage(u, {'gpt-6.2': {input: 2, output: 10, cached: 0.2}})! - (1100 * 2 + 300 * 10 + 400 * 0.2) / 1e6) < 1e-12);
});
test('Antigravity: nested events with usage are found', () => {
  const u = parseUsage(lines({event: 'conversation_start', conversation_start: {conversationId: 'c1'}},
    {event: 'turn_complete', turn_complete: {usage: {inputTokens: 300, outputTokens: 40}}}));
  assert.deepEqual([u.session, u.input, u.output], ['c1', 300, 40]);
});
test('junk lines are ignored', () => { assert.equal(parseUsage('hello\n{bad json\n').turns, 0); });
