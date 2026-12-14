import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { VectorStoreMismatchError } from '../../ports/vector-store.port.js';
import type {
  VectorFragmentInput,
  VectorFragmentMeta,
  VectorHit,
  VectorQueryFilter,
  VectorStore,
  VectorStoreStats,
} from '../../ports/vector-store.port.js';
import { openSqlite, withWriteRetry, withWriteTransaction } from './sqlite-connection.js';

/**
 * 3.15.0 phase B (design §4.2/§4.4, ADR-3): vector fragments in a dedicated
 * SQLite database (pure cache — removing the file never loses knowledge).
 * Search is an exact dot-product scan over L2-normalized float32 BLOBs; the
 * scan streams rows (rowid-seek chunks) so a 30k-fragment base never sits in
 * RAM (REQ-B5 scan facts: cursor/rowid seek, never LIMIT/OFFSET).
 */

const SCHEMA_VERSION = 1;
const PAGE_SIZE = 16384;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS vector_meta (
    key TEXT PRIMARY KEY, value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vector_fragments (
    fragment_id     TEXT PRIMARY KEY,
    source_id       TEXT NOT NULL,
    source_kind     TEXT NOT NULL,
    source_revision TEXT NOT NULL,
    kind            TEXT NOT NULL,
    content_hash    TEXT NOT NULL,
    title           TEXT,
    text            TEXT NOT NULL,
    text_ref        TEXT,
    dim             INTEGER NOT NULL,
    embedding       BLOB NOT NULL,
    model           TEXT NOT NULL,
    indexed_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_vec_source ON vector_fragments(source_id);
`;

interface MetaRow {
  model: string;
  dim: number;
  schemaVersion: number;
  lastBuildAt: string | null;
}

/** A Float32Array view over the BLOB buffer without copying (spike 3b fact). */
function asFloat32(buf: Buffer, dim: number): Float32Array {
  if (buf.byteLength !== dim * 4) throw new Error(`Embedding blob size mismatch: ${buf.byteLength} bytes`);
  return buf.byteOffset % 4 === 0
    ? new Float32Array(buf.buffer, buf.byteOffset, dim)
    : new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function toBlob(vector: Float32Array): Buffer {
  // Copy into an aligned, exactly-sized buffer: provider output may be a view
  // over a larger ORT tensor allocation.
  const out = Buffer.allocUnsafe(vector.byteLength);
  Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).copy(out);
  return out;
}

/** Owner requirement (design §4.4): L2-normalize AT UPSERT — search is then a pure dot product. */
function normalizeL2(vector: Float32Array): Float32Array {
  let norm2 = 0;
  for (let i = 0; i < vector.length; i++) norm2 += vector[i] * vector[i];
  const norm = Math.sqrt(norm2);
  if (!Number.isFinite(norm) || norm === 0) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / norm;
  return out;
}

function mismatchError(stored: MetaRow, expected: { model: string; dim: number }): VectorStoreMismatchError {
  return new VectorStoreMismatchError(
    `Vector store is incompatible with the current embeddings config: stored model=${stored.model} dim=${stored.dim}, ` +
      `configured model=${expected.model} dim=${expected.dim}. Run "wolf embeddings rebuild" (the base is a rebuildable cache).`
  );
}

export class SqliteVectorStore implements VectorStore {
  constructor(
    private readonly file: string,
    private readonly expected: { model: string; dim: number }
  ) {}

  /**
   * One connection per operation (the DocumentKnowledgeIndex pattern).
   * Read paths never create the database — `status`/`doctor` must stay
   * read-only on a project without embeddings (design §4.9).
   */
  private use<T>(read: (db: DatabaseSync) => T, options: { create?: boolean } = {}): T | undefined {
    if (options.create !== true && !existsSync(this.file)) return undefined;
    mkdirSync(dirname(this.file), { recursive: true });
    const fresh = !existsSync(this.file);
    const db = openSqlite(this.file, { pageSize: fresh ? PAGE_SIZE : undefined });
    try {
      const meta = readMeta(db);
      if (meta === null) {
        if (options.create !== true) return undefined;
        withWriteTransaction(db, () => {
          db.exec(SCHEMA);
          writeMeta(db, this.expected.model, this.expected.dim);
        });
      } else if (meta.model !== this.expected.model || meta.dim !== this.expected.dim) {
        throw mismatchError(meta, this.expected);
      }
      return read(db);
    } finally {
      db.close();
    }
  }

  private useOr<T>(read: (db: DatabaseSync) => T, fallback: T, options: { create?: boolean } = {}): T {
    return (this.use(read, options) as T | undefined) ?? fallback;
  }

  upsert(fragments: readonly VectorFragmentInput[]): void {
    if (fragments.length === 0) return;
    this.useOr(
      (db) =>
        withWriteRetry(() =>
          withWriteTransaction(db, () => {
            const upsert = db.prepare(`
              INSERT INTO vector_fragments (
                fragment_id, source_id, source_kind, source_revision, kind,
                content_hash, title, text, text_ref, dim, embedding, model, indexed_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(fragment_id) DO UPDATE SET
                source_id=excluded.source_id, source_kind=excluded.source_kind,
                source_revision=excluded.source_revision, kind=excluded.kind,
                content_hash=excluded.content_hash, title=excluded.title, text=excluded.text,
                text_ref=excluded.text_ref, dim=excluded.dim, embedding=excluded.embedding,
                model=excluded.model, indexed_at=excluded.indexed_at
            `);
            const now = new Date().toISOString();
            for (const f of fragments) {
              upsert.run(
                f.fragmentId,
                f.sourceId,
                f.sourceKind,
                f.sourceRevision,
                f.kind,
                f.contentHash,
                f.title,
                f.text,
                f.textRef,
                f.dim,
                toBlob(normalizeL2(f.embedding)),
                f.model,
                now
              );
            }
            db.prepare('INSERT OR REPLACE INTO vector_meta(key, value) VALUES (?, ?)').run(
              'updated_at',
              new Date().toISOString()
            );
          })
        ),
      undefined,
      { create: true }
    );
  }

  existing(): Map<string, VectorFragmentMeta> {
    return this.useOr((db) => {
      const rows = db
        .prepare('SELECT fragment_id, content_hash, source_revision FROM vector_fragments')
        .all() as Array<{ fragment_id: string; content_hash: string; source_revision: string }>;
      return new Map(
        rows.map((row) => [
          row.fragment_id,
          { fragmentId: row.fragment_id, contentHash: row.content_hash, sourceRevision: row.source_revision },
        ])
      );
    }, new Map<string, VectorFragmentMeta>());
  }

  queryKnn(vector: Float32Array, k: number, filter?: VectorQueryFilter): VectorHit[] {
    const dim = vector.length;
    // Rowid-seek chunks (spike 3b): seek without re-scanning, batches of 1000.
    const chunk = 1000;
    const top: VectorHit[] = [];
    this.use((db) => {
      const select =
        'SELECT rowid AS rid, fragment_id, source_id, source_revision, kind, title, text, embedding FROM vector_fragments ' +
        (filter?.kinds && filter.kinds.length > 0
          ? `WHERE kind IN (${filter.kinds.map(() => '?').join(',')}) AND rowid > ? ORDER BY rowid LIMIT ?`
          : 'WHERE rowid > ? ORDER BY rowid LIMIT ?');
      const kinds = filter?.kinds ?? [];
      const scan = db.prepare(select);
      let lastRowId = 0;
      for (let guard = 0; guard < 1_000_000; guard++) {
        const rows = scan.all(...kinds, lastRowId, chunk) as Array<{
          rid: number;
          fragment_id: string;
          source_id: string;
          source_revision: string;
          kind: string;
          title: string | null;
          text: string;
          embedding: Buffer;
        }>;
        if (rows.length === 0) break;
        for (const row of rows) {
          lastRowId = row.rid;
          const f = asFloat32(row.embedding, dim);
          let score = 0;
          for (let i = 0; i < dim; i++) score += f[i] * vector[i];
          // Bounded top-k insertion keeps memory at O(k) over the scan.
          if (top.length < k || score > top[top.length - 1].score) {
            const hit: VectorHit = {
              fragmentId: row.fragment_id,
              sourceId: row.source_id,
              sourceRevision: row.source_revision,
              kind: row.kind,
              title: row.title,
              text: row.text,
              score,
            };
            const at = top.findIndex((h) => score > h.score);
            if (at === -1) top.push(hit);
            else top.splice(at, 0, hit);
            if (top.length > k) top.pop();
          }
        }
      }
    });
    return top;
  }

  purgeBySource(sourceIds: readonly string[]): void {
    const unique = [...new Set(sourceIds)];
    if (unique.length === 0) return;
    this.useOr(
      (db) =>
        withWriteRetry(() =>
          withWriteTransaction(db, () => {
            const del = db.prepare(`DELETE FROM vector_fragments WHERE source_id = ?`);
            // One parameter per statement sidesteps the host parameter limit; a
            // single transaction keeps it atomic.
            for (const id of unique) del.run(id);
          })
        ),
      undefined,
      { create: true }
    );
  }

  stats(): VectorStoreStats {
    return this.useOr(
      (db) => {
        const meta = readMeta(db);
        const row = db
          .prepare(
            `SELECT (SELECT count(*) FROM vector_fragments) AS fragments,
               page_count * page_size AS bytes
             FROM pragma_page_count, pragma_page_size`
          )
          .get() as { fragments: number; bytes: number };
        return {
          fragments: row.fragments,
          bytes: row.bytes,
          schemaVersion: meta?.schemaVersion ?? null,
          model: meta?.model ?? null,
          dim: meta?.dim ?? null,
          lastBuildAt: meta?.lastBuildAt ?? null,
        };
      },
      { fragments: 0, bytes: 0, schemaVersion: null, model: null, dim: null, lastBuildAt: null }
    );
  }

  count(): number {
    return this.stats().fragments;
  }

  close(): void {
    // Connections are opened per operation; nothing to release.
  }

  /** Size of the database file on disk (0 when absent) — storage-limit checks. */
  fileBytes(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }
}

function readMeta(db: DatabaseSync): MetaRow | null {
  try {
    const rows = db.prepare('SELECT key, value FROM vector_meta').all() as Array<{ key: string; value: string }>;
    if (rows.length === 0) return null;
    const meta = new Map(rows.map((r) => [r.key, r.value]));
    return {
      model: meta.get('model') ?? '',
      dim: Number(meta.get('dim') ?? 0),
      schemaVersion: Number(meta.get('schema_version') ?? 0),
      lastBuildAt: meta.get('updated_at') ?? null,
    };
  } catch {
    // vector_meta does not exist yet (fresh file).
    return null;
  }
}

function writeMeta(db: DatabaseSync, model: string, dim: number): void {
  const set = db.prepare('INSERT OR REPLACE INTO vector_meta(key, value) VALUES (?, ?)');
  set.run('schema_version', String(SCHEMA_VERSION));
  set.run('model', model);
  set.run('dim', String(dim));
  set.run('precision', 'float32');
  set.run('created_at', new Date().toISOString());
}
