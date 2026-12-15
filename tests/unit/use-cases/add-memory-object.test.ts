import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { addMemoryObject } from '../../../src/app/use-cases/add-memory-object.js';
import { MarkdownMemoryStore } from '../../../src/adapters/fs/markdown-memory-store.js';
import { JsonlEventLog } from '../../../src/adapters/fs/jsonl-event-log.js';
import { SystemClock } from '../../../src/adapters/fs/system-clock.js';
import { HashIdGenerator } from '../../../src/adapters/fs/hash-id-generator.js';
import { eventsPath } from '../../../src/adapters/fs/project-paths.js';
import { FsFileSystem } from '../../../src/adapters/fs/fs-file-system.js';
import { toolSourceChanged } from '../../../src/app/use-cases/tool-librarian.js';
import { UserFacingError } from '../../../src/domain/errors.js';

describe('addMemoryObject', () => {
  let dir: string;
  let store: MarkdownMemoryStore;
  let log: JsonlEventLog;
  let clock: SystemClock;
  let idGen: HashIdGenerator;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-add-'));
    store = new MarkdownMemoryStore(dir);
    log = new JsonlEventLog(eventsPath(dir));
    clock = new SystemClock();
    idGen = new HashIdGenerator();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves a lesson and appends an event', async () => {
    const result = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'lesson',
        title: 'Router reconnect failure mode',
        body: 'We found...',
        createdBy: 'user:chekh',
        tags: ['router'],
      }
    );

    expect(result.object.id).toMatch(/^mem_/);
    const loaded = await store.get(result.object.id);
    expect(loaded).not.toBeNull();

    const events = await log.readAll();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('memory.added');
  });

  // T030/2.13 §6.1 (P222): гвард «rules by user request only» перенесён из
  // create-rule в домен add — агент получает ошибку (CLI не всегда TTY),
  // пользовательский путь = actor user:*
  it('rejects a rule from an agent actor (rules by user request only)', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        {
          type: 'rule',
          title: 'Agent-drafted rule',
          createdBy: 'agent:worker',
          extra: { scope: 'project' },
        }
      )
    ).rejects.toThrow(/Rules can only be created by explicit user request/);
  });

  it('allows a rule from a user actor', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'rule',
        title: 'User-approved rule',
        createdBy: 'user:test',
        extra: { scope: 'project' },
      }
    );
    expect(object.type).toBe('rule');
    expect(object.status).toBe('active');
  });

  // WP3 §6.2 (2.16): запись из linked worktree получает дефолтный scope ворктрии
  it('applies defaultScope when extra.scope is absent', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen, defaultScope: 'worktree:wt' },
      { type: 'rule', title: 'From worktree', createdBy: 'user:test' }
    );
    expect(object.scope).toBe('worktree:wt');
  });

  it('explicit extra.scope beats defaultScope', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen, defaultScope: 'worktree:wt' },
      { type: 'rule', title: 'Universal fact', createdBy: 'user:test', extra: { scope: 'main' } }
    );
    expect(object.scope).toBe('main');
  });

  it('creates typed object with extra fields validated by declaration', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'complaint',
        title: 'Flaky test',
        createdBy: 'user:test',
        extra: { about: 'ci', rule: 'no flakes', evidence: 'log', proposal: 'quarantine' },
      }
    );
    expect(object.about).toBe('ci');
    expect(object.rule).toBe('no flakes');
  });

  it('rejects unknown extra field', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        { type: 'lesson', title: 'Bad', createdBy: 'user:test', extra: { nonsense: 'x' } }
      )
    ).rejects.toThrow(/nonsense/);
  });

  // T011: читаемые сообщения об ошибках валидации
  it('rejects unknown type with UserFacingError listing valid types', async () => {
    await expect(
      addMemoryObject({ store, log, clock, idGen }, { type: 'notaftype' as never, title: 'X', createdBy: 'u:test' })
    ).rejects.toThrow(
      /Unknown memory type "notaftype"\. Valid types: rule, lesson, decision, thread, complaint, tool, note/
    );
  });

  it('rejects old type with the 2.13 removal hint', async () => {
    await expect(
      addMemoryObject({ store, log, clock, idGen }, { type: 'observation' as never, title: 'X', createdBy: 'u:test' })
    ).rejects.toThrow(/Type "observation" was removed in 2\.13: use "note" \(facet: legacy\)/);
  });

  it('rejects unknown field with the type’s valid fields list', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        { type: 'lesson', title: 'Bad', createdBy: 'user:test', extra: { scope: 'x' } }
      )
    ).rejects.toThrow(/Unknown field "scope".*valid fields.*trigger_keywords/);
  });

  it('rejects missing declared field at creation', async () => {
    await expect(
      addMemoryObject({ store, log, clock, idGen }, { type: 'thread', title: 'No goal', createdBy: 'user:test' })
    ).rejects.toThrow(/goal/i);
  });

  it('defaults status to the declaration defaultStatus (complaint open, tool active)', async () => {
    const complaint = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'complaint',
        title: 'c',
        createdBy: 'user:test',
        extra: { about: 'a', rule: 'r', evidence: 'e', proposal: 'p' },
      }
    );
    expect(complaint.object.status).toBe('open');

    writeFileSync(join(dir, 'p.sh'), 'echo ok\n');
    const tool = await addMemoryObject(
      { store, log, clock, idGen, fs: new FsFileSystem(), baseDir: dir },
      {
        type: 'tool',
        title: 't',
        createdBy: 'user:test',
        extra: { name: 'n', script_path: 'p.sh', language: 'bash' },
      }
    );
    expect(tool.object.status).toBe('active');
  });

  it('decision still defaults to active', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      { type: 'decision', title: 'Use SQLite', createdBy: 'user:test' }
    );
    expect(object.status).toBe('active');
  });

  it('explicit status still wins over the lifecycle default', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'complaint',
        title: 't',
        createdBy: 'user:test',
        status: 'rejected',
        extra: { about: 'a', rule: 'r', evidence: 'e', proposal: 'p' },
      }
    );
    expect(object.status).toBe('rejected');
  });

  it('add --type thread создаёт threads/<id>/WORK-THREAD.md (§10.1)', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      { type: 'thread', title: 'Wave 2.13', createdBy: 'user:test', extra: { goal: 'ship' } }
    );
    const { existsSync } = await import('fs');
    expect(existsSync(join(dir, '.wolf/memory/threads', object.id, 'WORK-THREAD.md'))).toBe(true);
  });
});

