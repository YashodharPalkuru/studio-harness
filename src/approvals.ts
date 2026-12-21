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
  argv?: string[]; lessonId?: string; run?: string; engine?: string; decidedAt?: string; note?: string;
  /** What the command says it will cost, from a dry run without --confirm, captured when the request is filed. */
  quote?: string; result?: {code: number | null; tail: string; ms: number}};

const pk = (channel: string) => `APPROVAL#${channel}`;
const of = (i: Item): Approval => { const {pk: _p, sk: _s, _v, ...rest} = i; return rest as unknown as Approval; };

/**
 * The command without --confirm: vp's contract is that spending happens only with --confirm, so this prints the
 * estimate and spends nothing. It runs outside the agent guard because the guard also refuses --final.
 */
/** Commands whose run without --confirm is checked to spend nothing (video-platform cli/voice.ts: "Dry run: nothing generated"). */
export const QUOTABLE = new Set(['voice']);
const OUTWARD_FLAGS = ['--upload'];
export const dryRunArgv = (argv: string[]) => {
  const confirm = (x: string) => x === '--confirm' || x.startsWith('--confirm=');
  if (!QUOTABLE.has(argv[0]) || !argv.some(confirm) || argv.some((x) => OUTWARD_FLAGS.some((f) => x === f || x.startsWith(`${f}=`)))) return undefined;
  return argv.filter((x) => !confirm(x));
};
export const quoteWith = (vp: string[], cwd: string) => async (argv: string[]): Promise<string | undefined> => {
  const dry = dryRunArgv(argv);
  if (!dry) return undefined;
  const r = await runVp(dry, {vp, cwd, agentRun: false, timeoutMs: 120_000}).catch(() => undefined);
  return r ? r.out.trim().slice(-1500) : undefined;
};

export const requestApproval = async (s: DocStore, channel: string, a: {kind: ApprovalKind; reason: string; argv?: string[]; lessonId?: string; run?: string; engine?: string},
  o: {quote?: (argv: string[]) => Promise<string | undefined>} = {}): Promise<Approval> => {
  if (a.kind === 'vp' && !a.argv?.length) throw new Error('a vp approval needs the command');
  const risk = a.kind === 'vp' ? classify(a.argv!).risk : 'memory';
  if (a.kind === 'vp' && risk === 'owner') throw new Error(`vp ${a.argv![0]} is the owner's own setup: ask the owner in words instead`);
  // the same command or lesson already waiting: return that one, don't file it twice
  const same = (await listApprovals(s, channel, 'pending')).find((x) => x.kind === a.kind &&
    (a.kind === 'vp' ? JSON.stringify(x.argv) === JSON.stringify(a.argv) : x.lessonId === a.lessonId));
  if (same) return same;
  const ap: Approval = {id: newId(), kind: a.kind, status: 'pending', at: new Date().toISOString(), reason: a.reason, risk,
    ...(a.argv ? {argv: a.argv} : {}), ...(a.lessonId ? {lessonId: a.lessonId} : {}), ...(a.run ? {run: a.run} : {}), ...(a.engine ? {engine: a.engine} : {})};
  await s.put({pk: pk(channel), sk: ap.id, ...ap}, {ifVersion: 0}); // filed before the slow quote, so a retry finds it
  // two requests that raced past the check above: keep the older one, drop ours
  if (a.kind === 'vp') {
    const twins = (await listApprovals(s, channel, 'pending')).filter((x) => x.kind === 'vp' && JSON.stringify(x.argv) === JSON.stringify(a.argv));
    if (twins.length > 1 && twins[0].id !== ap.id) { await s.delete(pk(channel), ap.id); return twins[0]; }
  }
  const quote = a.kind === 'vp' && o.quote && dryRunArgv(a.argv!) ? await o.quote(a.argv!).catch(() => undefined) : undefined;
  if (quote) {
    await update(s, pk(channel), ap.id, (cur) => (cur && cur.status === 'pending' ? {...cur, pk: pk(channel), sk: ap.id, quote} : undefined));
    ap.quote = quote;
  }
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

/** An approval still 'approved' after this long lost its run (the process died): the owner may deny or retry it. */
export const STALE_MS = 3 * 3600_000;

/** Deny a waiting approval, or close one whose run failed or was lost. onLesson retires a denied lesson. */
export const denyApproval = async (s: DocStore, channel: string, id: string, note?: string, onLesson?: (lessonId: string) => Promise<void>) => {
  const cur = await getApproval(s, channel, id);
  const from: ApprovalStatus[] = ['pending', 'failed', ...(cur?.status === 'approved' && Date.now() - Date.parse(cur.decidedAt ?? cur.at) > STALE_MS ? ['approved' as const] : [])];
  const a = await decide(s, channel, id, from, {status: 'denied', decidedAt: new Date().toISOString(), ...(note ? {note} : {})});
  if (a.kind === 'lesson' && a.lessonId) await onLesson?.(a.lessonId);
  return a;
};

/**
 * Approve. For a vp command, run it now as the owner and record the outcome; claiming it first (pending -> approved)
 * makes sure two clicks never run a paid command twice. For a lesson, onLesson activates it.
 */
export const approve = async (s: DocStore, channel: string, id: string, o: {vp: string[]; cwd: string; onLesson?: (lessonId: string) => Promise<void>; again?: boolean; timeoutMs?: number}): Promise<Approval> => {
  const a = await decide(s, channel, id, o.again ? ['failed'] : ['pending'], {status: 'approved', decidedAt: new Date().toISOString()});
  if (a.kind === 'lesson') {
    try { await o.onLesson?.(a.lessonId!); } catch (e) { return decide(s, channel, id, ['approved'], {status: 'failed', note: (e as Error).message}); }
    return decide(s, channel, id, ['approved'], {status: 'done'});
  }
  let r: VpResult;
  try { r = await runVp(a.argv!, {vp: o.vp, cwd: o.cwd, agentRun: false, timeoutMs: o.timeoutMs ?? 2 * 3600_000}); } catch (e) { r = {code: null, out: (e as Error).message, ms: 0}; }
  return decide(s, channel, id, ['approved'], {status: r.code === 0 ? 'done' : 'failed', result: {code: r.code, tail: r.out.slice(-4000), ms: r.ms}});
};
