---
slug: tool-reuse
title: tool-reuse — план
status: approved
created: 2026-12-15
---

# tool-reuse — план

Цель: релиз 4.1.0 «Tool Reuse» — карточка инструмента сразу доступна поиску,
`wolf tool find` с полями/предупреждениями/отзывами, рекомендации read-only стюарда и
применение ведущим, минимальная Wiki-связь. Базлайн: `88c4b8c8b5436dc8647797e160537e2930b9d363` (4.0.3). Контракты —
единственный источник `design.md`; проверки — `test-plan.md`.

## Задачи

- [x] T1: Домен и библиотекарь — `active` по умолчанию (`defaultStatus: 'active'`), поля карточки `tags`/`run_command`/`cwd`, валидация и обновление без смены ID, ребро жалобы, деприкейт с причиной и переиндексацией — design §Карточка инструмента, §Связь жалоб и отзывов, §Канонический контракт, ADR-1, ADR-3, ADR-4, ADR-6; базлайн `src/domain/memory-types.ts:191-211`, `src/domain/knowledge-edges.ts`, `src/app/use-cases/tool-librarian.ts:17-28,123-278,357-378`.
  - Шаг: в декларации `tool` явно задать `defaultStatus: 'active'` (не просто снять `candidate`: `addMemoryObject` иначе берёт `lifecycle[0]` = `candidate`), сохранив `candidate` в lifecycle; расширить `ToolFields`/декларацию полями `run_command`, `cwd`; теги нормализовать.
  - Шаг: расширить `RegisterToolInput`/`registerTool` (`tags`, `runCommand`, `cwd`, обновление опциональных полей без сброса статуса/`usage_count`); `deprecateTool` записывает `deprecation_reason` до/вместе с переходом статуса и переиндексирует итоговую карточку (`index.indexObject(final)`), чтобы `deprecated:<reason>` попадал в индекс; `revive` переиндексирует статус; `checkSource` дополнить неразрушающей проверкой дрейфа для `list`/`find` и обновить текст ошибки: включить подсказку `wolf tool register --update <name>`.
  - Шаг: расширить `memoryEdges(object)` в `src/domain/knowledge-edges.ts`: для `type: 'complaint'` с `about` вида `mem_<id>` (допустим префикс `memory:`) добавлять ребро `{from: complaint.id, to: memId, type: 'complain', source: complaint.id}`; для `about` агента/`skill:` рёбер не добавлять; `recordRelation`/`relations.jsonl` не трогать.
  - Шаг: валидировать `script_path`/`related.files` существующим `projectFile` (не корень, существует, symlink); ввести отдельное правило `projectDir` для `cwd`: разрешать `.`/корень проекта, требовать существующий каталог внутри проекта с symlink-проверкой (`realPath`), отклонять файл/выход наружу/управляющие символы; отклонять секретоподобные значения в метаданных.
  - Проверка: unit `tests/unit/use-cases/tool-librarian.test.ts` (REQ-01/02/04/06, NFR-01/03), unit `tests/unit/domain/knowledge-edges.test.ts` (новый: ребро `complain` и его отсутствие для agent/skill).

