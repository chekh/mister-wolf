# Artifact Pipeline

Every feature in a Wolf-driven project lives as documents, not as tribal knowledge. The artifact pipeline is the document conveyor a feature passes through: `requirements.md` → `design.md` → `test-plan.md` → `plan.md`, kept together in a dated folder `docs/dev/<YYYY-MM-DD>-<slug>/`. Two more locations complete the picture: a wave file collects what a release wave ships, and the roadmap folder `docs/dev/roadmap/` holds the long-horizon entries.

Nothing in the pipeline is "done" because an agent wrote it — it is done when it passed the gates.

## From a preview to a check

Suppose a journal shows three characters and the archive keeps the full message. Before writing code, show the owner input `abcd`, preview `abc` and archive `abcd`. Decide whether truncation needs a marker. The input `abc` alone cannot distinguish these policies.

Keep the rule and example link in requirements, the component sketch in design, the assertion in the test plan and dependencies in the plan. A small fix can use one pair in its brief. At closure reconcile the current product guide and keep the reason in the change history.

To try the optional check, create `plan.md` in an empty directory with the single block below. Use one root, `parent` for ownership and optional `"depends":["id"]` for cross-branch prerequisites. Paths start at the working directory. Give each task a separate output file.

````md
```wolf-tree
[
  {"id":"report","req":"REQ-01","input":"fixtures/in","expected":"fixtures/report.json","actual":"run/report.json","mode":"json"},
  {"id":"preview","parent":"report","req":"REQ-01","input":"fixtures/in","expected":"fixtures/preview","actual":"run/preview","mode":"exact"}
]
```
````

```bash
mkdir -p fixtures run
printf abcd > fixtures/in
printf abc > fixtures/preview
printf '{"preview":"abc","archive":"abcd"}' > fixtures/report.json
wolf verify-artifacts plan.md --prepare
```

Set the shell variable `DIGEST` to the returned `digest` and retain it in the check record. This demo uses Node.js to generate outputs. Use your own runner and a fresh output directory in a project.

```bash
node -e 'const fs=require("fs"),archive=fs.readFileSync("fixtures/in","utf8"),preview=archive.slice(0,3); fs.writeFileSync("run/preview",preview); fs.writeFileSync("run/report.json",JSON.stringify({archive,preview}))'
wolf verify-artifacts plan.md --baseline "$DIGEST"
```

Expect `compared` with `preview` before `report`. Edit `run/preview` and repeat the comparison to see a nonzero exit. The `exact` mode compares bytes. The `json` mode compares Node.js JSON values including array order. The check never runs code from the plan. Verify freshness and unseen cases separately. Review any change to the expected output independently.

## What it is

The pipeline is a set of feature documents moving through statuses under owner and lens gates. A feature folder starts with a scaffold command and grows through review; `wolf sync` keeps the indexes current (a deprecated alias since 2.19.0 — the alias remains the index regenerator); `wolf doctor` lints the result. The conveyor covers:

- the feature folder `docs/dev/<YYYY-MM-DD>-<slug>/` with the four core files;
- the wave file of the current release wave;
- the roadmap folder `docs/dev/roadmap/`.

## Commands

Four commands run the conveyor — and since 2.17.1 the writing session holds a single-writer claim first:

```bash
wolf claim acquire dev:<date>-<slug>  # own the artifact — scaffold refuses without it
wolf scaffold artifact <slug>         # create docs/dev/<YYYY-MM-DD>-<slug>/ with the four core files
wolf scaffold artifact <slug> --fix   # fix profile: requirements.md + plan.md only
wolf sync                             # regenerate indexes — idempotent
wolf doctor                           # lint the documents
```

FULL creates requirements, design, test-plan and plan. Use pre-requirements for a future discussion that needs a handoff. Start the package CR log on the first change request. If the folder already exists (for example a brainstorm wrote `pre-requirements.md` the same day), the command tops it up: it adds only the missing documents and never overwrites an existing one. The folder is derived from the current date and the slug, so a package started on an earlier day is not topped up — continue it by hand or start the new date's package deliberately. When every file is already present the command reports that there is nothing to add.

