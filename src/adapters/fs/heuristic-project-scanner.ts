import path from 'node:path';
import * as fs from 'node:fs/promises';
import ignore from 'ignore';
import type { FileSystem } from '../../ports/file-system.port.js';
import type { ProjectScanner } from '../../ports/project-scanner.port.js';
import type { ProjectSnapshot } from '../../domain/schemas/project-scan-schema.js';

/** One parsed .gitignore level: rules are relative to their own directory. */
interface IgnoreLevel {
  base: string; // posix relative directory path, '.' for the project root
  matcher: ReturnType<typeof ignore>;
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function relativeToBase(base: string, relPosix: string): string | null {
  if (base === '.') return relPosix;
  return relPosix.startsWith(`${base}/`) ? relPosix.slice(base.length + 1) : null;
}

/** Каталоги, исключаемые из обхода сканером (и из сигнатуры дерева). */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'coverage',
  '.coverage',
  '.wolf',
  '.codegraph',
  '.worktrees',
]);

const DOCUMENT_DIRS = new Set(['docs', 'specs', 'adr', 'plans', 'notes']);
const DOCUMENT_EXTENSIONS = new Set(['md']);

const CONFIG_FILE_NAMES = new Set([
  'package.json',
  'tsconfig.json',
  'vitest.config.ts',
  'vite.config.ts',
  'jest.config.js',
  'jest.config.ts',
  'tailwind.config.js',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  '.prettierrc',
  '.eslintrc',
]);

const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'ico',
  'webp',
  'mp3',
  'mp4',
  'wav',
  'avi',
  'mov',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'zip',
  'tar',
  'gz',
  'rar',
  '7z',
  'exe',
  'dll',
  'so',
  'dylib',
  'sqlite',
  'db',
  'wasm',
]);

const MAX_FILE_BYTES = 1024 * 1024;

export class HeuristicProjectScanner implements ProjectScanner {
  constructor(private fs: FileSystem) {}

  // The host may explicitly enroll a child project hidden by the workspace ignore.
  // Enter only its docs directory, retaining project and descendant ignore rules.
  async projectDocs(root: string): Promise<string[]> {
    const ignores: IgnoreLevel[] = [];
    await this.enterIgnoreLevel(root, '.', ignores);
    if (this.isIgnored('docs', ignores) || this.isIgnored('docs/', ignores)) return [];
    const paths: string[] = [];
    await this.walk(
      root,
      path.join(root, 'docs'),
      [],
      [],
      paths,
      new Set(),
      new Set(),
      new Set(),
      { fileCount: 0 },
      ignores
    );
    return paths.map(toPosix);
  }

  async scan(root: string): Promise<ProjectSnapshot> {
    const files: ProjectSnapshot['files'] = [];
    const docs: ProjectSnapshot['docs'] = [];
    const markdownPaths: string[] = [];
    const languages = new Set<string>();
    const configFiles = new Set<string>();
    const topLevelDirectories = new Set<string>();
    const counters = { fileCount: 0 };

    await this.walk(root, root, files, docs, markdownPaths, languages, configFiles, topLevelDirectories, counters);
    const packageJson = await this.readPackageJson(root);
    const entryPoints = this.detectEntryPoints(packageJson, files);
    const dependencies = this.extractDependencies(packageJson);
    const projectName = typeof packageJson?.name === 'string' ? packageJson.name : path.basename(root);

    return {
      projectName,
      root: '.',
      branch: await this.currentBranch(root),
      commit: await this.currentCommit(root),
      generatedAt: new Date().toISOString(),
      summary: {
        languages: [...languages].sort(),
        entryPoints: entryPoints.sort(),
        configFiles: [...configFiles].sort(),
        dependencies: dependencies.sort(),
        topLevelDirectories: [...topLevelDirectories].sort(),
        fileCount: counters.fileCount,
      },
      files: files.sort((a, b) => a.path.localeCompare(b.path)),
      markdownPaths: markdownPaths.sort(),
      docs: docs.sort((a, b) => a.path.localeCompare(b.path)),
    };
  }

