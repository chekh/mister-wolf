---
slug: tool-reuse
title: tool-reuse — тест-план
status: approved
created: 2026-12-15
---

# tool-reuse — тест-план

Основание: `requirements.md` (AC — единый источник) и `design.md`. Уровни: unit —
чистая логика/домен/адаптер; integration — SQLite-индекс и CLI-контейнер в tmp-проекте;
e2e — собранный CLI (`ensureBuilt`/`runCli`). Фикстуры изолированы в tmp-каталогах,
реальные секреты и внешние вызовы не используются. Существующие тестовые пути
проверены по репозиторию; новые файлы помечены «(новый)».

## Сценарии

### REQ-01

- Given чистый tmp-проект и существующий файл `extract-todos.ts`,
- When выполнен `wolf tool register extract-todos.ts --name extract-todos --language typescript --contract-in ... --contract-out ...`,
- Then `wolf get <id>` показывает `"status": "active"` (не `candidate`), `wolf tool find extract` и `wolf tool list --status active` находят карточку без дополнительных команд; в декларации `tool` явно `defaultStatus: 'active'` (не полагаться на `lifecycle[0]`, который остаётся `candidate`).
- Эталон: статус `active` и наличие `extract-todos` в обеих выдачах; ошибка — если карточка осталась `candidate` или не найдена.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` (ожидание статуса), `tests/e2e/tool.e2e.ts` (register→find/list).
- Пограничный/негативный (старая карточка): Given в хранилище объект `tool` со статусом `candidate` (формат 4.0.2, без новых полей), When выполняются `get`, `wolf search`, `wolf tool find`, Then карточка читается и находится, помечена статусом/`legacy_candidate`; `register --update` по ней сохраняет статус `candidate` (не сбрасывает в `active`); ошибка — исключение валидации, исчезновение из выдачи или тихая смена статуса.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` + `tests/e2e/tool.e2e.ts` (фикстура legacy candidate).

### REQ-02

