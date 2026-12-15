import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import yaml from 'js-yaml';
import {
  registerTool,
  listTools,
  useTool,
  exposeTool,
  deprecateTool,
  reviveTool,
  toolSkillContent,
  toolSourceChanged,
  type ToolObject,
} from '../../../src/app/use-cases/tool-librarian.js';
import type { SearchIndex } from '../../../src/ports/search-index.port.js';
import { MarkdownMemoryStore } from '../../../src/adapters/fs/markdown-memory-store.js';
import { JsonlEventLog } from '../../../src/adapters/fs/jsonl-event-log.js';
import { SystemClock } from '../../../src/adapters/fs/system-clock.js';
import { HashIdGenerator } from '../../../src/adapters/fs/hash-id-generator.js';
import { FsFileSystem } from '../../../src/adapters/fs/fs-file-system.js';
import { eventsPath } from '../../../src/adapters/fs/project-paths.js';
import { UserFacingError } from '../../../src/domain/errors.js';

describe('tool librarian (C2)', () => {
  let dir: string;
  let store: MarkdownMemoryStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-tool-'));
    store = new MarkdownMemoryStore(dir);
    writeFileSync(join(dir, 'extract-todos.ts'), 'export function run(){}\n', 'utf-8');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeDeps() {
    return {
      store,
      log: new JsonlEventLog(eventsPath(dir)),
      clock: new SystemClock(),
      idGen: new HashIdGenerator(),
      fs: new FsFileSystem(),
      baseDir: dir,
    };
  }

  it('register stores a project reference without copying its source', async () => {
    const result = await registerTool(makeDeps(), {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      contractIn: 'путь к файлу .ts',
      contractOut: 'список TODO строкой',
      createdBy: 'user:test',
    });

    expect(result.toolId).toMatch(/^mem_/);
    expect(result.scriptPath).toBe('extract-todos.ts');
    expect(result.similar).toHaveLength(0);

    const obj = await store.get(result.toolId);
    expect(obj?.type).toBe('tool');
    expect(obj?.status).toBe('active');
    expect(obj?.title).toBe('Tool: extract-todos');
    const tool = obj as { usage_count?: number; script_path?: string; language?: string };
    expect(tool.usage_count).toBe(0);
    expect(tool.script_path).toBe('extract-todos.ts');
    expect(tool.language).toBe('typescript');
    expect('last_used_at' in (tool as object)).toBe(false);

    expect(existsSync(join(dir, '.wolf', 'tools', 'extract-todos.ts'))).toBe(false);
    expect(readFileSync(join(dir, 'extract-todos.ts'), 'utf8')).toBe('export function run(){}\n');
  });

  it('register несуществующего скрипта → UserFacingError, объектов 0', async () => {
    await expect(
      registerTool(makeDeps(), {
        scriptPath: 'no-such-script.ts',
        name: 'ghost',
        language: 'typescript',
        createdBy: 'user:test',
      })
    ).rejects.toThrow(UserFacingError);
    await expect(
      registerTool(makeDeps(), {
        scriptPath: 'no-such-script.ts',
        name: 'ghost',
        language: 'typescript',
        createdBy: 'user:test',
      })
    ).rejects.toThrow(/Script not found/);
    expect(await store.list({ type: 'tool' })).toHaveLength(0);
  });

  it('коллизия имени: отказ всегда (даже --force); похожий контракт: отказ без --force', async () => {
    const deps = makeDeps();
    await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      contractOut: 'список todo из исходников',
      createdBy: 'user:test',
    });

    // то же имя — коллизия ключа, force не помогает
    await expect(
      registerTool(deps, {
        scriptPath: 'extract-todos.ts',
        name: 'extract-todos',
        language: 'typescript',
        createdBy: 'user:test',
      })
    ).rejects.toThrow(/is already taken/);
    await expect(
      registerTool(deps, {
        scriptPath: 'extract-todos.ts',
        name: 'extract-todos',
        language: 'typescript',
        force: true,
        createdBy: 'user:test',
      })
    ).rejects.toThrow(/is already taken/);
    expect(await store.list({ type: 'tool' })).toHaveLength(1);

    // другое имя, общий contract-токен — dedup-подсказка, force обходит
    await expect(
      registerTool(deps, {
        scriptPath: 'extract-todos.ts',
        name: 'todo-harvester',
        language: 'typescript',
        contractOut: 'список todo из исходников',
        createdBy: 'user:test',
      })
    ).rejects.toThrow(/Similar tools found/);
    expect(await store.list({ type: 'tool' })).toHaveLength(1);

    const forced = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'todo-harvester',
      language: 'typescript',
      contractOut: 'список todo из исходников',
      force: true,
      createdBy: 'user:test',
    });
    expect(forced.toolId).toMatch(/^mem_/);
    expect(forced.similar.length).toBeGreaterThan(0);
    expect(await store.list({ type: 'tool' })).toHaveLength(2);
  });

  it('недопустимое имя (путь/точки/верхний регистр) → UserFacingError до всего', async () => {
    for (const bad of ['../escape', 'a/b', 'BadName', '.hidden', 'имя-кириллицей']) {
      await expect(
        registerTool(makeDeps(), { scriptPath: 'extract-todos.ts', name: bad, language: 'ts', createdBy: 'u:t' })
      ).rejects.toThrow(/Invalid tool name/);
    }
    expect(await store.list({ type: 'tool' })).toHaveLength(0);
    expect(existsSync(join(dir, '.wolf', 'tools'))).toBe(false);
  });

  it('use: инкремент 0→1→2, last_used_at ISO; несуществующее имя → UserFacingError', async () => {
    const deps = makeDeps();
    const { toolId } = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      createdBy: 'user:test',
    });

    const once = await useTool(deps, { nameOrId: 'extract-todos', actor: 'agent:test' });
    expect(once.usage_count).toBe(1);
    expect(once.last_used_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const twice = await useTool(deps, { nameOrId: 'extract-todos', actor: 'agent:test' });
    expect(twice.usage_count).toBe(2);

    const stored = (await store.get(toolId)) as { usage_count?: number; last_used_at?: string };
    expect(stored.usage_count).toBe(2);
    expect(stored.last_used_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    await expect(useTool(deps, { nameOrId: 'nope', actor: 'agent:test' })).rejects.toThrow(/Tool not found/);
  });

  it('use по id работает', async () => {
    const deps = makeDeps();
    const { toolId } = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      createdBy: 'user:test',
    });
    const used = await useTool(deps, { nameOrId: toolId, actor: 'agent:test' });
    expect(used.id).toBe(toolId);
    expect(used.usage_count).toBe(1);
  });

  it('expose: SKILL.md с маркером, контрактом и script_path; повтор — идентичный контент', async () => {
    const deps = makeDeps();
    const { toolId } = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      contractIn: 'путь к файлу',
      contractOut: 'список TODO',
      contractEnvironment: 'node 22',
      createdBy: 'user:test',
    });

    const first = await exposeTool(deps, { nameOrId: 'extract-todos' });
    expect(first.path).toBe(join('.opencode', 'skills', 'extract-todos', 'SKILL.md'));

    const content = readFileSync(join(dir, first.path), 'utf-8');
    expect(content).toContain(`generated from tool:${toolId}`);
    // 6.5: frontmatter — первым блоком файла; маркер генерации ниже, иначе платформа
    // не парсит name/description скилла.
    expect(content.startsWith('---\n')).toBe(true);
    const end = content.indexOf('\n---\n', 4);
    expect(end).toBeGreaterThan(0);
    const front = yaml.load(content.slice(4, end)) as Record<string, unknown>;
    expect(front.name).toBe('extract-todos');
    expect(String(front.description)).toContain('список TODO');
    expect(content.indexOf(`generated from tool:${toolId}`)).toBeGreaterThan(end);
    expect(content).toContain('Input: путь к файлу');
    expect(content).toContain('Output: список TODO');
    expect(content).toContain('Environment: node 22');
    expect(content).toContain('extract-todos.ts');

    const second = await exposeTool(deps, { nameOrId: toolId });
    expect(second.content).toBe(first.content);
    expect(readFileSync(join(dir, second.path), 'utf-8')).toBe(content);
  });

  it('deprecate из active → deprecated с reason; revive → active', async () => {
    const deps = makeDeps();
    const { toolId } = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      createdBy: 'user:test',
    });

    const deprecated = await deprecateTool(deps, {
      nameOrId: 'extract-todos',
      reason: 'заменён другим инструментом',
      actor: 'user:test',
    });
    expect(deprecated.status).toBe('deprecated');
    expect(deprecated.deprecation_reason).toBe('заменён другим инструментом');

    const revived = await reviveTool(deps, { nameOrId: toolId, actor: 'user:test' });
    expect(revived.status).toBe('active');

    expect(await listTools({ store }, { status: 'deprecated' })).toHaveLength(0);
    expect((await listTools({ store }, { status: 'active' }))[0]?.id).toBe(toolId);
  });

  it('deprecate несуществующего → UserFacingError', async () => {
    await expect(deprecateTool(makeDeps(), { nameOrId: 'ghost', reason: 'x', actor: 'user:test' })).rejects.toThrow(
      /Tool not found/
    );
  });

  it('REQ-01/REQ-02: active по умолчанию, tags/run_command/cwd, update сохраняет ID/usage/status', async () => {
    mkdirSync(join(dir, 'tools'), { recursive: true });
    writeFileSync(join(dir, 'tools/run.py'), 'print(1)');
    const deps = makeDeps();
    const a = await registerTool(deps, {
      scriptPath: 'tools/run.py',
      name: 'runner',
      language: 'python',
      tags: [' MT5 ', 'report', 'mt5', ''],
      contractIn: 'input A',
      contractOut: 'output B',
      contractEnvironment: 'python 3.12',
      runCommand: 'python tools/run.py {input}',
      cwd: 'tools',
      notes: 'запуск отчёта',
      createdBy: 'user:test',
    });
    await useTool(deps, { nameOrId: a.toolId, actor: 'user:test' });
    const first = (await store.get(a.toolId)) as ToolObject;
    expect(first.status).toBe('active');
    expect(first.tags).toEqual(['mt5', 'report']);
    expect(first.run_command).toBe('python tools/run.py {input}');
    expect(first.cwd).toBe('tools');
    expect(first.usage_count).toBe(1);

    const b = await registerTool(deps, {
      scriptPath: 'tools/run.py',
      name: 'runner',
      language: 'python',
      update: a.toolId,
      tags: ['Updated'],
      runCommand: 'python tools/run.py --fast',
      cwd: '.',
      createdBy: 'user:test',
    });
    expect(b.toolId).toBe(a.toolId);
    const second = (await store.get(a.toolId)) as ToolObject;
    expect(second.id).toBe(first.id);
    expect(second.status).toBe('active');
    expect(second.usage_count).toBe(1);
    expect(second.tags).toEqual(['updated']);
    expect(second.run_command).toBe('python tools/run.py --fast');
    expect(second.cwd).toBe('.');
    expect(second.contract_input).toBe('input A');
    expect(second.contract_output).toBe('output B');
    expect(second.body).toBe('запуск отчёта');
  });

  it('REQ-01 (legacy): update по legacy candidate сохраняет candidate', async () => {
    const deps = makeDeps();
    const a = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      createdBy: 'user:test',
    });
    await store.update(a.toolId, { status: 'candidate' });
    await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      update: a.toolId,
      runCommand: 'node extract-todos.ts',
      createdBy: 'user:test',
    });
    const card = (await store.get(a.toolId)) as ToolObject;
    expect(card.status).toBe('candidate');
    expect(card.run_command).toBe('node extract-todos.ts');
  });

  it('REQ-02/NFR-03: cwd валидируется projectDir; script_path . отвергается projectFile', async () => {
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    symlinkSync(tmpdir(), join(dir, 'scripts/outside'));
    const deps = makeDeps();
    for (const bad of [
      'missing-dir',
      'extract-todos.ts',
      '../outside',
      join(tmpdir(), 'elsewhere'),
      'scripts/outside',
    ]) {
      await expect(
        registerTool(deps, {
          scriptPath: 'extract-todos.ts',
          name: 'badcwd',
          language: 'ts',
          cwd: bad,
          createdBy: 'user:test',
        })
      ).rejects.toThrow(UserFacingError);
    }
    await expect(
      registerTool(deps, { scriptPath: '.', name: 'rootpath', language: 'ts', createdBy: 'user:test' })
    ).rejects.toThrow(/inside the project/);
    expect(await store.list({ type: 'tool' })).toHaveLength(0);
    const ok = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'withcwd',
      language: 'ts',
      cwd: './scripts',
      createdBy: 'user:test',
    });
    expect(((await store.get(ok.toolId)) as ToolObject).cwd).toBe('scripts');
  });

  it('REQ-02/NFR-03: секретоподобные значения отклоняются без эха', async () => {
    const deps = makeDeps();
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz';
    for (const input of [
      { runCommand: `curl -H "Authorization: Bearer ${secret}"` },
      { contractIn: 'password=hunter2' },
      { notes: `token=${secret}` },
      { runCommand: 'deploy --token abcdefghijkl' },
      { notes: 'run --password supersecretvalue' },
      { contractEnvironment: 'API_KEY=abcdef123456' },
      { tags: ['token=abc123'] },
    ]) {
      await expect(
        registerTool(deps, {
          scriptPath: 'extract-todos.ts',
          name: 'secret-tool',
          language: 'ts',
          ...input,
          createdBy: 'user:test',
        })
      ).rejects.toThrow(/secret-like/);
    }
    let message = '';
    try {
      await registerTool(deps, {
        scriptPath: 'extract-todos.ts',
        name: 'secret-tool',
        language: 'ts',
        runCommand: `run ${secret}`,
        createdBy: 'user:test',
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/secret-like/);
    expect(message).not.toContain(secret);
    let badNameMessage = '';
    try {
      await registerTool(deps, {
        scriptPath: 'extract-todos.ts',
        name: 'AKIAABCDEFGHIJKLMNOP',
        language: 'ts',
        createdBy: 'user:test',
      });
    } catch (error) {
      badNameMessage = (error as Error).message;
    }
    expect(badNameMessage).toMatch(/secret-like/);
    expect(badNameMessage).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(await store.list({ type: 'tool' })).toHaveLength(0);
  });

  it('REQ-04/ADR-6: checkSource подсказывает --update; toolSourceChanged не бросает', async () => {
    const deps = makeDeps();
    const a = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      createdBy: 'user:test',
    });
    const card = (await store.get(a.toolId)) as ToolObject;
    expect(await toolSourceChanged(deps, card)).toBe(false);
    writeFileSync(join(dir, 'extract-todos.ts'), 'export function run(){ return 1; }\n');
    await expect(useTool(deps, { nameOrId: 'extract-todos', actor: 'user:test' })).rejects.toThrow(
      /wolf tool register --update extract-todos/
    );
    await expect(exposeTool(deps, { nameOrId: 'extract-todos' })).rejects.toThrow(
      /wolf tool register --update extract-todos/
    );
    expect(await toolSourceChanged(deps, card)).toBe(true);
    unlinkSync(join(dir, 'extract-todos.ts'));
    expect(await toolSourceChanged(deps, card)).toBe(true);
    const listed = await listTools({ store, fs: deps.fs, baseDir: deps.baseDir });
    expect(listed[0]?.source_changed).toBe(true);
  });

  it('REQ-06: deprecate пишет причину до перехода и переиндексирует итоговую карточку; revive тоже', async () => {
    const indexed: ToolObject[] = [];
    const index = {
      indexObject: vi.fn(async (object: unknown) => {
        indexed.push(object as ToolObject);
      }),
    } as unknown as SearchIndex;
    const deps = { ...makeDeps(), index };
    const a = await registerTool(deps, {
      scriptPath: 'extract-todos.ts',
      name: 'extract-todos',
      language: 'typescript',
      createdBy: 'user:test',
    });
    const deprecated = await deprecateTool(deps, {
      nameOrId: a.toolId,
      reason: 'сломан парсер',
      actor: 'user:test',
    });
    expect(deprecated.status).toBe('deprecated');
    expect(deprecated.deprecation_reason).toBe('сломан парсер');
    expect(indexed.at(-1)?.status).toBe('deprecated');
    expect(indexed.at(-1)?.deprecation_reason).toBe('сломан парсер');
    const beforeRevive = indexed.length;
    const revived = await reviveTool(deps, { nameOrId: a.toolId, actor: 'user:test' });
    expect(revived.status).toBe('active');
    expect(indexed.length).toBe(beforeRevive + 1);
    expect(indexed.at(-1)?.status).toBe('active');
    await expect(deprecateTool(deps, { nameOrId: a.toolId, reason: '  ', actor: 'user:test' })).rejects.toThrow(
      /reason is required/
    );
  });
});

