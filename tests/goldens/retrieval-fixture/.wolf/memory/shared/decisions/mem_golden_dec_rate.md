---
id: mem_golden_dec_rate
type: decision
title: Rate limit policy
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

Keep retry budget under five attempts per window: [limits](../../../docs/transport.md#limits).