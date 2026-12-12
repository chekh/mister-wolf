import { readFileSync } from 'fs';
import { Command, Option } from 'commander';
import { reportUsage, type UsageReportOptions, type UsageReport } from '../../../app/use-cases/report-usage.js';

/** YYYY-MM-DD → локальная полночь; ошибка формата → сообщение для пользователя. */
function parseDay(value: string, label: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`${label} must be YYYY-MM-DD, got '${value}'`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`${label} is not a valid date: '${value}'`);
  }
  return date.getTime();
}

function readTaskMap(path: string): Record<string, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    throw new Error(`cannot read --task-map ${path}: ${(error as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`--task-map ${path} must be a JSON object {session_id: task_id}`);
  }
  const map: Record<string, string> = {};
  for (const [sessionId, taskId] of Object.entries(raw)) {
    if (typeof taskId === 'string') map[sessionId] = taskId;
  }
  return map;
}

/** Пустое значение печатается как unknown, не как 0 (нули — настоящие данные). */
function cell(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'unknown';
  return String(value);
}

function printResult(result: UsageReport): void {
  console.log(`completed=${result.completed} skipped incomplete=${result.skippedIncomplete}`);
  if (result.runs.length === 0) {
    console.log('no run events in window: unknown coverage, not zero usage');
  } else {
    console.log(['run_id', 'agent', 'model', 'tokens', 'generation_ms', 'task', 'attempt'].join(' | '));
    for (const run of result.runs) {
      const tokens = run.tokens ? `${run.tokens.input}/${run.tokens.output}/${run.tokens.cacheRead}` : null;
      console.log(
        [
          cell(run.runId),
          cell(run.agent),
          cell(run.model),
          cell(tokens),
          cell(run.generationMs),
          cell(run.taskId),
          cell(run.attempts ? run.attempts.join(',') : null),
        ].join(' | ')
      );
    }
  }
  console.log('source limitations:');
  for (const limitation of result.limitations) console.log(`- ${limitation}`);
}

export function usageCommand(): Command {
  const usage = new Command('usage').description('Report OpenCode session usage without copying raw turns');
  usage.addCommand(
    new Command('report')
      .alias('import')
      .description('Report OpenCode session usage without copying raw turns')
      // default только в описании: commander печатает значение по умолчанию
      // в --help дословно, и абсолютный домашний путь делал справочник
      // машинно-зависимым (guard падал на CI). Серьёзное значение — в use case.
      .option('--db <path>', 'Path to opencode.db (read-only) (default: ~/.local/share/opencode/opencode.db)')
      .option('--since <date>', 'Start date (YYYY-MM-DD, local midnight)')
      .addOption(new Option('--until <date>', 'End date (YYYY-MM-DD, inclusive local day)'))
      .option('--task-map <path>', 'JSON object {session_id: task_id}')
      .addOption(new Option('--dry-run').hideHelp())
      .option('--json', 'Print ImportUsageResult as JSON', false)
      .action((options) => {
        try {
          const opts: UsageReportOptions = { dbPath: options.db };
          if (options.since !== undefined) opts.sinceMs = parseDay(options.since, '--since');
          if (options.until !== undefined) {
            const end = new Date(parseDay(options.until, '--until'));
            end.setDate(end.getDate() + 1);
            opts.untilMs = end.getTime();
          }
          if (options.taskMap !== undefined) opts.taskMap = readTaskMap(options.taskMap);
          const result = reportUsage(opts);
          if (options.json === true) console.log(JSON.stringify(result, null, 2));
          else printResult(result);
        } catch (error) {
          console.error(`usage report failed: ${(error as Error).message}`);
          process.exitCode = 1;
        }
      })
  );
  return usage;
}
