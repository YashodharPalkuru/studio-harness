/**
 * Files that travel with a job between machines. A job queued on the Mac for a cloud worker carries a snapshot of
 * its video folders (inputs); the worker restores them, runs the command, and sends back every file the command
 * made or changed (outputs); `harness jobs fetch` puts those into the Mac's channel at the same paths.
 *
 * HARNESS_BLOBS: "s3://bucket/prefix" (HARNESS_S3_ENDPOINT for MinIO or other S3-compatible stores), or a folder.
 * Keys: <prefix>/<channel>/<job>/in/<path>, .../out/<path>, and one manifest per side (in.json, out.json). The job
 * record keeps only the manifest's key and totals, so a folder of thousands of frames stays far under DynamoDB's
 * 400 KB item limit. Files are streamed, never held whole in memory.
 */
import {copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';


export interface BlobSink {
  put(key: string, file: string): Promise<number>;
  get(key: string, dest: string): Promise<void>;
  putText(key: string, text: string): Promise<void>;
  getText(key: string): Promise<string>;
  list(prefix: string): Promise<string[]>;
}

export class FolderSink implements BlobSink {
  constructor(readonly dir: string) {}
  async put(key: string, file: string) { const p = join(this.dir, key); mkdirSync(dirname(p), {recursive: true}); copyFileSync(file, p); return statSync(p).size; }
  async get(key: string, dest: string) { mkdirSync(dirname(dest), {recursive: true}); copyFileSync(join(this.dir, key), dest); }
  async putText(key: string, text: string) { const p = join(this.dir, key); mkdirSync(dirname(p), {recursive: true}); writeFileSync(p, text); }
  async getText(key: string) { return readFileSync(join(this.dir, key), 'utf8'); }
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
    await pipeline(r.Body as Readable, createWriteStream(dest));
  }
  async putText(key: string, text: string) {
    const {m, c} = await this.s3();
    await c.send(new m.PutObjectCommand({Bucket: this.bucket, Key: this.k(key), Body: text, ContentType: 'application/json'}));
  }
  async getText(key: string) {
    const {m, c} = await this.s3();
    return (await c.send(new m.GetObjectCommand({Bucket: this.bucket, Key: this.k(key)}))).Body!.transformToString();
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

/** Never travels: engine state, dependencies, git, the harness's own folders, and anything that looks like a secret. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.harness', '.agents', '.ssh', '.aws']);
export const isSecret = (name: string) => /^\.env(\..*)?$/.test(name) || /^\.(npmrc|netrc|pypirc)$/.test(name) || /\.(pem|key|p12|pfx)$/i.test(name) || /^id_(rsa|ed25519|ecdsa)/.test(name);
const walk = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, {withFileTypes: true}).flatMap((d) => {
  if (SKIP_DIRS.has(d.name) || isSecret(d.name)) return [];
  const p = join(dir, d.name);
  return d.isDirectory() ? walk(p) : d.isFile() ? [p] : [];
}) : [];

const safeRel = (channel: string, rel: string) => {
  const p = resolve(channel, rel), r = relative(channel, p);
  if (!r || r.startsWith('..') || resolve(r) === r) throw new Error(`${rel}: not inside the channel`);
  return p;
};

export type Moved = {path: string; key: string; bytes: number};
/** What a job record keeps: the manifest's key and totals. The file list itself is in the manifest. */
export type Bundle = {manifest: string; files: number; bytes: number};
type Manifest = {files: Moved[]; dirs?: string[]};

const seal = async (sink: BlobSink, key: string, m: Manifest): Promise<Bundle> => {
  await sink.putText(key, JSON.stringify(m));
  return {manifest: key, files: m.files.length, bytes: m.files.reduce((a, f) => a + f.bytes, 0)};
};
export const readManifest = async (sink: BlobSink, b: Bundle): Promise<Manifest> => JSON.parse(await sink.getText(b.manifest));

/** Upload the given channel-relative folders and files as the job's inputs. */
export const snapshotInputs = async (sink: BlobSink, channel: string, chId: string, jobId: string, paths: string[]): Promise<Bundle> => {
  const files: Moved[] = [], dirs: string[] = [];
  for (const rel of paths) {
    const p = safeRel(channel, rel), isDir = existsSync(p) && statSync(p).isDirectory();
    if (isDir) dirs.push(relative(channel, p).split(sep).join('/'));
    for (const f of isDir ? walk(p) : existsSync(p) ? [p] : []) {
      const path = relative(channel, f).split(sep).join('/'), key = `${chId}/${jobId}/in/${path}`;
      files.push({path, key, bytes: await sink.put(key, f)});
    }
  }
  return seal(sink, `${chId}/${jobId}/in.json`, {files, dirs});
};

/**
 * Put a bundle into the channel at its paths. clean: first empty the folders the snapshot came from, so a file
 * deleted on the Mac but still in the worker's checkout does not come back (inputs on a cloud worker).
 */
export const restore = async (sink: BlobSink, channel: string, b: Bundle, o: {clean?: boolean} = {}) => {
  const m = await readManifest(sink, b);
  if (o.clean) for (const d of m.dirs ?? []) rmSync(safeRel(channel, d), {recursive: true, force: true});
  for (const f of m.files) await sink.get(f.key, safeRel(channel, f.path));
  return m.files.length;
};

/** Size and modification time of every file that could travel: taken before a run, compared after it. */
export const fileState = (channel: string): Map<string, string> =>
  new Map(walk(channel).map((f) => { const st = statSync(f); return [f, `${st.mtimeMs}:${st.size}`] as const; }));

/** Every file under the channel the command made or changed (against `before`), uploaded as the job's outputs. */
export const collectOutputs = async (sink: BlobSink, channel: string, chId: string, jobId: string, before: Map<string, string>, limitBytes = 4 * 1024 ** 3): Promise<Bundle> => {
  const files: Moved[] = [];
  let total = 0;
  for (const f of walk(channel)) {
    const st = statSync(f);
    if (before.get(f) === `${st.mtimeMs}:${st.size}`) continue;
    total += st.size;
    if (total > limitBytes) throw new Error(`outputs over ${limitBytes} bytes: stopped uploading`);
    const path = relative(channel, f).split(sep).join('/'), key = `${chId}/${jobId}/out/${path}`;
    files.push({path, key, bytes: await sink.put(key, f)});
  }
  return seal(sink, `${chId}/${jobId}/out.json`, {files});
};