- [x] T2: Индекс и поиск — FTS-колонка `tool_fields`, `memory_meta.tool_meta`, проекция/маппер extra-полей `type=tool`, миграция, read-API поискового порта, выборка `findTools` (≤limit, отзывы/жалобы, Wiki-ссылки, предупреждения) — design §Контракты (индексация, алгоритм, отзывы, Wiki), ADR-2, ADR-3, ADR-5; базлайн `src/adapters/sqlite/sqlite-schema.ts:2-82`, `src/adapters/sqlite/sqlite-search-index.ts:18-31,205-220,259-435,539-620`, `src/ports/search-index.port.ts:9-39`.
  - Зависит: T1 (форма полей `ToolFields`, ребро `complain`).
  - Шаг: расширить схему FTS (`tool_fields`) и `memory_meta` (`tool_meta`), добавить идемпотентную миграцию (`migrateToolColumns` по образцу `migrateFacetColumns`: `ALTER memory_meta ADD tool_meta`, пересоздание `memory_search` с `tool_fields`, старые данные сохраняются с NULL/''), производный `tool_fields` в `insertIntoIndex`, веса bm25.
  - Шаг: расширить `PROJECTION_COLUMNS` колонкой `m.tool_meta`; `insertIntoIndex` пишет `tool_meta` = JSON всех extra-полей `type=tool` (NULL для прочих типов); `rowToResult` для `type=tool` разбирает `tool_meta` и добавляет extra-поля в объект; проверить, что `getByIds` и `search` возвращают `ToolObject` с полями карточки из индекса, и `findTools` не читает store ради полей; для legacy-строки с NULL `tool_meta` допускается только точечный `store.get` по ID найденной строки.
  - Шаг: добавить в `SearchIndex` read-методы `linkedSignalTargets(query, {originTypes, edgeTypes, facets, targetType})` (FTS по note/complaint + join `memory_edges`, рёбра `related_to`/`links_to`/`complain`) и `reviewSummariesForTargets(targetIds)` (отзывы/факеты/жалобы и статусы по рёбрам); реализовать в `SQLiteSearchIndex`; `findTools` в библиотекаре требует индекс.
  - Шаг: реализовать `findTools`: FTS по tool + `linkedSignalTargets`; фильтры статуса/тега; дедупликация/сортировка; буфер `limit+5` — только до финального среза; дрейф (`source_digest` по `script_path`+`related.files`), отзывы/жалобы и Wiki-ссылки считаются только для финальных ≤limit (по умолчанию ≤5) результатов; ошибки чтения исходника → предупреждение `source_changed`; предупреждения `complaint_open`, `negative_review` (есть `pitfall`), `deprecated:<reason>`, `legacy_candidate`.
  - Шаг: Wiki-интеграция в `project-knowledge.ts`/`agent-wiki.ts`/`wiki-index.ts` — разрешение ревизии `mem_<id>` в `sources` существующим резолвом, обратный запрос страниц только по `sources`, показ имени/статуса инструмента среди источников; `related` не меняется, `mem_` в `related` вне области.
  - Шаг: не обещать автоматический backfill `tool_fields`/`tool_meta` для старых карточек и рёбер старых жалоб: заполнение только при штатном `wolf rebuild-index` или записи карточки/объекта; существующая команда пересборки — `wolf rebuild-index`; покрыть тестом.
  - Проверка: unit `tests/unit/adapters/sqlite-search-index.test.ts` (миграция/`tool_fields`/`tool_meta`/проекция/read-методы/ребро `complain`/NFR-02), unit `tests/unit/use-cases/tool-find.test.ts` (новый), Wiki-unit `tests/unit/adapters/wiki-index.test.ts` (REQ-08).

- [x] T3: CLI `wolf tool` — `find`, `list`, поля `register/add` (`--tags`, `--run-command`, `--cwd`), вывод предупреждений и формата — design §CLI, §Формат выдачи; базлайн `src/adapters/cli/commands/memory-tool.ts:27-125`, `docs/reference/cli.md:1007-1135`.
  - Зависит: T1, T2.
  - Шаг: добавить опции `register/add`, команду `find` с фильтрами `--tag/--status/--include-deprecated/--limit` и ошибкой на пустой запрос; обновить `list` (назначение, дрейф, `--tag`), не меняя `use/expose/deprecate/revive` по существу.
  - Шаг: выводить `Reviews`/`Warnings` по формату design, включая `negative_review`, `complaint_open`, `deprecated:<reason>`; проверить, что `use/expose/deprecate/revive` работают с переданным индексом и `expose` сохраняет строгую проверку дрейфа.
  - Шаг: проверить, что существующая MCP-поверхность не ломается; MCP-команды инструментов и отдельная секция инструментов в `wolf brief` вне области 4.1.0 — новых MCP-команд не добавлять.
  - Проверка: e2e `tests/e2e/tool.e2e.ts` (REQ-01…REQ-06, NFR-03).

