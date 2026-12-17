import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { DatabaseSync } from 'node:sqlite';
import {
  LinkedSignalTargetOptions,
  ReviewSummary,
  SearchIndex,
  SearchOptions,
  SearchResult,
} from '../../ports/search-index.port.js';
import type { KnowledgeEdge } from './document-knowledge-index.js';
import {
  LearningSignal,
  LearningSignalDisposition,
  LearningSignalIndex,
} from '../../ports/learning-signal-index.port.js';
import { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import { isLearningSignal, learningSignalRevision } from '../../domain/learning-signals.js';
import { memoryEdges, LIVE_MEMORY_STATUSES } from '../../domain/knowledge-edges.js';
import { UserFacingError } from '../../domain/errors.js';
import { SQLITE_SCHEMA } from './sqlite-schema.js';
import { busyTimeoutMs, openSqlite, withWriteRetry, withWriteTransaction } from './sqlite-connection.js';

/** Full object projection from memory_search JOIN memory_meta (SELECT column order). */
const PROJECTION_COLUMNS = `s.memory_id, s.type, s.title, s.body, s.status, s.review_state,
  m.confidence, m.importance, m.created_at, m.updated_at, m.created_by,
  m.schema_version, m.source, m.related, m.tags, m.superseded_by, m.facet, m.tool_meta`;

/** 4.1.0 (ADR-2): extra-поля карточки tool, хранимые в memory_meta.tool_meta. */
const TOOL_META_FIELDS = [
  'name',
  'script_path',
  'language',
  'contract_input',
  'contract_output',
  'contract_environment',
  'run_command',
  'cwd',
  'source_digest',
  'usage_count',
  'last_used_at',
  'deprecation_reason',
  'owner_skill',
  'version',
  'source_url',
] as const;

function toolMetaJson(object: MemoryObject): string | null {
  if (object.type !== 'tool') return null;
  const source = object as Record<string, unknown>;
  const meta: Record<string, unknown> = {};
  for (const field of TOOL_META_FIELDS) {
    if (source[field] !== undefined) meta[field] = source[field];
  }
  return JSON.stringify(meta);
}

/** Производный текст FTS-колонки tool_fields: только для type=tool. */
function toolSearchText(object: MemoryObject): string {
  if (object.type !== 'tool') return '';
  const source = object as Record<string, unknown>;
  const parts: string[] = [];
  for (const field of [
    'name',
    'contract_input',
    'contract_output',
    'contract_environment',
    'script_path',
    'run_command',
    'cwd',
    'deprecation_reason',
  ]) {
    const value = source[field];
    if (typeof value === 'string' && value.trim()) parts.push(value);
  }
  const related = (object.related ?? {}) as { files?: unknown; docs?: unknown };
  for (const path of [
    ...(Array.isArray(related.files) ? related.files : []),
    ...(Array.isArray(related.docs) ? related.docs : []),
  ]) {
    if (typeof path === 'string' && path.trim()) parts.push(path);
  }
  if (object.body) parts.push(object.body);
  return parts.join(' ');
}

/**
 * 4.1.2: версия производного содержимого FTS-проекции (tool_fields и др.).
 * При изменении состава проекции версия увеличивается; getDb() однократно
 * пересобирает memory_search из уже хранящихся строк индекса, не читая markdown.
 */
export const SEARCH_PROJECTION_VERSION = '2';

/** Ready-schema projection; memory_edges is added in 3.15.0 (phase A). */
const READY_TABLES = [
  'memory_meta',
  'memory_search',
  'learning_signals',
  'learning_cursor',
  'idx_learning_signals_seq',
  'memory_edges',
  'memory_edges_meta',
];

/** Колонки FTS-таблицы memory_search — единственный источник: SQLITE_SCHEMA. */
export const FTS_COLUMNS: ReadonlySet<string> = new Set(
  (SQLITE_SCHEMA.match(/fts5\(([^)]*)\)/)?.[1] ?? '')
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean)
);

