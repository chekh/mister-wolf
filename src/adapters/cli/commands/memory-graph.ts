import { Command, InvalidArgumentError } from 'commander';
import { createCliContainer } from '../../../bootstrap/container.js';
import type { KnowledgeRequest } from '../../../app/use-cases/project-knowledge.js';

function positiveInteger(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new InvalidArgumentError('Expected a positive integer');
  return number;
}

function resultLimit(value: string): number {
  const limit = positiveInteger(value);
  if (limit > 100) throw new InvalidArgumentError('Expected a limit between 1 and 100');
  return limit;
}

async function run(request: KnowledgeRequest): Promise<void> {
  const { knowledge } = createCliContainer(process.cwd());
  console.log(JSON.stringify(await knowledge.run(request), null, 2));
}

export function memoryGraphCommand(): Command {
  const command = new Command('graph').description('Search and follow links across project memory and documentation');
  command
    .command('search <query>')
    .description('Find document sections and memory records')
    .option('--limit <count>', 'Maximum results (1–100)', resultLimit)
    .option('--history', 'Include archived and superseded memory')
    .action((query: string, options) => run({ action: 'search', query, ...options }));
  command
    .command('links <id>')
    .description('Show incoming and outgoing links with their sources')
    .option('--type <type>', 'Filter by relationship type')
    .option('--limit <count>', 'Maximum links (1–100)', resultLimit)
    .option('--offset <count>', 'Skip this many links', (value) => {
      const offset = Number(value);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new InvalidArgumentError('Expected a non-negative integer');
      return offset;
    })
    .action((id: string, options) => run({ action: 'links', id, ...options }));
  command
    .command('open <id>')
    .description('Read a document, section or memory record at its current revision')
    .option('--revision <revision>', 'Require the revision returned by search or links')
    .option('--from-line <number>', 'Start at this one-based source line', positiveInteger)
    .option('--lines <count>', 'Maximum lines to return (1–200)', (value) => {
      const limit = positiveInteger(value);
      if (limit > 200) throw new InvalidArgumentError('Expected a line count between 1 and 200');
      return limit;
    })
    .action((id: string, options) => run({ action: 'open', id, ...options }));
  return command;
}
