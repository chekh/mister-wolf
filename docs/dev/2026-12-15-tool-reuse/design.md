---
slug: tool-reuse
title: tool-reuse — дизайн
status: approved
created: 2026-12-15
---

# tool-reuse — дизайн

Основание: `requirements.md` (draft, согласованы с владельцем 2026-12-15; обновлены после 4.0.3),
базлайн `88c4b8c8b5436dc8647797e160537e2930b9d363` (mister-wolf 4.0.3; 4.0.3 меняет только
шаблоны/доки/.opencode и регрессионный тест, runtime-код 4.0.2 сохранён), решение
`mem_20261215_tool-reuse-410-policy_b0f4d9`, тред `mem_20261215_tool-reuse-410_9fa581`,
аудит `mem_20261215_tool-library-audit-402_e0e24e`.

## Глоссарий

- **Карточка инструмента** — объект памяти `type: tool` с метаданными и ссылкой
  `script_path` на файл в проекте (не копия исходника).
- **Живая карточка** — не в `deprecated`/`archived`/`superseded`; для старых данных
  к живым также отнесён `candidate` (читается и показывается с пометкой).
- **Дрейф исходника** — расхождение `source_digest` карточки с фактическим дайджестом
  `script_path` + `related.files`; признак, не смена статуса.
- **Отзыв** — объект памяти `note` с фасетом `howto` или `pitfall`, связанный с
  карточкой существующей связью `memory_edges` (`related_to` из `related.decisions`
  или `links_to` из markdown-ссылки в теле).
- **Жалоба** — объект `complaint` (статус `open`/`resolved`/`rejected`) с полем
  `about: mem_<tool-id>` (пишется `wolf complain --about mem_<id>` в extra-поле
  `about` и в `relations.jsonl`); в `memory_edges` даёт ребро `complain` от жалобы
  к карточке. Не рейтинг и не деприкейт.
- **Поиск инструментов** — use-case `findTools` и CLI `wolf tool find <query>`.
- **Куратор** — ведущий (или уполномоченный исполнитель с правами), который по
  рекомендации read-only стюарда уточняет карточку, применяет
  `wolf tool deprecate`/`revive`/`expose`; память не удаляется.
- **tool_fields** — производная поисковая колонка FTS для полей карточки инструмента.

## Компоненты и ответственность

| Компонент                  | Ответственность                                                                                                                                                                                                                                                                                                                                                                                                         | Файл                                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Доменная декларация `tool` | lifecycle (статусы сохраняются), явный `defaultStatus: 'active'`, поля карточки `tags`/`run_command`/`cwd`                                                                                                                                                                                                                                                                                                              | `src/domain/memory-types.ts`                                                                                     |
| Доменные рёбра памяти      | `memoryEdges`: к существующим рёбрам добавлено ребро `complain` от объекта `complaint` с `about: mem_<id>` к карточке (только для `mem_`-цели; `about` агента/`skill:` рёбер не даёт)                                                                                                                                                                                                                                   | `src/domain/knowledge-edges.ts`                                                                                  |
| `ToolLibrarian`            | регистрация/обновление/список/использование/деприкейт; нормализация тегов; валидация `script_path`/`related.files` (`projectFile`) и отдельная валидация каталога `cwd` (`projectDir`); валидация секретоподобных значений; неразрушающая сводка дрейфа; `findTools` (выборка ≤limit, предупреждения, отзывы/жалобы, Wiki-ссылки); сообщение `checkSource` при дрейфе подсказывает `wolf tool register --update <name>` | `src/app/use-cases/tool-librarian.ts`                                                                            |
| Поисковый порт             | `SearchOptions` без изменения контракта; новые read-методы: `linkedSignalTargets` (FTS по тексту связанных отзывов/жалоб через `memory_edges`) и `reviewSummariesForTargets` (счётчики/сводка отзывов и жалоб по рёбрам); существующие `edgesTouching`/`getByIds` не меняются                                                                                                                                           | `src/ports/search-index.port.ts`                                                                                 |
| SQLite FTS-индекс          | колонка `tool_fields`, `memory_meta.tool_meta`, идемпотентная миграция, `PROJECTION_COLUMNS`/`rowToResult`/`getByIds` с extra-полями `type=tool` из `tool_meta`, индексация `memoryEdges` (включая ребро `complain`), запросы отзывов/жалоб и Wiki-ссылок                                                                                                                                                               | `src/adapters/sqlite/sqlite-search-index.ts`, `src/adapters/sqlite/sqlite-schema.ts`                             |
| CLI `wolf tool`            | `find`, `list`, `register/add --tags --run-command --cwd`, вывод предупреждений; `use`/`expose`/`deprecate`/`revive` без нового движка; `deprecate` пишет причину до/вместе со статусом и переиндексирует итоговую карточку                                                                                                                                                                                             | `src/adapters/cli/commands/memory-tool.ts`                                                                       |
| Wiki-интеграция            | валидация `sources: mem_<id>` существующим резолвом ревизий; обратный поиск страниц только по `sources`; показ имени/статуса инструмента среди источников страницы; `related` не меняется, `mem_` в `related` вне области                                                                                                                                                                                               | `src/app/use-cases/project-knowledge.ts`, `src/app/use-cases/agent-wiki.ts`, `src/adapters/sqlite/wiki-index.ts` |
| Brief                      | вне области 4.1.0: `wolf brief` и секция active+accepted не меняются; доступность новых карточек обеспечивают `wolf tool find` и `wolf search`                                                                                                                                                                                                                                                                          | `src/app/use-cases/generate-agent-brief.ts`                                                                      |
| Шаблоны и документация     | агентские роли/скиллы (read-only стюард возвращает рекомендации; ведущий применяет `wolf tool expose`/`deprecate`/`revive`), CLI-справочник, пользовательские guide en/ru; сохранить инварианты 4.0.3 (hotfix/example/Wiki loop/knowledge-contribute); штатное обновление — `wolf upgrade --here` (проект) и `wolf sync` (stamped base set)                                                                             | `templates/base/**`, `docs/reference/cli.md`, `docs/site/**/tool-economy.md`                                     |

