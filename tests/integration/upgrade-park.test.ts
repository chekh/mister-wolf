// tests/integration/upgrade-park.test.ts
// T7 (волна 2.19.0): оркестратор прохода на фикстурном парке (test-plan
// §«Фикстуры»: P-clean/P-mutated/P-pinned/P-worktree/P-missing + дубликат
// realpath + битый-yaml реестр) с реальными адаптерами памяти/рендера и
// мини-картой через T1-загрузчик (прецедент project-step.test.ts). Изоляция —
// только mkdtemp (configDir реестра, lock-каталог, scan-root), без реальных
// HOME/~/.config/wolf. Строки test-plan: R01.1, R02.2, R02.5, R05.1, R06.1,
// R06.2, R13.1, R13.3, R09 (wiring), гварды прохода.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import yaml from 'js-yaml';
import {
  runUpgradeProjects,
  type UpgradeProjectsDeps,
  type UpgradeRunResult,
} from '../../src/app/use-cases/upgrade-projects.js';
// T8: npm-фаза CLI (мок installLatest → throw) — сбой до spawn, слепок парка.
import {
  runUpgradeResolve,
  runUpgradeReview,
  runUpgradeWithProjects,
  type UpgradeResolveDeps,
} from '../../src/adapters/cli/commands/memory-upgrade.js';
import { UserFacingError } from '../../src/domain/errors.js';
import { runProjectStep, type ProjectReport, type ProjectStepDeps } from '../../src/app/use-cases/project-step.js';
import { loadUpdateMap, type UpdateMap } from '../../src/adapters/fs/update-map.js';
import { upgradeProjectsAction } from '../../src/adapters/cli/commands/upgrade-projects.js';
import { ProjectsRegistry, type RegisteredProject } from '../../src/adapters/fs/projects-registry.js';
import { UpgradeLock } from '../../src/adapters/fs/upgrade-lock.js';
import { scanUnregistered } from '../../src/app/use-cases/scan-unregistered.js';
import { OpencodeBaseSetRenderer } from '../../src/adapters/render/opencode/opencode-renderer.js';
import { seedBasePlaybooks } from '../../src/app/use-cases/seed-base-playbooks.js';
import type { FaceObject } from '../../src/app/use-cases/create-face-version.js';
import { MarkdownMemoryStore } from '../../src/adapters/fs/markdown-memory-store.js';
import { JsonlEventLog } from '../../src/adapters/fs/jsonl-event-log.js';
import { SystemClock } from '../../src/adapters/fs/system-clock.js';
import { HashIdGenerator } from '../../src/adapters/fs/hash-id-generator.js';
import { FsMemoryLock } from '../../src/adapters/fs/memory-lock.js';
import { eventsPath, memoryDir } from '../../src/adapters/fs/project-paths.js';
import { parseStamp } from '../../src/adapters/render/stamp.js';
import { loadSyncState } from '../../src/adapters/render/sync-state.js';
import { insertProtect, parseProtect } from '../../src/domain/protect-key.js';
import { renderReport } from '../../src/adapters/cli/report-renderer.js';
import { diffParkSnapshots, takeParkSnapshot, type ParkSnapshotDiff } from '../helpers/park-snapshot.js';

const OLD_SET = '2.17.1';
const NEW_SET = '2.19.0';

/** Шаблоны «установленного» релиза 2.17.1 — им был инициализирован парк. */
const OLD_TEMPLATES: Record<string, string> = {
  'agents/mr-wolf.md': '# Mr.Wolf agent\n\nOld agent body (2.17.1).\n',
  'skills/using-skills/SKILL.md': '# Using skills\n\nSkill body.\n',
  'skills/gone-skill/SKILL.md': '# Gone skill\n\nRemoved in 2.19.0.\n',
  'commands/complain.md': '# Complain command\n\nCommand body.\n',
  'AGENTS.md': '# Agent brief\n\nOld onboarding text.\n',
  'playbooks/worker-implementer-playbook.md':
    '---\ntitle: Worker implementer playbook v1\nowner_skill: worker-implementer\n---\nOld worker playbook body.\n',
  'playbooks/wolf-review-lenses.md': '---\ntitle: Review lenses\nowner_skill: mr-wolf\n---\nReview lenses body.\n',
};

/** Шаблоны релиза 2.19.0 (совпадают с project-step.test.ts — proven T6). */
const NEW_TEMPLATES: Record<string, string> = {
  'agents/mr-wolf.md': '# Mr.Wolf agent\n\nNew agent body (2.19.0).\n',
  'agents/executor-lead.md': '# Executor lead\n\nNew lead agent (2.19.0).\n',
  'skills/using-skills/SKILL.md': OLD_TEMPLATES['skills/using-skills/SKILL.md']!,
  'commands/complain.md': OLD_TEMPLATES['commands/complain.md']!,
  'AGENTS.md': '# Agent brief\n\nNew onboarding text (2.19.0).\n',
  'playbooks/worker-implementer-playbook.md':
    '---\ntitle: Worker implementer playbook v2\nowner_skill: worker-implementer\n---\nNew worker playbook body.\n',
  'playbooks/wolf-review-lenses.md': OLD_TEMPLATES['playbooks/wolf-review-lenses.md']!,
  'playbooks/executor-lead-playbook.md':
    '---\ntitle: Executor lead playbook\nowner_skill: executor-lead\n---\nLead playbook body.\n',
  'playbooks/legacy-steward-playbook.md':
    '---\ntitle: Steward playbook\nowner_skill: steward\n---\nSteward playbook body.\n',
};

