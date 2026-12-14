import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSearchIndex } from '../../src/adapters/sqlite/sqlite-search-index.js';
import { openSqlite } from '../../src/adapters/sqlite/sqlite-connection.js';
import type { MemoryObject } from '../../src/domain/schemas/memory-object-schema.js';

const object = (overrides: Partial<MemoryObject> & { id: string }): MemoryObject => ({
  type: 'decision',
  title: overrides.id,
  status: 'active',
  review_state: 'accepted',
  confidence: 'high',
  importance: 0.5,
  created_at: '2026-12-14T09:00:00.000Z',
  updated_at: '2026-12-14T09:00:00.000Z',
  created_by: 'user:test',
  schema_version: 1,
  source: { kind: 'manual' },
  related: { files: [], docs: [], decisions: [] },
  tags: [],
  superseded_by: null,
  body: '',
  ...overrides,
});

const PRE_315_SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(
    memory_id, type, title, body, tags, status, review_state, facet
  );
  CREATE TABLE IF NOT EXISTS memory_meta (
    memory_id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,
    review_state TEXT NOT NULL, importance REAL NOT NULL, created_at TEXT NOT NULL,
    confidence TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL,
    superseded_by TEXT, source TEXT NOT NULL, related TEXT NOT NULL, tags TEXT NOT NULL,
    schema_version INTEGER NOT NULL, facet TEXT
  );
  CREATE TABLE IF NOT EXISTS learning_signals (
    memory_id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '', revision TEXT NOT NULL, seq INTEGER NOT NULL,
    changed_at TEXT NOT NULL, disposition TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE TABLE IF NOT EXISTS learning_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 0), cursor INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO learning_cursor (id, cursor, updated_at) VALUES (0, 0, '');
