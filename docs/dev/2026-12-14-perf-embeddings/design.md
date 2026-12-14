# 3.15.0 Performance & Vector Retrieval — Design

Status: PROPOSED (на design-ревью; утверждает владелец/ревьюер волны)
Requirements: `docs/dev/2026-12-14-perf-embeddings/requirements.md` (PROPOSED, main `75d885bf`)
Ветка: `feat/perf-embeddings-3.15.0`. Базовая ревизия кода: main `75d885bf`.
Test-plan: готовится параллельно (см. §12 «Передача test-plan»).

Отличать в тексте: **решение** (принимается этим документом, отмечено ADR) от
**предложения** (требует подтверждения ревью/владельца). Отклонение от буквы
REQ-B1 (sqlite-vec) помечено явно — ADR-3.

---

## 1. Глоссарий

| Термин                 | Значение                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Тёплый путь            | retrieval-запрос по уже построенным индексам (без rebuild/validate)                                                                |
| `index` (search index) | `cache/index.sqlite`, адаптер `SQLiteSearchIndex` (`memory_search` FTS5 + `memory_meta` + `learning_signals`)                      |
| `documents`            | `cache/knowledge-v1-<worktree                                                                                                      | main>.sqlite`, `DocumentKnowledgeIndex` (граф документации) |
| `wiki index`           | `.wolf/memory/wiki.sqlite`, `WikiIndex` (wiki_revisions/wiki_search/wiki_edges/wiki_confirmations)                                 |
| Resolver               | доменная функция «id → MemoryObject \| null»: сначала индексная выборка, при промахе — точечный `store.get` (reparse одного файла) |
| Фрагмент               | единица векторизации: секция документа/страницы или объект памяти, ≤512 токенов                                                    |
| Векторная база         | `cache/vectors-v1-<worktree                                                                                                        | main>.sqlite` (фаза B), полностью восстановляемый кэш       |
| Provider               | порт `EmbeddingProvider`: ONNX-инференс эмбеддингов                                                                                |
| RRF                    | Reciprocal Rank Fusion, слияние ранговых списков                                                                                   |
| Машинный воркер        | holder межпроцессного лока индексации «один на компьютер» (REQ-B5)                                                                 |

## 2. Обзор решения

Фаза A устраняет полный `store.list()` (reparse всех markdown-объектов памяти) из
тёплого retrieval-пути: полные проекции объектов уже лежат в `memory_search` +
`memory_meta` (`rowToResult` восстанавливает `MemoryObject`), а рёбра объектов
памяти (`memoryEdges`) впервые материализуются в SQLite-таблицу `memory_edges`.
Валидация источников и «linked»-расширение графа переходят на точечные выборки по
id. Параллельный доступ — WAL + существующий busy_timeout + retry-обёртка.

Фаза B добавляет опциональный (по умолчанию выключенный) векторный контур:
порт `EmbeddingProvider` (ONNX INT8, ленивый импорт `onnxruntime-node`), хранилище
векторов на чистом SQLite (BLOB float32 + точный cosine-scan на JS — ADR-3,
sqlite-vec не входит в 3.15.0), машинный lock-воркер, CLI `wolf embeddings …`,
режимы `vector`/`hybrid` с graceful fallback на adaptive (hybrid — RRF k=60).

Инвариант совместимости: при выключенных embeddings вывод всех существующих
команд байт-в-байт прежний (единственное документированное исключение — `doctor`
получает секцию embeddings, REQ-B6; см. §11).

## 3. Фаза A — производительность

### 3.1 Компоненты и ответственность

| Компонент                                  | Изменение                                                                                                                                                             | Ответственность                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `adapters/sqlite/sqlite-schema.ts`         | + таблица `memory_edges` (§3.2)                                                                                                                                       | материализация рёбер объектов памяти                                                    |
| `adapters/sqlite/sqlite-search-index.ts`   | + `getByIds()`, + `edgesTouching(id)`, + `edgeOriginsForTargets(roots, types)`, + бэкфилл                                                                             | точечные выборки полных объектов и рёбер                                                |
| `domain/knowledge-edges.ts` (новый)        | перенос `memoryEdges`/`linkTarget` из `project-knowledge.ts`                                                                                                          | общий чистый модуль рёбер (use-case + адаптер бэкфилла, без цикла импортов)             |
| `app/use-cases/object-resolver.ts` (новый) | `resolveObjects(ids)`                                                                                                                                                 | id→объект: индекс → fallback `store.get`, live-фильтр, исключение `project-scan-latest` |
| `app/use-cases/adaptive-retrieval.ts`      | убран `store.list()` (:107); graph-обход `for (const m of memory.values())` → SQL по `memory_edges`; `wiki.inspect(pages, objects)` → `wiki.inspect(pages, resolver)` | тёплый путь без полного обхода                                                          |
| `app/use-cases/agent-wiki.ts`              | `checkSources(citations, knownMemory?)` → `checkSources(citations, resolveRevision)`; `inspect(pages)` без списка объектов                                            | валидация источников точечными выборками                                                |
| `app/use-cases/project-knowledge.ts`       | `atlas()` (:165), `links()` (:297), `open()` (:360) — на индексные выборки                                                                                            | REQ-A2                                                                                  |
| `adapters/sqlite/sqlite-connection.ts`     | + `openSqlite()` c WAL, + `withWriteRetry()`                                                                                                                          | REQ-A3                                                                                  |

Гейт REQ-A2 («grep-гейт») фиксируется тестом: в `adaptive-retrieval.ts`,
`project-knowledge.ts`, `agent-wiki.ts` нет вызова `store.list(`; полный обход
остаётся только в командах rebuild/validate/doctor и в build фазы B (другие
модули — это их назначение, REQ-A2).

### 3.2 Схема `memory_edges` (index.sqlite)

