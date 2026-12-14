# MCP Integration

## What is MCP

The [Model Context Protocol](https://modelcontextprotocol.io) is a standard way for AI agents to call external tools. Mr. Wolf ships a stdio MCP server — `wolf mcp` — that exposes the same memory, processes and governance as the CLI. Any MCP-compatible agent platform can use it; no cloud, no extra services: the server talks to the same local `.wolf/` store.

## Setup

Platform MCP configs are opt-in: `wolf init --platform opencode,claude` writes them (the list replaces the current set); a plain `wolf init` writes none. Platforms supported in v1: **opencode** and **Claude Code**.

The canonical server command everywhere is the global binary — `{ command: 'wolf', args: ['mcp'] }` — **never npx**. Restart your agent platform after an init that wrote MCP configs; Claude Code will ask you to approve the project-scope MCP server on first start.

### opencode

Written to `opencode.json`, key `mcp.servers.wolf` (the flat `mcp.wolf` map is deprecated and only read for migration):

```json
{ "mcp": { "servers": { "wolf": { "type": "local", "command": ["wolf", "mcp"], "disabled": false } } } }
```

Wolf also reads the second place opencode reads a project config from — `.opencode/opencode.json(c)`, which opencode merges after the root file and therefore lets override it. A server declared only there is recognised as declared: `doctor` does not report it missing, `init` does not add a second key next to it, and `uninstall` removes it from the file where it is.

### Claude Code

Written to `.mcp.json`, key `mcpServers.wolf`:

```json
{ "mcpServers": { "wolf": { "command": "wolf", "args": ["mcp"] } } }
```

Note: try-out mode (`npx mister-wolf init`) never writes MCP configs — install globally and run `wolf init --platform opencode,claude` to connect your platforms.

## All tools

Tools are registered without a prefix; the MCP client adds the server name, so agents see them as `mr-wolf_<tool>`. 13 tools total (12 + the `ping` health check). The create\_\* family, thinking tools, `scan`, `insights` and `analytics` were removed in 2.13 — calling them returns an error with a migration hint; use `add` (types), `transition` (statuses) or the CLI equivalents.

| Tool                         | Description                                                                                                                             | Key params                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mr-wolf_search`             | Search project memory objects by query and optional filters                                                                             | `query` (string, **required**); optional: `type`, `status`, `confidence` (low\|medium\|high), `memoryClass`, `truthRole`, `lifetime`, `tags` (string[]), `minImportance`/`maxImportance` (number), `createdAfter`/`createdBefore` (string), `file_path`, `limit`, `includeSuperseded` (boolean)                                                                                                                                                                                                                                                                                                                                                               |
| `mr-wolf_get`                | Get a memory object by id                                                                                                               | `id` (string, **required**)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `mr-wolf_list`               | List memory objects with optional filters                                                                                               | `type`, `status`, `stale` (boolean), `memoryClass`, `truthRole`, `lifetime` — all optional                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mr-wolf_add`                | Add a generic memory object (any taxonomy type, incl. former create\_\* targets)                                                        | `type` (string, **required**), `title` (string, **required**), `createdBy` (string, **required**); optional: `slug` (string — English slug for the record id; omitted builds an id without words), `body`, `tags` (string[]), `confidence`, `importance` (number) + per-type fields                                                                                                                                                                                                                                                                                                                                                                           |
| `mr-wolf_transition`         | Transition a memory object to a new lifecycle status (incl. resolving blockers — statuses, not tools)                                   | `id` (**required**), `status` (**required**); actor is recorded as `agent:mcp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `mr-wolf_brief`              | Generate the agent brief from the latest scan and memory                                                                                | Optional `topic` to include relevant source references                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mr-wolf_recap`              | Summary of active project memory: rules, work threads, blockers, questions, info requests, recent decisions                             | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `mr-wolf_council_record`     | Record a council envelope (question/opinion/synthesis) as a memory note with relations (idempotent by request_key)                      | `input` (object, **required**) — the council envelope; actor is recorded as `agent:mcp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mr-wolf_propose_candidate`  | Save a validated learning-change candidate envelope as a proposal (dedup by request_key; nothing is activated — phase stays `proposed`) | `input` (object, **required**) — the candidate envelope (signals, applicability, baseline hashes, diff, oracle, budget, rollback); the author comes from the `WOLF_ACTOR` env; learning mode `off` rejects the call                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `mr-wolf_note_contradiction` | Report or resolve a micro-note contradiction (suppresses delivery until resolved; both evidences kept verbatim; CLI: `wolf contradict`) | `action` (**required**, `report`\|`resolve`); for `report` — `note_id`, `reason`, `contradiction_evidence` (all **required**, non-empty; stored trimmed) plus optional `observed_revision` (12–64 lowercase hex the evidence was observed on; a divergence from the current revision is reported in the result and does NOT suppress the current text); for `resolve` — `suppression_id` (the `cnr_…` record id printed by `report`/`list`) and `resolution` (**required**); the resolve result states how many open contradictions remain on the current revision                                                                                            |
| `mr-wolf_knowledge`          | Search document sections and memory, follow typed links, or open a source                                                               | `action` (required). For `search`, pass `query` and optional `history` or `limit`. For `links`, pass `id` and optional `type`, `limit` or `offset`. For `open`, pass `id` and optional `revision`, `fromLine` or `lines`.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `mr-wolf_wiki`               | Search and read wiki pages, collect ranked evidence, inspect sources and revision history, contribute pages, record outcomes            | Use `action: search` with `query`, `open` or `sources` with `id` and optional `revision`, or `history` with `id` and optional `offset`. Search and history accept `limit` from 1 to 50. Use `contribute` with an `input` object or `status` for page and revision counts. `context` with `query` and `budget` collects revision-bound evidence, `confirm` binds a verified question, and `map`, `regions`, `dependencies`, `gaps` and `coverage` inspect the knowledge graph. `feedback` records one outcome (`id`, `revision`, `signal`) for a current revision, `signals` lists 30-day feedback, and `steward` takes a nested `input` for a bounded review. |
| `mr-wolf_ping`               | Health check for the Mr. Wolf MCP server                                                                                                | — (returns `pong`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Contributing to the wiki

Find a primary source with `mr-wolf_knowledge` and copy its `id` and `revision` into an entry in `input.sources`. For `mr-wolf_wiki` with `action: contribute`, include `id` such as `wiki:beacon`, `type` (`fragment`, `topic`, `region` or `overview`), `title`, `summary` and `author` in the `input` object. Optionally add search terms in `aliases`, `keywords` and `questions`. To edit a page, supply its full replacement and set `baseRevision` to the current page revision. If another agent updated the page, reopen it and merge your changes.

After acceptance, use `mr-wolf_wiki` action `apply` with `input.author` and `input.knowledge_delta.contributions`. Action `pending` lists queued proposals with optional `limit` and `offset`. See the [packet example](./memory.md).

## Brief and the scan cache

`mr-wolf_brief` does not rescan the project on every call — it reuses the cached project snapshot. The cache is invalidated automatically by **structural** changes: files added, deleted or renamed, a change in `package.json` dependencies, a branch switch. Content edits to existing files do not trigger a rescan: the brief depends on the set of paths, not on file contents.

When you need a guaranteed fresh snapshot, the CLI `wolf scan` always runs a full rescan with document registration — that is its job, not the brief's (the `scan` MCP tool was removed in 2.13).

The brief also reads memory through an mtime-based parse cache, so repeated briefs are cheap: unchanged memory objects are served without re-reading and re-parsing the files.

Pass an optional `topic` to `mr-wolf_brief` to include relevant source references. The knowledge index checks document contents for these requests so in-place edits are visible even when the structural scan cache is reused.

## Delivery: session deduplication and the context budget

Injections of `wolf call` are deduplicated per session: a memory record is delivered to a session **once**, and again only when its text changes (block checksum). The session key comes from `WOLF_SESSION` — the optional stamped opencode plugins set one key per agent-platform process, so all `wolf call` spawns inside one session share it; a fresh session always gets the full delivery. When deduplication filters everything out, the call explains itself instead of an empty list: `[wolf] N инъекций уже доставлены в этой сессии (дедупликация; изменившиеся записи доставляются повторно)`. The delivery registry is a derived cache in `.wolf/cache/sessions/` and is garbage-collected after 7 days. Calls without a session key are not deduplicated — every new context gets its constitution.

`wolf call` also tracks how many bytes of injections the session has accumulated (token approximation: bytes/4) and prints a single stderr warning when they exceed the configured share of the context budget (default 20% of 200 000 tokens):

```text
[wolf] инъекции сессии ~27% бюджета контекста (216000 bytes / 200000 tokens) — лимит предупреждения 20%
```

("session injections ~27% of the context budget — warning threshold 20%") The warning never blocks delivery and never changes the exit code. Tune or disable it in `.wolf/config.yaml` — see [Configuration](/guide/configuration):

```yaml
delivery:
  context_budget_tokens: 200000 # session context budget, tokens
  context_warning_pct: 20 # warn above this share, %; 0 disables the warning
```

For the delivery big picture — top delivered records, miss-rate by agent, average injection size — see `wolf recap` (delivery summary line) and `wolf analytics --view delivery` ([CLI analytics](/guide/cli/analytics)).

## Typical agent session

A connected agent usually walks this loop:

1. **Health check** — `mr-wolf_ping` (expect `pong`).
2. **Orientation** — `mr-wolf_brief` (from the cached project snapshot — see [Brief and the scan cache](#brief-and-the-scan-cache)) and/or `mr-wolf_recap` for the active state: rules, work threads, blockers, open questions, recent decisions.
3. **Targeted lookup** — `mr-wolf_search` with filters, e.g. `{ query: "supersede", type: "rule" }`; `mr-wolf_get` with `{ id: "mem_…" }` to read a hit; `mr-wolf_list` with `{ type: "decision", status: "active" }` to browse.
4. **Write back** — `mr-wolf_add` for any type (per-type fields go in the same call, e.g. `{ type: "decision", title, body, thread }`), `mr-wolf_transition` (`{ id, status }`, actor recorded as `agent:mcp`) for lifecycle moves — including resolving what used to be blockers: it is a status now, not a tool.
5. **Wrap-up** — `mr-wolf_recap` again to confirm the state that the next session will inherit.

Attribution note: objects created over MCP carry the `createdBy` you pass (e.g. `agent:mcp`-style actor strings), and `mr-wolf_transition` records its actor as `agent:mcp`.
