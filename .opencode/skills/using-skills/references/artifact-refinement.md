<!-- wolf:rendered base=artifact-refinement.md set=5.1.0 -->
# From an example to a verified change

Use the smallest observable example that could disprove the proposed solution.
The lead owns the example for both direct and delegated implementation. A
discussion, document or plan mandate never authorizes product edits.

## Resolve a question

L0 starts with the decision affected. Drop questions whose answers cannot
change the result. Group dependencies under the first unresolved choice.
Reuse a current answer and its scope. Reopen only when evidence or intent
changes. Choose the applicable branch below and stop once it suffices.

| What is missing | What to do in the current stage |
| --- | --- |
| A project fact | Check the agreed decision, Wiki citation and primary source at the relevant revision. An empty search is inconclusive. Use a safe, bounded check when evidence is missing or conflicts. State the observation and its limit. |
| A way to distinguish interpretations | Predict both results for the same input. Try a nearby control. If they agree, change the input or discard the test. Label a simulation or proposed example. Do this before drafting the rule or asking for approval. |
| Intent is still open | Use wolf-brainstorm. Show a concrete reading in the owner's terms, who would see what and where it might be wrong. Ask for the smallest correction. Revise the case until the goal is clear. |
| A real trade-off remains | State the goal, relevant constraint and consequence of each viable option on that case. Recommend one with its cost. Make a delegated technical choice within authority. Ask the owner only for the remaining preference or risk decision. |
| Only the owner can provide a fact, access or consent | Ask directly and explain what depends on it. Do not simulate consent or request secrets in chat. Continue independent work. |

If a check exceeds scope or budget, state what is known, what remains uncertain
and the smallest missing input. Never turn a preference into a measured fact.
Record the chosen rule, rejected alternative and decisive case in the existing
artifact. Carry it into design, TASK, review, handoff and acceptance. A new
contradiction reopens only the affected decision and dependent checks.

Example for a CR about removing a date limit. Two stored rows after the limit
give the same output under either rule. Use one stored row before the limit and
one after, then request both. The limited reader returns one. The proposed full
reader returns two. Also request a range starting after the limit to check that
the later row survives. A read cannot decide whether older data may be exposed.
If policy is unsettled, explain the effect on that reader before asking.

## The example through delivery

1. As soon as the behavior is clear, show one real or proposed input and its
   expected output in the owner's medium. Include the observed baseline or its
   limits and explain how to check the difference. Use a rendered preview, CLI
   transcript, message sequence or small input/output pair as appropriate.
2. Keep the example where the decision lives: beside the requirement in FULL,
   in the allowed FIX/LITE brief, or in the CR for a [hotfix](project-rules.md#hotfix).
   Before implementation, pin its source or fixture, baseline revision, oracle
   and check. If delegated, put the concrete inputs and expected output in TASK
   with those references. An accepted example can be reused.
3. Before editing, run the check against the baseline. Record the first mismatch
   and why the check distinguishes correct behavior. If replay is unavailable,
   say what evidence exists and what the check can establish. Build the smallest
   working path, compare the actual result, fix the next discrepancy and rerun.
   In multi-step work show the first end-to-end result and a material remaining
   difference before expanding the implementation.
4. At acceptance compare the original expected output with the actual output at
   the final revision. Check the nearest boundary and, when there are parts, the
   integrated result. Use an independent replay or other existing independent
   verification. Record limits and unresolved differences alongside the evidence.
   A purported green run without the expected and actual output is insufficient.

For FIX/LITE one example and its check can cover the whole change. A hotfix
uses the original CR also for the result. The following document and tree
instructions apply when FULL or a decomposed delivery calls for them.

## Resume and agree on behavior

1. Recover active decisions and the thread from Wolf. Read the affected current
   guide or API contract and the last accepted example at the baseline revision.
   Surface conflicts before relying on them. Keep the dated change package for
   rationale and history. Point to existing durable sources instead of copying them.
2. In requirements.md put the example beside the REQ. Use the same input for
   current and proposed output. Label simulations as proposed.
3. Try a competing interpretation and choose an input where the outputs diverge.
   For a preview limit of three characters, try "ab", "abc" and "abcd".
   Show whether the marker counts and whether the archive keeps "abcd".
   Group consequential choices in the existing approval request. Revise the
   example and rule together. Never present model agreement as an independent oracle.
4. Save accepted fixtures in the project's test layout. Link them by stable
   scenario ID and revision. Use synthetic or redacted data. Route changes to
   accepted meaning through the existing CR process.

## Refine only where needed

In design.md sketch the broad input-to-result path with types, signatures,
boundaries and invariants. In test-plan.md specify an independent check, the
failure it must detect and the integrated scenario. In plan.md use existing task
IDs for the tree. Each child inherits constraints and adds a checkable result.
Record cross-branch prerequisites separately. Split only if it reduces uncertainty
or permits independent verification. Start with the smallest risky end-to-end
path. Keep the plan checkboxes and normal evidence rules.

After implementation is authorized, wire the thin path, then replace one
placeholder at a time. Keep incomplete paths visibly unavailable. Ship no reachable placeholder. Recheck
children, then the combined parent against its own example. Escalate a broken
parent assumption before building dependents. Recursion changes task depth,
never agent authority. The lead owns integration and can group small leaves.

## Optional executable check

For deterministic file results add one fenced block to plan.md. Paths below
are relative to the project root. Put the root and its children in one array.

```wolf-tree
[
  {"id":"report","req":"REQ-01","input":"fixtures/in","expected":"fixtures/report.json","actual":"run/report.json","mode":"json"},
  {"id":"preview","parent":"report","req":"REQ-01","input":"fixtures/in","expected":"fixtures/preview","actual":"run/preview","mode":"exact"}
]
```

Use optional "depends":["other-task"] for an additional prerequisite.
Use exact for bytes and json for parsed JSON (object order ignored, array order
preserved). For volatile fields, numerical tolerances or visual outputs, define
a project-specific assertion or human review and retain the original evidence.

Run `wolf verify-artifacts plan.md --prepare` with the actual plan path. Keep
the returned digest in the accepted test evidence outside the block. The lead
pins it before execution. Generate fresh outputs with the project runner in an
empty output directory. Run `wolf verify-artifacts plan.md --baseline <digest>`.
This compares files only. It cannot certify provenance, freshness or semantic
coverage. Keep an unseen case or property test to detect hard-coded outputs.
The implementer may report a disputed oracle but cannot rewrite it to pass.

## Change and resume

On changed input, contract or requirement, mark affected tasks, their consumers
and ancestors for recheck. Keep unaffected evidence only with documented grounds.
Reconcile the affected contract, scenarios, design and plan, review the new
baseline and rerun integration. Before closure the lead updates the current
guide/API and durable examples or records why they still hold. Link the decision,
revision, checks and remaining risks in the existing thread. A fresh reader must
be able to locate current behavior without replaying the change history.