## Контракты

### Карточка инструмента

Дополнение декларации `tool` (поверх `MemoryObject`, `tags` уже есть в базовой схеме):

```text
fields.extra: name, script_path, language, contract_input?, contract_output?,
  contract_environment?, run_command?, cwd?, source_digest?,
  usage_count=0, last_used_at?, deprecation_reason?
tags: string[]            // нормализованы: trim, lowercase, уникальные, без пустых
run_command?: string      // текстовая команда запуска; Wolf её не исполняет
cwd?: string              // путь каталога внутри проекта в POSIX-виде; '.' = корень
status: active | candidate(legacy) | deprecated | archived
```

- `register` создаёт карточку в `active`: в декларации `tool` явно задан
  `defaultStatus: 'active'` (снятие `candidate` без явного `active` недостаточно —
  `addMemoryObject` берёт `input.status ?? defaultStatus ?? lifecycle[0]`, а
  `lifecycle[0]` остаётся `candidate`). `registerTool` создаёт карточку через
  `addMemoryObject` без ручного переопределения статуса; `candidate` остаётся
  валидным статусом схемы для чтения старых карточек (NFR-01), но новым не
  назначается. `--update` не сбрасывает текущий статус (в том числе legacy
  `candidate`).
- `--update` меняет `script_path`, `source_digest`, `related.files`, `language`,
  переданные `tags`/контракты/`run_command`/`cwd`/`notes`; непереданные поля сохраняются;
  ID и `usage_count` не меняются; статус не сбрасывается.
- `run_command`/`cwd`/контракты/`notes` проходят проверку на секретоподобные шаблоны
  (токены, `password=`, `Bearer`, ключи) — при срабатывании отказ без эха значения.
- Пути `script_path` и `related.files` — только внутри проекта, не корень/`.`,
  файл существует, проверка symlink (существующий `projectFile`, `inside()` требует
  `rel !== ''`).
- `cwd` валидируется отдельным правилом `projectDir`, а не `projectFile`:
  - пустая/пробельная строка и управляющие символы — отказ;
  - `.` и корень проекта разрешены (нормализуются в `'.'`);
  - путь обязан быть существующим каталогом внутри проекта (`fs.exists` +
    `fs.isDirectory`); абсолютный путь вне проекта, `..`-выход, файл вместо
    каталога — `UserFacingError`;
  - symlink-проверка: `realPath(root)` и `realPath(absolute)` обязаны быть внутри
    реального корня проекта (выход через symlink — отказ);
  - при отсутствии `cwd` в карточке выдача показывает `cwd: project root` без
    выдумывания пути.
- `deprecateTool`: причина `deprecation_reason` сохраняется до/вместе с переходом
  статуса (не после отдельным неиндексированным шагом), переход выполняется
  существующим `transitionMemoryObject`, после обновления итоговая карточка
  переиндексируется (`index.indexObject(final)`), чтобы `deprecated:<reason>`
  попадал в `tool_fields`/`tool_meta` и находился `wolf search`/`find` с явным
  фильтром.

### CLI `wolf tool find`

```text
wolf tool find <query> [--tag <tag>] [--status active|candidate|deprecated|all]
                        [--include-deprecated] [--limit <1..5>]
wolf tool register|add <script-path> --name <name> --language <lang>
  [--contract-in|--contract-out|--contract-env <text>] [--notes <text>]
  [--tags <a,b,...>] [--run-command <text>] [--cwd <path>]
  [--resource <path> ...] [--update <name-or-id>] [--force]
wolf tool list [--status <status>] [--tag <tag>]
```