/** Слова = последовательности юникод-букв/цифр; всё остальное — разделитель. */
function tokenizeWords(input: string): string[] {
  return input.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Вариант D (report-2026-09-01-fts-query-analysis): честная токенизация +
 * конъюнкция префикс-термов; `field:value` — column-filter только для колонок
 * memory_search, неизвестное поле отбрасывается, значение ищется словами;
 * заглавный AND — implicit, заглавный OR — проброс FTS5-оператора;
 * NOT/NEAR — обычные слова (унарный NOT в FTS5 нелегален, см. отчёт).
 */
export function buildFtsQuery(query: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const segment of query.split(/\s+/)) {
    if (!segment) continue;
    if (segment === 'AND') continue; // неявный AND уже есть (join(' '))
    if (segment === 'OR') {
      // оператор валиден только между термами
      if (parts.length > 0 && parts[parts.length - 1] !== 'OR') parts.push('OR');
      continue;
    }
    const m = segment.match(/^([\p{L}_][\p{L}\p{N}_]*):(.*)$/u);
    // ponytail: имя неизвестного поля («steward:») отбрасываем — значение важнее
    const column = m ? m[1].toLowerCase() : null;
    const prefix = column && FTS_COLUMNS.has(column) ? `${column}:` : '';
    const words = tokenizeWords(m ? m[2] : segment);
    for (const w of words) {
      const term = `${prefix}"${w}"*`;
      if (!seen.has(term)) {
        seen.add(term);
        parts.push(term);
      }
    }
  }
  if (parts.length > 0 && parts[parts.length - 1] === 'OR') parts.pop();
  return parts.join(' ');
}

// --- 3.2.0 T-05 (REQ-03/REQ-12, NFR-05, design §7): адресная очередь сигналов ---
//
// due/list читают ТОЛЬКО проекцию learning_signals (диапазон по индексу seq,
// LIMIT в SQL): body не читается никогда, full-scan истории невозможен
// (S-29). Тело выбирает вызывающий по id страницы через store — отдельно.

/** Живые статусы — те же, что исключает поиск из выдачи. */
const LIVE_SIGNAL_STATUSES = "status NOT IN ('superseded', 'archived')";

const DUE_SQL = `SELECT memory_id, type, status, title, revision, seq, changed_at, disposition
  FROM learning_signals
  WHERE seq > ? AND disposition = 'pending' AND ${LIVE_SIGNAL_STATUSES}
  ORDER BY seq ASC
  LIMIT ? OFFSET ?`;

const LIST_SQL = `SELECT memory_id, type, status, title, revision, seq, changed_at, disposition
  FROM learning_signals
  WHERE seq > ?
  ORDER BY seq ASC
  LIMIT ?`;

function rowToSignal(row: any): LearningSignal {
  return {
    memory_id: row.memory_id,
    type: row.type,
    status: row.status,
    title: row.title,
    revision: row.revision,
    seq: row.seq,
    changed_at: row.changed_at,
    disposition: row.disposition,
  };
}

export class SQLiteSearchIndex implements SearchIndex, LearningSignalIndex {
  private db: DatabaseSync | null = null;

  constructor(
    private readonly dbPath: string,
    /** Overridable for concurrency tests: shorter waits keep vitest workers responsive. */
    private readonly timeoutMs: number = busyTimeoutMs()
  ) {}

