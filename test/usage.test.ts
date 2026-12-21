import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseUsage, priceFor, priceUsage, UsageParser} from '../src/usage';

const lines = (...xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join('\n');

test('Claude (fields as seen on the Mac, 2.1.347): input counts cache reads, cost and session from the result', () => {
  const u = parseUsage(lines(
    {type: 'system', subtype: 'init', session_id: '04129eaf', model: 'claude-haiku-5-5', tools: [{input: {model: 'not-me'}}]},
    {type: 'assistant', message: {model: 'x', usage: {input_tokens: 5, output_tokens: 5}}},
    {type: 'result', subtype: 'success', is_error: false, num_turns: 7, session_id: '04129eaf', total_cost_usd: 0.00277437,
      usage: {input_tokens: 10, cache_creation_input_tokens: 9629, cache_read_input_tokens: 34957, output_tokens: 996}, modelUsage: {'claude-haiku-5-5': {}}}), 'claude');
  assert.deepEqual({s: u.session, m: u.model, i: u.input, c: u.cached, o: u.output, usd: u.usd, t: u.turns, e: u.error},
    {s: '04129eaf', m: 'claude-haiku-5-5', i: 10 + 9629 + 34957, c: 34957, o: 996, usd: 0.00277437, t: 7, e: undefined});
});
test('Claude: an error result is reported', () => {
  assert.match(parseUsage(lines({type: 'result', is_error: true, result: 'Authentication error', usage: {}}), 'claude').error ?? '', /Authentication/);
});
test('Codex (as seen on the Mac, 0.177.4): turns summed; no model in the stream, priced with the run\'s model', () => {
  const u = parseUsage(lines({type: 'thread.started', thread_id: '01a299b3'}, {type: 'item.completed', item: {usage: {input_tokens: 999}}},
    {type: 'turn.completed', usage: {input_tokens: 86877, cached_input_tokens: 82929, cache_write_input_tokens: 0, output_tokens: 338}}), 'codex');
  assert.deepEqual([u.session, u.input, u.cached, u.output, u.turns, u.model], ['01a299b3', 86877, 82929, 338, 1, undefined]);
  assert.equal(priceUsage(u), undefined, 'unpriced without a model');
  const usd = priceUsage(u, {'gpt-6.2': {input: 2, output: 10, cached: 0.2}}, 'gpt-6.2-sol')!;
  assert.ok(Math.abs(usd - ((86877 - 82929) * 2 + 82929 * 0.2 + 338 * 10) / 1e6) < 1e-12);
});
test('Antigravity (events as seen on the Mac, 1.6.1): totals from the result; denied actions fail the run', () => {
  const run = (extra: Record<string, unknown> = {}) => parseUsage(lines(
    {event: 'init', conversation_id: '683068e0', init: {cwd: '/tmp/ch'}},
    {event: 'step_update', step_update: {step_type: 'agent_response', usage: {input_tokens: 12657, output_tokens: 639}}},
    {event: 'result', result: {conversation_id: '683068e0', status: 'SUCCESS', num_turns: 1, usage: {input_tokens: 23697, output_tokens: 1255, thinking_tokens: 706, cache_read_tokens: 48019, total_tokens: 24952}, denied_actions: [], ...extra}}), 'agy');
  const u = run();
  assert.deepEqual([u.session, u.input, u.cached, u.output, u.turns, u.error], ['683068e0', 23697 + 48019, 48019, 1255 + 706, 1, undefined]);
  assert.match(run({denied_actions: [{action: 'mcp', display_name: 'McpTool'}]}).error!, /denied McpTool/);
  assert.match(run({status: 'ERROR'}).error!, /ERROR/);
});
test('streamed in odd chunks it gives the same totals', () => {
  const text = lines({type: 'thread.started', thread_id: 't'}, ...Array.from({length: 50}, () => ({type: 'turn.completed', usage: {input_tokens: 10, output_tokens: 1}})));
  const p = new UsageParser('codex');
  for (let i = 0; i < text.length; i += 7) p.write(text.slice(i, i + 7));
  assert.deepEqual([p.end().input, p.u.turns], [500, 50]);
});
test('junk lines are ignored', () => { assert.equal(parseUsage('hello\n{bad json\n', 'codex').turns, 0); });

test('prices: vp patterns match as vp does; the owner table wins over vp\'s', () => {
  const vpT = {'re:gpt-6(\\.\\d)?-sol': {input: 2, output: 10}, 're:gpt-6': {input: 9, output: 9}}, own = {'gpt-6-m': {input: 1, output: 1}};
  assert.equal(priceFor('gpt-6.2-sol-2026-12-01', vpT)?.input, 2, 'vp\'s patterns match the way vp matches them');
  assert.equal(priceFor('gpt-6.2-sol', vpT)?.input, 2, 'first match in vp\'s order');
  const u = {input: 1e6, output: 0, cached: 0, turns: 1} as never;
  assert.equal(priceUsage(u, [own, vpT], 'gpt-6-mini'), 1);
});

test('codex default model: top-level key only, either quote style', async () => {
  const {mkdtempSync, writeFileSync} = await import('node:fs'), {tmpdir} = await import('node:os'), {join} = await import('node:path');
  const {codexDefaultModel} = await import('../src/runner');
  const d = mkdtempSync(join(tmpdir(), 'codex-'));
  writeFileSync(join(d, 'config.toml'), '[profiles.fast]\nmodel = "gpt-6-mini"\n'); assert.equal(codexDefaultModel(d), undefined);
  writeFileSync(join(d, 'config.toml'), "model = 'gpt-6.2-sol'\n[x]\nmodel = \"y\"\n"); assert.equal(codexDefaultModel(d), 'gpt-6.2-sol');
});

test('codex default model: a chosen profile\'s model wins', async () => {
  const {mkdtempSync, writeFileSync} = await import('node:fs'), {tmpdir} = await import('node:os'), {join} = await import('node:path');
  const {codexDefaultModel} = await import('../src/runner');
  const d = mkdtempSync(join(tmpdir(), 'codex-'));
  writeFileSync(join(d, 'config.toml'), 'model = "gpt-6.2-sol"\nprofile = "deep"\n\n[profiles.deep]\nmodel = "gpt-6.3-astra"\n');
  assert.equal(codexDefaultModel(d), 'gpt-6.3-astra');
  writeFileSync(join(d, 'config.toml'), 'model = "gpt-6.2-sol"\nprofile = "nomodel"\n[profiles.nomodel]\nx = 1\n');
  assert.equal(codexDefaultModel(d), 'gpt-6.2-sol');
});

test('codex session model: read from Codex\'s own session file for the run', async () => {
  const {mkdtempSync, mkdirSync, writeFileSync} = await import('node:fs'), {tmpdir} = await import('node:os'), {join} = await import('node:path');
  const {codexSessionModel} = await import('../src/runner');
  const home = mkdtempSync(join(tmpdir(), 'codex-')), d = new Date();
  const dir = join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'rollout-2026-12-22T00-03-30-01a299e1-0f17.jsonl'), '{"type":"session_meta","payload":{"id":"01a299e1-0f17"}}\n{"type":"turn_context","payload":{"model":"gpt-6.3-astra"}}\n');
  assert.equal(codexSessionModel('01a299e1-0f17', home), 'gpt-6.3-astra');
  assert.equal(codexSessionModel('nope', home), undefined);
  assert.equal(codexSessionModel('../x', home), undefined);
});
