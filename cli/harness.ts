/**
 * harness serve --channel <dir> [--vp "<vp command>"] [--trace <file>] [--run <id>]   the MCP server on stdio
 * harness attach --engine claude|codex|agy --slug <video> --channel <dir> [--vp ...]          JSON: the flags that add the harness tools to a lead the studio starts
 * harness run <step> <slug> --engine claude|codex|agy --channel <dir> [--model m] [--picks owner|agent] [--vp ...] [--dry]   one step on one engine
 * harness eval <set.json> [--json]                                                     does the scorer agree with the owner?
 * harness bench <suite.json> --channel <dir> [--vp ...]                                 the suite on every engine; exit 1 on a score drop
 * harness bench <suite.json> accept <batch> --channel <dir>                             accept a batch's drop as the new baseline
 * harness scoreboard [suite] --channel <dir> [--json]                                   scores by suite, engine, model, platform version
 * harness trace <file.jsonl> [--json]                                                   what a run did
 * harness runs --channel <dir> [--json]                                                 every run: engine, step, result, time, tokens, cost
 *
 * Owner commands (all take --channel <dir>; the store is HARNESS_STORE, default <channel>/.harness/store):
 * harness approvals [--all]              what agents asked for        harness approve <id> [--again] | deny <id> ["note"]
 * harness jobs [--all]                   durable jobs                 harness jobs work [--once] [--machine mac|cloud]
 * harness jobs add <vp args...> [--where mac|cloud]   queue a long command   harness jobs cancel <id>
 * harness jobs fetch <id>                a cloud job's outputs into the channel (HARNESS_BLOBS=s3://bucket/prefix)
 * harness memory [--all]                 lessons                      harness memory add "<text>" --source <s> [--tags a,b]
 * harness memory retire <id>             stop using a lesson          harness policy <vp args...>   what an agent may do with it
 * harness store init                     create the DynamoDB table (HARNESS_STORE=dynamo:<table>[@region])
 */
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {attachSpec, engineCall, isEngine, ENGINES, type EngineId} from '../src/engines';
import {acceptBatch, gate, listScores, listVerdicts, runBench, saveVerdict, scoreboard, Suite} from '../src/bench';
import {DEFAULT_THRESHOLDS, evaluate, type EvalItem} from '../src/eval';
import {HARNESS_CLI, runStep, serveCommand} from '../src/runner';
import {approve, denyApproval, listApprovals} from '../src/approvals';
import {channelInfo} from '../src/channel';
import {cancelJob, enqueue, getJob, listJobs, work} from '../src/jobs';
import {collectOutputs, fileState, openSink, restore} from '../src/blobs';
import {addLesson, listLessons, setLessonStatus} from '../src/memory';
import {classify} from '../src/policy';
import {cloudOptions, createServer} from '../src/server';
import {openStore} from '../src/store';
import {isStep, ownerPickable, stepPrompt, STEPS} from '../src/steps';
import {readTrace, summarize, Trace} from '../src/trace';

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
  const engine = flag('engine') ?? 'claude', model = flag('model'), vp = flag('vp'), dry = bool('dry'), picks = flag('picks') ?? 'agent';
  if (picks !== 'owner' && picks !== 'agent') die('--picks: owner (write the options; the owner picks in the studio) or agent');
  const channel = resolve(flag('channel') ?? die('--channel <dir>'));
  const [step, slug] = argv.slice(1);
  if (!isEngine(engine)) die(`--engine: one of ${ENGINES.join(', ')}`);
  if (!step || !isStep(step)) die(`step: one of ${Object.keys(STEPS).join(', ')}`);
  if (!slug) die('a video slug');
  if (picks === 'owner' && !ownerPickable(step as keyof typeof STEPS)) die(`--picks owner: ${step} makes every pick itself; run facts, story and shots one at a time`);
  if (dry) {
    const call = engineCall(engine as 'claude', {command: process.execPath, args: [HARNESS_CLI, 'serve'], env: {HARNESS_CHANNEL: channel}}, stepPrompt(step as keyof typeof STEPS, slug, picks as 'owner'), '<run dir>', model);
    console.log(JSON.stringify({bin: call.bin, args: call.args, files: Object.keys(call.files), env: call.env}, null, 2)); process.exit(0);
  }
  const r = await runStep({engine: engine as 'claude', step: step as keyof typeof STEPS, slug, channel, model, picks: picks as 'owner', vp: vpArgv(vp).join(' '), onOut: (x) => process.stdout.write(x)});
  console.error(`harness: run ${r.run} ${r.ok ? 'done' : `failed (${r.usage.error ?? `exit ${r.code}`})`}; trace ${r.trace}`);
  process.exit(r.ok ? 0 : r.code || 1);
} else if (cmd === 'bench') {
  const channel = resolve(flag('channel') ?? die('--channel <dir>')), vp = vpArgv(flag('vp')), json = bool('json');
  const file = argv[1] ?? die('bench <suite.json>');
  const suite = Suite.parse(JSON.parse(readFileSync(file, 'utf8')));
  const store = await openStore(channel), ch = channelInfo(channel).id;
  if (argv[2] === 'accept') { // harness bench <suite.json> accept <batch>
    const v = await acceptBatch(store, ch, suite.name, argv[3] ?? die('bench <suite.json> accept <batch>'));
    console.log(`batch ${argv[3]} accepted as the baseline (${v.accepted})`); process.exit(0);
  }
  if (suite.topics.length < 3) console.error(`note: ${suite.topics.length} topic(s): one bad run (a failed web search, say) can look like a drop; use 3 or more topics before trusting the gate`);
  const batch = await runBench({store, channel, vp, suite, log: (m) => console.error(m)});
  const g = gate(batch, await listScores(store, ch, suite.name), await listVerdicts(store, ch, suite.name), suite.dropLimit);
  await saveVerdict(store, ch, {batch: batch[0].batch, suite: suite.name, at: new Date().toISOString(), accepted: g.filter((x) => x.pass).map((x) => x.engine), dropped: g.filter((x) => !x.pass).map((x) => x.engine), by: 'gate'});
  if (json) console.log(JSON.stringify({batch, gate: g}, null, 2));
  else for (const x of g) console.log(`${x.pass ? 'PASS' : 'DROP'}  ${x.engine}: ${x.now.toFixed(2)}${x.before !== undefined ? ` (before ${x.before.toFixed(2)})` : ' (first batch)'}`);
  if (!g.every((x) => x.pass)) console.error(`a drop is not the new baseline; if it is intended: harness bench ${file} accept ${batch[0].batch}`);
  process.exit(g.every((x) => x.pass) ? 0 : 1);
} else if (cmd === 'scoreboard') {
  const channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? '.'), json = bool('json'), suite = argv[1];
  const rows = scoreboard(await listScores(await openStore(channel), channelInfo(channel).id, suite));
  if (json) console.log(JSON.stringify(rows, null, 2));
  else {
    if (!rows.length) console.log('no scores yet: run harness bench <suite.json>');
    for (const r of rows) console.log(`${r.suite.padEnd(14)} ${r.engine.padEnd(6)} ${(r.model || 'default').padEnd(18)} ${(r.platform || '').padEnd(16)} ${String(r.ok).padStart(2)}/${r.n} ok  mean ${r.mean?.toFixed(2) ?? '-'}  min ${r.min ?? '-'}  ${r.usd !== undefined ? `$${r.usd.toFixed(3)}` : 'unpriced'}${r.helperUsd ? ` + helpers $${r.helperUsd.toFixed(3)}` : ''}  ${r.sec.toFixed(0)} s  ${r.last.slice(0, 16)}`);
  }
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
    console.log(s.unmeasured ? '  tokens and cost not recorded (run made before usage was traced)' : `  tokens in ${s.tokens.input}, out ${s.tokens.output}, cached ${s.tokens.cached}; cost ${s.unpriced ? 'unpriced' : `$${s.usd.toFixed(4)}`}`);
    for (const [t, b] of Object.entries(s.byTool).sort((a, b) => b[1].calls - a[1].calls)) console.log(`  ${t.padEnd(16)} ${b.calls} calls, ${b.failed} failed, ${(b.ms / 1000).toFixed(1)} s`);
  }
} else if (cmd === 'attach') {
  // The harness tools for a video lead the studio starts itself: one trace per video, kept across its messages.
  const engine = flag('engine') ?? die('--engine claude|codex|agy'), slug = flag('slug') ?? die('--slug <video>');
  if (!isEngine(engine)) die(`--engine: one of ${ENGINES.join(', ')}`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) die('--slug: a video slug');
  const channel = resolve(flag('channel') ?? die('--channel <dir>')), run = `lead-${slug}`;
  const vpFlag = flag('vp'), vp = vpFlag ? vpArgv(vpFlag).join(' ') : undefined;
  const traceFile = join(channel, '.harness', 'runs', run, 'trace.jsonl');
  const mcp = serveCommand({engine: engine as EngineId, channel, vp, traceFile, run});
  // `harness runs` lists a trace by its run-start: one per video lead, written the first time
  if (!readTrace(traceFile).some((e) => e.t === 'run-start')) new Trace(traceFile, run).write({t: 'run-start', engine, step: 'lead', slug});
  console.log(JSON.stringify(attachSpec(engine as EngineId, mcp)));
} else if (cmd === 'runs') {
  const json = bool('json'), channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? '.');
  const dir = join(channel, '.harness', 'runs');
  const rows = (existsSync(dir) ? readdirSync(dir).sort() : []).map((r) => ({run: r, ...summarize(readTrace(join(dir, r, 'trace.jsonl')))})).filter((r) => r.runs);
  if (json) console.log(JSON.stringify(rows, null, 2));
  else {
    if (!rows.length) console.log('no runs yet');
    for (const r of rows) console.log(`${r.run}  ${(r.engine ?? '').padEnd(6)} ${(r.step ?? '').padEnd(14)} ${(r.slug ?? '').padEnd(16)} ${r.step === 'lead' ? 'lead   ' : r.ok === undefined ? 'running' : r.ok ? 'ok     ' : 'failed '} ${String(Math.round(r.runMs / 1000)).padStart(5)} s  ${String(r.calls).padStart(3)} calls  ${r.unmeasured ? '        — tok  not recorded' : `${String(r.tokens.input + r.tokens.output).padStart(9)} tok  ${r.unpriced ? 'unpriced' : `$${r.usd.toFixed(3)}`}`}`);
  }
} else if (['approvals', 'approve', 'deny', 'jobs', 'memory', 'policy', 'store'].includes(cmd)) {
  await owner(cmd);
} else die(`unknown command "${cmd}"\n${USAGE}`);