  /**
   * A8 (lazy SQLite open): каталог + Database + DDL — при первом обращении;
   * read-only команды (конструктор контейнера) не открывают SQLite и не платят DDL.
   */
  private getDb(): DatabaseSync {
    if (!this.db) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      const db = openSqlite(this.dbPath, { timeout: this.timeoutMs });
      try {
        // An existing 3.8.0 cache already has the schema. Readers can run under
        // another process's RESERVED lock without acquiring a write lock themselves.
        const ready = db
          .prepare(
            `
          SELECT 1 WHERE
            (SELECT count(*) FROM sqlite_master WHERE name IN
              (${READY_TABLES.map((name) => `'${name}'`).join(',')})) = ${READY_TABLES.length}
            AND EXISTS (SELECT 1 FROM pragma_table_info('memory_search') WHERE name = 'facet')
            AND EXISTS (SELECT 1 FROM pragma_table_info('memory_meta') WHERE name = 'facet')
            AND EXISTS (SELECT 1 FROM pragma_table_info('memory_search') WHERE name = 'tool_fields')
            AND EXISTS (SELECT 1 FROM pragma_table_info('memory_meta') WHERE name = 'tool_meta')
        `
          )
          .get();
        const edgesBackfilled =
          !!ready &&
          (
            db.prepare(`SELECT value FROM memory_edges_meta WHERE key = 'edges_backfilled'`).get() as
              | { value: string }
              | undefined
          )?.value === '1';
        const projectionFresh =
          !!ready &&
          (
            db.prepare(`SELECT value FROM memory_edges_meta WHERE key = 'projection_version'`).get() as
              | { value: string }
              | undefined
          )?.value === SEARCH_PROJECTION_VERSION;
        if (
          !ready ||
          !db.prepare('SELECT 1 FROM learning_cursor WHERE id = 0').get() ||
          !edgesBackfilled ||
          !projectionFresh
        ) {
          // Idempotent under concurrent processes: BEGIN IMMEDIATE serializes the
          // migration; the loser re-reads edges_backfilled = 1 and skips the copy.
          // Synchronous on purpose: getDb must not return before the schema does.
          withWriteTransaction(db, () => {
            db.exec(SQLITE_SCHEMA);
            this.migrateFacetColumns(db);
            this.migrateToolColumns(db);
            this.backfillMemoryEdges(db);
            this.refreshProjection(db);
          });
        }
      } catch (error) {
        db.close();
        throw error;
      }
      this.db = db;
    }
    return this.db;
  }

  /**
   * 3.15.0 phase A (design §3.2): one-time O(N) copy of memoryEdges over the
   * index's own projections — never the markdown store. Rows cover every
   * status; live/type filters belong to the queries (edgesTouching and
   * hasMemoryEdgeTo must see superseded origins exactly like the previous full
   * markdown scan did). The flag makes this a no-op on every later open.
   */
  private backfillMemoryEdges(db: DatabaseSync): void {
    const flag = db.prepare(`SELECT value FROM memory_edges_meta WHERE key = 'edges_backfilled'`).get() as
      | { value: string }
      | undefined;
    if (flag?.value === '1') return;
    const rows = db
      .prepare(`SELECT ${PROJECTION_COLUMNS} FROM memory_search s JOIN memory_meta m ON s.memory_id = m.memory_id`)
      .all() as any[];
    const insert = db.prepare(
      'INSERT INTO memory_edges (origin, target, target_root, type, source) VALUES (?, ?, ?, ?, ?)'
    );
    for (const row of rows) {
      for (const edge of memoryEdges(this.rowToResult(row).object)) {
        insert.run(edge.from, edge.to, edge.to.split('#')[0], edge.type, edge.source);
      }
    }
    db.prepare(`UPDATE memory_edges_meta SET value = '1' WHERE key = 'edges_backfilled'`).run();
  }

  /**
   * 4.1.2: производная проекция FTS обновляется автоматически при изменении
   * SEARCH_PROJECTION_VERSION. Строки memory_search пересобираются из уже
   * хранящейся проекции (memory_search JOIN memory_meta), поэтому переход
   * 4.1.0/4.1.1 → 4.1.2 не требует ручного rebuild-index.
   */
  private refreshProjection(db: DatabaseSync): void {
    const flag = db.prepare(`SELECT value FROM memory_edges_meta WHERE key = 'projection_version'`).get() as
      | { value: string }
      | undefined;
    if (flag?.value === SEARCH_PROJECTION_VERSION) return;
    const rows = db
      .prepare(`SELECT ${PROJECTION_COLUMNS} FROM memory_search s JOIN memory_meta m ON s.memory_id = m.memory_id`)
      .all() as any[];
    const update = db.prepare(
      `UPDATE memory_search
       SET type = ?, title = ?, body = ?, tags = ?, status = ?, review_state = ?, facet = ?, tool_fields = ?
       WHERE memory_id = ?`
    );
    for (const row of rows) {
      const object = this.rowToResult(row).object;
      update.run(
        object.type,
        object.title,
        object.body,
        object.tags.join(','),
        object.status,
        object.review_state,
        typeof object.facet === 'string' ? object.facet : null,
        toolSearchText(object),
        object.id
      );
    }
    db.prepare(
      `INSERT INTO memory_edges_meta (key, value) VALUES ('projection_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(SEARCH_PROJECTION_VERSION);
  }

  /**
   * P212 (2.13 §5.3а): facet-колонки в БД старой схемы. memory_meta — обычная
   * таблица, хватает ALTER ADD COLUMN; FTS5 не поддерживает ALTER для
   * виртуальных таблиц — копируем в новую таблицу с facet (drop/rename),
   * данные сохраняются без пересборки индекса.
   */
  private migrateFacetColumns(db: DatabaseSync): void {
    const hasFacet = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === 'facet');
    if (!hasFacet('memory_meta')) {
      db.exec('ALTER TABLE memory_meta ADD COLUMN facet TEXT');
    }
    if (!hasFacet('memory_search')) {
      db.exec(`CREATE VIRTUAL TABLE memory_search_new USING fts5(
        memory_id, type, title, body, tags, status, review_state, facet
      )`);
      db.exec(`INSERT INTO memory_search_new(memory_id, type, title, body, tags, status, review_state, facet)
        SELECT memory_id, type, title, body, tags, status, review_state, NULL FROM memory_search`);
      db.exec('DROP TABLE memory_search');
      db.exec('ALTER TABLE memory_search_new RENAME TO memory_search');
    }
  }

  /**
   * 4.1.0 (ADR-2): tool-колонки в БД старой схемы. memory_meta получает
   * tool_meta через ALTER ADD COLUMN; memory_search пересоздаётся с tool_fields
   * (как migrateFacetColumns), старые строки сохраняются с tool_fields='',
   * tool_meta остаётся NULL до переиндексации/rebuild-index. Идемпотентно.
   */
  private migrateToolColumns(db: DatabaseSync): void {
    const hasColumn = (table: string, name: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === name);
    if (!hasColumn('memory_meta', 'tool_meta')) {
      db.exec('ALTER TABLE memory_meta ADD COLUMN tool_meta TEXT');
    }
    if (!hasColumn('memory_search', 'tool_fields')) {
      db.exec(`CREATE VIRTUAL TABLE memory_search_new USING fts5(
        memory_id, type, title, body, tags, status, review_state, facet, tool_fields
      )`);
      db.exec(`INSERT INTO memory_search_new(memory_id, type, title, body, tags, status, review_state, facet, tool_fields)
        SELECT memory_id, type, title, body, tags, status, review_state, facet, '' FROM memory_search`);
      db.exec('DROP TABLE memory_search');
      db.exec('ALTER TABLE memory_search_new RENAME TO memory_search');
    }
  }

  async indexObject(object: MemoryObject): Promise<void> {
    withWriteRetry(() =>
      withWriteTransaction(this.getDb(), () => {
        this.removeFromIndex(object.id);
        this.insertIntoIndex(object);
        this.syncSignal(object);
      })
    );
  }

  async removeObject(id: string): Promise<void> {
    const db = this.getDb();
    withWriteRetry(() =>
      withWriteTransaction(db, () => {
        db.prepare('DELETE FROM learning_signals WHERE memory_id = ?').run(id);
        this.removeFromIndex(id);
      })
    );
  }

  async rebuild(objects: MemoryObject[]): Promise<void> {
    const db = this.getDb();
    withWriteRetry(() =>
      withWriteTransaction(db, () => {
        db.exec(
          'DELETE FROM memory_search; DELETE FROM memory_meta; DELETE FROM learning_signals; DELETE FROM memory_edges;'
        );
        // Restart the cursor when rebuilding the sequence so pending signals are visible again.
        db.prepare("UPDATE learning_cursor SET cursor = 0, updated_at = '' WHERE id = 0").run();
        for (const obj of objects) {
          this.insertIntoIndex(obj);
          this.syncSignal(obj);
        }
      })
    );
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    // Колонки memory_search по порядку: memory_id, type, title, body, tags, status, review_state, facet, tool_fields.
    // title и tags весят заметно больше body; tool_fields — между tags и body; facet — фильтруемая колонка.
    const bm25Expr = 'bm25(memory_search, 1.0, 1.0, 8.0, 1.0, 4.0, 1.0, 1.0, 1.0, 2.0)';

    let sql = `
      SELECT s.memory_id, s.type, s.title, s.body, s.status, s.review_state,
             m.confidence, m.importance, m.created_at, m.updated_at, m.created_by,
             m.schema_version, m.source, m.related, m.tags, m.superseded_by, m.facet, m.tool_meta,
             ${bm25Expr} AS rank
      FROM memory_search s
      JOIN memory_meta m ON s.memory_id = m.memory_id
      WHERE memory_search MATCH ?
    `;
    const params: (string | number)[] = [ftsQuery];

    if (!options.includeSuperseded) {
      // «Мёртвые» статусы не ищем; остальные живые (active/open/proposed/...)
      // находятся независимо от lifecycle конкретного типа.
      sql += ` AND s.status NOT IN ('superseded', 'archived')`;
    }
    if (options.type) {
      sql += ` AND s.type = ?`;
      params.push(options.type);
    }
    if (options.facet) {
      // P212 (2.13 §5.3б): фасет хранится в memory_meta (NULL у типов без фасета)
      sql += ` AND m.facet = ?`;
      params.push(options.facet);
    }
    if (options.status) {
      sql += ` AND s.status = ?`;
      params.push(options.status);
    }
    if (options.confidence) {
      sql += ` AND m.confidence = ?`;
      params.push(options.confidence);
    }
    if (options.tags && options.tags.length > 0) {
      const tagList = options.tags.map((t) => t.replace(/'/g, "''")).join(',');
      sql += ` AND m.tags LIKE '%${tagList}%'`;
    }
    if (typeof options.minImportance === 'number') {
      sql += ` AND m.importance >= ?`;
      params.push(options.minImportance);
    }
    if (typeof options.maxImportance === 'number') {
      sql += ` AND m.importance <= ?`;
      params.push(options.maxImportance);
    }
    if (options.createdAfter) {
      sql += ` AND m.created_at >= ?`;
      params.push(options.createdAfter);
    }
    if (options.createdBefore) {
      sql += ` AND m.created_at <= ?`;
      params.push(options.createdBefore);
    }

    // A7: file_path-фильтр в SQL (до JS-маппинга); семантика эквивалентна
    // matchesFilePath: source.path === filePath ИЛИ related.files содержит
    // f === filePath / f.endsWith('/' + filePath). source/related всегда
    // валидный JSON (insertIntoIndex пишет JSON.stringify); отсутствующий
    // $.files → json_extract NULL → json_each(NULL) = 0 строк.
    const filePath = options.file_path;
    if (filePath) {
      sql += ` AND (json_extract(m.source, '$.path') = ?
        OR EXISTS (SELECT 1 FROM json_each(json_extract(m.related, '$.files')) fe
                   WHERE fe.value = ? OR substr(fe.value, -(length(?) + 1)) = '/' || ?))`;
      params.push(filePath, filePath, filePath, filePath);
    }

    sql += ` ORDER BY ${bm25Expr}`;

    // A7: LIMIT в SQL, когда нет file_path-фильтра (с фильтром семантика
    // «limit после фильтра» сохранена JS-slice'ом ниже).
    if (options.limit && !filePath) {
      sql += ` LIMIT ?`;
      params.push(options.limit);
    }

    const rows = this.getDb()
      .prepare(sql)
      .all(...params) as any[];
    const results = rows.map((row) => this.rowToResult(row));

    if (options.limit && filePath) {
      return results.slice(0, options.limit);
    }
    return results;
  }

  /** Все живые объекты индекса без MATCH; для проверки свежести индекса (validate). */
  async searchAll(): Promise<SearchResult[]> {
    const rows = this.getDb()
      .prepare(
        `SELECT ${PROJECTION_COLUMNS}
         FROM memory_search s
         JOIN memory_meta m ON s.memory_id = m.memory_id
         WHERE s.status NOT IN ('superseded', 'archived')`
      )
      .all() as any[];
    return rows.map((row) => this.rowToResult(row));
  }

  // --- 3.15.0 phase A (design §3.3): index lookups instead of a full traversal ---

  async getByIds(ids: readonly string[]): Promise<Map<string, MemoryObject | null>> {
    const result = new Map<string, MemoryObject | null>([...ids].map((id) => [id, null]));
    const unique = [...new Set(ids)];
    // memory_search drives the JOIN (one FTS scan per chunk); memory_meta probes by PK.
    for (let start = 0; start < unique.length; start += 128) {
      const chunk = unique.slice(start, start + 128);
      const rows = this.getDb()
        .prepare(
          `SELECT ${PROJECTION_COLUMNS}
           FROM memory_search s
           JOIN memory_meta m ON s.memory_id = m.memory_id
           WHERE s.memory_id IN (${chunk.map(() => '?').join(',')})`
        )
        .all(...chunk) as any[];
      for (const row of rows) result.set(row.memory_id, this.rowToResult(row).object);
    }
    return result;
  }

  async edgeOriginsForTargets(targetRoots: ReadonlySet<string>, types?: readonly string[]): Promise<string[]> {
    const roots = [...targetRoots];
    if (!roots.length) return [];
    // The warm path only saw live objects of the listed types (the memory Map
    // from a full store listing); the filter is repeated in SQL, including the
    // scan-object exclusion.
    const live = [...LIVE_MEMORY_STATUSES];
    const typeFilter = types?.length ? ` AND m.type IN (${types.map(() => '?').join(',')})` : '';
    const origins = new Set<string>();
    for (let start = 0; start < roots.length; start += 128) {
      const chunk = roots.slice(start, start + 128);
      const rows = this.getDb()
        .prepare(
          `SELECT DISTINCT e.origin
           FROM memory_edges e
           JOIN memory_meta m ON m.memory_id = e.origin
           WHERE e.target_root IN (${chunk.map(() => '?').join(',')})
             AND m.status IN (${live.map(() => '?').join(',')})
             AND m.memory_id <> 'project-scan-latest'${typeFilter}
           ORDER BY e.origin`
        )
        .all(...chunk, ...live, ...(types ?? [])) as Array<{ origin: string }>;
      for (const row of rows) origins.add(row.origin);
    }
    return [...origins].sort();
  }

  async edgesTouching(id: string): Promise<KnowledgeEdge[]> {
    return this.getDb()
      .prepare(
        `SELECT origin AS "from", target AS "to", type, source
         FROM memory_edges
         WHERE origin = ? OR target = ?
         ORDER BY origin, rowid`
      )
      .all(id, id) as unknown as KnowledgeEdge[];
  }

  async hasMemoryEdgeTo(id: string): Promise<boolean> {
    return !!this.getDb().prepare('SELECT 1 FROM memory_edges WHERE target = ? LIMIT 1').get(id);
  }

  async linkedSignalTargets(query: string, options: LinkedSignalTargetOptions): Promise<string[]> {
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery || options.originTypes.length === 0 || options.edgeTypes.length === 0) return [];
    const params: string[] = [ftsQuery, ...options.originTypes, ...options.edgeTypes];
    let facetFilter = '';
    if (options.facets && options.facets.length > 0) {
      facetFilter = ` AND (s.type <> 'note' OR m.facet IN (${options.facets.map(() => '?').join(',')}))`;
      params.push(...options.facets);
    }
    let targetFilter = '';
    if (options.targetType) {
      targetFilter = ' AND tm.type = ?';
      params.push(options.targetType);
    }
    const rows = this.getDb()
      .prepare(
        `SELECT DISTINCT e.target AS target
         FROM memory_search s
         JOIN memory_meta m ON m.memory_id = s.memory_id
         JOIN memory_edges e ON e.origin = s.memory_id
         JOIN memory_meta tm ON tm.memory_id = e.target
         WHERE memory_search MATCH ?
           AND s.type IN (${options.originTypes.map(() => '?').join(',')})
           AND s.status NOT IN ('superseded', 'archived')
           AND e.type IN (${options.edgeTypes.map(() => '?').join(',')})${facetFilter}${targetFilter}
         ORDER BY e.target`
      )
      .all(...params) as Array<{ target: string }>;
    return rows.map((row) => row.target);
  }

  async reviewSummariesForTargets(targetIds: readonly string[]): Promise<Map<string, ReviewSummary>> {
    const result = new Map<string, ReviewSummary>(targetIds.map((id) => [id, { notes: [], complaints: [] }]));
    const unique = [...new Set(targetIds)];
    for (let start = 0; start < unique.length; start += 128) {
      const chunk = unique.slice(start, start + 128);
      const rows = this.getDb()
        .prepare(
          `SELECT e.target AS target, e.origin AS origin, m.type AS origin_type, m.status AS status,
                  m.facet AS facet, m.updated_at AS updated_at, s.title AS title
           FROM memory_edges e
           JOIN memory_meta m ON m.memory_id = e.origin
           JOIN memory_search s ON s.memory_id = e.origin
           WHERE e.target IN (${chunk.map(() => '?').join(',')})
             AND s.status NOT IN ('superseded', 'archived')
             AND (
               (e.type IN ('related_to', 'links_to') AND m.type = 'note' AND m.facet IN ('howto', 'pitfall'))
               OR (e.type = 'complain' AND m.type = 'complaint')
             )
           ORDER BY m.updated_at DESC, e.origin`
        )
        .all(...chunk) as Array<{
        target: string;
        origin: string;
        origin_type: string;
        status: string;
        facet: string | null;
        updated_at: string;
        title: string;
      }>;
      const seen = new Map<string, Set<string>>();
      for (const row of rows) {
        const summary = result.get(row.target);
        if (!summary) continue;
        const key = `${row.target}:${row.origin_type}`;
        const ids = seen.get(key) ?? new Set<string>();
        if (ids.has(row.origin)) continue;
        ids.add(row.origin);
        seen.set(key, ids);
        if (row.origin_type === 'complaint') {
          summary.complaints.push({ id: row.origin, status: row.status, title: row.title });
        } else {
          summary.notes.push({
            id: row.origin,
            ...(row.facet != null ? { facet: row.facet } : {}),
            title: row.title,
            updatedAt: row.updated_at,
          });
        }
      }
    }
    return result;
  }

  async listBindings(): Promise<Array<{ id: string; type: string; title: string; status: string }>> {
    return this.getDb()
      .prepare(
        `SELECT m.memory_id AS id, m.type AS type, s.title AS title, m.status AS status
         FROM memory_meta m
         JOIN memory_search s ON s.memory_id = m.memory_id
         WHERE m.type IN ('decision', 'rule') AND m.status IN ('active', 'accepted')
         ORDER BY m.memory_id`
      )
      .all() as Array<{ id: string; type: string; title: string; status: string }>;
  }

  // --- T-05: LearningSignalIndex (проекция сигналов + курсор) ---

  /** Синхронизация signal-проекции одним объектом. Новая/изменившаяся ревизия
   * получает свежий seq (встают в очередь); идентичный ре-индекс — no-op, seq
   * и курсор на месте (S-23); dismissed не возвращается в очередь (REQ-03). */
  syncSignal(object: MemoryObject): void {
    if (!isLearningSignal(object)) return;
    const db = this.getDb();
    const revision = learningSignalRevision(object);
    const existing = db
      .prepare('SELECT revision, disposition FROM learning_signals WHERE memory_id = ?')
      .get(object.id) as { revision: string; disposition: string } | undefined;
    if (existing && existing.revision === revision) return;
    if (existing && existing.disposition === 'dismissed') {
      db.prepare(
        'UPDATE learning_signals SET revision = ?, status = ?, title = ?, changed_at = ? WHERE memory_id = ?'
      ).run(revision, object.status, object.title, object.updated_at, object.id);
      return;
    }
    const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM learning_signals').get() as { next: number })
      .next;
    db.prepare(
      `INSERT INTO learning_signals (memory_id, type, status, title, revision, seq, changed_at, disposition)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
       ON CONFLICT(memory_id) DO UPDATE SET
         type = excluded.type, status = excluded.status, title = excluded.title,
         revision = excluded.revision, seq = excluded.seq, changed_at = excluded.changed_at`
    ).run(object.id, object.type, object.status, object.title, revision, seq, object.updated_at);
  }

  getCursor(): number {
    const row = this.getDb().prepare('SELECT cursor FROM learning_cursor WHERE id = 0').get() as
      | { cursor: number }
      | undefined;
    return row?.cursor ?? 0;
  }

  maxSeq(): number {
    return (this.getDb().prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM learning_signals').get() as { m: number }).m;
  }

  dueCount(): number {
    const cursor = this.getCursor();
    return (
      this.getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM learning_signals WHERE seq > ? AND disposition = 'pending' AND ${LIVE_SIGNAL_STATUSES}`
        )
        .get(cursor) as { n: number }
    ).n;
  }

  duePage(limit: number, offset = 0): LearningSignal[] {
    return (this.getDb().prepare(DUE_SQL).all(this.getCursor(), limit, Math.max(0, offset)) as any[]).map(rowToSignal);
  }

  listSignalPage(limit: number, afterSeq: number): LearningSignal[] {
    return (this.getDb().prepare(LIST_SQL).all(afterSeq, limit) as any[]).map(rowToSignal);
  }

  advanceCursor(seq: number): void {
    // Только вперёд (S-23): MAX не даёт курсору откатиться при ack меньшим seq.
    void withWriteRetry(() =>
      this.getDb()
        .prepare('UPDATE learning_cursor SET cursor = MAX(cursor, ?), updated_at = ? WHERE id = 0')
        .run(seq, new Date().toISOString())
    );
  }

  setDisposition(memoryId: string, disposition: LearningSignalDisposition): void {
    // REQ-A3: a busy write retries in place; the unknown-id check below must
    // keep throwing synchronously (sync API pinned by call sites and tests).
    const res = withWriteRetry(() =>
      this.getDb().prepare('UPDATE learning_signals SET disposition = ? WHERE memory_id = ?').run(disposition, memoryId)
    );
    if (res.changes === 0) {
      throw new UserFacingError(
        `unknown signal "${memoryId}": not in the learning signal index (REQ-03: unknown stays unknown)`
      );
    }
  }

  /** S-29: план фактического due/list SQL — тест asserting SEARCH по
   * idx_learning_signals_seq вместо SCAN (инструментирование отсутствия full-scan). */
  signalQueryPlan(kind: 'due' | 'list'): string[] {
    const sql = kind === 'due' ? DUE_SQL : LIST_SQL;
    return (
      this.getDb()
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(kind === 'due' ? [this.getCursor(), 20, 0] : [0, 20])) as any[]
    ).map((r) => String(r.detail));
  }

  // --- T-09 (3.2.0) удалено в 3.3.1 (REQ-331-2, design §3): таблицы и методы
  // журнала micro_note_* переехали в JsonlMicroNoteDeliveryLog (постоянный
  // JSONL вне кэша); SQLiteSearchIndex — снова только поисковый индекс/кэш.

  private rowToResult(row: any): SearchResult {
    let toolExtra: Record<string, unknown> = {};
    if (row.type === 'tool' && row.tool_meta != null) {
      try {
        const parsed = JSON.parse(row.tool_meta);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          toolExtra = parsed as Record<string, unknown>;
        }
      } catch {
        // повреждённый tool_meta не должен ломать чтение базовой проекции
      }
    }
    return {
      object: {
        id: row.memory_id,
        type: row.type,
        title: row.title,
        body: row.body,
        status: row.status,
        review_state: row.review_state,
        confidence: row.confidence,
        importance: row.importance,
        created_at: row.created_at,
        updated_at: row.updated_at,
        created_by: row.created_by,
        schema_version: row.schema_version,
        source: JSON.parse(row.source),
        related: JSON.parse(row.related),
        tags: JSON.parse(row.tags),
        superseded_by: row.superseded_by,
        // NULL → undefined: без фасета объект сравним с каноническим (toEqual)
        ...(row.facet != null ? { facet: row.facet } : {}),
        ...toolExtra,
      } as MemoryObject,
      score: this.computeScore(row.rank ?? 0, row.importance, row.confidence),
      rawRank: row.rank ?? 0,
    };
  }

  private computeScore(rawRank: number, importance: number, confidence: string): number {
    const confidenceWeight = confidence === 'high' ? 1.2 : confidence === 'medium' ? 1.0 : 0.8;
    return -rawRank * (1 + importance) * confidenceWeight;
  }

  private removeFromIndex(id: string): void {
    this.getDb().prepare('DELETE FROM memory_search WHERE memory_id = ?').run(id);
    this.getDb().prepare('DELETE FROM memory_meta WHERE memory_id = ?').run(id);
    this.getDb().prepare('DELETE FROM memory_edges WHERE origin = ?').run(id);
  }

  private insertIntoIndex(object: MemoryObject): void {
    // P212 (2.13 §5.3а): facet пишется только у note (иначе NULL)
    const facet = typeof object.facet === 'string' ? object.facet : null;
    const toolFields = toolSearchText(object);
    const toolMeta = toolMetaJson(object);
    this.getDb()
      .prepare(
        'INSERT INTO memory_search (memory_id, type, title, body, tags, status, review_state, facet, tool_fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        object.id,
        object.type,
        object.title,
        object.body,
        object.tags.join(','),
        object.status,
        object.review_state,
        facet,
        toolFields
      );
    this.getDb()
      .prepare(
        'INSERT INTO memory_meta (memory_id, type, status, review_state, importance, created_at, confidence, created_by, updated_at, superseded_by, source, related, tags, schema_version, facet, tool_meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        object.id,
        object.type,
        object.status,
        object.review_state,
        object.importance,
        object.created_at,
        object.confidence,
        object.created_by,
        object.updated_at,
        object.superseded_by,
        JSON.stringify(object.source),
        JSON.stringify(object.related),
        JSON.stringify(object.tags),
        object.schema_version,
        facet,
        toolMeta
      );
    const insertEdge = this.getDb().prepare(
      'INSERT INTO memory_edges (origin, target, target_root, type, source) VALUES (?, ?, ?, ?, ?)'
    );
    for (const edge of memoryEdges(object)) {
      insertEdge.run(edge.from, edge.to, edge.to.split('#')[0], edge.type, edge.source);
    }
  }
}
