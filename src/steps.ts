/**
 * Step prompts the harness gives an engine. Each says what to do with the harness tools only, and when to stop.
 * The prompt is the same for every engine: that is the point of the P0 check.
 */
export type StepId = 'smoke' | 'facts' | 'story' | 'shots' | 'topic-to-shots';
export const STEPS: Record<StepId, string> = {
  smoke: 'Engine check, no creative work: call shot_cards with intent reveal and shot_card for its first card, then video_write notes.md with two lines: the next step video_status names, and the first reveal card\'s id.',
  facts: 'Do the Facts step: use the helper tool (job research, out facts-draft.md), check each fact\'s source, then video_write facts.md with numbered facts and their links. Unverified claims go in a separate list.',
  story: 'Do the Story step: write 3 scripts with the helper tool (job story, out story-drafts.md), check every number against facts.md, ask the critic helper for a second look, fix what it names, then write story.md with the best one and say why in notes.md.',
  shots: 'Do the Shots step: build one shot list for story.md from the shot cards (shot_cards, shot_card) and the style (style_list, library_scenes), write shots.json, run video_check and fix every failure it names.',
  'topic-to-shots': 'Take this video from its brief to a checked shot list: Facts, then Story, then Shots, as the channel memory and the skill describe. Where the skill says the owner picks, pick the option you would recommend and write why in notes.md.',
};
export const isStep = (x: string): x is StepId => x in STEPS;

export const stepPrompt = (step: StepId, slug: string): string => [
  `You are working on the video "${slug}" in a YouTube channel. Use ONLY the tools of the "vp" MCP server; do not run shell commands.`,
  'First call channel_lessons and video_status, and video_read brief.md. The channel\'s rules win over your defaults.',
  STEPS[step],
  'Never spend money, publish or edit picks.json. When the step is done, or a tool fails twice in a row, stop and say what you did and what is left.',
].join('\n');
