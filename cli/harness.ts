/**
 * harness serve --channel <dir> [--vp "<vp command>"] [--trace <file>] [--run <id>]   the MCP server on stdio
 * harness run <step> <slug> --engine claude|codex|agy --channel <dir> [--model m] [--vp ...] [--dry]   one step on one engine
 * harness eval <set.json> [--json]                                                     does the scorer agree with the owner?
 * harness trace <file.jsonl> [--json]                                                   what a run did
 */
import {spawn} from 'node:child_process';
import {mkdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {engineCall, isEngine, writeFiles, ENGINES} from '../src/engines';
import {DEFAULT_THRESHOLDS, evaluate, type EvalItem} from '../src/eval';
import {createServer} from '../src/server';
import {isStep, stepPrompt, STEPS} from '../src/steps';
import {readTrace, summarize, Trace} from '../src/trace';

const USAGE = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*\n/, '').replace(/^ \* ?/gm, '');
const die = (m: string): never => { console.error(`harness: ${m}`); process.exit(2); };
const argv = process.argv.slice(2);
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v ?? die(`--${n} needs a value`); };
const bool = (n: string) => { const i = argv.indexOf(`--${n}`); if (i < 0) return false; argv.splice(i, 1); return true; };
const vpArgv = (s: string | undefined) => (s ?? process.env.HARNESS_VP ?? 'vp').split(/\s+/).filter(Boolean);
const newRun = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${Math.random().toString(36).slice(2, 6)}`;

const [cmd, ...rest] = argv;
if (!cmd || cmd === 'help' || cmd === '--help') { console.log(USAGE.trim()); process.exit(0); }

if (cmd === 'serve') {
  const channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? die('--channel <dir>'));
  const trace = new Trace(flag('trace') ?? process.env.HARNESS_TRACE, flag('run') ?? process.env.HARNESS_RUN ?? newRun());
  const server = createServer({channel, vp: vpArgv(flag('vp')), trace});
  await server.connect(new StdioServerTransport());
} else if (cmd === 'run') {
  const engine = flag('engine') ?? 'claude', model = flag('model'), vp = flag('vp'), dry = bool('dry');
  const channel = resolve(flag('channel') ?? die('--channel <dir>'));
  const [step, slug] = argv.slice(1);
  if (!isEngine(engine)) die(`--engine: one of ${ENGINES.join(', ')}`);
  if (!step || !isStep(step)) die(`step: one of ${Object.keys(STEPS).join(', ')}`);
  if (!slug) die('a video slug');
  const run = newRun(), dir = join(channel, '.harness', 'runs', run);
  mkdirSync(dir, {recursive: true});
  const traceFile = join(dir, 'trace.jsonl'), trace = new Trace(traceFile, run);
  const self = fileURLToPath(new URL('./harness.mjs', import.meta.url));
  const mcp = {command: process.execPath, args: [self, 'serve'],
    env: {HARNESS_CHANNEL: channel, HARNESS_TRACE: traceFile, HARNESS_RUN: run, ...(vp ? {HARNESS_VP: vp} : {})}};
  const call = engineCall(engine as 'claude', mcp, stepPrompt(step as keyof typeof STEPS, slug), dir, model);
  writeFiles(call);
  if (dry) { console.log(JSON.stringify({run, bin: call.bin, args: call.args, files: Object.keys(call.files)}, null, 2)); process.exit(0); }
  trace.write({t: 'run-start', engine, step, slug});
  const t0 = Date.now();
  const child = spawn(call.bin, call.args, {cwd: channel, stdio: ['ignore', 'pipe', 'inherit'], env: {...process.env, VP_AGENT_RUN: '1'}});
  child.stdout.pipe(process.stdout);
  const code: number = await new Promise((r) => { child.on('close', (c) => r(c ?? 1)); child.on('error', (e) => { console.error(e.message); r(127); }); });
  trace.write({t: 'run-end', ok: code === 0, ms: Date.now() - t0, note: `exit ${code}`});
  console.error(`harness: run ${run} ${code === 0 ? 'done' : `failed (exit ${code})`}; trace ${traceFile}`);
  process.exit(code);
} else if (cmd === 'eval') {
  const json = bool('json');
  const file = rest.find((a) => !a.startsWith('--')) ?? die('eval <set.json>');
  const set = JSON.parse(readFileSync(file, 'utf8')) as {items: EvalItem[]; thresholds?: Partial<typeof DEFAULT_THRESHOLDS>};
  const r = evaluate(set.items, {...DEFAULT_THRESHOLDS, ...set.thresholds});
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.n} videos, ${r.pairs} pairs: agreement ${(r.pairwise * 100).toFixed(0)}%, Spearman ${r.spearman.toFixed(2)}`);
    for (const w of r.worst) console.log(`  disagrees: ${w.a} vs ${w.b}: owner ${w.owner.join(' vs ')}, score ${w.score.join(' vs ')}`);
  }
  process.exit(r.pass ? 0 : 1);
} else if (cmd === 'trace') {
  const json = bool('json');
  const s = summarize(readTrace(rest.find((a) => !a.startsWith('--')) ?? die('trace <file>')));
  if (json) console.log(JSON.stringify(s, null, 2));
  else {
    console.log(`${s.runs} run(s), ${s.calls} tool calls, ${s.failed} failed, ${(s.ms / 1000).toFixed(1)} s in tools`);
    for (const [t, b] of Object.entries(s.byTool).sort((a, b) => b[1].calls - a[1].calls)) console.log(`  ${t.padEnd(16)} ${b.calls} calls, ${b.failed} failed, ${(b.ms / 1000).toFixed(1)} s`);
  }
} else die(`unknown command "${cmd}"\n${USAGE}`);
