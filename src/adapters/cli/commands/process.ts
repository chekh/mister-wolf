import { Command } from 'commander';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createCliContainer } from '../../../bootstrap/container.js';
import { templatesRoot } from '../../render/templates-root.js';
import { substitute } from '../../render/manifest.js';
import { processAudit } from '../../../app/use-cases/process-audit.js';
import { UserFacingError } from '../../../domain/errors.js';
import { safeCwd } from '../cli-entry.js';
import { getWolfVersion } from '../../version.js';
import { readCallMetrics } from '../../sqlite/call-metrics.js';
const render = (path: string) =>
  substitute(
    readFileSync(path, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''),
    {
      id: 'portable',
      tools: { task: 'delegate', skill: 'load_skill', todowrite: 'track_tasks' },
      layout: { agents: 'agents', skills: 'skills', commands: 'commands' },
    },
    'omit'
  );

export function processCommand() {
  const cmd = new Command('process').description('Inspect workflow capabilities and memory purposes');
  cmd
    .command('skill <name> [reference]')
    .description('Read one installed base skill or a named Markdown reference')
    .action((name: string, reference?: string) => {
      const dir = join(templatesRoot(), 'skills');
      if (!/^[a-z0-9-]+$/.test(name) || !readdirSync(dir).includes(name))
        throw new UserFacingError('Unknown base skill');
      if (reference !== undefined && !/^[a-zA-Z0-9_-]+[.]md$/.test(reference))
        throw new UserFacingError('Expected a reference basename');
      const file = reference ? join(dir, name, 'references', reference) : join(dir, name, 'SKILL.md');
      console.log(render(file));
    });
  cmd
    .command('audit')
    .option('--since <date>', 'Filter creation dates, ISO 8601')
    .action(async ({ since }) => {
      if (since !== undefined && !Number.isFinite(Date.parse(since)))
        throw new UserFacingError('Invalid creation date');
      const { memoryRoot, store } = createCliContainer(safeCwd());
      const metrics = readCallMetrics(memoryRoot);
      const projectMetrics = {
        collecting: metrics.collecting,
        retentionDays: metrics.retention_days,
        toolCounters: metrics.collecting ? metrics.tool_counters : null,
        workflowCalls: metrics.collecting
          ? metrics.rows.filter((row) =>
              ['brief', 'call', 'wiki', 'recap', 'search', 'get', 'tool', 'steward', 'handoff'].includes(
                String(row.command)
              )
            )
          : null,
      };
      console.log(
        JSON.stringify({
          version: getWolfVersion(),
          memoryRoot,
          projectMetrics,
          ...processAudit(await store.list(), since),
        })
      );
    });
  cmd
    .command('profile <role>')
    .description('Read a portable role and its entry skill without installing a plugin')
    .action((role: string) => {
      const root = templatesRoot();
      if (!/^[a-z-]+$/.test(role) || !readdirSync(join(root, 'agents')).includes(role + '.md'))
        throw new UserFacingError('Unknown base role');
      const entry = role === 'mr-wolf' ? 'using-skills' : 'wolf-agent-language';
      const skills =
        role === 'wolf-expert'
          ? [entry, 'wolf-council']
          : role === 'wolf-steward'
            ? [entry, 'wolf-learning-cycle']
            : [entry];
      console.log(
        JSON.stringify({
          version: getWolfVersion(),
          role,
          entry,
          rightsGranted: false,
          delegation: role === 'mr-wolf' ? 'host-dependent' : 'forbidden',
          output: 'inline',
          operations: {
            delegate: role === 'mr-wolf' ? 'host-provided; no Wolf plugin required' : 'forbidden',
            load_skill: 'host skill loader or text supplied in TASK; read with wolf process skill',
            track_tasks: 'host task tracker or the existing working brief',
          },
          isolation:
            role === 'wolf-expert'
              ? 'read-only sources or packet-only excerpt with explicit isolation_limits'
              : role === 'wolf-steward'
                ? 'read-only bounded evidence; recommendations returned to the lead'
                : 'host permissions and the TASK write scope',
          budget: 'TASK time, token and call limits; fallback of 8 calls without a set limit',
          result: 'inline message or a named permitted output target assigned by the lead',
          requiredBoundaries:
            role === 'wolf-expert'
              ? ['independent-context', 'project-reads-or-packet', 'no-product-writes', 'no-peer-answers']
              : role === 'wolf-steward'
                ? ['bounded-evidence', 'recommendations-only']
                : ['respect-mandate'],
          readSkill: 'wolf process skill <name> [reference.md]',
          instructions: render(join(root, 'agents', role + '.md')),
          skills: skills.map((name) => ({ name, text: render(join(root, 'skills', name, 'SKILL.md')) })),
        })
      );
    });
  return cmd;
}
