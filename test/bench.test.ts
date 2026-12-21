import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {acceptBatch, gate, listScores, parseScore, runBench, saveVerdict, scoreboard, Suite, type BatchVerdict} from '../src/bench';
import {channelInfo} from '../src/channel';
import {runStep} from '../src/runner';
import {MemoryDocStore} from '../src/store';
import {readTrace, summarize} from '../src/trace';

const FIX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VP = [process.execPath, join(FIX, 'fake-vp.mjs')];
const chan = () => { const d = mkdtempSync(join(tmpdir(), 'bench-')); cpSync(join(FIX, 'channel'), d, {recursive: true}); return d; };

test('runStep: the engine\'s usage lands in the trace; an error result fails the run even with exit 0', async () => {
  const dir = chan();
  const r = await runStep({engine: 'claude', step: 'smoke', slug: 'demo', channel: dir, binOverride: [process.execPath, join(FIX, 'fake-engine.mjs')]});
  assert.equal(r.ok, true); assert.equal(r.usage.session, 'sess-1'); assert.equal(r.usd, 0.01);
  const s = summarize(readTrace(r.trace));
  assert.deepEqual([s.engine, s.step, s.tokens.input, s.tokens.cached, s.usd], ['claude', 'smoke', 150, 50, 0.01]);
  assert.ok(existsSync(join(r.dir, 'mcp.claude.json')));
  process.env.FAKE_ENGINE_ERROR = '1';
  try {
    const bad = await runStep({engine: 'claude', step: 'smoke', slug: 'demo', channel: dir, binOverride: [process.execPath, join(FIX, 'fake-engine.mjs')]});
    assert.equal(bad.ok, false); assert.equal(bad.code, 0); assert.match(bad.usage.error!, /Authentication/);
  } finally { delete process.env.FAKE_ENGINE_ERROR; }
});

test('parseScore takes the last score, not the format line', () => {
  assert.equal(parseScore('The format is SCORE: n.\nSCORE: 7.5', 'SCORE:\\s*(\\d+(?:\\.\\d+)?)'), 7.5);
  assert.equal(parseScore('no score', 'SCORE:\\s*(\\d+)'), undefined);
});

