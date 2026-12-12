<!-- wolf:rendered base=artifact-refinement.md set=3.6.0 -->
# From an example to a verified change

Use the smallest observable example that could disprove the proposed solution.
Keep FULL's four documents and existing gates. For an allowed FIX/LITE, one
before/after pair and its check in the brief can cover the entire tree. A
discussion, document or plan mandate never authorizes product edits.

## Resume and agree on behavior

1. Recover active decisions and the thread from Wolf. Read the affected current
   guide or API contract and the last accepted example at the baseline revision.
   Surface conflicts before relying on them. Keep the dated change package for
   rationale and history. Point to existing durable sources instead of copying them.
2. In requirements.md put a recognizable input, environment and expected result
   beside the REQ. Show the owner a preview in their medium, such as a rendered
   report, CLI transcript or message sequence. Label simulations as proposed.
   For a change show current and proposed output on the same input.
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

After implementation is authorized, prove the check fails for the intended
reason. Wire the thin path, then replace one placeholder at a time. Keep
incomplete paths visibly unavailable. Ship no reachable placeholder. Recheck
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
