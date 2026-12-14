import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WikiIndex } from '../../../src/adapters/sqlite/wiki-index.js';
import type { PreparedDelta, WikiContribution } from '../../../src/domain/wiki.js';

const page: WikiContribution = {
  id: 'wiki:alpha',
  author: 'agent:first',
  type: 'topic',
  title: 'Alpha',
  summary: 'Initial.',
  keywords: [],
  questions: [],
  aliases: [],
  related: [],
  sources: [{ id: 'mem_first', revision: 'a'.repeat(64) }],
  partial: false,
  conflicted: false,
};
const duplicate = { ...page, id: 'wiki:beta', title: 'Beta' };
const review = { author: 'agent:lead', reason: 'Verified the cited sources.' };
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
  root = mkdtempSync(join(tmpdir(), 'wolf-steward-'));
  file = join(root, 'wiki.sqlite');
  index = new WikiIndex(file);
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

it('reads legacy stores without migrating, resolves once and reopens the original proposal in place', () => {
  expect(index.heads(1, 0)).toEqual([]);
  expect(index.pendingCount()).toBe(0);
  expect(index.reviews(1, 0)).toEqual([]);
  expect(existsSync(file)).toBe(false);
  const old = index.save(page);
  expect(index.heads(1, 0)).toEqual([old]);
  expect(index.reviews(1, 0)).toEqual([]);
  index.applyDelta([gap, { ...gap, key: 'other' }]);
  const queue = index.pending(2, 0);
  const event = index.review({ ...review, key: gap.key });
  expect(index.receipt(gap.key)?.status).toBe('resolved');
  expect(index.applyDelta([gap])[0].status).toBe('duplicate');
  expect(index.pendingCount()).toBe(1);
  expect(index.pending(2, 0)).toEqual(queue.slice(1));
  expect(() => index.review({ ...review, key: gap.key })).toThrow(/resolved/);
  const undo = index.review({ ...review, undo: event.seq });
  expect(index.pending(2, 0)).toEqual(queue);
  expect(index.reviews(2, 0)).toEqual([undo, event]);
  expect(index.reviews(1, 1)).toEqual([event]);
  index.review({ ...review, key: gap.key });
  expect(() => index.review({ ...review, undo: event.seq })).toThrow(/reversed/);
  expect(() => index.review({ ...review, undo: undo.seq })).toThrow(/reversed/);
  expect(index.pendingCount()).toBe(1);
});

it('directs target-less gap proposals to a key-only review', () => {
  index.applyDelta([{ ...gap, key: 'gap-only' }]);
  expect(() => index.review({ ...review, key: 'gap-only', page })).toThrow(/key-only/);
  expect(index.pendingCount()).toBe(1);
});

function setup() {
  const { id, revision } = index.save(page);
  const other = index.save(duplicate);
  const dispute = { ...gap, action: 'dispute', key: 'conflict', guard: { id, revision } };
  index.applyDelta([dispute]);
  const edit = { ...page, baseRevision: revision, summary: 'Combined.' };
  const merge = { id: other.id, revision: other.revision };
  return { ...review, key: dispute.key, page: edit, merge };
}

it('merges with a redirect, prevents chains and restores both heads, edges, queue and FTS by appending revisions', () => {
  const input = setup();
  const event = index.review(input);
  const canonical = index.get(page.id)!;
  const redirect = index.get(duplicate.id)!;
  expect(event.changes.map((c) => c.after)).toEqual([canonical.revision, redirect.revision]);
  expect(index.heads(2, 0)).toEqual([canonical]);
  expect(index.search('Beta', 2)).toEqual([]);
  expect(index.search('Combined', 2)).toEqual([canonical]);
  expect(redirect.mergedInto).toBe(page.id);
  expect(index.edges(duplicate.id)).toEqual([expect.objectContaining({ to: page.id, type: 'merged_into' })]);
  expect(() => index.save({ ...duplicate, baseRevision: redirect.revision })).toThrow(/merged/);
  const third = index.save({ ...page, id: 'wiki:third' });
  expect(() => index.review({ ...review, page: { ...third, baseRevision: third.revision }, merge: canonical })).toThrow(
    /chain/
  );
  expect(index.get(third.id)).toEqual(third);
  const undo = index.review({ ...review, undo: event.seq });
  expect(undo.changes.map((c) => c.before)).toEqual([canonical.revision, redirect.revision]);
  expect(index.pendingCount()).toBe(1);
  expect(index.history(duplicate.id, 10, 0)).toHaveLength(3);
  expect(index.get(duplicate.id)?.mergedInto).toBeUndefined();
  expect(index.get(duplicate.id, redirect.revision)).toEqual(redirect);
  expect(index.search('Beta', 1)[0].id).toBe(duplicate.id);
  expect(index.edges(duplicate.id)[0].type).toBe('summarizes');
  expect(index.search('Combined', 2)).toEqual([]);
});

it('guards both revisions and rolls back a partially applied merge and resolution', () => {
  const input = setup();
  index.save({ ...duplicate, baseRevision: input.merge.revision, summary: 'Updated.' });
  expect(() => index.review(input)).toThrow(/revision conflict/);
  expect(index.get(page.id)?.revision).toBe(input.page.baseRevision);
  expect(index.pendingCount()).toBe(1);
  expect(index.reviews(10, 0)).toEqual([]);
  expect(() => index.review({ ...input, page: { ...input.page, id: duplicate.id } })).toThrow(/mismatch/);
  expect(() => index.review({ ...review, page })).toThrow(/existing revision/);
});

it('marks reviewed revisions and keeps the marker off stale heads', () => {
  const { id, revision } = index.save(page);
  expect(index.isReviewed(id, revision)).toBe(false);
  index.review({ ...review, page: { ...page, baseRevision: revision, summary: 'Reviewed update.' } });
  const updated = index.get(id)!;
  expect(index.isReviewed(id, updated.revision)).toBe(true);
  expect(index.isReviewed(id, revision)).toBe(false);
});

it('refuses to undo across a subsequent edit, leaving the proposal resolved', () => {
  const event = index.review(setup());
  const changed = index.save({ ...page, baseRevision: event.changes[0].after, summary: 'Later.' });
  expect(() => new WikiIndex(file).review({ ...review, undo: event.seq })).toThrow(/revision conflict/);
  expect(index.pendingCount()).toBe(0);
  expect(index.get(page.id)).toEqual(changed);
  expect(index.reviews(10, 0)).toEqual([event]);
});
