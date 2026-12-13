# Память: документы, состояние и опыт

Документы проекта — память: требования, архитектура, исследования, планы и инструкции остаются каноничными в исходных файлах. Wolf добавляет ссылки и нативные записи для решений, рабочих тредов, уроков, правил, инструментов и лиц агентов. Поисковый индекс производен и не заменяет исходный документ.

Чтобы поручить задачу Wolf, выбирать тип записи не требуется. Ответственные агенты сохраняют существенное состояние и подбирают нужный вид записи. Справочник ниже нужен для просмотра, администрирования и настройки.

Регистрация не означает полное чтение каждого файла, сохранение не равно доставке: контекст выбирается для задачи. Рабочие заметки — предварительное состояние, а не принятые правила; мутация лиц, агрегация уроков и поддержание документов имеют разную ответственность.

## Навигация по памяти проекта

```sh
wolf graph search "изоляция worktree"
wolf graph links 'doc:docs/site/ru/guide/read-isolation.md'
wolf graph open 'doc:docs/site/ru/guide/read-isolation.md' --lines 40
wolf brief --topic "изоляция worktree"
```

Поиск возвращает разделы Markdown и записи памяти с идентификатором, ревизией и коротким фрагментом. Флаг `--history` включает архивные и заменённые записи. Команда `graph links` показывает входящие и исходящие связи. Если результат содержит `nextOffset`, его можно передать в `--offset` для следующей страницы. Флаг `--revision` у команды `graph open` проверяет, совпадает ли текущий источник с найденной ревизией.

Обычный поиск, `graph links`, `graph open` и `wolf scan` проверяют изменения в текущем рабочем дереве. Тематический `brief` применяет действующую политику допуска записей.

Для серии запросов можно выполнить `wolf graph search "изоляция worktree" --indexed` (в MCP `mr-wolf_knowledge` передайте `indexed: true` для `search`). Сначала создайте снимок обычным поиском или `wolf scan`. В ответе `snapshot: "unchecked"` означает, что документы могли измениться. Записи памяти ищутся как обычно. Перед использованием источника проверьте его через `graph open --revision`.

- `wolf graph status` показывает поколение, счётчики и объём базы документов в байтах. Свободные страницы входят в общий размер и доступны для повторного использования.
- `wolf graph doctor` проверяет целостность SQLite и соответствие строк FTS документам. Разбивка по таблицам доступна при наличии `dbstat`.
- `wolf graph optimize` объединяет сегменты FTS. Файл может сохранить прежний размер.
- `wolf graph rebuild` заново индексирует все документы из исходников. Записи памяти сохраняются.

## Wiki проекта

Исполнитель может сохранить краткое объяснение и выражения, по которым его будут искать коллеги. Агент пишет текст сам. Wolf связывает его с первоисточниками и индексирует средствами FTS5.

Например, раздел о восстановлении подписок написан по-английски. Чтобы найти его по запросу «пропали котировки», добавьте этот синоним. Сначала выполните `wolf graph search subscriptions`. Сохраните пример в `page.json`, заменив идентификатор и ревизию на точные значения из ответа.

```json
{
  "id": "wiki:subscriptions",
  "type": "topic",
  "title": "Subscription recovery",
  "summary": "Restore subscriptions after reconnecting.",
  "author": "agent:researcher",
  "sources": [{ "id": "doc:network.md#recover", "revision": "<revision>" }],
  "keywords": ["MQTT"],
  "aliases": ["пропали котировки"],
  "questions": ["Why are quotes missing after reconnect?"]
}
```

```bash
wolf wiki contribute --input page.json
wolf wiki search "пропали котировки"
wolf wiki open wiki:subscriptions
wolf wiki sources wiki:subscriptions
wolf graph links wiki:subscriptions
wolf wiki history wiki:subscriptions --limit 5
wolf wiki status
```

Для ввода JSON через stdin используйте `--input -`. Страница типа `fragment`, `topic`, `region` или `overview` должна ссылаться хотя бы на один раздел или документ Markdown либо запись памяти `mem_…`. Указывайте ID других страниц в `related`. Источники относятся ко всему резюме. Независимые утверждения с разными источниками лучше разделить.

