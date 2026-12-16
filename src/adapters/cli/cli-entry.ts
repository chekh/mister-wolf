import { Command, CommanderError } from 'commander';
import { getWolfVersion } from '../version.js';
import { UserFacingError } from '../../domain/errors.js';
import { ensureCliSessionId } from '../../domain/actor.js';
import { removedCommandHint } from './removed-commands.js';

/**
 * Спека 2.13 §10.4: удалённые команды (без синонимов) отвечают ошибкой с
 * подсказкой. Commander уже напечатал свою строку (`error: unknown command
 * 'run'`) к моменту _exit — допечатываем подсказку и выходим. Прочие коды
 * выходят с родным exitCode (help/version = 0, ошибки = 1), т.е. дефолтное
 * поведение (включая suggestions опечаток) не меняется.
 */
function exitWithRemovedHint(err: CommanderError): never {
  const match = err.message.match(/unknown command '([^']+)'/);
  if (match) {
    // §6.2 P222: для `<type> create` подсказке нужен родительский тип (process.argv[2])
    const hint = removedCommandHint(match[1], process.argv);
    if (hint) {
      console.error(`Error: ${hint}`);
      process.exit(1);
    }
  }
  process.exit(err.exitCode);
}

/**
 * Спека A3 / план P101: ленивые команды. Статические импорты 45 командных
 * модулей заставляли `--version`/`--help` платить за весь import-граф
 * (zod/js-yaml/etc). Вместо этого — статические метаданные (name +
 * description + usage-хинт для списка команд в program --help, скопированы
 * дословно из командных модулей), тела подгружаются `await import()` только
 * внутри action выбранной команды.
 */
export interface CommandSpec {
  name: string;
  description: string;
  /** usage-хинт в списке команд program --help (`get [options] <id>`); '' — без хинта. */
  usage: string;
  load: () => Promise<Command>;
  /** Скрытый синоним (спека 2.13 §6.5): работает, не показывается в help (до 2.15). */
  hidden?: boolean;
  /** Скрытый синоним переносит argv на `analytics --view <aliasView>` (+ stderr-предупреждение). */
  aliasView?: string;
}

/**
 * Порядок = порядок бывших addCommand: влияет на `--help` и unknown-command suggestions.
 * Экспорт для scripts/generate-cli-reference.mjs и guard-теста справочника (P224):
 * справочник CLI обязан отражать фактический реестр, включая hidden-команды.
 */