test('bench: fresh copies per engine, scored, stored; scoreboard and the drop gate', async () => {
  const dir = chan(), store = new MemoryDocStore();
  const suite = Suite.parse({name: 'shots-basic', step: 'shots', engines: ['claude', 'codex'], topics: [{slug: 'demo'}], keep: ['brief.md'],
    scorer: {vp: ['helper', 'critic', '{slug}', 'score it']}, dropLimit: 1});
  const fakeRun: Parameters<typeof runBench>[0]['run'] = async (o) => {
    assert.notEqual(o.channel, dir, 'each run gets its own channel copy');
    assert.match(readFileSync(join(channelInfo(o.channel).videos, o.slug, 'brief.md'), 'utf8'), /jet blades/, 'the topic\'s inputs are copied');
    assert.equal(existsSync(join(channelInfo(o.channel).videos, o.slug, 'picks.json')), false, 'only the kept files');
    assert.equal(existsSync(join(channelInfo(dir).videos, o.slug)), false, 'the owner\'s channel gets no bench folders');
    const y = readFileSync(join(o.channel, 'channel.yaml'), 'utf8');
    assert.match(y, new RegExp(`research: ${o.engine === 'claude' ? 'default' : o.engine}`), 'research helper runs on the engine under test');
    assert.match(y, /handle: "?@fixture-channel/, 'the rest of channel.yaml is kept');
    assert.ok(o.env?.VOICE_LEDGER?.startsWith(o.channel), 'helpers write the copy\'s ledger, never the owner\'s');
    assert.equal(o.runsDir, join(dir, '.harness', 'runs'), 'traces land in the owner\'s run list');
    const {writeFileSync} = await import('node:fs'); writeFileSync(join(channelInfo(o.channel).videos, o.slug, 'facts.md'), 'made by the engine');
    return {run: `r-${o.engine}`, ok: true, code: 0, ms: 1000, usage: {input: 10, output: 5, cached: 0, turns: 1}, usd: 0.02, trace: '', dir: ''};
  };
  process.env.FAKE_VP_SCORES = JSON.stringify({claude: 8, codex: 6});
  let first;
  try { first = await runBench({store, channel: dir, vp: VP, suite, run: fakeRun}); } finally { delete process.env.FAKE_VP_SCORES; }
  assert.deepEqual(first.map((s) => [s.engine, s.score, s.slug]), [['claude', 8, 'demo'], ['codex', 6, 'demo']]);
  const home = join(dir, '.harness', 'bench', first[0].batch);
  assert.equal(readFileSync(join(home, 'videos', 'bench-shots-basic-demo-codex', 'facts.md'), 'utf8'), 'made by the engine', 'the engine\'s output is kept');
  assert.equal(existsSync(join(home, 'codex-demo')), false, 'the channel copy is removed after scoring');
  const ch = channelInfo(dir).id;
  assert.equal((await listScores(store, ch, 'shots-basic')).length, 2);
  const rows = scoreboard(await listScores(store, ch));
  assert.deepEqual(rows.map((r) => [r.engine, r.mean, r.usd]), [['claude', 8, 0.02], ['codex', 6, 0.02]]);
  const v1 = gate(first, await listScores(store, ch), [], 1);
  assert.ok(v1.every((g) => g.pass), 'first batch passes');
  const verdicts: BatchVerdict[] = [{batch: first[0].batch, suite: 'shots-basic', at: '2026-12-21T10:00:00Z', accepted: ['claude', 'codex'], dropped: [], by: 'gate'}];

  // a later batch: codex drops by 2 (fails), claude by 0.5 (within the limit)
  const later = first.map((s) => ({...s, id: `${s.id}x`, batch: 'b2', score: s.engine === 'codex' ? 4 : 7.5}));
  const g = gate(later, [...first, ...later], verdicts, 1);
  assert.deepEqual(g.map((x) => [x.engine, x.pass, x.before]), [['claude', true, 8], ['codex', false, 6]]);
  verdicts.push({batch: 'b2', suite: 'shots-basic', at: '2026-12-21T11:00:00Z', accepted: ['claude'], dropped: ['codex'], by: 'gate'});
  // run again: codex is still compared with the last ACCEPTED batch (6), not with its own drop (4)
  const third = later.map((s) => ({...s, id: `${s.id}y`, batch: 'b3'}));
  assert.equal(gate(third, [...first, ...later, ...third], verdicts, 1).find((x) => x.engine === 'codex')?.before, 6);
  const broken = [{...later[0], id: 'y', batch: 'b4', ok: false, score: undefined}];
  assert.equal(gate(broken, [...first, ...later, ...broken], verdicts, 1)[0].pass, false, 'an engine that stops working fails the gate');
});

test('bench: owner accepts a drop; a missing topic stops before any run; runs get their own store', async () => {
  const dir = chan(), store = new MemoryDocStore(), ch = channelInfo(dir).id;
  await saveVerdict(store, ch, {batch: 'b2', suite: 's', at: 'x', accepted: ['claude'], dropped: ['codex'], by: 'gate'});
  const v = await acceptBatch(store, ch, 's', 'b2');
  assert.deepEqual([v.accepted, v.dropped, v.by], [['claude', 'codex'], [], 'owner']);
  assert.equal((await listScores(store, ch, 's')).length, 0, 'verdicts are not scores');
  const suite = (slug: string) => Suite.parse({name: 's', step: 'shots', engines: ['claude'], topics: [{slug}], scorer: {vp: ['helper', 'critic', '{slug}', 'x']}});
  let ran = 0;
  await assert.rejects(runBench({store, channel: dir, vp: VP, suite: suite('nope'), run: async () => { ran++; throw new Error('must not run'); }}), /no video "nope"/);
  assert.equal(ran, 0);
  let spec = '';
  process.env.FAKE_VP_SCORES = JSON.stringify({claude: 5});
  try {
    await runBench({store, channel: dir, vp: VP, suite: suite('demo'), run: async (o) => { spec = o.storeSpec!; return {run: 'r', ok: true, code: 0, ms: 1, usage: {input: 0, output: 0, cached: 0, turns: 0}, trace: '', dir: ''}; }});
  } finally { delete process.env.FAKE_VP_SCORES; }
  assert.match(spec, /\.harness\/bench\/[^/]+\/store$/);
});

test('runStep: agy\'s workspace config is placed for the run and removed after; the owner\'s own file is left alone', async () => {
  const dir = chan(), cfg = join(dir, '.agents', 'mcp_config.json');
  const {writeFileSync, mkdirSync} = await import('node:fs');
  // the fake engine prints whether the config exists while it runs
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, `import {existsSync} from 'node:fs'; console.log(JSON.stringify({event: 'result', result: {status: existsSync('.agents/mcp_config.json') ? 'SUCCESS' : 'MISSING', usage: {}}}));`);
  const r = await runStep({engine: 'agy', step: 'smoke', slug: 'demo', channel: dir, binOverride: [process.execPath, probe]});
  assert.equal(r.ok, true, r.usage.error); assert.equal(existsSync(cfg), false, 'removed after the run');
  assert.equal(existsSync(join(dir, '.agents')), false, 'and no empty .agents/ folder is left behind');
  mkdirSync(join(dir, '.agents'), {recursive: true}); writeFileSync(cfg, '{"mcpServers": {"mine": {}}}');
  await runStep({engine: 'agy', step: 'smoke', slug: 'demo', channel: dir, binOverride: [process.execPath, probe]});
  assert.equal(readFileSync(cfg, 'utf8'), '{"mcpServers": {"mine": {}}}', 'never overwrites the owner\'s file');
  // a studio lead's harness file (harness attach) is put back as it was, not deleted under the lead
  writeFileSync(cfg, '{"harness-managed": true, "mcpServers": {"vp": {"command": "lead"}}}');
  const probeRun = join(dir, 'probe-run.mjs');
  writeFileSync(probeRun, `import {readFileSync} from 'node:fs'; console.log(JSON.stringify({event: 'result', result: {status: readFileSync('.agents/mcp_config.json', 'utf8').includes('"lead"') ? 'STALE' : 'SUCCESS', usage: {}}}));`);
  const r2 = await runStep({engine: 'agy', step: 'smoke', slug: 'demo', channel: dir, binOverride: [process.execPath, probeRun]});
  assert.equal(r2.ok, true, 'the run had its own server');
  assert.equal(readFileSync(cfg, 'utf8'), '{"harness-managed": true, "mcpServers": {"vp": {"command": "lead"}}}');
});

