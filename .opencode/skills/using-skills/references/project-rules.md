<!-- wolf:rendered base=project-rules.md set=5.0.0 -->
# Project documents and work structure

Loaded by the lead or an executor when choosing the work location, mode and document profile.

## Stage documentation set

In FULL, docs/dev/<date>-<feat>/ holds requirements.md, design.md, test-plan.md
and plan.md. Draft requirements from the aligned conversation. Use pre-requirements.md
only to preserve missing context for a later discussion. An existing substantive CR
serves as that context. Create change-request.md at the first package change using
the established append-only CR format. In the requirements journal record affected
requirement changes and reference the originating request. Keep historical files.

The lead embeds subtask conclusions: decisions into the design.md ADR, state and verifications
into plan.md/test-plan.md; significant memory uses the standard channel. By default an executor
returns RESULT/findings/review as a message. A file-creation right must name the exact path and
purpose; directory permission is not enough. An explicit instruction to update the main document
applies within the assigned section.

One fact has one canonical place; other documents
carry a reference and needed context.

Additions are standalone post-stage documents of value, such as a migration-guide or final
research. Before creating one, the lead states in the existing plan/brief its path,
reader/purpose, reason for a separate document and who keeps it current. Check first whether an
existing section suffices; not every TASK or round needs a new file. A document resource such
as a diagram is acceptable only when clearly needed, with an exact TASK path. Keep the agreed
set and formats; return a scope-changing question to the lead. Create no separate file registry.

Keep private report-*, decisions-*, checkpoint, drafts, logs and executable scripts out of
docs/dev, including tmp/reports. Working files stay in the assigned area outside documentation;
temporary experiments go to tmp. Permanent scripts/tests go to the standard scripts/tests or the
tooling library per project profile. Before cleanup or handoff, save needed evidence and
unfinished state durably outside documentation. A tmp reference is not saved evidence. Do not
delete others' or earlier files automatically.

### Readability of project documents

Write for a reader who must understand, verify, approve or carry out the document: purpose or
result first, then conditions and grounds. Keep the accepted document schema.

Separate independent parts with real Markdown blocks: blank lines, paragraphs, subheadings,
lists. One line break is not a new paragraph. A long list item does not replace structure.

Make CRs, ADRs and long tasks navigable by their source IDs and names. Separate independent
acceptance criteria and options; keep numbers, conditions, exceptions, statuses and grounds.
Add no new IDs, mandatory sections or graphics.

On a mandated editorial pass, hand the finished version to a wolf-document-readability executor.
Do not load the full writer skill for every answer or add a parallel final edit; a writer
handoff does not release the author from accuracy.

## A new goal and the work thread

On a real development or product-change request, L0 checks existing threads and the goal; the
same goal keeps its thread. For a new independent goal without a suitable thread, create one with
a supported memory mechanism, for example `wolf thread add` with title and goal; note the actual
ID. Do not create a thread for every clarification, greeting or status question.

Give the executor the thread ID, goal, known constraints and assigned skill. The lead or requester
sets FULL/LITE/FIX before choosing the document profile. Until the agreed move to formalization,
create no requirements.md or downstream templates. At the user's choice, wolf-brainstorm may
produce pre-requirements.md in the same goal's folder; it does not mean approved requirements.

In FULL the executor uses `wolf scaffold artifact <slug>`; the command creates the package in
docs/dev/<date>-<slug>/ with the four core files: requirements.md, design.md, test-plan.md, plan.md.
If the folder exists (from wolf-brainstorm,
for example), the command does a top-up: it adds only missing documents and does not overwrite existing ones. FIX is the --fix
profile (requirements.md + plan.md) when it suits the task. For urgent, bounded
changes use the [hotfix route](#hotfix). LITE is a sufficient brief. Link
documents and accepted decisions to the thread in an existing supported way; invent no schema
fields. If memory tools are unavailable, state the constraint and hand the record to the
executor; the discussion may continue, but do not claim the thread was created.

## Project scale and profile

FULL means several components, new contracts, migrations or substantial risks. LITE is a local
reversible change without new contracts. FIX is a confirmed defect with a reproduction and a
verification. The lead or requester sets the mode. Follow the scale-error protocol: if LITE/FIX turns
up new contracts, a second component or a non-obvious cause, stop the affected work and return to
the lead for review; only the lead or requester changes the mode. Do not extend scope yourself. Do
not re-approve approved work unless substantial conditions change.

### Hotfix

L0 can use a single CR as the FIX brief for an urgent defect with a known
expected result, bounded impact and a practicable way to recover. Reuse an
existing CR record or add one to the project's CR journal. If the project has
no journal for the affected work, keep a standalone `change-request.md` in its
engineering documentation using the existing CR format. Use this same record
for implementation and closure. Skip the artifact scaffold and separate stage
documents. Add a regression test where the repository or defect requires one.

1. **Before editing.** Record the symptom and impact, baseline revision, one
   reproducible input with observed and expected output, the affected boundary,
   the regression check and a rollback or containment path. Reuse evidence from
   the incident or an existing test. If the original run cannot be replayed,
   label the baseline unverified and record available evidence, a representative
   check and the observable condition that would confirm recovery. A hypothesis
   alone supports diagnosis or bounded containment, not a confirmed fix.
2. **If approved behavior is itself wrong.** Link the exact canonical passage.
   Record the previous rule, the proposed rule and evidence for the change. Use
   existing approval or obtain approval for that precise change from the owner
   of the rule. Include the affected canonical source in the fix with the code.
   If a migration, a new shared contract or material uncertainty is involved,
   use FULL for the permanent change. With permission, reversible containment
   can restore service while that work proceeds.
3. **At acceptance and closure.** Replay the same example on the candidate and
   check the nearest affected behavior. Preserve independent review and existing
   release rights. Append a compact outcome to the CR with the rule or behavior
   now in effect, actual checks, final revision, canonical link when applicable,
   and release or production observation when available. Mark any pending
   observation and where it will be checked. The CR is the durable trace, so
   closure needs no retrospective package. Use the Wiki for a reusable finding.

## Project tooling and permissions

Determine the base branch, package manager, setup, targeted/full checks, worktree policy
and commit/push/merge rights from AGENTS.md, configuration, lockfile and CI. Do not assume npm,
Vitest or main. On a conflict, check the actual CI and request only the missing decision; create
no new configuration schema automatically.
