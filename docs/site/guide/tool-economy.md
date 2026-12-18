# Accumulated tools

A useful script can become a reusable project capability. Wolf keeps a discoverable card for its purpose, source files, tags, inputs, outputs, run command and environment. The next task can start from an existing solution rather than recreating it.

The working process connects the tool to a task and its verification; registration alone does not establish that the script is suitable or safe in every environment. Wolf never executes a card's script or `run_command`: they are metadata printed as text.

## Find before writing

```bash
wolf tool find "documentation links"
wolf tool find "links" --tag docs --limit 5
wolf tool list
```

`wolf tool find` searches names, contracts, paths, tags, notes, related files and linked reviews, and returns up to five tools with status, purpose, contract summary, run command or script path, tags, reviews and warnings (`source_changed`, open complaint, negative review, deprecation reason). Natural-language questions work through progressive relaxation: exact name/path/tag, strict full-text match, significant words from the query ranked by relevance, then related files and linked reviews/complaints. Deprecated and archived cards are hidden by default; request them with `--include-deprecated` or `--status`. Legacy `candidate` cards remain findable with a status mark. Inspect the chosen card's contract and source before using it. An obsolete or incompatible tool should not win merely because it already exists. Report missing capability or repeated friction to the responsible executor; methodology complaints go through the [learning loop](/guide/feedback).

## Register a checked project resource

For an existing, tested script at `scripts/check-links.sh`:

```bash
wolf tool register scripts/check-links.sh --name check-links --language bash \
  --notes "Checks documentation links in the current project." \
  --tags docs,links \
  --run-command "bash scripts/check-links.sh" \
  --cwd . \
  --contract-in "Project root" \
  --contract-out "Exit 0 for valid links; nonzero with diagnostics" \
  --contract-env "Bash and the script's declared dependencies"
```

The script path must exist in the project. This example defines the intended contract; validate that your actual script meets it before registration. Add significant supporting files with repeated `--resource <path>` flags. New cards are immediately `active` and searchable; no activation step is required. Creating a tool card through `wolf add --type tool` applies the same path, source digest, name-collision and secret checks as `register`.

Registration stores a reference; it does not copy source into `.wolf/tools/`. When source changes, the card shows a `source_changed` warning and stays active; update the same card explicitly with `--update <name-or-id>` and the current path/options (the ID and `usage_count` are preserved). If the entrypoint path changes and `--run-command` is omitted, the old command is cleared with a warning — pass the new command explicitly when one is needed. The `cwd` is a directory inside the project, `.` means the project root. Older cards pointing into `.wolf/tools/` remain supported. Source digests check the listed files, not the entire environment or side effects.

## Find a tool by the original question

In 5.1.0 a checked answer can help a later session find an English card from a question in another language. After verifying the example above, get the card ID from `wolf tool find check-links`. Run `wolf graph open <id>` and copy `node.revision`. Replace both placeholders below. Confirm only a question the tool answered, with project write permission and no sensitive data.

```bash
wolf wiki confirm --input - <<'JSON'
{"query":"Как проверить ссылки?","id":"<id>","revision":"<revision>","author":"agent:lead","reason":"Verified the checker on a valid link and a broken link."}
JSON
wolf brief --topic "Как проверить ссылки?"
wolf tool find "Как проверить ссылки?"
```

If you see `Empty evidence`, check the card description. If it is empty, repeat the registration command with `--update check-links` and meaningful `--notes`. Read the new revision before confirming.

Look for the same ID and a `confirmed` match. An exact question, title, keyword or alias on a current eligible Wiki page citing the active card can also yield a `citation` match. This does not translate arbitrary questions. A missing ID gives no substitute. Inspect the contract, permissions and files before use.

If the script changes, the Wiki citation may still say `matching` for the card while `source_changed` is true in `wiki open` or on a tool row in `wiki context`. Verify the file, update the card, then recheck the question against the new revision. For linked worktrees, registration also checks the files and working directory in the shared project. If the tool lives only on a branch, keep the paths and test in the handoff and register after integration.

## Use, review and retire

```bash
wolf tool use check-links
```

If a handoff might repeat the accounting step, use `wolf tool use check-links --run-id job-42-1` **instead of** the unkeyed command above. Keep one opaque ID per actual use. Retrying that key leaves the count unchanged while it is among the last 32 distinct keyed uses of this card. Each unkeyed call increments the count.

`tool use` records usage and prints the contract. **It does not execute the script.** Run the actual entrypoint only under the task's permissions and environment.

After real use, leave a significant review in existing memory: a `howto` or `pitfall` note linked canonically to the card — either `--set related.decisions=mem_<tool-id>` or a markdown link `[check-links](mem_<tool-id>)` in the body. A plain mention of the card ID in text does not create a link. A problem goes through `wolf complain --about mem_<tool-id>`; a single complaint or negative review does not change the tool status automatically.

```bash
wolf tool deprecate check-links --reason "replaced by the linter"
wolf tool revive check-links
wolf tool expose check-links
```

`wolf tool deprecate` requires a reason; the card and reason stay in memory (nothing is deleted) and default `wolf tool find` hides them until an explicit filter. `tool revive` returns it to `active`. `wolf tool expose` generates an OpenCode skill from the card after checking `source_digest` (it never executes the script); when the source drifted, it refuses with a hint to `wolf tool register --update <name>`. Exposure never overwrites a user-owned skill or a skill generated from another card, including an existing file that cannot be read for verification (for example, larger than 1 MiB). A deprecated tool's generated skill carries a visible deprecation warning (deprecate and revive refresh it), and re-exposing a deprecated tool requires an explicit `--allow-deprecated`. The generated skill includes the status, tags, run command, working directory and a reminder to check accumulated reviews. Exposure makes the tool discoverable through another channel; it does not grant execution authority. A read-only steward only recommends these actions; the lead applies them. Exact flags: [CLI reference](/guide/cli/command-reference).

Update the delivered project templates with `wolf upgrade --here` or `wolf sync`. `wolf update` is a hidden command for triage fields of a memory object, not a project update.

The search projection is versioned and is refreshed automatically when an existing project opens with a newer Wolf; `wolf rebuild-index` remains a manual repair tool.

## Inspect reuse when useful

`wolf tool stats` shows usage counters, aggregated library counters and, when run records contain the necessary data, a reuse comparison. When `analytics.collect: true` is enabled, Wolf records `tool_searches`, `tool_search_hits`, `tool_search_misses`, `tool_reused`, `tool_updated` and `tool_created` in the existing metrics SQLite database and derives search hit rate and reuse rate from them (see [Telemetry](/guide/telemetry)). `usage_count` establishes that use was recorded, not how much time or money it saved.

The token-weight comparison uses `weighted = input + 0.1 × cache_read + 5 × output`. It compares median weighted usage of tool-marked runs with all recorded runs. At least three usable records are required in each group; a nonpositive overall median does not produce a savings percentage. The groups can overlap and contain different tasks, so the percentage is descriptive rather than a causal estimate.

A local observation can help maintain the tool library without becoming a universal productivity claim. More on data quality and interpretation: [Analytics](/guide/analytics).