describe('reference tools lifecycle', () => {
  let root: string;
  let store: MarkdownMemoryStore;
  function deps() {
    return {
      store,
      log: new JsonlEventLog(eventsPath(root)),
      clock: new SystemClock(),
      idGen: new HashIdGenerator(),
      fs: new FsFileSystem(),
      baseDir: root,
    };
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wolf-ref-tool-'));
    store = new MarkdownMemoryStore(root);
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools/check.py'), 'print(1)');
    writeFileSync(join(root, 'tools/data.json'), '{"value":1}');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it('keeps a multi-file source in place and updates the same card', async () => {
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/check.py',
      language: 'python',
      resourcePaths: ['tools/data.json'],
      createdBy: 'user:test',
    });
    expect(a.scriptPath).toBe('tools/check.py');
    expect(existsSync(join(root, '.wolf/tools/check.py'))).toBe(false);
    const first = await store.get(a.toolId);
    expect(first?.related.files).toEqual(['tools/check.py', 'tools/data.json']);
    writeFileSync(join(root, 'tools/data.json'), '{"value":2}');
    await expect(useTool(d, { nameOrId: a.toolId, actor: 'user:test' })).rejects.toThrow(/changed/);
    const b = await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/check.py',
      language: 'python',
      update: a.toolId,
      createdBy: 'user:test',
    });
    expect(b.toolId).toBe(a.toolId);
    expect(await store.list({ type: 'tool' })).toHaveLength(1);
    expect((await store.get(a.toolId))?.source_digest).not.toBe(first?.source_digest);
    await useTool(d, { nameOrId: a.toolId, actor: 'user:test' });
    expect((await store.get(a.toolId))?.usage_count).toBe(1);
  });
  it('rejects missing and external sources, including an escaping symlink', async () => {
    const d = deps();
    await expect(
      registerTool(d, { name: 'bad', scriptPath: '../outside.py', language: 'python', createdBy: 'user:test' })
    ).rejects.toThrow(/project/);
    symlinkSync(tmpdir(), join(root, 'tools/outside'));
    await expect(
      registerTool(d, { name: 'bad', scriptPath: 'tools/outside', language: 'python', createdBy: 'user:test' })
    ).rejects.toThrow(/project/);
    expect(await store.list({ type: 'tool' })).toHaveLength(0);
  });
  it('reports a missing source without counting a successful use', async () => {
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/check.py',
      language: 'python',
      createdBy: 'user:test',
    });
    renameSync(join(root, 'tools/check.py'), join(root, 'tools/moved.py'));
    await expect(useTool(d, { nameOrId: a.toolId, actor: 'user:test' })).rejects.toThrow(/not found/);
    expect((await store.get(a.toolId))?.usage_count).toBe(0);
    await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/moved.py',
      language: 'python',
      update: a.toolId,
      createdBy: 'user:test',
    });
    expect((await store.get(a.toolId))?.script_path).toBe('tools/moved.py');
  });
  it('preserves semantic version fields and supports explicitly replacing the resource set', async () => {
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/check.py',
      language: 'python',
      resourcePaths: ['tools/data.json'],
      createdBy: 'user:test',
    });
    await store.update(a.toolId, { version: '1.2.0', source_url: 'https://example.invalid/source' } as never);
    await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/check.py',
      language: 'python',
      resourcePaths: [],
      update: a.toolId,
      createdBy: 'user:test',
    });
    const card = await store.get(a.toolId);
    expect(card?.related.files).toEqual(['tools/check.py']);
    expect(card?.version).toBe('1.2.0');
    expect(card?.source_url).toBe('https://example.invalid/source');
    expect(await store.list({ type: 'tool' })).toHaveLength(1);
  });
  it('resolves the same multi-file card in another worktree root', async () => {
    const source =
      'import json\nfrom pathlib import Path\nprint(json.loads((Path(__file__).parent / "data.json").read_text())["value"])\n';
    writeFileSync(join(root, 'tools/check.py'), source);
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'tools/check.py',
      language: 'python',
      resourcePaths: ['tools/data.json'],
      createdBy: 'user:test',
    });
    const other = mkdtempSync(join(tmpdir(), 'wolf-other-root-'));
    try {
      mkdirSync(join(other, 'tools'));
      writeFileSync(join(other, 'tools/check.py'), source);
      writeFileSync(join(other, 'tools/data.json'), '{"value":1}');
      await useTool({ ...d, baseDir: other }, { nameOrId: a.toolId, actor: 'user:test' });
      expect((await store.get(a.toolId))?.usage_count).toBe(1);
      expect(existsSync(join(other, '.wolf/tools/check.py'))).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
  it('keeps an existing legacy .wolf/tools entrypoint available without migration', async () => {
    const d = deps();
    mkdirSync(join(root, '.wolf/tools'), { recursive: true });
    writeFileSync(join(root, '.wolf/tools/legacy.py'), 'print(1)');
    const a = await registerTool(d, {
      name: 'legacy',
      scriptPath: '.wolf/tools/legacy.py',
      language: 'python',
      createdBy: 'user:test',
    });
    const card = await store.get(a.toolId);
    const legacy = { ...card };
    delete legacy.source_digest;
    await store.save(legacy as never);
    await useTool(d, { nameOrId: a.toolId, actor: 'user:test' });
    expect(existsSync(join(root, '.wolf/tools/legacy.py'))).toBe(true);
    expect((await store.get(a.toolId))?.script_path).toBe('.wolf/tools/legacy.py');
  });
});