// 2.13 §5.3: фасетная валидация в домене
describe('addMemoryObject facet validation (note)', () => {
  let dir: string;
  let store: MarkdownMemoryStore;
  let log: JsonlEventLog;
  let clock: SystemClock;
  let idGen: HashIdGenerator;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-add-facet-'));
    store = new MarkdownMemoryStore(dir);
    log = new JsonlEventLog(eventsPath(dir));
    clock = new SystemClock();
    idGen = new HashIdGenerator();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('note без facet → ошибка называет допустимые значения', async () => {
    await expect(
      addMemoryObject({ store, log, clock, idGen }, { type: 'note', title: 'N', createdBy: 'u:test' })
    ).rejects.toThrow(
      /facet is required for type "note" \(valid values: howto, pitfall, context, metric, history, legacy, constraint, proposal\)/
    );
  });

  it('free-form facet → та же ошибка со списком', async () => {
    await expect(
      addMemoryObject({ store, log, clock, idGen }, { type: 'note', title: 'N', createdBy: 'u:test', facet: 'mood' })
    ).rejects.toThrow(
      /Invalid facet "mood" for type "note" \(valid values: howto, pitfall, context, metric, history, legacy, constraint, proposal\)/
    );
  });

  it('facet на не-note → ошибка «facet only valid for note»', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        { type: 'lesson', title: 'L', createdBy: 'u:test', facet: 'pitfall' }
      )
    ).rejects.toThrow(/facet is only valid for type "note" \(got type "lesson"\)/);
  });

  it('валидный facet проходит и пишется в frontmatter', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      { type: 'note', title: 'N', createdBy: 'u:test', facet: 'pitfall' }
    );
    expect(object.facet).toBe('pitfall');
    const loaded = await store.get(object.id);
    expect(loaded?.facet).toBe('pitfall');
  });

  it('кастомный словарь facetCharacter из конфига валидирует выбор', async () => {
    const custom = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
    const { object } = await addMemoryObject(
      { store, log, clock, idGen, facetCharacter: custom },
      { type: 'note', title: 'N', createdBy: 'u:test', facet: 'theta' }
    );
    expect(object.facet).toBe('theta');
    await expect(
      addMemoryObject(
        { store, log, clock, idGen, facetCharacter: custom },
        { type: 'note', title: 'N', createdBy: 'u:test', facet: 'pitfall' }
      )
    ).rejects.toThrow(/Invalid facet "pitfall".*valid values: alpha, beta, gamma/);
  });

  it('facet через --set (extra) тоже валидируется', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        { type: 'note', title: 'N', createdBy: 'u:test', extra: { facet: 'nope' } }
      )
    ).rejects.toThrow(/Invalid facet "nope"/);
  });
});

