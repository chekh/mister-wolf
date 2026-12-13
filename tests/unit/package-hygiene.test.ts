import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));

describe('package hygiene (спека §5, §7)', () => {
  it('published as mister-wolf (typo-squat guard: mr-wolf is a foreign package)', () => {
    expect(pkg.name).toBe('mister-wolf');
  });

  it('ships only dist + templates + update-map.json (sandbox and research dirs must not leak into tarball)', () => {
    // update-map.json — REQ-12 (2.19.0): карта обновления обязана быть в npm-пакете
    expect(pkg.files).toEqual(['dist', 'templates', 'update-map.json']);
  });

  it('declares Node 24 or newer for the built-in SQLite driver', () => {
    expect(pkg.engines?.node).toBe('>=24');
  });

  it('declares license and repository (npm metadata)', () => {
    expect(pkg.license).toBe('MIT');
    expect(pkg.repository?.url).toContain('github.com/chekh/mister-wolf');
  });

  it('has NO install lifecycle scripts (native deps are not our postinstall)', () => {
    const scripts = pkg.scripts ?? {};
    for (const banned of ['preinstall', 'install', 'postinstall', 'prepublish']) {
      expect(scripts[banned], `scripts.${banned} must not exist`).toBeUndefined();
    }
  });

  it('uses the Node SQLite driver without a separate native addon', () => {
    expect(pkg.dependencies['better-sqlite3']).toBeUndefined();
    expect(pkg.devDependencies['@types/better-sqlite3']).toBeUndefined();
  });

  it('depends on stable @modelcontextprotocol/server (no alpha/beta in runtime)', () => {
    const v = pkg.dependencies['@modelcontextprotocol/server'];
    expect(v).toMatch(/^\^\d+\.\d+\.\d+$/);
    expect(v).not.toMatch(/alpha|beta|rc/);
  });
});
