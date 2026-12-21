import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attachSpec, engineCall} from '../src/engines';
import {stepPrompt} from '../src/steps';

const mcp = {command: '/usr/bin/node', args: ['/h/cli/harness.ts', 'serve'], env: {HARNESS_CHANNEL: '/ch "x"'}};

test('claude gets only the harness server and only its tools', () => {
  const c = engineCall('claude', mcp, 'go', '/tmp/r', 'opus');
  assert.equal(c.bin, 'claude');
  assert.equal(c.args[c.args.indexOf('--tools') + 1], '', 'no built-in tools');
  for (const f of ['--strict-mcp-config', '--mcp-config', '--allowedTools']) assert.ok(c.args.includes(f), f);
  assert.deepEqual(JSON.parse(c.files['/tmp/r/mcp.claude.json']).mcpServers.vp.args, mcp.args);
  assert.deepEqual(c.args.slice(-2), ['--model', 'opus']);
});
test('codex gets the server as -c overrides with quoted TOML strings', () => {
  const c = engineCall('codex', mcp, 'go', '/tmp/r');
  assert.equal(c.args[0], 'exec'); assert.equal(c.args.at(-1), 'go');
  assert.ok(c.args.includes('mcp_servers.vp.args=["/h/cli/harness.ts", "serve"]'));
  assert.ok(c.args.includes('mcp_servers.vp.env={HARNESS_CHANNEL = "/ch \\"x\\""}'));
});
test('codex runs outside a git repo', () => {
  assert.ok(engineCall('codex', mcp, 'go', '/tmp/r').args.includes('--skip-git-repo-check'));
});
test('agy: servers in the workspace .agents/mcp_config.json (agy 1.6.1 refuses them in --settings); each tool allowed as mcp(vp/<tool>)', () => {
  const c = engineCall('agy', mcp, 'go', '/tmp/r', 'gemini-4-carbon');
  const s = JSON.parse(c.files['/tmp/r/settings.agy.json']);
  assert.equal(s.mcpServers, undefined);
  assert.ok(s.permissions.allow.includes('mcp(vp/video_write)'));
  const w = JSON.parse(c.workspaceFiles!['.agents/mcp_config.json']);
  assert.equal(w['harness-managed'], true); assert.deepEqual(w.mcpServers.vp.env, mcp.env);
  assert.deepEqual(c.args.slice(-2), ['--model', 'gemini-4-carbon']);
});
test('a step prompt forbids shell, spending and picks.json', () => {
  const p = stepPrompt('shots', 'demo');
  assert.match(p, /ONLY the tools/); assert.match(p, /Never spend money/); assert.match(p, /picks\.json/); assert.match(p, /"demo"/);
});

test('step prompts: Facts/Story/Shots follow the platform skill; the studio (owner picks) never gets a picked file written', async () => {
  const {stepPrompt} = await import('../src/steps');
  assert.match(stepPrompt('facts', 'x'), /skill with name "video-explainer" and step "Facts"/);
  assert.match(stepPrompt('story', 'x', 'owner'), /Do NOT write story\.md/);
  assert.match(stepPrompt('story', 'x', 'agent'), /Write story\.md with the best one/);
  assert.match(stepPrompt('shots', 'x', 'owner'), /shots-drafts\.json/);
  assert.match(stepPrompt('shots', 'x', 'owner'), /made as a scene needs a "scene"/);
  assert.doesNotMatch(stepPrompt('shots', 'x', 'owner'), /run video_check/, 'owner mode never checks (and so never writes) shots.json');
  assert.throws(() => stepPrompt('topic-to-shots', 'x', 'owner'), /makes every pick itself/);
});

test('attach: only the pieces that add the harness tools to a lead the studio starts', () => {
  const mcp = {command: '/n', args: ['/h/cli/harness.mjs', 'serve'], env: {HARNESS_CHANNEL: '/c', HARNESS_RUN: 'lead-tea'}};
  const c = attachSpec('claude', mcp);
  assert.equal(c.args[0], '--mcp-config');
  assert.deepEqual(JSON.parse(c.args[1]).mcpServers.vp.env.HARNESS_RUN, 'lead-tea');
  assert.deepEqual(c.allowedTools, ['mcp__vp']);
  assert.ok(!c.args.includes('--strict-mcp-config') && !c.args.includes('--tools'), 'the lead keeps its own tools');
  const x = attachSpec('codex', mcp);
  assert.ok(x.args.includes('mcp_servers.vp.command="/n"'));
  assert.ok(!x.args.includes('-s'), 'the lead keeps its own sandbox');
  const a = attachSpec('agy', mcp);
  assert.ok(a.allow.includes('mcp(vp/video_status)'));
  const file = JSON.parse(a.workspaceFiles['.agents/mcp_config.json']).mcpServers.vp;
  assert.equal(file.command, '/n');
  assert.equal(file.env.HARNESS_RUN, undefined, 'the shared file names no video');
  assert.deepEqual(a.env, {HARNESS_RUN: 'lead-tea'});
});

test('harness attach prints one trace per video for the lead', () => {
  const ch = mkdtempSync(join(tmpdir(), 'h-attach-'));
  const cli = fileURLToPath(new URL('../cli/harness.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'attach', '--engine', 'codex', '--slug', 'tea', '--channel', ch, '--vp', 'node /p/cli/vp.mjs'], {encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.args.some((a: string) => a.includes(`HARNESS_TRACE = "${ch}/.harness/runs/lead-tea/trace.jsonl"`)), j.args.join(' '));
  assert.ok(j.args.some((a: string) => a.includes('HARNESS_VP = "node /p/cli/vp.mjs"')), 'the studio\'s own vp');
  spawnSync(process.execPath, [cli, 'attach', '--engine', 'codex', '--slug', 'tea', '--channel', ch]);
  const runs = spawnSync(process.execPath, [cli, 'runs', '--channel', ch, '--json'], {encoding: 'utf8'});
  const rows = JSON.parse(runs.stdout);
  assert.deepEqual(rows.map((x: {run: string; step: string; runs: number}) => [x.run, x.step, x.runs]), [['lead-tea', 'lead', 1]], 'listed once');
  assert.notEqual(spawnSync(process.execPath, [fileURLToPath(new URL('../cli/harness.mjs', import.meta.url)), 'attach', '--engine', 'codex', '--slug', '../x', '--channel', '/tmp/ch']).status, 0);
});
