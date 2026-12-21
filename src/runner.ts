/**
 * Run one step of one video on one engine: write the engine's config, start it with the harness as its only MCP
 * server, stream its events into the usage parser, and close the trace. `harness run` and `harness bench` both use it.
 */
import {spawn} from 'node:child_process';
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {engineCall, writeFiles, type EngineId} from './engines';
import {stepPrompt, type StepId} from './steps';
import {absoluteStoreSpec} from './store';
import {Trace} from './trace';
import {priceUsage, UsageParser, type Prices, type Usage} from './usage';

export const HARNESS_CLI = fileURLToPath(new URL('../cli/harness.mjs', import.meta.url));
export const newRunId = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${Math.random().toString(36).slice(2, 6)}`;

/** Optional USD prices per million tokens for engines that report no cost: <channel>/.harness/prices.json. */
export const loadPrices = (channel: string): Prices => { try { return JSON.parse(readFileSync(join(channel, '.harness', 'prices.json'), 'utf8')) as Prices; } catch { return {}; } };

export type StepRun = {run: string; ok: boolean; code: number; ms: number; usage: Usage; usd?: number; model?: string; trace: string; dir: string};
export type StepOptions = {engine: EngineId; step: StepId; slug: string; channel: string; model?: string; vp?: string;
  /** Engine stdout, as it streams (harness run echoes it). */
  onOut?: (chunk: string) => void; timeoutMs?: number;
  /** For tests: the engine binary to start in place of the real one. */
  binOverride?: string[];
  /** The store the run's tools write to (bench runs get their own, so they never reach the owner's inboxes). */
  storeSpec?: string};

/** Write files into the channel for the run's length, one holder at a time (a lock file), and take them away after. */
const holdWorkspaceFiles = async (channel: string, files: Record<string, string>): Promise<() => void> => {
  const lock = join(channel, '.harness', 'workspace.lock');
  mkdirSync(dirname(lock), {recursive: true});
  for (let i = 0; ; i++) {
    try { closeSync(openSync(lock, 'wx')); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (i > 2 * 3600) rmSync(lock, {force: true}); // a holder that died two hours ago
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const written: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    const p = join(channel, rel);
    if (existsSync(p) && !readFileSync(p, 'utf8').includes('"harness-managed"')) continue; // the owner's own file: leave it
    mkdirSync(dirname(p), {recursive: true}); writeFileSync(p, text); written.push(p);
  }
  return () => { for (const p of written) rmSync(p, {force: true}); rmSync(lock, {force: true}); };
};

export const runStep = async (o: StepOptions): Promise<StepRun> => {
  const run = newRunId(), dir = join(o.channel, '.harness', 'runs', run);
  mkdirSync(dir, {recursive: true});
  const traceFile = join(dir, 'trace.jsonl'), trace = new Trace(traceFile, run);
  const store = o.storeSpec ? absoluteStoreSpec(o.storeSpec) : absoluteStoreSpec();
  const mcp = {command: process.execPath, args: [HARNESS_CLI, 'serve'],
    env: {HARNESS_CHANNEL: o.channel, HARNESS_TRACE: traceFile, HARNESS_RUN: run, HARNESS_ENGINE: o.engine, ...(o.vp ? {HARNESS_VP: o.vp} : {}), ...(store ? {HARNESS_STORE: store} : {})}};
  const call = engineCall(o.engine, mcp, stepPrompt(o.step, o.slug), dir, o.model);
  writeFiles(call);
  // agy reads MCP servers only from <workspace>/.agents/mcp_config.json: one agy run per channel at a time holds it
  const release = call.workspaceFiles ? await holdWorkspaceFiles(o.channel, call.workspaceFiles) : undefined;
  trace.write({t: 'run-start', engine: o.engine, step: o.step, slug: o.slug});
  const t0 = Date.now();
  const [bin, ...pre] = o.binOverride ?? [call.bin];
  const child = spawn(bin, [...pre, ...call.args], {cwd: o.channel, stdio: ['ignore', 'pipe', 'inherit'], env: {...process.env, ...call.env, VP_AGENT_RUN: '1'}});
  const parser = new UsageParser(o.engine);
  child.stdout.on('data', (b: Buffer) => { const s = b.toString(); o.onOut?.(s); parser.write(s); });
  let timedOut = false, kill: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); kill = setTimeout(() => child.kill('SIGKILL'), 15_000); }, o.timeoutMs ?? 60 * 60_000);
  const code: number = await new Promise((r) => { child.on('close', (c) => r(c ?? 1)); child.on('error', (e) => { parser.u.error = e.message; r(127); }); });
  clearTimeout(timer); if (kill) clearTimeout(kill);
  release?.();
  if (timedOut) parser.u.error = `timed out after ${Math.round((o.timeoutMs ?? 3600_000) / 60_000)} min`;
  const u = parser.end(), model = u.model ?? o.model, usd = priceUsage(u, loadPrices(o.channel), model);
  const ok = code === 0 && !u.error, ms = Date.now() - t0;
  trace.write({t: 'run-end', ok, ms, note: u.error ?? `exit ${code}`,
    usage: {...(u.session ? {session: u.session} : {}), ...(model ? {model} : {}), input: u.input, output: u.output, cached: u.cached, turns: u.turns, ...(usd !== undefined ? {usd} : {})}});
  return {run, ok, code, ms, usage: u, ...(usd !== undefined ? {usd} : {}), ...(model ? {model} : {}), trace: traceFile, dir};
};
