/**
 * Files that travel with a job between machines. A job queued on the Mac for a cloud worker carries a snapshot of
 * its video folder (inputs); the worker restores it, runs the command, and sends back every file the command
 * made or changed (outputs); `harness jobs fetch` puts those into the Mac's channel at the same paths.
 *
 * HARNESS_BLOBS: "s3://bucket/prefix" (HARNESS_S3_ENDPOINT for MinIO or other S3-compatible stores), or a folder.
 * Keys: <prefix>/<channel>/<job>/in/<path> and .../out/<path>.
 */
import {createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';

export interface BlobSink {
  put(key: string, file: string): Promise<number>;
  get(key: string, dest: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export class FolderSink implements BlobSink {
  constructor(readonly dir: string) {}
  async put(key: string, file: string) { const p = join(this.dir, key); mkdirSync(dirname(p), {recursive: true}); const b = readFileSync(file); writeFileSync(p, b); return b.length; }
  async get(key: string, dest: string) { mkdirSync(dirname(dest), {recursive: true}); writeFileSync(dest, readFileSync(join(this.dir, key))); }
  async list(prefix: string) { const root = join(this.dir, prefix); return existsSync(root) ? walk(root).map((f) => `${prefix}${prefix.endsWith('/') ? '' : '/'}${relative(root, f).split(sep).join('/')}`) : []; }
}

export class S3Sink implements BlobSink {
  private client?: import('@aws-sdk/client-s3').S3Client;
  constructor(readonly bucket: string, readonly prefix: string, readonly o: {endpoint?: string; region?: string; credentials?: {accessKeyId: string; secretAccessKey: string}} = {}) {}
  private async s3() {
    const m = await import('@aws-sdk/client-s3');
    this.client ??= new m.S3Client({requestChecksumCalculation: 'WHEN_REQUIRED', region: this.o.region || process.env.AWS_REGION || 'ap-south-1', ...(this.o.endpoint ? {endpoint: this.o.endpoint, forcePathStyle: true} : {}), ...(this.o.credentials ? {credentials: this.o.credentials} : {})});
    return {m, c: this.client};
  }
  private k(key: string) { return this.prefix ? `${this.prefix.replace(/\/+$/, '')}/${key}` : key; }
  async put(key: string, file: string) {
    const {m, c} = await this.s3(), size = statSync(file).size;
    await c.send(new m.PutObjectCommand({Bucket: this.bucket, Key: this.k(key), Body: createReadStream(file), ContentLength: size}));
    return size;
  }
  async get(key: string, dest: string) {
    const {m, c} = await this.s3();
    const r = await c.send(new m.GetObjectCommand({Bucket: this.bucket, Key: this.k(key)}));
    mkdirSync(dirname(dest), {recursive: true});
    writeFileSync(dest, await r.Body!.transformToByteArray());
  }
  async list(prefix: string) {
    const {m, c} = await this.s3(), out: string[] = [], strip = this.k('');
    let token: string | undefined;
    do {
      const r = await c.send(new m.ListObjectsV2Command({Bucket: this.bucket, Prefix: this.k(prefix), ContinuationToken: token}));
      for (const o of r.Contents ?? []) if (o.Key) out.push(o.Key.slice(strip.length));
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out;
  }
}

export const openSink = (spec = process.env.HARNESS_BLOBS): BlobSink | undefined => {
  if (!spec) return undefined;
  const m = /^s3:\/\/([^/]+)\/?(.*)$/.exec(spec);
  return m ? new S3Sink(m[1], m[2], {endpoint: process.env.HARNESS_S3_ENDPOINT}) : new FolderSink(resolve(spec));
};

/** Never travels: engine state, dependencies, git, the harness's own folders, secrets. */
const SKIP = new Set(['.git', 'node_modules', '.harness', '.agents', '.env']);
const walk = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, {withFileTypes: true}).flatMap((d) => {
  if (SKIP.has(d.name)) return [];
  const p = join(dir, d.name);
  return d.isDirectory() ? walk(p) : d.isFile() ? [p] : [];
}) : [];

const safeRel = (channel: string, rel: string) => {
  const p = resolve(channel, rel), r = relative(channel, p);
  if (!r || r.startsWith('..') || resolve(r) === r) throw new Error(`${rel}: not inside the channel`);
  return p;
};

export type Moved = {path: string; key: string; bytes: number};

/** Upload the given channel-relative files and folders as the job's inputs. */
export const snapshotInputs = async (sink: BlobSink, channel: string, chId: string, jobId: string, paths: string[]): Promise<Moved[]> => {
  const out: Moved[] = [];
  for (const rel of paths) {
    const p = safeRel(channel, rel);
    for (const f of existsSync(p) && statSync(p).isDirectory() ? walk(p) : existsSync(p) ? [p] : []) {
      const path = relative(channel, f).split(sep).join('/'), key = `${chId}/${jobId}/in/${path}`;
      out.push({path, key, bytes: await sink.put(key, f)});
    }
  }
  return out;
};

/** Put a job's inputs (or outputs) into the channel at their paths. */
export const restore = async (sink: BlobSink, channel: string, files: Moved[]) => {
  for (const f of files) await sink.get(f.key, safeRel(channel, f.path));
};

/** Size and modification time of every file that could travel: taken before a run, compared after it. */
export const fileState = (channel: string): Map<string, string> =>
  new Map(walk(channel).map((f) => { const st = statSync(f); return [f, `${st.mtimeMs}:${st.size}`] as const; }));

/** Every file under the channel the command made or changed (against `before`), uploaded as the job's outputs. */
export const collectOutputs = async (sink: BlobSink, channel: string, chId: string, jobId: string, before: Map<string, string>, limitBytes = 4 * 1024 ** 3): Promise<Moved[]> => {
  const out: Moved[] = [];
  let total = 0;
  for (const f of walk(channel)) {
    const st = statSync(f);
    if (before.get(f) === `${st.mtimeMs}:${st.size}`) continue;
    total += st.size;
    if (total > limitBytes) throw new Error(`outputs over ${limitBytes} bytes: stopped uploading`);
    const path = relative(channel, f).split(sep).join('/'), key = `${chId}/${jobId}/out/${path}`;
    out.push({path, key, bytes: await sink.put(key, f)});
  }
  return out;
};
