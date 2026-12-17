# Memory: documents, state and experience

Project documents are memory: requirements, architecture, research, plans and instructions remain canonical in their original files. Wolf adds references and native records for decisions, working threads, lessons, rules, tools and agent faces. The search index is derived; it is not the authoritative copy of a document.

You do not need to select memory types to give Wolf a task. The responsible agents preserve significant state and choose the appropriate record. The reference below is for inspection, administration and customization.

Registration is not full ingestion of every file, and storage is not delivery. Context must be selected for the task. Working notes are provisional state, not accepted rules; face mutation, lesson aggregation and document maintenance have different responsibilities.

## Navigate project knowledge

```sh
wolf graph search "worktree isolation"
wolf graph links 'doc:docs/site/guide/read-isolation.md'
wolf graph open 'doc:docs/site/guide/read-isolation.md' --lines 40
wolf brief --topic "worktree isolation"
```

Search returns Markdown sections and memory records with stable IDs for navigation, source revisions and short excerpts. Pass `--history` to include archived and superseded memory in search. `graph links` shows incoming and outgoing links from Markdown links, memory references and existing typed relations. A link can point to an unresolved source, such as a removed heading. Pass the returned `nextOffset` as `--offset` to continue a link list. Run `graph open --revision <revision> <id>` to verify that the source still matches a result. Use `--from-line` with the returned `nextLine` to continue reading.

Regular search, `graph links`, `graph open` and `wolf scan` check for changes in the current worktree. Memory records follow the existing project-wide inspection policy. Topic references in `wolf brief` follow its delivery policy.

For repeated queries, use `wolf graph search "worktree isolation" --indexed` (MCP `mr-wolf_knowledge` accepts `indexed: true` for `search`). Create a snapshot first with a regular search or `wolf scan`. A response marked `snapshot: "unchecked"` may contain outdated documents. Memory search runs as usual. Verify sources with `graph open --revision` before relying on them.

- `wolf graph status` reports the document generation, counts and database size in bytes. Free pages count toward the total and are reusable.
- `wolf graph doctor` checks SQLite integrity and FTS row mappings. Storage by table requires `dbstat`.
- `wolf graph optimize` merges FTS segments. File size may stay the same.
- `wolf graph rebuild` reindexes all documents from source and preserves memory records.

## Project Wiki

Save an explanation and the words another agent might use to find it. The agent writes the summary. Wolf links it to primary sources and indexes it with FTS5.

For example, a Russian query can find an English section about restoring subscriptions through an alias. Run `wolf graph search subscriptions` first. Save the example as `page.json` and replace the example source ID and revision with the exact values from the result.

```json
{
  "id": "wiki:subscriptions",
  "type": "topic",
  "title": "Subscription recovery",
  "summary": "Restore subscriptions after reconnecting.",
  "author": "agent:researcher",
  "sources": [{ "id": "doc:network.md#recover", "revision": "<revision>" }],
  "keywords": ["MQTT"],
  "aliases": ["пропали котировки"],
  "questions": ["Why are quotes missing after reconnect?"]
}
```

```bash
wolf wiki contribute --input page.json
wolf wiki search "пропали котировки"
wolf wiki open wiki:subscriptions
wolf wiki sources wiki:subscriptions
wolf graph links wiki:subscriptions
wolf wiki history wiki:subscriptions --limit 5
wolf wiki status
```

Use `--input -` to read JSON from stdin. Each `fragment`, `topic`, `region` or `overview` needs at least one Markdown document, section or `mem_…` record. Put other Wiki IDs in `related`. Citations support the whole summary. Split independent claims with different evidence into separate pages.

Search covers the title, questions, aliases, keywords and summary. Check the original with `wolf graph open <id> --revision <revision>`. An `unreviewed` page has matching sources but still needs a content review; a Steward review marks the produced revision `reviewed`, and newer revisions return to `unreviewed`. Authors can flag gaps with `partial` and contradictions with `conflicted`. A changed or unavailable source produces `stale`. A source excluded from the current indexed scope is reported as `out_of_scope`; the page is preserved and also becomes `stale` until its source returns or the page is revised. Line numbers refer to the cited revision.

