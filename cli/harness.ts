/**
 * harness serve --channel <dir> [--vp "<vp command>"] [--trace <file>] [--run <id>]   the MCP server on stdio
 * harness run <step> <slug> --engine claude|codex|agy --channel <dir> [--model m] [--vp ...] [--dry]   one step on one engine
 * harness eval <set.json> [--json]                                                     does the scorer agree with the owner?
 * harness trace <file.jsonl> [--json]                                                   what a run did
 * harness runs --channel <dir> [--json]                                                 every run: engine, step, result, time, tokens, cost
 * harness engines setup agy                                                             once per machine: register the harness with agy
 *
 * Owner commands (all take --channel <dir>; the store is HARNESS_STORE, default <channel>/.harness/store):
 * harness approvals [--all]              what agents asked for        harness approve <id> [--again] | deny <id> ["note"]
 * harness jobs [--all]                   durable jobs                 harness jobs work [--once] [--machine mac|cloud]
 * harness jobs add <vp args...>          queue a long command         harness jobs cancel <id>
 * harness memory [--all]                 lessons                      harness memory add "<text>" --source <s> [--tags a,b]
 * harness memory retire <id>             stop using a lesson          harness policy <vp args...>   what an agent may do with it
 * harness store init                     create the DynamoDB table (HARNESS_STORE=dynamo:<table>[@region])
 */
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {engineCall, engineSetup, isEngine, writeFiles, ENGINES} from '../src/engines';
import {DEFAULT_THRESHOLDS, evaluate, type EvalItem} from '../src/eval';
import {approve, denyApproval, listApprovals} from '../src/approvals';
import {channelInfo} from '../src/channel';
import {cancelJob, enqueue, listJobs, work} from '../src/jobs';
import {addLesson, listLessons, setLessonStatus} from '../src/memory';
import {classify} from '../src/policy';
import {createServer} from '../src/server';
import {absoluteStoreSpec, openStore} from '../src/store';
import {isStep, stepPrompt, STEPS} from '../src/steps';
import {readTrace, summarize, Trace} from '../src/trace';
import {priceUsage, UsageParser, type Prices} from '../src/usage';

/** Optional USD prices per million tokens for engines that report no cost: <channel>/.harness/prices.json {"model": {"input", "output", "cached"}}. */
const loadPrices = (channel: string): Prices => { try { return JSON.parse(readFileSync(join(channel, '.harness', 'prices.json'), 'utf8')) as Prices; } catch { return {}; } };

