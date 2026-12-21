#!/usr/bin/env node
// Stands in for vp: prints its argv, cwd and VP_AGENT_RUN as JSON. FAKE_VP_FAIL=<cmd> makes that command exit 1;
// FAKE_VP_SLEEP=<ms> makes it hang first.
const args = process.argv.slice(2);
if (process.env.FAKE_VP_FAIL && args[0] === process.env.FAKE_VP_FAIL) { console.error(`vp ${args[0]}: failed on purpose`); process.exit(1); }
if (process.env.FAKE_VP_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_VP_SLEEP)));
if (process.env.FAKE_VP_SCORES && args[0] === 'helper') {
  const m = JSON.parse(process.env.FAKE_VP_SCORES), k = Object.keys(m).find((e) => String(args[2]).endsWith(`-${e}`));
  console.log(`The format is SCORE: n.\nVerdict.\nSCORE: ${k ? m[k] : 'none'}`); process.exit(0);
}
if (args[0] === 'agents' && args.includes('--json')) { console.log(JSON.stringify({agents: [], prices: [{model: 'gpt-6(\\.\\d)?-sol', input: 2, cachedInput: 0.1, output: 10}]})); process.exit(0); }
console.log(JSON.stringify({args, cwd: process.cwd(), agentRun: process.env.VP_AGENT_RUN ?? null}));