/** Мини-карта фикстурного контура (test-plan §«Фикстуры»; прецедент T6). */
const MINI_MAP = {
  version: NEW_SET,
  prev: OLD_SET,
  files: [
    { path: 'base/agents/executor-lead.md', kind: 'agent', category: 'new' },
    { path: 'base/agents/mr-wolf.md', kind: 'agent', category: 'changed' },
    { path: 'base/skills/using-skills/SKILL.md', kind: 'skill', category: 'unchanged' },
    { path: 'base/commands/complain.md', kind: 'command', category: 'deprecated' },
    { path: 'base/skills/gone-skill/SKILL.md', kind: 'skill', category: 'removed' },
  ],
  faces: [
    {
      template: 'base/playbooks/executor-lead-playbook.md',
      owner_skill: 'executor-lead',
      category: 'new',
      seed: true,
    },
    {
      template: 'base/playbooks/worker-implementer-playbook.md',
      owner_skill: 'worker-implementer',
      category: 'changed',
      seed: true,
    },
    {
      template: 'base/playbooks/legacy-steward-playbook.md',
      owner_skill: 'steward',
      category: 'new',
      seed: true,
    },
    {
      template: 'base/playbooks/wolf-review-lenses.md',
      owner_skill: 'mr-wolf',
      category: 'deprecated',
      seed: false,
    },
  ],
  agents_md: { category: 'changed', mode: 'append-block' },
  schema_migrations: [],
  outside_v1: ['taxonomy (config.yaml memory_types)', 'tool-skills', 'local/foreign artifacts'],
};

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeTemplates(root: string, templates: Record<string, string>): void {
  for (const [rel, content] of Object.entries(templates)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
}

function playbookFiles(playbooksDir: string): Map<string, string> {
  const files = new Map<string, string>();
  if (existsSync(playbooksDir)) {
    for (const f of readdirSync(playbooksDir)) {
      if (f.endsWith('.md')) files.set(f, readFileSync(join(playbooksDir, f), 'utf-8'));
    }
  }
  return files;
}

function makeMemoryDeps(proj: string) {
  return {
    store: new MarkdownMemoryStore(proj),
    log: new JsonlEventLog(eventsPath(proj)),
    clock: new SystemClock(),
    idGen: new HashIdGenerator(),
    lock: new FsMemoryLock(memoryDir(proj)),
  };
}

/** Legacy howto-note владельца (популяция 2.16.x — прецедент T6). */
function writeLegacyHowto(proj: string, id: string, owner: string): void {
  const abs = join(proj, '.wolf', 'memory', 'shared', 'notes', `${id}.md`);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(
    abs,
    `---\n${yaml
      .dump({
        id,
        title: `Legacy howto (${owner})`,
        status: 'active',
        review_state: 'accepted',
        confidence: 'medium',
        importance: 0.5,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        created_by: 'wolf-init',
        schema_version: 1,
        source: { kind: 'manual' },
        related: { files: [], docs: [], decisions: [] },
        tags: ['playbook'],
        superseded_by: null,
        type: 'note',
        facet: 'howto',
        owner_skill: owner,
      })
      .trimEnd()}\n---\n\nLegacy body ${owner}.\n`
  );
}

interface Fixture {
  pkgRoot: string;
  templatesRoot: string;
  oldRoot: string;
  map: UpdateMap;
}

let fx: Fixture;

beforeAll(() => {
  const pkgRoot = mkTmp('wolf-upgrade-pkg-');
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: NEW_SET }));
  writeTemplates(join(pkgRoot, 'templates', 'base'), NEW_TEMPLATES);
  writeFileSync(join(pkgRoot, 'update-map.json'), JSON.stringify(MINI_MAP));
  const oldRoot = mkTmp('wolf-upgrade-old-');
  writeTemplates(oldRoot, OLD_TEMPLATES);
  fx = { pkgRoot, templatesRoot: join(pkgRoot, 'templates', 'base'), oldRoot, map: loadUpdateMap(pkgRoot) };
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** Живой проект на 2.17.1 (прецедент T6 bootstrapProject): base-set отрендерен
 * старыми шаблонами, лица worker/mr-wolf посеяны, steward — legacy howto. */
async function bootstrapProject(parent: string, name: string): Promise<string> {
  const proj = join(parent, name);
  mkdirSync(proj, { recursive: true });
  await new OpencodeBaseSetRenderer(fx.oldRoot, { setVersion: OLD_SET }).renderBaseSet(proj, { models: 'omit' });
  await seedBasePlaybooks({ files: playbookFiles(join(fx.oldRoot, 'playbooks')), ...makeMemoryDeps(proj) });
  writeLegacyHowto(proj, 'mem_20260101_legacy_steward_ab12cd', 'steward');
  mkdirSync(join(proj, '.wolf'), { recursive: true });
  writeFileSync(join(proj, '.wolf', 'config.yaml'), 'schema_version: 2\n');
  return proj;
}

