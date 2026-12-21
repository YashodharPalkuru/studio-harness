/**
 * The eval suite: the same step on the same topics, on every engine, scored the same way, kept in the store so the
 * scoreboard can compare engines, models and platform versions over time, and a drop can stop a change.
 *
 * suite.json:
 *   {"name": "shots-basic", "step": "shots", "engines": ["claude", "codex"], "models": {"claude": "sonnet"},
 *    "topics": [{"slug": "jet-blades", "from": "jet-blades"}],       // copied from this video before each run
 *    "keep": ["brief.md", "facts.md", "story.md"],                     // files copied (the step's inputs)
 *    "scorer": {"vp": ["helper", "critic", "{slug}", "Score shots.json 0-10 ... end with SCORE: n"], "pattern": "SCORE:\\s*(\\d+(?:\\.\\d+)?)"},
 *    "dropLimit": 1.0}                                                 // a mean this much below the last run fails
 * Each run copies the topic into a fresh video folder bench-<suite>-<slug>-<engine>, so runs never touch real videos.
 */
import {cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';
import {channelInfo} from './channel';
import {ENGINES, type EngineId} from './engines';
import {runStep, type StepRun} from './runner';
import {STEPS, type StepId} from './steps';
import {newId, type DocStore, type Item} from './store';
import {runVp} from './vprun';

export const Suite = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  step: z.string().refine((s) => s in STEPS, 'a harness step'),
  engines: z.array(z.enum(ENGINES as [EngineId, ...EngineId[]])).min(1),
  models: z.record(z.string(), z.string()).default({}),
  topics: z.array(z.object({slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), from: z.string().optional()})).min(1),
  keep: z.array(z.string()).default(['brief.md']),
  scorer: z.object({vp: z.array(z.string()).min(1), pattern: z.string().default('SCORE:\\s*(\\d+(?:\\.\\d+)?)')}),
  dropLimit: z.number().nonnegative().default(1),
});
export type Suite = z.infer<typeof Suite>;

export type Score = {id: string; suite: string; step: string; engine: EngineId; model?: string; slug: string; at: string; ok: boolean;
  score?: number; usd?: number; ms: number; tokens: number; run: string; platform?: string; note?: string};

const pk = (channel: string) => `SCORE#${channel}`;
const of = (i: Item): Score => { const {pk: _p, sk: _s, _v, ...rest} = i; return rest as unknown as Score; };

export const parseScore = (text: string, pattern: string): number | undefined => {
  const all = [...text.matchAll(new RegExp(pattern, 'gi'))];
  const m = all.at(-1); // the last one: a critic may quote the format first
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Which platform the scores came from: vp's package version + a hash of its skills, so a skill edit shows. */
export const platformVersion = (vp: string[]): string | undefined => {
  const cli = vp.find((a) => a.endsWith('vp.mjs'));
  if (!cli) return undefined;
  const root = join(cli, '..', '..');
  try {
    const v = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {version?: string}).version ?? '?';
    const h = createHash('sha256');
    const skills = join(root, 'skills');
    const walk = (d: string) => { if (!existsSync(d)) return; for (const f of readdirSync(d, {withFileTypes: true}).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name.endsWith('.md')) h.update(f.name).update(readFileSync(p)); } };
    walk(skills);
    return `${v}+${h.digest('hex').slice(0, 8)}`;
  } catch { return undefined; }
};

export type BenchOptions = {store: DocStore; channel: string; vp: string[]; suite: Suite; log?: (m: string) => void;
  run?: (o: Parameters<typeof runStep>[0]) => Promise<StepRun>};

