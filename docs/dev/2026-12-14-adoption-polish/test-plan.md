# Test plan · adoption polish

- Integration (adaptive-retrieval.test.ts): wiki page binding rejects a stale revision, confirms, and surfaces as `via:"confirmed"` #1 in a fresh container.
- Unit (knowledge-atlas.test.ts): a binding with overlapping query terms lifts its region into an otherwise empty map; non-overlapping terms lift nothing.
- Unit (wiki-steward-index.test.ts): review marks the produced revision reviewed; the previous revision stays unreviewed; target-less gap proposals direct to a key-only review (existing).
- E2E (steward.e2e.ts): lead review sets `status: reviewed`; multi-id dismiss prints one line per id.
- E2E (wiki.e2e.ts): confirming an archived lesson fails with `use its successor <id>`.
- Full gates: `npm run check`, `npm run e2e`.