- Given файл скрипта и команда регистрации с `--tags mt5,report --run-command "python scripts/parse.py {input}" --cwd scripts --contract-in/out/env ...`,
- When выполнены `register`, затем `register --update` с изменёнными тегами/командой и `wolf tool find`,
- Then `wolf get` и выдача `find` содержат теги, контракты, `run_command`, `cwd`; после `--update` ID тот же, обновлённые значения сохранены; непереданные поля не стёрты.
- Эталон: поля равны переданным значениям; ID неизменен; `usage_count` сохранён; ошибка — потеря поля или смена ID.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` (register/update полей), `tests/e2e/tool.e2e.ts` (вывод `get`/`find`).
- Пограничный (без команды): Given карточка без `run_command`, When выполнен `find`, Then выдача содержит `Run: (not set)` и `script_path`, `cwd` отображается как `project root`, команда не выдумывается; ошибка — отсутствие пути или подставленная команда.
- Маппинг: `tests/e2e/tool.e2e.ts`, `tests/unit/use-cases/tool-librarian.test.ts`.
- Пограничный (`cwd`, F-10): Given `--cwd .` и `--cwd <существующий подкаталог>` внутри проекта, When `register`/`update`, Then принимаются и нормализуются (`'.'` для корня, POSIX relative для подкаталога), в `get`/`find` показываются корректно; When `--cwd` указывает несуществующий каталог, файл вместо каталога, путь `../outside`, абсолютный путь вне проекта или symlink наружу, Then `UserFacingError`/exit 1, карточка не создана/не изменена. Отдельно: `script_path` = `.` или корень проекта по-прежнему отвергается правилом `projectFile`.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` (валидация `cwd`/`projectDir` и `script_path`/`projectFile`), `tests/e2e/tool.e2e.ts`.
- Негативный (валидация): `cwd` вне проекта/traversal, либо секретоподобное значение в `run_command` → exit 1 / `UserFacingError` без эха значения; объект не создан.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`.

### REQ-03

- Given проект с инструментом, у которого уникальное слово есть только в `contract_input` (например `alphacontract`), а другое — только в `script_path` (`betaentrypoint.ts`),
- When выполнены `wolf tool find alphacontract`, `wolf tool find betaentrypoint`, `wolf search alphacontract`,
- Then карточка найдена во всех трёх случаях; ошибка — пустой результат по полю контракта/пути.
- Маппинг: `tests/unit/adapters/sqlite-search-index.test.ts` (индексация `tool_fields`/`tool_meta`), `tests/e2e/tool.e2e.ts` (find/search).
- Given запрос по назначению `wolf tool find "parse MT5 backtest report"` при >5 подходящих инструментах,
- When выполнен `find`,
- Then возвращается ≤5 результатов, релевантный инструмент присутствует, каждый результат содержит имя, статус, описание, сводку контракта, путь и команду/пометку отсутствия, `usage_count`, `last_used_at`; ошибка — >5 строк, отсутствие релевантного или обязательного поля.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` (лимит 5, формат), `tests/e2e/tool.e2e.ts`.
- Пограничный (негативный отзыв, F-07): Given у инструмента есть связанная заметка `note` с `facet=pitfall`, When выполнен `find`, Then в `Reviews` отражён `pitfall=<p>` и в `Warnings` присутствует `negative_review`; Given только `howto`-заметка, Then `negative_review` отсутствует; Given открытая жалоба, Then присутствует `complaint_open`; ошибка — негативный опыт не отражён признаком или `negative_review` выставлен для `howto`.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/e2e/tool.e2e.ts`.
- Негативный (пустой/без совпадений): Given `wolf tool find zzz-no-such-word` → exit 0 и пустой результат без ошибки; Given пустой/пробельный запрос (и отсутствие аргумента) → exit 1 с понятной ошибкой, без падения FTS.
- Маппинг: `tests/e2e/tool.e2e.ts`, `tests/unit/use-cases/tool-find.test.ts` (новый).
- Пограничный (deprecated): Given инструмент задеприкейчен с причиной, When обычный `find`, Then не предложен; When `find --include-deprecated`/`--status deprecated`, Then показан с предупреждением `deprecated:<reason>` и причиной; `wolf search <уникальное слово причины>` находит карточку по проиндексированному `deprecation_reason` (F-06). Ошибка — показ по умолчанию, отсутствие при явном фильтре или причина не находится поиском/индексом.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/unit/adapters/sqlite-search-index.test.ts`, `tests/e2e/tool.e2e.ts`.
- Пограничный (фильтр `--tag`): `find --tag mt5` возвращает только карточки с тегом; тег без совпадений — пустой результат.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`.

### REQ-04

- Given активный инструмент, When его исходный файл изменён на диске,
- When выполнен `wolf tool find <query>` (и `list`),
- Then карточка показана, статус остаётся `active`, присутствует предупреждение `source_changed`; ошибка — карточка скрыта или статус стал `candidate`.
- When после изменения выполнен `wolf tool register <new-path> --name ... --language ... --update <name-or-id>`,
- Then предупреждение исчезает, ID и `usage_count` прежние, обновлённый путь/digest видны и поиск находит карточку по новому значению; ошибка — новый ID или потеря счётчика.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/e2e/tool.e2e.ts`.
- Негативный (целостность): `use`/`expose` при дрейфе по-прежнему отказывают с подсказкой `wolf tool register --update <name>` (ADR-6), память не повреждена; `find` при недоступном файле исходника не падает, а даёт предупреждение `source_changed`.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/e2e/tool.e2e.ts`.

### REQ-05

- Given инструмент и связанная заметка `note` `facet=pitfall` с канонической связью на карточку и уникальным текстом `thread-safety-marker`,
- When выполнен `wolf tool find thread-safety-marker` и `wolf tool find <tool>`,
- Then инструмент найден по тексту отзыва через FTS + `memory_edges`, выдача показывает признак отзыва (`notes`/`pitfall`/`latest`) и `negative_review`, не содержит рейтинга/звёзд; ошибка — отзыв не связывается или рейтинг появился.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/unit/adapters/sqlite-search-index.test.ts` (FTS по связанным объектам через `linkedSignalTargets`/`reviewSummariesForTargets`), `tests/e2e/tool.e2e.ts`.
- Канонический контракт связи (F-03), два положительных варианта и один негативный:
  - Given заметка создана с `--set related.decisions=mem_<tool-id>` (ребро `related_to`), When `find` по тексту заметки и по инструменту, Then инструмент найден и отзыв учтён в `Reviews`/`Warnings`.
  - Given заметка создана с markdown-ссылкой в теле `[tool-name](mem_<tool-id>)` (ребро `links_to`), When `find` по тексту заметки и по инструменту, Then инструмент найден и отзыв учтён.
  - Given заметка содержит голый текст `mem_<tool-id>` без ссылки и без `related.decisions`, When `find` по тексту заметки, Then связь НЕ создана (ребра `memory_edges` нет), инструмент по этому тексту не найден; ошибка — поиск трактует упоминание ID как связь.
  - Маппинг: unit `tests/unit/use-cases/tool-librarian.test.ts` + `tests/unit/adapters/sqlite-search-index.test.ts` (материализация рёбер `related_to`/`links_to`), e2e `tests/e2e/tool.e2e.ts`.