```sql
CREATE TABLE IF NOT EXISTS memory_edges (
  origin      TEXT NOT NULL,   -- id объекта памяти (mem_…)
  target      TEXT NOT NULL,   -- точный to из memoryEdges(object)
  target_root TEXT NOT NULL,   -- root(target) = до '#'
  type        TEXT NOT NULL,   -- superseded_by|in_thread|related_to|references|links_to
  source      TEXT NOT NULL    -- origin (дублируется для совместимости формы KnowledgeEdge)
);
CREATE INDEX IF NOT EXISTS idx_memory_edges_target ON memory_edges(target);
CREATE INDEX IF NOT EXISTS idx_memory_edges_root   ON memory_edges(target_root);
CREATE INDEX IF NOT EXISTS idx_memory_edges_origin ON memory_edges(origin);
```

Запись: `indexObject()`/`removeObject()` в той же write-транзакции пишут/стирают
рёбра `memoryEdges(object)` (объект — полная проекция из `memory_meta`).

**Миграция существующих баз.** Готовность-чек в `getDb()` расширяется: схема
считается готовой, когда таблица `memory_edges` существует и выставлен флаг
`edges_backfilled` (строка в `learning_cursor`, по образцу существующего
курсора). Если `memory_meta` непуст, а флага нет — одноразовый бэкфилл внутри
write-транзакции: `searchAll()` (полные проекции из собственных таблиц индекса,
без обращения к markdown-store) → `memoryEdges` → INSERT. Это O(N) один раз при
первом открытии после апгрейда, не на каждом запросе; superseded/archived не
бэкфиллятся — тёплый путь их и так не видел (live-фильтр). `wolf graph rebuild`
и `wolf memory rebuild` пересобирают рёбра заново вместе с индексом.

### 3.3 Новый порт/методы (псевдоконтракты)

```ts
// ports/search-index.port.ts (расширение)
interface SearchIndex {
  // полные проекции по id, БЕЗ reparse markdown; отсутствие в индексе → null
  getByIds(ids: readonly string[]): Promise<Map<string, MemoryObject | null>>;
  // рёбра, касающиеся id (exact from===id || to===id) — замена (await store.list()).flatMap(memoryEdges)
  edgesTouching(id: string): Promise<KnowledgeEdge[]>;
  // есть ли ребро объекта памяти в id — замена store.list().some(… e.to === id)
  hasMemoryEdgeTo(id: string): Promise<boolean>;
  // origins-объекты с ребром в любой из root-целей; types фильтр ['lesson','decision','rule']
  edgeOriginsForTargets(targetRoots: ReadonlySet<string>, types?: readonly string[]): Promise<string[]>;
  // проекции биндингов для атласа: type IN ('decision','rule') AND status IN ('active','accepted')
  listBindings(): Promise<Array<{ id: string; type: string; title: string; status: string }>>;
}
```

```ts
// app/use-cases/object-resolver.ts
async function resolveObjects(
  ids: Iterable<string>,
  index: SearchIndex,
  store: MemoryStore,
  cap = 64
): Promise<Map<string, MemoryObject>>; // только live-статусы
// 1) index.getByIds([...])  2) промахи (index отстал) → Promise.all(store.get(id))
// 3) cap: >64 уникальных отсутствующих в индексе id → остаток трактуется как отсутствующий
```

**Рассинхрон индекса (производный от markdown).** Индекс может отставать от
файлов: (а) запись всегда идёт через `indexObject` (пишет и рёбра) — окно
рассинхрона ограничено крахом процесса между записью файла и транзакцией;
(б)Treatment: промах в индексе не меняет семантику — резолвер падает в
`store.get(id)` (точечный reparse одного файла, свежее состояние) — как сегодня
`checkSources` для doc-цитат перечитывает файл. Стоимость ограничена числом
упомянутых id (≤ десятки на запрос). Если в индексе объект есть, но файл уже
удалён — используем проекцию индекса (как сегодня: ревизия сверяется и даёт
stale). Полный reparse при отсутствии **любого** id не делается — только
точечные fallback'и.

### 3.4 Переписывание retrieval-пути (REQ-A1)

`adaptive-retrieval.retrieve` после парса запроса:

1. **Кандидатские id собираются до резолва**: doc-хиты (`documents.search`),
   fts-хиты памяти (`index.search` — возвращают полные объекты, в Map без
   резолва), confirmed-источники (`wiki.index.confirmed(q)`), mem-источники
   страниц (`pages.flatMap(p => p.sources)` — 8 страниц × ≤2 источника).
2. `memory = resolveObjects(candidateIds, index, store)` — тот же Map
   (id→MemoryObject, live-фильтр, `project-scan-latest` исключён), что сегодня.
3. `wiki.inspect(pages, resolveRevision)` — `AgentWiki.checkSources` получает
   резолвер ревизий `resolveRevision(id)` (индекс → `store.get`); для doc-цитат
   логика перечитывания файла не меняется.
4. **Graph-режим**: вместо `for (const m of memory.values())` →
   `edgeOriginsForTargets(anchors, ['lesson','decision','rule'])` → резолв
   origins → `recall(id, 88, 'linked')`. Семантика идентична: учитывались только
   live-объекты перечисленных типов с ребром в root(anchor); `target_root`
   повторяет `root(e.to)`.
5. `regions`/`documents.neighbours`/бюджет-цикл — без изменений.

Совместимость выдачи: scores/`via`/поля Result не меняются. Единственный
источник расхождений — порядок **равных** score при tie-break стабильного sort
(например, несколько `linked` с score 88): старый порядок = порядок listing
markdown-файлов, новый = `ORDER BY origin`. Оба алфавитные по id; расхождение
фиксируется golden-тестом (§3.6), при несовпадении — явный tie-break, зеркалящий
старый порядок. Риск помечен в §10.

### 3.5 project-knowledge (REQ-A2)

- `atlas()` (:165): `store.list()` → `listBindings()` (SQL) + `memoryEdges`
  биндингов из `edgesTouching`-по-origin (биндингов десятки); карта ревизий
  `memory` для `buildAtlas` — резолв **только** ids, на которые ссылается
  валидация: sources страниц из `wiki.index.atlas()` + id биндингов. Поведение
  для не-памятных source-id (`wiki:`) не меняется: их в карте нет и раньше не
  было (страница давала stale) — выдача совпадает.
