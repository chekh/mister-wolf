import { Command } from 'commander';
import { createCliContainer } from '../../../bootstrap/container.js';
import { safeCwd } from '../cli-entry.js';
import { readContribution } from './wiki.js';

export function handoffCommand() {
  const cmd = new Command('handoff').description('Transfer unfinished work by thread with a checked predecessor');
  async function run(input: unknown) {
    console.log(JSON.stringify(await createCliContainer(safeCwd()).wiki.run({ action: 'handoff', input })));
  }
  cmd.command('show <thread>').action(async (thread: string) => run({ action: 'show', thread }));
  for (const action of ['prepare', 'accept', 'clarify']) {
    cmd
      .command(action)
      .requiredOption('--input <path>', 'JSON object or - for stdin')
      .action(async ({ input }) => {
        const data = await readContribution(input);
        await run({ ...(data as object), action });
      });
  }
  return cmd;
}