- `<query>` пустой/из пробелов — `UserFacingError` (exit 1), без обращения к FTS.
- Запрос без совпадений — пустой вывод (или «No tools found») и exit 0.
- По умолчанию `find` предлагает `active` и `candidate`; `deprecated`/`archived`
  скрыты, показываются только с `--status deprecated|all` или `--include-deprecated`.
- `list` показывает `name`, `status`, назначение (краткая сводка из `contract_output`
  или первой строки `body`), признак дрейфа `source_changed`; прежние колонки
  `usage_count`/`last_used_at` сохраняются.
- Вне области 4.1.0: отдельная секция инструментов в `wolf brief` и MCP-команды
  инструментов; доступность обеспечивают `wolf tool find` и `wolf search` (CLI).

### Формат выдачи `wolf tool find` (≤limit, по умолчанию ≤5 результатов)

```text
Tool: <name> (<mem_id>) [<status>] usage=<n> last_used=<iso|—>
Purpose: <contract_output | первая строка body | —>
Contract: in=<...|—> | out=<...|—> | env=<...|—>
Run: <run_command>  (cwd: <cwd|project root>)     # либо:
Run: (not set) — script: <script_path>
Script: <script_path>
Tags: <a, b | —>
Reviews: notes=<n> (pitfall=<p>) complaints=<open>/<total> [latest:<кратко>]
Warnings: <source_changed; complaint_open; negative_review; deprecated:<reason>; legacy_candidate>
Wiki: <wiki:<id> "<title>", ...>                    # строка только при связях
```

- Значения `Reviews`/`Warnings`:
  - `notes` — число связанных заметок `howto`/`pitfall`, `pitfall` — из них с
    фасетом `pitfall`; `latest` — заголовок/фрагмент последней связанной заметки;
  - `complaints=<open>/<total>` — связанные жалобы; `complaint_open` — есть хотя
    бы одна со статусом `open`;
  - `negative_review` — есть хотя бы одна связанная заметка с фасетом `pitfall`
    (негативный отзыв, отдельно от `complaint_open`); `howto` его не выставляет;
  - `deprecated:<reason>` — показывается при явном фильтре deprecated/`--include-deprecated`;
  - `legacy_candidate` — статус `candidate` из старых данных.
- `find` читает только индекс и метаданные; исходники (`script_path`/`related.files`)
  открываются только для сверки дайджеста у финальных возвращаемых результатов
  (≤limit, по умолчанию ≤5; см. алгоритм). Команда запуска печатается как текст и
  никогда не исполняется.

### Алгоритм выбора результатов

```text
1. Собрать FTS-кандидатов: type=tool по полям name/contracts/path/tags/body + tool_fields;
   плюс tool, найденные через linkedSignalTargets(query, {originTypes:['note','complaint'],
   edgeTypes:['related_to','links_to','complain'], facets:['howto','pitfall'], targetType:'tool'})
   — FTS-совпадение по тексту связанной заметки-отзыва или жалобы через memory_edges.
2. Отфильтровать status по правилу find, применить --tag/--status; дедуплицировать ID;
   отсортировать по bm25, при равенстве — usage_count desc, name.
3. Буфер candidates (≤ limit+5, максимум 10) используется только для дедупликации,
   отбрасывания строк без карточки в индексе и (для legacy-строк с NULL tool_meta)
   ограниченного fallback-чтения карточки; исходники на этом шаге не читаются.
   После этого берётся финальный срез ≤limit (по умолчанию ≤5).
4. Только для финальных ≤limit результатов: получить карточку из индекса
   (getByIds + tool_meta; для legacy-строки с NULL tool_meta — точечный store.get
   по ID этой строки), проверить дрейф (digest script_path+related.files — единственное
   чтение исходников), получить reviewSummariesForTargets (счётчики/флаги отзывов и
   жалоб по рёбрам), найти Wiki-страницы по sources.
5. Вернуть ≤limit в формате выдачи; ошибки чтения одного исходника превращаются в
   предупреждение source_changed, а не в потерю результата.
```

### Индексация и миграция