- `links()` (:297): карта узлов памяти — резолв id, встретившихся в
  выбранных кандидатах-рёбрах (`wiki.index.edges` + `documents.edges` (SQL) +
  `relations.list()` (без изменений: JSONL мал) + `edgesTouching(id)` вместо
  `objects.flatMap(memoryEdges)`); фильтр/дедуп/пагинация — прежние.
- `open()` (:360): `(await store.list()).some(…)` → `hasMemoryEdgeTo(id)`.
- `search()`/`briefReferences` уже индексные; `wiki.inspect(pages)` в `search()`
  получает резолвер (§3.4.3) — уходит скрытый `store.list()` из `checkSources`.

### 3.6 Golden-совместимость (REQ-A1/A2, проверка «вывод не изменился»)

- **Golden-набор**: фиксированная fixture-копия проекта + список запросов
  (`wiki context` по всем режимам, `knowledge.retrieve` action `context`,
  `graph search` с `--indexed` и без, `graph links` для doc/mem/wiki узлов,
  `graph atlas` с query и без). Goldens — JSON-файлы в
  `tests/fixtures/retrieval-goldens/`, генерируются скриптом
  `scripts/capture-retrieval-goldens.mjs` на сборке **до** изменений (main
  `75d885bf`), фиксируются в репозитории.
- **Тест**: vitest прогоняет те же вызовы на той же fixture и сравнивает
  deep-equal с goldens (порядок элементов значим). Первая фиксация goldens —
  часть фазы A (до рефакторинга).
- **Профилировочный гейт**: тест-хук/флаг `WOLF_TRACE_STORE=1` требует
  отсутствия `store.list` в трейсе тёплого `context` (плюс статический
  grep-гейт §3.1).
- **Исключение**: вывод `wolf doctor` дополняется секцией embeddings (REQ-B6) —
  документированное изменение, в golden-набор doctor не входит.

### 3.7 Параллельный доступ — WAL + retry (REQ-A3) [ADR-1]

**Контекст**: `node:sqlite` `DatabaseSync`, сегодня rollback-journal:
читатели блокируют писателя и наоборот; параллельные wolf-процессы получают
`SQLITE_BUSY` наружу.

**Альтернативы**: (а) WAL + busy_timeout + retry; (б) сериализация всех записей
через машинный/проектный lock (по образцу `withJournalLockSync`).

**Решение**: (а).

- `openSqlite(path, {readOnly})` — единая точка открытия (search index,
  documents, wiki write, call-metrics): `timeout: DEFAULT_BUSY_TIMEOUT_MS`
  (5000, как сейчас), для writable — `PRAGMA journal_mode=WAL` best-effort
  (занято — тихо пропустить, следующий writer повторит; режим персистентен в
  файле базы). Read-only соединения (`WikiIndex.read`) наследуют WAL файла.
- `withWriteRetry(fn, attempts=3, backoff=[50,200,500]ms)` — обёртка вокруг
  `withWriteTransaction` на запись: `isSqliteBusy` → повтор, иначе — наружу.
  Худший случай ≈ 15.7 с до пользовательской ошибки — сравним с сегодняшним
  тайм-аутом, но с тремя шансами.
- Читатели при WAL не блокируют писателя и наоборот — главный выигрыш для
  «два агента на одном проекте».

**Миграция**: не требуется (журнальный режим — свойство файла; -wal/-shm лежат
рядом в `.wolf/cache` / `wiki.sqlite`-каталоге, purge-команды их не трогают —
уточнить в реализации удаление `*`, `*-wal`, `*-shm`).

**Риски**: network FS — WAL не поддерживается; среда wolf локальная
(README/local-first), `doctor` предупреждает, если база лежит вне локального
тома (best-effort: сравнение типа файловой системы недоступно — предупреждение
только по env-маркерам `smbfs`/`nfs` в `os.type()`-независимой проверке mount
нет → ограничиться документацией). Одиночный writer остаётся: длинные записи
(индексация) держат лок ≤ busy-тайм-аута + retry — транзакции уже короткие
(порции по 16 документов). CI/Windows: WAL поддерживается node:sqlite на всех
платформах Node 24.

**Проверка**: интеграционный тест N параллельных процессов (чтение+запись),
ручной сценарий двух CLI; тест не вправе получить `SQLITE_BUSY` наружу.

### 3.8 Размер индексов (NFR-A5)

`memory_edges` добавляет ~5 строк на объект (десятки байт × N объектов) —
замер `du`/`stat` размеров `index.sqlite`, `knowledge-v1-*.sqlite`,
`wiki.sqlite` до/после на замерных копиях, фиксация в отчёте волны. Ожидание:
+<10% к index.sqlite на больших проектах; регрессия — сигнал пересмотреть
состав колонок (`source` можно хранить как origin).

## 4. Фаза B — векторный поиск (по умолчанию выключен)

### 4.1 Компоненты

| Компонент                                  | Слой     | Ответственность                                                              |
| ------------------------------------------ | -------- | ---------------------------------------------------------------------------- | ----- | ----- | ------ | ------- | ------ |
| `ports/embedding-provider.port.ts`         | порт     | контракт эмбеддингов                                                         |
| `adapters/onnx/onnx-embedding-provider.ts` | адаптер  | ONNX INT8 инференс, ленивый `import('onnxruntime-node')`                     |
| `adapters/onnx/e5-tokenizer.ts`            | адаптер  | WordPiece-токенизатор mE5 (чистый TS)                                        |
| `ports/vector-store.port.ts`               | порт     | хранение/поиск фрагментов                                                    |
| `adapters/sqlite/sqlite-vector-store.ts`   | адаптер  | BLOB float32 + cosine-scan (ADR-3)                                           |
| `app/use-cases/vector-indexer.ts`          | use-case | перечисление фрагментов, инкремент по хешу, batch/pause/лимиты, машинный лок |
| `app/use-cases/embeddings-worker-lock.ts`  | use-case | «один воркер на компьютер» (ADR-4)                                           |
| `app/use-cases/vector-retrieval.ts`        | use-case | `vector`/`hybrid` режимы, RRF, fallback                                      |
| `bootstrap/container.ts`                   | сборка   | условные зависимости; конфиг `embeddings`                                    |
| `bootstrap/cli.ts`                         | CLI      | `wolf embeddings status                                                      | build | pause | resume | rebuild | purge` |