- [x] T4: Шаблоны и документация — новые правила поиска/использования/отзывов, каноническая связь отзыва, read-only рекомендации стюарда, применение ведущим и сохранение инвариантов 4.0.3 — design §Шаблоны и документация, REQ-07, NFR-04; базлайн `templates/base/agents/mr-wolf.md:62-142`, `templates/base/agents/wolf-developer.md:16-30`, `templates/base/skills/wolf-execute/SKILL.md:31-55`, `templates/base/skills/using-skills/references/project-tools.md:32-43`, `templates/base/agents/wolf-steward.md:1-35`, `docs/site/guide/tool-economy.md:7-43`, `docs/site/ru/guide/tool-economy.md:7-43`.
  - Зависит: T3 (фактические флаги CLI).
  - Шаг: обновить пять шаблонов (English), сохранив горячий маршрут/пример/Wiki loop 4.0.3; убрать «только `--status active`» и обязательного кандидата; описать цикл register→find→use/отзыв→update/deprecate, «Wolf не исполняет», каноническую связь отзыва: `--set related.decisions=mem_<tool-id>` или markdown-ссылка `[tool](mem_<tool-id>)` в теле (простое упоминание ID не связывает).
  - Шаг: в `wolf-steward.md` добавить пункт в рамках read-only контракта (`Return recommendations only`, `edit/bash/task deny`): стюард рекомендует разбор отзывов/жалоб, деприкейт с причиной, revive и экспозицию существующей командой `wolf tool expose <name>` (сверяет digest, не исполняет, при дрейфе отказывает с подсказкой `wolf tool register --update <name>`), не удаляет память; применяет рекомендации ведущий. Не добавлять стюарду права записи/shell.
  - Шаг: обновить `docs/reference/cli.md` и guide en/ru; проверить остальные шаблоны/доки на старую формулировку; явно сохранить инварианты 4.0.3 (hotfix в `project-rules.md`, observable example loop, lead-owned Wiki loop/knowledge-contribute); минимальный `wolf init` без `--full` не меняется; штатное обновление проекта описывать командами `wolf upgrade --here`/`wolf sync` (`wolf update` — скрытая команда правки triage-полей памяти, не обновление проекта).
  - Проверка: init/update e2e `tests/e2e/init-cli.e2e.ts`, `tests/e2e/init-minimal.e2e.ts`, `tests/e2e/base-set.e2e.ts`, `tests/e2e/upgrade.e2e.ts`, `tests/integration/upgrade-here.test.ts` (REQ-07), расширить `tests/integration/base-set-init.test.ts` проверками новых tool-правил и сохранения маршрутов 4.0.3; ручная сверка `grep`, сверка с `--help`.