Поиск учитывает название, вопросы, синонимы, ключевые слова и резюме. Выполните `wolf graph open <id> --revision <revision>` для проверки исходного фрагмента. Статус `unreviewed` означает, что ревизии совпадают, а смысл резюме ещё не проверен. Автор может отметить неполноту (`partial`) или противоречие (`conflicted`). Изменившийся или недоступный источник даёт `stale`. Строки в ссылке относятся к указанной ревизии.

Чтобы изменить страницу, скопируйте объект `page`, удалите `createdAt`, переименуйте `revision` в `baseRevision` и передайте полную новую версию. Если другой агент уже обновил страницу, перечитайте её и объедините изменения. Команда `wiki open <id> --revision <revision>` открывает предыдущий текст.

База `.wolf/memory/wiki.sqlite` сохраняется при пересборке графа. Связанные рабочие деревья видят общие страницы, а документы сверяются по текущему дереву. Записывайте только сведения, которые можно раскрыть всему проекту. Автоматического включения в инструкции агента нет.

### Как исполнители пополняют Wiki

В полной установке `wolf-knowledge-retrieve` помогает проверить уже известные ответы. При полезной находке исполнитель возвращает в RESULT поле `knowledge_delta` по правилам `wolf-knowledge-contribute`. Для рутинного задания поле можно пропустить. После приёмки ведущий проверяет доказательства и право раскрытия сведений всему проекту, добавляет автора и передаёт пакет. Движок принимает явный JSON. Произвольный текст переписки не сканируется.

Например, раздел о подписках отвечает на вопрос, который поиск пропустил. Выполните `wolf wiki open wiki:subscriptions`, подставьте значение `page.revision` в `baseRevision` и сохраните пакет в `delta.json`.

```json
{
  "author": "agent:researcher",
  "knowledge_delta": {
    "contributions": [
      {
        "action": "alias",
        "id": "wiki:subscriptions",
        "baseRevision": "<page revision>",
        "queries": ["Почему перестали приходить котировки?"]
      }
    ]
  }
}
```

```bash
wolf wiki apply --input delta.json
wolf wiki search "Почему перестали приходить котировки?"
wolf wiki pending --limit 10
```

В пакете до четырёх действий, по одному на страницу. Для существующей страницы укажите `id` и `baseRevision`. В `sources` передавайте только `id` и `revision` каждого первоисточника.

- `create` создаёт страницу по полям `id`, `type`, `title`, `summary`, `sources`. Можно добавить `keywords`, `aliases`, `queries`.
- `extend` добавляет абзац `summary` и его `sources`, сохраняя прежний текст.
- `alias` дополняет `aliases` или `queries`. `link` указывает на другую страницу через `target`.
- `correct` и `dispute` отправляют `reason` и `sources` на рассмотрение. Для `gap` достаточно `reason` без привязки к странице.

Статусы квитанций — `applied`, `queued`, `duplicate`. При сбое связи повторите тот же пакет. При конфликте весь пакет откатывается. Перечитайте страницу, сверьте источники и передайте только недостающие дополнения. Очередь доступна через `pending`. Её элементы не попадают в поиск по страницам.

## Восемь типов

| Тип         | Что собой представляет                                | Где живёт (thread / shared)    | Жизненный цикл                                                       | Поля сверх базовых                                                                                            |
| ----------- | ----------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `rule`      | стоящая инструкция, которой агент следует             | — / `shared/rules`             | active, superseded, obsolete, proposed, accepted, rejected, archived | `scope` (project\|global), `applies_to`, `trigger`, `trigger_keywords`                                        |
| `lesson`    | грабли или практика, которые должны всплывать позже   | `lessons/` / `lessons/`        | полный (active, open, resolved, stale, conflicting, paused, …)       | `trigger_keywords`                                                                                            |
| `decision`  | выбранный вариант и то, что он победил                | `decisions/` / `decisions/`    | active, superseded, rejected, obsolete                               | `thread` (опционально)                                                                                        |
| `thread`    | многошаговая работа в процессе                        | `threads/<tid>/WORK-THREAD.md` | active, paused, blocked, waiting_answer, open, completed, archived   | `goal` (обязателен), `current_state`, `next_steps`                                                            |
| `complaint` | поданная жалоба на правило или плейбук                | `notes/` / `shared/complaints` | open, resolved, rejected, archived                                   | `about`, `rule`, `evidence`, `proposal`, `triage`, `resolution`, `dispatch_ages`, `corroborations`            |
| `tool`      | зарегистрированный скрипт для reuse                   | — / `shared/tools`             | candidate, active, deprecated, archived                              | `name`, `script_path`, `language`, `contract_*`, `usage_count`, `last_used_at`, `deprecation_reason`          |
| `face`      | playbook агента как версионируемый канон (с 2.17)     | — / `shared/faces`             | active, superseded, archived                                         | `owner_skill`, `version`, `reason` (обязательны), `based_on`, `initiator` — создание только через `wolf face` |
| `note`      | всё остальное: наблюдение, контекст, метрика, история | `notes/` / `shared/notes`      | полный                                                               | `facet` (enum, обязателен при add)                                                                            |

