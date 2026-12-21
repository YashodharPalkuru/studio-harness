/**
 * The one policy file: every vp command, and what an agent may do with it.
 *
 *   read     answers from files, changes nothing                       agent runs it
 *   write    changes files in the channel, on this computer, for free   agent runs it
 *   long     renders or paints for minutes                              agent queues it as a job (jobs.ts)
 *   paid     spends money (voice credits, paid APIs)                    owner approves (approvals.ts)
 *   outward  leaves this computer (upload, push, store sync)            owner approves
 *   owner    the owner's own setup and apps (studio, logins, panels)    never from an agent
 *
 * A rule matches a command and, if it names them, its first argument (the subcommand). Flags can raise the risk:
 * --confirm/--final spend, --upload publishes, --write/--approve change files. Unknown commands are 'owner'
 * (refused), so a new vp command is unavailable until someone writes its rule here.
 */
export type Risk = 'read' | 'write' | 'long' | 'paid' | 'outward' | 'owner';
export const RISKS: Risk[] = ['read', 'write', 'long', 'paid', 'outward', 'owner'];
export const AGENT_MAY_RUN: Risk[] = ['read', 'write'];
/** sub: the subcommands it covers (none = all); bare: it also covers the command with no subcommand. */
export type Rule = {cmd: string; sub?: string[]; bare?: boolean; risk: Risk; what: string};

export const POLICY: Rule[] = [
  // the explainer, step by step
  {cmd: 'explainer', sub: ['status', 'check'], risk: 'read', what: 'steps done, shot list checks'},
  {cmd: 'explainer', sub: ['style', 'format', 'music'], risk: 'write', what: 'list or pick the style, format, soundtrack (--use writes)'},
  {cmd: 'explainer', sub: ['image', 'images', 'sheet', 'draft', 'build', 'shorts', 'end-card', 'audit'], risk: 'long', what: 'paint, draw sheets, build'},
  {cmd: 'explainer', sub: ['sample', 'voice'], risk: 'paid', what: 'voice credits'},
  {cmd: 'explainer', sub: ['setup'], risk: 'owner', what: 'install tools'},
  {cmd: 'helper', risk: 'read', what: 'research, story or critic helper (runs another agent; may save a draft)'},
  // storyboard pipeline
  {cmd: 'validate', risk: 'read', what: 'storyboard schema'},
  {cmd: 'check', risk: 'read', what: 'sourced numbers, pacing, translations'},
  {cmd: 'pace', risk: 'read', what: 'pace check'},
  {cmd: 'variety', risk: 'read', what: 'variety gate'},
  {cmd: 'library', risk: 'read', what: 'library usage and catalogue'},
  {cmd: 'schema', risk: 'read', what: 'storyboard JSON schemas'},
  {cmd: 'channel', risk: 'read', what: 'check channel.yaml'},
  {cmd: 'facts', risk: 'write', what: 'claims sheet, sources, description'},
  {cmd: 'sfx', risk: 'read', what: 'propose sound cues (--write adds them)'},
  {cmd: 'approve', sub: ['status'], risk: 'read', what: 'approval state'},
  {cmd: 'approve', risk: 'owner', what: 'approvals are the owner\'s'},
  {cmd: 'voice', risk: 'long', what: 'draft voice (paid with --final)'},
  {cmd: 'stills', risk: 'long', what: 'review frames'},
  {cmd: 'render', risk: 'long', what: 'MP4 render'},
  {cmd: 'make', risk: 'long', what: 'validate, voice, stills'},
  {cmd: 'bench', risk: 'long', what: 'render benchmark'},
  {cmd: 'master', risk: 'long', what: 'loudness master'},
  {cmd: 'beats', sub: ['setup'], risk: 'owner', what: 'install librosa'},
  {cmd: 'beats', risk: 'long', what: 'beat grid'},
  // review
  {cmd: 'qa', risk: 'read', what: 'automatic checks of a render'},
  {cmd: 'film', risk: 'read', what: 'film measures vs the reference'},
  {cmd: 'watch', risk: 'long', what: 'watched review sheets and panels'},
  {cmd: 'watch-gate', risk: 'long', what: 'Watch gate: render and reviewer panel'},
  {cmd: 'audit', risk: 'long', what: 'blind design audit'},
  {cmd: 'shorts', risk: 'long', what: 'vertical Shorts'},
  // libraries
  {cmd: 'shots', risk: 'read', what: 'shot cards'},
  {cmd: 'scenes', sub: ['list', 'status'], bare: true, risk: 'read', what: 'library scenes, scenes project state'},
  {cmd: 'scenes', risk: 'owner', what: 'install the scenes project'},
  {cmd: 'styles', sub: ['list', 'suggest', 'audit'], bare: true, risk: 'read', what: 'style library'},
  {cmd: 'styles', sub: ['new'], risk: 'write', what: 'scaffold a style'},
  {cmd: 'style', sub: ['list'], risk: 'read', what: 'example videos and style guides'},
  {cmd: 'style', risk: 'outward', what: 'fetch example videos'},
  {cmd: 'voices', sub: ['list', 'find'], risk: 'read', what: 'voice catalogue and search (free)'},
  {cmd: 'voices', sub: ['preview'], risk: 'write', what: 'save a free preview'},
  {cmd: 'asset', sub: ['brief', 'check', 'list', 'missing', 'sheet'], risk: 'read', what: 'line-art assets'},
  {cmd: 'asset', sub: ['new', 'save'], risk: 'write', what: 'make or save an asset'},
  {cmd: 'media', sub: ['search', 'check', 'credits', 'list', 'wants'], risk: 'read', what: 'real images and footage, licences'},
  {cmd: 'media', sub: ['get', 'add', 'clear'], risk: 'write', what: 'download and record media'},
  {cmd: 'series', sub: ['list'], bare: true, risk: 'read', what: 'series'},
  {cmd: 'series', sub: ['new', 'add', 'remove'], risk: 'write', what: 'edit series'},
  {cmd: 'series', sub: ['playlist'], risk: 'outward', what: 'YouTube playlists'},
  {cmd: 'ideas', sub: ['list'], risk: 'read', what: 'video ideas'},
  {cmd: 'ideas', sub: ['scout'], risk: 'long', what: 'idea scout'},
  // money, places, machines
  {cmd: 'ledger', sub: ['add'], risk: 'owner', what: 'ledger entries are written by the tools'},
  {cmd: 'ledger', risk: 'read', what: 'costs and caps'},
  {cmd: 'where', risk: 'read', what: 'where each step runs'},
  {cmd: 'agents', risk: 'read', what: 'installed agents and prices'},
  {cmd: 'queue', sub: ['status', 'list'], risk: 'read', what: 'vp batch queue'},
  {cmd: 'queue', risk: 'owner', what: 'vp batch queue control'},
  {cmd: 'audition', risk: 'paid', what: 'paid voice comparison'},
  {cmd: 'publish', risk: 'outward', what: 'YouTube upload (dry run without --upload)'},
  {cmd: 'analytics', risk: 'outward', what: 'YouTube numbers'},
  {cmd: 'youtube', sub: ['status'], risk: 'read', what: 'YouTube sign-in state'},
  {cmd: 'youtube', risk: 'owner', what: 'YouTube sign-in, dubs'},
  {cmd: 'archive', sub: ['list'], bare: true, risk: 'read', what: 'archived videos'},
  {cmd: 'archive', risk: 'owner', what: 'move renders to a drive'},
  {cmd: 'push', risk: 'outward', what: 'store sync'},
  {cmd: 'pull', risk: 'owner', what: 'store sync (takes a lease)'},
  {cmd: 'store', sub: ['status', 'verify', 'plan'], risk: 'read', what: 'store state'},
  {cmd: 'store', risk: 'owner', what: 'store admin'},
  {cmd: 'import', risk: 'owner', what: 'channel repo into the store'},
  {cmd: 'studio', risk: 'owner', what: 'the studio app'},
  {cmd: 'panel', risk: 'owner', what: 'local web panel'},
  {cmd: 'dictation', risk: 'owner', what: 'mic setup'},
  {cmd: 'workspace', sub: ['status'], risk: 'read', what: 'workspace repos'},
  {cmd: 'workspace', risk: 'owner', what: 'workspace setup'},
  {cmd: 'create-channel', risk: 'owner', what: 'new channel repo'},
];

