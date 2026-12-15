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

export const TOOL_COUNTER_NAMES = [
  'tool_searches',
  'tool_search_hits',
  'tool_search_misses',
  'tool_reused',
  'tool_updated',
  'tool_created',
] as const;

export type ToolCounterName = (typeof TOOL_COUNTER_NAMES)[number];
export type ToolCounters = Record<ToolCounterName, number>;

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
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS tool_counters (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

const TOOL_COUNTER_UPSERT = `
  INSERT INTO tool_counters (name, value) VALUES (?, ?)
  ON CONFLICT(name) DO UPDATE SET value = value + excluded.value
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

/** 4.1.1: агрегированные счётчики библиотеки инструментов (та же настройка analytics.collect). */
export function recordToolCounters(baseDir: string, deltas: Partial<Record<ToolCounterName, number>>): void {
  const entries = Object.entries(deltas).filter(([, delta]) => typeof delta === 'number' && delta > 0);
  if (entries.length === 0) return;
  try {
    const { root } = resolveMemoryRoot(baseDir);
    if (loadWolfConfigSync(root)?.analytics?.collect !== true) return;
    mkdirSync(metricsDir(root), { recursive: true });
    const db = openSqlite(databasePath(root), { timeout: 100 });
    try {
      db.exec(SCHEMA);
      const upsert = db.prepare(TOOL_COUNTER_UPSERT);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [name, delta] of entries) upsert.run(name, delta);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  } catch {
    // Metrics are best effort and must never change a command's result.
  }
}

function emptyToolCounters(): ToolCounters {
  return Object.fromEntries(TOOL_COUNTER_NAMES.map((name) => [name, 0])) as ToolCounters;
}

function computeToolRates(counters: ToolCounters): {
  search_hit_rate_pct: number | null;
  reuse_rate_pct: number | null;
} {
  const searches = counters.tool_searches;
  const decisions = counters.tool_reused + counters.tool_updated + counters.tool_created;
  return {
    search_hit_rate_pct: searches > 0 ? (counters.tool_search_hits / searches) * 100 : null,
    reuse_rate_pct: decisions > 0 ? ((counters.tool_reused + counters.tool_updated) / decisions) * 100 : null,
  };
}

export function readCallMetrics(baseDir: string, now = Date.now()) {
  const { root } = resolveMemoryRoot(baseDir);
  const collecting = loadWolfConfigSync(root)?.analytics?.collect === true;
  const day = Math.floor(now / DAY_MS);
  const path = databasePath(root);
  let rows: CallMetricsRow[] = [];
  const toolCounters = emptyToolCounters();
  let db: DatabaseSync | undefined;
  try {
    statSync(path);
    db = openSqlite(path, { readOnly: true, timeout: 100 });
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'daily_calls'").get();
    if (!table) {
      return {
        collecting,
        retention_days: CALL_METRICS_DAYS,
        rows: [],
        tool_counters: toolCounters,
        tool_rates: computeToolRates(toolCounters),
      };
    }
    rows = db
      .prepare(
        'SELECT day, channel, command, calls, errors, duration_ms_total, duration_ms_max FROM daily_calls WHERE day BETWEEN ? AND ? ORDER BY day, channel, command'
      )
      .all(day - CALL_METRICS_DAYS + 1, day) as CallMetricsRow[];
    const counterTable = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tool_counters'")
      .get();
    if (counterTable) {
      const stored = db.prepare('SELECT name, value FROM tool_counters').all() as Array<{
        name: string;
        value: number;
      }>;
      for (const row of stored) {
        if ((TOOL_COUNTER_NAMES as readonly string[]).includes(row.name) && Number.isFinite(row.value)) {
          toolCounters[row.name as ToolCounterName] = row.value;
        }
      }
    }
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
    tool_counters: toolCounters,
    tool_rates: computeToolRates(toolCounters),
  };
}
