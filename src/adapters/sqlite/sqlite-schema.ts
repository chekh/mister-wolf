export const SQLITE_SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(
    memory_id,
    type,
    title,
    body,
    tags,
    status,
    review_state,
    facet,
    tool_fields
  );

  CREATE TABLE IF NOT EXISTS memory_meta (
    memory_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    review_state TEXT NOT NULL,
    importance REAL NOT NULL,
    created_at TEXT NOT NULL,
    confidence TEXT NOT NULL,
    created_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    superseded_by TEXT,
    source TEXT NOT NULL,
    related TEXT NOT NULL,
    tags TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    facet TEXT,
    tool_meta TEXT
  );

  -- 3.2.0 T-05 (REQ-03, design §7): derived projection of the addressed
  -- signal queue (complaint/lesson/note, candidate envelopes excluded).
  -- title is a snapshot at indexing time: due/list read ONLY this table,
  -- body is never read (NFR-05: full body-scan forbidden).
  -- seq is the monotonic revision number.
  CREATE TABLE IF NOT EXISTS learning_signals (
    memory_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    revision TEXT NOT NULL,
    seq INTEGER NOT NULL,
    changed_at TEXT NOT NULL,
    disposition TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS idx_learning_signals_seq ON learning_signals(seq);

  -- Processed-batch cursor (REQ-12): one row per DB — the DB is created per
  -- memory-root of a single project. Moves only by explicit ack, forward only.
  CREATE TABLE IF NOT EXISTS learning_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 0),
    cursor INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO learning_cursor (id, cursor, updated_at) VALUES (0, 0, '');

  -- 3.15.0 phase A (design §3.2): materialized edges of memory objects,
  -- memoryEdges(object) per row. origin is duplicated into source so each row
  -- has the KnowledgeEdge shape (from=origin, source=origin). target_root is
  -- root(target) = the part before '#' — the graph traversal matches anchors
  -- by root. Rows cover every indexed status; live/type filters belong to the
  -- queries that need them (edgesTouching/hasMemoryEdgeTo must see superseded
  -- origins exactly like the previous full markdown scan did).
  CREATE TABLE IF NOT EXISTS memory_edges (
    origin TEXT NOT NULL,
    target TEXT NOT NULL,
    target_root TEXT NOT NULL,
    type TEXT NOT NULL,
    source TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_edges_target ON memory_edges(target);
  CREATE INDEX IF NOT EXISTS idx_memory_edges_root ON memory_edges(target_root);
  CREATE INDEX IF NOT EXISTS idx_memory_edges_origin ON memory_edges(origin);

  -- One-shot migration flags. learning_cursor is a CHECK(id = 0) single-row
  -- table, so the edges_backfilled marker gets its own key/value table
  -- (same pattern as the cursor row: one row per database).
  CREATE TABLE IF NOT EXISTS memory_edges_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT OR IGNORE INTO memory_edges_meta (key, value) VALUES ('edges_backfilled', '0');
  INSERT OR IGNORE INTO memory_edges_meta (key, value) VALUES ('projection_version', '0');

  -- 3.3.1 (REQ-331-2, design §7): the micro_note_deliveries /
  -- micro_note_suppressions / micro_note_observations journal tables are removed
  -- from the cache schema — the journal moved to the persistent file
  -- .wolf/memory/micro-note-delivery.jsonl (JsonlMicroNoteDeliveryLog).
  -- CREATE IF NOT EXISTS no longer recreates them on an old database; legacy
  -- rows in existing index.sqlite files stay untouched (ADR-3: a frozen copy of
  -- the journal as of migration time, keeping a rollback to 3.3.0 possible).
`;
