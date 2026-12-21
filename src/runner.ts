/**
 * Run one step of one video on one engine: write the engine's config, start it with the harness as its only MCP
 * server, stream its events into the usage parser, and close the trace. `harness run` and `harness bench` both use it.
 */
import {spawn} from 'node:child_process';
import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {engineCall, writeFiles, type EngineId, type McpCommand} from './engines';
import {stepPrompt, type Picks, type StepId} from './steps';
import {absoluteStoreSpec} from './store';
import {Trace} from './trace';
import {runVp} from './vprun';
import {vpRoot} from './skills';
import {priceUsage, UsageParser, type Prices, type Usage} from './usage';

export const HARNESS_CLI = fileURLToPath(new URL('../cli/harness.mjs', import.meta.url));
export const newRunId = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${Math.random().toString(36).slice(2, 6)}`;

/** Optional USD prices per million tokens for engines that report no cost: <channel>/.harness/prices.json. */
export const loadPrices = (channel: string): Prices => { try { return JSON.parse(readFileSync(join(channel, '.harness', 'prices.json'), 'utf8')) as Prices; } catch { return {}; } };

/**
 * vp's own API price table for non-Claude models (`vp agents --json`), so Codex and agy runs get an API-equivalent
 * cost. Its keys are regex sources, kept as `re:<source>` and matched the way vp matches them (usage.ts priceFor).
 */
const vpPriceCache = new Map<string, Prices>();
export const vpPrices = async (vp: string[], cwd: string): Promise<Prices> => {
  const k = vp.join(' ');
  if (vpPriceCache.has(k)) return vpPriceCache.get(k)!;
  const out: Prices = {};
  const r = await runVp(['agents', '--json'], {vp, cwd, agentRun: true, timeoutMs: 30_000});
  try {
    const j = JSON.parse(r.out.slice(r.out.indexOf('{'))) as {prices?: {model: string; input: number; cachedInput?: number; output: number}[]};
    for (const p of j.prices ?? []) out[`re:${p.model}`] = {input: p.input, output: p.output, ...(p.cachedInput !== undefined ? {cached: p.cachedInput} : {})};
    if (r.code === 0) vpPriceCache.set(k, out); // a failed lookup is tried again on the next run
  } catch { /* vp failed or is too old for --json: this run stays unpriced */ }
  return out;
};

/**
 * The model a finished Codex run used, from Codex's own session file ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-*<id>.jsonl):
 * `codex exec --json` does not print it. Only today's and yesterday's folders are searched.
 */
export const codexSessionModel = (session: string, home = process.env.CODEX_HOME ?? join(homedir(), '.codex')): string | undefined => {
  if (!/^[\w-]+$/.test(session)) return undefined;
  for (const back of [0, 1]) {
    const d = new Date(Date.now() - back * 86400_000), dir = join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => f.includes(session) && f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      try { const m = /"model"\s*:\s*"([^"]+)"/.exec(readFileSync(join(dir, f), 'utf8').slice(0, 256 * 1024)); if (m) return m[1]; } catch { /* unreadable: try the next */ }
    }
  }
  return undefined;
};

/** The model Codex uses when none is named: `model = "..."` in $CODEX_HOME/config.toml (default ~/.codex). */
export const codexDefaultModel = (home = process.env.CODEX_HOME ?? join(homedir(), '.codex')): string | undefined => {
  let text: string;
  try { text = readFileSync(join(home, 'config.toml'), 'utf8'); } catch { return undefined; }
  const str = (body: string, key: string) => { const m = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, 'm').exec(body); return m ? m[1] ?? m[2] : undefined; };
  const tables = text.split(/^\s*(?=\[)/m), top = /^\s*\[/.test(text) ? '' : tables[0]; // split drops an empty first part
  const profile = str(top, 'profile');
  if (profile) { // a chosen profile's model wins; a profile with no model of its own falls back to the top-level one
    const esc = profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const t = tables.find((x) => new RegExp(`^\\[profiles\\.(?:"${esc}"|${esc})\\]`).test(x.trim()));
    return (t && str(t.replace(/^[^\n]*\n/, ''), 'model')) ?? str(top, 'model');
  }
  return str(top, 'model');
};

export type StepRun = {run: string; ok: boolean; code: number; ms: number; usage: Usage; usd?: number; model?: string; trace: string; dir: string};
export type StepOptions = {engine: EngineId; step: StepId; slug: string; channel: string; model?: string; vp?: string;
  /** Engine stdout, as it streams (harness run echoes it). */
  onOut?: (chunk: string) => void; timeoutMs?: number;
  /** For tests: the engine binary to start in place of the real one. */
  binOverride?: string[];
  /** The store the run's tools write to (bench runs get their own, so they never reach the owner's inboxes). */
  storeSpec?: string;
  /** Extra environment for the engine and its tools (bench: VOICE_LEDGER inside the run's channel copy). */
  env?: Record<string, string>;
  /** Where the run's trace folder goes (default <channel>/.harness/runs), and whose prices.json applies (default channel). */
  runsDir?: string; pricesFrom?: string;
  /** owner: write the options for the owner to pick in the studio; agent (default, bench): pick and say why. */
  picks?: Picks};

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
  const written: {p: string; before?: string}[] = [], made: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    const p = join(channel, rel), before = existsSync(p) ? readFileSync(p, 'utf8') : undefined;
    if (before !== undefined && !before.includes('"harness-managed"')) continue; // the owner's own file: leave it
    if (!existsSync(dirname(p))) made.push(dirname(p));
    mkdirSync(dirname(p), {recursive: true}); writeFileSync(p, text); written.push({p, before});
  }
  return () => {
    // a studio lead's file (harness attach) goes back as it was; ours goes
    for (const w of written) if (w.before !== undefined) writeFileSync(w.p, w.before); else rmSync(w.p, {force: true});
    for (const d of made) { try { if (!readdirSync(d).length) rmdirSync(d); } catch { /* not empty or gone */ } } // leave no empty .agents/
    rmSync(lock, {force: true});
  };
};

/**
 * Variables that make an engine bill an API key or a cloud account instead of the owner's signed-in plan (Claude Code
 * prefers ANTHROPIC_API_KEY over the claude.ai login in -p mode; Bedrock/Vertex switches route to AWS/Google billing).
 * Removed from every engine run, per company, unless the studio's own opt-in for that company is set: the same
 * STUDIO_*_API_KEY=1 flags video-platform uses (Setup's "Plan or API key").
 */
export const PAID_ROUTES: {flag: string; vars: string[]}[] = [
  {flag: 'STUDIO_CLAUDE_API_KEY', vars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']},
  {flag: 'STUDIO_CODEX_API_KEY', vars: ['OPENAI_API_KEY', 'CODEX_API_KEY']},
  {flag: 'STUDIO_AGY_API_KEY', vars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI']},
];
export const engineEnv = <T extends Record<string, string | undefined>>(env: T): T => {
  const out = {...env} as Record<string, string | undefined>;
  for (const r of PAID_ROUTES) if (env[r.flag] !== '1') for (const k of r.vars) delete out[k];
  return out as T;
};

/** The harness tool server as an engine starts it: everything it needs is in its environment (Codex gives a minimal one). */
export const serveCommand = (o: {engine: EngineId; channel: string; vp?: string; env?: Record<string, string>; storeSpec?: string; traceFile: string; run: string}): McpCommand => {
  const store = o.storeSpec ? absoluteStoreSpec(o.storeSpec) : absoluteStoreSpec();
  const vpRootDir = vpRoot((o.vp ?? process.env.HARNESS_VP ?? 'vp').split(/\s+/).filter(Boolean), o.channel);
  return {command: process.execPath, args: [HARNESS_CLI, 'serve'],
    env: {...engineEnv(o.env ?? {}), ...(vpRootDir ? {HARNESS_VP_ROOT: vpRootDir} : {}), HARNESS_CHANNEL: o.channel, HARNESS_TRACE: o.traceFile, HARNESS_RUN: o.run, HARNESS_ENGINE: o.engine, ...(o.vp ? {HARNESS_VP: o.vp} : {}), ...(store ? {HARNESS_STORE: store} : {})}};
};

export const runStep = async (o: StepOptions): Promise<StepRun> => {
  const run = newRunId(), dir = join(o.runsDir ?? join(o.channel, '.harness', 'runs'), run);
  mkdirSync(dir, {recursive: true});
  const traceFile = join(dir, 'trace.jsonl'), trace = new Trace(traceFile, run);
  const mcp = serveCommand({engine: o.engine, channel: o.channel, vp: o.vp, env: o.env, storeSpec: o.storeSpec, traceFile, run});
  const call = engineCall(o.engine, mcp, stepPrompt(o.step, o.slug, o.picks), dir, o.model);
  writeFiles(call);
  // agy reads MCP servers only from <workspace>/.agents/mcp_config.json: one agy run per channel at a time holds it
  const release = call.workspaceFiles ? await holdWorkspaceFiles(o.channel, call.workspaceFiles) : undefined;
  trace.write({t: 'run-start', engine: o.engine, step: o.step, slug: o.slug});
  const t0 = Date.now();
  const [bin, ...pre] = o.binOverride ?? [call.bin];
  const child = spawn(bin, [...pre, ...call.args], {cwd: o.channel, stdio: ['ignore', 'pipe', 'inherit'], env: engineEnv({...process.env, ...o.env, ...call.env, VP_AGENT_RUN: '1'})});
  const parser = new UsageParser(o.engine);
  child.stdout.on('data', (b: Buffer) => { const s = b.toString(); o.onOut?.(s); parser.write(s); });
  let timedOut = false, kill: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); kill = setTimeout(() => child.kill('SIGKILL'), 15_000); }, o.timeoutMs ?? 60 * 60_000);
  const code: number = await new Promise((r) => { child.on('close', (c) => r(c ?? 1)); child.on('error', (e) => { parser.u.error = e.message; r(127); }); });
  clearTimeout(timer); if (kill) clearTimeout(kill);
  release?.();
  if (timedOut) parser.u.error = `timed out after ${Math.round((o.timeoutMs ?? 3600_000) / 60_000)} min`;
  const ms = Date.now() - t0; // the engine's time, before any price lookup
  const u = parser.end(), model = u.model ?? o.model ?? (o.engine === 'codex' ? (u.session && codexSessionModel(u.session)) || codexDefaultModel() : undefined);
  const vp = (o.vp ?? process.env.HARNESS_VP ?? 'vp').split(/\s+/).filter(Boolean);
  const prices = [loadPrices(o.pricesFrom ?? o.channel), u.usd === undefined && model ? await vpPrices(vp, o.channel) : {}];
  const usd = priceUsage(u, prices, model);
  const ok = code === 0 && !u.error;
  trace.write({t: 'run-end', ok, ms, note: u.error ?? `exit ${code}`,
    usage: {...(u.session ? {session: u.session} : {}), ...(model ? {model} : {}), input: u.input, output: u.output, cached: u.cached, turns: u.turns, ...(usd !== undefined ? {usd} : {})}});
  return {run, ok, code, ms, usage: u, ...(usd !== undefined ? {usd} : {}), ...(model ? {model} : {}), trace: traceFile, dir};
};
