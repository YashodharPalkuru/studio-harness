#!/usr/bin/env node
// Stands in for an engine: prints Claude-style stream-json (init + result) and exits. FAKE_ENGINE_ERROR=1: an error result.
const err = process.env.FAKE_ENGINE_ERROR === '1';
console.log(JSON.stringify({type: 'system', subtype: 'init', session_id: 'sess-1', model: 'fake-model'}));
console.log(JSON.stringify({type: 'result', is_error: err, result: err ? 'Authentication error' : 'done', num_turns: 3, session_id: 'sess-1', total_cost_usd: 0.01,
  usage: {input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 50, output_tokens: 20}, modelUsage: {'fake-model': {}}}));
