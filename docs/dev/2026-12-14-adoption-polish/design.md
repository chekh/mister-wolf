# Design · adoption polish

- Confirm ids extend the existing regex with `wiki:[^\s#]+`; validation uses `wiki.index.get` + current-revision check before evidence, mirroring doc/mem branches. Citations add a wiki branch offering `entry.summary` at the binding revision.
- Reviewed marker: `wiki_reviewed(page_id PK, revision)` in `REVIEW_SCHEMA`; Steward review writes it on every non-restoring page save. `AgentWiki.view` returns `reviewed` as the last fallback; staleness/conflict still win precedence.
- Atlas lift: `buildAtlas` takes `confirmed` bindings; query-token overlap (any shared token) adds `overlap * 8` to groups containing the bound source; lift participates in the filter (`lift.has`) and the first sort key. Wiki region rows keep their `region:*` ids.
- Successor UX: memory objects already carry `superseded_by`; `memoryNode` exposes `supersededBy`, and the confirm error prints the successor id when the object is not live.
- Dismiss batch: the CLI argument becomes variadic (`<ids...>`); each id keeps its own output line and disposition.