describe('2.25.1 defect 1: register --update синхронизирует exposed SKILL.md', () => {
  let root: string;
  let store: MarkdownMemoryStore;
  function deps() {
    return {
      store,
      log: new JsonlEventLog(eventsPath(root)),
      clock: new SystemClock(),
      idGen: new HashIdGenerator(),
      fs: new FsFileSystem(),
      baseDir: root,
    };
  }
  const skillPath = () => join(root, '.opencode', 'skills', 'check', 'SKILL.md');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wolf-2251-tool-'));
    store = new MarkdownMemoryStore(root);
    writeFileSync(join(root, 'v1.py'), 'print("v1")');
    writeFileSync(join(root, 'v2.py'), 'print("v2")');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('update перегенерирует сгенерированный SKILL.md из новой карточки; exposedSkillRefreshed=true', async () => {
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'v1.py',
      language: 'python',
      contractOut: 'результат проверки',
      createdBy: 'user:test',
    });
    await exposeTool(d, { nameOrId: 'check' });
    expect(readFileSync(skillPath(), 'utf-8')).toContain('v1.py');

    const b = await registerTool(d, {
      name: 'check',
      scriptPath: 'v2.py',
      language: 'python',
      update: a.toolId,
      createdBy: 'user:test',
    });

    expect(b.exposedSkillRefreshed).toBe(true);
    const card = (await store.get(a.toolId)) as ToolObject;
    const onDisk = readFileSync(skillPath(), 'utf-8');
    expect(onDisk).toBe(toolSkillContent(card));
    expect(onDisk).toContain('v2.py');
    expect(onDisk).toContain(`generated from tool:${a.toolId}`);
    // Инструкция 2.25.1 defect 2: проверка источника (expose) ДО запуска, учёт (use) ПОСЛЕ.
    expect(onDisk).toContain('wolf tool expose check');
    expect(onDisk.indexOf('wolf tool expose check')).toBeLessThan(onDisk.indexOf('Run the script'));
    expect(onDisk.indexOf('wolf tool use check')).toBeGreaterThan(onDisk.indexOf('Run the script'));
  });

  it('пользовательский SKILL.md без маркера не трогается; exposedSkillRefreshed не выставляется', async () => {
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'v1.py',
      language: 'python',
      createdBy: 'user:test',
    });
    mkdirSync(join(root, '.opencode', 'skills', 'check'), { recursive: true });
    const custom = '---\nname: check\ndescription: "my own skill"\n---\nHand-written instructions.\n';
    writeFileSync(skillPath(), custom);

    const b = await registerTool(d, {
      name: 'check',
      scriptPath: 'v2.py',
      language: 'python',
      update: a.toolId,
      createdBy: 'user:test',
    });

    expect(b.exposedSkillRefreshed).toBeUndefined();
    expect(readFileSync(skillPath(), 'utf-8')).toBe(custom);
  });

  it('update без ранее созданного expose не создаёт SKILL.md', async () => {
    const d = deps();
    const a = await registerTool(d, {
      name: 'check',
      scriptPath: 'v1.py',
      language: 'python',
      createdBy: 'user:test',
    });
    const b = await registerTool(d, {
      name: 'check',
      scriptPath: 'v2.py',
      language: 'python',
      update: a.toolId,
      createdBy: 'user:test',
    });
    expect(b.exposedSkillRefreshed).toBeUndefined();
    expect(existsSync(skillPath())).toBe(false);
  });
});