const RANK: Record<Risk, number> = {read: 0, write: 1, long: 2, paid: 4, outward: 4, owner: 5};
const raise = (a: Risk, b: Risk): Risk => (RANK[b] > RANK[a] ? b : a);

export type Decision = {risk: Risk; rule?: Rule; why: string};

/** The risk of one vp command line (without the leading "vp"). */
export const classify = (argv: string[]): Decision => {
  const [cmd, sub] = argv;
  const bare = sub === undefined || sub.startsWith('-');
  const rule = POLICY.find((r) => r.cmd === cmd && r.sub && (bare ? r.bare : r.sub.includes(sub)))
    ?? POLICY.find((r) => r.cmd === cmd && !r.sub);
  if (!rule) return {risk: 'owner', why: `vp ${cmd ?? ''} has no rule in the policy, so agents may not run it`};
  let risk = rule.risk, why = `${rule.what} (${rule.risk})`;
  const has = (f: string) => argv.some((a) => a === f || a.startsWith(`${f}=`));
  if (has('--confirm') || has('--final')) { risk = raise(risk, 'paid'); why = `${has('--confirm') ? '--confirm' : '--final'} spends money`; }
  if (has('--upload')) { risk = raise(risk, 'outward'); why = '--upload publishes'; }
  if ((has('--write') || has('--use') || has('--approve')) && risk === 'read') { risk = 'write'; why = `${rule.what}, writes files`; }
  return {risk, rule, why};
};

export const agentMay = (d: Decision) => AGENT_MAY_RUN.includes(d.risk);