export const COMMANDS: CommandSpec[] = [
  {
    name: 'init',
    description: 'Initialize Mr. Wolf memory for this project',
    usage: '[options]',
    load: () => import('./commands/memory-init.js').then((m) => m.memoryInitCommand()),
  },
  {
    name: 'sync',
    description: 'Re-render the wolf base set (stamped files only)',
    usage: '',
    load: () => import('./commands/memory-sync.js').then((m) => m.memorySyncCommand()),
  },
  {
    name: 'uninstall',
    description:
      'Remove wolf-managed files from this project (prints plan first; --yes executes, --purge erases .wolf/)',
    usage: '[options]',
    load: () => import('./commands/memory-uninstall.js').then((m) => m.memoryUninstallCommand()),
  },
  {
    name: 'add',
    description: 'Add a memory object',
    usage: '[options]',
    load: () => import('./commands/memory-add.js').then((m) => m.memoryAddCommand()),
  },
  {
    name: 'list',
    description: 'List memory objects',
    usage: '[options]',
    load: () => import('./commands/memory-list.js').then((m) => m.memoryListCommand()),
  },
  {
    name: 'get',
    description: 'Get a memory object by id',
    usage: '[options] <id>',
    load: () => import('./commands/memory-get.js').then((m) => m.memoryGetCommand()),
  },
  {
    name: 'search',
    description: 'Search memory objects (see also wolf wiki search)',
    usage: '[options] <query>',
    load: () => import('./commands/memory-search.js').then((m) => m.memorySearchCommand()),
  },
  {
    name: 'edit',
    description: 'Edit title and/or body of a memory object',
    usage: '[options] <id>',
    load: () => import('./commands/memory-edit.js').then((m) => m.memoryEditCommand()),
  },
  {
    name: 'rebuild-index',
    description: 'Rebuild the SQLite search index from memory objects',
    usage: '',
    hidden: true,
    load: () => import('./commands/memory-rebuild-index.js').then((m) => m.memoryRebuildIndexCommand()),
  },
  {
    name: 'supersede',
    description: 'Supersede a memory object with another',
    usage: '<old-id> <new-id>',
    hidden: true,
    load: () => import('./commands/memory-supersede.js').then((m) => m.memorySupersedeCommand()),
  },
  {
    name: 'transition',
    description: 'Transition a memory object to a new status',
    usage: '[options] <id> <status>',
    hidden: true,
    load: () => import('./commands/memory-transition.js').then((m) => m.memoryTransitionCommand()),
  },
  {
    name: 'archive',
    description: 'Archive a memory object',
    usage: '[options] <id>',
    load: () => import('./commands/memory-archive.js').then((m) => m.memoryArchiveCommand()),
  },
  {
    name: 'scan',
    description: 'Scan the project and save a context snapshot',
    usage: '',
    hidden: true,
    load: () => import('./commands/memory-scan.js').then((m) => m.memoryScanCommand()),
  },
  {
    name: 'graph',
    description: 'Search and follow links across project memory and documentation',
    usage: '<search|links|open> [options]',
    hidden: true,
    load: () => import('./commands/memory-graph.js').then((m) => m.memoryGraphCommand()),
  },
  {
    name: 'process',
    description: 'Inspect workflow capabilities and memory purposes',
    usage: '<profile|skill|audit> [options]',
    hidden: true,
    load: () => import('./commands/process.js').then((m) => m.processCommand()),
  },
  {
    name: 'handoff',
    description: 'Transfer unfinished work by thread',
    usage: '<show|prepare|accept|clarify> [options]',
    hidden: true,
    load: () => import('./commands/handoff.js').then((m) => m.handoffCommand()),
  },
  {
    name: 'steward',
    description: 'Plan bounded reviews and audit reversible Wiki edits',
    usage: '<status|worklist|run|finish|review|history> [options]',
    hidden: true,
    load: () => import('./commands/steward.js').then((m) => m.stewardCommand()),
  },
  {
    name: 'wiki',
    description: 'Read and contribute source-backed project wiki pages',
    usage:
      '<search|open|sources|history|status|contribute|apply|pending|context|confirm|map|regions|gaps|coverage|dependencies|feedback|signals> [options]',
    hidden: true,
    load: () => import('./commands/wiki.js').then((m) => m.wikiCommand()),
  },
  {
    // 3.15.0 phase B (REQ-B7): vector search prototype — experimental, hidden
    // like wiki/steward (agent-facing, keeps help listing lean).
    name: 'embeddings',
    description: 'Optional vector search index (experimental, off by default)',
    usage: '<status|build|pause|resume|rebuild|purge> [options]',
    hidden: true,
    load: () => import('./commands/embeddings.js').then((m) => m.embeddingsCommand()),
  },
  {
    name: 'brief',
    description: 'Generate the agent brief from the latest scan',
    usage: '[--topic <query>]',
    load: () => import('./commands/memory-brief.js').then((m) => m.memoryBriefCommand()),
  },
  {
    name: 'diff',
    description: 'Show thread changes since a checkpoint',
    usage: '[options] <thread-id>',
    hidden: true,
    load: () => import('./commands/memory-session.js').then((m) => m.memoryThreadDiffCommand()),
  },
  {
    name: 'session',
    description: 'Manage sessions and checkpoints',
    usage: '',
    hidden: true,
    load: () => import('./commands/memory-session.js').then((m) => m.memorySessionCommand()),
  },
  {
    name: 'mcp',
    description: 'Start the MCP server (stdio)',
    usage: '',
    hidden: true,
    load: () => import('./commands/memory-mcp.js').then((m) => m.memoryMcpCommand()),
  },
  {
    name: 'relation',
    description: 'Manage relations between memory objects',
    usage: '',
    load: () => import('./commands/memory-relation.js').then((m) => m.memoryRelationCommand()),
  },
  {
    // REL-231-A P04/W4 (AC-A3): council records — agent-facing группа (как
    // think/scaffold: hidden, не тратит бюджет help-листинга P224); record —
    // тонкая CLI-обёртка над доменной recordCouncil (question/opinion/synthesis).
    name: 'council',
    description: 'Manage council records (record reads a question/opinion/synthesis envelope)',
    usage: 'record [options]',
    hidden: true,
    load: () => import('./commands/council.js').then((m) => m.councilCommand()),
  },
  {
    name: 'aggregate',
    description: 'Apply a proposed lesson aggregate (steward plumbing)',
    usage: 'apply <aggregate-id>',
    hidden: true,
    load: () => import('./commands/memory-aggregate.js').then((m) => m.memoryAggregateCommand()),
  },
  {
    name: 'taxonomy',
    description: 'Manage memory taxonomy',
    usage: '',
    hidden: true,
    load: () => import('./commands/memory-taxonomy.js').then((m) => m.memoryTaxonomyCommand()),
  },
  {
    name: 'migrate',
    description: 'One-time migration: objects/<type>/ -> threads/<tid>/<subdir>/ + shared/',
    usage: '[options]',
    hidden: true,
    load: () => import('./commands/memory-migrate.js').then((m) => m.memoryMigrateCommand()),
  },
  {
    name: 'validate',
    description: 'Validate memory store integrity',
    usage: '[options]',
    hidden: true,
    load: () => import('./commands/memory-validate.js').then((m) => m.memoryValidateCommand()),
  },
  {
    name: 'solve',
    description: 'Build a solve pack for a memory problem',
    usage: '[options] <problem>',
    hidden: true,
    load: () => import('./commands/memory-solve.js').then((m) => m.memorySolveCommand()),
  },
  {
    name: 'call',
    description: 'Get active call injections',
    usage: '[options]',
    load: () => import('./commands/memory-call.js').then((m) => m.memoryCallCommand()),
  },
  {
    name: 'insights',
    description: 'Deprecated hidden synonym: analytics --view readiness (removed in 2.15)',
    usage: '[options]',
    hidden: true,
    aliasView: 'readiness',
    load: () => import('./commands/analytics.js').then((m) => m.analyticsCommand()),
  },
  {
    name: 'recap',
    description: 'Summarize active project memory',
    usage: '',
    load: () => import('./commands/memory-recap.js').then((m) => m.memoryRecapCommand()),
  },
  {
    name: 'think',
    description: 'Structured thinking sequences (goal -> thoughts -> conclusion)',
    usage: '',
    hidden: true,
    load: () => import('./commands/memory-think.js').then((m) => m.memoryThinkCommand()),
  },
  {
    name: 'verify-artifacts',
    description: 'Validate a wolf-tree and compare outputs in dependency order',
    usage: '[options] <plan>',
    hidden: true,
    load: () => import('./commands/verify-artifacts.js').then((m) => m.verifyArtifactsCommand()),
  },
  {
    name: 'scaffold',
    description: 'Scaffold opencode frame (agent|skill|command) + playbook in Wolf memory',
    usage: '[options] <kind> <name>',
    hidden: true,
    load: () => import('./commands/memory-scaffold.js').then((m) => m.memoryScaffoldCommand()),
  },
  // Спека 2.13 §6.3 (P222): type-неймспейсы генерируются из таксономии
  // (type-command-generator); порядок: окна → type-неймспейсы → обёртки
  // (tool/complain). `tool` — живая обёртка с генерённым add-синонимом register.
  {
    name: 'rule',
    description: 'Manage rules',
    usage: '',
    load: () => import('./type-command-generator.js').then((m) => m.typeNamespaceCommand('rule')),
  },
  {
    name: 'lesson',
    description: 'Manage lessons',
    usage: '',
    load: () => import('./type-command-generator.js').then((m) => m.typeNamespaceCommand('lesson')),
  },
  {
    name: 'decision',
    description: 'Manage decisions',
    usage: '',
    load: () => import('./type-command-generator.js').then((m) => m.typeNamespaceCommand('decision')),
  },
  {
    name: 'thread',
    description: 'Manage work threads',
    usage: '',
    load: () => import('./type-command-generator.js').then((m) => m.typeNamespaceCommand('thread')),
  },
  {
    name: 'complaint',
    description: 'Manage complaints',
    usage: '',
    load: () => import('./type-command-generator.js').then((m) => m.typeNamespaceCommand('complaint')),
  },
  {
    name: 'note',
    description: 'Manage notes',
    usage: '',
    load: () => import('./type-command-generator.js').then((m) => m.typeNamespaceCommand('note')),
  },
  {
    // Волна 2.17 T-04: публичная группа версионирования лиц — живая команда,
    // не генерённый type-неймспейс (face — не add/list-обёртка: new/restore/
    // breakglass/history идут через createFaceVersion, REQ-03/05/07/10).
    name: 'face',
    description: 'Manage faces (versioned agent playbooks)',
    usage: '',
    load: () => import('./commands/face.js').then((m) => m.faceCommand()),
  },
  {
    // Волна 2.17 T-09 (REQ-08/REQ-09): предложения — сигнал-фасет proposal;
    // add/deliver/list — тонкие обёртки saveProposal/deliverProposal
    name: 'propose',
    description: 'Manage proposals: add/deliver/list (signal facet)',
    usage: '',
    load: () => import('./commands/propose.js').then((m) => m.proposeCommand()),
  },
  {
    // 3.2.0 T-05/T-06 (REQ-03/REQ-08/REQ-12, design §9): learning-цикл —
    // due/list/ack/dismiss очереди сигналов + accept/apply/rollback
    // одобренных кандидатов. suggest/propose ничего не активируют;
    // применение — только `wolf learn apply` и только в apply-approved.
    name: 'learn',
    description: 'Learning cycle: due queue, signal audit, accept/apply/rollback (REQ-03/REQ-08)',
    usage: '<due|list|ack|dismiss|accept|apply|rollback> [options]',
    load: () => import('./commands/learn.js').then((m) => m.learnCommand()),
  },
  {
    name: 'tool',
    description: 'Tool librarian: add/register/list/use/...',
    usage: '',
    load: () => import('./commands/memory-tool.js').then((m) => m.memoryToolCommand()),
  },
  {
    name: 'complain',
    description: 'File a complaint about a rule/playbook/agent',
    usage: '[options]',
    load: () => import('./commands/memory-complain.js').then((m) => m.memoryComplainCommand()),
  },
  {
    // Волна R-4 (REQ-R4-1): маршрут противоречий микро-заметок (use-case
    // S-27 3.2.0) — report/resolve/list поверх журнала подавлений.
    name: 'contradict',
    description: 'Micro-note contradictions: report/resolve/list',
    usage: '<report|resolve|list> [options]',
    load: () => import('./commands/memory-contradict.js').then((m) => m.memoryContradictCommand()),
  },
  {
    name: 'update',
    description:
      'Update triage fields of a memory object (whitelist: --set triage|resolution, --inc dispatch_ages|corroborations, --tags append)',
    usage: '[options] <id>',
    hidden: true,
    load: () => import('./commands/memory-update.js').then((m) => m.memoryUpdateCommand()),
  },
  {
    name: 'effectiveness',
    description: 'Deprecated hidden synonym: analytics --view effectiveness (removed in 2.15)',
    usage: '[options]',
    hidden: true,
    aliasView: 'effectiveness',
    load: () => import('./commands/analytics.js').then((m) => m.analyticsCommand()),
  },
  {
    name: 'analytics',
    description: 'Effectiveness analytics: ledgers, windows, ROI',
    usage: '[options]',
    load: () => import('./commands/analytics.js').then((m) => m.analyticsCommand()),
  },
  {
    name: 'dashboard',
    description: 'Deprecated hidden synonym: analytics --view dashboard (removed in 2.15)',
    usage: '[options]',
    hidden: true,
    aliasView: 'dashboard',
    load: () => import('./commands/analytics.js').then((m) => m.analyticsCommand()),
  },
  {
    name: 'task-eval',
    description: 'Record a task verdict into the signal log (event task_evaluated)',
    usage: '[options]',
    hidden: true,
    load: () => import('./commands/task-eval.js').then((m) => m.taskEvalCommand()),
  },
  {
    name: 'usage',
    description: 'Report OpenCode session usage without copying raw turns',
    usage: 'report [options]',
    load: () => import('./commands/usage.js').then((m) => m.usageCommand()),
  },
  {
    name: 'bootstrap',
    description: 'Scan the project and draft starting memory: proposed rules, document-refs, work thread',
    usage: '[options]',
    hidden: true,
    load: () => import('./commands/memory-bootstrap.js').then((m) => m.memoryBootstrapCommand()),
  },
  {
    name: 'upgrade',
    description: 'Update wolf and registered projects: npm phase + projects pass (--check, --here)',
    usage: '[options]',
    load: () => import('./commands/memory-upgrade.js').then((m) => m.memoryUpgradeCommand()),
  },
  {
    // Волна 2.19.0 (T8, ADR-5): hidden-транспорт фазы 2 — вызывается только
    // re-exec'ом `wolf upgrade`; публичная поверхность CLI не растёт.
    name: 'upgrade-projects',
    description:
      'Run the registered-projects update pass with the installed CLI version (re-exec target of wolf upgrade; hidden)',
    usage: '[options]',
    hidden: true,
    load: () => import('./commands/upgrade-projects.js').then((m) => m.upgradeProjectsCommand()),
  },
  {
    name: 'doctor',
    description: 'Check registered projects and platform configs',
    usage: '',
    load: () => import('./commands/memory-doctor.js').then((m) => m.memoryDoctorCommand()),
  },
  {
    name: 'promote',
    description: 'Promote worktree-scoped memory objects to main',
    usage: '<worktree>',
    load: () => import('./commands/memory-promote.js').then((m) => m.memoryPromoteCommand()),
  },
  {
    // 2.17.1 REQ-05 (R06): атомарный claim владения общими артефактами —
    // один активный писатель; guard записи — в use-cases (requireClaim)
    name: 'claim',
    description: 'Single-writer claims on shared artifacts',
    usage: '',
    load: () => import('./commands/claim.js').then((m) => m.claimCommand()),
  },
  {
    // Волна 2.14 §8.1 (P330): реестр-«телефонная книга» — просмотр; C-поток
    // регистрирует aggregate выше — ребейз механический (точка 4 §1 плана)
    name: 'projects',
    description: 'List registered projects: activity and memory size',
    usage: '',
    load: () => import('./commands/projects.js').then((m) => m.projectsCommand()),
  },
  {
    // B0.5 (roadmap v4 §11, ADR-5): единственный структурный сборщик
    // Git-состояния — read-only JSON-вердикт для L1/B0 (wolf-git).
    // Agent-facing plumbing (как scan/think): hidden — не тратит бюджет
    // help-листинга P224, остаётся в CLI-справочнике.
    name: 'git-inspect',
    description: 'Inspect git state (read-only) and print a JSON report with a PASS|VIOLATION|UNKNOWN verdict',
    usage: '[options]',
    hidden: true,
    load: () => import('./commands/git-inspect.js').then((m) => m.gitInspectCommand()),
  },
];

