import type { SignalEvent } from '../../adapters/fs/session-metrics-log.js';
import { DEFAULT_USAGE_DB_PATH, readUsageSource } from '../../adapters/fs/opencode-usage-db.js';
import { USAGE_SOURCE_LIMITATIONS, signalFromTurn, summarizeRuns, type RunSummary } from './usage-signal.js';

export interface UsageReportOptions {
  dbPath?: string;
  sinceMs?: number;
  untilMs?: number;
  taskMap?: Record<string, string>;
}

export interface UsageReport {
  completed: number;
  skippedIncomplete: number;
  runs: RunSummary[];
  limitations: readonly string[];
}

function startOfYesterday(nowMs: number): number {
  const local = new Date(nowMs);
  local.setHours(0, 0, 0, 0);
  local.setDate(local.getDate() - 1);
  return local.getTime();
}

export function reportUsage(opts: UsageReportOptions = {}): UsageReport {
  const nowMs = Date.now();
  const source = readUsageSource(opts.dbPath ?? DEFAULT_USAGE_DB_PATH, {
    sinceMs: opts.sinceMs ?? startOfYesterday(nowMs),
    untilMs: opts.untilMs ?? nowMs,
  });
  const runsById = new Map(source.runs.map((run) => [run.sessionId, run]));
  const events: SignalEvent[] = [];
  let skippedIncomplete = 0;

  for (const turn of source.turns) {
    const run = runsById.get(turn.sessionId);
    const sessionModel = run?.modelId && run.providerId ? { id: run.modelId, providerID: run.providerId } : null;
    const event = signalFromTurn(turn, {
      taskId: opts.taskMap?.[turn.sessionId] ?? null,
      traceId: run?.parentSessionId ?? null,
      sessionModel,
      sessionAgent: run?.agent ?? null,
    });
    if (event) events.push(event);
    else skippedIncomplete += 1;
  }
  return {
    completed: events.length,
    skippedIncomplete,
    runs: summarizeRuns(events, source.runs),
    limitations: USAGE_SOURCE_LIMITATIONS,
  };
}
