#!/usr/bin/env node
// Stands in for vp: prints its argv, cwd and VP_AGENT_RUN as JSON. FAKE_VP_FAIL=<cmd> makes that command exit 1;
// FAKE_VP_SLEEP=<ms> makes it hang first.
const args = process.argv.slice(2);
if (process.env.FAKE_VP_FAIL && args[0] === process.env.FAKE_VP_FAIL) { console.error(`vp ${args[0]}: failed on purpose`); process.exit(1); }
if (process.env.FAKE_VP_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_VP_SLEEP)));
console.log(JSON.stringify({args, cwd: process.cwd(), agentRun: process.env.VP_AGENT_RUN ?? null}));
