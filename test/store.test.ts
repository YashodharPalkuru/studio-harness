// The same contract for every store adapter. DynamoDB runs when HARNESS_TEST_DYNAMO=<endpoint> (DynamoDB Local in CI).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isConditionFailed, LocalDocStore, MemoryDocStore, update, type DocStore} from '../src/store';
import {DynamoDocStore} from '../src/store-dynamo';

const adapters: [string, () => Promise<DocStore>][] = [
  ['memory', async () => new MemoryDocStore()],
  ['local', async () => new LocalDocStore(mkdtempSync(join(tmpdir(), 'store-')))],
];
if (process.env.HARNESS_TEST_DYNAMO) adapters.push(['dynamo', async () => {
  const s = new DynamoDocStore(`t${Date.now()}${Math.random().toString(36).slice(2, 6)}`, {region: 'ap-south-1', endpoint: process.env.HARNESS_TEST_DYNAMO, credentials: {accessKeyId: 'local', secretAccessKey: 'local'}});
  await s.ensureTable(); return s;
}]);

for (const [name, open] of adapters) {
  test(`${name}: put, get, versions, conditions`, async () => {
    const s = await open();
    const a = await s.put({pk: 'P', sk: 'a/1', x: 1});
    assert.equal(a._v, 1);
    assert.equal((await s.put({pk: 'P', sk: 'a/1', x: 2}))._v, 2);
    assert.equal((await s.get('P', 'a/1'))?.x, 2);
    await assert.rejects(s.put({pk: 'P', sk: 'a/1', x: 3}, {ifVersion: 1}), isConditionFailed);
    await assert.rejects(s.put({pk: 'P', sk: 'a/1', x: 3}, {ifVersion: 0}), isConditionFailed);
    assert.equal((await s.put({pk: 'P', sk: 'a/1', x: 3}, {ifVersion: 2}))._v, 3);
    assert.equal((await s.put({pk: 'P', sk: 'new', y: 1}, {ifVersion: 0}))._v, 1);
    assert.equal(await s.get('P', 'none'), undefined);
  });
  test(`${name}: query order, prefix, limit, reverse; delete`, async () => {
    const s = await open();
    for (const k of ['b', 'a/2', 'a/1', 'a/3']) await s.put({pk: 'Q', sk: k});
    await s.put({pk: 'other', sk: 'a/9'});
    assert.deepEqual((await s.query('Q')).map((x) => x.sk), ['a/1', 'a/2', 'a/3', 'b']);
    assert.deepEqual((await s.query('Q', {skPrefix: 'a/', reverse: true, limit: 2})).map((x) => x.sk), ['a/3', 'a/2']);
    assert.equal(await s.delete('Q', 'b'), true);
    assert.equal(await s.delete('Q', 'b'), false);
    assert.equal((await s.query('Q')).length, 3);
  });
  test(`${name}: update retries a lost race`, async () => {
    const s = await open();
    await s.put({pk: 'C', sk: 'n', n: 0});
    await Promise.all(Array.from({length: 8}, () => update(s, 'C', 'n', (c) => ({pk: 'C', sk: 'n', n: (c?.n as number) + 1}), 20)));
    assert.equal((await s.get('C', 'n'))?.n, 8);
  });
}
