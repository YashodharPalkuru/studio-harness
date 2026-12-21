/**
 * Durable jobs: long vp commands (renders, painting, sheets) that must survive a crash, a sleeping laptop or a
 * restart, and can run on any machine that shares the store.
 *
 * A job is a store item. A worker claims the oldest runnable job with a conditional write (only one worker wins),
 * holds a lease it renews while the command runs, and writes the result. A job whose lease ran out (its worker died)
 * is runnable again. Failures retry with backoff up to maxAttempts. The same command for the same channel is one
 * job while it is queued or running (idempotency key), so an agent asking twice does not render twice.
 */
import {createHash} from 'node:crypto';
import {hostname} from 'node:os';
import {classify} from './policy';
import {newId, update, type DocStore, type Item} from './store';
import {runVp} from './vprun';
import type {Bundle} from './blobs';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type Job = {id: string; key: string; argv: string[]; status: JobStatus; at: string; by?: string; run?: string;
  attempts: number; maxAttempts: number; notBefore?: string; lease?: {holder: string; until: string};
  startedAt?: string; endedAt?: string; machine?: string; code?: number | null; tail?: string; ms?: number; error?: string; where?: 'any' | 'mac' | 'cloud';
  /** The command is stopped after this long and the attempt counts as failed (default JOB_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Files sent with the job (blobs.ts): restored before the run on another machine. */
  inputs?: Bundle;
  /** Files the run made or changed, sent back (harness jobs fetch). */
  outputs?: Bundle};
export const JOB_TIMEOUT_MS = 3 * 3600_000;

const pk = (channel: string) => `JOB#${channel}`;
const of = (i: Item): Job => { const {pk: _p, sk: _s, _v, ...rest} = i; return rest as unknown as Job; };
export const jobKey = (argv: string[]) => createHash('sha256').update(JSON.stringify(argv)).digest('hex').slice(0, 16);
export const LEASE_MS = 2 * 60_000;
export const RETRY_BASE_MS = 30_000;
const retryBase = () => Number(process.env.HARNESS_RETRY_BASE_MS) || RETRY_BASE_MS;

/** Queue a long command. Refuses anything the policy does not call long, read or write: jobs never spend or publish. */
export const enqueue = async (s: DocStore, channel: string, argv: string[], o: {by?: string; run?: string; maxAttempts?: number; where?: Job['where']; timeoutMs?: number;
    /** Runs with the new job's id before it is queued (to upload its inputs), so no worker sees it half-made. */
    prepare?: (id: string) => Promise<Partial<Job>>} = {}): Promise<{job: Job; existing: boolean}> => {
  const d = classify(argv);
  if (!['long', 'read', 'write'].includes(d.risk)) throw new Error(`vp ${argv.join(' ')} is ${d.risk}: ${d.why}. File an approval instead.`);
  const key = jobKey(argv);
  const live = (await listJobs(s, channel)).find((j) => j.key === key && (j.status === 'queued' || j.status === 'running'));
  if (live) {
    if ((live.where ?? 'any') !== (o.where ?? 'any')) throw new Error(`the same command is already queued as job ${live.id} for ${live.where ?? 'any'} machine; cancel it first to run it on ${o.where ?? 'any'}`);
    return {job: live, existing: true};
  }
  const id = newId();
  const job: Job = {id, key, argv, status: 'queued', at: new Date().toISOString(), attempts: 0, maxAttempts: o.maxAttempts ?? 2,
    ...(o.by ? {by: o.by} : {}), ...(o.run ? {run: o.run} : {}), where: o.where ?? 'any', timeoutMs: o.timeoutMs ?? JOB_TIMEOUT_MS, ...(o.prepare ? await o.prepare(id) : {})};
  await s.put({pk: pk(channel), sk: job.id, ...job}, {ifVersion: 0});
  return {job, existing: false};
};

export const listJobs = async (s: DocStore, channel: string, status?: JobStatus) =>
  (await s.query(pk(channel))).map(of).filter((j) => !status || j.status === status);
