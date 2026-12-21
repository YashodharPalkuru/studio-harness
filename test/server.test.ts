import {test} from 'node:test';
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
  assert.equal(out.cwd, dir);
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