## Какой тип выбрать

| Ситуация                                               | Пишите         |
| ------------------------------------------------------ | -------------- |
| «нужно, чтобы агент всегда делал X» (или никогда)      | `rule`         |
| «наткнулся на грабли — пусть не повторяют»             | `lesson`       |
| «выбрали Y вместо Z»                                   | `decision`     |
| «идёт многошаговая работа»                             | `thread`       |
| «что-то не так с правилом или плейбуком»               | `complaint`    |
| «регистрирую скрипт для reuse»                         | `tool`         |
| «playbook агента нужна новая версия»                   | `wolf face`    |
| всё остальное — наблюдение, контекст, метрика, история | `note` + фасет |

## Рабочий обмен между агентами

Промежуточный результат, checkpoint и handoff — `note/history`; текущий мандат и гипотезы — `note/context`; нужные измерения — `note/metric`. L0/L1 сохраняет только значимые контрольные точки и передаёт получателю точные ID с кратким контекстом. L2 возвращает сообщение; отсутствие прав записи не обходится прямой правкой `.wolf`.

Рабочие записи явно имеют `memory_class: working`, `truth_role: proposed_knowledge`, `lifetime: short_term` (либо `session` для одноразового контекста), `review_state: proposed`, `status: active`. Это не уроки и не предложения правил; `review_state` сам по себе не включает их в работу Стюарда. Пул агрегации — `lesson/active`, триаж — `complaint/open`. Настоящие переносимые уроки и дефекты правил выделяются отдельно со ссылкой на evidence.

Связь с тредом задаётся поддержанным ребром `related_to`, task/thread ID и следующий шаг также указываются в теле. Не добавляйте вымышленные поля к `note`. `lifetime` не означает автоматический TTL; scope не является защитой чтения. После подтверждённой передачи/завершения ответственный архивирует ненужное, сохраняя требуемый след и ссылки. Память не доставляется целиком каждому воркеру и не заменяет четыре основных документа FULL в `docs/dev/`.

## Фасеты

Фасет — **«характер записи»**. Словарь по умолчанию закрытый, восемь значений: `howto`, `pitfall`, `context`, `metric`, `history`, `legacy`, `constraint`, `proposal`.

| Фасет        | Характер записи                    |
| ------------ | ---------------------------------- |
| `howto`      | проверенный способ что-то сделать  |
| `pitfall`    | грабли, которых надо избегать      |
| `context`    | фон, который нужен читателю        |
| `metric`     | число, за которым стоит следить    |
| `history`    | как всё стало так                  |
| `legacy`     | устаревшее, но ещё держит нагрузку |
| `constraint` | граница, которую надо уважать      |
| `proposal`   | структурированное предложение      |

`proposal` одновременно — **сигнал-фасет**: на не-note core-типах он маркирует структурированное предложение (`wolf propose`) с обязательным контрактом из 5 полей — `addressee`, `basis`, `proposed_change`, `expected_benefit`, `applicability_bounds`.

Механика:

- фасет **выбирается из списка** при add (`--facet`); свободный ввод запрещён — ошибка перечисляет допустимые значения: `Error: Invalid facet "x" for type "note" (valid values: …)`;
- `facet` **обязателен для `note`**; на остальных core-типах допустимо единственное значение — сигнал-фасет `proposal`;
- словарь настраивается: `facets.character` в `.wolf/config.yaml` (7–10 значений) — см. [Конфигурация](/ru/guide/configuration).