### 4.2 Векторная база `cache/vectors-v1-<worktree|main>.sqlite` (REQ-B3)

Суффикс worktree — по образцу `knowledge-v1-${worktree ?? 'main'}.sqlite`
(`container.ts:75`). Каталог кэша wolf не меняется (REQ-B3). База — чистый кэш:
удаление файла не теряет знаний; `rebuild` пересобирает из источников.

```sql
CREATE TABLE IF NOT EXISTS vector_meta (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);  -- schema_version=1, model, dim=384, precision='float32', created_at, updated_at

CREATE TABLE IF NOT EXISTS vector_fragments (
  fragment_id     TEXT PRIMARY KEY,  -- см. §4.6
  source_id       TEXT NOT NULL,     -- wiki:<id> | mem_<id> | doc:<path>#<anchor>
  source_kind     TEXT NOT NULL,     -- wiki|memory|document
  source_revision TEXT NOT NULL,     -- page.revision | learningSignalRevision | doc revision
  content_hash    TEXT NOT NULL,     -- sha256(normalized text) — инкремент (Q4)
  title           TEXT,
  text            TEXT NOT NULL,     -- текст фрагмента (что реально векторизовано)
  text_ref        TEXT,              -- JSON: {path|page|id, startLine, endLine} — «открыть источник»
  dim             INTEGER NOT NULL,
  embedding       BLOB NOT NULL,     -- float32[dim], little-endian
  model           TEXT NOT NULL,
  indexed_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vec_source ON vector_fragments(source_id);
```

- **Версионирование**: `vector_meta.schema_version`; модель и dim в meta и в
  каждой строке. Несовпадение `model`/`dim` с конфигом = база несовместима
  (§8, крайние случаи).
- **Инкремент (Q4)**: хеш фрагмента живёт здесь же, в векторной базе
  (`content_hash`); build сравнивает хеш нового фрагмента с сохранённым —
  неизменный → skip, изменённый/новый → пере-эмбед, исчезнувший → DELETE.
- **Устаревшие**: удаление по `source_id` (объект/страница исчезла) и по
  несовпадению `source_revision`/`content_hash`.
- **Текст фрагмента хранится**: ≤512 токенов ≈ ≤2 КБ; 1 000 фрагментов ≈ 2 МБ,
  30 000 ≈ 60 МБ — под контролем NFR-B11 (max_storage_mb 256). Это даёт
  самодостаточный excerpt в выдаче и тривиальный purge. `text_ref` — координаты
  источника для open.

### 4.3 Провайдер эмбеддингов (REQ-B2, Q3)

```ts
interface EmbeddingProvider {
  readonly model: string; // 'Xenova/multilingual-e5-small'
  readonly dim: number; // 384
  embedPassages(texts: string[]): Promise<Float32Array[]>; // префикс 'passage: '
  embedQuery(text: string): Promise<Float32Array>; // префикс 'query: '
  release(): Promise<void>; // закрыть сессию
}
```

`OnnxEmbeddingProvider`:

- Ленивая загрузка: `const ort = await import('onnxruntime-node')` только при
  `embeddings.enabled` и при реальной потребности (build/retrieval vector).
  Отсутствие пакета/файла модели → `ProviderUnavailableError` (не падение:
  fallback §4.8). Импорт не на верхнем уровне ни одного модуля — базовая
  установка без опциональных зависимостей не должна падать на `import`.
- Сессия: `ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'],
intraOpNumThreads: 1, interOpNumThreads: 1, graphOptimizationLevel: 'all' })`.
  threads=1 — контракт REQ-B5/Q3 (подтверждено: `intraOpNumThreads` поддержан
  node-биндингом ORT).
- Модель: `onnx/model_quantized.onnx` (INT8) из репозитория
  `Xenova/multilingual-e5-small`; файлы — в пользовательском кэше
  `wolfUserConfigDir()/models/Xenova/multilingual-e5-small/int8/`
  (`model_quantized.onnx`, `tokenizer.json`), скачиваются командой
  `wolf embeddings build` по HTTPS с прогрессом — НЕ через npm (REQ-B1).
- Токенизация: WordPiece mE5 (BERT-multilingual: без lowercasing, CJK-сплит,
  512 токенов с усечением). **Основной путь** — собственный чистый TS-токенизатор
  (~150 строк, словарь из `tokenizer.json`); **проверенный fallback** —
  токенизатор `@huggingface/transformers` (только `AutoTokenizer`, локальный
  путь), который тянет свой onnxruntime — поэтому он fallback, а не база.
  Гейт-спайк (§12): 30 fixture-фраз RU/EN — token ids собственного токенизатора
  обязаны совпасть с эталоном HF; расхождение → переключение на fallback и
  фиксация дополнительной optional peer-зависимости.
- Пулинг: mean pooling по последнему слою + L2-нормализация (контракт mE5);
  нормализованные векторы → cosine = dot product.
- Префиксы `query: `/`passage: ` навешивает провайдер (unit REQ-B2), включая
  русскоязычные тексты. Смена модели через конфиг `model` — hook: провайдер
  читает имя/dim/префиксы из конфига; BGE-M3 реализация — вне 3.15.0.

### 4.4 Хранилище: BLOB+scan vs vec0 [ADR-3, Q1]

**Контекст**: Q1 предлагает sqlite-vec (`loadExtension`) или BLOB+JS-cosine-scan.

**Факты (проверены 2026-12-14)**: node:sqlite в Node 24 поддерживает
`new DatabaseSync(path, { allowExtension: true })` + `db.loadExtension()`;
sqlite-vec официально документирует `sqliteVec.load(db)` для node:sqlite. При
этом в дикой природе есть свежие отчёты поломок sqlite-vec под Node 24 на macOS
(требуется именно `allowExtension` при конструировании, не
`enableLoadExtension` после открытия) — риск «работает не везде» реален.

