import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCliContainer } from '../../src/bootstrap/container.js';

let root: string;
const id = 'wiki:assignments';
const question = 'Почему растёт контекст исполнителя?';
let sources: { id: string; revision: string }[];
const create = () => ({
  action: 'create',
  id,
  type: 'fragment',
  title: 'Bounded assignment',
  summary: 'Use a fresh worker.',
  queries: [question],
  sources,
});
function apply(contributions: unknown[], author = 'agent:researcher') {
  return createCliContainer(root).wiki.run({ action: 'apply', input: { author, knowledge_delta: { contributions } } });
}
function read(action: string, params: object = {}) {
  return createCliContainer(root).wiki.run({ action, ...params });
}
async function current() {
  const view = await read('open', { id });
  if (!view || !('page' in view)) throw new Error('Expected Wiki page');
  return view.page;
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'wolf-delta-'));
  writeFileSync(join(root, 'policy.md'), '# Lifecycle\n\nUse a fresh worker per independent assignment.\n');
  const graph = createCliContainer(root).knowledge;
  const { node } = (await graph.run({ action: 'open', id: 'doc:policy.md#lifecycle' })) as {
    node: { id: string; revision: string };
  };
  sources = [{ id: node.id, revision: node.revision }];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('hands off a failed query to a fresh container, replays once and links pages', async () => {
  expect(await read('search', { query: question })).toEqual({ results: [] });
  expect(await apply([create(), create()])).toMatchObject({ results: [{ status: 'applied' }] });
  expect(await apply([create()], 'agent:second')).toMatchObject({ results: [{ status: 'duplicate' }] });
  expect(await read('search', { query: question })).toMatchObject({ results: [{ id, status: 'unreviewed' }] });
  const baseRevision = (await current()).revision;
  const alias = { action: 'alias', id, baseRevision, aliases: ['свежий агент', 'изоляция контекста'] };
  await apply([alias, { ...create(), id: 'wiki:other' }]);
  expect(await apply([{ ...alias, aliases: alias.aliases.slice().reverse() }])).toMatchObject({
    results: [{ status: 'duplicate' }],
  });
  await apply([{ action: 'link', id, target: 'wiki:other', baseRevision: (await current()).revision }]);
  await apply([
    {
      action: 'extend',
      id,
      summary: 'One independent assignment per worker.',
      sources,
      baseRevision: (await current()).revision,
    },
  ]);
  expect(await current()).toMatchObject({
    summary: 'Use a fresh worker.\n\nOne independent assignment per worker.',
    related: ['wiki:other'],
    questions: [question],
    aliases: alias.aliases,
  });
  expect(await read('status')).toEqual({ pages: 2, revisions: 5 });
  expect(
    await createCliContainer(root).knowledge.run({ action: 'links', id: 'wiki:other', type: 'related_to' })
  ).toMatchObject({ edges: [{ from: id }] });
});

it('queues corrections, disputes and gaps without changing the text or the index', async () => {
  await apply([create()]);
  const before = await current();
  for (const action of ['correct', 'dispute']) {
    const proposal = { action, id, baseRevision: before.revision, sources, reason: 'Counterexample' };
    expect(await apply([proposal])).toMatchObject({ results: [{ status: 'queued' }] });
    expect(await apply([proposal], 'agent:other')).toMatchObject({ results: [{ status: 'duplicate' }] });
  }
  await apply([{ action: 'gap', reason: 'Missing exception policy' }]);
  expect(await read('pending', { limit: 2 })).toMatchObject({
    proposals: [{ action: 'correct' }, { action: 'dispute' }],
    nextOffset: 2,
  });
  expect(await read('pending', { offset: 2 })).toMatchObject({ proposals: [{ action: 'gap' }], nextOffset: null });
  expect(await read('search', { query: 'Counterexample' })).toEqual({ results: [] });
  expect(await current()).toEqual(before);
});

it('rejects stale batches atomically and allows a correction backed by fresh evidence', async () => {
  await apply([create()]);
  const baseRevision = (await current()).revision;
  await apply([{ action: 'alias', id, baseRevision, queries: ['new wording'] }]);
  await expect(
    apply([
      { action: 'gap', reason: 'rollback' },
      { action: 'extend', id, summary: 'Added.', sources, baseRevision },
    ])
  ).rejects.toThrow(/conflict/);
  expect(await read('pending')).toMatchObject({ proposals: [] });
  writeFileSync(join(root, 'policy.md'), '# Lifecycle\n\nChanged rule.');
  const latest = (await current()).revision;
  await expect(apply([{ action: 'alias', id, baseRevision: latest, aliases: ['expired'] }])).rejects.toThrow(/changed/);
  const { node } = (await createCliContainer(root).knowledge.run({ action: 'open', id: sources[0].id })) as {
    node: { revision: string };
  };
  const updated = [{ ...sources[0], revision: node.revision }];
  await expect(
    apply([{ action: 'extend', id, baseRevision: latest, summary: 'Overwrite.', sources: updated }])
  ).rejects.toThrow(/replace/);
  expect(
    await apply([{ action: 'correct', id, baseRevision: latest, sources: updated, reason: 'Source changed' }])
  ).toMatchObject({ results: [{ status: 'queued' }] });
  expect((await current()).revision).toBe(latest);
});

it('skips empty packets and rejects ungrounded or oversized changes', async () => {
  expect(await apply([])).toEqual({ results: [] });
  for (const batch of [
    [{ ...create(), sources: [] }],
    [{ ...create(), sources: [{ ...sources[0], id: 'wiki:fake' }] }],
    Array(5).fill(create()),
    [create(), { ...create(), title: 'ambiguous' }],
    [{ ...create(), author: 'spoofed' }],
  ]) {
    await expect(apply(batch)).rejects.toThrow();
  }
  expect(existsSync(join(root, '.wolf', 'memory', 'wiki.sqlite'))).toBe(false);
});
