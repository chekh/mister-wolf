import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

let dirs: string[] = [];

beforeAll(() => {
  ensureBuilt();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function initProject(): string {
  const dir = tmpProject();
  dirs.push(dir);
  expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], dir).status).toBe(0);
  return dir;
}

function writeScript(dir: string, rel: string, content = 'print("ok")\n'): string {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
  return rel;
}

describe('wolf tool 4.1.2 patch fixes', () => {
  it('expose refuses to overwrite a user SKILL.md larger than 1 MiB', () => {
    const dir = initProject();
    const script = writeScript(dir, 'scripts/bigskill.py', 'print("big")\n');
    const registered = runCli(
      ['tool', 'register', script, '--name', 'bigskill', '--language', 'python', '--force'],
      dir
    );
    expect(registered.status, registered.stderr).toBe(0);
    const skillPath = join(dir, '.opencode', 'skills', 'bigskill', 'SKILL.md');
    mkdirSync(dirname(skillPath), { recursive: true });
    const big = `---\nname: bigskill\n---\n${'x'.repeat(1024 * 1024 + 16)}`;
    writeFileSync(skillPath, big, 'utf-8');

    const refused = runCli(['tool', 'expose', 'bigskill'], dir);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('user-owned skill');
    expect(readFileSync(skillPath, 'utf-8')).toBe(big);
  });

  it('upgrade refreshes the stale tool search projection without wolf rebuild-index', () => {
    const dir = initProject();
    const resource = writeScript(dir, 'scripts/unique_related_resource.py', 'print("resource")\n');
    const script = writeScript(dir, 'scripts/mt5_report.py', 'print("mt5")\n');
    const registered = runCli(
      ['tool', 'register', script, '--name', 'mt5-report', '--language', 'python', '--resource', resource, '--force'],
      dir
    );
    expect(registered.status, registered.stderr).toBe(0);

    const indexFile = join(dir, '.wolf', 'cache', 'index.sqlite');
    const db = new DatabaseSync(indexFile);
    try {
      db.prepare(`UPDATE memory_search SET tool_fields = '' WHERE type = 'tool'`).run();
      db.prepare(`UPDATE memory_edges_meta SET value = '1' WHERE key = 'projection_version'`).run();
    } finally {
      db.close();
    }

    const found = runCli(['tool', 'find', 'unique_related_resource'], dir);
    expect(found.status, found.stderr).toBe(0);
    expect(found.stdout).toContain('Tool: mt5-report');
  });
});
