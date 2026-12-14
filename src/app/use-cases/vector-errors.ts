/** True for node:sqlite errors (corrupt base, busy, missing table) — retrieval treats them as fallback-able. */
export function isSqliteError(error: unknown): boolean {
  const sqliteError = error as { code?: string } | null | undefined;
  return sqliteError?.code === 'ERR_SQLITE_ERROR';
}
