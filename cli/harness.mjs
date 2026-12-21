#!/usr/bin/env node
// Runs cli/harness.ts through tsx, as vp does, so the repo needs no build step. tsx is resolved from this package,
// not from the working folder: engines start `harness serve` inside a channel folder that has no tsx of its own.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const tsx = import.meta.resolve('tsx');
const ts = fileURLToPath(new URL('./harness.ts', import.meta.url));
const r = spawnSync(process.execPath, ['--import', tsx, ts, ...process.argv.slice(2)], {stdio: 'inherit'});
process.exit(r.status ?? 1);
