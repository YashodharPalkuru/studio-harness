/**
 * The channel's memory in the shared store: lessons that every engine reads before it works.
 *
 * A lesson has a source (which video, run or person it came from), a date, optional tags and an optional expiry, so
 * old taste rules fade instead of piling up. Agents may only PROPOSE a lesson: it waits in the approvals inbox and
 * counts once the owner approves it. The channel's own files (CLAUDE.md, playbook/, lessons/) stay the base; store
 * lessons come on top of them.
 */
import {newId, update, type DocStore, type Item} from './store';

export type LessonStatus = 'proposed' | 'active' | 'retired';
export type Lesson = {id: string; text: string; status: LessonStatus; at: string; source: string; by: string; tags: string[]; expires?: string; why?: string};

const pk = (channel: string) => `MEM#${channel}`;
const of = (i: Item): Lesson => { const {pk: _p, sk: _s, _v, ...rest} = i; return rest as unknown as Lesson; };

export const addLesson = async (s: DocStore, channel: string, l: {text: string; source: string; by: string; tags?: string[]; expiresDays?: number; why?: string; active?: boolean}): Promise<Lesson> => {
  const text = l.text.trim();
  if (text.length < 8) throw new Error('a lesson needs a full sentence');
  const same = (t: string) => norm(t).replace(/ /g, '');
  const dup = (await listLessons(s, channel)).find((x) => same(x.text) === same(text));
  if (dup) return dup; // a retired or declined one stays retired: the owner already said no
  const lesson: Lesson = {id: newId(), text, status: l.active ? 'active' : 'proposed', at: new Date().toISOString(), source: l.source, by: l.by,
    tags: (l.tags ?? []).map((t) => t.toLowerCase()), ...(l.expiresDays ? {expires: new Date(Date.now() + l.expiresDays * 864e5).toISOString()} : {}), ...(l.why ? {why: l.why} : {})};
  await s.put({pk: pk(channel), sk: lesson.id, ...lesson}, {ifVersion: 0});
  return lesson;
};

export const listLessons = async (s: DocStore, channel: string, status?: LessonStatus) =>
  (await s.query(pk(channel))).map(of).filter((l) => !status || l.status === status);

export const setLessonStatus = async (s: DocStore, channel: string, id: string, status: LessonStatus) => {
  const r = await update(s, pk(channel), id, (cur) => (cur ? {...cur, pk: pk(channel), sk: id, status} : undefined));
  if (!r) throw new Error(`no lesson ${id}`);
  return of(r);
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u0900-\u0dff]+/g, ' ').trim();
const words = (s: string) => new Set(norm(s).split(' ').filter((w) => w.length > 2));

/** Active, unexpired lessons, best match for the query first (word overlap, then tags, then newest). */
export const recall = async (s: DocStore, channel: string, q: {query?: string; tags?: string[]; limit?: number} = {}, now = Date.now()): Promise<Lesson[]> => {
  const qw = words(q.query ?? ''), tags = (q.tags ?? []).map((t) => t.toLowerCase());
  return (await listLessons(s, channel, 'active'))
    .filter((l) => !l.expires || Date.parse(l.expires) > now)
    .filter((l) => !tags.length || tags.some((t) => l.tags.includes(t)))
    .map((l) => { const w = words(`${l.text} ${l.tags.join(' ')}`); let hit = 0; for (const x of qw) if (w.has(x)) hit++; return {l, hit}; })
    .filter((x) => !qw.size || x.hit > 0)
    .sort((a, b) => b.hit - a.hit || (a.l.at < b.l.at ? 1 : -1))
    .slice(0, q.limit ?? 20)
    .map((x) => x.l);
};

export const formatLessons = (ls: Lesson[]) => ls.map((l) => `- ${l.text} (${l.source}, ${l.at.slice(0, 10)}${l.tags.length ? `, ${l.tags.join(' ')}` : ''})`).join('\n');