test('runStep: a hung engine is stopped and the run says it timed out', async () => {
  const dir = chan(), {writeFileSync} = await import('node:fs');
  const hang = join(dir, 'hang.mjs'); writeFileSync(hang, 'setInterval(() => {}, 1000);');
  const r = await runStep({engine: 'claude', step: 'smoke', slug: 'demo', channel: dir, binOverride: [process.execPath, hang], timeoutMs: 300});
  assert.equal(r.ok, false); assert.match(r.usage.error!, /timed out/);
});

test('runStep: a Codex run gets an API-equivalent cost from vp\'s price table, with the model from Codex\'s own config', async () => {
  const dir = chan(), {writeFileSync, mkdtempSync} = await import('node:fs'), {tmpdir} = await import('node:os');
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-'));
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n[profiles.x]\nmodel = "other"\n');
  const eng = join(dir, 'codex.mjs');
  writeFileSync(eng, `console.log(JSON.stringify({type: 'thread.started', thread_id: 't1'})); console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 1000000, cached_input_tokens: 0, output_tokens: 100000}}));`);
  const prev = process.env.CODEX_HOME; process.env.CODEX_HOME = codexHome;
  try {
    const r = await runStep({engine: 'codex', step: 'smoke', slug: 'demo', channel: dir, vp: `${process.execPath} ${join(FIX, 'fake-vp.mjs')}`, binOverride: [process.execPath, eng]});
    assert.equal(r.model, 'gpt-6.2-sol');
    assert.equal(r.usd, 3, '1M input x $2 + 0.1M output x $10');
  } finally { if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev; }
});

test('summarize: a run recorded before usage existed is unmeasured, not zero', () => {
  const s = summarize([{t: 'run-start', engine: 'claude', step: 'smoke', slug: 'd'}, {t: 'run-end', ok: true, ms: 10}] as never);
  assert.equal(s.unmeasured, 1);
});

test('runStep: engines never see API keys or cloud billing switches unless that company is opted in', async () => {
  const dir = chan(), {writeFileSync} = await import('node:fs');
  const probe = join(dir, 'keys.mjs');
  writeFileSync(probe, `console.log(JSON.stringify({type: 'result', is_error: !!(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_USE_BEDROCK || process.env.OPENAI_API_KEY), result: 'x', total_cost_usd: 0, usage: {}}));`);
  const prev = {...process.env};
  Object.assign(process.env, {ANTHROPIC_API_KEY: 'k1', CLAUDE_CODE_USE_BEDROCK: '1', OPENAI_API_KEY: 'k2'});
  const go = (env?: Record<string, string>) => runStep({engine: 'claude', step: 'smoke', slug: 'demo', channel: dir, env, binOverride: [process.execPath, probe]});
  try {
    assert.equal((await go()).ok, true, 'all stripped');
    assert.equal((await go({ANTHROPIC_API_KEY: 'from-a-suite'})).ok, true, 'a key passed in by a caller is stripped too');
    process.env.STUDIO_CLAUDE_API_KEY = '1';
    assert.equal((await go()).ok, false, 'Claude\'s key kept when the owner chose API key for Claude');
    const {engineEnv} = await import('../src/runner');
    assert.equal(engineEnv({STUDIO_CLAUDE_API_KEY: '1', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o'}).OPENAI_API_KEY, undefined, 'other companies stay on their plan');
  } finally { for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'OPENAI_API_KEY', 'STUDIO_CLAUDE_API_KEY']) if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
});
