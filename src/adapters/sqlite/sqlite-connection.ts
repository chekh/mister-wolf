import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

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
