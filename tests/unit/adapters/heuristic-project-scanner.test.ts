import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FsFileSystem } from '../../../src/adapters/fs/fs-file-system.js';
import { HeuristicProjectScanner } from '../../../src/adapters/fs/heuristic-project-scanner.js';

describe('HeuristicProjectScanner', () => {
  let tempDir: string;
  let scanner: HeuristicProjectScanner;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wolf-scan-'));
    scanner = new HeuristicProjectScanner(new FsFileSystem());
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('scans a project, ignores node_modules, and returns sorted metadata', async () => {
    fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'node_modules', 'foo'), { recursive: true });

    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'test-proj', dependencies: { zod: '^3' } }),
      'utf-8'
    );
    fs.writeFileSync(path.join(tempDir, 'src', 'index.ts'), 'export {}', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'README.md'), '# Test', 'utf-8');

    const snapshot = await scanner.scan(tempDir);

    expect(snapshot.projectName).toBe('test-proj');
    expect(snapshot.root).toBe('.');
    expect(snapshot.summary.languages).toContain('ts');
    expect(snapshot.summary.dependencies).toContain('zod');
    expect(snapshot.summary.configFiles).toContain('package.json');
    expect(snapshot.summary.topLevelDirectories).toEqual(['src']);
    expect(snapshot.summary.entryPoints).toContain('src/index.ts');
    expect(snapshot.files.map((f) => f.path)).toEqual(
      snapshot.files
        .map((f) => f.path)
        .slice()
        .sort((a, b) => a.localeCompare(b))
    );
    expect(snapshot.files.map((f) => f.path)).not.toContain(expect.stringContaining('node_modules'));
    expect(snapshot.summary.fileCount).toBe(3);
  });

  it('respects .gitignore: ignored files and directories stay out of the snapshot', async () => {
    fs.mkdirSync(path.join(tempDir, 'build'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'docs', 'internal'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, '.gitignore'), 'build/\ndocs/internal/\n*.log\n', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'build', 'out.md'), '# build', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'docs', 'internal', 'secret.md'), '# secret', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'debug.log'), 'log', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'keep.md'), '# keep', 'utf-8');

    const snapshot = await scanner.scan(tempDir);
    const paths = snapshot.files.map((f) => f.path);

    expect(paths).toContain('keep.md');
    expect(paths).not.toContain('debug.log');
    expect(paths).not.toContain(expect.stringContaining('build'));
    expect(snapshot.markdownPaths).toContain('keep.md');
    expect(snapshot.markdownPaths).not.toContain('docs/internal/secret.md');
  });

  it('nested .gitignore negation overrides a parent file pattern', async () => {
    fs.mkdirSync(path.join(tempDir, 'vendor'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, '.gitignore'), 'draft-*.md\n', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'vendor', '.gitignore'), '!draft-final.md\n', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'draft-x.md'), '# draft', 'utf-8');
    fs.writeFileSync(path.join(tempDir, 'vendor', 'draft-final.md'), '# final', 'utf-8');

    const snapshot = await scanner.scan(tempDir);
    const paths = snapshot.files.map((f) => f.path);

    expect(paths).not.toContain('draft-x.md');
    expect(paths).toContain('vendor/draft-final.md');
  });
});
