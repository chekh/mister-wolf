import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cliPath, ensureBuilt, repoRoot, runCli } from './helpers.js';

const BUDGET_MS = 1000;
const WARMUP = 2;
const RUNS = 7;

function median(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function measure(args: string[], cwd: string): number[] {
  for (let i = 0; i < WARMUP; i++) {
    const warm = runCli(args, cwd);
    expect(warm.status, warm.stderr).toBe(0);
  }
  const samples: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const start = process.hrtime.bigint();
    const result = runCli(args, cwd);
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    expect(result.status, result.stderr).toBe(0);
    samples.push(elapsedMs);
  }
  return samples;
}

describe('wolf tool find perf (NFR-02)', () => {
  let project: string;

  beforeAll(() => {
    ensureBuilt();
    project = mkdtempSync(join(tmpdir(), 'wolf-tool-perf-'));
    const seed = spawnSync(
      process.execPath,
      [join(repoRoot, 'tests/perf/seed-perf-project.mjs'), '--cli', cliPath, '--project', project, '--cards', '100'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 }
    );
    expect(seed.status, seed.stderr).toBe(0);
  });

  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('median of 7 warm CLI spawns for tool find is within the 1000 ms budget', () => {
    const samples = measure(['tool', 'find', 'tool-037'], project);
    const med = median(samples);
    expect(med, `samples=${samples.map((s) => s.toFixed(1)).join(',')}`).toBeLessThanOrEqual(BUDGET_MS);
    const found = runCli(['tool', 'find', 'tool-037'], project);
    expect(found.status).toBe(0);
    expect(found.stdout).toContain('Tool: tool-037 (mem_perf_tool_037)');
  });

  it('existing wolf search stays within the same warm-spawn budget on the fixture', () => {
    const samples = measure(['search', 'tool-037'], project);
    const med = median(samples);
    expect(med, `samples=${samples.map((s) => s.toFixed(1)).join(',')}`).toBeLessThanOrEqual(BUDGET_MS);
    const searched = runCli(['search', 'tool-037'], project);
    expect(searched.status).toBe(0);
    expect(searched.stdout).toContain('mem_perf_tool_037');
  });
});
