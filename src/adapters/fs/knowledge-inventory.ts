import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IGNORED_DIRS } from './heuristic-project-scanner.js';

type Directory = [path: string, stamp: string];

function stamp(dir: string): string | null {
  try {
    const s = lstatSync(dir, { throwIfNoEntry: false });
    if (!s?.isDirectory()) return null;
    const ignore = lstatSync(join(dir, '.gitignore'), { throwIfNoEntry: false });
    return [s.dev, s.ino, s.mtimeMs, s.ctimeMs, ignore?.mtimeMs, ignore?.ctimeMs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw error;
  }
}

// The 3.8.0 signature is a newline-delimited string. Upgrade on the next live read.
export function directoriesCurrent(root: string, signature: string): boolean {
  if (!signature.startsWith('[[')) return false;
  const directories = JSON.parse(signature) as Directory[];
  return directories.every(([dir, expected]) => stamp(join(root, dir)) === expected);
}

export function directorySignature(root: string): string | null {
  const directories: Directory[] = [];
  const pending = ['.'];
  while (pending.length) {
    const dir = pending.pop()!;
    const path = join(root, dir);
    const before = stamp(path);
    if (!before) return null;
    directories.push([dir, before]);
    try {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) pending.push(join(dir, entry.name));
      }
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw error;
    }
  }
  return JSON.stringify(directories);
}

// Private, explicit allowlist. Cache invalidation includes removal of the list.
export function enrolledProjects(root: string): string[] {
  const file = join(root, '.wolf', 'knowledge-projects.json');
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return [];
  if (!st.isFile() || st.size > 65536) throw new Error('Invalid knowledge project list');
  const names: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    !Array.isArray(names) ||
    names.some((n) => typeof n !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(n) || IGNORED_DIRS.has(n))
  )
    throw new Error('Expected direct project directory names in knowledge-projects.json');
  return [...new Set<string>(names)].filter((name) =>
    [join(root, name), join(root, name, 'docs')].every((p) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory())
  );
}