```text
memory_search (FTS5): memory_id, type, title, body, tags, status, review_state, facet,
  tool_fields   // производный текст: name, contract_*, script_path, run_command, cwd,
                // deprecation_reason, notes(дублируется body), только для type=tool
memory_meta: + tool_meta TEXT  // JSON extra-полей tool: name, script_path, language,
                               // contract_input/output/environment, run_command, cwd,
                               // source_digest, usage_count, last_used_at,
                               // deprecation_reason, owner_skill, version, source_url
bm25: title и tags весомее, tool_fields — между tags и body.
Проекция и маппер (T2): PROJECTION_COLUMNS включает m.tool_meta; insertIntoIndex пишет
  tool_meta = JSON(extra-поля type=tool) (NULL для остальных типов); rowToResult для
  type=tool разбирает tool_meta и добавляет extra-поля в объект; поэтому getByIds и
  search возвращают ToolObject с полями карточки из индекса, и findTools не читает
  store ради полей (точечный legacy-fallback — только при NULL tool_meta).
Миграция при открытии индекса (как migrateFacetColumns): ALTER memory_meta ADD tool_meta;
  пересоздать memory_search с tool_fields (копия колонок, tool_fields='', tool_meta NULL),
  данные не теряются.
Старые tool-карточки ищутся по старым колонкам (title/body/tags) сразу после обновления,
  без миграции. Автоматического backfill `tool_fields`/`tool_meta` нет: для старых
  карточек они заполняются только при штатном `wolf rebuild-index` или следующей записи
  карточки (`register --update`/`use`/`deprecate`/`revive`); до этого findTools для
  найденной legacy-строки делает ограниченный store.get только этой карточки.
```

### Связь жалоб и отзывов через `memory_edges`

- Жалоба: `wolf complain --about mem_<tool-id>` создаёт `complaint` с extra-полем
  `about` и записывает пару в `relations.jsonl` (`recordRelation`, предикат
  `complain`/`complained_by`). `memoryEdges(object)` расширяется: для
  `object.type === 'complaint'` и `about` вида `mem_[a-z0-9_-]+` (допускается
  префикс `memory:`) добавляется ребро
  `{ from: complaint.id, to: <mem_id>, type: 'complain', source: complaint.id }`.
  Цель-агент или `skill:<name>` рёбер не создаёт. `RelationLog` в `findTools` не
  читается: единственный источник — материализованные `memory_edges`.
- Материализация: `indexObject(complaint)` уже вызывает `memoryEdges(object)` и
  пишет рёбра в `memory_edges`, поэтому новая жалоба сразу даёт ребро к карточке.
  Старые жалобы (созданные в 4.0.2 до расширения) получат ребро только после
  переиндексации: `wolf rebuild-index` пересобирает `memory_edges` из полных
  store-объектов, либо при следующей перезаписи объекта жалобы; до переиндексации
  старые жалобы в `findTools` не видны как связанные — это документированное
  ограничение (покрывается тестом NFR-01/REQ-05).
- Чтение для `findTools`: `linkedSignalTargets` ищет FTS-совпадения по origin
  типов `note` (facets `howto`/`pitfall`) и `complaint`, джойнит `memory_edges` по
  `origin = e.origin` и `type IN ('related_to','links_to','complain')`, возвращает
  различные `target` с карточкой `type=tool`; `reviewSummariesForTargets` по
  `memory_edges` + `memory_meta`/`memory_search` отдаёт по каждому tool ID отзывы
  (`notes`/`pitfall`/`latest`) и жалобы (`total`/`open`). Контракт read-методов:

  ```ts
  // src/ports/search-index.port.ts
  linkedSignalTargets(
    query: string,
    options: {
      originTypes: readonly string[];      // ['note', 'complaint']
      edgeTypes: readonly string[];        // ['related_to', 'links_to', 'complain']
      facets?: readonly string[];          // ['howto', 'pitfall'] для note
      targetType?: string;                 // 'tool'
    }
  ): Promise<string[]>;

  reviewSummariesForTargets(targetIds: readonly string[]): Promise<Map<string, {
    notes: Array<{ id: string; facet?: string; title: string; updatedAt: string }>;
    complaints: Array<{ id: string; status: string; title: string }>;
  }>>;
  ```

Materialized read-методы обязательны у `SQLiteSearchIndex`; `ToolLibrarianDeps.index`
должен быть передан в `findTools` (CLI `wolf tool find` создаёт контейнер с индексом).

- Отзыв: `note` `howto`/`pitfall` с канонической связью на карточку (см. ниже);
  статус карточки не меняется. `find` считает число/фасет заметок и показывает
  признак; текст отзыва участвует в поиске через FTS объекта и ребро к карточке.
- Жалоба не меняет статус и не удаляет память; `wolf tool use` не создаёт отзыв
  и не меняет отзывы/жалобы.

### Канонический контракт связи отзыва с инструментом

Простое слово `mem_<tool-id>` в теле заметки связь НЕ создаёт: `memoryEdges`
извлекает только markdown-ссылки (`[text](mem_<tool-id>)`, включая
reference-ссылки `[text][ref]` + определение) и `related.decisions`. Канонический
контракт (равноправны оба варианта, проверяются тестом):

1. `related.decisions` содержит `mem_<tool-id>` — CLI:
   `wolf add --type note --facet pitfall --title ... --body ... --set related.decisions=mem_<tool-id>`
   (даёт ребро `related_to` от заметки к карточке);
