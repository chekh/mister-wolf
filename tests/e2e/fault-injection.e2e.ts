import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { rmSync, writeFileSync, readFileSync, appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

describe('call metrics on errors and legacy analytics compatibility', () => {
  const dirs: string[] = [];

  beforeAll(() => {
    ensureBuilt();
  });

  afterEach(() => {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('counts domain failures once with collection enabled', () => {
    const dir = tmpProject();
    dirs.push(dir);
    expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], dir).status).toBe(0);

    appendFileSync(join(dir, '.wolf', 'config.yaml'), '\nanalytics:\n  collect: true\n');
    const result = runCli(['add', '--type', 'note', '--title', 'broken note', '--facet', 'bogus'], dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/facet/);

    const out = runCli(['analytics', '--view', 'telemetry', '--json'], dir);
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({
      collecting: true,
      rows: [{ command: 'add', calls: 1, errors: 1 }],
    });
  });

  it('старые jsonl-строки (v1, без новых полей) читаются без ошибок', () => {
    const dir = tmpProject();
    dirs.push(dir);
    expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], dir).status).toBe(0);

    // до-волновая v1-строка mcp_call: только поля ранних версий
    const metricsDir = join(dir, '.wolf', 'metrics');
    mkdirSync(metricsDir, { recursive: true });
    const legacyLine = JSON.stringify({
      ts: '2026-09-01T00:00:00.000Z',
      event: 'mcp_call',
      session_id: null,
      gen_ai: { modelID: null, agent: null },
      orchestration: { task: null, actor: 'system:wolf' },
      outcome: 'ok',
      tool_name: 'list',
      duration_ms: 5,
      detail: { method: 'list' },
    });
    writeFileSync(join(metricsDir, 'session-metrics.jsonl'), legacyLine + '\n');

    // A regular call leaves historical data intact.
    expect(runCli(['list'], dir).status).toBe(0);
    const out = runCli(['analytics', '--view', 'acceptance', '--json'], dir);
    expect(out.status).toBe(0);
    const payload = JSON.parse(out.stdout) as {
      acceptance: { dataQuality: { malformedLines: number }; toolCalls: { tool: string; calls: number }[] };
    };
    expect(payload.acceptance.dataQuality.malformedLines).toBe(0);
    expect(readFileSync(join(metricsDir, 'session-metrics.jsonl'), 'utf-8')).toBe(legacyLine + '\n');
    const listRow = payload.acceptance.toolCalls.find((t) => t.tool === 'list');
    expect(listRow?.calls).toBe(1);
  });
});