**Решение** (согласовано владельцем 2026-12-14, его микробенчмарк подтверждает
подход): **BLOB + точный cosine-scan на JS — единственный движок 3.15.0**;
sqlite-vec в релиз не входит; `storage.engine: 'blob'` по умолчанию; значение
`'vec0'` зарезервировано (конфиг принимается, при активации — понятная ошибка
«вне 3.15.0»). Интерфейс `VectorStore` (upsert/queryKnn/purgeBySource/stats)
сохранён — замена реализации не меняет остальных слоёв. Обязательного плана
возврата к vec0 в 3.16 нет: если простой вариант удовлетворяет требованиям —
он сохраняется.

**Дополнительные зафиксированные требования владельца**:

- L2-нормализация при индексировании: поиск = только скалярное произведение
  нормализованных векторов (без вычисления норм при каждом запросе).
- Потоковое чтение BLOB: курсор по фрагментам, база не загружается в RAM целиком.
- Ограничение количества одновременно выполняемых векторных поисков и процессов
  индексации (семафор в retrieval + единый воркер индексации REQ-B5).

**Пороги возврата к sqlite-vec** (любой из; при достижении — сравнительное
тестирование альтернатив, не автоматическое внедрение): P95 векторного поиска

> 100 мс; > 30 000 векторов; доля векторного поиска в общей задержке retrieval
> 25 %; деградация при параллельной работе > 2×.

**Обоснование объёмами**: точный скан = N×384 FMA по `Float32Array`.
Микробенчмарк владельца (Node 24.24.0, Linux x64, чтение BLOB из SQLite +
скалярное произведение + top-10, генерация эмбеддинга запроса не входит):
1 000 фрагментов ≈ 3,7 мс медиана (макс 10,4); 3 000 ≈ 9,3 мс; 30 000
(benchmark all-docs) ≈ 99,5 мс медиана (макс 116,4). Прототипные объёмы
интеллектуального слоя — сотни–единицы тысяч фрагментов. Точный поиск к тому же
не теряет recall против ANN.

**Следствие для REQ-B8**: «нет расширения» как причина fallback исчезает —
движку не нужны расширения вовсе; fallback-причины: выключено в конфиге, нет
`onnxruntime-node`, нет файлов модели, несовместимая/битая база, пауза.

### 4.5 «Один воркер на компьютер» [ADR-4, Q2]

**Альтернативы**: (а) lock-файл с heartbeat в общем каталоге; (б) отдельный
демон-сервер индексации.

**Решение**: (а), без демона. Каталог — пользовательский уровень
`wolfUserConfigDir()/embeddings/` (общий для всех проектов компьютера; «компьютер»
аппроксимируется учётной записью пользователя — ограничение документируется;
несколько OS-аккаунтов на одной машине = до одного воркера на аккаунт).

Протокол (по образцу существующих паттернов `memory-lock.ts`: `wx`-создание,
stale-steal; и `withJournalLockSync`):

```
worker.lock     JSON {pid, host, project, startedAt, heartbeatAt}   // holder
request-<pid>.json  JSON {pid, project, requestedAt}                // очередь ждущих
paused.flag     наличие = кооперативная пауза
```

- **Захват**: `openSync('wx')` — атомарно. Промах → waiters: пишут
  `request-<pid>.json`, поллинг каждые 250 мс (без push-уведомлений).
- **Heartbeat**: holder перезаписывает `heartbeatAt` каждые 5 с (tmp+rename).
- **Кража**: `heartbeatAt` старше 30 с → holder мёртв (крах процесса;
  ОС-локов нет) → любой waiter удаляет lock + request-файлы мёртвых pid
  (живость через `process.kill(pid, 0)`) и захватывает.
- **Очередь**:REQ-B5 «10 параллельных build → один воркер, остальные ждут»:
  9 waiters стоят в очереди; holder, завершив **свой** проект и увидев
  непустой каталог request'ов, держит сессию до idle_timeout, затем
  закрывается — первый в очереди (min requestedAt, потом min pid) захватывает
  лок и строит свой проект. Никакой кросс-проектной индексации holder'ом.
