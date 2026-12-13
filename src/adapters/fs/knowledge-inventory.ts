import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { IGNORED_DIRS } from './heuristic-project-scanner.js';

type Directory = [path: string, stamp: string];

function stamp(dir: string): string | null {
  try {
    const s = lstatSync(dir, { throwIfNoEntry: false });
    return s?.isDirectory() ? [s.dev, s.ino, s.mtimeMs, s.ctimeMs].join(':') : null;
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