2. markdown-ссылка в теле заметки на `mem_<tool-id>`:
   `wolf add --type note --facet howto --title ... --body "... см. [tool-name](mem_<tool-id>)"`
   (даёт ребро `links_to` от заметки к карточке).

Шаблонные инструкции (T4) требуют один из этих двух способов и не упоминают
«упоминание ID текстом». Негативный тест: заметка с голым текстом `mem_<tool-id>`
без ссылки/`related.decisions` не считается отзывом инструмента.

### Wiki

- Страница ссылается на карточку только через `sources: [{ id: "mem_<tool-id>", revision }]`;
  схема `src/domain/wiki.ts` не меняется и уже допускает такой источник.
- `related` не меняется (только `wiki:`-страницы); `mem_` в `related` вне области 4.1.0.
- Ревизия `mem_<id>` разрешается существующим `revisionResolver`/`resolveObjects`
  (`project-knowledge.ts`), проверка свежести — существующим `checkSources`.
- Обратная связь для `find`: страницы, у которых `source.id` равен идентификатору
  карточки (запрос по wiki-индексу/рёбрам `wiki:` → `mem_`); при открытии Wiki-страницы
  её `mem_`-источники дополняются именем/статусом инструмента.
- Без Wiki-ссылок в `sources` выдача `find` не содержит строку `Wiki`.

### Шаблоны и документация

- `mr-wolf.md`: до поручения повторяемой операции проверить `wolf tool find`/`list`;
  передавать карточки в TASK; при приёмке проверять судьбу созданных/использованных
  инструментов и отзыв.
- `wolf-developer.md`, `wolf-execute/SKILL.md`: до написания скрипта искать аналог,
  предпочитать использование/доработку (`--update`), возвращать сведения об
  использованных/созданных инструментах и значимый отзыв; для отзыва использовать
  каноническую связь (`--set related.decisions=mem_<tool-id>` или markdown-ссылку
  `[tool](mem_<tool-id>)`), а не простое упоминание ID.
- `project-tools.md`: новый цикл register → find → use/отзыв → update/deprecate;
  убрать «только `--status active`» и обязательного кандидата; зафиксировать фактические
  `--run-command`/`--cwd`, канонический способ связи отзыва и что Wolf не исполняет скрипты.
- `wolf-steward.md` (read-only в 4.0.3: `edit/bash/task deny`, `Return recommendations only`):
  разбор отзывов/жалоб (`wolf tool find`/`wolf search`), уточнение описания/тегов,
  рекомендация деприкейта с причиной (`wolf tool deprecate --reason`), `revive`,
  предложение экспозиции существующей командой `wolf tool expose <name>` (сверяет
  `source_digest`, генерирует `SKILL.md`, не исполняет скрипт; при дрейфе отказывает
  с подсказкой `wolf tool register --update <name>`). Стюард не пишет память/файлы и не
  запускает shell; применяет рекомендации ведущий (или иной уполномоченный исполнитель).
  Память не удаляется.
- Сохранение инвариантов 4.0.3 при правках шаблонов: не удалять/не переформулировать
  в противоречие hotfix через один CR (`project-rules.md#hotfix`), observable example
  loop (`artifact-refinement.md`, `mr-wolf.md`, `wolf-execute/SKILL.md`), lead-owned
  Wiki loop и `knowledge_delta`/`wolf-knowledge-contribute` (`routes-state.md#project-wiki`,
  `contracts.md`, `wolf-knowledge-contribute`), а также read-only контракт стюарда.
- `docs/site/**/tool-economy.md`, `docs/reference/cli.md`: `find`, поля карточки,
  цикл отзывов, статусная модель, каноническая связь отзыва; минимальный `wolf init`
  без скиллов не меняется. Штатное обновление существующего проекта — `wolf upgrade --here`
  (полный проектный шаг) или `wolf sync` (перерисовка stamped base set);
  `wolf update` — скрытая служебная команда правки triage-полей объекта памяти, а не
  обновление проекта, поэтому для обновления проекта не используется и в руководстве
  не упоминается как способ обновления.
- Фактические тестовые пути (F-08): sqlite-индекс — `tests/unit/adapters/sqlite-search-index.test.ts`;
  init/доставка — `tests/e2e/init-cli.e2e.ts`, `tests/e2e/init-minimal.e2e.ts`,
  `tests/e2e/base-set.e2e.ts`, `tests/e2e/upgrade.e2e.ts`,
  `tests/integration/upgrade-here.test.ts`; Wiki — `tests/unit/adapters/wiki-index.test.ts`,
  `tests/e2e/project-knowledge.e2e.ts`, `tests/e2e/wiki.e2e.ts`.

## ADR-карточки

### ADR-1 — Новая карточка сразу `active` (`defaultStatus: 'active'`), `candidate` только legacy