## Цвета фасетов

В выводе `list`, `search` и `call` фасеты подсвечиваются цветом — **только подсветка**, не канал смысла:

- `howto` зелёный, `pitfall` красный, `context` синий, `metric` жёлтый, `history` пурпурный, `legacy` серый (dim), `constraint` циан.
- Цвета включаются **только в интерактивном терминале (TTY)**. Пайп и не-TTY вывод — то, что получают агенты — автоматически плоский текст.
- Отключается переменными `NO_COLOR` и `WOLF_NO_COLOR`.
- Карта цветов статическая, в коде, а не в конфиге; кастомные фасеты из `facets.character` рендерятся без цвета.

## Статусы thread: blocked, waiting_answer, open

Бывшие типы `blocker`, `info-request` и `open-question` — теперь статусы треда (`thread`):

| Статус           | Смысл                         |
| ---------------- | ----------------------------- |
| `blocked`        | тред ждёт внешнего разрешения |
| `waiting_answer` | тред задал вопрос наверх      |
| `open`           | открытый вопрос без адресата  |

Разрешение: → `active` (работа продолжается) или → `archived` (забросили). Содержательное наполнение — impact и workaround блокера, текст вопроса — живёт note'ом в треде с подходящим фасетом.

## Память в git worktree

С 2.16 linked git worktree делит память с основным чекаутом: memory-root резолвится в общий `.wolf/` (через git common-dir), а отрисованные `.opencode/` файлы остаются локальными для ворктрии. Вне git — или без common-dir — используется локальный `.wolf/`, как раньше.

Записи из ворктрии по умолчанию скоупятся: объект получает `scope: worktree:w-<12hex>` — идентичность ворктрии, hash её реального пути (с 2.17.1; старые объекты с `worktree:<имя>` остаются читаемыми). Переименование или перенос копии меняет её идентичность — прежние записи перестают доставляться и всплывают в `wolf doctor` как осиротевшие скоупы. Доставка в `wolf call` и `wolf brief` учитывает скоуп. Команды просмотра читают записи всего проекта (см. [Изоляция чтения](/ru/guide/read-isolation)). Универсальные факты исключаются явно: `wolf add --scope main`. Доставка scoped-объектов в основной чекаут — явная команда; legacy-скоуп с именем, подходящим нескольким ворктриям, — честный конфликт, а не молчаливая догадка:

```bash
wolf promote my-feature   # scoped-объекты ворктрии становятся main
```

Related-пути (`related.files` / `related.docs`) нормализуются в project-relative при записи; абсолютный путь вне проекта — отказ записи. Осиротевшие scope удалённых ворктрий — находка doctor; очистка остаётся за владельцем (автоудаления нет).

## Чтение данных до 2.13

Существующая инсталляция продолжает работать без миграции — старые данные читаются через alias-чтение:

- старые frontmatter-типы отображаются как новые по карте миграции (`blocker` → `note` + фасет `pitfall` и т.д.);
- старые каталоги (`documents/`, `sessions/`, `councils/`, `escalations/`, `calls/`, `playbooks/`, `blockers/`) остаются корнями чтения; первый update переносит объект на новый путь.

Полная карта и порядок миграции: [Миграция на 2.13](/ru/guide/migration-2.13).

## Идентификаторы записей

Новая запись получает id при создании: `mem_<YYYYMMDD>_<english-slug>_<hash6>`. Slug даёт агент-создатель — `wolf add --slug release-plan` или поле `slug` MCP-инструмента `add` — потому что Wolf local-first и не вызывает переводчик из CLI. Команда валидирует формат (нижний регистр, `a-z0-9` и дефисы), нормализует регистр и разделители и никогда не транслитерирует заголовок. Без валидного slug id строится как `mem_<YYYYMMDD>_<hash6>` — без слов. Slug, который передан, но невалиден (кириллица, пунктуация), даёт предупреждение в stderr; отсутствие slug молчит — сигнал в самом id без слов в строке `Created memory object:`, а назвать запись можно флагом `--slug`.

Хеш детерминирован: тот же slug в тот же день даёт тот же id, поэтому идентификаторы предсказуемы и повторяемы.

