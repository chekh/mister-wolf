import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MemoryLock } from '../../ports/memory-lock.port.js';
import { UserFacingError } from '../../domain/errors.js';
import { writeFileAtomic } from './markdown-memory-store.js';

type State = { token: string; key: string; until: number; outcome?: 'deferred' | 'reviewed'; evidence?: string };
export function stewardAssignment(dir: string, lock: MemoryLock, now = Date.now) {
  const file = join(dir, 'steward-assignment.json');
  async function load(): Promise<State | undefined> {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return {
    claim: (key: string, seconds: number) =>
      lock.withLock(async () => {
        const previous = await load();
        if (previous && !previous.outcome && previous.until > now())
          return { blocked: 'active', until: previous.until };
        if (previous?.outcome === 'reviewed' && previous.key === key)
          return { blocked: 'reviewed', evidence: previous.evidence };
        const state = { token: randomUUID(), key, until: now() + (seconds + 60) * 1000 };
        await writeFileAtomic(file, JSON.stringify(state));
        return state;
      }),
    finish: (token: string, outcome: 'deferred' | 'reviewed', evidence: string) =>
      lock.withLock(async () => {
        const current = await load();
        if (!current || token !== current.token || current.outcome)
          throw new UserFacingError('Missing, replaced or closed Steward assignment');
        const state = { ...current, outcome, evidence };
        await writeFileAtomic(file, JSON.stringify(state));
        return state;
      }),
  };
}