export const getJob = async (s: DocStore, channel: string, id: string) => { const i = await s.get(pk(channel), id); return i && of(i); };

export const cancelJob = async (s: DocStore, channel: string, id: string) => {
  const r = await update(s, pk(channel), id, (cur) => (cur && (cur.status === 'queued' || cur.status === 'running') ? {...cur, pk: pk(channel), sk: id, status: 'cancelled', endedAt: new Date().toISOString()} : undefined));
  return r && of(r);
};

/**
 * Which jobs a worker takes. Cloud jobs go only to workers started with machine 'cloud': their checkout is fresh, so
 * restoring a job's snapshot there can never overwrite newer local edits. An 'any' worker (the default) is local.
 */
export const fits = (where: Job['where'], machine: 'mac' | 'cloud' | 'any') =>
  where === 'cloud' ? machine === 'cloud' : where === 'mac' ? machine !== 'cloud' : true;
const runnable = (j: Job, now: number, machine: 'mac' | 'cloud' | 'any') =>
  fits(j.where ?? 'any', machine)
    ? (j.status === 'queued' && (!j.notBefore || Date.parse(j.notBefore) <= now)) || (j.status === 'running' && !!j.lease && Date.parse(j.lease.until) < now)
    : false;

/** Claim the oldest runnable job for this holder, or nothing. Only one of several racing workers gets each job. */
export const claim = async (s: DocStore, channel: string, holder: string, machine: 'mac' | 'cloud' | 'any' = 'any', now = Date.now()): Promise<Job | undefined> => {
  for (const j of await listJobs(s, channel)) {
    if (!runnable(j, now, machine)) continue;
    const cur = await s.get(pk(channel), j.id);
    if (!cur || !runnable(of(cur), now, machine)) continue;
    const c = of(cur);
    if (c.attempts >= c.maxAttempts) { // its last worker died on the last attempt
      await s.put({...cur, status: 'failed', error: 'worker lost on the last attempt', endedAt: new Date(now).toISOString(), lease: undefined}, {ifVersion: cur._v}).catch(() => undefined);
      continue;
    }
    try {
      const next = await s.put({...cur, status: 'running', attempts: c.attempts + 1, lease: {holder, until: new Date(now + LEASE_MS).toISOString()},
        startedAt: new Date(now).toISOString(), machine: hostname()}, {ifVersion: cur._v});
      return of(next);
    } catch { /* another worker won it: try the next job */ }
  }
  return undefined;
};

/** Renew the lease while the command runs. Returns false if the job was cancelled or taken over. */
export const renew = async (s: DocStore, channel: string, id: string, holder: string) => {
  const r = await update(s, pk(channel), id, (cur) => (cur && cur.status === 'running' && (cur.lease as Job['lease'])?.holder === holder
    ? {...cur, pk: pk(channel), sk: id, lease: {holder, until: new Date(Date.now() + LEASE_MS).toISOString()}} : undefined));
  return !!r && r.status === 'running' && (r.lease as Job['lease'])?.holder === holder;
};

/** Record a run's result. Returns undefined when the job was cancelled or taken over meanwhile: the result is dropped. */
export const finish = async (s: DocStore, channel: string, id: string, holder: string, r: {code: number | null; tail: string; ms: number; extra?: Partial<Job>}): Promise<Job | undefined> => {
  let mine = false;
  const out = await update(s, pk(channel), id, (cur) => {
    if (!cur || cur.status !== 'running' || (cur.lease as Job['lease'])?.holder !== holder) return undefined;
    mine = true;
    const ok = r.code === 0, again = !ok && (cur.attempts as number) < (cur.maxAttempts as number);
    return {...cur, ...r.extra, pk: pk(channel), sk: id, lease: undefined, code: r.code, tail: r.tail, ms: r.ms, endedAt: new Date().toISOString(),
      status: ok ? 'done' : again ? 'queued' : 'failed',
      ...(again ? {notBefore: new Date(Date.now() + retryBase() * 2 ** ((cur.attempts as number) - 1)).toISOString()} : {})};
  });
  return mine && out ? of(out) : undefined;
};

