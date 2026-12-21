import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {classify, POLICY} from '../src/policy';

const r = (s: string) => classify(s.split(' ')).risk;

test('reads, writes and long commands', () => {
  assert.equal(r('explainer status x'), 'read');
  assert.equal(r('explainer style x'), 'write');
  assert.equal(r('explainer build x'), 'long');
  assert.equal(r('render x'), 'long');
  assert.equal(r('shots list --intent reveal'), 'read');
  assert.equal(r('styles'), 'read');
  assert.equal(r('styles new foo'), 'write');
  assert.equal(r('scenes'), 'read');
  assert.equal(r('scenes setup --3d'), 'owner');
  assert.equal(r('series'), 'read');
  assert.equal(r('media get abc'), 'write');
});
test('flags raise the risk, never lower it', () => {
  assert.equal(r('voice x --final --confirm'), 'paid');
  assert.equal(r('publish x'), 'outward');
  assert.equal(r('publish x --upload'), 'outward');
  assert.equal(r('sfx x'), 'read');
  assert.equal(r('sfx x --write'), 'write');
  assert.equal(r('explainer sample x --confirm=1'), 'paid');
});
test('owner-only and unknown commands are refused', () => {
  for (const c of ['studio', 'approve x draft', 'youtube login', 'push ch', 'ledger add', 'nope', 'queue run']) assert.ok(['owner', 'outward'].includes(r(c)), c);
  assert.equal(r('approve x status'), 'owner', 'approve <video> status: the video comes first, so the whole command is the owner\'s');
});
test('every vp command in the help has a rule', () => {
  // The command list of video-platform a1c730d; a new vp command fails this test until the policy names it.
  const cmds = readFileSync(fileURLToPath(new URL('./fixtures/vp-commands.txt', import.meta.url)), 'utf8').split(/\s+/).filter(Boolean);
  const missing = cmds.filter((c) => !POLICY.some((p) => p.cmd === c));
  assert.deepEqual(missing, []);
});