- Жалоба и `memory_edges` (F-01, F-07): Given жалоба сохранена через `wolf complain --about mem_<tool-id> --rule ... --evidence "unique-complaint-marker" --proposal ...`,
- When проверены `memory_edges`/индекс и выполнен `wolf tool find unique-complaint-marker` (и `wolf tool find <tool>`),
- Then `memoryEdges` даёт ребро `{from: complaint.id, to: tool.id, type: 'complain'}`, после индексации оно в `memory_edges`; инструмент найден по тексту жалобы; в выдаче `complaints=1/1`, предупреждение `complaint_open`; статус инструмента не изменился, `wolf get <tool-id>` открывает карточку; ошибка — жалоба не создаёт ребро/не находится по тексту, автоматический деприкейт или скрытие карточки.
- Маппинг: unit `tests/unit/adapters/sqlite-search-index.test.ts` (ребро `complain`, `linkedSignalTargets`, `reviewSummariesForTargets`), unit `tests/unit/domain/knowledge-edges.test.ts` (новый, `memoryEdges` для complaint с `about: mem_...` и отсутствие ребра для `about: agent:...`/`skill:...`), e2e `tests/e2e/tool.e2e.ts`.
- Пограничный (старая жалоба): Given жалоба создана в 4.0.2 без ребра в `memory_edges`, When `find` до переиндексации, Then связь не видна (документированное ограничение); When выполнен `wolf rebuild-index`, Then ребро появляется, жалоба находится поиском и учитывается в счётчике/предупреждении; ошибка — обещание мгновенной видимости старой жалобы или отсутствие связи после пересборки.
- Маппинг: `tests/unit/adapters/sqlite-search-index.test.ts`, `tests/e2e/tool.e2e.ts`.
- Given `wolf tool use <name>`, When выполнена,
- Then меняются только `usage_count`/`last_used_at` и событие `tool.used`; новый объект-отзыв не создан, отзывы/жалобы не меняются; ошибка — автоматически созданная заметка.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/e2e/tool.e2e.ts`.

### REQ-06

- Given жалоба на инструмент и read-only стюард, When стюард возвращает рекомендацию деприкейта с причиной `сломан парсер`, Then шаблон/поведение стюарда остаются read-only (`edit/bash/task deny`, `Return recommendations only`, без записи/команд); When ведущий по рекомендации выполняет `wolf tool deprecate <id> --reason "сломан парсер"` (уникальное слово причины `сломан`),
- Then статус `deprecated`, `deprecation_reason` сохранён до/вместе с переходом, итоговая карточка переиндексирована: `wolf get <id>` открывает карточку с причиной, `wolf search сломан` и `wolf tool find --include-deprecated` находят её с предупреждением `deprecated:сломан парсер`, обычный `find` её не предлагает; ошибка — удаление памяти, отсутствие причины в карточке/индексе (F-06), показ по умолчанию, попытка стюарда писать/запускать команды.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` (порядок записи причины + переиндексация), `tests/unit/adapters/sqlite-search-index.test.ts` (`tool_fields`/`tool_meta` с причиной), `tests/e2e/tool.e2e.ts`.
- When ведущий выполняет `wolf tool revive <id>`, Then статус `active` и инструмент снова доступен `find` без предупреждения `deprecated`.
- Маппинг: `tests/e2e/tool.e2e.ts`, `tests/unit/use-cases/tool-librarian.test.ts`.
- Негативный: `deprecate` без `--reason` (или пустая строка) → exit 1, статус и причина не изменены; открытая жалоба без решения ведущего (даже при рекомендации стюарда) статус не меняет.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`, `tests/e2e/tool.e2e.ts`.
- Кураторская экспозиция (F-09/R-01): Given шаблон `wolf-steward.md` установлен через `wolf init --full` / доставлен обновлением, When проверяется текст и permissions, Then он остаётся read-only (`edit: deny`, `bash: deny`, `task: deny`, `Return recommendations only`) и рекомендует разбирать отзывы/жалобы, деприкейт с `--reason`, не удалять память и после проверки дрейфа/устранения проблемы предлагать экспозицию существующей командой `wolf tool expose <name>`; ведущий применяет команды. Given файл инструмента изменён (дрейф), When выполнен `wolf tool expose <name>`, Then существующая строгая проверка отказывает с подсказкой `wolf tool register --update <name>`; после `--update` `expose` создаёт `SKILL.md` и не исполняет скрипт.
- Маппинг: `tests/e2e/base-set.e2e.ts`/`tests/e2e/init-cli.e2e.ts` (наличие инструкции и read-only permissions в установленном `wolf-steward.md`), `tests/unit/use-cases/tool-librarian.test.ts` и `tests/e2e/tool.e2e.ts` (`expose` при дрейфе и после `--update`).

### REQ-07

- Given чистая установка `wolf init --full` в tmp-проекте,
- When проверяются установленные `mr-wolf`, `wolf-developer`, `wolf-execute/SKILL.md`, `project-tools.md`, `wolf-steward`, а также `using-skills/SKILL.md`, `references/project-rules.md`, `references/routes-state.md`, `references/artifact-refinement.md`, `wolf-knowledge-contribute`,
- Then в них есть требование искать/использовать библиотеку (`wolf tool find`/`list`), цикл отзыва/деприкейта с причиной, канонический способ связи отзыва (`related.decisions=mem_<id>` или markdown-ссылка `[tool](mem_<id>)`), рекомендация стюарда про `wolf tool expose` и нет формулировки «только `--status active`»/обязательного `candidate`; ошибка — сохранившаяся старая формулировка или отсутствие нового шага.
- Инварианты 4.0.3 (R-03): Given те же установленные файлы, When проверяется их содержимое, Then сохранены hotfix-маршрут (`references/project-rules.md#hotfix`), observable example loop (`artifact-refinement.md`/`mr-wolf`/`wolf-execute`), lead-owned Wiki loop (`references/routes-state.md#project-wiki`), `knowledge_delta`/`wolf-knowledge-contribute` и `Return recommendations only` + `edit/bash deny` у `wolf-steward.md`; ошибка — потеря или противоречивая переформулировка любого маршрута 4.0.3.
- Маппинг: `tests/e2e/init-cli.e2e.ts`, `tests/e2e/base-set.e2e.ts` (проверка установленных шаблонов), unit-проверка шаблонов (`tests/integration/base-set-init.test.ts` — расширить существующий регрессионный тест на новые tool-правила и инварианты 4.0.3; при необходимости `tests/unit/use-cases/sync-base-set.test.ts`); ручная сверка `git grep` по `templates/base`.
- Given обновление существующего проекта со старыми шаблонами и защищённым пользовательским файлом,
- When выполнено штатное обновление `wolf upgrade --here --yes` (полный проектный шаг) либо перерисовка stamped base set `wolf sync`,
- Then затронутые шаблоны доставлены, пользовательский файл без маркера не перезаписан; минимальный `wolf init` (без `--full`) не ставит скиллы; ошибка — перезапись пользовательского файла, отсутствие обновлённых шаблонов или доставка скиллов в минимальный init.
- Маппинг: `tests/e2e/upgrade.e2e.ts`, `tests/e2e/init-minimal.e2e.ts`, `tests/integration/upgrade-here.test.ts`, `tests/e2e/base-set.e2e.ts`. `wolf update` — скрытая команда правки triage-полей памяти, не обновление проекта; в тестах и документации как способ обновления не используется.