To edit, copy the `page` object, remove `createdAt`, rename `revision` to `baseRevision` and submit the full replacement. If another agent updated the page, reopen it and merge your changes. Use `wiki open <id> --revision <revision>` to read an earlier text.

The local database at `.wolf/memory/wiki.sqlite` survives graph rebuilds. Linked worktrees share pages and verify documents against their own checkout. Only contribute information suitable for the entire project. Wiki pages never become agent instructions automatically.

### How executors contribute

In a full installation, `wolf-knowledge-retrieve` helps executors check existing answers. An executor with a reusable finding follows `wolf-knowledge-contribute` and returns an optional `knowledge_delta` in RESULT. Routine tasks can omit it. After acceptance the lead verifies evidence and project-wide sharing rights, adds the author and submits the packet. Wolf processes explicit JSON and never scans arbitrary conversations.

For example, the subscription page answers a question that search missed. Run `wolf wiki open wiki:subscriptions`, copy `page.revision` into `baseRevision` and save this packet as `delta.json`.

```json
{
  "author": "agent:researcher",
  "knowledge_delta": {
    "contributions": [
      {
        "action": "alias",
        "id": "wiki:subscriptions",
        "baseRevision": "<page revision>",
        "queries": ["Почему перестали приходить котировки?"]
      }
    ]
  }
}
```

```bash
wolf wiki apply --input delta.json
wolf wiki search "Почему перестали приходить котировки?"
wolf wiki pending --limit 10
```

A packet accepts up to four actions with distinct page targets. Existing pages require `id` and `baseRevision`. In `sources` pass only the `id` and `revision` of each primary source.

- `create` takes `id`, `type`, `title`, `summary`, `sources` and optional `keywords`, `aliases`, `queries`.
- `extend` appends a paragraph in `summary` with its `sources`, retaining earlier text.
- `alias` adds `aliases` or `queries`. `link` points to another Wiki page via `target`.
- `correct` and `dispute` queue a `reason` with `sources` for review. A `gap` needs only a `reason` without a page ID.

Receipts report `applied`, `queued` or `duplicate`. Retry uncertain deliveries using the same packet. A conflict rolls back the batch. Reopen the page, check the evidence and submit only the missing changes. Queued proposals appear in `pending` and stay out of page search.

## The eight types

| Type        | What it represents                                     | Where it lives (thread / shared) | Lifecycle                                                            | Fields beyond the basics                                                                                                   |
| ----------- | ------------------------------------------------------ | -------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `rule`      | a standing instruction the agent follows               | — / `shared/rules`               | active, superseded, obsolete, proposed, accepted, rejected, archived | `scope` (project\|global), `applies_to`, `trigger`, `trigger_keywords`                                                     |
| `lesson`    | a pitfall or practice that should resurface later      | `lessons/` / `lessons/`          | full set (active, open, resolved, stale, conflicting, paused, …)     | `trigger_keywords`                                                                                                         |
| `decision`  | a chosen option and the alternatives it beat           | `decisions/` / `decisions/`      | active, superseded, rejected, obsolete                               | `thread` (optional)                                                                                                        |
| `thread`    | multi-step work in progress                            | `threads/<tid>/WORK-THREAD.md`   | active, paused, blocked, waiting_answer, open, completed, archived   | `goal` (required), `current_state`, `next_steps`                                                                           |
| `complaint` | a filed complaint about a rule or playbook             | `notes/` / `shared/complaints`   | open, resolved, rejected, archived                                   | `about`, `rule`, `evidence`, `proposal`, `triage`, `resolution`, `dispatch_ages`, `corroborations`                         |
| `tool`      | a registered script for reuse                          | — / `shared/tools`               | active by default (candidate legacy), deprecated, archived           | `name`, `script_path`, `language`, `contract_*`, `run_command`, `cwd`, `usage_count`, `last_used_at`, `deprecation_reason` |
| `face`      | an agent's playbook as a versioned canon (since 2.17)  | — / `shared/faces`               | active, superseded, archived                                         | `owner_skill`, `version`, `reason` (required), `based_on`, `initiator` — created only via `wolf face`                      |
| `note`      | everything else: observation, context, metric, history | `notes/` / `shared/notes`        | full set                                                             | `facet` (enum, required at add)                                                                                            |