export function createCli(): Command {
  const program = new Command('wolf');
  program.version(getWolfVersion());
  // 2.13 §10.4: удалённые имена — подсказка (механизм exitWithRemovedHint выше)
  program.exitOverride(exitWithRemovedHint);
  // P101: стаб-команды несут usage-хинт списка команд в `.usage()` — дефолтный
  // subcommandTerm собирает терм из declared arguments/options (которых у стаба
  // нет) и кастомный usage игнорирует. Наш рендер: явный usage => `name usage`.
  program.configureHelp({
    subcommandTerm(cmd: Command): string {
      return cmd.usage() !== '' ? `${cmd.name()} ${cmd.usage()}` : cmd.name();
    },
  });

  for (const spec of COMMANDS) {
    const stub = new Command(spec.name)
      .description(spec.description)
      .allowUnknownOption()
      .helpOption(false)
      .action(async () => {
        // Скрытый синоним (§6.5): deprecation-строка в stderr (stdout не шумит
        // для машин) + перенос argv на analytics --view <aliasView>.
        if (spec.aliasView !== undefined) {
          process.stderr.write(
            `[wolf] '${spec.name}' is deprecated since 2.13 and hidden: it now maps to "analytics --view ${spec.aliasView}"; it will be removed in 2.15\n`
          );
          const real = await import('./commands/analytics.js').then((m) => m.analyticsCommand());
          new Command('wolf').addCommand(real);
          await real.parseAsync(['--view', spec.aliasView, ...process.argv.slice(3)], { from: 'user' });
          return;
        }
        // Делегирование исходных токенов: process.argv = [node, cli.js, <cmd>, ...args],
        // slice(3) + from:'user' — реальная команда сама парсит опции/позиционные/сабкоманды.
        const real = await spec.load();
        // addCommand не копирует exitOverride (наследует только .command()) —
        // вешаем явно: unknown subcommand (`session checkpoint`) получает подсказку.
        real.exitOverride(exitWithRemovedHint);
        // Префикс wolf в usage реального хелпа (`wolf get --help` → `Usage: wolf get ...`):
        // standalone-команда показывает usage без имени программы, поэтому вешаем на родителя.
        new Command('wolf').addCommand(real);
        await real.parseAsync(process.argv.slice(3), { from: 'user' });
      });
    if (spec.usage !== '') stub.usage(spec.usage);
    program.addCommand(stub, spec.hidden === true ? { hidden: true } : undefined);
  }

  // `wolf help <cmd>` — хелп реальной команды: дефолтный help-обработчик commander
  // нашёл бы стаб и напечатал бы пустой стаб-хелп (REGRESSION). Поведение дефолта
  // воспроизведено: без топика — program help (stdout, exit 0); неизвестный топик —
  // program help в stderr, exit 1; лишние топики игнорируются (хелп первого).
  // addCommand (не addHelpCommand): последний кладёт команду только в
  // _helpCommand, диспетчер её не находит и уходит в дефолтный _dispatchHelpCommand,
  // который печатает стаб-хелп — кастомный экшен оставался мёртвым кодом.
  program.addCommand(
    new Command('help')
      .description('display help for command')
      .arguments('[command]')
      .helpOption(false)
      .allowExcessArguments()
      .action(async (topic?: string) => {
        if (topic === undefined) {
          program.help();
          return;
        }
        // 2.13 §10.4: help по удалённой команде — та же подсказка, что при вызове
        const removedHint = removedCommandHint(topic);
        if (removedHint) {
          console.error(`Error: ${removedHint}`);
          process.exit(1);
        }
        const spec = COMMANDS.find((c) => c.name === topic);
        if (!spec) {
          process.stderr.write(program.helpInformation());
          process.exit(1);
        }
        const real = await spec.load();
        real.exitOverride(exitWithRemovedHint);
        new Command('wolf').addCommand(real);
        real.help();
      }),
    // P224 (§6.6): строка `help [command]` скрыта из листинга — бюджет 30 строк
    // требует 23 видимых команды + 7 строк шапки; `wolf help`, `wolf help <cmd>`
    // и `-h` работают как раньше (hidden влияет только на вывод списка).
    { hidden: true }
  );

  return program;
}

