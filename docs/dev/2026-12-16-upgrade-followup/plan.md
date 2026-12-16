---
slug: upgrade-followup
title: 4.1.3 · Follow-up обновления парка — план
status: approved
created: 2026-12-16
---

# 4.1.3 · Follow-up обновления парка — план

## Задачи

- [x] T1: `wolf doctor` — проверка устаревшего base set (REQ-413-01); базлайн `src/app/use-cases/doctor.ts`, `src/adapters/cli/commands/memory-doctor.ts`.
- [x] T2: `wolf-release` — пост-релизная доставка парка в шаблоне скилла (REQ-413-02).
- [x] T3: non-TTY отказ `wolf upgrade`/`--here` без `--yes` → exit 1 (REQ-413-03); базлайн `src/app/use-cases/upgrade-projects.ts`, `src/adapters/cli/commands/memory-upgrade.ts`.
- [x] T4: Тесты (unit/e2e) и документация EN/RU — requirements §CR.
- [ ] T5: Релиз 4.1.3 — changelog, версия, `update-map.json`, обновление `.opencode` репо, проверки `npm run check`, `npm run docs:verify`, целевые и полный `npm run e2e`, PR/merge/tag/npm/GitHub Release, доставка парка `wolf upgrade --yes`.