- **idle_timeout 60 с** (REQ-B5): holder без работы (свой проект чист,
  request'ов нет) 60 с → `release()`, удаление lock, выход. Для CLI `build`
  это верхняя граница висения; фоновый режим (вне 3.15.0) переиспользует тот же
  протокол.
- **Пауза** (REQ-B7): `paused.flag` holder проверяет перед каждым батчем;
  пауза = завершить текущий батч, закоммитить, освободить лок, выйти со
  статусом paused + остаток. Возобновление = снять флаг + повторный `build`
  (инкремент продолжит с места). Никакой «паузы в памяти» — проще и крахо-безопасно.

### 4.6 Перечисление и нарезка фрагментов (REQ-B4)

Build — офлайн-команда: полный `store.list()` здесь допустим (не тёплый путь).

| Приоритет        | Источник                                                                         | fragment_id                             | revision                               |
| ---------------- | -------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------- |
| максимальный     | подтверждённые (reviewed) wiki-страницы; решения (decision)                      | `wiki:<id>#s<idx>` / `mem_<id>[:#p<n>]` | page.revision / learningSignalRevision |
| высокий          | правила (rule), уроки (lesson), обзоры регионов (region-страницы)                | те же схемы                             | те же                                  |
| средний          | непроверенные wiki                                                               | `wiki:<id>#s<idx>`                      | page.revision                          |
| по необходимости | разделы документации — только `indexing.mode: all` (для REQ-B10)                 | `doc:<path>#<anchor>`                   | doc revision                           |
| исключены        | журналы/метрики/история изменений (`events.jsonl`, `metrics/`, learning-сигналы) | —                                       | —                                      |

Нарезка: wiki-страницы и документы — по существующим секциям
(`splitKnowledgeMarkdown`/page sections); объекты памяти — целиком, тело длиннее
~512 токенов режется по заголовкам/абзацам на `#p1..#pN`. Усечение >512 токенов
на фрагменте — провайдером; потеря от нарезки фиксируется в замере (требования,
границы).

### 4.7 Инкрементальный build (REQ-B5, NFR-B11, Q4)

```
build:
  1. собрать декларацию фрагментов из источников (§4.6) — полный обход офлайн
  2. захватить машинный лок (§4.5); waiters → очередь, выход если пауза
  3. загрузить провайдер (лениво; нет — понятная инструкция установки, exit 1)
  4. для каждой партии batch_size=8:
       content_hash = sha256(normalize(text)); сравнить с vector_fragments:
       совпал и model совпадает → skip; иначе embedPassages(batch);
       пауза между партиями 100 мс; после каждой партии:
         проверка paused.flag → кооперативный stop
         проверка max_storage_mb (текущий размер базы + оценка партии)
           → стоп со статусом и подсказкой (purge | rebuild | сузить indexing.include)
       коммит партии одной транзакцией (текст+хеш+вектор атомарно)
  5. удалить фрагменты исчезнувших source_id / чужой model
  6. idle_timeout (§4.5) → release → выход
```

Атомарность «хеш↔вектор»: хеш и вектор пишутся в одной транзакции из одного
снимка текста — рассинхрон невозможен; изменение источника между вычислением
хеша и записью безвредно: в базе лежит тот текст, что векторизован, следующая
сборка обнаружит смену ревизии/хеша и пере-эмбедит.

`npm run check` без опциональных зависимостей: сборка и unit-тесты
фазы B не импортируют `onnxruntime-node` на верхнем уровне; тесты провайдера —
под `describe.skipIf(!depAvailable)` (REQ-B1).

### 4.8 Режимы поиска и fallback (REQ-B8)

- `knowledge.retrieve` schema: `mode` += `'vector' | 'hybrid'` (сегодня эти
  значения отклоняются схемой — новое поведение, золотые наборы не задеты).
- **Fallback**: режим vector/hybrid при недоступности (выключено в конфиге,
  нет пакета/модели, база битая/чужая модель, пауза) → выполняется adaptive,
  `result.mode = 'adaptive'` + новое опциональное поле
  `mode_fallback: '<запрошенный>→adaptive'`. Никаких новых ошибок пользователю
  (unit REQ-B8).
- **vector**: топ-K (K=12, как fts) cosine-сканом; валидация актуальности как в
  adaptive: `doc:` — open/revision, `mem_` — резолвер+revision, `wiki:` —
  index.get+revision; протухшие хиты отбрасываются (счётчик `dropped_stale`,
  только в vector/hybrid ответах). Поля Result — те же, `via: 'vector'`.
- **hybrid**: слияние adaptive + vector. Scores разнородны (85–120 vs cosine)
  → **RRF в ранговом пространстве**: `score(id) = Σ_lists 1/(60 + rank_i)`
  (k=60 — стандартная константа, устойчива к выбросам рангов). Затем
  двухступенчатое отображение в шкалу offer: отсортированный RRF-список получает
  презентационные score `110 − position` (т Tony же механика budget-усечения,
  slice заголовков/excerpt). Свежесть/бюджет — как в adaptive (требование).
  Альтернативы (min-max нормализация косинусов, взвешенная сумма) отклонены:
  требуют калибровки шкал, RRF — безпараметрический (k фиксирован).

### 4.9 CLI-контракты (REQ-B7)

| Команда                   | Поведение                                                                                                                              | Вывод (JSON)                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------- | ------------------------------------------------------------ |
| `wolf embeddings status`  | только чтение; лок-файлы читаются, не пишутся                                                                                          | `{enabled, provider:{available, model, dim}, storage:{path, fragments, sizeMb, schemaVersion, model}, worker:{state: 'running' | 'idle'  | 'absent', pid, heartbeatAgeMs, queue}, paused, lastBuildAt}` |
| `wolf embeddings build`   | инкремент §4.7; держит машинный лок                                                                                                    | прогресс-строки + `{built, skipped, removed, stopped:'paused'                                                                  | 'limit' | 'done', sizeMb, ms}`                                         |
| `wolf embeddings rebuild` | purge + build (свежая сессия модели)                                                                                                   | как build                                                                                                                      |
| `wolf embeddings pause`   | создаёт `paused.flag`; работающий build остановится на границе батча                                                                   | `{paused: true, workerStillRunning}`                                                                                           |
| `wolf embeddings resume`  | удаляет `paused.flag`                                                                                                                  | `{paused: false}` (индексацию продолжает следующий build)                                                                      |
| `wolf embeddings purge`   | удаляет ТОЛЬКО `vectors-v1-*.sqlite` (+`-wal`/`-shm`) текущего worktree; знания (`.wolf/memory`, wiki.sqlite, index.sqlite) не трогает | `{removed: bytes}`                                                                                                             |

### 4.10 Конфиг (REQ-B6, REQ-B5, NFR-B11)

```yaml
embeddings:
  enabled: false # REQ-B1: эксперимент, по умолчанию выключено
  provider: onnx-e5-small # единственный в 3.15.0 (поле для будущего)
  model: Xenova/multilingual-e5-small # BGE-M3 — замена строкой (hook, вне 3.15.0)
  quantization: int8 # выбор файла модели (model_quantized.onnx)
  resources:
    threads: 1
    batch_size: 8
    batch_pause_ms: 100
    worker_idle_timeout_s: 60
    max_storage_mb: 256 # NFR-B11
  indexing:
    mode: smart # 'smart' = интеллектуальный слой (REQ-B4 дефолт); 'all' — для REQ-B10
  storage:
    precision: float32 # int8-квантование ВЕКТОРОВ вне 3.15.0 — поле зарезервировано
    engine: blob # 'vec0' зарезервирован (ADR-3, согласовано владельцем)
  retrieval:
    mode: disabled # 'disabled'|'vector'|'hybrid' — доступность режимов
    fallback: adaptive # единственное значение 3.15.0
```

Валидация — zod-схема в `ConfigFileSchema` (`config-file.ts`) по образцу
существующих секций: `embeddings: z.object({...}).optional().catch({})` — битый
блок молча даёт дефолты (экспериментальная опция не должна ломать команды),
видимость — `wolf doctor` (REQ-B6). Незаданные поля — дефолты из таблицы REQ-B5
(threads=1, batch=8, пауза 100 мс, idle 60 с, фон выключен, инкремент —
константы кода, не конфига). `wolf doctor` печатает статус embeddings
(включён/доступен/фрагменты/воркер).

## 5. Отказы и частичные сбои (фаза B)

| Случай                                            | Поведение                                                                                                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Нет `onnxruntime-node` / файлов модели            | retrieval: fallback adaptive + `mode_fallback`; build: инструкция установки, exit 1; остальные команды без изменений                                                       |
| Битая векторная база (SQLite corrupt на открытии) | трактуется как недоступная: retrieval — fallback; `status` помечает `corrupt: true` и подсказывает `rebuild`; файл пересоздаётся rebuild'ом (база восстановляемая, REQ-B3) |
| Смена `model` в конфиге                           | retrieval: база с другой моделью несовместима → fallback; build: ошибка с подсказкой «wolf embeddings rebuild» (не молча пере-эмбедить всё)                                |
| Нет ноды-источника (удалена после индексации)     | хит отбрасывается на валидации актуальности (`dropped_stale`); чистый vector возвращает остаток                                                                            |
| Файл изменён между хешем и индексацией            | безвредно (§4.7): в базе текст=вектор согласованы; следующая build пере-эмбедит по смене ревизии/хеша                                                                      |
| Holdер лока умер                                  | heartbeat 30 с → кража waiters (§4.5); одиночный build без waiters просто перезапускается                                                                                  |
| Два проекта индексируются одновременно            | второй ждёт в очереди (машинный лок), затем строит свой проект собственной сессией                                                                                         |

## 6. NFR-бюджеты и методы замера

| NFR              | Бюджет/метод                                                                                                                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-A4           | тёплый `wiki context`/`knowledge.retrieve adaptive` на копиях trading-signal (большой) и adminvps (средний): cold/warm wall-time до/после, фиксация чисел в отчёте; отсутствие `store.list` в трейсе тёплого пути                                                                       |
| NFR-A5           | размеры `index.sqlite`/`knowledge-v1-*.sqlite`/`wiki.sqlite` до/после фазы A (§3.8)                                                                                                                                                                                                     |
| REQ-B9           | benchmark-retrieval: modes += vector/hybrid (при доступности); метрики: cold start, warm поиск, RAM процесса (peak RSS), размер баз, CPU-время индексации (`process.cpuUsage`) и размер базы; RU→EN и неизвестные формулировки — на эталонном наборе вопросов волны (готовит test-plan) |
| REQ-B10          | два прогона build: `indexing.mode: smart` vs `all`; hit@k по эталону + время индексации + размер; вывод — в отчёте волны, решение за владельцем                                                                                                                                         |
| NFR-B11          | тест с искусственно малым `max_storage_mb` → build останавливается со статусом/подсказкой                                                                                                                                                                                               |
| Скан-порог ADR-3 | пороги пересмотра vec0: P95 > 100 мс, > 30 000 векторов, доля в retrieval > 25 %, параллельная деградация > 2× (согласовано владельцем, mem_20261214_f98031)                                                                                                                            |

## 7. ADR-карточки (сводка)

| ADR              | Решение                                                                                                         | Альтернатива                                           | Главное следствие/риск                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| ADR-1 (§3.7)     | WAL + busy_timeout + retry-обёртка                                                                              | сериализация через lock-базу                           | читатели не блокируют писателя; network FS не поддерживается (среда локальная)                                                |
| ADR-2 (§3.2–3.5) | `memory_edges` + `getByIds` + резолвер с fallback `store.get`                                                   | держать полный list в памяти (кэш Map между запросами) | инвалидиция кэша между процессами была бы ненадёжна; индексные выборки верифицируемы; риск порядка tie-break — golden-тест    |
| ADR-3 (§4.4)     | BLOB+JS-cosine-scan; sqlite-vec вне 3.15.0 (**согласовано владельцем** 2026-12-14 с микробенчмарком)            | vec0 через `allowExtension`/`loadExtension`            | ноль нативных зависимостей и рисков загрузки; скан 3,7–100 мс на прототипных объёмах; интерфейс хранилища сохранён для замены |
| ADR-4 (§4.5)     | lock-файл с heartbeat в пользовательском каталоге, очередь request-файлов, idle 60 с                            | демон-сервер индексации                                | без демона; «компьютер» ≈ учётная запись; крах holder'а лечится stale-steal                                                   |
| ADR-5 (§4.3)     | приоритет = threads=1 + пауза батчей + машинный лок; renice — только документированная опция вне wolf           | renice/ionice из процесса                              | непереносимо из Node; накладные расходы предсказуемы; подтверждено API `intraOpNumThreads` node-биндинга ORT (Q3)             |
| ADR-6 (§4.3)     | прямой `onnxruntime-node` + собственный WordPiece-токенизатор (fallback: токенизатор @huggingface/transformers) | transformers.js целиком                                | полный контроль SessionOptions и ленивой загрузки; гейт-спайк на совпадение token ids                                         |
| ADR-7 (§4.8)     | hybrid = RRF k=60 в ранговом пространстве + перенос в шкалу offer                                               | нормализация score взвешенной суммой                   | без калибровки шкал; поведение проверяется benchmark hit@k                                                                    |

## 8. Краевые случаи

Сводка в §5; дополнительно фаза A: нет ноды в индексе при валидации источника →
точечный `store.get` (свежее состояние, как сегодня reparse даёт stale/matching);
объект в индексе, файл удалён → семантика прежняя (ревизия из проекции даёт
правильный matching/stale при существующей валидации открытого текста — для
`doc:`-цитат перечитывание файла не менялось).

## 9. Карта покрытия REQ/NFR

| REQ/NFR | Покрытие                                                                                                                    |
| ------- | --------------------------------------------------------------------------------------------------------------------------- |
| REQ-A1  | §3.2–3.4, §3.6 (golden), §6 (трейс)                                                                                         |
| REQ-A2  | §3.1 (grep-гейт), §3.5, §3.6; исключение rebuild/validate/doctor — как в REQ                                                |
| REQ-A3  | ADR-1 §3.7                                                                                                                  |
| NFR-A4  | §6                                                                                                                          |
| NFR-A5  | §3.8                                                                                                                        |
| REQ-B1  | §4.3 (ленивый импорт, optional peer), §4.7 (check без опц. зависимостей); sqlite-vec — отклонение, ADR-3 (на подтверждение) |
| REQ-B2  | §4.3 (модель, префиксы, unit/косинус-тест — в §12)                                                                          |
| REQ-B3  | §4.2 (+ §5 rebuild/purge)                                                                                                   |
| REQ-B4  | §4.6                                                                                                                        |
| REQ-B5  | §4.3 (threads/batch/pause), §4.5 (воркер/idle), §4.7 (инкремент), §4.10 (дефолты)                                           |
| REQ-B6  | §4.10 + doctor                                                                                                              |
| REQ-B7  | §4.9                                                                                                                        |
| REQ-B8  | §4.8                                                                                                                        |
| REQ-B9  | §6 (benchmark 7 режимов)                                                                                                    |
| REQ-B10 | §4.6 (`mode: all`), §6                                                                                                      |
| NFR-B11 | §4.7, §4.10, §6                                                                                                             |

Вне 3.15.0 (из требований): активация по умолчанию, сервер эмбеддингов,
обучаемые модели, BGE-M3 реализация (hook конфига §4.3), миграции
пользовательских данных, int8-квантование векторов (`storage.precision`
зарезервирован §4.10).

## 10. Открытые риски

1. **Порядок tie-break** равных score (§3.4) — golden-тест решает до merge; в
   реализации golden-сравнение проверяет score-descending порядок как контракт,
   а порядок **внутри** групп равных score сравнивается как каноническое
   мультимножество: старый tie-порядок следовал raw readdir-перечислению
   markdown-файлов и невоспроизводим из SQL после ADR-2 (см. комментарий
   retrieval-goldens.test.ts).
   худшем случае — явный сортировочный ключ, зеркалящий старый порядок.
2. **Собственный токенизатор** — гейт-спайк на совпадение token ids; fallback
   определён (ADR-6), риск ограничен фазой B.
3. **Одновременный бэкфилл** `memory_edges` двумя процессами — оба в
   write-транзакции с флагом; второй увидит флаг и пропустит (идемпотентно).
4. `store.get`-fallback при больших рассинхронах (ручные правки markdown мимо
   wolf) — cost bounded cap'ом 64; doctor показывает «index stale» подсказку
   rebuild (уже существующий сценарий валидации).

## 11. Ответы на открытые вопросы (Q1–Q4)

**Q1 (sqlite-vec vs BLOB+scan) — выбран BLOB+JS-cosine-scan.** node:sqlite
Node 24 умеет `allowExtension`+`loadExtension`, и sqlite-vec это официально
поддерживает, но: (а) объёмы волны (сотни–тысячи; all-docs — десятки тысяч)
дают точный скан за 1–100 мс — ANN-ускорение не нужно; (б) в поле есть свежие
случаи поломки sqlite-vec под Node 24/macOS — риск не нужен прототипу;
(в) базовая установка остаётся полностью без нативных компонентов. sqlite-vec —
зарезервированный `storage.engine: 'vec0'` на будущее (ADR-3). Это отклонение
от упоминания sqlite-vec в REQ-B1 — помечено для подтверждения владельцем.

**Q2 (воркер) — lock-файл с heartbeat в пользовательском каталоге, без демона.**
Схема захвата/кражи/очереди/idle — §4.5. Демон отвергнут: новый процесс-сервис,
жизненный цикл и обновление — отдельная эксплуатационная нагрузка, не нужна
прототипу; крах holder'а лечится stale-steal по heartbeat (30 с).

**Q3 (приоритет процесса) — ограничение потоков как достаточное.**
`intraOpNumThreads/interOpNumThreads = 1` (SessionOptions ORT, подтверждено
docs) + batch=8 с паузой 100 мс + машинный лок — переносимо и измеряемо.
renice/ionice вне процесса — недоступно из Node переносимо; печатать подсказку
(`renice +10 -p <pid>` на POSIX) в статусе build — можно, автоматизации нет.
Не делать platform-specific код.

**Q4 (хеши фрагментов) — в векторной базе.** `vector_fragments.content_hash`
(sha256 нормализованного текста) + `source_revision` + `model` в тех же строках
и в `vector_meta` (§4.2). Атомарная запись партии исключает рассинхрон
хеш↔вектор; чужая модель/размерность инвалидируют базу целиком.

## 12. Передача test-plan

Проверки для wolf-testplan (поверх §3.6, §6):

1. Golden-набор: захват на main `75d885bf` до рефакторинга; fixtures: копия
   большого проекта + минимальный синтетический проект (все виды узлов).
2. REQ-A3: N=4+ параллельных процессов (смесь чтение/запись) на одной базе —
   без `SQLITE_BUSY` наружу; два параллельных CLI — ручной сценарий.
3. Бэкфилл `memory_edges`: старая база (созданная до волны) → первый тёплый
   запрос даёт golden-вывод; флаг идемпотентности.
4. Фаза B unit: префиксы query:/passage:; хеш-инкремент (изменился/не изменился);
   RRF-слияние; fallback-матрица (нет пакета/модели/выключено/пауза/битая база);
   конфиг (полная/частичная/отсутствующая секция); lock (10 параллельных build →
   1 воркер; кража по heartbeat; idle_timeout).
5. Спайки (результат меняет выбор, не автоматически реализацию):
   a. токенизатор: token ids = эталону HF на 30 RU/EN фраз (иначе — fallback
   ADR-6);
   b. cosine-scan latency на all-docs копии (сверка с микробенчмарком владельца
   ~100 мс на 30к; пороги пересмотра ADR-3 — §4.4);
   c. `import('onnxruntime-node')` на Node 24 — установка/работа сессии INT8
   (санity до привязки сборки).
6. Эталонный набор вопросов волны (RU→EN, неизвестные формулировки) — фиксация
   в репозитории для повторяемости REQ-B9/B10.
