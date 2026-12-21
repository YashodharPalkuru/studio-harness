# studio-harness

The agent harness for the video studio: the same typed tools, memory, rules, traces and evals whichever model
leads a video (Claude Code, Codex or Antigravity). video-platform stays the engine room; this repo calls it.

```
harness serve --channel <dir>                     MCP server: vp commands as typed tools, on stdio
harness run <step> <slug> --engine claude|codex|agy --channel <dir> [--model m] [--dry]
harness eval <set.json>                           does the automatic score rank videos the way the owner does?
harness trace <trace.jsonl>                       what a run did: tool calls, failures, time
```

Steps: `smoke` (engine check), `facts`, `story`, `shots`, `topic-to-shots`. See [CLAUDE.md](CLAUDE.md) for the rules
and [docs/plan.md](docs/plan.md) for the phases.