/** Milliseconds until the next queued job this machine may run comes off its retry delay, or undefined if none. */
export const nextRetryIn = async (s: DocStore, channel: string, machine: 'mac' | 'cloud' | 'any', now = Date.now()) => {
  const due = (await listJobs(s, channel)).filter((j) => j.status === 'queued' && j.notBefore && fits(j.where ?? 'any', machine)).map((j) => Date.parse(j.notBefore!) - now);
  return due.length ? Math.max(0, Math.min(...due)) : undefined;
};

/** Run jobs until none are left (once) or forever. vp runs as an agent run: a job never spends or publishes. */
export type WorkHooks = {
  /** Before the command: restore the job's inputs. A throw fails the attempt. */
  before?: (j: Job) => Promise<void>;
  /** After it: send back outputs; what it returns is saved on the job. */
  after?: (j: Job) => Promise<Partial<Job>>;
};
export const work = async (s: DocStore, channel: string, o: {vp: string[]; cwd: string; holder?: string; once?: boolean; machine?: 'mac' | 'cloud' | 'any'; idleMs?: number; maxWaitMs?: number; log?: (m: string) => void; stop?: AbortSignal} & WorkHooks) => {
  const holder = o.holder ?? `${hostname()}#${process.pid}`, log = o.log ?? (() => undefined);
  let ran = 0;
  const idle = () => new Promise((r) => setTimeout(r, o.idleMs ?? 5000));
  while (!o.stop?.aborted) {
    let j: Job | undefined;
    try { j = await claim(s, channel, holder, o.machine ?? 'any'); }
    catch (e) { log(`store error while claiming: ${(e as Error).message}; trying again`); if (o.once) throw e; await idle(); continue; }
    if (!j) {
      if (!o.once) { await idle(); continue; }
      // once = drain the queue: a failed attempt waiting out its retry delay is still this worker's to run
      const wait = await nextRetryIn(s, channel, o.machine ?? 'any').catch(() => undefined);
      if (wait === undefined || wait > (o.maxWaitMs ?? 10 * 60_000)) break;
      log(`a retry is due in ${Math.ceil(wait / 1000)} s; waiting`);
      await new Promise((r) => setTimeout(r, wait + 50));
      continue;
    }
    log(`job ${j.id} attempt ${j.attempts}: vp ${j.argv.join(' ')}`);
    const ac = new AbortController();
    const beat = setInterval(async () => { if (!(await renew(s, channel, j.id, holder).catch(() => true))) ac.abort(); }, LEASE_MS / 4);
    const started = Date.now();
    let r: {code: number | null; out: string; ms: number}, extra: Partial<Job> = {};
    try {
      await o.before?.(j);
      r = await runVp(j.argv, {vp: o.vp, cwd: o.cwd, agentRun: true, signal: ac.signal, timeoutMs: j.timeoutMs ?? JOB_TIMEOUT_MS});
      if (r.code === 0 && o.after) extra = await o.after(j);
    } catch (e) { r = {code: null, out: `harness: ${(e as Error).message}`, ms: Date.now() - started}; }
    clearInterval(beat);
    let after: Job | undefined;
    for (let i = 0; ; i++) { // the result matters: retry a store blip; after that the lease runs out and the job reruns
      try { after = await finish(s, channel, j.id, holder, {code: r.code, tail: r.out.slice(-4000), ms: r.ms, extra}); break; }
      catch (e) { log(`store error while saving job ${j.id}: ${(e as Error).message}`); if (i >= 4) break; await idle(); }
    }
    log(`job ${j.id} ${after ? after.status : 'dropped (cancelled or taken over)'} in ${(r.ms / 1000).toFixed(1)} s`);
    ran++;
  }
  return ran;
};
