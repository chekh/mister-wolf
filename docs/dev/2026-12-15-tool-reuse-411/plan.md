---
slug: tool-reuse-411
title: 4.1.1 · Tool Reuse — план
status: approved
created: 2026-12-15
---

# 4.1.1 · Tool Reuse — план

## Задачи

- [x] T1: Общий слой инвариантов карточки `src/app/use-cases/tool-card.ts` и подключение в `add-memory-object.ts`, `tool-librarian.ts`, `edit-memory-object.ts`, `memory-update.ts`, `memory-add.ts` — requirements §REQ-411-03/04; базлайн `src/app/use-cases/tool-librarian.ts:149-277`, `add-memory-object.ts:97-273`.
- [x] T2: Поиск с постепенным ослаблением и `related.files` в `tool_fields` — requirements §REQ-411-01; базлайн `src/app/use-cases/tool-librarian.ts:562-678`, `src/adapters/sqlite/sqlite-search-index.ts:58-85`.
- [x] T3: Защита `expose`, деприкейт/revive скилла, сброс устаревшей `run_command`, резолв `mem_*`, новый `toolSkillContent` — requirements §REQ-411-02/05/07/08/09; базлайн `src/app/use-cases/tool-librarian.ts:310-539`.
- [x] T4: Содержательная ревизия tool для Wiki — requirements §REQ-411-06; базлайн `src/domain/learning-signals.ts:25-32`.
- [x] T5: Агрегированные счётчики библиотеки в `call-metrics.ts`, показ в `wolf tool stats`/`telemetry` — requirements §REQ-411-10; базлайн `src/adapters/sqlite/call-metrics.ts:1-135`.
- [ ] T6: Тесты, документация, changelog, release 4.1.1 — requirements §CR; проверка `npm run check`, `npm run e2e`, целевые e2e, PR/merge/tag/npm/GitHub Release.