// Волна 2.17 (T-07): guard прямого add face (REQ-01 AC3) + сигнал-фасет
// proposal на core-типах (REQ-08, design §Схемные изменения п.5)
describe('addMemoryObject guards (волна 2.17: face, сигнал-фасет proposal)', () => {
  let dir: string;
  let store: MarkdownMemoryStore;
  let log: JsonlEventLog;
  let clock: SystemClock;
  let idGen: HashIdGenerator;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-add-face-'));
    store = new MarkdownMemoryStore(dir);
    log = new JsonlEventLog(eventsPath(dir));
    clock = new SystemClock();
    idGen = new HashIdGenerator();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // полный контракт предложения (REQ-08 AC1; applicability_bounds — CR-2026-10-13-01)
  const contract = {
    addressee: 'agent:steward',
    basis: 'наблюдение',
    proposed_change: 'добавить раздел',
    expected_benefit: 'меньше сбоев',
    applicability_bounds: 'только волны 2.17+',
  };

  it('прямой add --type face → отказ с указанием на wolf face *, ничего не записано (REQ-01 AC3)', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        {
          type: 'face',
          title: 'Face direct',
          // даже пользовательский актёр: face создаётся только версионирующим путём
          createdBy: 'user:test',
          extra: { owner_skill: 'skill:x', version: '1', reason: 'r', initiator: 'steward' },
        }
      )
    ).rejects.toThrow(/type "face".*wolf face/);
    expect(await store.list()).toHaveLength(0);
  });

  it('proposal-фасет на не-note core-типе проходит и пишется в объект (REQ-08 AC1)', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'lesson',
        title: 'Proposal on lesson',
        createdBy: 'agent:worker',
        facet: 'proposal',
        extra: { ...contract },
      }
    );
    expect(object.facet).toBe('proposal');
    expect(object.addressee).toBe('agent:steward');
  });

  it('proposal на note проходит с контрактом (character-словарь включает proposal)', async () => {
    const { object } = await addMemoryObject(
      { store, log, clock, idGen },
      {
        type: 'note',
        title: 'Proposal on note',
        createdBy: 'agent:worker',
        facet: 'proposal',
        extra: { ...contract },
      }
    );
    expect(object.facet).toBe('proposal');
  });

  it('proposal без applicability_bounds → отказ валидации схемы (REQ-08 AC2)', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        {
          type: 'lesson',
          title: 'Bad proposal',
          createdBy: 'agent:worker',
          facet: 'proposal',
          extra: {
            addressee: 'agent:steward',
            basis: 'наблюдение',
            proposed_change: 'добавить раздел',
            expected_benefit: 'меньше сбоев',
          },
        }
      )
    ).rejects.toThrow(/applicability_bounds/);
  });

  it('character-фасет на не-note по-прежнему отказ (только note)', async () => {
    await expect(
      addMemoryObject(
        { store, log, clock, idGen },
        { type: 'lesson', title: 'L', createdBy: 'u:test', facet: 'pitfall' }
      )
    ).rejects.toThrow(/facet is only valid for type "note" \(got type "lesson"\)/);
  });
});

