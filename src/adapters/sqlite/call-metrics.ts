import { mkdirSync, statSync } from 'fs';
import { join } from 'path';
import { type DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { openSqlite } from './sqlite-connection.js';
import { loadWolfConfigSync } from '../fs/config-file.js';
import { resolveMemoryRoot } from '../fs/memory-root.js';
import { metricsDir } from '../fs/project-paths.js';

const CALL_METRICS_DAYS = 30;
const DAY_MS = 86_400_000;

type Channel = 'cli' | 'mcp';
type Outcome = 'ok' | 'error';

interface CallMetricsRow extends Record<string, SQLOutputValue> {
  day: number;
  channel: Channel;
  command: string;
  calls: number;
  errors: number;
  duration_ms_total: number;
  duration_ms_max: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS daily_calls (
    slot INTEGER NOT NULL,
    channel TEXT NOT NULL,
    command TEXT NOT NULL,
    day INTEGER NOT NULL,
    calls INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    duration_ms_total INTEGER NOT NULL,
    duration_ms_max INTEGER NOT NULL,
    PRIMARY KEY (slot, channel, command)
  ) WITHOUT ROWID
`;

// One atomic update per completed call. The same slot is reused every 30 UTC days.
const UPSERT = `
  INSERT INTO daily_calls VALUES (?, ?, ?, ?, 1, ?, ?, ?)
  ON CONFLICT(slot, channel, command) DO UPDATE SET
    calls = CASE WHEN excluded.day = day THEN calls + 1 ELSE 1 END,
    errors = CASE WHEN excluded.day = day THEN errors + excluded.errors ELSE excluded.errors END,
    duration_ms_total = CASE WHEN excluded.day = day
      THEN duration_ms_total + excluded.duration_ms_total ELSE excluded.duration_ms_total END,
    duration_ms_max = CASE WHEN excluded.day = day
      THEN max(duration_ms_max, excluded.duration_ms_max) ELSE excluded.duration_ms_max END,
    day = excluded.day
  WHERE excluded.day >= day
`;

function databasePath(root: string): string {
  return join(metricsDir(root), 'call-metrics.sqlite');
}

/** Commands are registered names from the CLI/MCP surface. Never pass user input here. */
export function recordCallMetrics(
  baseDir: string,
  channel: Channel,
  command: string,
  outcome: Outcome,
  durationMs: number,
  now = Date.now()
): void {
  try {
    const { root } = resolveMemoryRoot(baseDir);
    if (loadWolfConfigSync(root)?.analytics?.collect !== true) return;

    mkdirSync(metricsDir(root), { recursive: true });
    const db = openSqlite(databasePath(root), { timeout: 100 });
    try {
      db.exec(SCHEMA);
      const day = Math.floor(now / DAY_MS);
      const duration = Math.max(0, Math.round(durationMs));
      db.prepare(UPSERT).run(
        day % CALL_METRICS_DAYS,
        channel,
        command,
        day,
        Number(outcome === 'error'),
        duration,
        duration
      );
    } finally {
      db.close();
    }
  } catch {
    // Metrics are best effort and must never change a command's result.
  }
}

export function readCallMetrics(baseDir: string, now = Date.now()) {
  const { root } = resolveMemoryRoot(baseDir);
  const collecting = loadWolfConfigSync(root)?.analytics?.collect === true;
  const day = Math.floor(now / DAY_MS);
  const path = databasePath(root);
  let rows: CallMetricsRow[] = [];
  let db: DatabaseSync | undefined;
  try {
    statSync(path);
    db = openSqlite(path, { readOnly: true, timeout: 100 });
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'daily_calls'").get();
    if (!table) return { collecting, retention_days: CALL_METRICS_DAYS, rows: [] };
    rows = db
      .prepare(
        'SELECT day, channel, command, calls, errors, duration_ms_total, duration_ms_max FROM daily_calls WHERE day BETWEEN ? AND ? ORDER BY day, channel, command'
      )
      .all(day - CALL_METRICS_DAYS + 1, day) as CallMetricsRow[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    db?.close();
  }
  return {
    collecting,
    retention_days: CALL_METRICS_DAYS,
    rows: rows.map(({ day: utcDay, ...row }) => ({
      date: new Date(utcDay * DAY_MS).toISOString().slice(0, 10),
      ...row,
    })),
  };
}
