/**
 * How each engine is told about the harness's MCP server, and the command line that runs one step on it.
 * The engines own the agent loop, sessions and sub-agents; the harness owns the tools, the trace and the rules.
 *
 * Verified flags: Claude Code --mcp-config/--strict-mcp-config/-p/--output-format stream-json (Agent SDK docs);
 * Codex exec -c key=value overrides and mcp_servers.<name>.command/args (Codex config docs).
 * Checked on the Mac (21 Dec): Claude 2.1.347 and Codex 0.177.4 connect and call the tools; Codex needs
 * --skip-git-repo-check outside a git repo. Antigravity 1.6.1 refuses mcpServers in --settings ("unknown setting")
 * but reads <workspace>/.agents/mcp_config.json, calls the tools through its call_mcp_tool, and in headless mode
 * denies each MCP tool unless --settings allows it as mcp(<server>/<tool>).
 */
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {TOOLS} from './tools';

export type EngineId = 'claude' | 'codex' | 'agy';
export const ENGINES: EngineId[] = ['claude', 'codex', 'agy'];
export const isEngine = (x: string): x is EngineId => (ENGINES as string[]).includes(x);

export type McpCommand = {command: string; args: string[]; env: Record<string, string>};
/** env: extra environment for the engine process itself (agy hands it to the MCP server it starts). */
export type EngineCall = {bin: string; args: string[]; files: Record<string, string>; env?: Record<string, string>;
  /** Files the engine reads from the channel folder itself, relative to it; the runner places and removes them. */
  workspaceFiles?: Record<string, string>};

const toml = (s: string) => JSON.stringify(s); // a TOML basic string is a JSON string for our characters

/**
 * The harness tools added to an engine run someone else starts (the studio's video lead): only the pieces that tell
 * the engine about the server. The caller keeps its own flags and tools and merges these: args go before the prompt
 * (and before Codex's `resume`); allowedTools join Claude's --allowedTools; allow joins agy's --settings
 * permissions.allow; workspaceFiles go in the channel folder (agy reads its MCP servers only from there).
 */
export type Attach = {args: string[]; allowedTools: string[]; allow: string[]; workspaceFiles: Record<string, string>;
  /** For the engine process (agy hands its environment to the server it starts): the per-video values, so the shared
      workspace file is the same for every video of the channel. */
  env: Record<string, string>};
const PER_RUN = ['HARNESS_RUN', 'HARNESS_TRACE', 'HARNESS_ENGINE'];
export const attachSpec = (engine: EngineId, mcp: McpCommand): Attach => {
  const server = {command: mcp.command, args: mcp.args, env: mcp.env};
  if (engine === 'claude') return {args: ['--mcp-config', JSON.stringify({mcpServers: {vp: server}})], allowedTools: ['mcp__vp'], allow: [], workspaceFiles: {}, env: {}};
  if (engine === 'codex') {
    const env = `{${Object.entries(mcp.env).map(([k, v]) => `${k} = ${toml(v)}`).join(', ')}}`;
    return {args: ['-c', `mcp_servers.vp.command=${toml(mcp.command)}`, '-c', `mcp_servers.vp.args=[${mcp.args.map(toml).join(', ')}]`, '-c', `mcp_servers.vp.env=${env}`],
      allowedTools: [], allow: [], workspaceFiles: {}, env: {}};
  }
  const shared = {...server, env: Object.fromEntries(Object.entries(mcp.env).filter(([k]) => !PER_RUN.includes(k)))};
  return {args: [], allowedTools: [], allow: TOOLS.map((t) => `mcp(vp/${t.name})`),
    workspaceFiles: {'.agents/mcp_config.json': JSON.stringify({'harness-managed': true, mcpServers: {vp: shared}}, null, 2)},
    env: Object.fromEntries(Object.entries(mcp.env).filter(([k]) => PER_RUN.includes(k)))};
};

/** The engine's command line for one prompt, with the harness server as its only MCP server. dir = where config files go. */
export const engineCall = (engine: EngineId, mcp: McpCommand, prompt: string, dir: string, model?: string): EngineCall => {
  const server = {command: mcp.command, args: mcp.args, env: mcp.env};
  if (engine === 'claude') {
    const cfg = join(dir, 'mcp.claude.json');
    return {bin: 'claude', files: {[cfg]: JSON.stringify({mcpServers: {vp: server}}, null, 2)},
      args: ['-p', prompt, '--mcp-config', cfg, '--strict-mcp-config', '--output-format', 'stream-json', '--verbose',
        '--tools', '', '--allowedTools', 'mcp__vp', ...(model ? ['--model', model] : [])]};
  }
  if (engine === 'codex') {
    const env = `{${Object.entries(mcp.env).map(([k, v]) => `${k} = ${toml(v)}`).join(', ')}}`;
    return {bin: 'codex', files: {}, args: ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-c', 'approval_policy="never"',
      '-c', `mcp_servers.vp.command=${toml(mcp.command)}`, '-c', `mcp_servers.vp.args=[${mcp.args.map(toml).join(', ')}]`,
      '-c', `mcp_servers.vp.env=${env}`, ...(model ? ['-m', model] : []), prompt]};
  }
  const cfg = join(dir, 'settings.agy.json');
  return {bin: 'agy', files: {[cfg]: JSON.stringify({permissions: {allow: TOOLS.map((t) => `mcp(vp/${t.name})`)}}, null, 2)},
    workspaceFiles: {'.agents/mcp_config.json': JSON.stringify({'harness-managed': true, mcpServers: {vp: server}}, null, 2)},
    args: ['-p', prompt, '--settings', cfg, '--output-format', 'stream-json', ...(model ? ['--model', model] : [])]};
};

export const writeFiles = (c: EngineCall) => { for (const [p, s] of Object.entries(c.files)) writeFileSync(p, s); };
