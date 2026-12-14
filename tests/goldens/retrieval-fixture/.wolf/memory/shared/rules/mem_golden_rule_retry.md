---
id: mem_golden_rule_retry
type: rule
title: Retry budget rule
status: active
review_state: accepted
confidence: high
importance: 0.8
created_at: '2026-12-14T09:00:00.000Z'
updated_at: '2026-12-14T09:00:00.000Z'
created_by: user:golden
schema_version: 1
source:
  kind: manual
related:
  files: []
  docs: []
  decisions: []
tags:
  - golden
superseded_by: null
---

Never exceed the retry budget. Follows [the backoff decision](memory:mem_golden_dec_backoff).