/** Linked git worktree (прецедент worktree-scope-isolation.test.ts): main с
 * commit + `git worktree add` — resolveMemoryRoot видит WT-ID. */
function makeWorktreeCopy(parent: string, name: string): string {
  const main = join(parent, `${name}-main`);
  const copy = join(parent, name);
  mkdirSync(main, { recursive: true });
  const git = (cmd: string): void => {
    execSync(cmd, { cwd: main, stdio: ['ignore', 'ignore', 'pipe'] });
  };
  git('git init -b main');
  git('git -c user.email=t@t -c user.name=t commit -m init --allow-empty');
  execSync(`git worktree add "${copy}" -b ${name}`, { cwd: main, stdio: ['ignore', 'ignore', 'pipe'] });
  return copy;
}

const entryOf = (path: string, pinned = false): RegisteredProject => ({
  path,
  schema_version: 2,
  initialized_at: '2026-01-01T00:00:00.000Z',
  ...(pinned ? { pinned: true } : {}),
});

function writeRegistry(configDir: string, projects: RegisteredProject[]): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'projects.yaml'), yaml.dump({ projects }, { sortKeys: false, lineWidth: 120 }));
}

/** deps прохода: реальные шаги (T6) + пер-project адаптеры, скан с инжектом
 * root (изоляция — никакой homedir), lock в изолированном каталоге. */
function parkDeps(
  configDir: string,
  lockDir: string,
  scanRoot: string,
  stepReports: ProjectReport[]
): UpgradeProjectsDeps {
  return {
    registry: new ProjectsRegistry(configDir),
    loadMap: () => fx.map,
    makeStepDeps: (root: string): ProjectStepDeps => ({
      renderer: new OpencodeBaseSetRenderer(fx.templatesRoot, { setVersion: NEW_SET }),
      files: playbookFiles(join(fx.templatesRoot, 'playbooks')),
      ...makeMemoryDeps(root),
    }),
    upgradeLock: new UpgradeLock(Date.now, lockDir),
    scan: (d) => scanUnregistered({ ...d, root: scanRoot }),
    runStep: async (deps, root, map, opts) => {
      const report = await runProjectStep(deps, root, map, opts);
      stepReports.push(report); // NFR-03: per-project wallMs в отчёте прогона
      return report;
    },
  };
}

const plain = (res: UpgradeRunResult): string => renderReport(res.report, { tty: false, colors: 'mono', width: 400 });
const count = (res: UpgradeRunResult, label: string): number | undefined =>
  res.counters.find((c) => c.label === label)?.count;

async function facesOf(proj: string, ownerSkill: string): Promise<FaceObject[]> {
  const store = new MarkdownMemoryStore(proj);
  return (await store.list({ type: 'face' })).filter((o) => (o as FaceObject).owner_skill === ownerSkill);
}

const expectUntouched = (diff: ParkSnapshotDiff): void => {
  expect(diff.addedFiles).toEqual([]);
  expect(diff.removedFiles).toEqual([]);
  expect(diff.changedFiles).toEqual([]);
  expect(diff.addedObjects).toEqual([]);
  expect(diff.removedObjects).toEqual([]);
  expect(diff.changedObjects).toEqual([]);
};