async function owner(cmd: string) {
  const all = bool('all'), once = bool('once'), again = bool('again'), whereFlag = flag('where'), source = flag('source'), tagsFlag = flag('tags'), machineFlag = flag('machine'), channel = resolve(flag('channel') ?? process.env.HARNESS_CHANNEL ?? '.'), vp = vpArgv(flag('vp'));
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
      const sink = openSink();
      let baseline = new Map<string, string>();
      const n = await work(s, ch, {vp, cwd: channel, once, machine, log: (m) => console.log(m),
        // Only a cloud worker (fresh checkout) restores a job's snapshot and sends outputs back; a local worker
        // already has the files, and restoring there would overwrite edits made after the job was queued.
        ...(sink && machine === 'cloud' ? {before: async (j) => { if (j.inputs) await restore(sink, channel, j.inputs, {clean: true}); baseline = fileState(channel); },
          after: async (j) => ({outputs: await collectOutputs(sink, channel, ch, j.id, baseline)})} : {})});
      console.log(`${n} job(s) run`); return;
    }
    if (sub === 'add') {
      const {job, existing} = await enqueue(s, ch, args, {by: 'owner', ...cloudOptions(channel, args, whereFlag as 'any' | 'mac' | 'cloud' | undefined)});
      console.log(`${existing ? 'already queued' : 'queued'} ${job.id}${job.inputs ? ` with ${job.inputs.files} input files` : ''}`); return;
    }
    if (sub === 'fetch') {
      const j = await getJob(s, ch, args[0] ?? die('jobs fetch <id>')), sink = openSink();
      if (!j) die(`no job ${args[0]}`);
      if (!sink) die('HARNESS_BLOBS is not set: where the outputs are');
      if (!j!.outputs?.files) { console.log(`job ${j!.id} (${j!.status}) has no outputs`); return; }
      await restore(sink!, channel, j!.outputs!);
      console.log(`fetched ${j!.outputs!.files} files (${(j!.outputs!.bytes / 1e6).toFixed(1)} MB)`); return;
    }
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