### REQ-08

- Given Wiki-страница с `sources: [{ id: "mem_<tool-id>", revision: <текущая ревизия карточки> }]`,
- When страница валидируется/открывается,
- Then ссылка принимается существующим правилом ревизий (статус источника `matching`; при устаревшей ревизии — `stale` без падения); ответ открытия содержит имя/статус инструмента среди источников.
- Маппинг: `tests/unit/adapters/wiki-index.test.ts` (расширение), `tests/e2e/project-knowledge.e2e.ts`, `tests/e2e/wiki.e2e.ts`, `tests/e2e/tool.e2e.ts` (Wiki+tool сценарий).
- When выполнен `wolf tool find <query>`,
- Then для инструмента с Wiki-ссылкой выдача содержит строку `Wiki` с id/заголовком страницы; ошибка — отсутствие связи.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`.
- Пограничный: Given инструмент без Wiki-ссылок, When `find`, Then строка `Wiki` отсутствует, остальной формат по REQ-03 без ошибок.
- Граница области: связь только через `sources`; `related` не меняется и `mem_` в `related` не проверяется/вне области 4.1.0. `wolf brief` и MCP-команды инструментов не входят в требования 4.1.0 и не проверяются как обязанность.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts`.

### NFR-01

- Given tmp-проект с карточкой `candidate` в формате 4.0.2 и старым индексом, When после обновления выполняются открытие, `get`, `search`, `find` по словам из `title`/`body`/`tags`,
- Then данные читаются, старые tool-карточки находятся по старым колонкам сразу без ручных действий; миграция FTS (`tool_fields`, `tool_meta`) идемпотентна (повторное открытие не теряет строки); ошибка — отказ схемы на старом объекте/статусе или потеря карточки.
- Given legacy-карточка `candidate` с уникальным словом только в `contract_input`, When выполняется `find`/`search` до пересборки индекса, Then поиск по этому слову может не найти карточку (автоматического backfill `tool_fields`/`tool_meta` нет — ограничение зафиксировано); если legacy-карточка найдена по старым колонкам, `findTools` получает её поля через ограниченный точечный fallback (NULL `tool_meta`), не обходя проект; When выполнен штатный `wolf rebuild-index`, Then `tool_fields`/`tool_meta` заполнены, карточка находится по слову контракта через `find` и `search`, а fallback не требуется; ошибка — молчаливое обещание backfill или отсутствие карточки после пересборки.
- Given старая жалоба 4.0.2 на карточку без ребра `complain` в `memory_edges`, When после обновления выполнен `wolf rebuild-index`, Then ребро появляется и жалоба учитывается `find`; ошибка — потеря ребра после пересборки.
- Маппинг: `tests/unit/adapters/sqlite-search-index.test.ts` (миграция со старой таблицей без `tool_fields`/`tool_meta`, чтение `tool_meta` через `getByIds`/`search`, заполнение после rebuild, пересборка рёбер жалоб), `tests/unit/use-cases/tool-librarian.test.ts` (старый объект, ограниченный fallback), `tests/e2e/tool.e2e.ts` (legacy-карточка + `wolf rebuild-index`); гейт `npm run check`.

