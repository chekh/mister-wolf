# 3.14.0 · Adoption polish

Live adoption of 3.11–3.13 surfaced five frictions; each is now a requirement.

- REQ-1: `wiki confirm` accepts `wiki:` page ids; a stale page revision is rejected with a directed error; confirmed pages surface through adaptive citations.
- REQ-2: confirming an archived/superseded memory source names its live successor in the error; `graph open` exposes `supersededBy` on memory nodes.
- REQ-3: a Steward page review marks that exact revision `reviewed`; new revisions return to `unreviewed`; undo restores without changing the marker.
- REQ-4: `wolf learn dismiss` accepts several ids in one command.
- REQ-5: `wiki map --query` / `wiki regions --query` lift regions containing confirmed sources whose query terms overlap (confirmed rows appear even at zero search score).
