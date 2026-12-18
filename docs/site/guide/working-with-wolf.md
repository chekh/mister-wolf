# Working with Wolf

Talk to Wolf about the outcome you need. The lead connects that intent to the agent organization; you do not need to manage individual executors.

## Give an outcome and the constraints that matter

For example:

> Prepare a guide for a newcomer to this project. Use the current documents. Include setup, the first useful task and where to ask for help. Keep it concise, and verify the commands you can safely run.

Wolf should establish what success means and ask when a missing answer changes the route or result. Its intent-dialogue method is contextual; a fixed questionnaire is not the goal. You can correct its understanding before execution or when new information appears.

The supplied organization assigns bounded tasks to wolf-\* executors and integrates their results. Missing access, model capability or permissions must remain an explicit limitation, rather than an invented completed action.

## See what the answer would change

Suppose you ask for a change request to make older records readable. A question such as “Should we keep the date limit?” leaves you to reconstruct the consequences. Wolf should check the current rule and show a small example **while preparing the requirements**. Two rows after the limit tell you nothing about access to older rows.

Here is an illustrative case. The store contains records from May 1 and May 3. The current limit is May 2.

| Request             | Keep the limit | Read the entire stored range |
| ------------------- | -------------- | ---------------------------- |
| May 1 through May 3 | May 3 only     | May 1 and May 3              |
| May 3 only          | May 3 only     | May 3 only                   |

If the goal is complete historical reports, Wolf can recommend the full range and explain who would gain access. A check can establish what the reader currently returns. Only an authorized owner can grant wider access. If the policy already settles the question, Wolf should apply it and carry the example into the acceptance check.

If “older records” could mean a report or a new import, Wolf should show a sample report and ask which outcome you meant. A worker can return missing context to the lead. You should see only the decision still needed. This is guidance for the installed agents. It cannot guarantee that a model follows it. A document request grants no permission to edit the product.

## Understand a choice or check progress

Useful requests include:

- “Explain why this route helps achieve my goal.”
- “What is complete, what is blocked, and which decision do you need from me?”
- “Show how the result meets the agreed criteria.”

These are examples of ordinary conversation, not additional CLI commands. Wolf should explain actions, reasons and consequences in human language, without pasting internal protocols or hidden reasoning.

## Continue later

Ask Wolf to preserve the significant state before stopping a long assignment. A checkpoint should identify the goal, completed work, decisions, open issues and the next step. It cannot preserve findings that were never recorded.

In a fresh session, ask to continue the named task. Wolf can use the saved thread and references, check which evidence still applies and resume unfinished work. If the environment or source revision changed, some validation may be necessary. This is semantic continuity, not automatic recovery of a killed process.

## Correct the current result or improve the method

Tell Wolf what happened and what you expected:

> You repeated the whole investigation instead of asking me about the missing requirement. Correct the current plan and check whether the working method needs changing.

A local execution error calls for a correction. A missing decision calls for a question. A defect in a rule can be filed as a complaint; since 3.2.0 selected signals feed the learning queue, where the lead assigns `wolf-steward` a finite analysis and a verified candidate can change the method — by default the cycle suggests and nothing activates. You do not need to classify it first; Wolf's feedback methods distinguish the routes. [The learning loop](/guide/feedback) explains the subsequent changes and limits.

Ask for the affected method, reason for change, version and validation. The owner can inspect face versions and use authorized restore operations; [Delivery & Trust](/guide/delivery) explains when a changed face reaches a session.

## What you control today

The CLI provides memory lookup, face history/restore operations, upgrade diffs and analytics. Wolf can explain these artifacts as part of the dialogue; permissions and your installed version still apply. A dedicated graphical control console is a future direction, not a current interface.

For exact operations use the [CLI reference](/guide/cli/). For installation or a first task, use [Getting Started](/guide/getting-started).