## Which type do I need?

| Situation                                                               | Write          |
| ----------------------------------------------------------------------- | -------------- |
| "The agent must always do X" (or never do X)                            | `rule`         |
| "I hit a pitfall — others should not repeat it"                         | `lesson`       |
| "We chose Y over Z"                                                     | `decision`     |
| "Multi-step work is underway"                                           | `thread`       |
| "Something is wrong with a rule or playbook"                            | `complaint`    |
| "Registering a script for reuse"                                        | `tool`         |
| "An agent's playbook needs a new version"                               | `wolf face`    |
| Everything else — an observation, context, a metric, a piece of history | `note` + facet |

## Working state shared across agents

Use `note/history` for intermediate results, checkpoints and handoffs; `note/context` for the current mandate and hypotheses; and `note/metric` for measurements worth retaining. L0/L1 saves meaningful checkpoints and passes exact IDs with a short relevant summary. L2 returns a message and does not bypass memory permissions by editing `.wolf` files directly.

Working records explicitly use `memory_class: working`, `truth_role: proposed_knowledge`, `lifetime: short_term` (or `session` for disposable context), `review_state: proposed` and `status: active`. These records are neither lessons nor rule proposals. The Steward aggregates `lesson/active` and triages `complaint/open`; `review_state` alone does not add working notes to either queue. Extract a real transferable lesson or rule defect separately, retaining the evidence link.

Link a record to its thread using the supported `related_to` relation and include task/thread IDs and next steps in its body. Do not invent note fields. Lifetime is metadata rather than automatic TTL, and scope is not read access control. After confirmed handoff or completion, the responsible agent archives unnecessary state while retaining the required audit trail and references. Do not inject the entire archive into every worker or replace the four core FULL documents in `docs/dev/` with working notes.

## Facets

A facet is the **character of a record**. The default vocabulary is closed — eight values: `howto`, `pitfall`, `context`, `metric`, `history`, `legacy`, `constraint`, `proposal`.

| Facet        | Character of the record         |
| ------------ | ------------------------------- |
| `howto`      | a proven way to do something    |
| `pitfall`    | a trap to avoid                 |
| `context`    | background the reader needs     |
| `metric`     | a number worth tracking         |
| `history`    | how things came to be           |
| `legacy`     | outdated but still load-bearing |
| `constraint` | a boundary to respect           |
| `proposal`   | a structured proposal           |

`proposal` doubles as the **signal facet**: on non-note core types it marks a structured proposal (`wolf propose`) with a mandatory 5-field contract — `addressee`, `basis`, `proposed_change`, `expected_benefit`, `applicability_bounds`.

Mechanics:

- A facet is **picked from a list** at add time (`--facet`); free input is rejected, and the error enumerates the valid values: `Error: Invalid facet "x" for type "note" (valid values: …)`.
- `facet` is **required for `note`**; on other core types the only allowed value is the `proposal` signal facet.
- The vocabulary is configurable: `facets.character` in `.wolf/config.yaml` accepts 7–10 values — see [Configuration](/guide/configuration).

## Facet colors

In `list`, `search` and `call` output, facets are colorized — **highlighting only**, never a channel of meaning:

- `howto` green, `pitfall` red, `context` blue, `metric` yellow, `history` magenta, `legacy` dim gray, `constraint` cyan.
- Colors render **only in an interactive terminal (TTY)**. Piped and other non-TTY output — what agents consume — is flat text automatically.
- `NO_COLOR` and `WOLF_NO_COLOR` disable them.
- The color map is static in the code, not a config option; custom facets from `facets.character` render without color.

## Thread statuses: blocked, waiting_answer, open

The former types `blocker`, `info-request` and `open-question` are statuses of a `thread` now:

| Status           | Meaning                                     |
| ---------------- | ------------------------------------------- |
| `blocked`        | the thread waits for an external resolution |
| `waiting_answer` | the thread has asked a question upstream    |
| `open`           | an open question with no addressee          |

Resolution goes to `active` (work resumes) or to `archived` (abandoned). The substance — impact and workaround for a block, the text of a question — lives in a note inside the thread with a matching facet.

## Memory in git worktrees

Since 2.16 a linked git worktree shares the memory of the main checkout: the memory root resolves to the common `.wolf/` (via git common-dir), while rendered `.opencode/` files stay local to the worktree. Outside git — or without a common dir — the local `.wolf/` is used as before.

Writes made from a worktree are scoped by default: the object gets `scope: worktree:w-<12hex>` — the worktree's identity, a hash of its real path (since 2.17.1; older name-based `worktree:<name>` objects stay readable). Renaming or moving the copy changes its identity — its earlier records stop being delivered and surface in `wolf doctor` as orphaned scopes. Delivery in `wolf call` and `wolf brief` filters worktree-scoped records. Inspection commands see project-wide memory records (see [Read Isolation](/guide/read-isolation)). Universal facts opt out explicitly: `wolf add --scope main`. Delivering scoped objects to the main checkout is an explicit command — and a legacy name-based scope that matches several worktrees resolves to an honest conflict, not a silent guess:

```bash
wolf promote my-feature   # scoped objects of the worktree become main
```

Related paths (`related.files` / `related.docs`) are normalized to project-relative at write time; an absolute path outside the project is rejected. Orphaned scopes of removed worktrees surface as a doctor finding — cleanup stays with the owner (no auto-deletion).

## Reading pre-2.13 data

An existing installation keeps working without any migration — old data is read through aliases:

- old frontmatter types are displayed as their new equivalents following the migration map (`blocker` → `note` + facet `pitfall`, and so on);
- the old directories (`documents/`, `sessions/`, `councils/`, `escalations/`, `calls/`, `playbooks/`, `blockers/`) remain read roots; the first update of an object moves it to its new path.

The full map and the migration flow: [Migration to 2.13](/guide/migration-2.13).

## Record identifiers

A new record gets its id at creation: `mem_<YYYYMMDD>_<english-slug>_<hash6>`. The slug is supplied by the creating agent — `wolf add --slug release-plan`, or the `slug` field of the MCP `add` tool — because Wolf is local-first and does not call a translator from the CLI. The command validates the format (lowercase `a-z0-9` and dashes), normalizes case and separators, and never transliterates a title. Without a valid slug the id is built as `mem_<YYYYMMDD>_<hash6>` — without words. A slug that is present but invalid (Cyrillic, punctuation) warns on stderr; an omitted slug is silent — the wordless id in `Created memory object:` is the signal, and passing `--slug` is how you name the record.

The hash is deterministic: the same slug on the same day produces the same id, which makes ids predictable and repeatable.

Choosing a slug: short English words joined by dashes (`release-plan`, `cache-pitfall`, `upgrade-report-ux`). Upper case and underscores are normalized (`Release_Plan` → `release-plan`); Cyrillic and punctuation are not transliterated but rejected. Two lines show the whole difference:

```text
wolf add --type lesson --title "Cache breaks CI" --slug cache-pitfall
Created memory object: mem_20261106_cache-pitfall_821d42      ← named

wolf add --type lesson --title "Кэш ломает CI"
Created memory object: mem_20261106_f60f73                     ← no slug: id without words
```

A genuine collision of two different records gets a deterministic `-2`, `-3` suffix; repeating the same title and type with the same slug (or with none) produces the same id and is refused with a hint (`wolf edit` / `wolf supersede` / another `--slug` or `--title`), because that is a duplicate. Content is not compared: a new record with the same title needs another `--slug` or `--title`. Flows that legitimately produce several records under one label (complaints about the same rule, session wrap-ups, council records) distinguish them by their content, so each one gets its own id. Existing ids are never renamed: older transliterated ids remain readable, searchable and linkable, so a mixed-looking memory is expected, not a migration debt.