### NFR-02

- Given детерминированная фикстура из 100 карточек `tool` (100 уникальных имён/тегов/контрактов, существующие маленькие файлы скриптов в tmp-проекте) и тёплый SQLite-индекс,
- When выполняется замер по воспроизводимой методике:
  - фикстура создаётся скриптом `tests/perf/seed-perf-project.mjs` (новый, T5) для выбранной ревизии CLI (`--cli <path-to-cli.js> --project <tmp> --cards 100`);
  - каждый замер — скрипт `tests/perf/bench-cli-spawn.mjs` (новый, T5): 2 прогревочных запуска CLI отбрасываются, затем 7 измеренных запусков через спавн CLI; время — wall-clock по `process.hrtime.bigint()` вокруг запуска, включая старт Node; результат — JSON с `samples`, `median_ms`, `p90_ms`;
  - абсолютный бюджет: `wolf tool find tool-037` (и запрос по назначению) — медиана 7 прогонов ≤ 1000 мс (синхронизировано с бюджетом requirements ≤1 с);
  - базлайн для «≤20%»: ревизия 4.0.3 `88c4b8c8b5436dc8647797e160537e2930b9d363` в отдельном worktree (`git worktree add ../mister-wolf-4.0.3 88c4b8c8... && npm ci && npm run build`; runtime-код поиска в 4.0.3 совпадает с 4.0.2, патч меняет только шаблоны/доки/тест), та же машина, копия того же проекта-фикстуры, тот же запрос и та же процедура (2 прогрева + 7 прогонов) для существующей команды `wolf search tool-037`; затем та же процедура для `wolf search tool-037` на 4.1.0; критерий `median_4.1.0(search) ≤ 1.20 × median_4.0.3(search)`;
  - допустимый шум: гейт по медиане 7 прогонов, одиночный выброс не валит; при разбросе `(max-min)/median > 50%` замер повторяется один раз; baseline и новая ревизия замеряются back-to-back в одной сессии машины (допустимо повторение пары при внешней нагрузке);
  - команды для отчёта T5:
    ```text
    node tests/perf/seed-perf-project.mjs --cli ../mister-wolf-4.0.3/dist/bootstrap/cli.js --project /tmp/wolf-perf-base --cards 100
    cp -R /tmp/wolf-perf-base /tmp/wolf-perf-410
    node tests/perf/bench-cli-spawn.mjs --cli ../mister-wolf-4.0.3/dist/bootstrap/cli.js --cwd /tmp/wolf-perf-base --cmd "search tool-037" --warmup 2 --runs 7
    node tests/perf/bench-cli-spawn.mjs --cli ./dist/bootstrap/cli.js --cwd /tmp/wolf-perf-410 --cmd "search tool-037" --warmup 2 --runs 7
    node tests/perf/bench-cli-spawn.mjs --cli ./dist/bootstrap/cli.js --cwd /tmp/wolf-perf-410 --cmd "tool find tool-037" --warmup 2 --runs 7
    ```