describe('runUpgradeProjects: фикстурный парк (T7)', () => {
  it('R01.1/R02.2/R02.5/R05.1/R06.2/R13.1 + дедуп + скан: подтверждённый проход, exit 2', async () => {
    const park = mkTmp('wolf-upgrade-park-');
    const clean = await bootstrapProject(park, 'p-clean');
    const mutated = await bootstrapProject(park, 'p-mutated');
    const mutatedTarget = join(mutated, '.opencode/agents/mr-wolf.md'); // ручная правка штампованного файла
    writeFileSync(mutatedTarget, `${readFileSync(mutatedTarget, 'utf-8')}\n<!-- local user edit -->\n`);
    const localEdit = readFileSync(mutatedTarget, 'utf-8');
    // несбрасываемое решение: безштампованный файл на месте цели (--yes его не берёт)
    const conflictTarget = join(mutated, '.opencode/skills/using-skills/SKILL.md');
    writeFileSync(conflictTarget, '# my own skill\n\nNo wolf stamp.\n');
    const pinned = await bootstrapProject(park, 'p-pinned');
    await bootstrapProject(park, 'p-unreg'); // живая память вне реестра (REQ-09)
    const wtCopy = makeWorktreeCopy(park, 'p-wt');
    const alias = join(park, 'p-clean-alias'); // дубликат realpath (симлинк)
    symlinkSync(clean, alias);
    const missing = join(park, 'p-gone');

    const configDir = mkTmp('wolf-upgrade-cfg-');
    const lockDir = mkTmp('wolf-upgrade-lockdir-');
    writeRegistry(configDir, [
      entryOf(clean),
      entryOf(mutated),
      entryOf(pinned, true),
      entryOf(wtCopy),
      entryOf(missing),
      entryOf(alias),
    ]);

    const stepReports: ProjectReport[] = [];
    const deps = parkDeps(configDir, lockDir, park, stepReports);
    const confirm = vi.fn(async () => true);
    const pinnedBefore = takeParkSnapshot(pinned);
    const wtBefore = takeParkSnapshot(wtCopy);

    const res = await runUpgradeProjects(deps, { yes: true, tty: true, confirm });

    expect(confirm).not.toHaveBeenCalled(); // R02.2: --yes — без вопросов
    expect(res.exitCode).toBe(2); // R06.2: 0 error + 1 «требует решения»
    const text = plain(res);
    expect(text).toContain('Done with attention');

    // R01.1: активные проекты обновлены по карте (штампы/файлы)
    expect(parseStamp(readFileSync(join(clean, '.opencode/agents/mr-wolf.md'), 'utf-8'))).toEqual({
      base: 'mr-wolf.md',
      set: NEW_SET,
    });
    expect(existsSync(join(clean, '.opencode/skills/gone-skill/SKILL.md'))).toBe(false); // removed-цель удалена
    expect(existsSync(join(clean, '.opencode/command/complain.md'))).toBe(true); // deprecated остаётся
    expect(text).toContain('p-clean — updated');
    expect(text).toContain('composition 2.17.1 → 2.19.0'); // справочный состав плана

    // P-mutated: --yes берёт mutated с бэкапом (§4.12, T10), конфликт остаётся решением
    expect(readFileSync(mutatedTarget, 'utf-8')).toBe(
      new OpencodeBaseSetRenderer(fx.templatesRoot, { setVersion: NEW_SET }).renderFreshFile(
        mutated,
        '.opencode/agents/mr-wolf.md'
      )
    );
    const takeLine = text.split('\n').find((l) => l.includes('took base for .opencode/agents/mr-wolf.md'))!;
    expect(takeLine).toBeDefined();
    const takeBackup = takeLine.match(/local saved: ([^)]+)\)/)![1]!;
    expect(readFileSync(join(mutated, takeBackup), 'utf-8')).toBe(localEdit); // правка не потеряна
    expect(text).toContain('p-mutated — needs decision');
    expect(text).toContain('1 conflict');
    // REQ-01 AC1: путь каждого needs-decision назван, счётчик verify сохранён (AC3);
    // 2.32.0: отдельная строка на код, маркер статуса у детали отсутствует
    expect(text).toContain('needs decision (conflict): .opencode/skills/using-skills/SKILL.md');
    expect(text.split('\n')).toContain('needs decision (conflict): .opencode/skills/using-skills/SKILL.md');
    expect(text).not.toContain('warn: needs decision');
    expect(text).toMatch(/verify: \d+\/\d+ ok · \d+ needs decision/);

    // R13.1: pinned показан со статусом, не изменён
    expect(text).toContain('[pinned] — skipped');
    expectUntouched(diffParkSnapshots(pinnedBefore, takeParkSnapshot(pinned)));

    // R02.5: worktree-скоп — статус, не изменён
    expect(text).toContain('[worktree] — skipped');
    expect(text).toContain('shared .wolf with the main checkout');
    expectUntouched(diffParkSnapshots(wtBefore, takeParkSnapshot(wtCopy)));

    // missing показан, проход продолжается; дубликат realpath свёрнут
    expect(text).toContain('[missing] — skipped');
    expect(text).toContain('duplicate registry entry collapsed');
    expect(stepReports.map((r) => r.name).sort()).toEqual(['p-clean', 'p-mutated']);

    // счётчики парка + досеяно лиц (R05.1/R11.6)
    expect(count(res, 'updated')).toBe(1);
    expect(count(res, 'needs decision')).toBe(1);
    expect(count(res, 'errors')).toBe(0);
    expect(count(res, 'pinned')).toBe(1);
    expect(count(res, 'worktree')).toBe(1);
    expect(count(res, 'missing')).toBe(1);
    expect(count(res, 'faces seeded')).toBe(4); // executor-lead + steward по двум активным
    expect(text).toContain('faces: executor-lead seeded');
    expect(text).toContain('steward legacy-absorbed');
    expect(await facesOf(clean, 'executor-lead')).toHaveLength(1);

    // REQ-09: скан после сводного отчёта нашёл p-unreg, exit не меняет
    expect(text).toContain('found 1 project with wolf memory outside the registry');
    expect(text).toContain('p-unreg');
    expect(text.indexOf('found 1 project')).toBeGreaterThan(text.indexOf('Done with attention'));

    // NFR-03: тайминги шагов зафиксированы; lock снят
    expect(stepReports.every((r) => r.wallMs > 0)).toBe(true);
    expect(existsSync(join(lockDir, 'wolf-upgrade.lock'))).toBe(false);

    // R13.3: снятие pinned (правка реестра) → перезапуск штатно обновляет;
    // p-clean после первого прохода — up-to-date (R05.1)
    writeRegistry(configDir, [
      entryOf(clean),
      entryOf(mutated),
      entryOf(pinned),
      entryOf(wtCopy),
      entryOf(missing),
      entryOf(alias),
    ]);
    const res2 = await runUpgradeProjects(deps, { yes: true });
    expect(res2.exitCode).toBe(2); // конфликт p-mutated всё ещё требует решения
    const text2 = plain(res2);
    expect(text2).toContain('p-pinned — updated');
    expect(text2).toContain('p-clean — up-to-date');
    expect(parseStamp(readFileSync(join(pinned, '.opencode/agents/mr-wolf.md'), 'utf-8'))).toEqual({
      base: 'mr-wolf.md',
      set: NEW_SET,
    });
    expect(count(res2, 'up-to-date')).toBe(1);
    expect(count(res2, 'updated')).toBe(1);
    expect(count(res2, 'faces seeded')).toBe(2); // посев только в свежепрошедшем p-pinned
  });

  it('R06.1: P-future-schema первым — error проекта, второй обновлён, exit 1', async () => {
    const park = mkTmp('wolf-upgrade-park-');
    const future = await bootstrapProject(park, 'p-future');
    writeFileSync(join(future, '.wolf', 'config.yaml'), 'schema_version: 99\n'); // схема из будущего
    const clean = await bootstrapProject(park, 'p-clean2');

    const configDir = mkTmp('wolf-upgrade-cfg-');
    const lockDir = mkTmp('wolf-upgrade-lockdir-');
    writeRegistry(configDir, [entryOf(future), entryOf(clean)]);

    const stepReports: ProjectReport[] = [];
    const res = await runUpgradeProjects(parkDeps(configDir, lockDir, park, stepReports), { yes: true });

    expect(res.exitCode).toBe(1);
    const text = plain(res);
    expect(text).toContain('p-future — error'); // ошибка первого проекта зафиксирована…
    expect(text).toContain('schema: refused');
    expect(text).toContain('p-clean2 — updated'); // …обход продолжен
    expect(text).toContain('Failed'); // финальная строка не говорит Done при ошибке
    expect(count(res, 'errors')).toBe(1);
    expect(count(res, 'updated')).toBe(1);
    expect(stepReports.map((r) => r.name)).toEqual(['p-future', 'p-clean2']);
  });

  it('гварды: битый-yaml реестр → exit 1, error-строка, проекты не тронуты', async () => {
    const park = mkTmp('wolf-upgrade-park-');
    await bootstrapProject(park, 'p-clean');
    const configDir = mkTmp('wolf-upgrade-cfg-');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'projects.yaml'), '{uncorrectable'); // прецедент T4

    const lockDir = mkTmp('wolf-upgrade-lockdir-');
    const stepReports: ProjectReport[] = [];
    const deps = parkDeps(configDir, lockDir, park, stepReports);
    const runStep = vi.fn(deps.runStep);
    const res = await runUpgradeProjects({ ...deps, runStep }, { yes: true });

    expect(res.exitCode).toBe(1);
    const text = plain(res);
    expect(text).toContain('failed to read the projects registry');
    expect(text).toContain('Failed');
    expect(runStep).not.toHaveBeenCalled(); // проекты не тронуты
  });

  it('R01.3 (T8): сбой npm-фазы (мок installLatest throw) → └ Failed + UserFacingError, spawn не было, слепок парка не тронут', async () => {
    const park = mkTmp('wolf-upgrade-park-');
    await bootstrapProject(park, 'p-clean');
    const before = takeParkSnapshot(park);

    const reExec = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await expect(
        runUpgradeWithProjects({
          currentVersion: OLD_SET,
          binaryPath: '/fake-prefix/bin/wolf',
          npmPrefix: '/fake-prefix',
          registryVersion: async () => NEW_SET,
          installLatest: async () => {
            throw new UserFacingError('npm install -g mister-wolf@latest failed (mock R01.3)');
          },
          reExec,
        })
      ).rejects.toThrow(UserFacingError);
      expect(log).toHaveBeenCalledWith('└ Failed'); // секция фазы 1 закрыта (REQ-01 AC3)
      expect(reExec).not.toHaveBeenCalled(); // spawn не выполнялся — projects не тронуты
      expectUntouched(diffParkSnapshots(before, takeParkSnapshot(park)));
    } finally {
      write.mockRestore();
      log.mockRestore();
    }
  });
});