The claim is the conveyor's write lock: two agents editing the same feature folder would silently overwrite each other, so `wolf scaffold artifact` refuses with `No claim held` until your session owns the claim for the artifact id — the refusal names the exact `claim acquire` command. When the writing session is done, release the claim (`wolf claim release dev:<date>-<slug>`) or hand it over (`--transfer-to <actor>`); `wolf claim list` shows who holds what. A claim expires after 24h, so a crashed session does not lock the folder forever.

`wolf sync` generates `docs/dev/INDEX.md` — a table of features plus a "Waves" section — and `_index.md` files inside the design and plan subfolders. Running it again changes nothing. (Deprecated as a base-set command in 2.19.0 → `wolf upgrade --here`; index regeneration is why the alias still exists.)

`wolf doctor` reports document findings in its `## Artifacts (docs/dev)` section (see [Platform & Maintenance](/guide/cli/platform)). The finding classes:

- duplicate REQ/NFR ids;
- broken references to REQ ids;
- a REQ without acceptance criteria or without a Source;
- a `[НЕОПРЕДЕЛЕНО]` ("undefined") marker inside an approved document;
- a CR entry without downstream artifacts, a CR number that is not `CR-<YYYY-MM-DD>-NN`, or a CR without an approver;
- downstream statuses reset after an upstream edit;
- duplicate requirements;
- duplicate roadmap entries;
- folder readiness — missing files of the set;
- ghost skills — listed in the set but absent from memory.

## Artifact statuses

Each artifact moves through exactly three statuses: `draft → review → approved`. That is the whole board — there is no kanban, no columns, no wip limits. The status answers one question: has this document passed its gates yet?

## Gates

Gates decide every transition. The owner approves `requirements.md`; ADR cards inside `design.md` get a separate owner sign-off; the next stage opens only after the previous stage is approved. Lenses review file pairs:

| Lens         | Reviews                  | Pair            |
| ------------ | ------------------------ | --------------- |
| Completeness | requirements             | requirements.md |
| Consistency  | design                   | design.md       |
| Conformance  | plan ↔ design            | plan.md         |
| AC coverage  | test-plan ↔ requirements | test-plan.md    |

Security is a strictly optional lens — it is not in the default set. Add it deliberately when the feature warrants it.

## Evolution

Approved does not mean frozen — it means changes now have a price. A change enters through `change-request.md` as a numbered entry `CR-<YYYY-MM-DD>-NN`. Write each entry in the established block form: an ID heading `### CR-<YYYY-MM-DD>-NN — <title>`, a what-and-why paragraph, and the fields on separate lines — `- затронуто:` (the affected REQ/NFR), `- утвердил:` (the approver) and `- downstream:` (the artifacts to regenerate). The request then updates `requirements.md`, and the downstream statuses reset to `draft` so they earn their approval again. The flow is: remark → change request → requirements → design → test-plan → plan.

`change-request.md` is a separate document and not the same thing as the "Change log (CR)" section inside `requirements.md`: that section records changes to the requirements themselves, while `change-request.md` records requests that may touch any document of the package. The `wolf doctor` lint enforces the mechanics on both and accepts both entry shapes: the scaffold's block form and the legacy one-liner (`- CR-<YYYY-MM-DD>-NN: …`), so older documents stay lint-clean. A CR without its downstream list, stale downstream statuses, a malformed CR number or a CR referencing a REQ that does not exist all surface as findings. New scaffold packages come out in the block form; existing documents are never rewritten by force.

## Language discipline

`requirements.md` is written in the owner's language, without jargon — it must survive being read by a non-programmer. The technical artifacts (`design.md`, `plan.md`, `test-plan.md`) are written in technical language, with a glossary where terms need it. The translation happens at the design stage, once, not in every conversation.

