# studio-harness

The agent harness around the video studio. The engines (Claude Code, Codex, Antigravity) own the agent loop,
sessions, sub-agents and sandbox; this repo owns only what is video-specific: tools (an MCP server over `vp`),
memory, durable jobs, evals, traces and the safety policy.

## Rules
- Use video-platform only through its `vp` command or its published package. Never copy vp code here. This keeps a
  later merge of the two repos (git subtree, either direction) a move, not a rewrite.
- Same tooling as video-platform: Node 22, TypeScript run by tsx (no build step), `node:test`, zod 4.
- If an engine ships a feature (sessions, sub-agents, compaction, sandbox), use it; don't build it here.
- Nothing here spends money or publishes. Paid and outward steps stay the owner's click; vp refuses them in an agent
  run (VP_AGENT_RUN=1, which every tool call sets).
- Every tool call goes to the run's trace (`.harness/runs/<run>/trace.jsonl`). File bodies are never copied into it.

## Commands
`npm test` · `npm run typecheck` · `node cli/harness.mjs help`
