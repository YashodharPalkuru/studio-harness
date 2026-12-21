# Plan

Phases from the harness plan of 21 Dec 2026 (owner approved; full autonomy to build, review and merge).

| # | Phase | Status |
|---|---|---|
| P0 | Fast-fail: core vp commands as MCP tools, trace per run, engine command lines, eval agreement check | built |
| P1 | All agent-safe vp commands as tools, with risk levels | built: policy.ts names all 52 vp commands; `vp_run` runs read/write ones |
| P2 | Shared memory: store on the cloud, lessons with source/date/expiry, memory tools | built: DynamoDB adapter (tested on DynamoDB Local), lessons proposed by agents, approved by the owner |
| P3 | Durable jobs: resume after crash or sleep, safe retries, any machine | built: leases, takeover, backoff, dedupe, mac/cloud filter |
| P4 | Eval suite and scoreboard per engine, skill and style version | built: `harness bench` (fresh copies, critic score, drop gate), `harness scoreboard` by engine, model, platform version |
| P5 | Traces with tokens and cost, quote before paid media | built: usage from each engine's stream, `harness runs`, dry-run estimate on paid approvals |
| P6 | One policy file per tool, approvals inbox | built: approvals run the command once, as the owner |
| P7 | Cloud workers from the same queue | built: job files via S3 (`--where cloud`, `jobs fetch`), worker image on vp's worker image, Fargate setup + cost in docs/cloud.md; not yet run on real AWS |

## P0 facts (checked)
- Claude Code 2.1.353 with `--mcp-config <file> --strict-mcp-config --tools ''` connects to `harness serve` and sees
  exactly the 13 harness tools, no built-in tools (cloud container, 21 Dec). Signed-in runs happen on the Mac.
- Against video-platform main a1c730d: video_status, voices_list, style_list, channel_lessons answer; shot_cards and
  video_check report vp's own errors as tool errors.
- Mac, 21 Dec (claude 2.1.347, codex-cli 0.177.4, agy 1.6.1, video-platform 0de60bf): Claude haiku ran the smoke step
  in 10 s, 6 tool calls, $0.0028. Codex's `-c mcp_servers.*` overrides work; it needs `--skip-git-repo-check` outside a
  git repo. agy refuses `mcpServers` in `--settings` ("unknown setting"); MCP servers come only from `agy mcp add`.