- [x] T5: Системные тесты и интеграционная проверка — покрытие test-plan, перф/безопасность, полный гейт — design §Ссылки на NFR, test-plan §Сценарии, §Прогоны; базлайн `tests/unit/use-cases/tool-librarian.test.ts:49-75`, `tests/e2e/tool.e2e.ts:19-180`.
  - Зависит: T1, T2, T3, T4 (частично можно параллельно с T4 после T3).
  - Шаг: расширить unit/e2e на legacy `candidate` (поиск по старым колонкам сразу и по контракту/`tool_meta` после `wolf rebuild-index`), legacy-жалобу после `rebuild-index`, `cwd` = `.`/корень/подкаталог/невалидные варианты, без `run_command`, пустой/без совпадений/ >5 запросы, deprecated-фильтр и причину в индексе, дрейф/`--update`, каноническую связь отзыва (оба варианта + негативный с голым `mem_<id>`), жалобу (`memory_edges`, поиск по тексту, счётчики, `complaint_open`), `negative_review` для `pitfall` и отсутствие для `howto`, path traversal/symlink/секреты, Wiki-связь только через `sources`, миграцию индекса, `expose` при дрейфе/после `--update`; проверить read-only рекомендации стюарда и сохранение инвариантов 4.0.3 (hotfix/example/Wiki loop/knowledge-contribute).
  - Шаг: добавить перф-фикстуру и воспроизводимый замер: `tests/perf/seed-perf-project.mjs` и `tests/perf/bench-cli-spawn.mjs` (новые; 2 прогрева + 7 спавнов CLI, медиана wall-clock), e2e `tests/e2e/tool-find-perf.e2e.ts` (новый: 100 карточек, медиана `tool find` ≤1000 мс); снять базлайн `wolf search` на 4.0.3 `88c4b8c8...` (отдельный worktree, та же машина, копия той же фикстуры, тот же запрос) и сравнить с 4.1.0 (`median_4.1.0 ≤ 1.20 × median_4.0.3`), шум — по методике NFR-02; проверить, что индексация не открывает исходники, а `find` читает исходники только для ≤limit финальных результатов.
  - Шаг: прогнать `npx vitest run tests/e2e/tool.e2e.ts`, `npx vitest run tests/e2e/tool-find-perf.e2e.ts`, init/update e2e (`tests/e2e/init-cli.e2e.ts`, `tests/e2e/init-minimal.e2e.ts`, `tests/e2e/base-set.e2e.ts`, `tests/e2e/upgrade.e2e.ts`, `tests/integration/upgrade-here.test.ts`) и полный `npm run check`; приёмка по матрице REQ/NFR из test-plan.

- [ ] T6: Интеграция и доставка 4.1.0 — сборка общего результата и релиз — design §Ссылки на NFR (NFR-04); базлайн `CHANGELOG.md`, `docs/dev/2026-12-15-tool-reuse/`.
  - Зависит: T5; для поставки — принятая проверка T5.
  - Шаг: сверить пересечения T1–T4 на одном ревизии (общий `tool_fields`/`tool_meta` и проекция полей, единый формат вывода, Wiki-резолв только `sources`, ребро `complain` в `memoryEdges`), проверить `git diff` на отсутствие несвязанных изменений и секретов.
  - Шаг: обновить `CHANGELOG.md`/release notes для 4.1.0; версия назначается при выпуске (`npm version`), не резервируется в задачах; `docs/reference/cli.md` соответствует `--help`.
  - Проверка: `npm run check` и e2e на итоговой ревизии; `wolf init --full` и `wolf init` без `--full` в tmp; штатное обновление `wolf upgrade --here --yes` и `wolf sync` в tmp-проекте.

## Проверка общего результата

- Матрица `test-plan.md`: каждый REQ-01…REQ-08 и NFR-01…NFR-04 имеет сценарий и привязку к тестам/ручной проверке.
- Общий прогон на итоговой ревизии: `npm run check`, `npx vitest run tests/e2e/tool.e2e.ts`, `npx vitest run tests/e2e/tool-find-perf.e2e.ts`, перф-baseline по методике NFR-02 (`tests/perf/seed-perf-project.mjs`, `tests/perf/bench-cli-spawn.mjs`), init/update e2e (`tests/e2e/init-cli.e2e.ts`, `tests/e2e/init-minimal.e2e.ts`, `tests/e2e/base-set.e2e.ts`, `tests/e2e/upgrade.e2e.ts`, `tests/integration/upgrade-here.test.ts`).
- Критерий приёмки: свежий агент на сценарии «повторяемая операция» находит зарегистрированный инструмент через `wolf tool find`; после связанного каноническим способом отзыва/жалобы (включая `memory_edges`) выдача отражает опыт (`notes`/`complaint_open`/`negative_review`); `deprecated` скрыт по умолчанию и причина находится поиском; старые `candidate` читаемы; секреты/пути/`cwd` не проходят; документация совпадает с CLI.

## Что не входит

- Отдельный движок библиотеки инструментов, автоматическое исполнение скриптов Вольфом, рейтинги/звёзды/новая таксономия, авто-деприкейт, удаление карточек, обязательная активация `candidate → active`, изменение минимальной установки `wolf init` без `--full`, платные поведенческие кампании.