const USAGE = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*\n/, '').replace(/^ \* ?/gm, '');
const die = (m: string): never => { console.error(`harness: ${m}`); process.exit(2); };
const argv = process.argv.slice(2);
const flag = (n: string) => { const i = argv.indexOf(`--${n}`); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v ?? die(`--${n} needs a value`); };
const bool = (n: string) => { const i = argv.indexOf(`--${n}`); if (i < 0) return false; argv.splice(i, 1); return true; };
// vp runs in the channel folder: a relative path in --vp means from here, so make it absolute now
const vpArgv = (s: string | undefined) => (s ?? process.env.HARNESS_VP ?? 'vp').split(/\s+/).filter(Boolean).map((a) => (a.includes('/') && existsSync(a) ? resolve(a) : a));
const newRun = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${Math.random().toString(36).slice(2, 6)}`;

const [cmd, ...rest] = argv;
if (!cmd || cmd === 'help' || cmd === '--help') { console.log(USAGE.trim()); process.exit(0); }

if (cmd === 'serve') {
  const channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? die('--channel <dir>'));
  const run = flag('run') ?? process.env.HARNESS_RUN ?? newRun();
  const trace = new Trace(flag('trace') ?? process.env.HARNESS_TRACE, run);
  const server = createServer({channel, vp: vpArgv(flag('vp')), trace, store: await openStore(channel), run, engine: process.env.HARNESS_ENGINE});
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
    env: {HARNESS_CHANNEL: channel, HARNESS_TRACE: traceFile, HARNESS_RUN: run, HARNESS_ENGINE: engine,
      ...(vp ? {HARNESS_VP: vp} : {}), ...(process.env.HARNESS_STORE ? {HARNESS_STORE: absoluteStoreSpec()!} : {})}};
  const call = engineCall(engine as 'claude', mcp, stepPrompt(step as keyof typeof STEPS, slug), dir, model);
  writeFiles(call);
  if (dry) { console.log(JSON.stringify({run, bin: call.bin, args: call.args, files: Object.keys(call.files)}, null, 2)); process.exit(0); }
  trace.write({t: 'run-start', engine, step, slug});
  const t0 = Date.now();
  const child = spawn(call.bin, call.args, {cwd: channel, stdio: ['ignore', 'pipe', 'inherit'], env: {...process.env, ...call.env, VP_AGENT_RUN: '1'}});
  const parser = new UsageParser(engine as 'claude');
  child.stdout.on('data', (b: Buffer) => { process.stdout.write(b); parser.write(b.toString()); });
  const code: number = await new Promise((r) => { child.on('close', (c) => r(c ?? 1)); child.on('error', (e) => { console.error(e.message); r(127); }); });
  const u = parser.end(), modelName = u.model ?? model, usd = priceUsage(u, loadPrices(channel), modelName);
  const ok = code === 0 && !u.error;
  trace.write({t: 'run-end', ok, ms: Date.now() - t0, note: u.error ?? `exit ${code}`,
    usage: {...(u.session ? {session: u.session} : {}), ...(modelName ? {model: modelName} : {}), input: u.input, output: u.output, cached: u.cached, turns: u.turns, ...(usd !== undefined ? {usd} : {})}});
  console.error(`harness: run ${run} ${ok ? 'done' : `failed (${u.error ?? `exit ${code}`})`}; trace ${traceFile}`);
  process.exit(ok ? 0 : code || 1);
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
    console.log(`${s.runs} run(s)${s.engine ? ` ${s.engine} ${s.step} ${s.slug}` : ''}${s.ok === undefined ? '' : s.ok ? ' ok' : ' FAILED'}, ${(s.runMs / 1000).toFixed(0)} s; ${s.calls} tool calls, ${s.failed} failed, ${(s.ms / 1000).toFixed(1)} s in tools`);
    console.log(`  tokens in ${s.tokens.input}, out ${s.tokens.output}, cached ${s.tokens.cached}; cost ${s.unpriced ? 'unpriced' : `$${s.usd.toFixed(4)}`}`);
    for (const [t, b] of Object.entries(s.byTool).sort((a, b) => b[1].calls - a[1].calls)) console.log(`  ${t.padEnd(16)} ${b.calls} calls, ${b.failed} failed, ${(b.ms / 1000).toFixed(1)} s`);
  }
} else if (cmd === 'engines') {
  const engine = argv[2] ?? die('engines setup claude|codex|agy');
  if (argv[1] !== 'setup' || !isEngine(engine)) die('engines setup claude|codex|agy');
  const steps = engineSetup(engine as 'agy', fileURLToPath(new URL('./harness.mjs', import.meta.url)));
  if (!steps.length) console.log(`${engine}: nothing to set up; each run passes the harness itself`);
  for (const st of steps) {
    console.log(`$ ${st.bin} ${st.args.join(' ')}`);
    const r = spawnSync(st.bin, st.args, {stdio: 'inherit'});
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
} else if (cmd === 'runs') {
  const json = bool('json'), channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? '.');
  const dir = join(channel, '.harness', 'runs');
  const rows = (existsSync(dir) ? readdirSync(dir).sort() : []).map((r) => ({run: r, ...summarize(readTrace(join(dir, r, 'trace.jsonl')))})).filter((r) => r.runs);
  if (json) console.log(JSON.stringify(rows, null, 2));
  else {
    if (!rows.length) console.log('no runs yet');
    for (const r of rows) console.log(`${r.run}  ${(r.engine ?? '').padEnd(6)} ${(r.step ?? '').padEnd(14)} ${(r.slug ?? '').padEnd(16)} ${r.ok === undefined ? 'running' : r.ok ? 'ok     ' : 'failed '} ${String(Math.round(r.runMs / 1000)).padStart(5)} s  ${String(r.calls).padStart(3)} calls  ${String(r.tokens.input + r.tokens.output).padStart(9)} tok  ${r.unpriced ? 'unpriced' : `$${r.usd.toFixed(3)}`}`);
  }
} else if (['approvals', 'approve', 'deny', 'jobs', 'memory', 'policy', 'store'].includes(cmd)) {
  await owner(cmd);
} else die(`unknown command "${cmd}"\n${USAGE}`);

async function owner(cmd: string) {
  const all = bool('all'), once = bool('once'), again = bool('again'), source = flag('source'), tagsFlag = flag('tags'), machineFlag = flag('machine'), channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? '.'), vp = vpArgv(flag('vp'));
  const [, sub, ...args] = argv;
  if (cmd === 'policy') {
    const d = classify(argv.slice(1));
    console.log(`${d.risk}: ${d.why}`); return;
  }
  const s = await openStore(channel), ch = channelInfo(channel).id;
  const day = (iso?: string) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');
  if (cmd === 'store') {
    if (sub !== 'init') die('store init');
    if (!('ensureTable' in s)) { console.log(`local store at ${(s as {dir?: string}).dir}: nothing to create`); return; }
    console.log(`table ${await (s as unknown as {ensureTable(): Promise<string>}).ensureTable()}`); return;
  }
  if (cmd === 'approvals') {
    const xs = await listApprovals(s, ch, all ? undefined : 'pending');
    if (!xs.length) console.log(all ? 'no approvals' : 'nothing waiting for you');
    for (const a of xs) console.log(`${a.id}  ${a.status.padEnd(8)} ${String(a.risk).padEnd(8)} ${a.kind === 'vp' ? `vp ${a.argv!.join(' ')}` : 'lesson'}  ${day(a.at)}\n    ${a.reason}${a.quote ? `\n    estimate: ${a.quote.split('\n').slice(-3).join(' / ')}` : ''}${a.result ? `\n    exit ${a.result.code}` : ''}`);
    return;
  }
  if (cmd === 'approve' || cmd === 'deny') {
    const id = sub ?? die(`${cmd} <id>`);
    const a = cmd === 'deny' ? await denyApproval(s, ch, id, args.join(' ') || undefined, async (lid) => { await setLessonStatus(s, ch, lid, 'retired'); })
      : await approve(s, ch, id, {vp, cwd: channel, again, onLesson: async (lid) => { await setLessonStatus(s, ch, lid, 'active'); }});
    console.log(`${a.id} ${a.status}${a.result ? ` (exit ${a.result.code})\n${a.result.tail.slice(-1500)}` : ''}`);
    process.exit(a.status === 'failed' ? 1 : 0);
  }
  if (cmd === 'jobs') {
    if (sub === 'work') {
      const machine = (machineFlag ?? 'any') as 'mac' | 'cloud' | 'any';
      const n = await work(s, ch, {vp, cwd: channel, once, machine, log: (m) => console.log(m)});
      console.log(`${n} job(s) run`); return;
    }
    if (sub === 'add') { const {job, existing} = await enqueue(s, ch, args, {by: 'owner'}); console.log(`${existing ? 'already queued' : 'queued'} ${job.id}`); return; }
    if (sub === 'cancel') { const j = await cancelJob(s, ch, args[0] ?? die('jobs cancel <id>')); console.log(j ? `${j.id} ${j.status}` : 'no such job'); return; }
    const js = (await listJobs(s, ch)).filter((j) => all || j.status === 'queued' || j.status === 'running');
    if (!js.length) console.log(all ? 'no jobs' : 'no queued or running jobs (--all for finished ones)');
    for (const j of js) console.log(`${j.id}  ${j.status.padEnd(9)} try ${j.attempts}/${j.maxAttempts}  vp ${j.argv.join(' ')}  ${day(j.at)}${j.code !== undefined ? `  exit ${j.code}` : ''}`);
    return;
  }
  if (cmd === 'memory') {
    if (sub === 'add') {
      const src = source ?? 'owner', tags = tagsFlag?.split(',').filter(Boolean);
      const l = await addLesson(s, ch, {text: args.join(' '), source: src, by: 'owner', tags, active: true});
      console.log(`lesson ${l.id} ${l.status}`); return;
    }
    if (sub === 'retire') { const l = await setLessonStatus(s, ch, args[0] ?? die('memory retire <id>'), 'retired'); console.log(`${l.id} ${l.status}`); return; }
    const ls = (await listLessons(s, ch)).filter((l) => all || l.status !== 'retired');
    if (!ls.length) console.log('no lessons yet');
    for (const l of ls) console.log(`${l.id}  ${l.status.padEnd(8)} ${l.text}  (${l.source}, ${day(l.at)}${l.expires ? `, until ${l.expires.slice(0, 10)}` : ''})`);
  }
}
