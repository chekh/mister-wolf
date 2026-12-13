import { expect, it, vi } from 'vitest';
import { steward } from '../../../src/app/use-cases/steward.js';

function setup() {
  const sources = [{ id: 'mem_rule' }];
  const pages = [
    { id: 'wiki:old', title: 'Old', sources, status: 'stale' },
    { id: 'wiki:region', title: 'Area', sources, partial: true },
    { id: 'wiki:dup', title: 'Area', sources },
    { id: 'wiki:noalias', title: 'Other', sources, related: [], questions: [], aliases: [] },
  ];
  const pending = [
    { key: 'one', input: { action: 'gap', reason: 'Missing' } },
    { key: 'two', input: { action: 'dispute', reason: 'Conflicting claims', sources, id: 'wiki:old' } },
  ];
  const signals = {
    getCursor: () => 0,
    dueCount: () => 3,
    duePage: () => ['lesson', 'complaint', 'note'].map((type, seq) => ({ type, seq, title: type })),
  };
  const store = { list: vi.fn(async () => [{ id: 'mem_rule', type: 'rule', status: 'active' }]) };
  const wiki = {
    index: { pendingCount: () => 2, pending: () => pending, heads: () => pages },
    inspect: async () => pages.map((page) => ({ page, status: page.status })),
  };
  const deps = { env: {}, learning: { signals, mode: 'suggest' }, store, wiki } as unknown as Parameters<
    typeof steward
  >[0];
  return { deps, store };
}
it('ranks active conflicts, stale pages, complaints, duplicates and search improvements', async () => {
  const { deps, store } = setup();
  const result = await steward(deps, { action: 'worklist', limit: 20 });
  expect(result).toMatchObject({
    items: [
      { priority: 'P0', kind: 'dispute' },
      { priority: 'P1', kind: 'stale' },
      { priority: 'P2', kind: 'complaint' },
      { priority: 'P3', kind: 'gap' },
      { kind: 'partial' },
      { kind: 'possible-duplicate', target: 'wiki:region' },
      { kind: 'lesson' },
      { kind: 'note' },
      { priority: 'P4', kind: 'search' },
    ],
  });
  expect(store.list).toHaveBeenCalledTimes(1);
  expect(await steward(deps, { action: 'worklist', skip: 2, limit: 1 })).toMatchObject({
    items: [{ kind: 'complaint' }],
    nextSkip: 3,
  });
  expect(await steward(deps, { action: 'run', trigger: 'critical' })).toMatchObject({
    dispatch: true,
    items: [{ key: 'two' }],
  });
  expect(await steward(deps, { action: 'run', trigger: 'queue', limit: 1 })).toMatchObject({
    dispatch: true,
    items: [{ key: 'two' }],
  });
});
it('respects disabled learning and Steward modes independently', async () => {
  const { deps, store } = setup();
  deps.learning.mode = 'off';
  expect(await steward(deps, { action: 'run', trigger: 'queue' })).toMatchObject({ dispatch: false, items: [] });
  expect(store.list).not.toHaveBeenCalled();
  expect(await steward(deps, { action: 'run', trigger: 'critical' })).toMatchObject({ dispatch: true });
  deps.env.WOLF_STEWARD = 'off';
  await expect(steward(deps, { action: 'review', input: { author: 'lead', reason: 'undo', undo: 1 } })).rejects.toThrow(
    /disabled/
  );
  expect(await steward(deps, { action: 'worklist' })).toMatchObject({ items: [] });
});