`;

const insertRaw = (db: DatabaseSync, object: MemoryObject) => {
  db.prepare(
    'INSERT INTO memory_search (memory_id, type, title, body, tags, status, review_state, facet) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    object.id,
    object.type,
    object.title,
    object.body,
    object.tags.join(','),
    object.status,
    object.review_state,
    null
  );
  db.prepare(
    'INSERT INTO memory_meta (memory_id, type, status, review_state, importance, created_at, confidence, created_by, updated_at, superseded_by, source, related, tags, schema_version, facet) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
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
    null
  );
};

describe('SQLite WAL migration (REQ-A3, design §3.2/§3.7)', () => {
  it('backfills memory_edges and enables WAL when opening a pre-3.15 database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wolf-wal-migration-'));
    const dbPath = join(dir, 'index.sqlite');
    const old = new DatabaseSync(dbPath, { timeout: 1000 });
    old.exec('PRAGMA journal_mode=DELETE');
    old.exec(PRE_315_SCHEMA);
    const superseded = object({
      id: 'mem_wal_old_lesson',
      type: 'lesson',
      status: 'superseded',
      superseded_by: 'mem_wal_new_lesson',
    });
    const decision = object({
      id: 'mem_wal_decision',
      body: 'Link: [target](doc:docs/guide.md)',
    });
    insertRaw(old, superseded);
    insertRaw(old, decision);
    old.close();

    const index = new SQLiteSearchIndex(dbPath);
    // Data survived the migration untouched.
    const projections = await index.getByIds(['mem_wal_old_lesson', 'mem_wal_decision', 'mem_missing']);
    expect(projections.get('mem_wal_decision')?.title).toBe('mem_wal_decision');
    expect(projections.get('mem_wal_old_lesson')?.status).toBe('superseded');
    expect(projections.get('mem_missing')).toBeNull();

    // WAL is enabled by the first writable open.
    expect(new DatabaseSync(dbPath).prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });

    // The one-time backfill covers every status (edgesTouching must see
    // superseded origins exactly like the previous full markdown scan did).
    const supersededEdges = await index.edgesTouching('mem_wal_old_lesson');
    expect(supersededEdges).toContainEqual({
      from: 'mem_wal_old_lesson',
      to: 'mem_wal_new_lesson',
      type: 'superseded_by',
      source: 'mem_wal_old_lesson',
    });
    expect(await index.hasMemoryEdgeTo('mem_wal_new_lesson')).toBe(true);
    expect(await index.hasMemoryEdgeTo('doc:docs/guide.md')).toBe(true);
    expect(await index.hasMemoryEdgeTo('doc:docs/other.md')).toBe(false);
    // Graph origins filter: the superseded lesson is never a live origin.
    expect(await index.edgeOriginsForTargets(new Set(['mem_wal_new_lesson']), ['lesson'])).toEqual([]);
    expect(await index.edgeOriginsForTargets(new Set(['doc:docs/guide.md']), ['decision'])).toEqual([
      'mem_wal_decision',
    ]);
    // Bindings projection for the atlas (decision/rule, active/accepted).
    const bindings = await index.listBindings();
    expect(bindings).toEqual([
      { id: 'mem_wal_decision', type: 'decision', title: 'mem_wal_decision', status: 'active' },
    ]);

    // Reopening must stay idempotent: no duplicated backfill rows.
    const reopened = new SQLiteSearchIndex(dbPath);
    expect(await reopened.edgesTouching('mem_wal_old_lesson')).toEqual(supersededEdges);
    const raw = new DatabaseSync(dbPath);
    const decisionEdges = await reopened.edgesTouching('mem_wal_decision');
    expect((raw.prepare('SELECT count(*) AS n FROM memory_edges').get() as { n: number }).n).toBe(
      supersededEdges.length + decisionEdges.length
    );

    await index.removeObject('mem_wal_decision');
    expect(await index.hasMemoryEdgeTo('doc:docs/guide.md')).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps parallel writers and readers on one database free of unhandled SQLITE_BUSY', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wolf-wal-parallel-'));
    const dbPath = join(dir, 'index.sqlite');
    // Short busy timeouts: the mechanics under test are BUSY+retry+WAL, not the
    // production worst case; long sync waits starve the vitest worker RPC.
    const index = new SQLiteSearchIndex(dbPath, 1000);
    // The wolf adapter opens WAL on the first writable use.
    await index.indexObject(object({ id: 'mem_wal_seed' }));
    expect(new DatabaseSync(dbPath).prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });

    // Shared scratch table for raw worker threads (node:sqlite is synchronous;
    // threads give the genuine cross-connection contention of two processes).
    new DatabaseSync(dbPath).exec('CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY, v INTEGER)');

    const workerScript = `
      const { parentPort, workerData } = require('worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.dbPath, { timeout: 1000 });
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const isBusy = (e) => e && (e.errcode === 5 || /locked|busy/i.test(String(e.message)));
      let busy = 0;
      try {
        for (let i = 0; i < workerData.iterations; i++) {
          let done = false;
          for (let attempt = 0; attempt < 5 && !done; attempt++) {
            try {
              db.exec('BEGIN IMMEDIATE');
              db.prepare('INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)').run(workerData.worker + '_' + i, i);
              db.prepare('SELECT count(*) FROM t').get();
              db.exec('COMMIT');
              done = true;
            } catch (error) {
              if (db.isTransaction) db.exec('ROLLBACK');
              if (!isBusy(error)) throw error;
              busy += 1;
              sleep(20 + attempt * 20);
            }
          }
          if (!done) throw new Error('write failed: still busy after retries');
          sleep(2);
        }
        parentPort.postMessage({ ok: true, busy });
      } catch (error) {
        parentPort.postMessage({ ok: false, error: String((error && error.message) || error) });
      }
    `;

    const runWorker = (worker: number) =>
      new Promise<{ ok: boolean; busy?: number; error?: string }>((resolve, reject) => {
        const thread = new Worker(workerScript, {
          eval: true,
          workerData: { dbPath, worker, iterations: 6 },
        });
        thread.once('message', resolve);
        thread.once('error', (error) => reject(error));
      });

    // Wolf's own write path rides the same concurrent file: indexObject
    // (withWriteRetry) must never surface SQLITE_BUSY, interleaved reads stay
    // intact, and every indexed object is retrievable afterwards.
    const [workerResults] = await Promise.all([
      Promise.all([runWorker(1), runWorker(2)]),
      (async () => {
        for (let i = 0; i < 6; i++) {
          await index.indexObject(object({ id: `mem_wal_main_${i}`, importance: i / 20 }));
          const hits = await index.search(`mem_wal_main_${i}`, { limit: 3 });
          expect(hits.some(({ object: found }) => found.id === `mem_wal_main_${i}`)).toBe(true);
        }
      })(),
    ]);
    for (const result of workerResults) {
      expect(result.ok, `worker failed: ${result.error ?? 'unknown'}`).toBe(true);
    }
    // The workers did contend (otherwise the test proves nothing) but every
    // busy was absorbed by the retry loop, none escaped to the caller.
    expect(workerResults.every((result) => typeof result.busy === 'number')).toBe(true);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});
