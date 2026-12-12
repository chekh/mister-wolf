import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import yaml from 'js-yaml';
import { readSignals } from '../../../../src/adapters/fs/session-metrics-log.js';
import { readCallMetrics } from '../../../../src/adapters/sqlite/call-metrics.js';

describe('wolf call delivery and telemetry', () => {
  let dir: string;
  let cwdMock: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-cli-call-'));
    cwdMock = vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });
  afterEach(() => {
    cwdMock.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  async function seedInjection(keyword: string): Promise<string> {
    // wave13-a: call-injection поглощён note+howto — легаси-запись сеем сырым
    // .md (alias-резолвер отдаст её пулу доставок по alias_origin, §3.4)
    const fm = {
      id: 'mem_20260929_call_seedprobe',
      type: 'call-injection',
      title: 'w0 probe injection',
      status: 'active',
      review_state: 'accepted',
      confidence: 'medium',
      importance: 0.5,
      created_at: '2026-09-29T00:00:00.000Z',
      updated_at: '2026-09-29T00:00:00.000Z',
      created_by: 'user:unit-test',
      schema_version: 1,
      source: { kind: 'manual' },
      related: { files: [], docs: [], decisions: [] },
      tags: [],
      superseded_by: null,
      memory_class: 'working',
      truth_role: 'accepted_knowledge',
      lifetime: 'long_term',
      trigger_keywords: [keyword],
    };
    const path = join(dir, '.wolf', 'memory', 'shared', 'calls', `${fm.id}.md`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `---\n${yaml.dump(fm)}---\n\nprobe content`);
    return fm.id;
  }

  it('delivers memory with collection off and writes no raw signals', async () => {
    await seedInjection('waveprobe');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { memoryCallCommand } = await import('../../../../src/adapters/cli/commands/memory-call.js');
      await memoryCallCommand().exitOverride().parseAsync(['call', '--for', 'waveprobe'], { from: 'user' });
      expect(output.mock.calls.flat().join(' ')).toContain('w0 probe injection');
      expect(readSignals(dir)).toEqual([]);
      expect(readCallMetrics(dir)).toMatchObject({ collecting: false, rows: [] });
    } finally {
      output.mockRestore();
    }
  });

  it('P212 §5.3в: colors=true → ANSI-подсветка фасета в блоках; false/undefined → плоский текст', async () => {
    const keyword = 'colorprobe';
    await seedInjection(keyword);
    const { getCallInjections } = await import('../../../../src/app/use-cases/get-call-injections.js');
    const { MarkdownMemoryStore } = await import('../../../../src/adapters/fs/markdown-memory-store.js');
    const store = new MarkdownMemoryStore(dir);
    const clock = { now: () => new Date('2026-09-29T00:00:00.000Z') };

    // alias call-injection → note с инжектированным facet 'howto' (§5.4)
    const colored = await getCallInjections({ store, clock }, { topic: keyword, colors: true });
    expect(colored.blocks.length).toBeGreaterThan(0);
    expect(colored.blocks[0]).toContain('[\x1b[32mhowto\x1b[0m]');

    const plain = await getCallInjections({ store, clock }, { topic: keyword, colors: false });
    expect(plain.blocks[0]).toContain('[howto]');
    expect(plain.blocks[0]).not.toContain('\x1b[');

    const undef = await getCallInjections({ store, clock }, { topic: keyword });
    expect(undef.blocks[0]).toContain('[howto]');
    expect(undef.blocks[0]).not.toContain('\x1b[');
  });

  it('aggregates an opted-in call and a failed get without raw signals', async () => {
    await seedInjection('waveprobe');
    writeFileSync(join(dir, '.wolf', 'config.yaml'), 'analytics:\n  collect: true\n');
    const { memoryCallCommand } = await import('../../../../src/adapters/cli/commands/memory-call.js');
    const { memoryGetCommand } = await import('../../../../src/adapters/cli/commands/memory-get.js');
    await memoryCallCommand().exitOverride().parseAsync(['call', '--for', 'waveprobe'], { from: 'user' });
    await expect(memoryGetCommand().exitOverride().parseAsync(['mem_nope'], { from: 'user' })).rejects.toThrow(
      /Memory object not found: mem_nope/
    );
    expect(readSignals(dir)).toEqual([]);
    expect(readCallMetrics(dir).rows).toMatchObject([
      { channel: 'cli', command: 'call', calls: 1, errors: 0 },
      { channel: 'cli', command: 'get', calls: 1, errors: 1 },
    ]);
  });
});
