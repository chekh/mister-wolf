import { createReadStream } from 'node:fs';
import { Command } from 'commander';
import { createCliContainer } from '../../../bootstrap/container.js';
import { UserFacingError } from '../../../domain/errors.js';
import { safeCwd } from '../cli-entry.js';

export async function readContribution(path: string): Promise<unknown> {
  const stream = path === '-' ? process.stdin : createReadStream(path);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new UserFacingError('Wiki contribution exceeds the 1 MiB input limit.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof UserFacingError) throw error;
    throw new UserFacingError(`Cannot read wiki contribution from ${path}.`);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new UserFacingError('Wiki contribution must be valid JSON.');
  }
}

export function wikiCommand(): Command {
  const command = new Command('wiki').description('Read and contribute source-backed project wiki pages');
  async function run(request: unknown): Promise<void> {
    const { wiki } = createCliContainer(safeCwd());
    console.log(JSON.stringify(await wiki.run(request), null, 2));
  }
  command
    .command('search <query>')
    .description('Search wiki titles, summaries, keywords, aliases and questions')
    .option('--limit <count>', 'Maximum results (1–50, default 10)', Number)
    .action((query: string, options) => run({ action: 'search', query, ...options }));
  for (const [action, description] of [
    ['open', 'Read a page and check its sources'],
    ['sources', 'Inspect source revisions for a page'],
  ] as const) {
    command
      .command(`${action} <id>`)
      .description(description)
      .option('--revision <revision>', 'Read a specific wiki revision')
      .action((id: string, options) => run({ action, id, ...options }));
  }
  command
    .command('history <id>')
    .description('List page revisions, newest first')
    .option('--limit <count>', 'Maximum revisions (1–50, default 10)', Number)
    .option('--offset <count>', 'Skip this many revisions', Number)
    .action((id: string, options) => run({ action: 'history', id, ...options }));
  command
    .command('status')
    .description('Show page and revision counts')
    .action(() => run({ action: 'status' }));
  command
    .command('contribute')
    .description('Create a page or submit a full replacement with baseRevision')
    .requiredOption('--input <file|->', 'JSON contribution file or - for stdin (up to 1 MiB)')
    .action(async ({ input }: { input: string }) =>
      run({ action: 'contribute', input: await readContribution(input) })
    );
  command
    .command('apply')
    .description('Apply an accepted executor knowledge_delta as one transaction')
    .requiredOption('--input <file|->', 'JSON with author and knowledge_delta, or - for stdin (up to 1 MiB)')
    .action(async ({ input }: { input: string }) => run({ action: 'apply', input: await readContribution(input) }));
  command
    .command('pending')
    .description('List proposed corrections, disputes and knowledge gaps')
    .option('--limit <count>', 'Maximum proposals (1–50, default 10)', Number)
    .option('--offset <count>', 'Skip this many proposals', Number)
    .action((options) => run({ action: 'pending', ...options }));
  for (const action of ['map', 'regions', 'dependencies', 'coverage', 'gaps'] as const) {
    command
      .command(action)
      .description('Explore Knowledge Atlas ' + action)
      .option('--query <text>', 'Find regions via document and Wiki search')
      .option('--region <id>', 'Inspect a region or Wiki topic')
      .option('--indexed', 'Use cached document inventory')
      .option('--offset <count>', 'Skip rows', Number, 0)
      .action(async (options) => {
        if (
          !Number.isSafeInteger(options.offset) ||
          options.offset < 0 ||
          options.query?.trim() === '' ||
          options.query?.length > 512
        )
          throw new UserFacingError('Invalid Atlas offset or query.');
        const { knowledge } = createCliContainer(safeCwd());
        const atlas = await knowledge.atlas(options.indexed, options.query);
        console.log(JSON.stringify(atlas(action, options)));
      });
  }
  command
    .command('context <query>')
    .description('Collect ranked, revision-bound evidence within an estimated token budget')
    .option('--budget <tokens>', 'Approximate tokens (256–16000)', Number, 2500)
    .option('--mode <mode>', 'fts, graph, wiki, questions or adaptive', 'adaptive')
    .action(async (query, options) => {
      const { knowledge } = createCliContainer(safeCwd());
      console.log(JSON.stringify(await knowledge.retrieve({ action: 'context', query, ...options })));
    });
  command
    .command('confirm')
    .description('Bind a verified question to a current document or memory revision')
    .requiredOption('--input <file|->', 'JSON with query, id, revision, author and reason')
    .action(async ({ input }) => {
      const { knowledge } = createCliContainer(safeCwd());
      console.log(
        JSON.stringify(await knowledge.retrieve({ action: 'confirm', input: await readContribution(input) }))
      );
    });
  return command;
}