- Контекст: в 4.0.2 `defaultStatus: candidate` и отсутствие штатной активации давали
  замкнутый круг; простое снятие `defaultStatus` не помогает, потому что
  `addMemoryObject` падает на `lifecycle[0]` = `candidate`; требования сохраняют
  совместимость старых карточек (REQ-01, NFR-01).
- Решение: в декларации `tool` явно `defaultStatus: 'active'`; `register` создаёт
  новую карточку в `active` через `addMemoryObject` (без ручного status), `--update`
  статус не меняет; `candidate` остаётся в lifecycle и схеме, читается и находится
  `find`/`search` с пометкой `legacy_candidate`; автоматической миграции старых
  данных нет. `deprecated` исключается из `find` по умолчанию, доступен явным
  фильтром; `revive` возвращает `active`.
- Последствия: новые инструменты видны сразу; старые карточки не теряются и не требуют
  ручной миграции. `init`/схемы не ломаются. Риск: в `find` могут появиться старые
  `candidate` с неполными полями — снимается предупреждением и явной командой `--update`.

- Статус: proposed

### ADR-2 — Расширение существующего FTS-индекса, без второго хранилища

- Контекст: поля `tool` (контракты, путь, команда, cwd) не индексируются; `search` ищет
  только title/body/tags/status/facet; NFR-02 требует индекс вместо обхода проекта.
- Решение: добавить производную FTS-колонку `tool_fields` и `memory_meta.tool_meta`
  (JSON extra), расширить `PROJECTION_COLUMNS` колонкой `m.tool_meta`,
  `insertIntoIndex` пишет `tool_meta` для `type=tool`, `rowToResult` для `type=tool`
  восстанавливает extra-поля из `tool_meta`, поэтому `getByIds`/`search` отдают
  `ToolObject` без чтения store; обновить веса bm25; миграция — идемпотентное
  пересоздание таблицы по образцу `migrateFacetColumns` плюс `ALTER memory_meta ADD
tool_meta`; поиск отзывов/жалоб — через `memory_edges` новыми read-методами
  `linkedSignalTargets`/`reviewSummariesForTargets`, Wiki — через wiki-индекс.
  Старые строки сохраняются, `tool_fields`/`tool_meta` добираются при следующей
  записи карточки/`wolf rebuild-index`. Для legacy-строки с NULL `tool_meta`
  допускается точечный `store.get` только по её ID (в пределах буфера кандидатов),
  после переиндексации он не нужен.
- Последствия: один индекс, без нового движка и без полного обхода файлов проекта;
  миграция обратима чтением старых колонок. Риск: до пересборки поля старых карточек
  ищутся не полностью — задокументировать и покрыть тестом.

- Статус: proposed

### ADR-3 — Отзыв и жалоба — существующие объекты памяти со связью в `memory_edges`

- Контекст: нужен практический опыт без рейтингов/звёзд/новой таксономии (REQ-05, REQ-06).
- Решение: отзыв — `note` `howto`/`pitfall` с канонической связью на карточку:
  `related.decisions` содержит `mem_<tool-id>` (CLI `--set related.decisions=mem_<id>`)
  или markdown-ссылка `[text](mem_<tool-id>)` в теле (reference-ссылки тоже
  поддерживаются экстрактором); голое `mem_<id>` в тексте связью не является.
  Жалоба — существующий `complaint` через `wolf complain --about mem_<tool-id>`
  (extra-поле `about` + `relations.jsonl`); `memoryEdges` дополнительно строит ребро
  `complain` от жалобы к карточке, попадающее в `memory_edges` при индексации/пересборке.
  `find` читает связанные заметки/жалобы из `memory_edges` через поисковый порт и
  показывает `notes`/`pitfall`/`complaints`/предупреждения `complaint_open` и
  `negative_review`; одиночная жалоба не меняет статус; деприкейт — только явная
  команда с причиной. Старые жалобы становятся связанными после переиндексации
  (`wolf rebuild-index`).
- Последствия: переиспользуются валидация, поиск, рёбра и UI; нет новых типов и
  миграций; RelationLog остаётся историческим журналом и в поиске не читается.
  Риск: связи могут быть неполными (заметка без ссылки/`related.decisions`) —
  инструкции шаблонов требуют канонический способ, негативный тест фиксирует границу.

- Статус: proposed

### ADR-4 — `run_command`/`cwd` — текстовые метаданные, Wolf не исполняет

- Контекст: `project-tools.md` уже обещает run command и cwd, схема их не имеет;
  NFR-03 запрещает исполнение и утечку секретов.
- Решение: добавить необязательные поля `run_command`/`cwd`; показывать как текст,
  при отсутствии — явная пометка `Run: (not set)` и `script_path`; валидировать `cwd`
  отдельным правилом `projectDir` (разрешены `.`/корень проекта, требуется существующий
  каталог внутри проекта, symlink-проверка через `realPath`, отказ для файла/выхода
  наружу), а `script_path`/`related.files` — существующим `projectFile`; отклонять
  секретоподобные значения в метаданных без эха; `find`/`list` ничего не запускают
  и не читают окружение.
