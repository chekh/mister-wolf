import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';
import { MEMORY_TYPES } from '../../src/domain/memory-types.js';

// Таксономия 2.13: core-типы; таблица не хардкодит список — покрытие
// сверяется с MEMORY_TYPES (как в tests/unit/domain/taxonomy.test.ts).
// Волна 2.17 (REQ-01 AC3): face создаётся только версионирующим путём
// (wolf face *) — guard прямого add отказывает, поэтому в creatable-таблице
// face отсутствует: таблица покрывает все MEMORY_TYPES, КРОМЕ face.
// expectedStatus = defaultStatus декларации (голова lifecycle, если не задана).
const TYPES: Record<string, { args: string[]; expectedStatus: string }> = {
  rule: { args: ['--set', 'scope=project'], expectedStatus: 'active' },
  lesson: { args: [], expectedStatus: 'active' },
  decision: { args: [], expectedStatus: 'active' },
  thread: { args: ['--set', 'goal=G'], expectedStatus: 'active' },
  complaint: {
    args: ['--set', 'about=a,rule=r,evidence=e,proposal=p'],
    expectedStatus: 'open',
  },
  // 4.1.0 (REQ-01, ADR-1): tool объявляет defaultStatus: 'active'; candidate — только legacy.
  tool: { args: ['--set', 'name=x,script_path=s,language=ts'], expectedStatus: 'active' },
  note: { args: ['--facet', 'howto'], expectedStatus: 'active' },
};

// 2.17: единственный не-creatable core-тип — face (версионирующий путь wolf face *)
const CREATABLE_TYPES = MEMORY_TYPES.filter((t) => t !== 'face');

// Старые типы 2.12 — commander choices даёт exit 1 с invalid-подсказкой.
const OLD_TYPES = ['observation', 'article', 'open-question', 'work-thread'];

describe('all creatable types default to declaration lifecycle head via generic add', () => {
  let cwd: string;
  beforeAll(() => {
    ensureBuilt();
    cwd = tmpProject();
    // 4.1.1: generic add --type tool validates the entrypoint like register.
    writeFileSync(join(cwd, 's'), 'echo ok\n', 'utf-8');
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  it('TYPES table covers every creatable MEMORY_TYPES entry exactly once (face excluded — versioned-only)', () => {
    expect(Object.keys(TYPES).sort()).toEqual([...CREATABLE_TYPES].sort());
  });

  for (const type of CREATABLE_TYPES) {
    const spec = TYPES[type];
    it(`${type} → ${spec.expectedStatus}`, () => {
      const r = runCli(['add', '--type', type, '--title', `${type} test`, ...spec.args], cwd);
      expect(r.status).toBe(0);
      const id = r.stdout.match(/Created memory object: (\S+)/)?.[1]!;
      expect(id).toBeDefined();

      const g = runCli(['get', id], cwd);
      expect(g.status).toBe(0);
      expect(g.stdout).toContain(spec.expectedStatus);
    });
  }

  // Волна 2.17 REQ-01 AC3: прямой add face закрыт guard'ом с указанием на wolf face *
  it('face direct add is refused with a pointer to wolf face commands', () => {
    const r = runCli(['add', '--type', 'face', '--title', 'face test'], cwd);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('type "face"');
    expect(r.stderr).toContain('wolf face');
  });

  for (const oldType of OLD_TYPES) {
    it(`${oldType} rejected (removed in 2.13, commander choices)`, () => {
      const r = runCli(['add', '--type', oldType, '--title', 'old'], cwd);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('is invalid');
      expect(r.stderr).toContain(MEMORY_TYPES.join(', '));
    });
  }
});
