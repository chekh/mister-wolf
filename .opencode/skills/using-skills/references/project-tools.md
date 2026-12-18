<!-- wolf:rendered base=project-tools.md set=5.1.0 -->
# Project tools and Wolf cards

Loaded by the lead or an executor creating, saving or updating a tool: relevant rules and the
exact contract, not the whole catalog.

## Before repeating a procedure

For direct work and TASKs, include inline scripts, shell pipelines and SQL.
Check the card and the project's existing sources before writing. Reuse an
applicable method. Update an existing tool when its contract still fits. Keep
a one-off observation in the task. Save a repeatable diagnostic with a known
input, expected result and boundary. A reusable method may need only a cited
Wiki note. Avoid registering throwaway code, private data or secrets.

In a linked worktree, registration checks the shared checkout too. If the
entry point, resources or working directory are unavailable there, preserve
the paths, revision and check in the handoff. Register after integration and
verify from a fresh process. Keep a single owner of usage accounting. After
a real reuse run `wolf tool use <id> --run-id <opaque-id>`. Reuse that key on
retry, including after handoff. The last 32 keyed uses per card are protected.
Without the option each call counts. Search and registration never count.

## Placement and registration

Use the project's established permanent directory for auxiliary tools. If there is none, the
lead picks and creates one, asking the user on substantial ambiguity. The path is recorded in
memory and not agreed again. The directory stays apart from product functionality; service
procedure dependencies are explicit, and product components stay in the product structure.

A tool may include one or more files, resources and dependencies in whatever language suits the project. Sources live in the project's Git. A Wolf card records purpose, when to apply,
relative entry point, tags, run command (`--run-command`) and working directory (`--cwd`, inside
the project; default project root), input and output, environment, side effects and the
basis for verification. `wolf tool register` (synonym `add`) stores a reference, not a second
copy; an old file in `.wolf/tools` may stay at its path. A new card is immediately `active`;
`candidate` remains only for legacy cards and no activation step is required. `run_command` and
`cwd` are text metadata printed by Wolf: Wolf does not execute the script or its command.
Update a known card the regular way, keeping its ID and usage counter; never duplicate it or
use `--force` instead of finding an analogue. Check a new command or field in current CLI/help
first.

## Cycle: register → find → use and review → update/deprecate

1. **Register.** Save a reusable script in the project's Git and register it:
   `wolf tool register <path> --name <name> --language <lang> [--tags a,b,...]
   [--run-command "<text>"] [--cwd <path>] [--contract-in ...] [--contract-out ...]
   [--contract-env ...] [--notes ...]`. Significant supporting files use repeated `--resource`.
2. **Find.** Before repeatable work and before writing a new script, search the library with
   `wolf tool find <query>` (filters `--tag`, `--status`, `--include-deprecated`, `--limit`)
   and `wolf tool list`. Natural-language queries are supported: `find` relaxes from exact
   names/paths/tags and strict full-text match to significant words, related files and linked
   reviews/complaints. By default `find` shows active and legacy `candidate` cards;
   `deprecated` and `archived` are hidden until requested explicitly. Do not search the whole
   catalog for every command. Check applicability, versions of significant files, cwd,
   resources and rights; a change in unrelated files does not void all evidence. Read the
   `Warnings` line: `source_changed`, an open complaint, a negative review or a deprecation
   reason. A missing path or stale card is a constraint, not a reason to make another copy;
   refresh the card with `--update` (until then `use`/`expose` refuse with a hint to
   `wolf tool register --update <name>`). Keep the source when registration fails.
3. **Use and review.** `wolf tool use <name-or-id>` without a key increments `usage_count`
   and `last_used_at` and prints the contract reminder. It does not execute the script and
   creates no review. A real run by a permitted means returns its own outcome and evidence.
   After a significant experience, leave a review in existing memory: a `note` with facet
   `howto` or `pitfall` linked canonically to the card — either
   `--set related.decisions=mem_<tool-id>` or a markdown link `[tool](mem_<tool-id>)` in the
   body; a plain `mem_<tool-id>` mention does not create a link. For a problem that needs the
   lead's decision, file a complaint: `wolf complain --about mem_<tool-id> --rule ...
   --evidence ... --proposal ...`. A single complaint or negative note does not change the
   tool status automatically.
4. **Update, deprecate, revive.** Modify the script in place and refresh the same card with
   `wolf tool register <path> ... --update <name-or-id>`: the ID, status and usage counter
   survive. If the entrypoint path changes and `--run-command` is omitted, the stale command
   is cleared with a warning; pass the new command explicitly when one is needed. Deprecate
   only by explicit decision with a reason: `wolf tool deprecate
   <name-or-id> --reason "<text>"`; the card and reason stay in memory and are never deleted,
   and `wolf tool find` hides them by default until `--include-deprecated` or an explicit
   `--status`. `wolf tool revive <name-or-id>` returns a tool to `active`. `wolf tool expose
   <name-or-id>` generates `SKILL.md` after checking `source_digest`; it never executes the
   script, never overwrites a user-owned skill or another card's generated skill, and requires
   `--allow-deprecated` for a deprecated tool. A generated skill of a deprecated tool carries
   a visible deprecation warning (deprecate/revive refresh it). A read-only steward only
   recommends these actions; the lead or another authorized executor applies them.

## What to save

tmp is acceptable for one-off trials. A script needed for reuse, reproducing a result or
continuation is saved before the task ends. Register it when the shared files are ready.
The name "temporary" cancels no
dependency, and one reference to tmp is not enough. A one-off command with no further value
needs no packaging or card.

If scripts were created, the executor briefly returns purpose, path, verification and need.
The lead checks the registration receipt or hands off the pending registration and paths
when integration or permissions block it. Git diff does not see every tool
created in tmp. Filling in an already permitted tool is part of completion, not a new
agreement. A substantial expansion of automation is the owner's decision.

## Quality

A tool must be lightweight, clear and reusable where possible: sufficient dependencies,
parameters for known repetitions, clear results and errors, a check of purpose and substantial
risks. Do not build a universal product out of every trial.