/* ---------- парковый --resolve (T7, REQ-06/§4.18): без npm и re-exec ---------- */

/** deps `--resolve` на фикстурном парке: тот же реестр/карта/адаптеры, что у прохода. */
function resolveDeps(configDir: string, liveFaces?: UpgradeResolveDeps['liveFaces']): UpgradeResolveDeps {
  const renderer = new OpencodeBaseSetRenderer(fx.templatesRoot, { setVersion: NEW_SET });
  return {
    registry: new ProjectsRegistry(configDir),
    loadMap: () => fx.map,
    inspect: (root) => renderer.inspectBaseSet(root, { models: 'omit' }),
    liveFaces:
      liveFaces ??
      (async (root) => {
        const faces = await new MarkdownMemoryStore(root).list({ type: 'face' });
        return faces.map((o) => {
          const face = o as FaceObject;
          return {
            ownerSkill: face.owner_skill,
            version: face.version,
            body: face.body,
            initiator: face.initiator,
            status: face.status,
          };
        });
      }),
    faceTemplates: playbookFiles(join(fx.templatesRoot, 'playbooks')),
    renderer,
  };
}

describe('runUpgradeResolve парк (T7): нумерация реестра, keep не отменяется проходом', () => {
  it('R06-5/N02-2: --resolve 1=keep, затем полный проход — файл байт-в-байт, exit 0', async () => {
    const park = mkTmp('wolf-upgrade-park-resolve-');
    const clean = await bootstrapProject(park, 'p-clean');
    const mutated = await bootstrapProject(park, 'p-mutated');
    const target = join(mutated, '.opencode/agents/mr-wolf.md');
    writeFileSync(target, `${readFileSync(target, 'utf-8')}\n<!-- local user edit -->\n`);
    const accepted = readFileSync(target, 'utf-8');

    const configDir = mkTmp('wolf-upgrade-cfg-');
    writeRegistry(configDir, [entryOf(clean), entryOf(mutated)]);

    const res = await runUpgradeResolve(resolveDeps(configDir), {
      here: false,
      cwd: park,
      values: ['1=keep'],
    });
    expect(res.exitCode).toBe(0);
    expect(res.registry.targets).toEqual([]);
    const text = plain({ exitCode: res.exitCode, report: res.report, counters: [] });
    expect(text).toContain('resolved: 1 (keep: 1)');
    expect(text).toContain('keep p-mutated/.opencode/agents/mr-wolf.md');
    expect(text).toContain('no decisions — nothing needs a decision');
    expect(readFileSync(target, 'utf-8')).toBe(accepted);
    const entry = loadSyncState(mutated).files['.opencode/agents/mr-wolf.md'] as {
      hash: string;
      origin: string;
      base: string;
    };
    expect(entry.origin).toBe('keep');
    expect(entry.base).toBe(NEW_SET);

    // полный проход: keep держится (правило 6.5), файл не перезаписан, exit 0
    const stepReports: ProjectReport[] = [];
    const lockDir = mkTmp('wolf-upgrade-lockdir-');
    const pass = await runUpgradeProjects(parkDeps(configDir, lockDir, park, stepReports), { yes: true });
    expect(pass.exitCode).toBe(0);
    expect(readFileSync(target, 'utf-8')).toBe(accepted);
    expect(plain(pass)).toContain('p-mutated — updated');
    // свидетель остаётся keep: правка после прохода снова даёт решение
    expect((loadSyncState(mutated).files['.opencode/agents/mr-wolf.md'] as { origin: string }).origin).toBe('keep');
  });

  it('R06-2: --resolve 1=take в парке — бэкап, эталон, дайджест с путём бэкапа', async () => {
    const park = mkTmp('wolf-upgrade-park-resolve-');
    const proj = await bootstrapProject(park, 'p-take');
    const target = join(proj, '.opencode/agents/mr-wolf.md');
    writeFileSync(target, `${readFileSync(target, 'utf-8')}\n<!-- local user edit -->\n`);
    const local = readFileSync(target, 'utf-8');
    const configDir = mkTmp('wolf-upgrade-cfg-');
    writeRegistry(configDir, [entryOf(proj)]);

    const res = await runUpgradeResolve(resolveDeps(configDir), { here: false, cwd: park, values: ['1=take'] });

    expect(res.exitCode).toBe(0);
    expect(res.backups).toHaveLength(1);
    const backup = res.backups[0]!.backup;
    expect(backup).toMatch(/^\.wolf\/backup\/upgrade\/\d{4}-\d{2}-\d{2}\/\.opencode\/agents\/mr-wolf\.md$/);
    expect(readFileSync(join(proj, backup), 'utf-8')).toBe(local);
    const fresh = new OpencodeBaseSetRenderer(fx.templatesRoot, { setVersion: NEW_SET }).renderFreshFile(
      proj,
      '.opencode/agents/mr-wolf.md'
    );
    expect(readFileSync(target, 'utf-8')).toBe(fresh);
    expect(plain({ exitCode: res.exitCode, report: res.report, counters: [] })).toContain(`(local saved: ${backup})`);
  });

  it('R06-3/N01-3: неизвестная цель — exit 1 без записей; diverged держит exit 2 отдельной секцией', async () => {
    const park = mkTmp('wolf-upgrade-park-resolve-');
    const proj = await bootstrapProject(park, 'p-diverged');
    const target = join(proj, '.opencode/agents/mr-wolf.md');
    writeFileSync(target, `${readFileSync(target, 'utf-8')}\n<!-- local user edit -->\n`);
    const configDir = mkTmp('wolf-upgrade-cfg-');
    writeRegistry(configDir, [entryOf(proj)]);

    const unknown = await runUpgradeResolve(resolveDeps(configDir), { here: false, cwd: park, values: ['99=take'] });
    expect(unknown.exitCode).toBe(1);
    expect(plain({ exitCode: unknown.exitCode, report: unknown.report, counters: [] })).toContain('unknown target 99');

    // diverged подставляем через liveFaces (read-only зеркало предиката посева)
    const diverged = await runUpgradeResolve(
      resolveDeps(configDir, async () => [
        {
          ownerSkill: 'executor-lead',
          version: '1',
          body: 'Local steward-era body.\n',
          initiator: 'steward',
          status: 'active',
        },
      ]),
      { here: false, cwd: park, values: ['1=keep'] }
    );
    expect(diverged.exitCode).toBe(2);
    const text = plain({ exitCode: diverged.exitCode, report: diverged.report, counters: [] });
    expect(text).toContain('steward zone (not addressable by --resolve): 1');
    expect(text).toContain('faces/executor-lead.md  diverged  v1');
    expect(text).toContain('Done with attention');
    expect(diverged.registry.targets).toEqual([]); // адресуемое решение применено
    expect(diverged.registry.diverged).toHaveLength(1);
  });
});

