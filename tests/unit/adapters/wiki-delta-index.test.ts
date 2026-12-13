import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WikiIndex } from '../../../src/adapters/sqlite/wiki-index.js';
import type { PreparedDelta, WikiContribution } from '../../../src/domain/wiki.js';

const page: WikiContribution = {
  id: 'wiki:dispatch',
  author: 'agent:first',
  type: 'topic',
  title: 'Dispatch',
  summary: 'Start a new executor.',
  keywords: [],
  questions: [],
  aliases: [],
  related: [],
  sources: [{ id: 'mem_first', revision: 'a'.repeat(64) }],
  partial: false,
  conflicted: false,
};
const create: PreparedDelta = { key: 'create', author: page.author, action: 'create', input: page, page };
const gap: PreparedDelta = {
  key: 'gap',
  author: 'agent:second',
  action: 'gap',
  input: { reason: 'Missing details on retries.' },
};
let root: string;
let file: string;
let index: WikiIndex;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wolf-deltas-'));
  file = join(root, 'wiki.sqlite');
  index = new WikiIndex(file);
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

it('upgrades a 3.9.0 database only on a real delta and preserves existing history and schema version', () => {
  expect(index.receipt(gap.key)).toBeNull();
  expect(index.pending(10, 0)).toEqual([]);
  expect(index.applyDelta([])).toEqual([]);
  expect(existsSync(file)).toBe(false);
  const old = index.save(page);
  expect(index.receipt(gap.key)).toBeNull();
  expect(index.pending(10, 0)).toEqual([]);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='wiki_deltas'").get()).toBeUndefined();
    const [receipt] = index.applyDelta([gap]);
    expect(receipt).toEqual({ key: gap.key, action: 'gap', status: 'queued' });
    expect(index.receipt(gap.key)).toEqual(receipt);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(index.history(page.id, 10, 0)).toEqual([old]);
    expect(index.search('dispatch', 1)).toEqual([old]);
  } finally {
    db.close();
  }
});

it('deduplicates within one batch and across agents before checking the revision', () => {
  const [first, repeated] = index.applyDelta([create, create]);
  const old = index.get(page.id)!;
  expect(first).toEqual({ key: create.key, action: 'create', id: old.id, revision: old.revision, status: 'applied' });
  expect(repeated).toEqual({ ...first, status: 'duplicate' });
  const edit = {
    ...create,
    key: 'edit',
    action: 'alias',
    page: { ...page, baseRevision: old.revision, aliases: ['lifecycle'] },
  };
  const [edited] = index.applyDelta([edit]);
  const other = new WikiIndex(file);
  expect(other.applyDelta([{ ...edit, author: 'agent:other' }])).toEqual([{ ...edited, status: 'duplicate' }]);
  expect(other.receipt(create.key)).toEqual(first);
  expect(other.receipt(edit.key)).toEqual(edited);
  expect(other.search('lifecycle', 1)[0].revision).toBe(edited.revision);
  expect(other.pending(10, 0)).toEqual([]);
  expect(other.status()).toEqual({ pages: 1, revisions: 2 });
  expect(() => other.applyDelta([{ ...create, key: 'different' }])).toThrow(/revision conflict/);
  expect(other.receipt('different')).toBeNull();
});

it('keeps proposals in commit order without editing Wiki and guards initial acceptance against stale pages', () => {
  const { id, revision } = index.save(page);
  const dispute = {
    ...gap,
    action: 'dispute',
    key: 'dispute',
    guard: { id, revision },
    input: { id, baseRevision: revision, reason: 'Contradictory inputs.' },
  };
  const [receipt] = index.applyDelta([dispute, gap, gap]);
  expect(receipt).toEqual({ key: 'dispute', action: 'dispute', status: 'queued', id, revision });
  expect(index.pending(1, 0)).toEqual([
    {
      key: dispute.key,
      author: dispute.author,
      action: dispute.action,
      input: dispute.input,
      createdAt: expect.any(String),
    },
  ]);
  expect(index.pending(10, 1)).toEqual([{ ...gap, createdAt: expect.any(String) }]);
  expect(index.pending(1, 2)).toEqual([]);
  expect(index.status()).toEqual({ pages: 1, revisions: 1 });
  index.save({ ...page, baseRevision: revision, summary: 'Updated.' });
  expect(index.applyDelta([dispute])).toEqual([{ ...receipt, status: 'duplicate' }]);
  expect(() => index.applyDelta([{ ...dispute, key: 'new' }])).toThrow(/revision conflict/);
  expect(index.pending(10, 0)).toHaveLength(2);
});

it('rolls back queued feedback, receipts, graph, page and search state together after a late conflict', () => {
  const old = index.save(page);
  const edit = {
    ...create,
    key: 'edit',
    action: 'extend',
    page: { ...page, summary: 'Replacement.', baseRevision: old.revision, related: ['wiki:link'] },
  };
  const stale = { ...gap, key: 'stale', action: 'correct', guard: { id: old.id, revision: old.revision } };
  expect(() => index.applyDelta([gap, edit, stale])).toThrow(/revision conflict/);
  expect(index.receipt(gap.key)).toBeNull();
  expect(index.receipt(edit.key)).toBeNull();
  expect(index.pending(10, 0)).toEqual([]);
  expect(index.get(page.id)).toEqual(old);
  expect(index.search('replacement', 1)).toEqual([]);
  expect(index.search('executor', 1)).toEqual([old]);
  expect(index.edges('wiki:link')).toEqual([]);
  expect(index.status()).toEqual({ pages: 1, revisions: 1 });
});
