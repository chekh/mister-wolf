import { Command } from 'commander';
import { createCliContainer } from '../../../bootstrap/container.js';
import { safeCwd } from '../cli-entry.js';
import { readContribution } from './wiki.js';

export function stewardCommand(): Command {
  const cmd = new Command('steward').description('Plan bounded reviews and audit reversible Wiki edits');
  async function invoke(request: unknown) {
    const result = await createCliContainer(safeCwd()).wiki.run({ action: 'steward', input: request });
    console.log(JSON.stringify(result));
  }
  cmd
    .command('status')
    .description('Show queue counts and dispatch policy')
    .action(() => invoke({ action: 'status' }));
  for (const action of ['worklist', 'run'] as const) {
    const sub = cmd
      .command(action)
      .description(
        action === 'run'
          ? 'Prepare one assignment for the current harness'
          : 'Rank a window of Wiki and learning signals'
      )
      .option('--limit <count>', 'Maximum items (1–20, default 5)', Number)
      .option('--skip <count>', 'Skip ranked items within this window', Number)
      .option('--offset <count>', 'Skip this many proposals and pages in each Wiki stream', Number);
    if (action === 'run')
      sub
        .option('--trigger <reason>', 'manual (default), milestone, queue or critical')
        .option('--claim', 'Reserve this packet before dispatch, once per project')
        .option('--tokens <count>', 'Assignment token budget (512–16000)', Number)
        .option('--seconds <count>', 'Assignment time budget (1–600)', Number);
    sub.action((options) => invoke({ action, ...options }));
  }
  cmd
    .command('finish')
    .requiredOption('--token <token>')
    .requiredOption('--outcome <outcome>', 'reviewed or deferred')
    .requiredOption('--evidence <reference>', 'Result ID or reason for deferral')
    .action((options) => invoke({ action: 'finish', ...options }));
  cmd
    .command('review')
    .description('Record a resolution, edit, merge or guarded undo')
    .requiredOption('--input <file|->', 'JSON review or - for stdin')
    .action(async ({ input }) => invoke({ action: 'review', input: await readContribution(input) }));
  cmd
    .command('history')
    .description('List review events, newest first')
    .option('--limit <count>', 'Maximum events (1–50)', Number)
    .option('--offset <count>', 'Skip newer events', Number)
    .action((options) => invoke({ action: 'history', ...options }));
  return cmd;
}