- Последствия: документация и карточка согласованы; старые карточки без полей валидны.
  Риск: ложное срабатывание проверки секретов — сообщение без значения, обход через
  изменение формулировки остаётся ответственностью автора.

- Статус: proposed

### ADR-5 — Wiki-интеграция только существующими `sources`/связями

- Контекст: REQ-08 требует связи без нового типа памяти и формы страницы; инфраструктура
  Wiki и ревизий уже есть.
- Решение: считать `mem_<id>` допустимым только в `sources` (схема уже поддерживает
  `mem_`-источник), проверять ревизию существующим механизмом; добавить обратный запрос
  страниц по `sources` для `find` и обогащение списка источников страницы именем/статусом
  инструмента. Форма `WikiContributionSchema` не меняется; `related` не меняется и
  `mem_` в `related` вне области 4.1.0.
- Последствия: минимальный код, полная совместимость. Риск: ревизия карточки меняется
  при `use`/`--update` — существующая пометка `stale` у источника ожидаема и не блокирует
  поиск инструмента.

- Статус: proposed

### ADR-6 — Дрейф исходника: предупреждение в поиске, строгая проверка в use/expose

- Контекст: REQ-04 разрешает свободную правку скрипта без смены ID/статуса и требует
  предупреждать о расхождении; существующие `use`/`expose` уже проверяют `source_digest`.
- Решение: `find`/`list` вычисляют дрейф только для финальных возвращаемых карточек
  (≤limit, по умолчанию ≤5; буфер `limit+5` — только до фильтрации/дедупликации) и
  выводят предупреждение `source_changed`, не скрывая карточку и не меняя статус;
  `use`/`expose` сохраняют строгий отказ, а сообщение `checkSource` должно содержать
  подсказку `wolf tool register --update <name>`; `--update`
  обновляет digest и снимает предупреждение, сохраняя ID и `usage_count`.
- Последствия: целостность карточки и свобода правки сосуществуют. Риск: агент должен
  явно обновить карточку перед `use` — отражено в шаблонах и подсказке ошибки.

- Статус: proposed

## Ссылки на NFR

| NFR    | Проектное решение и бюджет                                                                                                                                                                                                                                                        | Способ измерения                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-01 | ADR-1, ADR-2, ADR-3: статусы схемы не сокращаются; `defaultStatus: 'active'`; миграция FTS идемпотентна и не требует ручных действий; старые `candidate` читаются; старые жалобы получают ребро после `wolf rebuild-index`                                                        | unit/e2e: открытие проекта с карточкой 4.0.2, `get`/`find`/`search`, legacy-карточка с NULL `tool_meta` (ограниченный fallback) и после `wolf rebuild-index`; старая жалоба до/после переиндексации; `npm run check`; повторное открытие индекса                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-02 | ADR-2, ADR-6: поиск через FTS + `memory_edges`/wiki-индекс; исходник не читается при индексации; дрейф/чтение исходников — только для финальных ≤limit (по умолчанию ≤5) результатов, буфер `limit+5` — только для дедупликации до среза                                          | воспроизводимая методика: фикстура 100 карточек `tool`; тёплый индекс (2 прогревочных прогона отброшены); 7 измеренных запусков CLI через спавн (`tests/perf/bench-cli-spawn.mjs`, создаётся в T5) с замером wall-clock по `process.hrtime.bigint()` вокруг запуска; бюджет `wolf tool find` — медиана ≤1000 мс (бюджет requirements ≤1 с); базлайн для «≤20%» — `wolf search` на ревизии 4.0.3 `88c4b8c8...` (runtime-код поиска идентичен 4.0.2, 4.0.3 меняет только шаблоны/доки/тест) на той же машине, том же проекте-фикстуре (отдельная копия) и том же запросе: медиана 4.1.0 ≤ 1.20 × медиана 4.0.3. Шум: прогревочные 2 исключены; гейт по медиане 7 прогонов, одиночный выброс не валит; при разбросе `(max-min)/median > 50%` замер повторяется; сравнение — back-to-back в одной сессии машины. Тест: `tests/e2e/tool-find-perf.e2e.ts` (создаётся в T5) для абсолютного бюджета find; unit-счётчик чтений файлов: число открытий исходников ≤ числа финальных результатов (≤limit), индексация не открывает `script_path` |
| NFR-03 | ADR-4, ADR-5: Wolf не исполняет `run_command`/скрипты; `script_path`/`related.files` — `projectFile`, `cwd` — `projectDir` (`.`/корень разрешены, существующий каталог, symlink-проверка); секретоподобные значения отклоняются; жалоба/отзыв не меняют права и не удаляют память | unit: path traversal/абсолютный путь/symlink/`cwd` вне проекта/`cwd` = файл/`cwd` = `.`; mock файлового порта — `find` не вызывает исполнение; скан вывода на секреты; e2e: жалоба не меняет статус                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| NFR-04 | Релизная задача объединяет код, шаблоны, CLI-справочник, guide en/ru, `CHANGELOG.md`/release notes; версия 4.1.0 назначается при выпуске; обновление проекта — `wolf upgrade --here`/`wolf sync`                                                                                  | `npm run check`, e2e (`tests/e2e/init-cli.e2e.ts`, `init-minimal.e2e.ts`, `base-set.e2e.ts`, `upgrade.e2e.ts`, `tests/integration/upgrade-here.test.ts`), проверка `wolf init --full` и `wolf upgrade --here --yes` в tmp, сверка `docs/reference/cli.md` с `--help`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Трассировка находок ревью

