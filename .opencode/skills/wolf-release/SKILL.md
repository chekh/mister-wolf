---
name: wolf-release
description: "Preparing the release of a verified revision, publication within the mandate, and a post-check."
---
<!-- wolf:rendered base=SKILL.md set=5.1.0 -->

# Release the result

Before any technical work load `wolf-agent-language`, `wolf-git`,
`verification-before-completion` and this profile skill `wolf-release`; if
any of the four is unavailable or not loaded, return BLOCKED naming it. List
the actual loaded skill IDs (all four) in RESULT evidence.

Record target SHA, release scope, full version, required checks, open
constraints. This procedure does not merge an MR into the primary branch;
route integration to mode=integrate with wolf-integration. Verify the
mandate for tag/publish/deploy; do not re-approve what is given. Prepare build, relevant docs, changelog,
migrations, a recovery path. Maintainer-only versioning rules hold; do not
pick a new version on your own initiative. Without a mandate, finish at
READY_FOR_RELEASE preparation and a concrete decision request. After the
authorized release, verify artifact/operability by the project scenario.
A failure → addressed diagnostics, not a success declaration.
Final: revision, what was released, evidence, constraints, status.
Do not create your own release engine.

When the released artifact delivers a wolf base set, publication alone is not
delivery to the registered projects. Without explicit fleet authority, report pending delivery and stop. With it run `wolf upgrade --yes` with the released
CLI (it installs the npm package, then the projects pass re-renders stamped
files), then run `wolf upgrade --check` and require every registered project
to report `current` with the new stamps. If projects are behind or need a
decision, record them and the command that finishes the delivery instead of
reporting success.
