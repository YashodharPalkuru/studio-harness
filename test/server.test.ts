import {test} from 'node:test';
import {realpathSync} from 'node:fs';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createServer} from '../src/server';
import {TOOLS} from '../src/tools';
import {readTrace, summarize, Trace} from '../src/trace';

const FIX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const setup = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-'));
  cpSync(join(FIX, 'channel'), dir, {recursive: true});
  const traceFile = join(dir, 'trace.jsonl');
  const server = createServer({channel: dir, vp: [process.execPath, join(FIX, 'fake-vp.mjs')], trace: new Trace(traceFile, 'r1')});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '0'});
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({name, arguments: args}) as {content: {text: string}[]; isError?: boolean};
    return {text: r.content.map((c) => c.text).join(''), isError: !!r.isError};
  };
  return {dir, traceFile, client, call};
};

test('every tool is listed with its schema', async () => {
  const {client} = await setup();
  const {tools} = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS.map((t) => t.name).sort());
  assert.ok(tools.find((t) => t.name === 'video_write')?.annotations?.readOnlyHint === false);
});

test('a vp tool runs vp in the channel folder as an agent run', async () => {
  const {dir, call} = await setup();
  const r = await call('video_status', {slug: 'demo'});
  assert.equal(r.isError, false);
  const out = JSON.parse(r.text);
  assert.deepEqual(out.args, ['explainer', 'status', 'demo']);
  assert.equal(out.agentRun, '1');
  assert.equal(realpathSync(out.cwd), realpathSync(dir), 'macOS: /var is /private/var');
});

test('optional flags map to vp flags', async () => {
  const {call} = await setup();
  assert.deepEqual(JSON.parse((await call('shot_cards', {intent: 'hook'})).text).args, ['shots', 'list', '--intent', 'hook']);
  assert.deepEqual(JSON.parse((await call('shot_cards')).text).args, ['shots', 'list']);
  assert.deepEqual(JSON.parse((await call('helper', {job: 'critic', slug: 'demo', ask: 'judge story-drafts.md'})).text).args, ['helper', 'critic', 'demo', 'judge story-drafts.md']);
});

test('bad slugs and owner files are refused', async () => {
  const {call} = await setup();
  assert.equal((await call('video_status', {slug: '../etc'})).isError, true);
  assert.equal((await call('video_write', {slug: 'demo', file: 'picks.json', text: '{}'})).isError, true);
  assert.equal((await call('video_read', {slug: 'demo', file: '../../channel.yaml'})).isError, true);
  assert.equal((await call('video_read', {slug: 'nope', file: 'brief.md'})).isError, true);
});

test('file tools read and write inside the video folder; JSON is checked', async () => {
  const {dir, call} = await setup();
  assert.match((await call('video_read', {slug: 'demo', file: 'brief.md'})).text, /jet blades/);
  assert.equal((await call('video_write', {slug: 'demo', file: 'shots.json', text: '{oops'})).isError, true);
  assert.equal(existsSync(join(dir, 'videos/demo/shots.json')), false);
  assert.equal((await call('video_write', {slug: 'demo', file: 'shots.json', text: '{"shots":[]}'})).isError, false);
  assert.equal(readFileSync(join(dir, 'videos/demo/shots.json'), 'utf8'), '{"shots":[]}\n');
});

test('channel memory joins CLAUDE.md and lessons', async () => {
  const {call} = await setup();
  const t = (await call('channel_lessons')).text;
  assert.match(t, /## CLAUDE.md/); assert.match(t, /## lessons\/01-hooks.md/);
});

test('a failing vp command is an error result, and every call is traced', async () => {
  const {traceFile, call} = await setup();
  process.env.FAKE_VP_FAIL = 'qa';
  try {
    const r = await call('qa', {slug: 'demo'});
    assert.equal(r.isError, true); assert.match(r.text, /failed on purpose/);
  } finally { delete process.env.FAKE_VP_FAIL; }
  await call('video_write', {slug: 'demo', file: 'notes.md', text: 'secret-ish long text'});
  const ev = readTrace(traceFile);
  assert.equal(ev.length, 2);
  const w = ev[1] as unknown as {args: {text: string}};
  assert.equal(w.args.text, '<20 chars>', 'file bodies are not copied into the trace');
  const s = summarize(ev);
  assert.equal(s.calls, 2); assert.equal(s.failed, 1); assert.equal(s.byTool.qa.failed, 1);
});

test('vp_run follows the policy; jobs, approvals and memory go through the store', async () => {
  const {MemoryDocStore} = await import('../src/store');
  const dir = mkdtempSync(join(tmpdir(), 'harness-'));
  cpSync(join(FIX, 'channel'), dir, {recursive: true});
  const store = new MemoryDocStore();
  const server = createServer({channel: dir, vp: [process.execPath, join(FIX, 'fake-vp.mjs')], store, engine: 'codex', run: 'r9'});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '0'});
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({name, arguments: args}) as {content: {text: string}[]; isError?: boolean};
    return {text: r.content.map((c) => c.text).join(''), isError: !!r.isError};
  };
  assert.deepEqual(JSON.parse((await call('vp_run', {argv: ['pace', 'demo']})).text).args, ['pace', 'demo']);
  assert.match((await call('vp_run', {argv: ['render', 'demo']})).text, /job_start/);
  assert.match((await call('vp_run', {argv: ['publish', 'demo', '--upload']})).text, /request_approval/);
  assert.match((await call('vp_run', {argv: ['studio']})).text, /owner/);
  assert.match((await call('job_start', {argv: ['render', 'demo']})).text, /^Queued: job/);
  assert.match((await call('job_start', {argv: ['render', 'demo']})).text, /^Already queued/);
  assert.match((await call('job_status')).text, /queued\s+vp render demo/);
  assert.equal((await call('job_start', {argv: ['voice', 'demo', '--final', '--confirm']})).isError, true);
  assert.match((await call('request_approval', {argv: ['voice', 'demo', '--final', '--confirm'], reason: 'final voice'})).text, /approval/);
  assert.match((await call('memory_propose', {text: 'Every shot shows the object being named', source: 'demo'})).text, /waits for the owner/);
  assert.match((await call('memory_recall', {query: 'object'})).text, /no matching/);
  const {listApprovals} = await import('../src/approvals');
  const {channelInfo} = await import('../src/channel');
  const aps = await listApprovals(store, channelInfo(dir).id, 'pending');
  assert.deepEqual(aps.map((x) => x.kind).sort(), ['lesson', 'vp']);
  assert.equal(aps.find((x) => x.kind === 'vp')?.engine, 'codex');
});

