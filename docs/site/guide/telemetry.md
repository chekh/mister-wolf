# Telemetry

Background collection is off by default. To enable local call metrics, add this to the project's `.wolf/config.yaml`:

```yaml
analytics:
  collect: true
```

Set `collect: false` or remove the setting to stop updates. Linked worktrees share the main checkout's setting and metrics.

```bash
wolf analytics --view telemetry
wolf analytics --view telemetry --json
```

Wolf updates one row per UTC day, channel (CLI or MCP) and registered command in `.wolf/metrics/call-metrics.sqlite`. Each row contains call and error counts and total and maximum duration in milliseconds. Use total duration divided by call count for a mean across rows. CLI errors are thrown command errors. MCP errors include rejected input and thrown handler errors.

The report covers the current UTC day and the preceding 29 days. Each command and channel reuses its 30 daily slots. Arguments, results, object IDs, session IDs and error messages are omitted. Wolf stops writing background call, memory-stage and individual delivery events to the old signal log.

When `analytics.collect: true` is enabled, the same SQLite database stores aggregate tool-library counters: `tool_searches`, `tool_search_hits`, `tool_search_misses`, `tool_reused`, `tool_updated` and `tool_created`. Only totals are kept, never query text or object IDs. Search hit rate is `tool_search_hits / tool_searches`; reuse rate is `(tool_reused + tool_updated) / (tool_reused + tool_updated + tool_created)`. The telemetry view includes these counters and rates in JSON and text, and `wolf tool stats` shows them next to the usage ledger. Collection stays off by default with the same setting that disables call metrics.

## OpenCode usage and existing records

`wolf usage report` reads the OpenCode SQLite database in read-only mode and displays per-session totals for the selected date window. The previous `wolf usage import` spelling works as a read-only alias. Neither form copies raw turns into Wolf. Token totals depend on what the source reports, and unknown figures remain unknown. See the [command reference](/guide/cli/command-reference).

Historical `.wolf/metrics/session-metrics.jsonl` records remain available to legacy analytics views such as `acceptance`. Their per-event charts reflect historical records and explicit measurements. The `telemetry` view reads the new daily counters directly. Explicit `wolf task-eval` verdicts and requested effectiveness snapshots are written separately from background collection. The project memory, its audit journal and the state used for delivery and learning are independent of this setting.

## Session keys

Wolf still uses `WOLF_SESSION` for operations that need a session identity, such as suppressing repeated context delivery. CLI invocations honor an inherited key and generate a local `cli-<uuid>` when none is set. The call counters do not store session keys.
