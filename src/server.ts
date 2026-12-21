/**
 * The MCP server: the TOOLS from tools.ts, run against one channel folder. Every engine (Claude Code, Codex,
 * Antigravity) connects to the same server, so a step behaves the same whichever model leads it.
 */
import {execFile} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {parse} from 'yaml';
import {TOOLS, type ToolDef} from './tools';
import {Trace} from './trace';

export type ServerOptions = {
  /** The channel folder (holds channel.yaml). */
  channel: string;
  /** The vp command, split as argv: e.g. ['vp'] or ['node', '/path/cli/vp.mjs']. */
  vp: string[];
  trace?: Trace;
  timeoutMs?: number;
};

/** Output longer than this is cut, head and tail kept: the model needs the gist and the error, not 2 MB of log. */
export const MAX_OUT = 60_000;
const clip = (s: string) => (s.length <= MAX_OUT ? s : `${s.slice(0, MAX_OUT / 2)}\n… ${s.length - MAX_OUT} characters cut …\n${s.slice(-MAX_OUT / 2)}`);

export const videosDir = (channel: string): string => {
  try {
    const y = parse(readFileSync(join(channel, 'channel.yaml'), 'utf8')) as {paths?: {videos?: string}};
    return join(channel, y?.paths?.videos ?? 'videos');
  } catch { return join(channel, 'videos'); }
};

/** A path inside dir, or an error: no ../, no absolute paths out of the folder. */
export const inside = (dir: string, file: string): string => {
  const p = resolve(dir, file), r = relative(dir, p);
  if (!r || r.startsWith('..') || resolve(r) === r) throw new Error(`${file}: must be a file inside the video folder`);
  return p;
};

type Result = {text: string; code: number | null};

const runVp = (o: ServerOptions, args: string[]): Promise<Result> => new Promise((done) => {
  const [bin, ...pre] = o.vp;
  execFile(bin, [...pre, ...args], {cwd: o.channel, timeout: o.timeoutMs ?? 15 * 60_000, maxBuffer: 32 << 20,
    env: {...process.env, VP_AGENT_RUN: '1'}}, (err, stdout, stderr) => {
    const code = err ? (typeof (err as {code?: unknown}).code === 'number' ? (err as {code: number}).code : null) : 0;
    done({text: [stdout, stderr].filter((s) => s && s.trim()).join('\n--- stderr ---\n') || (err ? String(err.message) : ''), code});
  });
});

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

const fileTool = (o: ServerOptions, t: ToolDef, a: Record<string, any>): Result => {
  if (t.file === 'lessons') return {text: lessons(o.channel), code: 0};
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

export const callTool = async (o: ServerOptions, t: ToolDef, a: Record<string, any>): Promise<Result> => {
  const t0 = Date.now();
  let r: Result, error: string | undefined;
  try { r = t.vp ? await runVp(o, t.vp(a)) : fileTool(o, t, a); }
  catch (e) { error = (e as Error).message; r = {text: error, code: null}; }
  o.trace?.write({t: 'tool', tool: t.name, args: a.text !== undefined ? {...a, text: `<${String(a.text).length} chars>`} : a,
    ok: r.code === 0, code: r.code, ms: Date.now() - t0, outBytes: Buffer.byteLength(r.text), ...(error ? {error} : {})});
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
