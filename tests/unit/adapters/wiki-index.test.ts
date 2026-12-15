import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WikiIndex } from '../../../src/adapters/sqlite/wiki-index.js';
import { UserFacingError } from '../../../src/domain/errors.js';
import type { WikiContribution } from '../../../src/domain/wiki.js';

let root: string;
let file: string;
let index: WikiIndex;
const input: WikiContribution = {
  id: 'wiki:jobs',
  type: 'topic',
  title: 'Assignment lifecycle',
  summary: 'Use fresh executors.',
  author: 'agent:first',
  questions: ['Why hire another worker?'],
  aliases: ['новый исполнитель'],
  keywords: ['context-isolation'],
  sources: [{ id: 'doc:jobs.md#overview', revision: 'a'.repeat(64) }],
  related: [],
  partial: false,
  conflicted: false,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wolf-wiki-'));
  file = join(root, 'memory', 'wiki.sqlite');
  index = new WikiIndex(file);
});

afterEach(() => rmSync(root, { force: true, recursive: true }));

it('never creates a database for a first read, even for graph traversal', () => {
  expect(index.get(input.id)).toBeNull();
  expect(index.history(input.id, 10, 0)).toEqual([]);
  expect(index.search('new', 10)).toEqual([]);
  expect(index.edges(input.id)).toEqual([]);
  expect(index.status()).toEqual({ pages: 0, revisions: 0 });
  expect(existsSync(join(root, 'memory'))).toBe(false);
});

it('rejects stale edits between writers and pages immutable revisions in commit order', () => {
  const other = new WikiIndex(file);
  expect(() => index.save({ ...input, baseRevision: 'b'.repeat(64) })).toThrow(UserFacingError);
  const a = index.save(input);
  expect(a.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(other.get(input.id)).toEqual(a);
  expect(() => other.save(input)).toThrow(/revision conflict/);
  const b = other.save({ ...input, baseRevision: a.revision, author: 'agent:second' });
  expect(b).not.toHaveProperty('baseRevision');
  expect(() => index.save({ ...input, baseRevision: a.revision, summary: 'stale' })).toThrow(/revision conflict/);
  expect(index.get(input.id)).toEqual(b);
  const c = index.save({ ...input, baseRevision: b.revision });
  expect(c.revision).not.toBe(a.revision);
  expect(other.history(input.id, 2, 0)).toEqual([c, b]);
  expect(other.history(input.id, 2, 2)).toEqual([a]);
  expect(index.get(input.id, a.revision)).toEqual(a);
  expect(index.get('wiki:wrong', a.revision)).toBeNull();
  expect(index.status()).toEqual({ pages: 1, revisions: 3 });
});

it('finds Unicode aliases, questions and prefixes, and falls back to OR only when AND is empty', () => {
  const a = index.save(input);
  const b = index.save({
    ...input,
    id: 'wiki:other',
    aliases: [],
    questions: [],
    keywords: [],
    title: 'Other',
    summary: 'Another worker.',
  });
  expect(index.search('НОВЫЙ испол', 1)).toEqual([a]);
  expect(index.search('context-isol', 10)).toEqual([a]);
  expect(index.search('hire worker', 10)).toEqual([a]);
  expect(index.search('executor nonexistent', 10)).toEqual([a]);
  expect(index.search('worker', 10)).toEqual([a, b]);
  expect(index.search('"(") : ***', 10)).toEqual([]);
});

it('orders exact title, questions, aliases, keywords and summary with equal length pages', () => {
  for (const field of ['title', 'questions', 'aliases', 'keywords', 'summary'] as const) {
    const page = {
      ...input,
      id: 'wiki:' + field,
      title: 'other',
      summary: 'other',
      aliases: ['other'],
      questions: ['other'],
      keywords: ['other'],
    };
    if (field === 'title' || field === 'summary') page[field] = 'Кварц';
    else page[field] = ['Кварц'];
    index.save(page);
  }
  expect(index.search('КВАРЦ', 10).map((p) => p.id)).toEqual([
    'wiki:title',
    'wiki:questions',
    'wiki:aliases',
    'wiki:keywords',
    'wiki:summary',
  ]);
});

it('edits replace only outgoing links and live search results while preserving the original page', () => {
  const a = index.save(input);
  const b = index.save({ ...input, id: 'wiki:other', aliases: [], related: [a.id] });
  const edge = { from: b.id, to: a.id, type: 'related_to', source: b.id };
  expect(index.edges(a.id)).toContainEqual(edge);
  expect(index.edges(b.id)).toContainEqual(edge);
  const source = { id: 'mem_new', revision: 'f'.repeat(64) };
  const edited = index.save({ ...input, baseRevision: a.revision, aliases: ['replacement'], sources: [source] });
  expect(index.search('исполнитель', 10)).toEqual([]);
  expect(index.search('replacement', 10)).toEqual([edited]);
  expect(index.get(a.id, a.revision)).toEqual(a);
  expect(index.edges(source.id)).toEqual([{ from: a.id, to: source.id, type: 'summarizes', source: a.id }]);
  expect(index.edges(a.id)).toContainEqual(edge);
  expect(index.edges(input.sources[0].id).map((e) => e.from)).toEqual([b.id]);
});

it('rolls back history, search and edges if writing any new link fails', () => {
  const a = index.save(input);
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TRIGGER reject_edge BEFORE INSERT ON wiki_edges BEGIN SELECT RAISE(ABORT, 'rejected'); END");
  } finally {
    db.close();
  }
  expect(() => index.save({ ...input, baseRevision: a.revision, aliases: [] })).toThrow('rejected');
  expect(index.history(a.id, 10, 0)).toEqual([a]);
  expect(index.search('исполнитель', 10)).toEqual([a]);
  expect(index.edges(a.id)).toHaveLength(1);
});

