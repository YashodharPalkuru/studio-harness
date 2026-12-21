/**
 * The approvals inbox: what an agent asked for that only the owner may do (paid, outward, or a lesson for the
 * channel's memory). The agent files a request and stops; the owner approves or denies it with one command (or a
 * button later); an approved vp command runs as the owner, outside the agent-run guard, and its result is kept.
 */
import {classify, type Risk} from './policy';
import {newId, update, type DocStore, type Item} from './store';
import {runVp, type VpResult} from './vprun';

export type ApprovalKind = 'vp' | 'lesson';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'done' | 'failed';
export type Approval = {id: string; kind: ApprovalKind; status: ApprovalStatus; at: string; reason: string; risk: Risk | 'memory';
  argv?: string[]; lessonId?: string; run?: string; engine?: string; decidedAt?: string; note?: string; result?: {code: number | null; tail: string; ms: number}};

const pk = (channel: string) => `APPROVAL#${channel}`;
const of = (i: Item): Approval => { const {pk: _p, sk: _s, _v, ...rest} = i; return rest as unknown as Approval; };

export const requestApproval = async (s: DocStore, channel: string, a: {kind: ApprovalKind; reason: string; argv?: string[]; lessonId?: string; run?: string; engine?: string}): Promise<Approval> => {
  if (a.kind === 'vp' && !a.argv?.length) throw new Error('a vp approval needs the command');
  const risk = a.kind === 'vp' ? classify(a.argv!).risk : 'memory';
  if (a.kind === 'vp' && risk === 'owner') throw new Error(`vp ${a.argv![0]} is the owner's own setup: ask the owner in words instead`);
  // the same command already waiting: return that one, don't file it twice
  if (a.kind === 'vp') {
    const same = (await listApprovals(s, channel, 'pending')).find((x) => x.kind === 'vp' && JSON.stringify(x.argv) === JSON.stringify(a.argv));
    if (same) return same;
  }
  const ap: Approval = {id: newId(), kind: a.kind, status: 'pending', at: new Date().toISOString(), reason: a.reason, risk,
    ...(a.argv ? {argv: a.argv} : {}), ...(a.lessonId ? {lessonId: a.lessonId} : {}), ...(a.run ? {run: a.run} : {}), ...(a.engine ? {engine: a.engine} : {})};
  await s.put({pk: pk(channel), sk: ap.id, ...ap}, {ifVersion: 0});
  return ap;
};

export const listApprovals = async (s: DocStore, channel: string, status?: ApprovalStatus): Promise<Approval[]> =>
  (await s.query(pk(channel))).map(of).filter((a) => !status || a.status === status);

export const getApproval = async (s: DocStore, channel: string, id: string) => { const i = await s.get(pk(channel), id); return i && of(i); };

const decide = async (s: DocStore, channel: string, id: string, from: ApprovalStatus[], patch: Partial<Approval>) => {
  let bad: ApprovalStatus | undefined;
  const r = await update(s, pk(channel), id, (cur) => {
    if (!cur) return undefined;
    if (!from.includes(cur.status as ApprovalStatus)) { bad = cur.status as ApprovalStatus; return undefined; }
    return {...cur, ...patch, pk: pk(channel), sk: id};
  });
  if (!r) throw new Error(`no approval ${id}`);
  if (bad) throw new Error(`approval ${id} is already ${bad}`);
  return of(r);
};

export const denyApproval = (s: DocStore, channel: string, id: string, note?: string) =>
  decide(s, channel, id, ['pending'], {status: 'denied', decidedAt: new Date().toISOString(), ...(note ? {note} : {})});

/**
 * Approve. For a vp command, run it now as the owner and record the outcome; claiming it first (pending -> approved)
 * makes sure two clicks never run a paid command twice. For a lesson, onLesson activates it.
 */
export const approve = async (s: DocStore, channel: string, id: string, o: {vp: string[]; cwd: string; onLesson?: (lessonId: string) => Promise<void>}): Promise<Approval> => {
  const a = await decide(s, channel, id, ['pending'], {status: 'approved', decidedAt: new Date().toISOString()});
  if (a.kind === 'lesson') { await o.onLesson?.(a.lessonId!); return decide(s, channel, id, ['approved'], {status: 'done'}); }
  let r: VpResult;
  try { r = await runVp(a.argv!, {vp: o.vp, cwd: o.cwd, agentRun: false}); } catch (e) { r = {code: null, out: (e as Error).message, ms: 0}; }
  return decide(s, channel, id, ['approved'], {status: r.code === 0 ? 'done' : 'failed', result: {code: r.code, tail: r.out.slice(-4000), ms: r.ms}});
};