test('channel_lessons still returns the channel files when the store fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-'));
  cpSync(join(FIX, 'channel'), dir, {recursive: true});
  const broken = {put: async () => { throw new Error('throttled'); }, get: async () => { throw new Error('throttled'); }, query: async () => { throw new Error('throttled'); }, delete: async () => false};
  const {callTool} = await import('../src/server');
  const r = await callTool({channel: dir, vp: ['true'], store: broken}, TOOLS.find((t) => t.name === 'channel_lessons')!, {});
  assert.equal(r.code, 0); assert.match(r.text, /Channel rules/); assert.match(r.text, /could not be read: throttled/);
});

test('a shared store needs a channel handle; a folder store path is made absolute', async () => {
  const {openStore, absoluteStoreSpec} = await import('../src/store');
  const dir = mkdtempSync(join(tmpdir(), 'nohandle-'));
  await assert.rejects(openStore(dir, 'dynamo:t'), /handle/);
  assert.equal(absoluteStoreSpec('state'), join(process.cwd(), 'state'));
  assert.equal(absoluteStoreSpec('dynamo:t@x'), 'dynamo:t@x');
});

test('trace summary adds tokens and cost from run-end', () => {
  const s = summarize([
    {t: 'run-start', at: '', run: 'r', engine: 'codex', step: 'shots', slug: 'x'},
    {t: 'run-end', at: '', run: 'r', ok: true, ms: 1000, usage: {input: 10, output: 5, cached: 2, turns: 1}},
  ] as never);
  assert.equal(s.engine, 'codex'); assert.equal(s.tokens.input, 10); assert.equal(s.unpriced, 1); assert.equal(s.ok, true);
});

test('trace: a failed call keeps only its error lines, with secrets blanked', async () => {
  const {errorLines} = await import('../src/server');
  const out = '# Brief\nThe hook is about jets.\napi_key = sk-abc123def\nError: voice provider refused, token=ghp_zzzz1234\n';
  const e = errorLines(out);
  assert.doesNotMatch(e, /hook is about jets/); assert.doesNotMatch(e, /ghp_zzzz/); assert.match(e, /refused/);
  assert.equal(errorLines('just a body'), 'failed (no error line in the output)');
});

test('skill: engines read the platform\'s own skill, whole or one step, found from the vp command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-'));
  cpSync(join(FIX, 'channel'), dir, {recursive: true});
  const server = createServer({channel: dir, vp: [process.execPath, join(FIX, 'vp-root', 'cli', 'vp.mjs')]});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '0'});
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => { const r = await client.callTool({name: 'skill', arguments: args}) as {content: {text: string}[]; isError?: boolean}; return {text: r.content.map((c) => c.text).join(''), isError: !!r.isError}; };
  const facts = await call({name: 'video-explainer', step: 'Facts'});
  assert.equal(facts.isError, false, facts.text);
  assert.match(facts.text, /Read channel\.yaml first/); assert.match(facts.text, /Numbered facts/);
  assert.doesNotMatch(facts.text, /Three scripts/, 'only the asked step');
  assert.match(facts.text, /Never run --confirm/, 'rules after the steps come with every step');
  assert.doesNotMatch(facts.text, /^name:/m, 'no front matter');
  assert.match((await call({name: 'video-explainer'})).text, /Three scripts/);
  const bad = await call({name: 'nope'});
  assert.equal(bad.isError, true); assert.match(bad.text, /there are: video-explainer/);
  assert.match((await call({name: 'video-explainer', step: 'Voice'})).text, /steps: Topic, Facts, Story/);
});

test('skill root: found through a small wrapper script that names cli/vp.mjs', async () => {
  const {vpRoot} = await import('../src/skills');
  const {writeFileSync, chmodSync} = await import('node:fs');
  const bin = mkdtempSync(join(tmpdir(), 'bin-')), w = join(bin, 'vp');
  writeFileSync(w, `#!/bin/sh\nexec node "${join(FIX, 'vp-root', 'cli', 'vp.mjs')}" "$@"\n`); chmodSync(w, 0o755);
  assert.equal(vpRoot(['vp'], '/', {PATH: bin}), join(FIX, 'vp-root'));
  assert.equal(vpRoot(['nothing'], '/', {PATH: bin, HARNESS_VP_ROOT: '/x'}), '/x');
});
