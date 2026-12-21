import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {approve, denyApproval, listApprovals, requestApproval} from '../src/approvals';
import {cancelJob, claim, enqueue, finish, getJob, LEASE_MS, listJobs, renew, work} from '../src/jobs';
import {addLesson, listLessons, recall, setLessonStatus} from '../src/memory';
import {MemoryDocStore} from '../src/store';

const FIX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VP = [process.execPath, join(FIX, 'fake-vp.mjs')];
const chan = () => { const d = mkdtempSync(join(tmpdir(), 'ch-')); cpSync(join(FIX, 'channel'), d, {recursive: true}); return d; };

test('approvals: file once, approve runs the command as the owner once, deny is final', async () => {
  const s = new MemoryDocStore(), dir = chan();
  const a = await requestApproval(s, 'c', {kind: 'vp', argv: ['voice', 'demo', '--final', '--confirm'], reason: 'final voice, about $0.40'});
  assert.equal(a.risk, 'paid');
  assert.equal((await requestApproval(s, 'c', {kind: 'vp', argv: ['voice', 'demo', '--final', '--confirm'], reason: 'again'})).id, a.id, 'same command waiting: same request');
  await assert.rejects(requestApproval(s, 'c', {kind: 'vp', argv: ['studio'], reason: 'start it'}), /owner's own/);
  const done = await approve(s, 'c', a.id, {vp: VP, cwd: dir});
  assert.equal(done.status, 'done');
  assert.equal(JSON.parse(done.result!.tail).agentRun, null, 'runs outside the agent-run guard');
  await assert.rejects(approve(s, 'c', a.id, {vp: VP, cwd: dir}), /already done/);
  const b = await requestApproval(s, 'c', {kind: 'vp', argv: ['publish', 'demo', '--upload'], reason: 'upload private'});
  assert.equal((await denyApproval(s, 'c', b.id, 'not yet')).status, 'denied');
  await assert.rejects(approve(s, 'c', b.id, {vp: VP, cwd: dir}), /already denied/);
  assert.equal((await listApprovals(s, 'c', 'pending')).length, 0);
});

test('approvals: two clicks at once run a paid command only once', async () => {
  const s = new MemoryDocStore(), dir = chan();
  const a = await requestApproval(s, 'c', {kind: 'vp', argv: ['audition', '--lang', 'te'], reason: 'compare voices'});
  const rs = await Promise.allSettled([approve(s, 'c', a.id, {vp: VP, cwd: dir}), approve(s, 'c', a.id, {vp: VP, cwd: dir})]);
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
});

test('jobs: dedupe while live, refuse paid, run, retry with backoff, then fail', async () => {
  const s = new MemoryDocStore(), dir = chan();
  const {job} = await enqueue(s, 'c', ['render', 'demo']);
  assert.equal((await enqueue(s, 'c', ['render', 'demo'])).existing, true);
  await assert.rejects(enqueue(s, 'c', ['voice', 'demo', '--final', '--confirm']), /paid/);
  assert.equal(await work(s, 'c', {vp: VP, cwd: dir, once: true}), 1);
  const j = await getJob(s, 'c', job.id);
  assert.equal(j?.status, 'done'); assert.equal(JSON.parse(j!.tail!).agentRun, '1');
  const again = await enqueue(s, 'c', ['render', 'demo']);
  assert.equal(again.existing, false, 'a finished job does not block a new one');
  assert.equal((await cancelJob(s, 'c', again.job.id))?.status, 'cancelled');

  process.env.FAKE_VP_FAIL = 'stills';
  try {
    const f = (await enqueue(s, 'c', ['stills', 'demo'], {maxAttempts: 2})).job;
    const h = 'w1';
    assert.equal((await claim(s, 'c', h))?.id, f.id);
    await finish(s, 'c', f.id, h, {code: 1, tail: 'boom', ms: 1});
    let x = await getJob(s, 'c', f.id);
    assert.equal(x?.status, 'queued'); assert.ok(Date.parse(x!.notBefore!) > Date.now(), 'backs off');
    assert.equal(await claim(s, 'c', h), undefined, 'not before its backoff');
    const later = Date.parse(x!.notBefore!) + 1;
    assert.equal((await claim(s, 'c', h, 'any', later))?.id, f.id);
    await finish(s, 'c', f.id, h, {code: 1, tail: 'boom', ms: 1});
    x = await getJob(s, 'c', f.id);
    assert.equal(x?.status, 'failed'); assert.equal(x?.attempts, 2);
  } finally { delete process.env.FAKE_VP_FAIL; }
});

test('jobs: a dead worker\'s job is taken over after its lease; the old worker\'s result is dropped', async () => {
  const s = new MemoryDocStore();
  const {job} = await enqueue(s, 'c', ['explainer', 'images', 'demo'], {maxAttempts: 3});
  const a = await claim(s, 'c', 'mac#1');
  assert.equal(a?.id, job.id);
  assert.equal(await claim(s, 'c', 'cloud#1'), undefined, 'leased');
  const b = await claim(s, 'c', 'cloud#1', 'any', Date.now() + LEASE_MS + 1000);
  assert.equal(b?.lease?.holder, 'cloud#1'); assert.equal(b?.attempts, 2);
  assert.equal(await renew(s, 'c', job.id, 'mac#1'), false, 'old worker learns it lost the job');
  assert.equal(await finish(s, 'c', job.id, 'mac#1', {code: 0, tail: 'late', ms: 1}), undefined);
  await finish(s, 'c', job.id, 'cloud#1', {code: 0, tail: 'ok', ms: 1});
  assert.equal((await getJob(s, 'c', job.id))?.tail, 'ok');
});

test('jobs: racing workers never claim the same job; machine filter holds', async () => {
  const s = new MemoryDocStore();
  for (const v of ['a', 'b', 'c']) await enqueue(s, 'c', ['render', v]);
  await enqueue(s, 'c', ['render', 'mac-only'], {where: 'mac'});
  const got = await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5'].map((h) => claim(s, 'c', h, 'cloud')));
  const ids = got.filter(Boolean).map((j) => j!.id);
  assert.equal(ids.length, 3); assert.equal(new Set(ids).size, 3);
  assert.equal((await listJobs(s, 'c', 'queued'))[0].argv[1], 'mac-only');
  assert.equal((await claim(s, 'c', 'm1', 'mac'))?.argv[1], 'mac-only');
});

test('memory: proposed lessons do not count until active; recall ranks, filters and expires', async () => {
  const s = new MemoryDocStore();
  const p = await addLesson(s, 'c', {text: 'Open on the contradiction with its numbers within 10 seconds', source: 'jet-blades', by: 'codex', tags: ['story']});
  assert.equal(p.status, 'proposed');
  assert.equal((await recall(s, 'c')).length, 0);
  await setLessonStatus(s, 'c', p.id, 'active');
  await addLesson(s, 'c', {text: 'Labels at least 80 px so they read on a phone', source: 'owner', by: 'owner', tags: ['look'], active: true});
  await addLesson(s, 'c', {text: 'Old rule about numbers that expired', source: 'owner', by: 'owner', active: true, expiresDays: 1});
  assert.equal((await addLesson(s, 'c', {text: 'labels at least 80px, so they read on a phone!', source: 'x', by: 'claude'})).status, 'active', 'duplicates return the existing lesson');
  assert.equal((await recall(s, 'c', {query: 'numbers in the opening'}))[0].id, p.id);
  assert.equal((await recall(s, 'c', {tags: ['look']})).length, 1);
  assert.equal((await recall(s, 'c', {query: 'numbers'}, Date.now() + 2 * 864e5)).length, 1, 'expired lessons drop out');
  assert.equal((await listLessons(s, 'c')).length, 3);
});

test('review fixes: lessons are filed once and a declined one stays declined', async () => {
  const s = new MemoryDocStore();
  const l = await addLesson(s, 'c', {text: 'Every shot shows the named object', source: 'demo', by: 'codex'});
  const a1 = await requestApproval(s, 'c', {kind: 'lesson', lessonId: l.id, reason: 'x'});
  assert.equal((await requestApproval(s, 'c', {kind: 'lesson', lessonId: l.id, reason: 'x'})).id, a1.id);
  await denyApproval(s, 'c', a1.id, 'no', async (id) => { await setLessonStatus(s, 'c', id, 'retired'); });
  assert.equal((await addLesson(s, 'c', {text: 'every shot shows the named object.', source: 'demo', by: 'codex'})).status, 'retired');
});

test('review fixes: a failed approval can be retried on purpose or closed; a hung job times out', async () => {
  const s = new MemoryDocStore(), dir = chan();
  process.env.FAKE_VP_FAIL = 'publish';
  const a = await requestApproval(s, 'c', {kind: 'vp', argv: ['publish', 'demo', '--upload'], reason: 'upload'});
  try { assert.equal((await approve(s, 'c', a.id, {vp: VP, cwd: dir})).status, 'failed'); } finally { delete process.env.FAKE_VP_FAIL; }
  await assert.rejects(approve(s, 'c', a.id, {vp: VP, cwd: dir}), /already failed/);
  assert.equal((await approve(s, 'c', a.id, {vp: VP, cwd: dir, again: true})).status, 'done');
  const b = await requestApproval(s, 'c', {kind: 'lesson', lessonId: 'gone', reason: 'x'});
  assert.equal((await approve(s, 'c', b.id, {vp: VP, cwd: dir, onLesson: async () => { throw new Error('no lesson gone'); }})).status, 'failed');
  assert.equal((await denyApproval(s, 'c', b.id)).status, 'denied');

  process.env.FAKE_VP_SLEEP = '5000';
  try {
    const {job} = await enqueue(s, 'c', ['render', 'slow'], {maxAttempts: 1, timeoutMs: 300});
    await work(s, 'c', {vp: VP, cwd: dir, once: true});
    const j = await getJob(s, 'c', job.id);
    assert.equal(j?.status, 'failed'); assert.ok((j?.ms ?? 9999) < 3000);
  } finally { delete process.env.FAKE_VP_SLEEP; }
});

test('paid approvals carry the command\'s own estimate from a dry run without --confirm', async () => {
  const {quoteWith, dryRunArgv} = await import('../src/approvals');
  assert.deepEqual(dryRunArgv(['voice', 'x', '--final', '--confirm']), ['voice', 'x', '--final']);
  assert.equal(dryRunArgv(['publish', 'x', '--upload']), undefined, 'no --confirm, no dry run');
  for (const bad of [['audition', 'x', '--confirm'], ['explainer', 'voice', 'x', '--confirm'], ['publish', 'x', '--upload', '--confirm'], ['voice', 'x', '--upload', '--confirm']])
    assert.equal(dryRunArgv(bad), undefined, `never runs ${bad.join(' ')} as the owner to quote it`);
  const s = new MemoryDocStore(), dir = chan();
  const a = await requestApproval(s, 'c', {kind: 'vp', argv: ['voice', 'demo', '--final', '--confirm'], reason: 'final voice'}, {quote: quoteWith(VP, dir)});
  assert.deepEqual(JSON.parse(a.quote!).args, ['voice', 'demo', '--final']);
  const b = await requestApproval(s, 'c', {kind: 'vp', argv: ['publish', 'demo', '--upload'], reason: 'upload'}, {quote: quoteWith(VP, dir)});
  assert.equal(b.quote, undefined);
});

test('two racing requests for one paid command file one approval', async () => {
  const {quoteWith} = await import('../src/approvals');
  const s = new MemoryDocStore(), dir = chan();
  process.env.FAKE_VP_SLEEP = '300';
  try {
    const [a, b] = await Promise.all([1, 2].map(() => requestApproval(s, 'c', {kind: 'vp', argv: ['voice', 'demo', '--final', '--confirm'], reason: 'r'}, {quote: quoteWith(VP, dir)})));
    assert.equal(a.id, b.id);
  } finally { delete process.env.FAKE_VP_SLEEP; }
  assert.equal((await listApprovals(s, 'c', 'pending')).length, 1);
});