- Then медиана `tool find` ≤1000 мс, медиана `search` 4.1.0 ≤1.20× базлайна 4.0.3; ошибка — превышение бюджета или деградация существующего поиска.
- Абсолютный бюджет в CI: `tests/e2e/tool-find-perf.e2e.ts` (новый, T5) создаёт tmp-проект с 100 карточками, прогревает индекс (2 запуска), измеряет 7 запусков `runCli(['tool', 'find', ...])` и проверяет медиану ≤1000 мс.
- Given индексация/поиск, When отслеживается файловый порт,
- Then `script_path` не открывается для индексации; при `find` исходники открываются только для digest финальных возвращаемых результатов: число чтений файлов ≤ числа результатов (≤limit, по умолчанию ≤5), независимо от размера буфера `limit+5`; полного обхода проекта нет; ошибка — чтение исходников при индексации, чтение для кандидатов вне финального среза или обход каталога.
- Маппинг: `tests/unit/adapters/sqlite-search-index.test.ts` (FTS-план и вызовы fs), `tests/unit/use-cases/tool-find.test.ts` (новый: бюджет/количество чтений, срез ≤limit), `tests/e2e/tool-find-perf.e2e.ts` (новый), `tests/perf/seed-perf-project.mjs`, `tests/perf/bench-cli-spawn.mjs` (новые, T5), `npm run check`.