## Examples

```bash
# everyday capture: a note with a facet
wolf add --type note --facet pitfall \
  --title "SQLite WAL breaks on NFS mounts" \
  --body "WAL needs shared memory; keep the index on local disk." \
  --tags "sqlite,ops"

# multi-step work: a thread (goal is required)
wolf thread add --title "Release 2.13" \
  --goal "Ship the taxonomy wave" \
  --current-state "Docs in progress" \
  --next-steps "finish memory guide,run checks"

# a lesson that should resurface on related work
wolf add --type lesson \
  --title "Run wolf search before writing new scripts" \
  --body "A similar script often already exists in tool memory." \
  --set trigger_keywords="[script,tool,rewrite]" --confidence medium

# facet is a first-class filter
wolf list --type note --facet pitfall
```

Full flag lists: [CLI reference](/guide/cli/memory).

## Appendix: Object lifecycle

Every object carries a status from a union of **18 statuses** — the 16 general ones plus `blocked` and `waiting_answer`, which are thread-specific (see [Thread statuses](#thread-statuses-blocked-waiting-answer-open)):

`active`, `open`, `resolved`, `stale`, `conflicting`, `superseded`, `archived`, `paused`, `completed`, `answered`, `rejected`, `obsolete`, `proposed`, `accepted`, `candidate`, `deprecated`, `blocked`, `waiting_answer`.

Transitions (mirroring `ALLOWED_TRANSITIONS` in the code; the effective set for a type is this matrix intersected with the type's declared lifecycle):

| From                                                            | To                                                                                                                                                             |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`                                                        | `stale`, `superseded`, `archived`, `conflicting`, `completed`, `resolved`, `obsolete`, `answered`, `deprecated`, `paused`, `blocked`, `waiting_answer`, `open` |
| `open`                                                          | `resolved`, `rejected`, `archived`, `answered`, `active`                                                                                                       |
| `resolved` / `completed` / `answered` / `rejected` / `obsolete` | `archived`                                                                                                                                                     |
| `stale`                                                         | `active`, `archived`                                                                                                                                           |
| `conflicting`                                                   | `active`, `archived`                                                                                                                                           |
| `paused`                                                        | `active`, `archived`                                                                                                                                           |
| `blocked`                                                       | `active`, `archived` — thread: work resumes or the thread is dropped                                                                                           |
| `waiting_answer`                                                | `active`, `archived` — thread: the answer arrived or the question is withdrawn                                                                                 |
| `proposed`                                                      | `accepted`, `rejected`, `archived`                                                                                                                             |
| `accepted`                                                      | `active`, `obsolete`, `archived`                                                                                                                               |
| `candidate`                                                     | `active`, `deprecated`, `archived`                                                                                                                             |
| `deprecated`                                                    | `active`, `archived` (tool revival)                                                                                                                            |
| `superseded` / `archived`                                       | terminal — no transitions                                                                                                                                      |

For a `thread` (lifecycle: `active`, `paused`, `blocked`, `waiting_answer`, `open`, `completed`, `archived`) the effective transitions are: `active` → `paused` / `blocked` / `waiting_answer` / `open` / `completed` / `archived`; `paused` / `blocked` / `waiting_answer` / `open` → `active` or `archived`; `completed` → `archived`.

Moving an object:

```bash
wolf transition mem_001 accepted        # explicit transition (default actor: user:cli)
wolf supersede mem_001 mem_002          # mem_001 replaced by mem_002
wolf get mem_001 --latest               # follow the superseded_by chain to the current object
```

`wolf supersede` validates both ids, marks the old object `status: superseded` with `superseded_by: <newId>`, writes a `memory.superseded` event (actor `system:wolf`) and reindexes. `superseded` and `archived` are terminal — the only way "back" is a new object.

### Status glyphs

A status is always read from the node shape plus its label — color is only secondary reinforcement. The same eight glyphs are used across the docs, the CLI and the home terminal:

| Glyph                                                                                                                         | Status      | Meaning                               |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------- |
| <span class="wolf-glyph wg-active" aria-hidden="true">──●</span>                                                              | ACTIVE      | live, in force                        |
| <span class="wolf-glyph wg-verified" aria-hidden="true">──✓</span>                                                            | ACCEPTED    | checked against evidence              |
| <span class="wolf-glyph wg-proposed" aria-hidden="true">──◆</span>                                                            | PROPOSED    | draft, awaiting review                |
| <span class="wolf-glyph wg-blocked" aria-hidden="true">──×</span>                                                             | OPEN        | needs attention — blockers, questions |
| <span class="wolf-glyph wg-stale" aria-hidden="true">──○</span>                                                               | STALE       | no recent payoff, decay candidate     |
| <span class="wolf-glyph wg-superseded" aria-hidden="true"><span class="wg-old">○──</span><span class="wg-new">●</span></span> | SUPERSEDED  | replaced by newer, chain              |
| <span class="wolf-glyph wg-archived" aria-hidden="true">──□</span>                                                            | ARCHIVED    | terminal, kept for history            |
| <span class="wolf-glyph wg-conflict" aria-hidden="true">●╱●</span>                                                            | CONFLICTING | two objects claim the same truth      |

## Appendix: Governance axes

Three axes keep accumulated knowledge honest:

| Axis           | Values                                                            | Meaning                                                            |
| -------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| `memory_class` | `working` \| `canonical`                                          | working state vs established canon                                 |
| `truth_role`   | `proposed_knowledge` \| `accepted_knowledge` \| `source_of_truth` | epistemic weight; `agent:*` actors default to `proposed_knowledge` |
| `lifetime`     | `long_term` \| `short_term` \| `session`                          | how long the object should matter                                  |

Together with the lifecycle this is what keeps stale knowledge visible and superseded knowledge reachable but out of the way — and nothing agent-written poses as source of truth by default.

## Appendix: Injections

`wolf call` is the cold-start mechanism that delivers relevant knowledge into a session:

1. **Base:** all active `call-injection` objects — the pre-2.13 type or its 2.13 form, a note with `alias_origin: call-injection`.
2. **Topic mode** (`--for <topic>`): trigger_keywords matched against topic tokens, with an FTS fallback over the index (limit 10). Active `lesson` and `rule` objects with matching trigger_keywords join in. If nothing matches, a fallback delivers up to 3 rules without keyword match.
3. **Thread mode** (`--thread <id>`): adds all active rules with `scope: project` plus the active blockers of that thread.
4. **Ranking:** blocks are ordered by `finalScore` (importance, confidence, recency of `updated_at`).
5. **Budget:** `--compact` without a number caps delivery at 1200 chars; `--compact <n>` caps at N; without the flag there is no limit. Anything over budget is truncated.
6. **Result:** `{ blocks, truncated, deliveredIds }`.

```bash
wolf call                       # everything active
wolf call --for vitest          # topic-matched injections
wolf call --thread mem_20260831_docs --compact   # thread mode, 1200-char budget
```

The same mechanics power agent-side delivery: MCP-exposed memory plus platform integrations keep a session from starting blind.

## Steward review

After a milestone the lead can request one bounded review. Read the queue without advancing the learning cursor.

```bash
wolf steward status
wolf steward worklist --limit 5
wolf steward run --trigger milestone --limit 5 --seconds 120 --tokens 4000
wolf steward history --limit 10
```

The current harness assigns one read-only worker when `dispatch` is true. It must enforce time and generation limits and pass the child environment. The CLI bounds the packet and starts no model. Use `manual` on request, `queue` for five or more open proposals and learning signals combined, or `critical` for disputes involving active rules or decisions. Ranking covers a window of 20 proposals, 20 pages and up to 20 due signals. Use `--skip` with `nextSkip` inside the window and `--offset` with `nextOffset` for the next Wiki window. Learning signals follow their own cursor.

The lead verifies evidence and submits `wolf steward review --input review.json`. Provide `author`, `reason` and one of the following.

- A pending `key` closes the proposal. Explain the decision. For a correction on the same base include the replacement `page`.
- A full existing `page` follows the contribution format above with matching author and `baseRevision`. To merge, retain the source IDs of both pages and include `merge` with the duplicate's `id` and `revision`. Opening its old ID shows `mergedInto`.
- An `undo` event number restores earlier content in new revisions if neither head has advanced. A reopened proposal retains its original base. Resolve an obsolete key separately from editing the current page.

```json
{ "author": "agent:lead", "reason": "The original examples cover a separate protocol.", "undo": 7 }
```

Review does not acknowledge lessons or complaints. Verify the processed prefix with `wolf learn due` before advancing the cursor. Binding changes need owner approval. Set `WOLF_STEWARD=off` to disable assignments and review writes. History remains readable.

## Knowledge Atlas

When a task names a symptom, start with its terms. Replace REGION with a returned ID.

```bash
wolf wiki map --query "transaction retries"
wolf wiki regions
wolf wiki map --region REGION
wolf wiki dependencies --region REGION
wolf wiki coverage
wolf wiki gaps
```

Regions can overlap. A folder, shared link, component or active constraint yields a candidate. Wiki regions, topics and overviews retain their page IDs. Verify rules, decisions and documents via `wolf graph open <id> --revision <revision>`. Dependencies reflect document links and related pages. A link alone cannot establish a runtime dependency.

Coverage counts unique documents cited by at least one complete, unconflicted page with matching source revisions. Isolation means no detected connection beyond folder membership. Pass `nextOffset` as `--offset` to continue. Use `--indexed` for cached documents when stale results are acceptable. Memory and Wiki metadata are still read. At a milestone, send a candidate ID and supporting citations as a Wiki gap for Steward review.

## Adaptive retrieval

```bash
wolf wiki context "Replace SQLite driver and preserve compatibility" --budget 2500
```

The response ranks documents, current memory and Wiki hints. Inspect `via`, follow region IDs with `wolf wiki map --region` and check decisive evidence with `wolf graph open <id> --revision <revision>`. The budget estimates three UTF-8 bytes per token. A truncated packet may omit evidence. Use `--mode fts|graph|wiki|questions|adaptive|vector|hybrid` to compare rankings; `vector` and `hybrid` fall back to `adaptive` while the embedding worker is busy or the model is unavailable.

After a failed search, the lead can verify a primary source and run `wolf wiki confirm --input -`. Supply JSON with `query`, source `id`, `revision`, `author` and `reason`. Use a sanitized question. These fields persist in the project's shared Wiki database. Wolf checks the revision. The lead checks the meaning. The normalized question receives an exact-match boost for that revision only. Use Wiki aliases and questions for alternate wording.

## Collective Intelligence

For a change the lead shows one input, baseline and expected result before editing. The developer runs that case, refines the output and checks a boundary. The lead compares fresh evidence with the original expectation. A small fix can use one brief example.

Use `wolf wiki context` once for a cross-source question. Open primary evidence before relying on a summary. After acceptance, preserve reusable discoveries with `wolf wiki apply`. For an evaluated page send one outcome through `wolf wiki feedback --input -`. Supply `id`, `revision` and `signal` (used, helpful, insufficient, irrelevant, outdated or incorrect). The same page, revision and signal are recorded at most once per UTC day, so a repeated or uncertain call is harmless; distinct signals count separately. Record a missing answer as a gap.

`wolf wiki signals` shows current revisions over 30 UTC days. Negative reports enter the Steward worklist for independent verification. They never authorize edits or increase ranking. The lead starts one bounded review at a checkpoint and verifies the result. The host enforces roles and model limits.

MCP tool `wiki` accepts the same Wiki actions, including `context`, `confirm`, `map`, `regions`, `dependencies`, `gaps`, `coverage`, `feedback` and `signals`. Use a nested request for Steward work.

```json
{ "action": "steward", "input": { "action": "worklist", "limit": 5 } }
```

Restart the MCP server and start a fresh agent session after upgrading. Embeddings remain opt-in. When the embedding worker is busy, search falls back to adaptive.