/* ---------- парковый --review (T9, REQ-07): non-TTY рецепт без записей ---------- */

describe('runUpgradeReview парк (T9): non-TTY рецепт, exit 2, ни байта записей', () => {
  it('R07-2/N06-1: список по реестру с номером/путём/базой и готовой командой --resolve', async () => {
    const park = mkTmp('wolf-upgrade-park-review-');
    const clean = await bootstrapProject(park, 'p-clean');
    const mutated = await bootstrapProject(park, 'p-mutated');
    const target = join(mutated, '.opencode/agents/mr-wolf.md');
    writeFileSync(target, `${readFileSync(target, 'utf-8')}\n<!-- local user edit -->\n`);
    const configDir = mkTmp('wolf-upgrade-cfg-');
    writeRegistry(configDir, [entryOf(clean), entryOf(mutated)]);

    const out: string[] = [];
    const io = {
      tty: false,
      write: (text: string) => out.push(text),
      ask: async () => null,
    };
    const before = takeParkSnapshot(park);
    const res = await runUpgradeReview(resolveDeps(configDir), { here: false, cwd: park, io });

    expect(res.exitCode).toBe(2);
    expect(res.applied).toEqual([]);
    const text = renderReport(res.report, { tty: false, colors: 'mono', width: 400 });
    expect(text).toContain('review (non-interactive): 1 file needs a decision');
    expect(text).toMatch(/1\s+p-mutated\s+\.opencode\/agents\/mr-wolf\.md\s+mutated\s+base 2\.19\.0/);
    expect(text).toContain('wolf upgrade --resolve 1=take');
    expect(text).toContain('wolf upgrade --show 1');
    expect(out).toEqual([]); // non-TTY не пишет в stdout напрямую — только секция отчёта
    expect(takeParkSnapshot(park)).toEqual(before);

    // N06-1: повтор даёт тот же текст (детерминизм)
    const again = await runUpgradeReview(resolveDeps(configDir), { here: false, cwd: park, io });
    expect(renderReport(again.report, { tty: false, colors: 'mono', width: 400 })).toBe(text);
  });
});

