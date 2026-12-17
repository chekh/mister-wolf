import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MemoryLock } from '../../ports/memory-lock.port.js';
import { UserFacingError } from '../../domain/errors.js';
import { writeFileAtomic } from './markdown-memory-store.js';
import type { StewardReviewedRecord, StewardSignalRecord } from '../../domain/steward-signal.js';

type State = {
  token: string;
  key: string;
  until: number;
  outcome?: 'deferred' | 'reviewed';
  evidence?: string;
  signals?: StewardSignalRecord[];
  reviewed?: StewardReviewedRecord[];
};

export interface StewardAssignmentView {
  key: string;
  until: number;
  outcome?: 'deferred' | 'reviewed';
  evidence?: string;
}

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
    claim: (key: string, seconds: number, signals?: StewardSignalRecord[]) =>
      lock.withLock(async () => {
        const previous = await load();
        if (previous && !previous.outcome && previous.until > now())
          return { blocked: 'active', until: previous.until };
        if (previous?.outcome === 'reviewed' && previous.key === key)
          return { blocked: 'reviewed', evidence: previous.evidence };
        const state: State = {
          token: randomUUID(),
          key,
          until: now() + (seconds + 60) * 1000,
          ...(signals && signals.length > 0 ? { signals } : {}),
          ...(previous?.reviewed && previous.reviewed.length > 0 ? { reviewed: previous.reviewed } : {}),
        };
        await writeFileAtomic(file, JSON.stringify(state));
        return { token: state.token, key: state.key, until: state.until };
      }),
    finish: (token: string, outcome: 'deferred' | 'reviewed', evidence: string) =>
      lock.withLock(async () => {
        const current = await load();
        if (!current || token !== current.token || current.outcome)
          throw new UserFacingError('Missing, replaced or closed Steward assignment');
        const reviewed = [...(current.reviewed ?? [])];
        if (outcome === 'reviewed' && current.signals) {
          const at = new Date(now()).toISOString();
          for (const signal of current.signals) {
            if (reviewed.some((entry) => entry.identity === signal.identity)) continue;
            reviewed.push({ ...signal, evidence, reviewedAt: at });
          }
        }
        const state: State = {
          ...current,
          outcome,
          evidence,
          ...(reviewed.length > 0 ? { reviewed } : {}),
        };
        await writeFileAtomic(file, JSON.stringify(state));
        return {
          token: state.token,
          key: state.key,
          until: state.until,
          outcome: state.outcome,
          evidence: state.evidence,
        };
      }),
    reviewed: async (): Promise<Set<string>> => {
      const current = await load();
      return new Set((current?.reviewed ?? []).map((entry) => entry.identity));
    },
    last: async (): Promise<StewardAssignmentView | undefined> => {
      const current = await load();
      if (!current) return undefined;
      return {
        key: current.key,
        until: current.until,
        ...(current.outcome ? { outcome: current.outcome } : {}),
        ...(current.evidence ? { evidence: current.evidence } : {}),
      };
    },
  };
}
