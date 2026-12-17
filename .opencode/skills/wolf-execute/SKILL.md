---
name: wolf-execute
description: "Apply as an executor when performing an assigned finite subtask under an approved plan or allowed brief; and when continuing the same result."
---
<!-- wolf:rendered base=SKILL.md set=5.0.1 -->

# Executing a finite mandate

Use the assigned example and pinned baseline. Run its check before changing
behavior and record the first mismatch or why baseline replay is unavailable.
Develop the smallest working path, compare fresh outputs and refine an observed
discrepancy before adding the next part. Use the same oracle. Return conflicts
to the lead. If the example or oracle is missing from a behavior-changing TASK,
return NEEDS_CONTEXT before changing that behavior. L0 doing the work supplies
the example and uses the same checks. See [artifact refinement](../using-skills/references/artifact-refinement.md).


Receive the TASK, assigned action skill, applicable constraints from the requester.
TASK/RESULT/EVIDENCE — per using-skills/references/contracts.md. The lead (L0)
executes this process itself or hires an executor and accepts the result; the skill
does not allow replacing executors with universal supervision. If dispatching
is unavailable, the lead returns a concrete constraint, not an imitated call.

When writing/changing code apply the delivered wolf-code-craft;
for a separate simplification mandate — wolf-code-simplify. Request a missing assigned
skill from the requester. It does not cancel test-driven-development or project verifications
and starts no second pass per edit.

The fix budget is two cycles per task at most: the first is a corrective
return to the same executor, the second to a fresh instance.

## Execution

1. Check assigned inputs against actual revision, allowlist, rights.
   A missing mandatory input — NEEDS_CONTEXT, not a guess. Do not repeat the general
   bootstrap or search for an already delivered skill.
2. Carry out only your result's ready steps: needed reading, applicable
   test discipline, the change, assigned verification. Before writing a
   repeatable script, search the tool library with `wolf tool find`/`wolf tool
   list` and prefer an existing tool or updating its card (`wolf tool register
   --update`). `wolf tool use` is accounting; Wolf never executes scripts or
   card commands. Do not cancel a gate for brevity; pick techniques by benefit:
   carry out conditionals when their premise applies.
3. Check the result, substantial invariants, your diff. Code-first, incomplete
   verification, and pre-existing failures are stated honestly. Self-review is not independent.
4. Return a RESULT per role: status/verdict, changes, evidence for the verified
   state, constraints, an addressed question when needed. DONE is readiness
   for independent review, not ACCEPTED. Without explicit commit permission in
   the TASK, hand off the changes and their state instead of committing.
   For a behavior change include the original scenario, expected and actual
   output, the baseline observation, the boundary check and the final revision.
   Follow `wolf-knowledge-contribute` for an assigned Wiki check or a reusable
   finding. Return the evidence in RESULT within the existing TASK budget.
   An executor (L1) does not hire or integrate; the lead keeps its own
   hiring and integration responsibility.
5. Count inline shell programs, SQL and heredocs as scripts too. A session
   analysis query can be reused even if its output was requested only once.
   Check the example before returning. If scripts were created or changed, return purpose, paths, verification,
   whether to keep them, the card IDs of tools used or created and any
   significant review: a `howto`/`pitfall` note linked canonically via
   `--set related.decisions=mem_<tool-id>` or a markdown link
   `[tool](mem_<tool-id>)` (a plain ID mention does not link), or
   `wolf complain --about mem_<tool-id>`. The requester provides a permanent
   location/card per using-skills/references/project-tools.md. tmp must not be
   the only source of a tool the next executor needs.

## Owner progress during execution

L0 tells the owner the first observable milestone. Report new evidence, what it
changes for the goal and the next action before starting an expensive dependent
step. Continue approved work; obtain a decision when the outcome or scope changes.
During long active work use the agreed update interval (pilot default: about ten
minutes). If nothing has resolved, name the pending check and when to reassess.
L1 reports to its requester. With blocking dispatch use bounded return points and
send the update as soon as control returns; promise timed updates only if supported.

## Question, blocker, and stop

Asking the lead is normal before failures. Use wolf-feedback
for a relevant difficulty; a tool failure does not launch a full audit.
Carry out a local, obvious correction within the limit; return an unknown cause, new method,
or substantial scope overrun to the requester with what is established and needed input.
Without a set limit, return within 8 calls; two steps without progress —
earlier. Do not raise model/variant or extend the budget yourself.

After the result, end the call. Do not add adjacent research or verifications
without grounds affecting the conclusion. When continuing the same unaccepted result,
use the requester's reply and saved state; do not repeat what is already sufficient.
Observe your TASK's `ACTIVE_CONSTRAINTS`; do not reopen questions closed in
`DECISIONS[]` without new grounds; return a counterexample or changed grounds to the requester.
A new independent task gets a fresh instance at the requester's decision. After acceptance an unneeded
instance closes without separate ceremony, keeping needed materials, ending recording;
closing a session does not delete worktree/evidence.

## Gate

The result matches the finite TASK, or the limit is stated explicitly. The requester verifies
evidence, assigns independent review, integrates, and accepts the delivery (ACCEPTANCE).
A service RESULT needs no separate file or user report.

For repeatable technical operations read
[tool contracts](references/technical-helpers.md) when needed. They do not replace an executor
and create no extra procedure for every simple task.
