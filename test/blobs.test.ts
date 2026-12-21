// Files that travel with jobs. S3 runs when HARNESS_TEST_S3=<endpoint> (s3rver or MinIO with a bucket harness-test).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {collectOutputs, fileState, FolderSink, readManifest, restore, S3Sink, snapshotInputs, type BlobSink} from '../src/blobs';
import {enqueue, getJob, listJobs, work} from '../src/jobs';
import {cloudOptions} from '../src/server';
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
    for (const f of ['.env', '.env.local', '.npmrc', 'server.pem']) writeFileSync(join(mac, 'videos/demo', f), 'SECRET=1');
    const ins = await snapshotInputs(sink, mac, 'ch', 'job1', ['videos/demo']);
    assert.deepEqual((await readManifest(sink, ins)).files.map((x) => x.path).sort(), ['videos/demo/brief.md', 'videos/demo/images/a.png', 'videos/demo/picks.json', 'videos/demo/shots.json']);
    assert.equal(ins.files, 4); assert.ok(JSON.stringify(ins).length < 200, 'the job record keeps only the manifest key and totals');
    writeFileSync(join(cloud, 'videos/demo/old.png'), 'deleted on the Mac, still in git');
    await restore(sink, cloud, ins, {clean: true});
    assert.equal(existsSync(join(cloud, 'videos/demo/old.png')), false, 'clean restore drops files the Mac deleted');
    assert.equal(readFileSync(join(cloud, 'videos/demo/shots.json'), 'utf8'), '{"shots":[1]}');
    assert.deepEqual([...readFileSync(join(cloud, 'videos/demo/images/a.png'))], [1, 2, 3]);
    assert.equal((await sink.list('ch/job1/in/')).length, 4);
    for (const f of ['.env', '.env.local', '.npmrc', 'server.pem']) assert.equal(existsSync(join(cloud, 'videos/demo', f)), false, `${f} never travels`);
    await assert.rejects(snapshotInputs(sink, mac, 'ch', 'j', ['../etc']), /not inside/);
  });
  test(`${name}: only files made or changed by the run go back`, async () => {
    const sink = open(), dir = chan();
    const before = fileState(dir);
    writeFileSync(join(dir, 'videos/demo/brief.md'), 'changed by the run');
    mkdirSync(join(dir, 'out/demo'), {recursive: true}); writeFileSync(join(dir, 'out/demo/demo.mp4'), 'video');
    mkdirSync(join(dir, '.harness'), {recursive: true}); writeFileSync(join(dir, '.harness/x'), 'state');
    const outs = await collectOutputs(sink, dir, 'ch', 'job2', before);
    assert.deepEqual((await readManifest(sink, outs)).files.map((x) => x.path).sort(), ['out/demo/demo.mp4', 'videos/demo/brief.md']);
    const back = chan(); await restore(sink, back, outs);
    assert.equal(readFileSync(join(back, 'out/demo/demo.mp4'), 'utf8'), 'video');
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
  assert.equal(await work(store, 'ch', {vp: [process.execPath, render], cwd: cloud, once: true}), 0, 'so does a default (local) worker');
  let base = new Map<string, string>();
  await work(store, 'ch', {vp: [process.execPath, render], cwd: cloud, once: true, machine: 'cloud',
    before: async (j) => { await restore(sink, cloud, j.inputs!, {clean: true}); base = fileState(cloud); }, after: async (j) => ({outputs: await collectOutputs(sink, cloud, 'ch', j.id, base)})});
  const done = await getJob(store, 'ch', job.id);
  assert.equal(done?.status, 'done', done?.tail);
  assert.deepEqual((await readManifest(sink, done!.outputs!)).files.map((o) => o.path), ['out/demo/render.txt']);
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

test('the same command queued for another machine is refused, not silently merged', async () => {
  const store = new MemoryDocStore();
  await enqueue(store, 'ch', ['render', 'demo']);
  await assert.rejects(enqueue(store, 'ch', ['render', 'demo'], {where: 'cloud'}), /already queued as job .* for any machine/);
  assert.equal((await enqueue(store, 'ch', ['render', 'demo'])).existing, true);
});

test('a cloud job must name a video folder; any slug the channel has counts', async () => {
  const dir = chan(), prev = process.env.HARNESS_BLOBS;
  process.env.HARNESS_BLOBS = mkdtempSync(join(tmpdir(), 'sink-'));
  try {
    mkdirSync(join(dir, 'videos/My_Video'), {recursive: true}); writeFileSync(join(dir, 'videos/My_Video/brief.md'), 'x');
    assert.throws(() => cloudOptions(dir, ['render', 'nope'], 'cloud'), /names no video folder/);
    const o = cloudOptions(dir, ['render', '--slug=My_Video'], 'cloud');
    const store = new MemoryDocStore(), {job} = await enqueue(store, 'ch', ['render', '--slug=My_Video'], o);
    assert.equal(job.inputs?.files, 1);
    assert.throws(() => cloudOptions(dir, ['render', '../demo'], 'cloud'), /names no video folder/);
  } finally { if (prev === undefined) delete process.env.HARNESS_BLOBS; else process.env.HARNESS_BLOBS = prev; }
});

test('a draining worker waits out a retry delay instead of leaving the failed job behind', async () => {
  const store = new MemoryDocStore(), dir = chan(), flag = join(dir, 'failed-once');
  const flaky = join(dir, 'flaky.mjs');
  writeFileSync(flaky, `import {existsSync, writeFileSync} from 'node:fs'; if (!existsSync(${JSON.stringify(flag)})) { writeFileSync(${JSON.stringify(flag)}, '1'); process.exit(1); }`);
  const {job} = await enqueue(store, 'ch', ['render', 'demo'], {maxAttempts: 2});
  process.env.HARNESS_RETRY_BASE_MS = '300';
  const t0 = Date.now();
  let ran: number;
  try { ran = await work(store, 'ch', {vp: [process.execPath, flaky], cwd: dir, once: true, maxWaitMs: 60_000, log: () => undefined}); }
  finally { delete process.env.HARNESS_RETRY_BASE_MS; }
  assert.equal(ran, 2, 'both attempts ran in one drain');
  assert.equal((await getJob(store, 'ch', job.id))?.status, 'done');
  assert.ok(Date.now() - t0 < 60_000);
  assert.equal((await listJobs(store, 'ch', 'queued')).length, 0);
});