/* ---------- --yes (T10, REQ-10, design §4.12): тихий take и дайджест бэкапов ---------- */

describe('runUpgradeProjects --yes (T10): take-on-mutated в проходе, protect не бэкапируется', () => {
  it('R10-1/R10-3: mutated взят с бэкапом, guard-цели молчат, exit 0', async () => {
    const park = mkTmp('wolf-upgrade-park-yes-');
    const mutated = await bootstrapProject(park, 'p-mutated');
    const target = join(mutated, '.opencode/agents/mr-wolf.md');
    writeFileSync(target, `${readFileSync(target, 'utf-8')}\n<!-- local user edit -->\n`);
    const local = readFileSync(target, 'utf-8');
    // защищённая вариация: deprecated-цель с ручным ключом (frontmatter добавлен)
    const protectedRel = '.opencode/command/complain.md';
    const protectedPath = join(mutated, protectedRel);
    writeFileSync(protectedPath, `---\nname: complain\n---\n${readFileSync(protectedPath, 'utf-8')}`);
    writeFileSync(protectedPath, insertProtect(readFileSync(protectedPath, 'utf-8'), 'true').content);
    const protectedContent = readFileSync(protectedPath, 'utf-8');

    const configDir = mkTmp('wolf-upgrade-cfg-');
    const lockDir = mkTmp('wolf-upgrade-lockdir-');
    writeRegistry(configDir, [entryOf(mutated)]);
    const stepReports: ProjectReport[] = [];
    const res = await runUpgradeProjects(parkDeps(configDir, lockDir, park, stepReports), { yes: true });

    expect(res.exitCode).toBe(0);
    const text = plain(res);
    expect(text).toContain('p-mutated — updated');
    const fresh = new OpencodeBaseSetRenderer(fx.templatesRoot, { setVersion: NEW_SET }).renderFreshFile(
      mutated,
      '.opencode/agents/mr-wolf.md'
    );
    expect(readFileSync(target, 'utf-8')).toBe(fresh);
    const line = text.split('\n').find((l) => l.includes('took base for .opencode/agents/mr-wolf.md'))!;
    expect(line).toBeDefined();
    const backup = line.match(/local saved: ([^)]+)\)/)![1]!;
    expect(readFileSync(join(mutated, backup), 'utf-8')).toBe(local);
    // protect не бэкапируется и не переписывается (REQ-10 AC3)
    expect(readFileSync(protectedPath, 'utf-8')).toBe(protectedContent);
    expect(text).not.toContain(`(local saved: ${protectedRel}`);
    expect(parseProtect(protectedContent).held).toBe(true);
    // свидетели взятых файлов — render (§4.12 порядок бэкап → эталон → свидетель)
    expect((loadSyncState(mutated).files['.opencode/agents/mr-wolf.md'] as { origin: string }).origin).toBe('render');
  });
});

