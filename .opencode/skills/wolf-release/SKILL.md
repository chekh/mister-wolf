---
name: wolf-release
description: "Preparing the release of a verified revision, publication within the mandate, and a post-check."
---
<!-- wolf:rendered base=SKILL.md set=4.2.0 -->

# Release the result

Record target SHA, release scope, full version, required checks, open
constraints. Verify the mandate for tag/merge/publish/deploy; do not
re-approve what is given. Prepare build, relevant docs, changelog,
migrations, a recovery path. Maintainer-only versioning rules hold; do not
pick a new version on your own initiative. Without a mandate, finish at
READY_FOR_RELEASE preparation and a concrete decision request. After the
authorized release, verify artifact/operability by the project scenario.
A failure → addressed diagnostics, not a success declaration.
Final: revision, what was released, evidence, constraints, status.
Do not create your own release engine.

When the released artifact delivers a wolf base set, publication alone is not
delivery to the registered projects: run `wolf upgrade --yes` with the released
CLI (it installs the npm package, then the projects pass re-renders stamped
files), then run `wolf upgrade --check` and require every registered project
to report `current` with the new stamps. If projects are behind or need a
decision, record them and the command that finishes the delivery instead of
reporting success.
