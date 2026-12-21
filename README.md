# studio-harness

The agent harness for the video studio: the same typed tools, memory, rules, traces and evals whichever model
leads a video (Claude Code, Codex or Antigravity). video-platform stays the engine room; this repo calls it.

```
harness serve --channel <dir>                     MCP server: vp commands as typed tools, on stdio
harness run <step> <slug> --engine claude|codex|agy --channel <dir> [--model m] [--dry]
harness eval <set.json>                           does the automatic score rank videos the way the owner does?
harness trace <trace.jsonl>                       what a run did: tool calls, failures, time
harness approvals | approve <id> | deny <id>      what agents asked the owner for (paid, outward, lessons)
harness jobs [add|work|cancel|fetch]              durable jobs for long vp commands, on any machine (--where cloud)
harness memory [add|retire]                       the channel's lessons in the shared store
harness policy <vp args...>                       what an agent may do with a vp command
harness runs                                      every run: engine, step, result, time, tokens, cost
harness bench suites/shots-basic.json             one step on every engine, critic-scored; exit 1 on a score drop
harness scoreboard                                scores by suite, engine, model and platform version
```

State (approvals, jobs, lessons) lives in a store: a folder by default (`<channel>/.harness/store`), or DynamoDB with
`HARNESS_STORE=dynamo:<table>[@region]` (`harness store init` creates the table, on-demand billing).

Job files for other machines travel through `HARNESS_BLOBS=s3://bucket/prefix` (or a folder). Cloud workers:
[docs/cloud.md](docs/cloud.md) (image, Fargate setup, cost).

Steps: `smoke` (engine check), `facts`, `story`, `shots`, `topic-to-shots`. See [CLAUDE.md](CLAUDE.md) for the rules
and [docs/plan.md](docs/plan.md) for the phases.
