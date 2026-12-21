/**
 * How each engine is told about the harness's MCP server, and the command line that runs one step on it.
 * The engines own the agent loop, sessions and sub-agents; the harness owns the tools, the trace and the rules.
 *
 * Verified flags: Claude Code --mcp-config/--strict-mcp-config/-p/--output-format stream-json (Agent SDK docs);
 * Codex exec -c key=value overrides and mcp_servers.<name>.command/args (Codex config docs).
 * Checked on the Mac (21 Dec): Claude 2.1.347 and Codex 0.177.4 connect and call the tools. Codex needs
 * --skip-git-repo-check outside a git repo. Antigravity 1.6.1 refuses mcpServers in --settings ("unknown setting"):
 * its MCP servers come only from `agy mcp add` (global, no per-run scope), so `harness engines setup` registers the
 * harness once and each run passes its channel, trace and run id in the environment. UNVERIFIED: that agy hands its
 * environment to the MCP server it starts.
 */
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';

export type EngineId = 'claude' | 'codex' | 'agy';
export const ENGINES: EngineId[] = ['claude', 'codex', 'agy'];
export const isEngine = (x: string): x is EngineId => (ENGINES as string[]).includes(x);

export type McpCommand = {command: string; args: string[]; env: Record<string, string>};
/** env: extra environment for the engine process itself (agy hands it to the MCP server it starts). */
export type EngineCall = {bin: string; args: string[]; files: Record<string, string>; env?: Record<string, string>};

const toml = (s: string) => JSON.stringify(s); // a TOML basic string is a JSON string for our characters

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
  return {bin: 'agy', env: mcp.env, files: {[cfg]: JSON.stringify({permissions: {allow: ['mcp__vp']}}, null, 2)},
    args: ['-p', prompt, '--settings', cfg, '--output-format', 'stream-json', ...(model ? ['-m', model] : [])]};
};

/** One-time owner setup per machine for engines whose MCP servers can't be given per run (agy). */
export const engineSetup = (engine: EngineId, harnessCli: string): {bin: string; args: string[]}[] =>
  engine === 'agy' ? [{bin: 'agy', args: ['mcp', 'add', 'vp', process.execPath, harnessCli, 'serve']}] : [];

export const writeFiles = (c: EngineCall) => { for (const [p, s] of Object.entries(c.files)) writeFileSync(p, s); };
