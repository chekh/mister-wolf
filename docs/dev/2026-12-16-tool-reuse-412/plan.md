---
slug: tool-reuse-412
title: 4.1.2 · Tool Reuse — план
status: approved
created: 2026-12-16
---

# 4.1.2 · Tool Reuse — план

## Задачи

- [x] T1: Защита `expose` для нечитаемого/большого `SKILL.md` — requirements §REQ-412-01; базлайн `src/app/use-cases/tool-librarian.ts:444`.
- [x] T2: Версионированная производная поисковая проекция и автообновление при открытии индекса — requirements §REQ-412-02; базлайн `src/adapters/sqlite/sqlite-search-index.ts:91-230`.
- [x] T3: Unit/e2e тесты (`tool-librarian`, `sqlite-search-index`, `tool-412.e2e.ts`) — requirements §CR.
- [ ] T4: Документация, changelog, версия 4.1.2, `update-map.json`; проверка `npm run check`, `npm run docs:verify`, целевые и полный `npm run e2e`, ревью, PR/merge/tag/npm/GitHub Release.
