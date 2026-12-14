import { DatabaseSync } from 'node:sqlite';
import { unlinkSync } from 'node:fs';

export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

/**
 * Env escape hatch (tests/CI): a long sync BUSY wait inside a vitest fork or a
 * spawned CLI keeps the parent unresponsive; tests set WOLF_BUSY_TIMEOUT_MS=1000
 * to shorten the wait without changing the production default.
 */
export function busyTimeoutMs(): number {
  const raw = Number(process.env.WOLF_BUSY_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_BUSY_TIMEOUT_MS;
}

const SQLITE_BUSY = 5;

export function isSqliteBusy(error: unknown): boolean {
  const sqliteError = error as { code?: string; errcode?: number } | null | undefined;
  return (
    sqliteError?.code === 'ERR_SQLITE_ERROR' &&
    typeof sqliteError.errcode === 'number' &&
    // The low byte is the primary result code, including for extended BUSY codes.
    (sqliteError.errcode & 0xff) === SQLITE_BUSY
  );
}

/**
 * Single open point for wolf's SQLite databases (design §3.7, ADR-1).
 * Writable connections enable WAL best-effort: the mode persists in the database
 * file, so a one-time failure (another process holds the lock) is repaired by
 * the next writer. Read-only connections inherit the file's journal mode.
 */
export function openSqlite(
  path: string,
  options: { readOnly?: boolean; timeout?: number; pageSize?: number } = {}
): DatabaseSync {
  const db = new DatabaseSync(path, {
    readOnly: options.readOnly ?? false,
    timeout: options.timeout ?? busyTimeoutMs(),
  });
  if (!options.readOnly) {
    // Vector store (design §4.4): a larger page size means fewer overflow pages
    // for BLOB rows. Only meaningful on an empty database (before the first
    // table); silently ignored on an existing one — never change it there.
    if (options.pageSize !== undefined) {
      try {
        db.exec(`PRAGMA page_size=${options.pageSize}`);
      } catch {
        // Busy: never fail the open because of a pragma.
      }
    }
    try {
      db.exec('PRAGMA journal_mode=WAL');
    } catch {
      // Busy: another writer is switching modes or holds the lock. WAL is
      // persistent — the next writable open will set it; never fail the command.
    }
  }
  return db;
}

const WRITE_RETRY_BACKOFF_MS = [50, 200, 500];

// Shared per-process pause cell for Atomics.wait: the main thread cannot await,
// and WikiIndex write methods must keep their synchronous API (sync throw
// semantics are pinned by tests and call sites).
const RETRY_PAUSE = new Int32Array(new SharedArrayBuffer(4));

/**
 * REQ-A3: user-facing writes retry on SQLITE_BUSY instead of surfacing it.
 * busy_timeout already waits inside each attempt; the backoff adds three
 * independent chances for a competing long write to finish (~15.7 s worst case
 * together with the 5 s timeout). Non-busy errors propagate immediately.
 * Synchronous on purpose: callers (WikiIndex.save/applyDelta/confirm/review,
 * setDisposition) expose sync signatures, so the pause blocks via Atomics.wait,
 * which is legal on the Node.js main thread.
 */
export function withWriteRetry<T>(write: () => T, backoff: readonly number[] = WRITE_RETRY_BACKOFF_MS): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return write();
    } catch (error) {
      if (attempt >= backoff.length || !isSqliteBusy(error)) throw error;
      Atomics.wait(RETRY_PAUSE, 0, 0, backoff[attempt]);
    }
  }
}

/** Acquire the write lock up front so SQLite can wait using the connection timeout. */
export function withWriteTransaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // SQLite may have rolled back automatically after a statement failure.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Delete a SQLite database together with its WAL/SHM side files (design §3.7):
 * removing only the base file would leave a stale -wal that SQLite replays or
 * rejects on the next open. Tolerates missing files.
 */
export function removeSqliteFiles(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