// WP3 §6.3 (2.16): related.files/docs нормализуются в project-relative при записи
describe('addMemoryObject related normalization (WP3 §6.3)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wolf-rel-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function makeDeps(r: string) {
    return {
      store: new MarkdownMemoryStore(r),
      log: new JsonlEventLog(eventsPath(r)),
      clock: new SystemClock(),
      idGen: new HashIdGenerator(),
      projectRoot: r,
    };
  }

  it('absolute path inside root is stored project-relative', async () => {
    const { object } = await addMemoryObject(makeDeps(root), {
      type: 'note',
      facet: 'context',
      title: 'rel inside',
      createdBy: 'user:x',
      related: { files: [join(root, 'src', 'a.ts')], docs: [], decisions: [] },
    });
    expect(object.related.files).toEqual(['src/a.ts']);
  });

  it('relative ./ paths normalize to plain project-relative', async () => {
    const { object } = await addMemoryObject(makeDeps(root), {
      type: 'note',
      facet: 'context',
      title: 'rel dot',
      createdBy: 'user:x',
      related: { files: ['./src/a.ts'], docs: [], decisions: [] },
    });
    expect(object.related.files).toEqual(['src/a.ts']);
  });

  it('absolute path outside root refuses and writes nothing', async () => {
    const before = (await makeDeps(root).store.list()).length;
    await expect(
      addMemoryObject(makeDeps(root), {
        type: 'note',
        facet: 'context',
        title: 'rel outside',
        createdBy: 'user:x',
        related: { files: ['/etc/passwd'], docs: [], decisions: [] },
      })
    ).rejects.toBeInstanceOf(UserFacingError);
    expect((await makeDeps(root).store.list()).length).toBe(before);
  });

  it('decisions are kept as-is (ids, not paths)', async () => {
    const { object } = await addMemoryObject(makeDeps(root), {
      type: 'note',
      facet: 'context',
      title: 'rel decisions',
      createdBy: 'user:x',
      related: { files: [], docs: [], decisions: ['/abs/looks/like/path'] },
    });
    expect(object.related.decisions).toEqual(['/abs/looks/like/path']);
  });
});

/* ---------- 2.32.0 (Q1/Q2): english slug, fallback, детерминизм, tie-break ---------- */

