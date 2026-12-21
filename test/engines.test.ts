import {test} from 'node:test';
import assert from 'node:assert/strict';
import {engineCall} from '../src/engines';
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
test('agy gets a settings file with the server and an allow rule', () => {
  const c = engineCall('agy', mcp, 'go', '/tmp/r');
  const s = JSON.parse(c.files['/tmp/r/settings.agy.json']);
  assert.ok(s.mcpServers.vp); assert.deepEqual(s.permissions.allow, ['mcp__vp']);
});
test('a step prompt forbids shell, spending and picks.json', () => {
  const p = stepPrompt('shots', 'demo');
  assert.match(p, /ONLY the tools/); assert.match(p, /Never spend money/); assert.match(p, /picks\.json/); assert.match(p, /"demo"/);
});