it('can read the last committed version while a writer holds a reserved lock', () => {
  const a = index.save(input);
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    expect(index.search('исполнитель', 10)).toEqual([a]);
    expect(index.get(a.id)).toEqual(a);
  } finally {
    db.close();
  }
});

it('finds pages by source id only through sources (4.1.0 REQ-08)', () => {
  const pageA = index.save({
    ...input,
    id: 'wiki:tool-a',
    sources: [{ id: 'mem_tool_a', revision: 'a'.repeat(64) }],
    related: ['wiki:tool-b'],
  });
  const pageB = index.save({
    ...input,
    id: 'wiki:tool-b',
    title: 'Other',
    sources: [{ id: 'mem_tool_b', revision: 'b'.repeat(64) }],
    related: [],
  });
  expect(index.pagesBySource('mem_tool_a')).toEqual([pageA]);
  expect(index.pagesBySource('mem_tool_b')).toEqual([pageB]);
  expect(index.pagesBySource('mem_tool_missing')).toEqual([]);
  // related не делает страницу источником
  expect(index.pagesBySource('wiki:tool-b')).toEqual([]);
  // live-индекс не содержит old revision: возвращается текущая голова
  const edited = index.save({
    ...input,
    id: 'wiki:tool-a',
    baseRevision: pageA.revision,
    title: 'Edited',
    sources: [{ id: 'mem_tool_a', revision: 'c'.repeat(64) }],
  });
  expect(index.pagesBySource('mem_tool_a')).toEqual([edited]);
});

it('enriches mem_ tool sources with name/status and keeps matching/stale states (REQ-08)', async () => {
  const { AgentWiki } = await import('../../../src/app/use-cases/agent-wiki.js');
  const { learningSignalRevision } = await import('../../../src/domain/learning-signals.js');
  const tool = {
    id: 'mem_tool_x',
    type: 'tool',
    title: 'Tool: runner',
    name: 'runner',
    status: 'active',
    body: '',
    review_state: 'accepted',
    confidence: 'medium',
    importance: 0.5,
    created_at: '2026-12-15T00:00:00.000Z',
    updated_at: '2026-12-15T10:00:00.000Z',
    created_by: 'user:test',
    schema_version: 1,
    source: { kind: 'manual' },
    related: { files: [], docs: [], decisions: [] },
    tags: [],
    superseded_by: null,
  };
  const store = { get: async (id: string) => (id === tool.id ? tool : null) } as never;
  const agentWiki = new AgentWiki(root, index, {} as never, store);
  const revision = learningSignalRevision(tool as never);
  const page = index.save({
    ...input,
    id: 'wiki:runner',
    sources: [{ id: 'mem_tool_x', revision }],
  });
  const [view] = await agentWiki.inspect([page]);
  expect(view.status).toBe('unreviewed');
  expect(view.sources[0]).toMatchObject({
    id: 'mem_tool_x',
    state: 'matching',
    name: 'runner',
    status: 'active',
    title: 'Tool: runner',
  });
  const [stale] = await agentWiki.inspect([{ ...page, sources: [{ id: 'mem_tool_x', revision: 'f'.repeat(64) }] }]);
  expect(stale.status).toBe('stale');
  expect(stale.sources[0]?.state).toBe('changed');
});
