// Cloud worker entry. Clones the channel, installs its pinned platform (vp), then runs `harness jobs work --machine
// cloud`. Settings come from the task's environment (docs/cloud.md):
//   CHANNEL_REPO   owner/name of the channel repo            (required)
//   CHANNEL_REF    branch or tag                              (default: the repo's default branch)
//   GITHUB_TOKEN   read token for a private channel repo or GitHub Packages (from a secret; never logged)
//   HARNESS_STORE  dynamo:<table>@<region>                     (required: the shared queue)
//   HARNESS_BLOBS  s3://bucket/prefix                         (required: job inputs and outputs)
//   WORKER_FOREVER=1 keep waiting for jobs; default is to drain the queue and exit, so the task costs nothing idle.
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';

const need = (k) => process.env[k] || (console.error(`worker: ${k} is not set`), process.exit(2));
const repo = need('CHANNEL_REPO');
need('HARNESS_STORE');
need('HARNESS_BLOBS');
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { console.error('worker: CHANNEL_REPO must be owner/name'); process.exit(2); }
const dir = process.env.HARNESS_CHANNEL ?? '/work/channel';
const token = process.env.GITHUB_TOKEN;

const step = (label, cmd, args, opts = {}) => {
  console.log(`=== ${new Date().toISOString()} ${label}`);
  const r = spawnSync(cmd, args, {stdio: 'inherit', ...opts});
  if (r.status !== 0) { console.error(`worker: ${label} failed (${r.status ?? r.signal})`); process.exit(1); }
};

// The token goes in a header for this one command, never into the remote URL or .git/config.
const auth = token ? ['-c', `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`] : [];
mkdirSync(join(dir, '..'), {recursive: true});
step(`clone ${repo}`, 'git', [...auth, 'clone', '--depth', '1', ...(process.env.CHANNEL_REF ? ['--branch', process.env.CHANNEL_REF] : []), `https://github.com/${repo}.git`, dir]);
if (existsSync(join(dir, 'package-lock.json'))) step('npm ci (channel packages)', 'npm', ['ci', '--no-audit', '--no-fund'], {cwd: dir, env: {...process.env, ...(token ? {NODE_AUTH_TOKEN: token} : {})}});
const vp = existsSync(join(dir, 'node_modules', '.bin', 'vp')) ? join(dir, 'node_modules', '.bin', 'vp') : 'vp';

// The worker never needs the GitHub token again: jobs run without it.
const env = {...process.env};
delete env.GITHUB_TOKEN;
delete env.NODE_AUTH_TOKEN;
const args = ['/harness/cli/harness.mjs', 'jobs', 'work', '--machine', 'cloud', '--channel', dir, '--vp', vp, ...(process.env.WORKER_FOREVER === '1' ? [] : ['--once'])];
console.log(`=== ${new Date().toISOString()} harness jobs work`);
const r = spawnSync('node', args, {stdio: 'inherit', env});
process.exit(r.status ?? 1);