  private async walk(
    root: string,
    current: string,
    files: ProjectSnapshot['files'],
    docs: ProjectSnapshot['docs'],
    markdownPaths: string[],
    languages: Set<string>,
    configFiles: Set<string>,
    topLevelDirectories: Set<string>,
    counters: { fileCount: number },
    ignores: IgnoreLevel[] = []
  ): Promise<void> {
    const currentRel = toPosix(path.relative(root, current) || '.');
    const entered = await this.enterIgnoreLevel(current, currentRel, ignores);
    try {
      const entries = await this.fs.listDirectory(current);

      for (const entry of entries) {
        if (entry.isSymbolicLink) continue;
        const rel = path.relative(root, entry.path);
        const depth = rel.split(path.sep).length;
        const relPosix = toPosix(rel);

        if (entry.isDirectory) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          if (this.isIgnored(relPosix, ignores) || this.isIgnored(relPosix + '/', ignores)) continue;
          if (depth === 1) topLevelDirectories.add(entry.name);
          await this.walk(
            root,
            entry.path,
            files,
            docs,
            markdownPaths,
            languages,
            configFiles,
            topLevelDirectories,
            counters,
            ignores
          );
        } else {
          if (this.isIgnored(relPosix, ignores)) continue;
          const ext = path.extname(entry.name).slice(1).toLowerCase();
          if (ext === 'md' || ext === 'markdown' || ext === 'mdx') markdownPaths.push(rel);
          if (entry.size > MAX_FILE_BYTES) continue;
          if (BINARY_EXTENSIONS.has(ext)) continue;

          files.push({ path: rel, extension: ext || undefined, size: entry.size });
          counters.fileCount++;

          if (ext) languages.add(ext);
          if (CONFIG_FILE_NAMES.has(entry.name)) configFiles.add(rel);

          if (this.isProjectDocument(rel, ext)) {
            const title = (await this.inferDocumentTitle(root, rel)) ?? entry.name;
            docs.push({ path: rel, title });
          }
        }
      }
    } finally {
      // keep the stack a strict ancestor chain: sibling subtrees must not see
      // each other's levels, and lookups stay O(depth) instead of O(visited)
      if (entered) ignores.pop();
    }
  }

  /**
   * Stack one .gitignore level (if present) for the directory being entered.
   * Rules apply relative to their own directory; deeper levels take precedence.
   */
  private async enterIgnoreLevel(dir: string, rel: string, ignores: IgnoreLevel[]): Promise<boolean> {
    let raw: string | null = null;
    try {
      raw = await this.fs.readSmallTextFile(path.join(dir, '.gitignore'));
    } catch {
      return false; // unreadable .gitignore — scan proceeds without this level
    }
    if (!raw) return false;
    const matcher = ignore();
    matcher.add(raw);
    ignores.push({ base: rel, matcher });
    return true;
  }

  /** Deepest .gitignore level that decides wins (git negation precedence). */
  private isIgnored(relPosix: string, ignores: IgnoreLevel[]): boolean {
    for (let i = ignores.length - 1; i >= 0; i--) {
      const rel = relativeToBase(ignores[i].base, relPosix);
      if (rel === null) continue;
      const verdict = ignores[i].matcher.test(rel);
      if (verdict.ignored) return true;
      if (verdict.unignored) return false;
    }
    return false;
  }

  private isProjectDocument(rel: string, ext: string): boolean {
    if (!DOCUMENT_EXTENSIONS.has(ext)) return false;
    const parts = rel.split(path.sep);
    if (parts.length === 1) return true;
    return DOCUMENT_DIRS.has(parts[0]);
  }

  private async inferDocumentTitle(root: string, rel: string): Promise<string | null> {
    const content = await this.fs.readSmallTextFile(path.join(root, rel));
    if (!content) return null;
    const firstLine = content.split('\n')[0]?.trim() ?? '';
    const match = firstLine.match(/^#+\s*(.+)$/);
    return match?.[1].trim() ?? null;
  }

  private async readPackageJson(root: string): Promise<Record<string, unknown> | null> {
    const raw = await this.fs.readSmallTextFile(path.join(root, 'package.json'));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private detectEntryPoints(packageJson: Record<string, unknown> | null, files: ProjectSnapshot['files']): string[] {
    const entries: string[] = [];

    if (packageJson) {
      if (typeof packageJson.main === 'string') entries.push(packageJson.main);

      const bin = packageJson.bin;
      if (typeof bin === 'string') entries.push(bin);
      if (typeof bin === 'object' && bin !== null) {
        for (const value of Object.values(bin)) {
          if (typeof value === 'string') entries.push(value);
        }
      }
    }

    const candidates = ['src/index.ts', 'src/index.js', 'src/bootstrap/cli.ts', 'src/bootstrap/cli.js'];
    for (const candidate of candidates) {
      if (files.some((file) => file.path === candidate)) entries.push(candidate);
    }

    const cleaned = entries
      .map((entry) => entry.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'))
      .filter((entry) => !entry.startsWith('dist/'));

    return [...new Set(cleaned)];
  }

  private extractDependencies(packageJson: Record<string, unknown> | null): string[] {
    if (!packageJson) return [];
    const deps = [
      ...Object.keys((packageJson.dependencies as Record<string, unknown>) ?? {}),
      ...Object.keys((packageJson.devDependencies as Record<string, unknown>) ?? {}),
    ];
    return [...new Set(deps)];
  }

  private async currentBranch(root: string): Promise<string | undefined> {
    const head = await this.readGitHead(root);
    if (!head) return undefined;
    const refMatch = head.match(/ref: refs\/heads\/(\S+)/);
    return refMatch?.[1];
  }

  private async currentCommit(root: string): Promise<string | undefined> {
    const head = await this.readGitHead(root);
    if (!head) return undefined;
    const refMatch = head.match(/ref: (\S+)/);
    if (refMatch) {
      const gitDir = await this.resolveGitDir(root);
      const commit = await this.fs.readSmallTextFile(path.join(gitDir, refMatch[1]));
      return commit?.trim() ?? undefined;
    }
    return head.trim();
  }

  private async resolveGitDir(root: string): Promise<string> {
    const gitPath = path.join(root, '.git');
    const stat = await this.safeStat(gitPath);
    if (stat?.isFile()) {
      const content = await this.fs.readSmallTextFile(gitPath);
      const match = content?.match(/^gitdir: (.+)$/m);
      if (match) {
        const resolved = path.resolve(root, match[1].trim());
        return resolved;
      }
    }
    return gitPath;
  }

  private async readGitHead(root: string): Promise<string | null> {
    const gitDir = await this.resolveGitDir(root);
    return this.fs.readSmallTextFile(path.join(gitDir, 'HEAD'));
  }

  private async safeStat(filePath: string): Promise<{ isFile(): boolean; isDirectory(): boolean } | null> {
    try {
      const entries = await this.fs.listDirectory(path.dirname(filePath));
      const entry = entries.find((e) => e.path === filePath);
      if (!entry) return null;
      return {
        isFile: () => !entry.isDirectory,
        isDirectory: () => entry.isDirectory,
      };
    } catch {
      return null;
    }
  }
}

/**
 * Сигнатура дерева проекта для кэша скана (T013).
 * Инвалидация: mtime КАТАЛОГОВ меняется при добавлении/удалении/переименовании
 * файлов; контентные правки существующих файлов НЕ инвалидируют — brief зависит
 * только от множества путей, package.json-зависимостей и ветки/коммита.
 * .git/HEAD ловит переключение ветки; package.json (mtime+size) — смену зависимостей.
 */
export async function projectTreeSignature(root: string): Promise<string> {
  const parts: string[] = [];
  await collectDirSignature(root, root, parts);
  parts.sort();

  const pkg = await statOf(path.join(root, 'package.json'));
  if (pkg) parts.push(`package.json:${pkg.mtimeMs}:${pkg.size}`);

  const head = await statOf(await resolveGitHeadPath(root));
  if (head) parts.push(`git-HEAD:${head.mtimeMs}`);

  return parts.join('\n');
}

async function collectDirSignature(root: string, current: string, parts: string[]): Promise<void> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const stat = await fs.stat(current);
  parts.push(`${path.relative(root, current) || '.'}:${stat.mtimeMs}`);
  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
    await collectDirSignature(root, path.join(current, entry.name), parts);
  }
}

async function resolveGitHeadPath(root: string): Promise<string> {
  const gitPath = path.join(root, '.git');
  const gitStat = await statOf(gitPath);
  if (gitStat?.isFile) {
    // worktree: .git — файл с gitdir: <путь>
    try {
      const content = await fs.readFile(gitPath, 'utf-8');
      const match = content.match(/^gitdir: (.+)$/m);
      if (match) return path.join(path.resolve(root, match[1].trim()), 'HEAD');
    } catch {
      // fallthrough
    }
  }
  return path.join(gitPath, 'HEAD');
}

async function statOf(p: string): Promise<{ mtimeMs: number; size: number; isFile: boolean } | null> {
  try {
    const st = await fs.stat(p);
    return { mtimeMs: st.mtimeMs, size: st.size, isFile: st.isFile() };
  } catch {
    return null;
  }
}
