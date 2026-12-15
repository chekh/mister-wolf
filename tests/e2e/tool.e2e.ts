import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

// Tests call the CLI synchronously; yielding between tests lets the vitest worker
// process parent RPC replies on slow machines instead of hitting the 60s timeout.
beforeEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
});

function findMemoryFilesWithId(dir: string, id: string): string[] {
  const root = join(dir, '.wolf', 'memory');
  const out: string[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const full = join(entry.parentPath, entry.name);
    if (readFileSync(full, 'utf-8').includes(`id: ${id}`)) out.push(full);
  }
  return out;
}

describe('wolf tool (C2 librarian v1)', () => {
  let cwd: string;
  let toolId: string;

  beforeAll(() => {
    ensureBuilt();
    cwd = tmpProject();
    expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], cwd).status).toBe(0);
    writeFileSync(join(cwd, 'extract-todos.ts'), 'export function run(){}\n', 'utf-8');
  });

  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  it('register: активная карточка с контрактом; ссылка на исходник без копии', () => {
    const r = runCli(
      [
        'tool',
        'register',
        'extract-todos.ts',
        '--name',
        'extract-todos',
        '--language',
        'typescript',
        '--contract-in',
        'путь к файлу .ts',
        '--contract-out',
        'список TODO строкой',
      ],
      cwd
    );
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('Registered tool extract-todos');
    expect(r.stdout).toContain('Script: extract-todos.ts');
    // Регистрация хранит ссылку на исходник в проекте: копии в .wolf/tools не появляется.
    expect(existsSync(join(cwd, '.wolf', 'tools', 'extract-todos.ts'))).toBe(false);
    expect(readFileSync(join(cwd, 'extract-todos.ts'), 'utf-8')).toBe('export function run(){}\n');

    toolId = r.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';
    expect(toolId).toMatch(/^mem_/);

    const got = runCli(['get', toolId], cwd);
    expect(got.status).toBe(0);
    expect(got.stdout).toContain('"type": "tool"');
    expect(got.stdout).toContain('"status": "active"');
    expect(got.stdout).toContain('"usage_count": 0');
  });

  it('повторный register того же name — коллизия имени (exit 1, даже с --force)', () => {
    const r = runCli(
      ['tool', 'register', 'extract-todos.ts', '--name', 'extract-todos', '--language', 'typescript'],
      cwd
    );
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toMatch(/^Error: .*already taken/);

    const forced = runCli(
      ['tool', 'register', 'extract-todos.ts', '--name', 'extract-todos', '--language', 'typescript', '--force'],
      cwd
    );
    expect(forced.status).toBe(1);
    expect(forced.stderr.trim()).toMatch(/^Error: .*already taken/);
  });

  it('register похожего по контракту под другим именем — подсказка «похожие»; --force обходит', () => {
    const r = runCli(
      [
        'tool',
        'register',
        'extract-todos.ts',
        '--name',
        'todo-harvester',
        '--language',
        'typescript',
        '--contract-out',
        'список TODO строкой',
      ],
      cwd
    );
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toMatch(/^Error: Similar tools found/);
    expect(r.stderr).toContain('extract-todos');
  });

  it('list показывает name, status, назначение и признак дрейфа', () => {
    const r = runCli(['tool', 'list'], cwd);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('name');
    expect(r.stdout).toContain('usage_count');
    expect(r.stdout).toContain('last_used_at');
    expect(r.stdout).toContain('source_changed');
    expect(r.stdout).toContain('extract-todos');
    expect(r.stdout).toContain('active');
    expect(r.stdout).toContain('список TODO строкой');
  });

  it('use ×2 → get показывает usage_count 2', () => {
    expect(runCli(['tool', 'use', 'extract-todos'], cwd).status).toBe(0);
    expect(runCli(['tool', 'use', toolId], cwd).status).toBe(0);

    const got = runCli(['get', toolId], cwd);
    expect(got.status).toBe(0);
    expect(got.stdout).toContain('"usage_count": 2');
    expect(got.stdout).toMatch(/"last_used_at": "\d{4}-\d{2}-\d{2}T/);
  });

  it('expose: SKILL.md с маркером; повторный expose идемпотентен', () => {
    const r = runCli(['tool', 'expose', 'extract-todos'], cwd);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(join('.opencode', 'skills', 'extract-todos', 'SKILL.md'));

    const skillPath = join(cwd, '.opencode', 'skills', 'extract-todos', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(true);
    const before = readFileSync(skillPath, 'utf-8');
    expect(before).toContain(`generated from tool:${toolId}`);
    expect(before).toContain('список TODO строкой');
    expect(before).toContain('extract-todos.ts');

    const again = runCli(['tool', 'expose', 'extract-todos'], cwd);
    expect(again.status).toBe(0);
    expect(readFileSync(skillPath, 'utf-8')).toBe(before);
  });

  it('register --update синхронизирует exposed SKILL.md; инструкция: expose ДО запуска, use ПОСЛЕ', () => {
    // 2.25.1 defect 1: шаги эксперта — register v1 → expose → register --update v2.
    writeFileSync(join(cwd, 'extract-todos-v2.ts'), 'export function run(){/*v2*/}\n', 'utf-8');
    const upd = runCli(
      [
        'tool',
        'register',
        'extract-todos-v2.ts',
        '--name',
        'extract-todos',
        '--language',
        'typescript',
        '--update',
        'extract-todos',
      ],
      cwd
    );
    expect(upd.status).toBe(0);
    expect(upd.stdout).toContain('Exposed skill refreshed:');

    // (б) дефекта: use инкрементит карточку — она уже указывает на v2, exit 0 корректен.
    const used = runCli(['tool', 'use', 'extract-todos'], cwd);
    expect(used.status).toBe(0);

    const skill = readFileSync(join(cwd, '.opencode', 'skills', 'extract-todos', 'SKILL.md'), 'utf-8');
    // (а) дефекта: карточка и exposed SKILL.md не должны расходиться.
    expect(skill).toContain('extract-todos-v2.ts');
    expect(skill).toContain(`generated from tool:${toolId}`);
    // Инструкция (defect 2): проверка источника ДО запуска, учёт использования ПОСЛЕ.
    expect(skill).toContain('wolf tool expose extract-todos');
    expect(skill).toContain('wolf tool use extract-todos');
    expect(skill.indexOf('wolf tool expose')).toBeLessThan(skill.indexOf('Run the script'));
    expect(skill.indexOf('wolf tool use')).toBeGreaterThan(skill.indexOf('Run the script'));
  });

  it('deprecate --reason → статус deprecated, list --status deprecated содержит name', () => {
    const r = runCli(['tool', 'deprecate', 'extract-todos', '--reason', 'устарел'], cwd);
    expect(r.status).toBe(0);

    const got = runCli(['get', toolId], cwd);
    expect(got.status).toBe(0);
    expect(got.stdout).toContain('"status": "deprecated"');
    expect(got.stdout).toContain('"deprecation_reason": "устарел"');

    const listed = runCli(['tool', 'list', '--status', 'deprecated'], cwd);
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain('extract-todos');
  });

  it('revive → статус active', () => {
    const r = runCli(['tool', 'revive', 'extract-todos'], cwd);
    expect(r.status).toBe(0);

    const got = runCli(['get', toolId], cwd);
    expect(got.status).toBe(0);
    expect(got.stdout).toContain('"status": "active"');
  });
});

