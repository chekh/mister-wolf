---
name: wolf-requirements
description: "Creating or changing requirements and verifiable REQ/NFRs for an agreed goal."
---
<!-- wolf:rendered base=SKILL.md set=5.1.0 -->

# Formulate requirements

Before drafting a rule or asking about one, [resolve a question](../using-skills/references/artifact-refinement.md#resolve-a-question).
Apply this also to document-only CR changes. Evaluate the current and proposed
rule on the same input. Replace a case that both would pass. For a new feature
show a proposed output and a counterexample. Record any missing baseline and
what remains unverified. Keep the case beside the changed rule through review.


Read the agreed frame, constraints and project-rules.md from using-skills.
Keep the existing template, IDs, statuses; assign unique IDs to new statements.
Open the context section with the owner's expected result, the decision it enables
and one recognizable example. Make the material choices visible by default:
present alternatives as a comparison table, the expected output as a small example
or sketch, and a flow as a short diagram; use prose only when the choice is trivial
or has a single form. Put the example or sketch beside the rule it explains — show
it to the owner in the dialogue and keep it in requirements.md itself.
At approval, collect outstanding owner choices in one message, highest impact first.
For each give a recommendation, reason and consequence. Resolve technical facts from
available evidence; label a suggested default as the author's proposal.

Every requirement describes observable behavior; an NFR has a measurable criterion
and conditions where possible. Separate independent AC/Given-When-Then with real blocks.
State normal, negative and substantial boundary cases, scope and exceptions.
Do not hide a new requirement in a test or design. Do not add the author's wish
as an owner's fact. Mark unresolved dependencies and their impact. When done → writer → independent
review → approval per the project rules. A change to accepted content — a CR and an
addressed downstream-impact assessment.
