import { toolEvidence, type ToolReference } from '../../../app/use-cases/tool-evidence.js';
import { Command, Option } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  registerTool,
  listTools,
  findTools,
  useTool,
  exposeTool,
  deprecateTool,
  reviveTool,
  type ToolFindResult,
  type ToolObject,
} from '../../../app/use-cases/tool-librarian.js';
import { toolStats } from '../../../app/use-cases/tool-stats.js';
import { createCliContainer } from '../../../bootstrap/container.js';
import { resolveCreatedBy } from '../../../domain/actor.js';
import { UserFacingError } from '../../../domain/errors.js';
import { readSignals } from '../../../adapters/fs/session-metrics-log.js';
import { readCallMetrics } from '../../sqlite/call-metrics.js';

function briefLine(text: string | undefined, max = 80): string {
  const collapsed = (text ?? '').replace(/\s+/g, ' ').trim();
  if (collapsed === '') return '—';
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** Краткое назначение: contract_output, иначе первая строка body, иначе «—». */
function toolPurpose(tool: ToolObject): string {
  const contract = (tool.contract_output ?? '').trim();
  if (contract !== '') return contract.split(/\r?\n/)[0]!.trim();
  const body = (tool.body ?? '').trim();
  if (body !== '') return body.split(/\r?\n/)[0]!.trim();
  return '—';
}

function formatFindResult(result: ToolFindResult): string[] {
  const tool = result.tool;
  const tags = (tool.tags ?? []).join(', ') || '—';
  const cwdLabel = tool.cwd ?? 'project root';
  const runLine = tool.run_command
    ? `Run: ${tool.run_command}  (cwd: ${cwdLabel})`
    : `Run: (not set) — script: ${tool.script_path}  (cwd: ${cwdLabel})`;
  const reviews = result.reviews;
  const latest = reviews.latest ? ` [latest:${briefLine(reviews.latest.title)}]` : '';
  const warnings = result.warnings.length > 0 ? result.warnings.join('; ') : '—';
  const lines = [
    `Tool: ${tool.name} (${tool.id}) [${tool.status}] usage=${tool.usage_count ?? 0} last_used=${tool.last_used_at ?? '—'}`,
    `Matched by: ${result.via}`,
    `Purpose: ${toolPurpose(tool)}`,
    `Contract: in=${tool.contract_input ?? '—'} | out=${tool.contract_output ?? '—'} | env=${tool.contract_environment ?? '—'}`,
    runLine,
    `Script: ${tool.script_path}`,
    `Tags: ${tags}`,
    `Reviews: notes=${reviews.notes} (pitfall=${reviews.pitfalls}) complaints=${reviews.complaints.open}/${reviews.complaints.total}${latest}`,
    `Warnings: ${warnings}`,
  ];
  if (result.wiki.length > 0) {
    lines.push(`Wiki: ${result.wiki.map((page) => `${page.id} "${page.title}"`).join(', ')}`);
  }
  return lines;
}

function printContractReminder(tool: ToolObject): void {
  console.log(`Input: ${tool.contract_input ?? '—'}`);
  console.log(`Output: ${tool.contract_output ?? '—'}`);
  console.log(`Environment: ${tool.contract_environment ?? '—'}`);
  console.log(`Script: ${tool.script_path}`);
}

// §6.3 2.13 (P222): `register` и его генерённый синоним `add` — один билдер
// (общие опции и action; поля name/script_path/language — из декларации tool).
function buildRegisterSubcommand(parent: Command, name: 'register' | 'add'): void {
  parent
    .command(`${name} <script-path>`)
    .description(
      name === 'register'
        ? 'Register a project entrypoint by reference (does not copy source)'
        : 'Register a script as tool memory object (synonym for register)'
    )
    .requiredOption('--name <name>', 'Tool name (unique)')
    .requiredOption('--language <language>', 'Script language (typescript, python, bash, ...)')
    // contract-in/out — опциональные (как в доменной схеме tool): иначе commander
    // режет повторный register раньше, чем сработает dedup-проверка «похожие».
    .option('--contract-in <text>', 'Input contract')
    .option('--contract-out <text>', 'Output contract')
    .option('--contract-env <text>', 'Environment contract')
    .option('--notes <text>', 'Notes (stored as object body)')
    .option('--tags <a,b,...>', 'Comma-separated tags')
    .option('--run-command <text>', 'Run command text (printed only; Wolf does not execute it)')
    .option('--cwd <path>', 'Working directory inside the project (default: project root)')
    .option('--clear-resources', 'Drop old additional files when explicitly updating a card', false)
    .option('--update <name-or-id>', 'Update an existing card without changing its identity')
    .option(
      '--resource <path>',
      'Additional significant project file (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      []
    )
    .option('--force', 'Skip similar-tools check', false)
    .option('--created-by <actor>', 'Creator actor (default: env WOLF_ACTOR, else user:cli)')
    .action(
      async (
        scriptPath: string,
        options: {
          name: string;
          language: string;
          contractIn: string;
          contractOut: string;
          contractEnv?: string;
          notes?: string;
          tags?: string;
          runCommand?: string;
          cwd?: string;
          force?: boolean;
          createdBy?: string;
          update?: string;
          resource?: string[];
          clearResources?: boolean;
        }
      ) => {
        const { store, log, clock, idGen, index, lock, declarations, fs, memoryRoot, worktree } = createCliContainer(
          process.cwd()
        );
        const result = await registerTool(
          {
            store,
            log,
            clock,
            idGen,
            index,
            lock,
            declarations,
            fs,
            baseDir: process.cwd(),
            sharedRoot: worktree ? memoryRoot : undefined,
          },
          {
            scriptPath,
            update: options.update,
            resourcePaths: options.clearResources
              ? (options.resource ?? [])
              : options.resource && options.resource.length > 0
                ? options.resource
                : undefined,
            name: options.name,
            language: options.language,
            contractIn: options.contractIn,
            contractOut: options.contractOut,
            contractEnvironment: options.contractEnv,
            notes: options.notes,
            tags:
              options.tags !== undefined
                ? options.tags
                    .split(',')
                    .map((tag) => tag.trim())
                    .filter(Boolean)
                : undefined,
            runCommand: options.runCommand,
            cwd: options.cwd,
            force: options.force,
            createdBy: resolveCreatedBy(options.createdBy),
          }
        );
        console.log(`Registered tool ${options.name}: ${result.toolId}`);
        console.log(`Script: ${result.scriptPath}`);
        if (result.exposedSkillRefreshed) {
          console.log(`Exposed skill refreshed: ${join('.opencode', 'skills', options.name, 'SKILL.md')}`);
        }
        for (const warning of result.warnings ?? []) console.warn(`Warning: ${warning}`);
      }
    );
}

export function memoryToolCommand(): Command {
  const cmd = new Command('tool').description('Tool librarian: add/register/list/use/expose/deprecate/revive');

  buildRegisterSubcommand(cmd, 'register');
  buildRegisterSubcommand(cmd, 'add');

  cmd
    .command('find <query>')
    .description('Find reusable tools by query (prints metadata only; never executes scripts)')
    .option('--tag <tag>', 'Filter by tag')
    .addOption(
      new Option('--status <status>', 'Filter by status').choices([
        'active',
        'candidate',
        'deprecated',
        'archived',
        'all',
      ])
    )
    .option('--include-deprecated', 'Include deprecated and archived tools', false)
    .option('--limit <n>', 'Maximum results (1..5)', (value: string) => parseInt(value, 10), 5)
    .action(
      async (query: string, options: { tag?: string; status?: string; includeDeprecated?: boolean; limit: number }) => {
        if (query.trim() === '') throw new UserFacingError('Tool find query must not be empty');
        if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 5) {
          throw new UserFacingError('Option --limit must be an integer between 1 and 5');
        }
        const { store, log, clock, idGen, index, lock, declarations, fs, wikiIndex, pages } = createCliContainer(
          process.cwd()
        );
        let references: ToolReference[] = [];
        try {
          if (!/^mem_\d+[_-]/i.test(query.trim())) references = (await toolEvidence(pages, query)).refs;
        } catch {
          console.error('Wiki unavailable. Showing direct tool search only.');
        }
        const results = await findTools(
          {
            store,
            log,
            clock,
            idGen,
            index,
            lock,
            declarations,
            fs,
            baseDir: process.cwd(),
            wiki: wikiIndex,
          },
          {
            query,
            references,
            tag: options.tag,
            status: options.status,
            includeDeprecated: options.includeDeprecated,
            limit: options.limit,
          }
        );
        if (results.length === 0) {
          console.log('No tools found');
          return;
        }
        for (const result of results) {
          for (const line of formatFindResult(result)) console.log(line);
        }
      }
    );

  cmd
    .command('list')
    .description('List registered tools')
    .addOption(
      new Option('--status <status>', 'Filter by status').choices(['active', 'candidate', 'deprecated', 'archived'])
    )
    .option('--tag <tag>', 'Filter by tag')
    .action(async (options: { status?: string; tag?: string }) => {
      const { store, fs } = createCliContainer(process.cwd());
      const tools = await listTools(
        { store, fs, baseDir: process.cwd() },
        { status: options.status, tag: options.tag }
      );
      const nameW = tools.reduce((width, tool) => Math.max(width, tool.name.length + 2), 24);
      const statusW = 12;
      const usageW = 14;
      const lastUsedW = 28;
      const changedW = 16;
      console.log(
        `${'name'.padEnd(nameW)}${'status'.padEnd(statusW)}${'usage_count'.padEnd(usageW)}${'last_used_at'.padEnd(lastUsedW)}${'source_changed'.padEnd(changedW)}purpose`
      );
      for (const t of tools) {
        const changed = t.source_changed ? 'source_changed' : '-';
        console.log(
          `${t.name.padEnd(nameW)}${t.status.padEnd(statusW)}${String(t.usage_count ?? 0).padEnd(usageW)}${(
            t.last_used_at ?? '—'
          ).padEnd(lastUsedW)}${changed.padEnd(changedW)}${toolPurpose(t)}`
        );
      }
    });

  cmd
    .command('use <name-or-id>')
    .description('Mark tool as used (increments usage_count, prints contract reminder)')
    .option('--run-id <id>', 'Deduplicate the last 32 keyed uses of this tool')
    .action(async (nameOrId: string, options: { runId?: string }) => {
      const { store, log, clock, idGen, index, lock, declarations, fs } = createCliContainer(process.cwd());
      const tool = await useTool(
        { store, log, clock, idGen, index, lock, declarations, fs, baseDir: process.cwd() },
        { nameOrId, actor: resolveCreatedBy(undefined), runId: options.runId }
      );
      printContractReminder(tool);
      console.log(`usage_count: ${tool.usage_count ?? 0}`);
    });

  cmd
    .command('expose <name-or-id>')
    .description('(Re)generate .opencode/skills/<name>/SKILL.md from tool object (idempotent)')
    .option('--allow-deprecated', 'Explicitly allow re-exposing a deprecated tool (with a visible warning)', false)
    .action(async (nameOrId: string, options: { allowDeprecated?: boolean }) => {
      const { store, log, clock, idGen, index, lock, declarations, fs } = createCliContainer(process.cwd());
      const result = await exposeTool(
        { store, log, clock, idGen, index, lock, declarations, fs, baseDir: process.cwd() },
        { nameOrId, allowDeprecated: options.allowDeprecated }
      );
      console.log(`Exposed skill: ${result.path}`);
    });

  cmd
    .command('deprecate <name-or-id>')
    .description('Deprecate a tool (requires reason)')
    .requiredOption('--reason <text>', 'Deprecation reason')
    .action(async (nameOrId: string, options: { reason: string }) => {
      const { store, log, clock, idGen, index, lock, declarations, fs } = createCliContainer(process.cwd());
      const tool = await deprecateTool(
        { store, log, clock, idGen, index, lock, declarations, fs, baseDir: process.cwd() },
        { nameOrId, reason: options.reason, actor: resolveCreatedBy(undefined) }
      );
      console.log(`Deprecated tool ${tool.name}: ${tool.id}`);
    });

  cmd
    .command('revive <name-or-id>')
    .description('Revive a deprecated tool (deprecated → active)')
    .action(async (nameOrId: string) => {
      const { store, log, clock, idGen, index, lock, declarations, fs } = createCliContainer(process.cwd());
      const tool = await reviveTool(
        { store, log, clock, idGen, index, lock, declarations, fs, baseDir: process.cwd() },
        { nameOrId, actor: resolveCreatedBy(undefined) }
      );
      console.log(`Revived tool ${tool.name}: ${tool.id}`);
    });

  cmd
    .command('stats')
    .description('Usage counters per tool + reuse economy (signal log + legacy run-log)')
    .action(async () => {
      const { store } = createCliContainer(process.cwd());
      const logPath = join(process.cwd(), '.wolf', 'run-log.jsonl');
      const runLogText = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : null;
      const signals = readSignals(process.cwd());
      const result = await toolStats({ store }, { signals, runLogText });

      console.log(`tools: ${result.tools.length}`);
      for (const t of result.tools) {
        console.log(
          `  ${t.name.padEnd(24)}${t.status.padEnd(12)}used ${String(t.usage_count).padEnd(6)}last: ${t.last_used_at ?? '—'}`
        );
      }
      console.log('');
      const e = result.economy;
      if (!e.sufficient) {
        console.log(`economy: not enough data (${e.reason ?? 'no valid run-log records'})`);
      } else {
        console.log(`economy: tool runs ${e.toolRuns} of ${e.totalRuns}`);
        console.log(`  weighted median with tool: ${e.medianTool}`);
        console.log(`  weighted median overall:   ${e.medianAll}`);
        if (e.savingsPct !== null) {
          console.log(
            `  savings estimate: ${e.savingsPct >= 0 ? '' : '+'}${Math.abs(e.savingsPct).toFixed(1)}% (indicator, not proof)`
          );
        } else {
          console.log('  savings estimate: not computed (overall median = 0)');
        }
      }
      const metrics = readCallMetrics(process.cwd());
      const c = metrics.tool_counters;
      const pct = (value: number | null): string => (value === null ? 'n/a' : `${value.toFixed(1)}%`);
      console.log('');
      console.log(
        `library counters (analytics.collect: ${metrics.collecting ? 'on' : 'off'}): searches=${c.tool_searches} hits=${c.tool_search_hits} misses=${c.tool_search_misses} reused=${c.tool_reused} updated=${c.tool_updated} created=${c.tool_created}`
      );
      console.log(
        `search_hit_rate: ${pct(metrics.tool_rates.search_hit_rate_pct)}; reuse_rate: ${pct(metrics.tool_rates.reuse_rate_pct)}`
      );
    });

  return cmd;
}