describe('tool librarian 4.1.1 safety fixes', () => {
  let root: string;
  let store: MarkdownMemoryStore;
  function deps() {
    return {
      store,
      log: new JsonlEventLog(eventsPath(root)),
      clock: new SystemClock(),
      idGen: new HashIdGenerator(),
      fs: new FsFileSystem(),
      baseDir: root,
    };
  }
  const skillPath = (name: string) => join(root, '.opencode', 'skills', name, 'SKILL.md');

  async function register(name = 'check', extra: Partial<Parameters<typeof registerTool>[1]> = {}) {
    writeFileSync(join(root, `${name}.py`), `print("${name}")\n`);
    return registerTool(deps(), {
      name,
      scriptPath: `${name}.py`,
      language: 'python',
      contractOut: 'result',
      runCommand: `python ${name}.py`,
      cwd: '.',
      createdBy: 'user:test',
      ...extra,
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wolf-411-tool-'));
    store = new MarkdownMemoryStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('expose не перезаписывает пользовательский SKILL.md и чужую генерацию; свой — перезаписывает', async () => {
    const a = await register('check', { tags: ['Ops', 'check'] });
    mkdirSync(join(root, '.opencode', 'skills', 'check'), { recursive: true });
    const custom = '---\nname: check\ndescription: "my own skill"\n---\nHand-written instructions.\n';
    writeFileSync(skillPath('check'), custom);
    await expect(exposeTool(deps(), { nameOrId: 'check' })).rejects.toThrow(/user-owned skill/);
    expect(readFileSync(skillPath('check'), 'utf-8')).toBe(custom);

    // Генерация другим id (например, после пересоздания карточки) тоже не перезаписывается.
    writeFileSync(skillPath('check'), '---\nname: check\n---\n<!-- generated from tool:mem_other -->\n');
    await expect(exposeTool(deps(), { nameOrId: 'check' })).rejects.toThrow(/user-owned skill/);
    // Tie-break id -2 не должен приниматься за маркер этого id по подстроке.
    writeFileSync(skillPath('check'), `---\nname: check\n---\n<!-- generated from tool:${a.toolId}-2 -->\n`);
    await expect(exposeTool(deps(), { nameOrId: 'check' })).rejects.toThrow(/user-owned skill/);

    rmSync(skillPath('check'));
    const first = await exposeTool(deps(), { nameOrId: 'check' });
    const again = await exposeTool(deps(), { nameOrId: 'check' });
    expect(again.content).toBe(first.content);
    expect(readFileSync(skillPath('check'), 'utf-8')).toBe(first.content);
    expect(first.content).toContain('- Run: `python check.py` (cwd: `.`)');
    expect(first.content).toContain('- Working directory: `.`');
    expect(first.content).toContain('- Status: active');
    expect(first.content).toContain('- Tags: ops, check');
    expect(first.content).toContain('Reviews: check accumulated experience with `wolf tool find check`');
  });

  it('4.1.2: expose не перезаписывает существующий SKILL.md больше 1 МиБ, который нельзя проверить на маркер', async () => {
    await register('bigskill');
    mkdirSync(join(root, '.opencode', 'skills', 'bigskill'), { recursive: true });
    const big = `---\nname: bigskill\n---\n${'x'.repeat(1024 * 1024 + 16)}`;
    writeFileSync(skillPath('bigskill'), big);
    await expect(exposeTool(deps(), { nameOrId: 'bigskill' })).rejects.toThrow(/user-owned skill/);
    expect(readFileSync(skillPath('bigskill'), 'utf-8')).toBe(big);
  });

  it('deprecate обновляет сгенерированный SKILL.md предупреждением; re-expose требует --allow-deprecated; revive снимает', async () => {
    const a = await register('check');
    await exposeTool(deps(), { nameOrId: a.toolId });
    const active = readFileSync(skillPath('check'), 'utf-8');
    expect(active).toContain('- Status: active');
    expect(active).not.toContain('**Deprecated**');

    const deprecated = await deprecateTool(deps(), {
      nameOrId: 'check',
      reason: 'заменён линтером',
      actor: 'user:test',
    });
    expect(deprecated.status).toBe('deprecated');
    const warned = readFileSync(skillPath('check'), 'utf-8');
    expect(warned).toContain('> **Deprecated**: заменён линтером.');
    expect(warned).toContain('- Status: deprecated');

    await expect(exposeTool(deps(), { nameOrId: 'check' })).rejects.toThrow(/--allow-deprecated/);
    const explicit = await exposeTool(deps(), { nameOrId: 'check', allowDeprecated: true });
    expect(explicit.content).toContain('> **Deprecated**');

    await reviveTool(deps(), { nameOrId: 'check', actor: 'user:test' });
    const revived = readFileSync(skillPath('check'), 'utf-8');
    expect(revived).toContain('- Status: active');
    expect(revived).not.toContain('**Deprecated**');
  });

  it('deprecate отклоняет секретоподобную причину без эха и не меняет статус', async () => {
    const a = await register('check');
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz';
    let message = '';
    try {
      await deprecateTool(deps(), {
        nameOrId: a.toolId,
        reason: `token=${secret}`,
        actor: 'user:test',
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/secret-like/);
    expect(message).not.toContain(secret);
    const card = (await store.get(a.toolId)) as ToolObject;
    expect(card.status).toBe('active');
    expect(card.deprecation_reason).toBeUndefined();
  });

  it('update при смене entrypoint сбрасывает старую run_command и предупреждает', async () => {
    const a = await register('check');
    writeFileSync(join(root, 'check2.py'), 'print("check2")\n');
    const upd = await registerTool(deps(), {
      name: 'check',
      scriptPath: 'check2.py',
      language: 'python',
      update: a.toolId,
      createdBy: 'user:test',
    });
    expect(upd.warnings?.[0]).toContain('Run command cleared');
    const card = (await store.get(a.toolId)) as ToolObject;
    expect(card.script_path).toBe('check2.py');
    expect(card.run_command).toBeUndefined();
    expect(await toolSourceChanged(deps(), card)).toBe(false);
  });

  it('имя инструмента mem_check разрешается по name, а не как id памяти', async () => {
    const a = await register('mem_check');
    expect(a.toolId).toMatch(/^mem_\d{8}_/);
    await useTool(deps(), { nameOrId: 'mem_check', actor: 'user:test' });
    await deprecateTool(deps(), { nameOrId: 'mem_check', reason: 'тест', actor: 'user:test' });
    await reviveTool(deps(), { nameOrId: 'mem_check', actor: 'user:test' });
    await exposeTool(deps(), { nameOrId: 'mem_check' });
    expect(((await store.get(a.toolId)) as ToolObject).usage_count).toBe(1);
    expect(existsSync(skillPath('mem_check'))).toBe(true);
  });
});