| Находка | Где закрыта в дизайне                                                                                                                                                                                                                                                              | Связанные REQ/NFR              |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| F-01    | «Связь жалоб и отзывов через `memory_edges`»: ребро `complain` в `memoryEdges`, read-API `linkedSignalTargets`/`reviewSummariesForTargets`, переиндексация старых жалоб `wolf rebuild-index`                                                                                       | REQ-05, REQ-06, NFR-01, NFR-02 |
| F-02    | §Карточка инструмента, ADR-1: явный `defaultStatus: 'active'` (не полагаться на `lifecycle[0]`)                                                                                                                                                                                    | REQ-01, NFR-01                 |
| F-03    | §Канонический контракт связи отзыва: `related.decisions=mem_<id>` или markdown-ссылка `[text](mem_<id>)`; голое упоминание ID не связывает                                                                                                                                         | REQ-05, REQ-07                 |
| F-04    | §Алгоритм выбора, ADR-6, NFR-02: буфер `limit+5` только до среза; дрейф/чтение исходников только для финальных ≤limit (≤5) результатов                                                                                                                                             | REQ-03, REQ-04, NFR-02         |
| F-05    | NFR-02 в §Ссылки на NFR: фикстура 100 карточек, 2 прогрева + 7 спавнов CLI, медиана wall-clock, бюджет ≤1000 мс, базлайн `wolf search` 4.0.3 `88c4b8c8...` на той же машине/фикстуре `≤1.20×`, шум и команды скриптов                                                              | NFR-02                         |
| F-06    | §Карточка инструмента (деприкейт): причина до/вместе с переходом и переиндексация итоговой карточки, `deprecated:<reason>` в индексе                                                                                                                                               | REQ-06, REQ-03                 |
| F-07    | §Формат выдачи, §Алгоритм: `negative_review` для связанной `pitfall`-заметки (отдельно от `complaint_open`), `pitfall=<p>` в `Reviews`                                                                                                                                             | REQ-03, REQ-05                 |
| F-08    | §Шаблоны и документация: фактические пути тестов (`tests/unit/adapters/sqlite-search-index.test.ts`, `tests/e2e/init-cli.e2e.ts`, `init-minimal.e2e.ts`, `base-set.e2e.ts`, `upgrade.e2e.ts`, `tests/integration/upgrade-here.test.ts`), команды `wolf upgrade --here`/`wolf sync` | REQ-07, NFR-04                 |
| F-09    | §Шаблоны и документация: `wolf-steward.md` — read-only рекомендации по отзывам/жалобам/деприкейту/экспозиции; ведущий применяет команды; сохранение инвариантов 4.0.3                                                                                                              | REQ-06, REQ-07                 |
| R-01    | §Шаблоны: стюард остаётся read-only; `deprecate`/`revive`/`expose` применяет ведущий                                                                                                                                                                                               | REQ-06, REQ-07                 |
| R-02    | §Основание/§NFR/NFR-02: база и перф-базлайн обновлены на 4.0.3 `88c4b8c8`                                                                                                                                                                                                          | все                            |
| R-03    | §Шаблоны: обязательное сохранение hotfix/example/Wiki loop/knowledge-contribute 4.0.3                                                                                                                                                                                              | REQ-07                         |
| F-10    | §Карточка инструмента, ADR-4: отдельное правило `projectDir` для `cwd` — `.`/корень разрешены, существующий каталог внутри проекта, symlink-проверка                                                                                                                               | REQ-02, NFR-03                 |
| F-11    | §Индексация и миграция, ADR-2: `PROJECTION_COLUMNS` + `m.tool_meta`, `rowToResult` восстанавливает extra-поля `type=tool`, `getByIds`/`search` отдают `ToolObject` без store; fallback только для legacy NULL `tool_meta`                                                          | REQ-03, NFR-01, NFR-02         |
