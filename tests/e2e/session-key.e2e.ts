import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { rmSync, existsSync } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { ensureBuilt, runCli, tmpProject, cliPath, writeLegacyInjection } from './helpers.js';

/** Спавн CLI БЕЗ WOLF_SESSION (env копируется, ключ удаляется — даже если
 * тестовый харнес выставил его, продюсер обязан сгенерировать свежий id). */
function runCliNoSession(args: string[], cwd: string): { stdout: string; stderr: string; status: number | null } {
  const env = { ...process.env };
  delete env.WOLF_SESSION;
  const result = spawnSync('node', [cliPath, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 30_000,
    env,
  });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status };
}

describe('CLI delivery sessions and telemetry', () => {
  const dirs: string[] = [];

  beforeAll(() => {
    ensureBuilt();
  });

  afterEach(() => {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function seedProject(): string {
    const dir = tmpProject();
    dirs.push(dir);
    runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], dir);
    writeLegacyInjection(dir, {
      id: 'mem_inj_session_e2e',
      title: 'Session key fixture',
      body: 'Fixture body for session-key e2e.',
      trigger_keywords: ['get', 'session'],
      created_by: 'user:e2e',
    });
    return dir;
  }

  it('delivers on fresh CLI invocations without creating telemetry files', () => {
    const dir = seedProject();
    for (let i = 0; i < 2; i++) {
      const result = runCliNoSession(['call', '--for', 'get'], dir);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Session key fixture');
    }
    const metrics = join(dir, '.wolf', 'metrics');
    expect(existsSync(join(metrics, 'session-metrics.jsonl'))).toBe(false);
    expect(existsSync(join(metrics, 'call-metrics.sqlite'))).toBe(false);
  });

  it('deduplicates across CLI processes that inherit the same WOLF_SESSION', () => {
    const dir = seedProject();
    const before = process.env.WOLF_SESSION;
    process.env.WOLF_SESSION = 'opc-e2e-inherited-p204';
    try {
      const first = runCli(['call', '--for', 'get'], dir);
      const second = runCli(['call', '--for', 'get'], dir);
      expect(first.status).toBe(0);
      expect(second.status).toBe(0);
      expect(first.stdout).toContain('Session key fixture');
      expect(second.stdout).not.toContain('Session key fixture');
    } finally {
      if (before === undefined) delete process.env.WOLF_SESSION;
      else process.env.WOLF_SESSION = before;
    }
  });
});
