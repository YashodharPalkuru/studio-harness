import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gate, listScores, parseScore, runBench, scoreboard, Suite} from '../src/bench';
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
    assert.match(readFileSync(join(channelInfo(dir).videos, o.slug, 'brief.md'), 'utf8'), /jet blades/, 'the topic\'s inputs are copied');
    assert.equal(existsSync(join(channelInfo(dir).videos, o.slug, 'picks.json')), false, 'only the kept files');
    return {run: `r-${o.engine}`, ok: true, code: 0, ms: 1000, usage: {input: 10, output: 5, cached: 0, turns: 1}, usd: 0.02, trace: '', dir: ''};
  };
  process.env.FAKE_VP_SCORES = JSON.stringify({claude: 8, codex: 6});
  let first;
  try { first = await runBench({store, channel: dir, vp: VP, suite, run: fakeRun}); } finally { delete process.env.FAKE_VP_SCORES; }
  assert.deepEqual(first.map((s) => [s.engine, s.score, s.slug]), [['claude', 8, 'demo'], ['codex', 6, 'demo']]);
  const ch = channelInfo(dir).id;
  assert.equal((await listScores(store, ch, 'shots-basic')).length, 2);
  const rows = scoreboard(await listScores(store, ch));
  assert.deepEqual(rows.map((r) => [r.engine, r.mean, r.usd]), [['claude', 8, 0.02], ['codex', 6, 0.02]]);
  assert.ok(gate(first, await listScores(store, ch), 1).every((g) => g.pass), 'first batch passes');

  // a later batch: codex drops by 2 (fails), claude by 0.5 (within the limit)
  const later = first.map((s) => ({...s, id: `${s.id}x`, at: new Date(Date.parse(s.at) + 3 * 3600_000).toISOString(), score: s.engine === 'codex' ? 4 : 7.5}));
  const g = gate(later, [...first, ...later], 1);
  assert.deepEqual(g.map((x) => [x.engine, x.pass]), [['claude', true], ['codex', false]]);
  const broken = [{...later[0], id: 'y', ok: false, score: undefined}];
  assert.equal(gate(broken, [...first, ...broken], 1)[0].pass, false, 'an engine that stops working fails the gate');
});
