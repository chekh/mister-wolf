import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { buildMcpServer } from '../../../src/adapters/mcp/mcp-server.js';
import { readCallMetrics, recordCallMetrics } from '../../../src/adapters/sqlite/call-metrics.js';
import { loadWolfConfigSync, renderConfigYaml } from '../../../src/adapters/fs/config-file.js';

type Tools = Record<
  string,
  {
    handler: (args: unknown) => Promise<unknown>;
    inputSchema: { '~standard': { validate: (v: unknown) => Promise<unknown> } };
  }
>;

function toolsOf(dir: string): Tools {
  return (buildMcpServer(dir) as unknown as { _registeredTools: Tools })._registeredTools;
}

describe('bounded call metrics', () => {
  let dir: string;
  let database: string;
  let config: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-call-metrics-'));
    database = join(dir, '.wolf', 'metrics', 'call-metrics.sqlite');
    config = join(dir, '.wolf', 'config.yaml');
    mkdirSync(join(dir, '.wolf'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates no metrics files on default MCP calls', async () => {
    const tools = toolsOf(dir);
    await tools.list.handler({});
    expect(readCallMetrics(dir)).toMatchObject({ collecting: false, rows: [] });
    expect(existsSync(join(dir, '.wolf', 'metrics'))).toBe(false);
  });

  it('counts valid and invalid calls once, preserves validation and records no raw data', async () => {
    writeFileSync(config, 'analytics:\n  collect: true\n  thresholds:\n    new_days: 4\n');
    writeFileSync(config, renderConfigYaml(loadWolfConfigSync(dir)));
    expect(loadWolfConfigSync(dir)?.analytics).toMatchObject({ collect: true, thresholds: { newDays: 4 } });
    const tools = toolsOf(dir);
    const schema = tools.add.inputSchema['~standard'];
    expect(
      await schema.validate({
        type: 'thread',
        title: 'Private title',
        createdBy: 'user:cli',
        goal: 'g',
        currentState: 's',
        nextSteps: ['a'],
      })
    ).toMatchObject({ value: { current_state: 's', next_steps: ['a'] } });
    expect(readCallMetrics(dir).rows).toEqual([]);
    await tools.add.handler({ type: 'lesson', title: 'Private title', createdBy: 'user:cli' });
    expect(await schema.validate({ type: 'lesson' })).toHaveProperty('issues');
    await expect(tools.add.handler({ type: 'thread', title: 'Missing goal', createdBy: 'user:cli' })).rejects.toThrow(
      /goal/
    );
    const report = readCallMetrics(dir);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ channel: 'mcp', command: 'add', calls: 3, errors: 2 });
    expect(JSON.stringify(report)).not.toContain('Private title');
    expect(existsSync(join(dir, '.wolf', 'metrics', 'session-metrics.jsonl'))).toBe(false);

    writeFileSync(config, 'analytics:\n  collect: false\n');
    await tools.add.handler({ type: 'lesson', title: 'After disabling', createdBy: 'user:cli' });
    expect(readCallMetrics(dir)).toEqual({ ...report, collecting: false });
  });

  it('updates additive totals and reuses slots after advancing past the retention window', () => {
    writeFileSync(config, 'analytics:\n  collect: true\n');
    const start = Date.UTC(2026, 8, 1);
    for (let day = 0; day < 40; day++) {
      const now = start + day * 86_400_000;
      recordCallMetrics(dir, 'cli', 'list', 'ok', 10, now);
      recordCallMetrics(dir, 'cli', 'list', 'error', 5, now);
    }
    const report = readCallMetrics(dir, Date.UTC(2026, 9, 10));
    expect(report.rows).toHaveLength(30);
    expect(report.rows[0]).toMatchObject({
      date: '2026-09-11',
      calls: 2,
      errors: 1,
      duration_ms_total: 15,
      duration_ms_max: 10,
    });
    expect(readCallMetrics(dir, Date.UTC(2026, 10, 10)).rows).toEqual([]);

    const db = new DatabaseSync(database, { readOnly: true });
    try {
      expect(db.prepare('SELECT count(*) AS count FROM daily_calls').get()).toEqual({ count: 30 });
    } finally {
      db.close();
    }
  });
});