export const runBench = async (o: BenchOptions): Promise<Score[]> => {
  const ch = channelInfo(o.channel), log = o.log ?? (() => undefined), out: Score[] = [];
  const platform = platformVersion(o.vp), run = o.run ?? runStep;
  for (const t of o.suite.topics) for (const engine of o.suite.engines) {
    const slug = `bench-${o.suite.name}-${t.slug}-${engine}`, dir = join(ch.videos, slug), src = join(ch.videos, t.from ?? t.slug);
    rmSync(dir, {recursive: true, force: true}); mkdirSync(dir, {recursive: true});
    for (const f of o.suite.keep) if (existsSync(join(src, f))) cpSync(join(src, f), join(dir, f), {recursive: true});
    log(`${engine} ${o.suite.step} ${t.slug}…`);
    const r = await run({engine, step: o.suite.step as StepId, slug, channel: o.channel, model: o.suite.models[engine], vp: o.vp.join(' ')});
    let score: number | undefined, note: string | undefined;
    if (r.ok) {
      const sr = await runVp(o.suite.scorer.vp.map((a) => a.replaceAll('{slug}', slug)), {vp: o.vp, cwd: o.channel, agentRun: true, timeoutMs: 20 * 60_000});
      score = sr.code === 0 ? parseScore(sr.out, o.suite.scorer.pattern) : undefined;
      if (score === undefined) note = `scorer gave no score (exit ${sr.code}): ${sr.out.trim().slice(-300)}`;
    } else note = r.usage.error ?? `engine exit ${r.code}`;
    const s: Score = {id: newId(), suite: o.suite.name, step: o.suite.step, engine, ...(r.model ? {model: r.model} : {}), slug: t.slug, at: new Date().toISOString(),
      ok: r.ok, ...(score !== undefined ? {score} : {}), ...(r.usd !== undefined ? {usd: r.usd} : {}), ms: r.ms, tokens: r.usage.input + r.usage.output, run: r.run,
      ...(platform ? {platform} : {}), ...(note ? {note} : {})};
    await o.store.put({pk: pk(ch.id), sk: `${o.suite.name}#${s.id}`, ...s}, {ifVersion: 0});
    log(`  ${r.ok ? 'ok' : 'failed'}${score !== undefined ? `, score ${score}` : ''}${note ? ` (${note.slice(0, 120)})` : ''}`);
    out.push(s);
  }
  return out;
};

export const listScores = async (s: DocStore, channel: string, suite?: string) =>
  (await s.query(pk(channel), suite ? {skPrefix: `${suite}#`} : {})).map(of);

export type Row = {suite: string; engine: string; model: string; platform: string; n: number; ok: number; mean?: number; min?: number; usd?: number; sec: number; last: string};

/** One row per suite x engine x model x platform version, newest batch last within each. */
export const scoreboard = (scores: Score[]): Row[] => {
  const g = new Map<string, Score[]>();
  for (const s of scores) { const k = [s.suite, s.engine, s.model ?? '', s.platform ?? ''].join('\u0000'); g.set(k, [...(g.get(k) ?? []), s]); }
  return [...g.entries()].map(([k, xs]) => {
    const [suite, engine, model, platform] = k.split('\u0000');
    const sc = xs.map((x) => x.score).filter((x): x is number => x !== undefined), usd = xs.map((x) => x.usd).filter((x): x is number => x !== undefined);
    return {suite, engine, model, platform, n: xs.length, ok: xs.filter((x) => x.ok).length,
      ...(sc.length ? {mean: sc.reduce((a, b) => a + b, 0) / sc.length, min: Math.min(...sc)} : {}),
      ...(usd.length ? {usd: usd.reduce((a, b) => a + b, 0) / usd.length} : {}),
      sec: xs.reduce((a, x) => a + x.ms, 0) / xs.length / 1000, last: xs.map((x) => x.at).sort().at(-1)!};
  }).sort((a, b) => (a.suite + a.engine + a.last < b.suite + b.engine + b.last ? -1 : 1));
};

/**
 * The regression gate: for each engine, this batch's mean against the previous batch of the same suite and engine.
 * A failed run counts as 0, so an engine that stops working fails the gate too.
 */
export const gate = (batch: Score[], history: Score[], dropLimit: number): {engine: string; now: number; before?: number; pass: boolean}[] => {
  const mean = (xs: Score[]) => xs.reduce((a, x) => a + (x.ok ? x.score ?? 0 : 0), 0) / xs.length;
  const ids = new Set(batch.map((b) => b.id));
  return [...new Set(batch.map((b) => b.engine))].map((engine) => {
    const now = mean(batch.filter((b) => b.engine === engine));
    const prev = history.filter((h) => h.engine === engine && !ids.has(h.id) && h.suite === batch[0].suite).sort((a, b) => (a.at < b.at ? 1 : -1));
    const lastAt = prev[0]?.at.slice(0, 13); // the previous batch: runs within the same hour as the newest older one
    const before = prev.length ? mean(prev.filter((p) => p.at.slice(0, 13) === lastAt)) : undefined;
    return {engine, now, ...(before !== undefined ? {before} : {}), pass: before === undefined || now >= before - dropLimit};
  });
};