Как выбрать slug: короткие английские слова через дефис (`release-plan`, `cache-pitfall`, `upgrade-report-ux`). Верхний регистр и подчёркивания нормализуются (`Release_Plan` → `release-plan`); кириллица и пунктуация не транслитерируются, а отклоняются. Две строки показывают всю разницу:

```text
wolf add --type lesson --title "Cache breaks CI" --slug cache-pitfall
Created memory object: mem_20261106_cache-pitfall_821d42      ← имя задано

wolf add --type lesson --title "Кэш ломает CI"
Created memory object: mem_20261106_f60f73                     ← без slug: id без слов
```

Реальная коллизия двух разных записей получает детерминированный суффикс `-2`, `-3`; повторная запись с тем же заголовком и типом при том же slug (или без него) даёт тот же id и отклоняется с подсказкой (`wolf edit` / `wolf supersede` / другой `--slug` или `--title`), потому что это дубль. Содержание не сравнивается: новой записи с тем же заголовком нужен другой `--slug` или `--title`. Потоки, которые законно создают несколько записей под одной меткой (жалобы на то же правило, wrap-up сессии, записи совета), различают их по содержанию, поэтому каждая получает свой id. Существующие id не переименовываются: старые транслитерированные id читаются, ищутся и остаются ссылаемыми, поэтому «смешанный» вид памяти — ожидаемое состояние, а не миграционный долг.

## Примеры

```bash
# повседневная фиксация: note с фасетом
wolf add --type note --facet pitfall \
  --title "SQLite WAL ломается на NFS" \
  --body "WAL требует shared memory; держите индекс на локальном диске." \
  --tags "sqlite,ops"

# многошаговая работа: тред (goal обязателен)
wolf thread add --title "Релиз 2.13" \
  --goal "Довести волну таксономии" \
  --current-state "Доки в работе" \
  --next-steps "дописать гайд по памяти,прогнать проверки"

# урок, который должен всплывать на смежной работе
wolf add --type lesson \
  --title "Перед новым скриптом запускать wolf search" \
  --body "Похожий скрипт часто уже есть в tool-памяти." \
  --set trigger_keywords="[script,tool,rewrite]" --confidence medium

# фасет — полноценный фильтр
wolf list --type note --facet pitfall
```

Полный список флагов: [справочник CLI](/ru/guide/cli/memory).

## Приложение: жизненный цикл объектов