### NFR-03

- Given карточка с `run_command: "touch should-not-exist"` и скрипт с побочным эффектом,
- When выполняются `find`, `list`, `get`, `use`,
- Then файл `should-not-exist` не создаётся, скрипт не запускается, Wolf выводит команду только текстом; ошибка — любой запуск/запись вне разрешённых путей.
- Маппинг: `tests/e2e/tool.e2e.ts` (маркерный файл отсутствует), `tests/unit/use-cases/tool-librarian.test.ts` (fs-порт: нет exec, запись только в разрешённые пути).
- Given попытки `script_path`/`cwd`/`--resource`: `../outside.sh`, абсолютный путь, symlink наружу; `cwd` = корень/`.` (допустимо), `cwd` = несуществующий каталог/файл (`projectDir` отказ); значения с токенами (`ghp_...`, `Authorization: Bearer ...`, `password=...`),
- When выполняется регистрация/find,
- Then отказ `UserFacingError` без эха секрета, секреты не появляются в выдаче; жалоба/отзыв не удаляют память и не меняют права; ошибка — приём пути/секрета или утечка строки.
- Маппинг: `tests/unit/use-cases/tool-librarian.test.ts` (path traversal/symlink/`projectDir`/secret-паттерны), `tests/e2e/tool.e2e.ts` (вывод без секрета).

### NFR-04

- Given собранный релиз 4.1.0,
- When проверяются артефакты: `CHANGELOG.md`, release notes, `docs/reference/cli.md`, `docs/site/**/tool-economy.md`, шаблоны,
- Then все изменения кода/шаблонов/документации входят в выпуск, версия назначается при выпуске, документация совпадает с фактическим `--help`; `npm run check` и e2e проходят.
- Маппинг: релизная задача плана, прогон `npm run check`, e2e (`tests/e2e/init-cli.e2e.ts`, `tests/e2e/init-minimal.e2e.ts`, `tests/e2e/base-set.e2e.ts`, `tests/e2e/upgrade.e2e.ts`, `tests/integration/upgrade-here.test.ts`), ручная сверка `wolf tool --help`/`wolf tool register --help`/`wolf tool find --help` с `docs/reference/cli.md`.

## Прогоны

- Точечно: `npx vitest run tests/unit/use-cases/tool-librarian.test.ts tests/unit/use-cases/tool-find.test.ts tests/unit/adapters/sqlite-search-index.test.ts`
- E2E tool: `npx vitest run tests/e2e/tool.e2e.ts`
- E2E доставки/обновления: `npx vitest run tests/e2e/init-cli.e2e.ts tests/e2e/init-minimal.e2e.ts tests/e2e/base-set.e2e.ts tests/e2e/upgrade.e2e.ts tests/integration/upgrade-here.test.ts`
- Перф: `npx vitest run tests/e2e/tool-find-perf.e2e.ts` (абсолютный бюджет `find`), плюс воспроизводимый baseline-прогон `tests/perf/seed-perf-project.mjs`/`bench-cli-spawn.mjs` на 4.0.3 и 4.1.0 по методике NFR-02 (результаты — в отчёт T5).
- Полный гейт: `npm run check`
- Ручная проверка доставки: `wolf init --full` и `wolf init` без `--full` в tmp-проекте; штатное обновление существующего проекта — `wolf upgrade --here --yes`; перерисовка base set — `wolf sync`; сверка шаблонов `grep` на старую формулировку `--status active`/обязательного `candidate`; проверить, что `wolf update` не используется как команда обновления проекта.