describe('addMemoryObject — ID из english slug (2.32.0)', () => {
  let dir: string;
  let store: MarkdownMemoryStore;
  let log: JsonlEventLog;
  const fixedClock = { now: () => new Date('2026-11-06T10:00:00.000Z') };
  const idGen = new HashIdGenerator();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-add-id-'));
    store = new MarkdownMemoryStore(dir);
    log = new JsonlEventLog(eventsPath(dir));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('S09: --slug попадает в ID; без slug — ID без слов', async () => {
    const withSlug = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { type: 'decision', title: 'Решение по волне', slug: 'wave-decision', createdBy: 'user:test' }
    );
    expect(withSlug.object.id).toMatch(/^mem_20261106_wave-decision_[0-9a-f]{6}$/);
    expect(withSlug.warnings.join('\n')).not.toMatch(/English slug/);

    const withoutSlug = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { type: 'decision', title: 'Другое решение', createdBy: 'user:test' }
    );
    expect(withoutSlug.object.id).toMatch(/^mem_20261106_[0-9a-f]{6}$/);
    expect(withoutSlug.object.id).not.toBe(withSlug.object.id);
  });

  it('S10: невалидный slug → fallback + предупреждение, запись создаётся', async () => {
    const res = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { type: 'decision', title: 'Решение', slug: 'решение', createdBy: 'user:test' }
    );
    expect(res.object.id).toMatch(/^mem_20261106_[0-9a-f]{6}$/);
    expect(res.warnings.join('\n')).toMatch(/not an English slug/);
  });

  it('S12: коллизия slug+дата у разных записей → детерминированный tie-break -2, -3', async () => {
    const first = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { type: 'decision', title: 'Первое решение', slug: 'shared-slug', createdBy: 'user:test' }
    );
    const second = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { type: 'decision', title: 'Второе решение', slug: 'shared-slug', createdBy: 'user:test' }
    );
    const third = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { type: 'decision', title: 'Третье решение', slug: 'shared-slug', createdBy: 'user:test' }
    );
    expect(first.object.id).toMatch(/^mem_20261106_shared-slug_[0-9a-f]{6}$/);
    expect(second.object.id).toBe(`${first.object.id}-2`);
    expect(third.object.id).toBe(`${first.object.id}-3`);
    expect((await store.list()).length).toBe(3);
  });

  it('S12: idFingerprint различает законные повторы (жалобы/совет), дубль — отказ', async () => {
    const base = {
      type: 'complaint' as const,
      title: 'Complaint about skill:x: r',
      createdBy: 'user:test',
      extra: { about: 'skill:x', rule: 'r', evidence: 'e', proposal: 'p' },
    };
    const first = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { ...base, idFingerprint: 'skill:x\u0000r\u0000evidence one', body: 'one' }
    );
    const second = await addMemoryObject(
      { store, log, clock: fixedClock, idGen },
      { ...base, idFingerprint: 'skill:x\u0000r\u0000evidence two', body: 'two' }
    );
    expect(first.object.id).not.toBe(second.object.id);
    expect((await store.list()).length).toBe(2);

    // тот же отпечаток = тот же объект → прежний отказ от дубля
    await expect(
      addMemoryObject(
        { store, log, clock: fixedClock, idGen },
        { ...base, idFingerprint: 'skill:x\u0000r\u0000evidence one', body: 'one' }
      )
    ).rejects.toThrow(/already exists/);
  });

  it('S12: точный дубль (тот же title+type) — отказ, а не -2', async () => {
    const input = { type: 'decision' as const, title: 'Дубль', slug: 'dup', createdBy: 'user:test' };
    await addMemoryObject({ store, log, clock: fixedClock, idGen }, input);
    await expect(addMemoryObject({ store, log, clock: fixedClock, idGen }, input)).rejects.toThrow(/already exists/);
    await expect(addMemoryObject({ store, log, clock: fixedClock, idGen }, input)).rejects.toThrow(/--slug/);
    expect((await store.list()).length).toBe(1);
  });
  it('type tool through add gets the same invariants: digest, secrets, path and name collision (4.1.1)', async () => {
    writeFileSync(join(dir, 'tool-script.py'), 'print(1)\n');
    const deps = { store, log, clock: fixedClock, idGen, fs: new FsFileSystem(), baseDir: dir };
    const res = await addMemoryObject(deps, {
      type: 'tool',
      title: 'Tool: shared-add',
      createdBy: 'user:test',
      extra: {
        name: 'shared-add',
        script_path: 'tool-script.py',
        language: 'python',
        run_command: 'python tool-script.py',
      },
    });
    const obj = res.object as unknown as { source_digest?: string; status: string; related: { files: string[] } };
    expect(obj.source_digest).toMatch(/^sha256:/);
    expect(obj.status).toBe('active');
    expect(obj.related.files).toContain('tool-script.py');
    expect(await toolSourceChanged(deps, obj as never)).toBe(false);
    writeFileSync(join(dir, 'tool-script.py'), 'print(2)\n');
    expect(await toolSourceChanged(deps, obj as never)).toBe(true);

    await expect(
      addMemoryObject(deps, {
        type: 'tool',
        title: 'Secret tool',
        createdBy: 'user:test',
        extra: {
          name: 'secret-add',
          script_path: 'tool-script.py',
          language: 'python',
          run_command: 'node app --token abcdef123456',
        },
      })
    ).rejects.toThrow(/secret-like/);
    await expect(
      addMemoryObject(deps, {
        type: 'tool',
        title: 'Duplicate',
        createdBy: 'user:test',
        extra: { name: 'shared-add', script_path: 'tool-script.py', language: 'python' },
      })
    ).rejects.toThrow(/already taken/);
    await expect(
      addMemoryObject(deps, {
        type: 'tool',
        title: 'Bad path',
        createdBy: 'user:test',
        extra: { name: 'bad-add', script_path: '../outside.py', language: 'python' },
      })
    ).rejects.toThrow(/inside the project/);
    await expect(
      addMemoryObject(
        { store, log, clock: fixedClock, idGen },
        {
          type: 'tool',
          title: 'No context',
          createdBy: 'user:test',
          extra: { name: 'no-ctx', script_path: 'tool-script.py', language: 'python' },
        }
      )
    ).rejects.toThrow(/filesystem context/);
  });
});