/**
 * process.cwd() с защитой от удалённого каталога (F13): если cwd удалён
 * (например, это был wolf worktree), Node кидает сырой ENOENT uv_cwd —
 * переводим его в UserFacingError (одна строка `Error: …`, exit 1, без стека).
 */
export function safeCwd(): string {
  try {
    return process.cwd();
  } catch {
    throw new UserFacingError(
      'current directory does not exist (probably deleted) — cd into an existing directory and rerun the command'
    );
  }
}

/** Единая точка запуска: UserFacingError → одна строка Error:, иначе стек (W4). */
export async function runCli(argv: string[]): Promise<void> {
  try {
    // спека §6: `init --recreate` — единственный путь восстановления при битом .wolf/config.yaml;
    // guard на битом yaml бросает с хинтом на эту команду, поэтому она сама его обходит.
    // Матч строгий: argv = [node, cli.js, <command>, ...], команда — ровно argv[2] === 'init'
    // (не подстрока — иначе `wolf add --title "... init ..."` ложно обходил бы guard);
    // `--recreate` проверяется точным токеном массива.
    const isRecoveryInit = argv[2] === 'init' && argv.includes('--recreate');
    const program = createCli();
    // P101 (спека A3): schema-guard платится только выбранной командой — preAction-хук
    // срабатывает после разбора argv и выбора команды, но ДО её action (side-effects).
    // `--version` / top-level `--help` / неизвестная команда до action не доходят —
    // guard не платят. Динамический import: schema-guard тянет yaml-стек.
    program.hook('preAction', async () => {
      if (!isRecoveryInit) {
        const { ensureCurrentSchema } = await import('../../adapters/fs/schema-guard.js');
        await ensureCurrentSchema(safeCwd());
      }
    });
    // Волна 0 (0.2): per-invocation session-ключ CLI-канала (все writers процесса
    // получают один id). `mcp` — исключение: long-lived сервер, один env на все
    // запросы = фальшивая сессия, канал не сессионируется.
    if (argv[2] !== 'mcp') ensureCliSessionId();
    await program.parseAsync(argv);
  } catch (err: unknown) {
    if (err instanceof UserFacingError) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
    throw err; // неожиданное исключение — стек сохраняется (unhandled rejection)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runCli(process.argv);
}
