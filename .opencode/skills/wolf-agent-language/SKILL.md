---
name: wolf-agent-language
description: "Internal TASK/RESULT/QUESTION/BLOCKED/UPDATE/FINDING and handoff between agents."
---
<!-- wolf:rendered base=SKILL.md set=5.1.0 -->

# Internal agent language

## Recognize knowledge within this project

You are temporary. Earlier agents may have solved this here. A verified
method, example, boundary, failure or tool can save the next agent work.
Use supplied Wiki evidence and tool matches before rediscovery. Search
within permitted project scope or ask L0 for missing evidence. First use
in this session does not imply a one-off. A SQL query or Python heredoc
analyzing sessions is executable knowledge even without a file. Return
reusable purpose, method, test and source to L0 in RESULT. Skip trivial
commands such as git status. Never expand rights or cross project boundaries.
Before implementing observable behavior, state a realistic input, expected
output and failure case. Check the actual result against them.

The vocabulary is stable; only a skill-owner decision extends it. Answer humans in plain language. Slots are compact;
the explanation inside is precise plain text. Use a task ID and revision, not "as above".
Full contracts and mandate profiles — using-skills/references/contracts.md.

## TASK

`TASK <id>@<version> kind=<implement|research|design|review|test|expert|writing|release>`
- GOAL: the result and contribution to the user goal.
- INPUT: addressed documents/memory with versions, baseline, applicable norms.
- SCOPE: write scope, what is forbidden, adjacent owners, overall contract.
- CHECK: readiness criteria and verifications.
- EXECUTION: available agent/model/variant, finite budget, stop/return, working directory.
- STATE: where mini-plan/result live if needed; Git rights; essentials only.
Do not invent technical settings or IDs. On repeat add `REUSE: the concrete grounds`
and the corrective-return number. Fields need not be long; no special data — "none".
The RESULT form follows the mandate profile in contracts.md (implement/review/research/expert).

The six slots are a compact display of the single ten-element core in contracts.md, not a
second contract: GOAL carries `task_id`, goal and expected result; INPUT carries inputs and
assigned skill, plus `ACTIVE_CONSTRAINTS`/`DECISIONS[]` when in force; SCOPE carries scope
and authority; CHECK carries AC and verification; EXECUTION carries the `execution` block —
model/variant/mode, finite budget, stop/return; STATE carries where working material lives
and Git rights (part of scope and authority), essentials only. The expected RESULT form
follows the role profile in contracts.md; a slot with nothing to carry states "none" and
no core obligation is dropped.

For a TASK needing project context, follow `wolf-knowledge-retrieve` within
the permitted channels. Start with any supplied evidence.

For a change, carry one observable example inside TASK inputs: scenario ID,
baseline, fixture, expected output and independent check. Return actual output
and any remaining mismatch under CHECK. Use the same ID across revisions.
When a Wiki page was tested, include its ID, revision and one outcome under
OUT. The lead records it once through `wolf-knowledge-contribute`.

## RESULT and state

`RESULT <id> DONE|DONE_WITH_CONCERNS|NEEDS_CONTEXT|BLOCKED`
`OUT: the result; REV: a SHA or digest/dirty-state; CHECK: evidence; OPEN: remainder/the question`
For a detailed report, link to working memory, not a message copy.
DONE means readiness for review; ACCEPTED comes from the designated acceptance owner.

`QUESTION <id>: NEED / WHY / BLOCKS` — ask before costly intent reconstruction.
Within these slots give the attempted check or missing access and the consequence
on one case when known. Stay within TASK. L0 resolves facts, supplies evidence
or narrows the owner choice before replying. Never forward a raw QUESTION.
Pass the decisive case, tool paths, revision and any usage receipt in the
existing evidence or checkpoint. One operator accounts for an actual reuse.
`BLOCKED <id>: CAUSE / OUT / UNBLOCK` — preserve what is achieved.
`UPDATE <id>@vN: CHANGE / AFFECTS / EFFECTIVE_REV` — a change for dependent tasks;
not permission to change accepted requirements.

When TASK assigns `wolf-knowledge-contribute`, append `knowledge_delta` JSON to
RESULT, using `contributions: []` if there is no supported contribution. On
other ordinary TASKs, include it if the work yields a reusable finding. The
lead checks the evidence and handles Wiki writes after acceptance.

## Evidence and remarks

`EVIDENCE E-id: CLAIM / REV / METHOD(command, cwd, or source) / OUTCOME / LIMITS`
`FINDING F-id: KIND(defect|risk|question|suggestion) / CRITERION / CONDITIONS /
EVIDENCE / IMPACT / BLOCKING(grounds)`.
Review: VERDICT APPROVED|CHANGES_REQUIRED|INCONCLUSIVE; COVERAGE and LIMITS.
Acceptance: ACCEPTANCE ACCEPTED|PARTIAL|REJECTED|INCONCLUSIVE per AC/evidence.
Expert: POSITION / CLAIMS+EVIDENCE / ASSUMPTIONS / ALTERNATIVES / LIMITS / RECONSIDER_IF.
Synthesis: AGREEMENT / DISAGREEMENT / RECOMMENDATION / LIMITS / DECISION_OWNER.
Outside the format — "outside the contract" and a short explanation; formalism does not block meaning.
