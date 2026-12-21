/**
 * Where the harness keeps state that must outlive a process and be shared by machines: approvals, jobs, memory.
 * Shaped like DynamoDB (partition key pk, sort key sk, version _v for optimistic locking), the same shape as
 * video-platform's store, so the two can share one table after a merge. Two adapters: local files (one machine,
 * tests) and DynamoDB (store-dynamo.ts, any machine).
 */
import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {channelInfo} from './channel';

export type Item = {pk: string; sk: string; _v: number; [k: string]: unknown};
export type ItemInput = {pk: string; sk: string; [k: string]: unknown};
export type PutOptions = {ifVersion?: number};
export type QueryOptions = {skPrefix?: string; limit?: number; reverse?: boolean};

export class ConditionFailed extends Error {
  readonly code = 'ConditionFailed';
  constructor(readonly pk: string, readonly sk: string, readonly expected: number, readonly actual: number) {
    super(`condition failed on ${pk} / ${sk}: expected version ${expected}, found ${actual || 'none'}`);
  }
}
export const isConditionFailed = (e: unknown): e is ConditionFailed => (e as {code?: string})?.code === 'ConditionFailed';

export interface DocStore {
  /** Create or replace; ifVersion 0 = must not exist. Returns the item with its new _v. */
  put(item: ItemInput, opts?: PutOptions): Promise<Item>;
  get(pk: string, sk: string): Promise<Item | undefined>;
  query(pk: string, opts?: QueryOptions): Promise<Item[]>;
  delete(pk: string, sk: string): Promise<boolean>;
}

/** Read, change, write back; retried when another writer got there first. */
export const update = async (s: DocStore, pk: string, sk: string, f: (cur: Item | undefined) => ItemInput | undefined, tries = 5): Promise<Item | undefined> => {
  for (let i = 0; ; i++) {
    const cur = await s.get(pk, sk), next = f(cur);
    if (!next) return cur;
    try { return await s.put(next, {ifVersion: cur?._v ?? 0}); } catch (e) { if (!isConditionFailed(e) || i >= tries) throw e; }
  }
};

const enc = (s: string) => encodeURIComponent(s).replace(/\./g, '%2E');

/** One JSON file per item: <dir>/<pk>/<sk>.json. A lock file per item makes the version check atomic on one machine. */
export class LocalDocStore implements DocStore {
  constructor(readonly dir: string) { mkdirSync(dir, {recursive: true}); }
  private path(pk: string, sk: string) { return join(this.dir, enc(pk), `${enc(sk)}.json`); }
  private read(p: string): Item | undefined { try { return JSON.parse(readFileSync(p, 'utf8')) as Item; } catch { return undefined; } }
  private locked<T>(p: string, f: () => T): T {
    mkdirSync(join(p, '..'), {recursive: true});
    const lock = `${p}.lock`;
    for (let i = 0; ; i++) {
      try { closeSync(openSync(lock, 'wx')); break; } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (i > 200) rmSync(lock, {force: true}); // a writer died holding it (> ~2 s)
        const t = Date.now() + 10; while (Date.now() < t) { /* brief spin: writes take microseconds */ }
      }
    }
    try { return f(); } finally { rmSync(lock, {force: true}); }
  }
  async put(item: ItemInput, opts: PutOptions = {}): Promise<Item> {
    const p = this.path(item.pk, item.sk);
    return this.locked(p, () => {
      const cur = this.read(p), v = cur?._v ?? 0;
      if (opts.ifVersion !== undefined && opts.ifVersion !== v) throw new ConditionFailed(item.pk, item.sk, opts.ifVersion, v);
      const next = {...item, _v: v + 1} as Item;
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(next)); renameSync(tmp, p);
      return next;
    });
  }
  async get(pk: string, sk: string) { return this.read(this.path(pk, sk)); }
  async query(pk: string, o: QueryOptions = {}) {
    const d = join(this.dir, enc(pk));
    if (!existsSync(d)) return [];
    let xs = readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => this.read(join(d, f))).filter((x): x is Item => !!x)
      .filter((x) => !o.skPrefix || x.sk.startsWith(o.skPrefix)).sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
    if (o.reverse) xs = xs.reverse();
    return o.limit ? xs.slice(0, o.limit) : xs;
  }
  async delete(pk: string, sk: string) { const p = this.path(pk, sk); if (!existsSync(p)) return false; rmSync(p); return true; }
}

/** In memory, for tests. */
export class MemoryDocStore implements DocStore {
  private m = new Map<string, Item>();
  async put(item: ItemInput, opts: PutOptions = {}) {
    const k = `${item.pk}\u0000${item.sk}`, v = this.m.get(k)?._v ?? 0;
    if (opts.ifVersion !== undefined && opts.ifVersion !== v) throw new ConditionFailed(item.pk, item.sk, opts.ifVersion, v);
    const next = structuredClone({...item, _v: v + 1}) as Item; this.m.set(k, next); return structuredClone(next);
  }
  async get(pk: string, sk: string) { const x = this.m.get(`${pk}\u0000${sk}`); return x && structuredClone(x); }
  async query(pk: string, o: QueryOptions = {}) {
    let xs = [...this.m.values()].filter((x) => x.pk === pk && (!o.skPrefix || x.sk.startsWith(o.skPrefix))).sort((a, b) => (a.sk < b.sk ? -1 : 1));
    if (o.reverse) xs = xs.reverse();
    return structuredClone(o.limit ? xs.slice(0, o.limit) : xs);
  }
  async delete(pk: string, sk: string) { return this.m.delete(`${pk}\u0000${sk}`); }
}

/** HARNESS_STORE: "dynamo:<table>[@region]" for the shared store, else a folder (default <channel>/.harness/store). */
export const openStore = async (channel: string, spec = process.env.HARNESS_STORE): Promise<DocStore> => {
  if (isShared(spec)) {
    if (!channelInfo(channel).handle) throw new Error(`${channel}: a shared store needs the channel's handle in channel.yaml, so channels never share keys`);
    const [table, region] = spec!.slice(7).split('@');
    const {DynamoDocStore} = await import('./store-dynamo');
    return new DynamoDocStore(table, {region, endpoint: process.env.HARNESS_DYNAMO_ENDPOINT});
  }
  return new LocalDocStore(resolve(spec || join(channel, '.harness', 'store')));
};
export const isShared = (spec = process.env.HARNESS_STORE) => !!spec?.startsWith('dynamo:');
/** HARNESS_STORE made safe to hand to a process that runs in another folder. */
export const absoluteStoreSpec = (spec = process.env.HARNESS_STORE) => (!spec || isShared(spec) ? spec : resolve(spec));

/** Sortable, unique ids: time first, so sk order is creation order. */
export const newId = () => `${Date.now().toString(36).padStart(9, '0')}${Math.random().toString(36).slice(2, 7)}`;