describe('wolf tool find/list/register flags (4.1.0)', () => {
  let cwd: string;
  let parseId: string;

  beforeAll(() => {
    ensureBuilt();
    cwd = tmpProject();
    expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], cwd).status).toBe(0);
    mkdirSync(join(cwd, 'scripts'), { recursive: true });
    writeFileSync(join(cwd, 'scripts', 'betaentrypoint.py'), 'print("parse")\n', 'utf-8');
    writeFileSync(join(cwd, 'extract-todos.ts'), 'export function run(){}\n', 'utf-8');

    const r = runCli(
      [
        'tool',
        'register',
        'scripts/betaentrypoint.py',
        '--name',
        'parse-report',
        '--language',
        'python',
        '--contract-in',
        'alphacontract input path',
        '--contract-out',
        'parse MT5 backtest report',
        '--contract-env',
        'python3',
        '--tags',
        'MT5, report',
        '--run-command',
        'touch should-not-exist',
        '--cwd',
        'scripts',
      ],
      cwd
    );
    expect(r.status).toBe(0);
    parseId = r.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';
    expect(parseId).toMatch(/^mem_/);
  });

  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  it('register сохраняет tags/run_command/cwd/контракты; add — синоним, cwd . → "."', () => {
    const got = runCli(['get', parseId], cwd);
    expect(got.status).toBe(0);
    expect(got.stdout).toContain('"status": "active"');
    expect(got.stdout).toContain('"tags": [');
    expect(got.stdout).toContain('"mt5"');
    expect(got.stdout).toContain('"report"');
    expect(got.stdout).toContain('"run_command": "touch should-not-exist"');
    expect(got.stdout).toContain('"cwd": "scripts"');
    expect(got.stdout).toContain('"contract_input": "alphacontract input path"');

    const add = runCli(
      [
        'tool',
        'add',
        'extract-todos.ts',
        '--name',
        'todo-add',
        '--language',
        'typescript',
        '--cwd',
        '.',
        '--tags',
        'root',
        '--force',
      ],
      cwd
    );
    expect(add.status).toBe(0);
    const addId = add.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';
    const gotAdd = runCli(['get', addId], cwd);
    expect(gotAdd.stdout).toContain('"cwd": "."');
    expect(gotAdd.stdout).toContain('"status": "active"');
  });

  it('find находит по контракту/пути, печатает формат и не исполняет run_command', () => {
    const byContract = runCli(['tool', 'find', 'alphacontract'], cwd);
    expect(byContract.status).toBe(0);
    expect(byContract.stdout).toContain(`Tool: parse-report (${parseId}) [active] usage=0 last_used=—`);
    expect(byContract.stdout).toContain('Purpose: parse MT5 backtest report');
    expect(byContract.stdout).toContain(
      'Contract: in=alphacontract input path | out=parse MT5 backtest report | env=python3'
    );
    expect(byContract.stdout).toContain('Run: touch should-not-exist  (cwd: scripts)');
    expect(byContract.stdout).toContain('Script: scripts/betaentrypoint.py');
    expect(byContract.stdout).toContain('Tags: mt5, report');
    expect(byContract.stdout).toContain('Reviews: notes=0 (pitfall=0) complaints=0/0');
    expect(byContract.stdout).toContain('Warnings:');
    expect(byContract.stdout).not.toContain('Wiki:');

    const byPath = runCli(['tool', 'find', 'betaentrypoint'], cwd);
    expect(byPath.status).toBe(0);
    expect(byPath.stdout).toContain('Tool: parse-report');

    const searched = runCli(['search', 'alphacontract'], cwd);
    expect(searched.status).toBe(0);
    expect(searched.stdout).toContain(parseId);
    expect(existsSync(join(cwd, 'should-not-exist'))).toBe(false);
  });

  it('find: без run_command — Run: (not set) + script_path + project root; purpose из body', () => {
    const add = runCli(
      [
        'tool',
        'add',
        'extract-todos.ts',
        '--name',
        'bare-tool',
        '--language',
        'typescript',
        '--notes',
        'bare first line purpose\nsecond line',
        '--force',
      ],
      cwd
    );
    expect(add.status).toBe(0);
    const found = runCli(['tool', 'find', 'bare'], cwd);
    expect(found.status).toBe(0);
    expect(found.stdout).toContain('Purpose: bare first line purpose');
    expect(found.stdout).toContain('Run: (not set) — script: extract-todos.ts  (cwd: project root)');
    expect(found.stdout).toContain('Tags: —');
    expect(found.stdout).toContain('Script: extract-todos.ts');
  });

  it('find: пустой/пробельный запрос exit 1; без совпадений exit 0 и No tools found', () => {
    const empty = runCli(['tool', 'find', '   '], cwd);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('must not be empty');
    const missing = runCli(['tool', 'find'], cwd);
    expect(missing.status).toBe(1);

    const none = runCli(['tool', 'find', 'zzz-no-such-word'], cwd);
    expect(none.status).toBe(0);
    expect(none.stdout).toContain('No tools found');
  });

  it('find: --tag фильтрует (нормализация тега), неизвестный тег — пусто', () => {
    const tagged = runCli(['tool', 'find', 'MT5', '--tag', 'MT5'], cwd);
    expect(tagged.status).toBe(0);
    expect(tagged.stdout).toContain('Tool: parse-report');
    expect(tagged.stdout).not.toContain('Tool: todo-add');

    const empty = runCli(['tool', 'find', 'MT5', '--tag', 'none'], cwd);
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain('No tools found');
  });

  it('find: лимит 5 по умолчанию и --limit 2', () => {
    for (let i = 0; i < 6; i++) {
      const r = runCli(
        [
          'tool',
          'register',
          'scripts/betaentrypoint.py',
          '--name',
          `bulk-${i}`,
          '--language',
          'python',
          '--contract-out',
          `sharedmatch parse MT5 backtest report ${i}`,
          '--force',
        ],
        cwd
      );
      expect(r.status).toBe(0);
    }
    const all = runCli(['tool', 'find', 'sharedmatch'], cwd);
    expect(all.status).toBe(0);
    expect((all.stdout.match(/^Tool: /gm) ?? []).length).toBe(5);
    const limited = runCli(['tool', 'find', 'sharedmatch', '--limit', '2'], cwd);
    expect(limited.status).toBe(0);
    expect((limited.stdout.match(/^Tool: /gm) ?? []).length).toBe(2);
  });

  it('list: --tag, назначение и прежние колонки', () => {
    const listed = runCli(['tool', 'list', '--tag', 'mt5'], cwd);
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain('parse-report');
    expect(listed.stdout).toContain('parse MT5 backtest report');
    expect(listed.stdout).not.toContain('bulk-0');
    expect(listed.stdout).not.toContain('todo-add');
  });

  it('дрейф: find/list предупреждают, use/expose отказывают с --update, update снимает', () => {
    expect(runCli(['tool', 'use', 'parse-report'], cwd).status).toBe(0);
    writeFileSync(join(cwd, 'scripts', 'betaentrypoint.py'), 'print("changed")\n', 'utf-8');

    const found = runCli(['tool', 'find', 'alphacontract'], cwd);
    expect(found.status).toBe(0);
    expect(found.stdout).toContain('[active]');
    expect(found.stdout).toContain('source_changed');

    const listed = runCli(['tool', 'list', '--tag', 'mt5'], cwd);
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain('source_changed');

    const used = runCli(['tool', 'use', 'parse-report'], cwd);
    expect(used.status).toBe(1);
    expect(used.stderr).toContain('wolf tool register --update parse-report');
    const exposed = runCli(['tool', 'expose', 'parse-report'], cwd);
    expect(exposed.status).toBe(1);
    expect(exposed.stderr).toContain('wolf tool register --update parse-report');

    const upd = runCli(
      [
        'tool',
        'register',
        'scripts/betaentrypoint.py',
        '--name',
        'parse-report',
        '--language',
        'python',
        '--tags',
        'mt5, report, updated',
        '--run-command',
        'python scripts/betaentrypoint.py',
        '--cwd',
        'scripts',
        '--update',
        'parse-report',
      ],
      cwd
    );
    expect(upd.status).toBe(0);
    const clean = runCli(['tool', 'find', 'alphacontract'], cwd);
    expect(clean.status).toBe(0);
    expect(clean.stdout).not.toContain('source_changed');
    expect(clean.stdout).toContain(`Tool: parse-report (${parseId})`);
    expect(clean.stdout).toContain('Tags: mt5, report, updated');
    expect(clean.stdout).toContain('Run: python scripts/betaentrypoint.py  (cwd: scripts)');
    expect(clean.stdout).toContain('Contract: in=alphacontract input path');

    const got = runCli(['get', parseId], cwd);
    expect(got.stdout).toContain('"usage_count": 1');
    expect(runCli(['tool', 'expose', 'parse-report'], cwd).status).toBe(0);
  });

  it('отзывы/жалобы: negative_review, complaint_open, поиск по тексту, статус не меняется', () => {
    const pitfall = runCli(
      [
        'add',
        '--type',
        'note',
        '--facet',
        'pitfall',
        '--title',
        'Pitfall review',
        '--body',
        'thread-safety-marker found',
        '--set',
        `related.decisions=${parseId}`,
      ],
      cwd
    );
    expect(pitfall.status).toBe(0);
    const howto = runCli(
      [
        'add',
        '--type',
        'note',
        '--facet',
        'howto',
        '--title',
        'Howto review',
        '--body',
        `see [parse-report](${parseId}) howto-marker`,
      ],
      cwd
    );
    expect(howto.status).toBe(0);

    const byReview = runCli(['tool', 'find', 'thread-safety-marker'], cwd);
    expect(byReview.status).toBe(0);
    expect(byReview.stdout).toContain('Tool: parse-report');
    expect(byReview.stdout).toContain('Reviews: notes=2 (pitfall=1) complaints=0/0 [latest:');
    expect(byReview.stdout).toContain('negative_review');

    const complaint = runCli(
      [
        'complain',
        '--about',
        parseId,
        '--rule',
        'tool discipline',
        '--evidence',
        'unique-complaint-marker broken',
        '--proposal',
        'update card',
      ],
      cwd
    );
    expect(complaint.status).toBe(0);
    const byComplaint = runCli(['tool', 'find', 'unique-complaint-marker'], cwd);
    expect(byComplaint.status).toBe(0);
    expect(byComplaint.stdout).toContain('Tool: parse-report');
    expect(byComplaint.stdout).toContain('complaints=1/1');
    expect(byComplaint.stdout).toContain('complaint_open');
    const got = runCli(['get', parseId], cwd);
    expect(got.stdout).toContain('"status": "active"');
  });

  it('deprecated скрыт по умолчанию; --include-deprecated показывает причину; revive возвращает', () => {
    const reg = runCli(
      [
        'tool',
        'register',
        'scripts/betaentrypoint.py',
        '--name',
        'old-tool',
        '--language',
        'python',
        '--contract-out',
        'oldmarker capability',
        '--force',
      ],
      cwd
    );
    expect(reg.status).toBe(0);
    const oldId = reg.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';

    const emptyReason = runCli(['tool', 'deprecate', 'old-tool', '--reason', '   '], cwd);
    expect(emptyReason.status).toBe(1);
    expect(runCli(['get', oldId], cwd).stdout).toContain('"status": "active"');

    const dep = runCli(['tool', 'deprecate', 'old-tool', '--reason', 'сломан парсер uniqueoldreason'], cwd);
    expect(dep.status).toBe(0);
    const hidden = runCli(['tool', 'find', 'oldmarker'], cwd);
    expect(hidden.status).toBe(0);
    expect(hidden.stdout).toContain('No tools found');

    const included = runCli(['tool', 'find', 'oldmarker', '--include-deprecated'], cwd);
    expect(included.status).toBe(0);
    expect(included.stdout).toContain('Tool: old-tool');
    expect(included.stdout).toContain('[deprecated]');
    expect(included.stdout).toContain('deprecated:сломан парсер uniqueoldreason');

    const byStatus = runCli(['tool', 'find', 'uniqueoldreason', '--status', 'deprecated'], cwd);
    expect(byStatus.status).toBe(0);
    expect(byStatus.stdout).toContain('Tool: old-tool');
    const searched = runCli(['search', 'uniqueoldreason'], cwd);
    expect(searched.status).toBe(0);
    expect(searched.stdout).toContain(oldId);

    const revived = runCli(['tool', 'revive', 'old-tool'], cwd);
    expect(revived.status).toBe(0);
    const visible = runCli(['tool', 'find', 'oldmarker'], cwd);
    expect(visible.status).toBe(0);
    expect(visible.stdout).toContain('Tool: old-tool');
    expect(visible.stdout).not.toContain('deprecated:');
  });

  it('CLI отклоняет невалидные cwd/пути/секреты без эха и не создаёт карточку', () => {
    const cases: Array<{ args: string[]; expectText: string; secret?: string }> = [
      {
        args: ['tool', 'register', 'extract-todos.ts', '--name', 'bad-cwd', '--language', 'ts', '--cwd', '../outside'],
        expectText: 'inside the project',
      },
      {
        args: [
          'tool',
          'register',
          'extract-todos.ts',
          '--name',
          'bad-cwd2',
          '--language',
          'ts',
          '--cwd',
          'scripts/betaentrypoint.py',
        ],
        expectText: 'not a directory',
      },
      {
        args: [
          'tool',
          'register',
          'extract-todos.ts',
          '--name',
          'bad-cwd3',
          '--language',
          'ts',
          '--cwd',
          'missing-dir',
        ],
        expectText: 'not found',
      },
      {
        args: ['tool', 'register', '../outside.ts', '--name', 'bad-path', '--language', 'ts'],
        expectText: 'inside the project',
      },
      {
        args: [
          'tool',
          'register',
          'extract-todos.ts',
          '--name',
          'bad-secret',
          '--language',
          'ts',
          '--run-command',
          'Authorization: Bearer abcdefgh12345678',
        ],
        expectText: 'secret-like',
        secret: 'abcdefgh12345678',
      },
      {
        args: [
          'tool',
          'register',
          'extract-todos.ts',
          '--name',
          'bad-secret2',
          '--language',
          'ts',
          '--contract-in',
          'password=hunter2secret',
        ],
        expectText: 'secret-like',
        secret: 'hunter2secret',
      },
    ];
    for (const c of cases) {
      const r = runCli(c.args, cwd);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(c.expectText);
      if (c.secret) expect(r.stderr).not.toContain(c.secret);
    }
    const listed = runCli(['tool', 'list'], cwd);
    expect(listed.stdout).not.toContain('bad-cwd');
    expect(listed.stdout).not.toContain('bad-secret');
    expect(listed.stdout).not.toContain('bad-path');
  });

  it('legacy candidate: читается и находится с legacy_candidate; --update не сбрасывает статус', () => {
    const reg = runCli(
      [
        'tool',
        'register',
        'scripts/betaentrypoint.py',
        '--name',
        'legacy-card',
        '--language',
        'python',
        '--contract-out',
        'legacyword marker',
        '--force',
      ],
      cwd
    );
    expect(reg.status).toBe(0);
    const legacyId = reg.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';
    const files = findMemoryFilesWithId(cwd, legacyId);
    expect(files.length).toBeGreaterThan(0);
    const file = files[0]!;
    const text = readFileSync(file, 'utf-8');
    expect(text).toContain('status: active');
    writeFileSync(file, text.replace('status: active', 'status: candidate'), 'utf-8');
    expect(runCli(['rebuild-index'], cwd).status).toBe(0);

    const found = runCli(['tool', 'find', 'legacyword'], cwd);
    expect(found.status).toBe(0);
    expect(found.stdout).toContain('Tool: legacy-card');
    expect(found.stdout).toContain('[candidate]');
    expect(found.stdout).toContain('legacy_candidate');
    expect(runCli(['search', 'legacyword'], cwd).stdout).toContain(legacyId);

    const upd = runCli(
      [
        'tool',
        'register',
        'scripts/betaentrypoint.py',
        '--name',
        'legacy-card',
        '--language',
        'python',
        '--update',
        'legacy-card',
      ],
      cwd
    );
    expect(upd.status).toBe(0);
    expect(runCli(['get', legacyId], cwd).stdout).toContain('"status": "candidate"');
  });

  it('NFR-03: find/list/get/use не исполняют run_command', () => {
    expect(runCli(['tool', 'find', 'alphacontract'], cwd).status).toBe(0);
    expect(runCli(['tool', 'list'], cwd).status).toBe(0);
    expect(runCli(['get', parseId], cwd).status).toBe(0);
    expect(runCli(['tool', 'use', 'parse-report'], cwd).status).toBe(0);
    expect(existsSync(join(cwd, 'should-not-exist'))).toBe(false);
  });
});

