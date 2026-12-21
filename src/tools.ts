/**
 * The vp commands an agent may call, as typed tools. Each one says how risky it is and how it maps to a `vp` command
 * line. Nothing here spends money or publishes: those stay on the owner's click in the studio, and vp itself refuses
 * them in an agent run (VP_AGENT_RUN). File tools read and write only inside the video folder, never picks.json.
 */
import {z} from 'zod';

export type Risk = 'read' | 'write';
export type ToolDef = {
  name: string;
  description: string;
  risk: Risk;
  input: z.ZodRawShape;
  /** The vp arguments, or a file action handled by the server. */
  vp?: (a: Record<string, any>) => string[];
  file?: 'read' | 'write' | 'lessons' | 'skill';
  /** Handled by the server with the store (server.ts custom). */
  custom?: 'vp_run' | 'job_start' | 'job_status' | 'request_approval' | 'memory_recall' | 'memory_propose';
};

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'a video slug: lowercase letters, digits, hyphens').describe('the video slug, a folder under the channel\'s videos folder');
const opt = (flag: string, v: unknown) => (v === undefined || v === '' ? [] : [flag, String(v)]);

/** Files an agent may write in a video folder. picks.json is the owner's: never. */
export const WRITABLE = ['brief.md', 'facts.md', 'facts-draft.md', 'story.md', 'story-drafts.md', 'shots.json', 'shots-drafts.json', 'look.json', 'notes.md'] as const;

export const TOOLS: ToolDef[] = [
  {name: 'video_status', risk: 'read', description: 'Which explainer steps of a video are done and which is next.',
    input: {slug}, vp: (a) => ['explainer', 'status', a.slug]},
  {name: 'video_check', risk: 'read', description: 'Check the shot list against its cards, the style and the format limits.',
    input: {slug}, vp: (a) => ['explainer', 'check', a.slug]},
  {name: 'style_list', risk: 'read', description: 'List the styles a video can use, with the current one marked.',
    input: {slug}, vp: (a) => ['explainer', 'style', a.slug]},
  {name: 'style_suggest', risk: 'read', description: 'Rank the styles for this video\'s topic; once shots exist, propose guest scenes.',
    input: {slug}, vp: (a) => ['explainer', 'style', a.slug, '--suggest']},
  {name: 'shot_cards', risk: 'read', description: 'The shot card library, optionally only cards for one shot intent.',
    input: {intent: z.string().optional().describe('a shot intent: establish, focus, reveal, context, cause, compare, count, punchline, breath or section')}, vp: (a) => ['shots', 'list', ...opt('--intent', a.intent)]},
  {name: 'shot_card', risk: 'read', description: 'One shot card: steps, length, beat hits, kit pieces, pitfalls.',
    input: {id: z.string().min(1)}, vp: (a) => ['shots', 'show', a.id]},
  {name: 'library_scenes', risk: 'read', description: 'The video kit\'s library scenes for a style: what each fits, its intents, length and props.',
    input: {style: z.string().optional(), intent: z.string().optional()}, vp: (a) => ['scenes', 'list', ...(a.style ? [a.style] : []), ...opt('--intent', a.intent)]},
  {name: 'voices_list', risk: 'read', description: 'Narrator voices for a language: the platform catalogue and the channel\'s own. Free.',
    input: {lang: z.string().default('en')}, vp: (a) => ['voices', 'list', '--lang', a.lang]},
  {name: 'helper', risk: 'read', description: 'Ask the research, story or critic helper (the model Setup names for that job). Prints its answer; with out, also saves it in the video folder.',
    input: {job: z.enum(['research', 'story', 'critic']), slug, ask: z.string().min(3), out: z.enum(['facts-draft.md', 'story-drafts.md']).optional()},
    vp: (a) => ['helper', a.job, a.slug, a.ask, ...opt('--out', a.out)]},
  {name: 'qa', risk: 'read', description: 'Automatic checks of a render: spec, blank or frozen frames, sound, captions, text.',
    input: {slug, draft: z.boolean().optional()}, vp: (a) => ['qa', a.slug, ...(a.draft ? ['--draft'] : [])]},
  {name: 'video_read', risk: 'read', description: 'Read a text file in the video folder (brief.md, facts.md, story.md, shots.json, picks.json...).',
    input: {slug, file: z.string().min(1)}, file: 'read'},
  {name: 'video_write', risk: 'write', description: `Write a file in the video folder. Allowed: ${WRITABLE.join(', ')}. Never picks.json.`,
    input: {slug, file: z.enum(WRITABLE), text: z.string()}, file: 'write'},
  {name: 'skill', risk: 'read', description: 'The platform\'s instructions for a kind of work (the same skill the studio\'s lead reads), e.g. name video-explainer with step Facts, Story or Shots for just that step. Follow it; where it says to run `vp ...`, use the matching tool or vp_run.',
    input: {name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe('skill name, e.g. video-explainer'), step: z.string().max(40).optional().describe('only this step of the skill, e.g. Facts')}, file: 'skill'},
  {name: 'channel_lessons', risk: 'read', description: 'The channel\'s memory: CLAUDE.md, playbook/, lessons/ and the approved lessons in the shared store, as one text. Read it first.',
    input: {}, file: 'lessons'},
  {name: 'vp_run', risk: 'write', description: 'Run any other vp command the policy lets an agent run (read or local write). Long commands must go through job_start, paid or outward ones through request_approval; the answer says which.',
    input: {argv: z.array(z.string()).min(1).describe('the vp arguments without "vp", e.g. ["pace", "my-video"]')}, custom: 'vp_run'},
  {name: 'job_start', risk: 'write', description: 'Queue a long vp command (render, images, sheet, draft, audit...) as a durable job. Returns its id at once; the same command already queued returns that job. where: cloud sends it to a cloud worker with the video folder (renders); mac keeps it on the Mac (painting with signed-in apps).',
    input: {argv: z.array(z.string()).min(1), where: z.enum(['any', 'mac', 'cloud']).optional()}, custom: 'job_start'},
  {name: 'job_status', risk: 'read', description: 'A job\'s state and the end of its output, or the latest jobs when no id is given.',
    input: {id: z.string().optional()}, custom: 'job_status'},
  {name: 'request_approval', risk: 'write', description: 'Ask the owner to run a paid or outward vp command (voice --confirm, publish --upload...). Files it in the approvals inbox; then stop and tell the owner.',
    input: {argv: z.array(z.string()).min(1), reason: z.string().min(5).describe('why, and what it costs if you know')}, custom: 'request_approval'},
  {name: 'memory_recall', risk: 'read', description: 'Search the channel\'s approved lessons by words or tags.',
    input: {query: z.string().optional(), tags: z.array(z.string()).optional()}, custom: 'memory_recall'},
  {name: 'memory_propose', risk: 'write', description: 'Propose a lesson for the channel\'s memory (a rule that should hold for future videos). It counts once the owner approves it.',
    input: {text: z.string().min(8), source: z.string().min(1).describe('the video slug or what it came from'), tags: z.array(z.string()).optional(), why: z.string().optional(), expiresDays: z.number().int().positive().optional()}, custom: 'memory_propose'},
];
