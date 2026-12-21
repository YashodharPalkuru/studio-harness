/**
 * The MCP server: the TOOLS from tools.ts, run against one channel folder. Every engine (Claude Code, Codex,
 * Antigravity) connects to the same server, so a step behaves the same whichever model leads it.
 */
import {existsSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {channelInfo} from './channel';
import {quoteWith, requestApproval} from './approvals';
import {openSink, snapshotInputs} from './blobs';
import {enqueue, getJob, listJobs} from './jobs';
import {addLesson, formatLessons, recall} from './memory';
import {agentMay, classify} from './policy';
import type {DocStore} from './store';
import {TOOLS, type ToolDef} from './tools';
import {runVp as vp} from './vprun';
import {Trace} from './trace';
import {skillText, vpRoot} from './skills';

export type ServerOptions = {
  /** The channel folder (holds channel.yaml). */
  channel: string;
  /** The vp command, split as argv: e.g. ['vp'] or ['node', '/path/cli/vp.mjs']. */
  vp: string[];
  trace?: Trace;
  timeoutMs?: number;
  /** Shared state: approvals, jobs, memory. Without it those tools say the store is off. */
  store?: DocStore;
  /** Which engine and run are calling, for the records. */
  engine?: string;
  run?: string;
};

/** Output longer than this is cut, head and tail kept: the model needs the gist and the error, not 2 MB of log. */
export const MAX_OUT = 60_000;
const clip = (s: string) => (s.length <= MAX_OUT ? s : `${s.slice(0, MAX_OUT / 2)}\n… ${s.length - MAX_OUT} characters cut …\n${s.slice(-MAX_OUT / 2)}`);

export const videosDir = (channel: string): string => channelInfo(channel).videos;

/** A path inside dir, or an error: no ../, no absolute paths out of the folder. */
export const inside = (dir: string, file: string): string => {
  const p = resolve(dir, file), r = relative(dir, p);
  if (!r || r.startsWith('..') || resolve(r) === r) throw new Error(`${file}: must be a file inside the video folder`);
  return p;
};

type Result = {text: string; code: number | null};

const runVp = async (o: ServerOptions, args: string[]): Promise<Result> => {
  const r = await vp(args, {vp: o.vp, cwd: o.channel, agentRun: true, timeoutMs: o.timeoutMs ?? 15 * 60_000});
  return {text: r.out.trim(), code: r.code};
};

const lessons = (channel: string): string => {
  const parts: string[] = [];
  const add = (p: string) => { if (existsSync(p) && statSync(p).isFile()) parts.push(`## ${relative(channel, p)}\n${readFileSync(p, 'utf8').trim()}`); };
  add(join(channel, 'CLAUDE.md'));
  for (const d of ['playbook', 'lessons']) {
    const dir = join(channel, d);
    if (existsSync(dir)) for (const f of readdirSync(dir).sort()) if (/\.(md|txt|json|ya?ml)$/.test(f)) add(join(dir, f));
  }
  return parts.join('\n\n') || 'The channel has no CLAUDE.md, playbook/ or lessons/ yet.';
};

const fileTool = async (o: ServerOptions, t: ToolDef, a: Record<string, any>): Promise<Result> => {
  if (t.file === 'skill') {
    const root = vpRoot(o.vp, o.channel);
    if (!root) throw new Error('the platform\'s skills folder was not found from the vp command (set HARNESS_VP_ROOT to video-platform\'s folder)');
    return {text: skillText(root, a.name, a.step), code: 0};
  }
  if (t.file === 'lessons') {
    let store = '';
    try { store = o.store ? formatLessons(await recall(o.store, channelInfo(o.channel).id, {limit: 50})) : ''; }
    catch (e) { store = `(the shared store could not be read: ${(e as Error).message}; only the channel's files are above)`; }
    return {text: `${lessons(o.channel)}${store ? `\n\n## Approved lessons (shared store)\n${store}` : ''}`, code: 0};
  }
  const vdir = join(videosDir(o.channel), a.slug);
  if (!existsSync(vdir)) throw new Error(`no video "${a.slug}" in ${relative(o.channel, videosDir(o.channel)) || '.'}`);
  const p = inside(vdir, a.file);
  if (t.file === 'read') {
    if (!existsSync(p)) throw new Error(`${a.file}: no such file in ${a.slug}`);
    return {text: readFileSync(p, 'utf8'), code: 0};
  }
  if (a.file.endsWith('.json')) JSON.parse(a.text); // refuse broken JSON before it lands on disk
  writeFileSync(p, a.text.endsWith('\n') ? a.text : `${a.text}\n`);
  return {text: `wrote ${a.slug}/${a.file} (${Buffer.byteLength(a.text)} bytes)`, code: 0};
};

/** A cloud job carries the video folders its command names (blobs.ts); without HARNESS_BLOBS it can only run here. */
export const cloudOptions = (channel: string, argv: string[], where?: 'any' | 'mac' | 'cloud') => {
  if (!where || where === 'any') return {};
  if (where === 'mac') return {where};
  const sink = openSink();
  if (!sink) throw new Error('cloud jobs need HARNESS_BLOBS (where their files travel); queue it without where, or ask the owner to set it up');
  const info = channelInfo(channel);
  // any word of the command (or the value of --flag=value) that names a folder under videos/
  const names = argv.map((x) => (x.startsWith('-') && x.includes('=') ? x.slice(x.indexOf('=') + 1) : x)).filter((x) => x && !x.startsWith('-') && !/[\\/]|^\.\.?$/.test(x));
  const dirs = [...new Set(names.filter((x) => existsSync(join(info.videos, x)) && statSync(join(info.videos, x)).isDirectory()))].map((x) => relative(channel, join(info.videos, x)));
  if (!dirs.length) throw new Error(`vp ${argv.join(' ')} names no video folder under ${relative(channel, info.videos) || '.'}: a cloud worker would run it without your files. Name the video, or queue it without where.`);
  return {where, prepare: async (id: string) => ({inputs: await snapshotInputs(sink, channel, info.id, id, dirs)})};
};

const ok = (text: string): Result => ({text, code: 0});
const no = (text: string): Result => ({text, code: 1});

const custom = async (o: ServerOptions, t: ToolDef, a: Record<string, any>): Promise<Result> => {
  const ch = channelInfo(o.channel).id, s = o.store;
  if (t.custom === 'vp_run') {
    const d = classify(a.argv);
    if (agentMay(d)) return runVp(o, a.argv);
    if (d.risk === 'long') return no(`vp ${a.argv[0]} runs long (${d.why}): queue it with job_start instead.`);
    if (d.risk === 'paid' || d.risk === 'outward') return no(`vp ${a.argv.join(' ')} is ${d.risk} (${d.why}): file it with request_approval and tell the owner.`);
    return no(`refused: ${d.why}. This is the owner's to do.`);
  }
  if (!s) return no('the shared store is off for this run (no HARNESS_STORE), so jobs, approvals and memory are unavailable');
  if (t.custom === 'job_start') {
    const {job, existing} = await enqueue(s, ch, a.argv, {by: o.engine, run: o.run, ...cloudOptions(o.channel, a.argv, a.where)});
    return ok(`${existing ? 'Already queued' : 'Queued'}: job ${job.id} (${job.status}). Check it later with job_status; do not wait in a loop.`);
  }
  if (t.custom === 'job_status') {
    if (a.id) { const j = await getJob(s, ch, a.id); return j ? ok(JSON.stringify(j, null, 2)) : no(`no job ${a.id}`); }
    const js = (await listJobs(s, ch)).slice(-10).reverse();
    return ok(js.map((j) => `${j.id} ${j.status.padEnd(9)} vp ${j.argv.join(' ')}${j.code !== undefined ? ` (exit ${j.code})` : ''}`).join('\n') || 'no jobs');
  }
  if (t.custom === 'request_approval') {
    const ap = await requestApproval(s, ch, {kind: 'vp', argv: a.argv, reason: a.reason, run: o.run, engine: o.engine}, {quote: quoteWith(o.vp, o.channel)});
    return ok(`Filed for the owner as approval ${ap.id} (${ap.risk}).${ap.quote ? `\nThe command's own estimate:\n${ap.quote}` : ''}\nStop here and tell the owner what is waiting and why.`);
  }
  if (t.custom === 'memory_recall') {
    const ls = await recall(s, ch, {query: a.query, tags: a.tags});
    return ok(ls.length ? formatLessons(ls) : 'no matching approved lessons');
  }
  if (t.custom === 'memory_propose') {
    const l = await addLesson(s, ch, {text: a.text, source: a.source, by: o.engine ?? 'agent', tags: a.tags, why: a.why, expiresDays: a.expiresDays});
    if (l.status === 'retired') return ok(`The owner already retired or declined this lesson (${l.id}); don't propose it again.`);
    if (l.status === 'active') return ok(`Already in memory as lesson ${l.id}.`);
    const ap = await requestApproval(s, ch, {kind: 'lesson', lessonId: l.id, reason: `New lesson: ${l.text}`, run: o.run, engine: o.engine});
    return ok(`Proposed lesson ${l.id}; it waits for the owner as approval ${ap.id}.`);
  }
  return no(`unknown tool ${t.name}`);
};

/**
 * What a failed call's output says went wrong, safe for the trace: only lines that read as errors (never the body of
 * a file the command printed), at most two, short, with anything shaped like a key or token blanked.
 */
export const errorLines = (text: string) =>
  text.split('\n').filter((l) => /error|fail|refus|denied|not found|no such|cannot|can't|invalid|timed out|exit \d/i.test(l)).slice(-2)
    .map((l) => l.trim().slice(0, 200).replace(/\b(sk-|ghp_|gho_|github_pat_|AKIA|xox[bp]-|AIza)[\w-]+/g, '[redacted]').replace(/((?:key|token|secret|password)\w*\s*[=:]\s*)\S+/gi, '$1[redacted]'))
    .join(' | ') || 'failed (no error line in the output)';

export const callTool = async (o: ServerOptions, t: ToolDef, a: Record<string, any>): Promise<Result> => {
  const t0 = Date.now();
  let r: Result, error: string | undefined;
  try { r = t.vp ? await runVp(o, t.vp(a)) : t.custom ? await custom(o, t, a) : await fileTool(o, t, a); }
  catch (e) { error = (e as Error).message; r = {text: error, code: null}; }
  o.trace?.write({t: 'tool', tool: t.name, args: a.text !== undefined ? {...a, text: `<${String(a.text).length} chars>`} : a,
    ok: r.code === 0, code: r.code, ms: Date.now() - t0, outBytes: Buffer.byteLength(r.text),
    // a failed call keeps the end of its message (what went wrong); a successful one keeps only its size
    ...(error ? {error} : r.code !== 0 ? {error: errorLines(r.text)} : {})});
  return r;
};

export const createServer = (o: ServerOptions): McpServer => {
  const s = new McpServer({name: 'studio-harness', version: '0.1.0'});
  for (const t of TOOLS) {
    s.registerTool(t.name, {description: t.description, inputSchema: t.input, annotations: {readOnlyHint: t.risk === 'read', destructiveHint: false, openWorldHint: t.name === 'helper'}},
      async (a: Record<string, any>) => {
        const r = await callTool(o, t, a ?? {});
        return {content: [{type: 'text' as const, text: clip(r.text)}], isError: r.code !== 0};
      });
  }
  return s;
};
