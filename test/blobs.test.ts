// Files that travel with jobs. S3 runs when HARNESS_TEST_S3=<endpoint> (s3rver or MinIO with a bucket harness-test).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {collectOutputs, fileState, FolderSink, restore, S3Sink, snapshotInputs, type BlobSink} from '../src/blobs';
import {enqueue, getJob, work} from '../src/jobs';
import {MemoryDocStore} from '../src/store';

const FIX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const chan = () => { const d = mkdtempSync(join(tmpdir(), 'blob-')); cpSync(join(FIX, 'channel'), d, {recursive: true}); return d; };
const sinks: [string, () => BlobSink][] = [['folder', () => new FolderSink(mkdtempSync(join(tmpdir(), 'sink-')))]];
if (process.env.HARNESS_TEST_S3) sinks.push(['s3', () => new S3Sink('harness-test', `t${Date.now()}`, {endpoint: process.env.HARNESS_TEST_S3, credentials: {accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER'}})]);

for (const [name, open] of sinks) {
  test(`${name}: inputs go up, come down on another machine; secrets and harness state never travel`, async () => {
    const sink = open(), mac = chan(), cloud = chan();
    mkdirSync(join(mac, 'videos/demo/images'), {recursive: true});
    writeFileSync(join(mac, 'videos/demo/shots.json'), '{"shots":[1]}');
    writeFileSync(join(mac, 'videos/demo/images/a.png'), Buffer.from([1, 2, 3]));
    writeFileSync(join(mac, 'videos/demo/.env'), 'SECRET=1');
    const ins = await snapshotInputs(sink, mac, 'ch', 'job1', ['videos/demo']);
    assert.deepEqual(ins.map((x) => x.path).sort(), ['videos/demo/brief.md', 'videos/demo/images/a.png', 'videos/demo/picks.json', 'videos/demo/shots.json']);
    await restore(sink, cloud, ins);
    assert.equal(readFileSync(join(cloud, 'videos/demo/shots.json'), 'utf8'), '{"shots":[1]}');
    assert.deepEqual([...readFileSync(join(cloud, 'videos/demo/images/a.png'))], [1, 2, 3]);
    assert.equal((await sink.list('ch/job1/in/')).length, 4);
    await assert.rejects(snapshotInputs(sink, mac, 'ch', 'j', ['../etc']), /not inside/);
  });
  test(`${name}: only files made or changed by the run go back`, async () => {
    const sink = open(), dir = chan();
    const before = fileState(dir);
    writeFileSync(join(dir, 'videos/demo/brief.md'), 'changed by the run');
    mkdirSync(join(dir, 'out/demo'), {recursive: true}); writeFileSync(join(dir, 'out/demo/demo.mp4'), 'video');
    mkdirSync(join(dir, '.harness'), {recursive: true}); writeFileSync(join(dir, '.harness/x'), 'state');
    const outs = await collectOutputs(sink, dir, 'ch', 'job2', before);
    assert.deepEqual(outs.map((x) => x.path).sort(), ['out/demo/demo.mp4', 'videos/demo/brief.md']);
  });
}

test('a cloud job: queued with its video folder, run on a worker with no copy of it, outputs fetched back', async () => {
  const store = new MemoryDocStore(), sink = new FolderSink(mkdtempSync(join(tmpdir(), 'sink-'))), mac = chan(), cloud = mkdtempSync(join(tmpdir(), 'cloud-'));
  cpSync(join(FIX, 'channel', 'channel.yaml'), join(cloud, 'channel.yaml')); // the worker's checkout has no videos
  writeFileSync(join(mac, 'videos/demo/shots.json'), '{"local": "edits not in git"}');
  // a vp stand-in that "renders": copies shots.json into out/
  const render = join(mac, 'render.mjs');
  writeFileSync(render, `import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'; mkdirSync('out/demo', {recursive: true}); writeFileSync('out/demo/render.txt', 'rendered ' + readFileSync('videos/demo/shots.json', 'utf8'));`);
  const {job} = await enqueue(store, 'ch', ['render', 'demo'], {where: 'cloud', prepare: async (id) => ({inputs: await snapshotInputs(sink, mac, 'ch', id, ['videos/demo'])})});
  assert.equal(await work(store, 'ch', {vp: [process.execPath, render], cwd: cloud, once: true, machine: 'mac'}), 0, 'a Mac worker leaves cloud jobs alone');
  let base = new Map<string, string>();
  await work(store, 'ch', {vp: [process.execPath, render], cwd: cloud, once: true, machine: 'cloud',
    before: async (j) => { await restore(sink, cloud, j.inputs ?? []); base = fileState(cloud); }, after: async (j) => ({outputs: await collectOutputs(sink, cloud, 'ch', j.id, base)})});
  const done = await getJob(store, 'ch', job.id);
  assert.equal(done?.status, 'done', done?.tail);
  assert.deepEqual(done?.outputs?.map((o) => o.path), ['out/demo/render.txt']);
  await restore(sink, mac, done!.outputs!);
  assert.equal(readFileSync(join(mac, 'out/demo/render.txt'), 'utf8'), 'rendered {"local": "edits not in git"}');
  assert.equal(existsSync(join(mac, '.harness')), false);
});

test('a worker whose inputs fail to restore fails the attempt instead of rendering stale files', async () => {
  const store = new MemoryDocStore(), dir = chan();
  const {job} = await enqueue(store, 'ch', ['render', 'demo'], {maxAttempts: 1});
  await work(store, 'ch', {vp: [process.execPath, join(FIX, 'fake-vp.mjs')], cwd: dir, once: true, before: async () => { throw new Error('bucket unreachable'); }});
  const j = await getJob(store, 'ch', job.id);
  assert.equal(j?.status, 'failed'); assert.match(j!.tail!, /bucket unreachable/);
});