describe('wolf tool legacy/rebuild/Wiki (4.1.0 T5, NFR-01/REQ-05/REQ-08)', () => {
  const dirs: string[] = [];

  function projectWithScript(scriptName: string): { dir: string; scriptPath: string } {
    const dir = tmpProject();
    dirs.push(dir);
    expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], dir).status).toBe(0);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    const scriptPath = `scripts/${scriptName}`;
    writeFileSync(join(dir, scriptPath), `print("${scriptName}")\n`, 'utf-8');
    return { dir, scriptPath };
  }

  function register(dir: string, scriptPath: string, name: string, contractOut: string, extra: string[] = []): string {
    const r = runCli(
      [
        'tool',
        'register',
        scriptPath,
        '--name',
        name,
        '--language',
        'python',
        '--contract-out',
        contractOut,
        '--force',
        ...extra,
      ],
      dir
    );
    expect(r.status, r.stderr).toBe(0);
    const id = r.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';
    expect(id).toMatch(/^mem_/);
    return id;
  }

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('legacy candidate: старые колонки работают до rebuild, контракт/tool_meta — после rebuild-index', () => {
    const { dir, scriptPath } = projectWithScript('legacy.py');
    const reg = runCli(
      [
        'tool',
        'register',
        scriptPath,
        '--name',
        'legacy-contract',
        '--language',
        'python',
        '--contract-in',
        'legacycontractword input',
        '--contract-out',
        'legacyoutword report',
        '--notes',
        'legacybodyword purpose',
        '--tags',
        'legacytag',
        '--force',
      ],
      dir
    );
    expect(reg.status, reg.stderr).toBe(0);
    const id = reg.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '';

    // 4.0.2 legacy candidate + старая проекция индекса (NULL tool_meta, пустой tool_fields).
    const files = findMemoryFilesWithId(dir, id);
    expect(files.length).toBeGreaterThan(0);
    const file = files[0]!;
    writeFileSync(file, readFileSync(file, 'utf-8').replace('status: active', 'status: candidate'), 'utf-8');
    const db = new DatabaseSync(join(dir, '.wolf', 'cache', 'index.sqlite'));
    try {
      db.prepare('UPDATE memory_meta SET status = ?, tool_meta = NULL WHERE memory_id = ?').run('candidate', id);
      db.prepare("UPDATE memory_search SET status = ?, tool_fields = '' WHERE memory_id = ?").run('candidate', id);
    } finally {
      db.close();
    }

    const getBefore = runCli(['get', id], dir);
    expect(getBefore.status).toBe(0);
    expect(getBefore.stdout).toContain('"status": "candidate"');

    const oldColumns = runCli(['tool', 'find', 'legacybodyword'], dir);
    expect(oldColumns.status).toBe(0);
    expect(oldColumns.stdout).toContain('Tool: legacy-contract');
    expect(oldColumns.stdout).toContain('[candidate]');
    expect(oldColumns.stdout).toContain('legacy_candidate');
    expect(oldColumns.stdout).toContain('Contract: in=legacycontractword input');
    expect(oldColumns.stdout).toContain('Script: scripts/legacy.py');
    expect(runCli(['search', 'legacybodyword'], dir).stdout).toContain(id);
    // Ограничение до пересборки: поле контракта в индексе ещё не заполнено.
    expect(runCli(['tool', 'find', 'legacycontractword'], dir).stdout).toContain('No tools found');
    expect(runCli(['search', 'legacycontractword'], dir).stdout).not.toContain(id);

    expect(runCli(['rebuild-index'], dir).status).toBe(0);

    const byContract = runCli(['tool', 'find', 'legacycontractword'], dir);
    expect(byContract.status).toBe(0);
    expect(byContract.stdout).toContain('Tool: legacy-contract');
    expect(byContract.stdout).toContain('[candidate]');
    expect(byContract.stdout).toContain('legacy_candidate');
    expect(byContract.stdout).toContain('Run: (not set) — script: scripts/legacy.py');
    expect(runCli(['search', 'legacycontractword'], dir).stdout).toContain(id);
    expect(runCli(['get', id], dir).stdout).toContain('"status": "candidate"');
  });

  it('legacy complaint без ребра: не видна до rebuild, после rebuild-index учитывается и находится', () => {
    const { dir, scriptPath } = projectWithScript('complained.py');
    const id = register(dir, scriptPath, 'legacy-complained', 'complaintcardword');

    const complaint = runCli(
      [
        'complain',
        '--about',
        id,
        '--rule',
        'tool discipline',
        '--evidence',
        'legacycomplaintmarker broken',
        '--proposal',
        'update card',
      ],
      dir
    );
    expect(complaint.status, complaint.stderr).toBe(0);
    const complaintId = complaint.stdout.match(/Complaint recorded: (\S+)/)?.[1] ?? '';
    expect(complaintId).toMatch(/^mem_/);

    // Имитация жалобы 4.0.2: материализованного ребра complain в memory_edges нет.
    const db = new DatabaseSync(join(dir, '.wolf', 'cache', 'index.sqlite'));
    try {
      db.prepare("DELETE FROM memory_edges WHERE origin = ? AND type = 'complain'").run(complaintId);
    } finally {
      db.close();
    }

    const before = runCli(['tool', 'find', 'complaintcardword'], dir);
    expect(before.status).toBe(0);
    expect(before.stdout).toContain('Reviews: notes=0 (pitfall=0) complaints=0/0');
    expect(before.stdout).not.toContain('complaint_open');
    expect(runCli(['tool', 'find', 'legacycomplaintmarker'], dir).stdout).toContain('No tools found');
    expect(runCli(['get', id], dir).stdout).toContain('"status": "active"');

    expect(runCli(['rebuild-index'], dir).status).toBe(0);

    const byText = runCli(['tool', 'find', 'legacycomplaintmarker'], dir);
    expect(byText.status).toBe(0);
    expect(byText.stdout).toContain('Tool: legacy-complained');
    expect(byText.stdout).toContain('complaints=1/1');
    expect(byText.stdout).toContain('complaint_open');
    expect(runCli(['get', id], dir).stdout).toContain('"status": "active"');
  });

  it('Wiki+tool: sources mem_<id> валидируются, open обогащает имя/статус, find показывает Wiki', () => {
    const { dir, scriptPath } = projectWithScript('wiki-tool.py');
    const id = register(dir, scriptPath, 'wiki-tool', 'wikitoolword');

    const openedCard = runCli(['graph', 'open', id], dir);
    expect(openedCard.status, openedCard.stderr).toBe(0);
    const revision = (JSON.parse(openedCard.stdout) as { node: { revision: string } }).node.revision;
    expect(typeof revision).toBe('string');

    const contribution = {
      id: 'wiki:wiki-tool-guide',
      type: 'topic',
      title: 'Wiki tool guide',
      summary: 'Guide for wiki-tool',
      aliases: [],
      questions: [],
      author: 'agent:test',
      sources: [{ id, revision }],
    };
    writeFileSync(join(dir, 'wiki-tool.json'), JSON.stringify(contribution), 'utf-8');
    const submitted = runCli(['wiki', 'contribute', '--input', 'wiki-tool.json'], dir);
    expect(submitted.status, submitted.stderr).toBe(0);
    const saved = JSON.parse(submitted.stdout) as { sources: Array<Record<string, unknown>> };
    expect(saved.sources[0]).toMatchObject({ id, state: 'matching', name: 'wiki-tool', status: 'active' });

    const opened = runCli(['wiki', 'open', 'wiki:wiki-tool-guide'], dir);
    expect(opened.status, opened.stderr).toBe(0);
    const view = JSON.parse(opened.stdout) as {
      status: string;
      sources: Array<Record<string, unknown>>;
    };
    expect(view.status).toBe('unreviewed');
    expect(view.sources[0]).toMatchObject({ id, state: 'matching', name: 'wiki-tool', status: 'active' });

    const found = runCli(['tool', 'find', 'wikitoolword'], dir);
    expect(found.status).toBe(0);
    expect(found.stdout).toContain('Tool: wiki-tool');
    expect(found.stdout).toContain('Wiki: wiki:wiki-tool-guide "Wiki tool guide"');

    // register --update меняет ревизию карточки (body): источник становится stale без падения.
    const updated = runCli(
      [
        'tool',
        'register',
        scriptPath,
        '--name',
        'wiki-tool',
        '--language',
        'python',
        '--contract-out',
        'wikitoolword',
        '--notes',
        'updated wiki-tool notes',
        '--update',
        'wiki-tool',
      ],
      dir
    );
    expect(updated.status, updated.stderr).toBe(0);
    const stale = runCli(['wiki', 'open', 'wiki:wiki-tool-guide'], dir);
    expect(stale.status, stale.stderr).toBe(0);
    const staleView = JSON.parse(stale.stdout) as {
      status: string;
      sources: Array<Record<string, unknown>>;
    };
    expect(staleView.status).toBe('stale');
    expect(staleView.sources[0]).toMatchObject({
      id,
      state: 'changed',
      name: 'wiki-tool',
      status: 'active',
    });
    expect(runCli(['tool', 'find', 'wikitoolword'], dir).stdout).toContain('Wiki: wiki:wiki-tool-guide');
  });

  it('голое упоминание mem_<id> не связывает отзыв; howto не выставляет negative_review', () => {
    const { dir, scriptPath } = projectWithScript('bare-ref.py');
    const id = register(dir, scriptPath, 'bare-ref', 'barereftarget');

    const bare = runCli(
      [
        'add',
        '--type',
        'note',
        '--facet',
        'howto',
        '--title',
        'Bare mention',
        '--body',
        `barementionmarker mentions ${id} only`,
      ],
      dir
    );
    expect(bare.status, bare.stderr).toBe(0);
    const byBare = runCli(['tool', 'find', 'barementionmarker'], dir);
    expect(byBare.status).toBe(0);
    expect(byBare.stdout).toContain('No tools found');
    expect(runCli(['tool', 'find', 'barereftarget'], dir).stdout).toContain('Reviews: notes=0 (pitfall=0)');

    const linked = runCli(
      [
        'add',
        '--type',
        'note',
        '--facet',
        'howto',
        '--title',
        'Howto link',
        '--body',
        `see [bare-ref](${id}) howtolinkmarker`,
      ],
      dir
    );
    expect(linked.status, linked.stderr).toBe(0);
    const byHowto = runCli(['tool', 'find', 'howtolinkmarker'], dir);
    expect(byHowto.status).toBe(0);
    expect(byHowto.stdout).toContain('Tool: bare-ref');
    expect(byHowto.stdout).toContain('Reviews: notes=1 (pitfall=0)');
    expect(byHowto.stdout).not.toContain('negative_review');
  });
});