## Skill axes and the default set

Two axes grow the skill set around the pipeline:

- **Artifact axis** — a new artifact type gets its own skill that teaches agents how to produce it.
- **Disciplinary axis** — a repeatedly breached discipline gets an enforcement skill; the detector is the complaint loop ([Learning Loop](/guide/feedback)).

The default set ships 36 skills (verified against `templates/base/skills` in the package; the set itself is described in [Base Set](/guide/base-set)):

| Skill                            | Axis         | Purpose                                                                                        |
| -------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `wolf-brainstorm`                | artifact     | structured dialogue before creative work → requirements.md                                     |
| `wolf-design`                    | artifact     | design phase with ADR cards → design.md                                                        |
| `wolf-plan`                      | artifact     | zero-context plans where every task is a worker brief → plan.md                                |
| `wolf-testplan`                  | artifact     | test plan derived from requirements AC → test-plan.md                                          |
| `receiving-code-review`          | disciplinary | apply review feedback with technical rigor, not blind compliance                               |
| `writing-skills`                 | disciplinary | create, edit and verify skills before deployment                                               |
| `test-driven-development`        | disciplinary | red-green-refactor before implementation code                                                  |
| `verification-before-completion` | disciplinary | run the checks before any "done" claim                                                         |
| `using-git-worktrees`            | disciplinary | isolated worktrees for feature work                                                            |
| `finishing-a-development-branch` | disciplinary | choose the integration: merge, PR or cleanup                                                   |
| `using-skills`                   | workflow     | load the process skill before responding or acting                                             |
| `wolf-work-strategy`             | workflow     | choose the route, an early question, and sufficient depth                                      |
| `wolf-git`                       | workflow     | Git task stages and the shipped collaboration policy                                           |
| `requesting-code-review`         | workflow     | verify work against requirements before merging                                                |
| `wolf-debug`                     | workflow     | root-cause before fixes                                                                        |
| `wolf-execute`                   | workflow     | flat linear execution fallback                                                                 |
| `wolf-explain`                   | disciplinary | clear explanations of results and limitations to the user                                      |
| `wolf-user-report`               | artifact     | human reports: content, HTML/CSS and reusable project templates                                |
| `wolf-document-readability`      | workflow     | readability editing of a finished document before content review                               |
| `wolf-handoff`                   | workflow     | continue in a fresh session without losing progress                                            |
| `wolf-review`                    | workflow     | multi-lens document review                                                                     |
| `wolf-sdd`                       | workflow     | subagent-driven development                                                                    |
| `wolf-release-docs`              | workflow     | release documentation pass: coverage map, EN/RU, generated pages                               |
| `wolf-skill-intake`              | workflow     | connect external skills through the intake loop with the owner gate                            |
| `wolf-software-design`           | workflow     | engineering method inside wolf-design: boundaries, contracts, dependencies and state ownership |
| `wolf-code-craft`                | disciplinary | full implementation of the assigned behavior with readable means and no unnecessary complexity |
| `wolf-code-simplify`             | disciplinary | targeted simplification of a named complexity with the contract preserved, assigned separately |
| `wolf-feedback`                  | workflow     | role-scoped question, friction, complaint and bounded session diagnosis                        |
| `wolf-visual-dialogue`           | workflow     | visual discussion, feedback and an agreed standalone document                                  |

The engineering route rides the existing conveyor: `wolf-software-design` appears inside the design stage, `wolf-code-craft` at the implementer's task, and `wolf-code-simplify` only as a separately assigned simplification. None of them adds an artifact to the pipeline or a stage to the conveyor, and simplification is not an automatic extra round after every edit — the implementer removes the surplus complexity inside the current mandate. Documents and operations without a software implementation get no engineering set.

Two things are deliberately not in the default set. Security is an optional lens, switched on per feature. Capability skills from the outside world — external knowledge and tools — arrive through [Skill Intake](/guide/skill-intake), never pre-installed.