/* ---------- --json (T11, REQ-11, design §4.13): документ парка ---------- */

describe('--json парк (T11): wolf.upgrade/1, паритет с текстом, детерминизм', () => {
  it('R11-1/R11-2/R11-3/R11-6: один документ, n = текст review, exit = процесс, два прогона идентичны', async () => {
    const park = mkTmp('wolf-upgrade-park-json-');
    const clean = await bootstrapProject(park, 'p-clean');
    const mutated = await bootstrapProject(park, 'p-mutated');
    const target = join(mutated, '.opencode/agents/mr-wolf.md');
    writeFileSync(target, `${readFileSync(target, 'utf-8')}\n<!-- local user edit -->\n`);
    const configDir = mkTmp('wolf-upgrade-cfg-');
    writeRegistry(configDir, [entryOf(clean), entryOf(mutated)]);

    // номера текстового non-TTY списка (§4.9) — второй реализации нумерации нет
    const review = await runUpgradeReview(resolveDeps(configDir), {
      here: false,
      cwd: park,
      io: { tty: false, write: () => {}, ask: async () => null },
    });
    const reviewText = renderReport(review.report, { tty: false, colors: 'mono', width: 400 });
    const textNumbers = [...reviewText.matchAll(/^[-*]\s+(\d+)\s+\S+\s+\.opencode/gm)].map((m) => Number(m[1]));

    const run = async (yes: boolean): Promise<{ doc: Record<string, unknown>; exit: number; stdout: string }> => {
      const chunks: string[] = [];
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
        chunks.push(String(c));
        return true;
      }) as typeof process.stdout.write);
      const prevExit = process.exitCode;
      try {
        await upgradeProjectsAction(
          yes,
          parkDeps(configDir, mkTmp('wolf-upgrade-lockdir-'), park, []),
          { tty: false, env: { tty: false, colors: 'mono', width: 400 }, write: () => {}, ask: async () => false },
          true
        );
        const exit = process.exitCode as number;
        process.exitCode = prevExit;
        return { doc: JSON.parse(chunks.join('')) as Record<string, unknown>, exit, stdout: chunks.join('') };
      } finally {
        writeSpy.mockRestore();
      }
    };

    const cancelled = await run(false);
    expect(cancelled.doc['schema']).toBe('wolf.upgrade/1');
    expect(cancelled.doc['mode']).toBe('pass');
    expect(cancelled.doc['exit']).toBe(1); // 4.1.3: non-TTY без --yes — отказ, не тихий успех
    expect(cancelled.exit).toBe(1);
    expect(cancelled.stdout.trim().split('\n')).toHaveLength(1); // единственный документ
    const decisions = cancelled.doc['decisions'] as Array<{ n: number; project: string; path: string; code: string }>;
    expect(decisions.map((d) => d.n)).toEqual(textNumbers);
    expect(decisions).toContainEqual({
      n: 1,
      project: 'p-mutated',
      path: '.opencode/agents/mr-wolf.md',
      code: 'mutated',
    });
    // отменённый проход: только статусы плана, файлов не трогаем
    expect((cancelled.doc['projects'] as Array<{ status: string }>).map((p) => p.status)).toEqual([
      'skipped',
      'skipped',
    ]);

    const again = await run(false);
    expect(again.stdout).toBe(cancelled.stdout); // NFR-06: байт-идентичный повтор

    const executed = await run(true);
    expect(executed.doc['exit']).toBe(0);
    expect(executed.exit).toBe(0);
    const projects = executed.doc['projects'] as Array<{
      name: string;
      status: string;
      files: Array<{ path: string; code: string; inMap: boolean }>;
      backups: Array<{ file: string; backup: string }>;
    }>;
    const pMutated = projects.find((p) => p.name === 'p-mutated')!;
    expect(pMutated.status).toBe('updated');
    expect(pMutated.files).toContainEqual({
      path: '.opencode/agents/mr-wolf.md',
      code: 'updated',
      inMap: true,
    });
    expect(pMutated.backups.some((b) => b.file === '.opencode/agents/mr-wolf.md')).toBe(true);
    expect(executed.doc['decisions']).toEqual([]); // после take решений нет
  });
});