Каждый объект несёт статус из union в **18 статусов** — 16 общих плюс `blocked` и `waiting_answer`, специфичные для треда (см. [Статусы thread](#статусы-thread-blocked-waiting-answer-open)):

`active`, `open`, `resolved`, `stale`, `conflicting`, `superseded`, `archived`, `paused`, `completed`, `answered`, `rejected`, `obsolete`, `proposed`, `accepted`, `candidate`, `deprecated`, `blocked`, `waiting_answer`.

Переходы (зеркалируют `ALLOWED_TRANSITIONS` в коде; эффективное множество для типа = матрица ∩ декларированный lifecycle типа):

| Переход                                                         | Куда                                                                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `active`                                                        | stale, superseded, archived, conflicting, completed, resolved, obsolete, answered, deprecated, paused, blocked, waiting_answer, open |
| `open`                                                          | resolved, rejected, archived, answered, active                                                                                       |
| `resolved` / `completed` / `answered` / `rejected` / `obsolete` | archived                                                                                                                             |
| `stale`                                                         | active, archived                                                                                                                     |
| `conflicting`                                                   | active, archived                                                                                                                     |
| `paused`                                                        | active, archived                                                                                                                     |
| `blocked`                                                       | active, archived — тред: работа продолжается или тред заброшен                                                                       |
| `waiting_answer`                                                | active, archived — тред: ответ пришёл или вопрос снят                                                                                |
| `proposed`                                                      | accepted, rejected, archived                                                                                                         |
| `accepted`                                                      | active, obsolete, archived                                                                                                           |
| `candidate`                                                     | active, deprecated, archived                                                                                                         |
| `deprecated`                                                    | active, archived (реанимация tool)                                                                                                   |
| `superseded` / `archived`                                       | терминальные — переходов нет                                                                                                         |

Для `thread` (lifecycle: `active`, `paused`, `blocked`, `waiting_answer`, `open`, `completed`, `archived`) эффективные переходы: `active` → `paused` / `blocked` / `waiting_answer` / `open` / `completed` / `archived`; `paused` / `blocked` / `waiting_answer` / `open` → `active` или `archived`; `completed` → `archived`.

Команды:

```bash
wolf transition mem_002 accepted   # смена статуса (актор: --actor, дефолт user:cli)
wolf supersede mem_001 mem_002     # mem_001 заменён mem_002: status=superseded + superseded_by
wolf get mem_001 --latest          # дойти по цепочке до актуального
```

`supersede` валидирует оба id, ставит старому объекту `status: 'superseded'` + `superseded_by: <newId>`, пишет событие `memory.superseded` и переиндексирует поиск. `superseded` и `archived` терминальные — «назад» только новым объектом.

### Графемы статусов

Статус всегда читается по форме узла и подписи — цвет лишь вторичное усиление. Те же восемь графем используются в документации, CLI и hero-терминале:

| Графема                                                                                                                       | Статус      | Значение                              |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------- |
| <span class="wolf-glyph wg-active" aria-hidden="true">──●</span>                                                              | ACTIVE      | действует                             |
| <span class="wolf-glyph wg-verified" aria-hidden="true">──✓</span>                                                            | ACCEPTED    | проверен, принят                      |
| <span class="wolf-glyph wg-proposed" aria-hidden="true">──◆</span>                                                            | PROPOSED    | черновик, ждёт ревью                  |
| <span class="wolf-glyph wg-blocked" aria-hidden="true">──×</span>                                                             | OPEN        | требует внимания — блокеры, вопросы   |
| <span class="wolf-glyph wg-stale" aria-hidden="true">──○</span>                                                               | STALE       | не окупается, кандидат в отставку     |
| <span class="wolf-glyph wg-superseded" aria-hidden="true"><span class="wg-old">○──</span><span class="wg-new">●</span></span> | SUPERSEDED  | заменён новым, цепочка                |
| <span class="wolf-glyph wg-archived" aria-hidden="true">──□</span>                                                            | ARCHIVED    | терминальный, хранится для истории    |
| <span class="wolf-glyph wg-conflict" aria-hidden="true">●╱●</span>                                                            | CONFLICTING | два объекта претендуют на одну правду |

## Приложение: оси управления

Три оси отделяют рабочие заметки от канона и держат накопленное знание честным:

| Ось            | Значения                                                                                              | Смысл                                        |
| -------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `memory_class` | working \| canonical                                                                                  | рабочее состояние против устоявшегося канона |
| `truth_role`   | proposed_knowledge \| accepted_knowledge \| source_of_truth (для `agent:*` дефолт proposed_knowledge) | эпистемический вес записи                    |
| `lifetime`     | long_term \| short_term \| session                                                                    | как долго объект должен иметь значение       |

Вместе с жизненным циклом это делает устаревшее знание видимым, а заменённое — достижимым, но не на пути: записанное агентом по умолчанию не притворяется источником истины.

## Приложение: инъекции

`wolf call` собирает контекст для начала сессии (или вызова). Механика:

1. База: все active `call-injection` — до-2.13-тип или его форма 2.13, note с `alias_origin: call-injection`.
2. `--for <topic>`: матчинг `trigger_keywords` по токенам темы + FTS-fallback по индексу (limit 10); присоединяются active `lesson` и `rule` с совпавшими `trigger_keywords`; если ничего не нашлось — fallback: до 3 правил без ключевого совпадения.
3. `--thread <id>`: добавляются все active правила со scope=project + active блокеры этого треда.
4. Ранжирование по `finalScore` (importance, confidence, давность updated_at).
5. Бюджет: `--compact` без числа → 1200 символов, числом → N; без флага — без лимита; сверх бюджета — truncated.
6. Результат: `{ blocks, truncated, deliveredIds }`.

```bash
wolf call                          # всё активное
wolf call --for "vitest" --compact # по теме, бюджет 1200 символов
wolf call --thread thr_001 --compact 800
```

Та же механика работает и на стороне агента: память через MCP плюс платформенные интеграции не дают сессии начинать вслепую.
