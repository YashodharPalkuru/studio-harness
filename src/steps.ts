/**
 * Step prompts the harness gives an engine. Each says what to do with the harness tools only, and when to stop.
 * The prompt is the same for every engine: that is the point of the P0 check.
 */
export type StepId = 'smoke' | 'facts' | 'story' | 'shots' | 'topic-to-shots';
/** The video-explainer step each harness step follows (skill tool), so engines get the studio's own instructions. */
export const SKILL_STEP: Partial<Record<StepId, string>> = {facts: 'Facts', story: 'Story', shots: 'Shots'};
export const STEPS: Record<StepId, string> = {
  smoke: 'Engine check, no creative work: call shot_cards with intent reveal and shot_card for its first card, then video_write notes.md with two lines: the next step video_status names, and the first reveal card\'s id.',
  facts: 'Do the Facts step as the skill says: the research helper (helper tool, job research, out facts-draft.md), check each fact\'s source, then video_write facts.md with numbered facts and their links. Unverified claims go in a separate list.',
  story: 'Do the Story step as the skill says: 3 scripts (the helper tool, job story, may draft them), every number checked against facts.md, the critic helper for a second look, fix what it names.',
  shots: 'Do the Shots step as the skill says: shot lists for story.md from the shot cards (shot_cards, shot_card) and the style (style_list, library_scenes). Hold every shot that names a card to the rules video_check uses: a card made as a scene needs a "scene" name, unique per shot; the shot\'s words fit the card\'s length (about 2.5 words a second); at most maxPerVideo uses, never the same card twice in a row; the intent is one the card serves. A shot no card fits leaves card out.',
  'topic-to-shots': 'Take this video from its brief to a checked shot list: Facts, then Story, then Shots, each as skill video-explainer says for that step (call skill for each).',
};
export const isStep = (x: string): x is StepId => x in STEPS;

/**
 * Who makes the taste picks. 'owner' (the studio): write the options and a recommendation, never the picked file, so the
 * owner picks in the studio as today. 'agent' (bench): pick the option you recommend yourself and say why.
 */
export type Picks = 'owner' | 'agent';
const PICK: Record<'story' | 'shots', Record<Picks, string>> = {
  story: {owner: 'Write the 3 scripts to story-drafts.md (each with a title and why it works) and your recommendation in notes.md. Do NOT write story.md: the owner picks.',
    agent: 'Write story.md with the best one and say why in notes.md.'},
  shots: {owner: 'Write the 3 shot lists to shots-drafts.json as {"options": [{"title", "why", "shots": [...]}]} and your recommendation in notes.md. Do NOT write shots.json: the owner picks, and the lead runs video_check on the pick.',
    agent: 'Write the best one to shots.json, run video_check and fix every failure it names, and say why in notes.md.'},
};

/** Steps that can stop for the owner's pick; topic-to-shots runs through every pick, so it is agent-only. */
export const ownerPickable = (step: StepId) => step !== 'topic-to-shots';

export const stepPrompt = (step: StepId, slug: string, picks: Picks = 'agent'): string => {
  if (picks === 'owner' && !ownerPickable(step)) throw new Error(`${step} makes every pick itself: run facts, story and shots one at a time for the owner to pick`);
  return [
  `You are working on the video "${slug}" in a YouTube channel. Use ONLY the tools of the "vp" MCP server; do not run shell commands.`,
  'First call channel_lessons and video_status, and video_read brief.md. The channel\'s rules win over your defaults.',
  ...(SKILL_STEP[step] ? [`Then call skill with name "video-explainer" and step "${SKILL_STEP[step]}", and follow it.`] : []),
  STEPS[step],
  ...(step === 'story' || step === 'shots' ? [PICK[step][picks]] : step === 'topic-to-shots' ? ['Where the skill says the owner picks, pick the option you would recommend and write why in notes.md.'] : []),
  'Never spend money, publish or edit picks.json. When the step is done, or a tool fails twice in a row, stop and say what you did and what is left.',
  ].join('\n');
};
