import { describe, expect, it, vi } from 'vitest';
import { resolveObjects } from '../../../src/app/use-cases/object-resolver.js';
import { isSqliteBusy, withWriteRetry } from '../../../src/adapters/sqlite/sqlite-connection.js';
import type { MemoryObject } from '../../../src/domain/schemas/memory-object-schema.js';
import type { SearchIndex } from '../../../src/ports/search-index.port.js';

const object = (id: string, status = 'active'): MemoryObject => ({
  id,
  type: 'decision',
  title: id,
  status: status as MemoryObject['status'],
  review_state: 'accepted',
  confidence: 'high',
  importance: 0.5,
  created_at: '2026-12-14T09:00:00.000Z',
  updated_at: '2026-12-14T09:00:00.000Z',
  created_by: 'user:test',
  schema_version: 1,
  source: { kind: 'manual' },
  related: { files: [], docs: [], decisions: [] },
  tags: [],
  superseded_by: null,
  body: '',
});

function fakeIndex(present: Record<string, MemoryObject>): SearchIndex {
  return {
    rebuild: async () => {},
    indexObject: async () => {},
    removeObject: async () => {},
    search: async () => [],
    getByIds: async (ids) => new Map(ids.map((id) => [id, present[id] ?? null])),
    edgeOriginsForTargets: async () => [],
    edgesTouching: async () => [],
    hasMemoryEdgeTo: async () => false,
    linkedSignalTargets: async () => [],
    reviewSummariesForTargets: async () => new Map(),
    listBindings: async () => [],
  };
}

describe('resolveObjects (design §3.3)', () => {
  it('resolves from the index without touching the store', async () => {
    const store = { get: vi.fn(async () => null), list: vi.fn(async () => []) } as never;
    const resolved = await resolveObjects(['mem_a', 'mem_b'], fakeIndex({ mem_a: object('mem_a') }), store);
    expect(resolved.get('mem_a')?.id).toBe('mem_a');
    expect(resolved.has('mem_b')).toBe(false);
    expect((store as { list: { mock: { calls: unknown[] } } }).list.mock.calls).toHaveLength(0);
  });

  it('applies the live filter and falls back to point store.get within the cap', async () => {
    const gets: string[] = [];
    const store = {
      get: vi.fn(async (id: string) => {
        gets.push(id);
        return object(id, 'proposed');
      }),
    } as never;
    const resolved = await resolveObjects(
      ['mem_superseded', 'mem_proposed'],
      fakeIndex({ mem_superseded: object('mem_superseded', 'superseded') }),
      store,
      {}
    );
    // The index hit is dropped by the live filter; the miss falls back to store.get.
    expect(resolved.has('mem_superseded')).toBe(false);
    expect(resolved.has('mem_proposed')).toBe(false);
    expect(gets).toEqual(['mem_proposed']);
  });

  it('caps the store.get fallback and merges into an existing map', async () => {
    const store = {
      get: vi.fn(async (id: string) => object(id)),
      list: async () => [],
    } as never;
    const index = fakeIndex({});
    const into = new Map<string, MemoryObject>([['mem_known', object('mem_known')]]);
    const ids = Array.from({ length: 70 }, (_, i) => `mem_x${i}`);
    const resolved = await resolveObjects(ids, index, store, { into });
    expect((store as { get: { mock: { calls: unknown[] } } }).get.mock.calls).toHaveLength(64);
    expect(resolved.get('mem_known')?.id).toBe('mem_known');
    expect(resolved.size).toBe(65);
  });
});

describe('withWriteRetry (REQ-A3)', () => {
  const busyError = () => Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });

  // withWriteRetry is synchronous (design §3.7): WikiIndex/learning-signal write
  // methods keep their sync API, so the pause blocks via Atomics.wait and errors
  // propagate as sync throws.
  it('retries SQLITE_BUSY with backoff and then succeeds', () => {
    let attempts = 0;
    const result = withWriteRetry(() => {
      attempts += 1;
      if (attempts < 3) throw busyError();
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  it('propagates non-busy errors immediately', () => {
    expect(() =>
      withWriteRetry(() => {
        throw new Error('constraint failed');
      })
    ).toThrow('constraint failed');
  });

  it('gives up after the last attempt', () => {
    let attempts = 0;
    expect(() =>
      withWriteRetry(() => {
        attempts += 1;
        throw busyError();
      }, [1, 1])
    ).toThrow('database is locked');
    expect(attempts).toBe(3);
  });

  it('detects extended busy codes through the low byte', () => {
    expect(isSqliteBusy(Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', errcode: 5 | (8 << 8) }))).toBe(true);
    expect(isSqliteBusy(Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', errcode: 11 }))).toBe(false);
  });
});
