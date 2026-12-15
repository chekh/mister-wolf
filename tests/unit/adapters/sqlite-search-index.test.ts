import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteSearchIndex } from '../../../src/adapters/sqlite/sqlite-search-index.js';
import { MemoryObject } from '../../../src/domain/schemas/memory-object-schema.js';

function makeObject(partial: Partial<MemoryObject> & Pick<MemoryObject, 'id' | 'title' | 'body'>): MemoryObject {
  return {
    type: 'lesson',
    status: 'active',
    review_state: 'accepted',
    confidence: 'medium',
    importance: 0.5,
    created_at: '2026-06-29T14:00:00Z',
    updated_at: '2026-06-29T15:00:00Z',
    created_by: 'user:test',
    schema_version: 1,
    source: { kind: 'manual' },
    related: {},
    tags: ['router'],
    superseded_by: null,
    ...partial,
  } as MemoryObject;
}

describe('SQLiteSearchIndex', () => {
  let dir: string;
  let index: SQLiteSearchIndex;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-idx-'));
    index = new SQLiteSearchIndex(join(dir, 'index.sqlite'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds object by body text', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Router', body: 'reconnect failure mode' }),
      makeObject({ id: 'mem_2', title: 'Auth', body: 'token rotation' }),
    ]);
    const results = await index.search('reconnect');
    expect(results).toHaveLength(1);
    expect(results[0].object.id).toBe('mem_1');
  });

  it('rolls back removal from both the search index and learning queue if a delete fails', async () => {
    const id = 'mem_rollback';
    await index.indexObject(makeObject({ id, title: 'Rollback', body: 'transaction marker' }));
    const db = new DatabaseSync(join(dir, 'index.sqlite'));
    try {
      db.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON memory_meta
        BEGIN SELECT RAISE(ABORT, 'delete failed'); END`);
      await expect(index.removeObject(id)).rejects.toThrow('delete failed');
      expect((await index.search('marker')).map(({ object }) => object.id)).toEqual([id]);
      expect(index.duePage(10).map(({ memory_id }) => memory_id)).toEqual([id]);

      db.exec('DROP TRIGGER reject_delete');
      await index.removeObject(id);
      expect(await index.search('marker')).toEqual([]);
      expect(index.duePage(10)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('ranks objects by match count', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'One', body: 'alpha beta gamma' }),
      makeObject({ id: 'mem_2', title: 'Two', body: 'alpha alpha beta' }),
    ]);
    const results = await index.search('alpha');
    expect(results.map((r) => r.object.id)).toEqual(['mem_2', 'mem_1']);
  });

  it('filters by type', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', type: 'lesson', title: 'Lesson', body: 'shared term' }),
      makeObject({ id: 'mem_2', type: 'decision', title: 'Decision', body: 'shared term' }),
    ]);
    const results = await index.search('shared', { type: 'decision' });
    expect(results).toHaveLength(1);
    expect(results[0].object.id).toBe('mem_2');
  });

  it('excludes superseded objects by default', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Active', body: 'target content', status: 'active' }),
      makeObject({ id: 'mem_2', title: 'Superseded', body: 'target content', status: 'superseded' }),
    ]);
    const results = await index.search('target');
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('finds objects in live non-active statuses and still excludes dead ones', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', type: 'council-question', title: 'Question', body: 'council term', status: 'open' }),
      makeObject({ id: 'mem_2', type: 'synthesis', title: 'Synthesis', body: 'council term', status: 'proposed' }),
      makeObject({ id: 'mem_3', title: 'Archived', body: 'council term', status: 'archived' }),
      makeObject({ id: 'mem_4', title: 'Superseded', body: 'council term', status: 'superseded' }),
    ]);
    const results = await index.search('council');
    expect(results.map((r) => r.object.id).sort()).toEqual(['mem_1', 'mem_2']);
  });

  it('includes superseded objects when requested', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Active', body: 'target content', status: 'active' }),
      makeObject({ id: 'mem_2', title: 'Superseded', body: 'target content', status: 'superseded' }),
    ]);
    const results = await index.search('target', { includeSuperseded: true });
    expect(results).toHaveLength(2);
  });

  it('filters by tag', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Lesson', body: 'shared term', tags: ['alpha'] }),
      makeObject({ id: 'mem_2', title: 'Decision', body: 'shared term', tags: ['beta'] }),
    ]);
    const results = await index.search('shared', { tags: ['alpha'] });
    expect(results).toHaveLength(1);
    expect(results[0].object.id).toBe('mem_1');
  });

  it('filters by importance range', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Low', body: 'target', importance: 0.2 }),
      makeObject({ id: 'mem_2', title: 'Mid', body: 'target', importance: 0.5 }),
      makeObject({ id: 'mem_3', title: 'High', body: 'target', importance: 0.9 }),
    ]);
    const results = await index.search('target', { minImportance: 0.4, maxImportance: 0.7 });
    expect(results.map((r) => r.object.id)).toEqual(['mem_2']);
  });

  it('applies confidence and importance boost to score', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'One', body: 'target term', confidence: 'low', importance: 0.1 }),
      makeObject({ id: 'mem_2', title: 'Two', body: 'target term', confidence: 'high', importance: 0.9 }),
    ]);
    const results = await index.search('target');
    const mem1 = results.find((r) => r.object.id === 'mem_1')!;
    const mem2 = results.find((r) => r.object.id === 'mem_2')!;
    expect(mem2.score).toBeGreaterThan(mem1.score);
  });

  it('limits results', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'One', body: 'target term' }),
      makeObject({ id: 'mem_2', title: 'Two', body: 'target term' }),
      makeObject({ id: 'mem_3', title: 'Three', body: 'target term' }),
    ]);
    const results = await index.search('target', { limit: 2 });
    expect(results).toHaveLength(2);
  });

  it('applies LIMIT in SQL: at most limit rows are mapped in JS (A7)', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'One', body: 'target term' }),
      makeObject({ id: 'mem_2', title: 'Two', body: 'target term' }),
      makeObject({ id: 'mem_3', title: 'Three', body: 'target term' }),
      makeObject({ id: 'mem_4', title: 'Four', body: 'target term' }),
      makeObject({ id: 'mem_5', title: 'Five', body: 'target term' }),
    ]);
    const spy = vi.spyOn(index as any, 'rowToResult');
    const results = await index.search('target', { limit: 2 });
    expect(results).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(2); // старый код маппил все 5 до slice
    spy.mockRestore();
  });

  it('does not open SQLite until first use (A8 lazy open)', async () => {
    const nested = join(dir, 'nested', 'deep');
    const lazy = new SQLiteSearchIndex(join(nested, 'index.sqlite'));
    expect(existsSync(nested)).toBe(false); // ни mkdir, ни файла
    await lazy.rebuild([makeObject({ id: 'mem_1', title: 'Lazy', body: 'lazy body' })]);
    expect(existsSync(join(nested, 'index.sqlite'))).toBe(true);
    const results = await lazy.search('lazy');
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('matches by token prefix', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Reconnection', body: 'how router recovers' }),
      makeObject({ id: 'mem_2', title: 'Other', body: 'unrelated content' }),
    ]);
    const results = await index.search('reconne');
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('returns empty result for query without valid tokens', async () => {
    await index.rebuild([makeObject({ id: 'mem_1', title: 'Punct', body: 'text' })]);
    const results = await index.search('"" * ^ () :');
    expect(results).toEqual([]);
  });

  it('query with punctuation-only tokens does not throw and searches meaningful tokens', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Wolf', body: 'search behaviour notes' }),
      makeObject({ id: 'mem_2', title: 'Other', body: 'unrelated content' }),
    ]);
    const results = await index.search('wolf - search');
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('searchAll returns all live objects and excludes superseded/archived', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'One', body: 'a', status: 'active' }),
      makeObject({ id: 'mem_2', title: 'Two', body: 'b', status: 'open' }),
      makeObject({ id: 'mem_3', title: 'Three', body: 'c', status: 'superseded' }),
      makeObject({ id: 'mem_4', title: 'Four', body: 'd', status: 'archived' }),
    ]);
    const results = await index.searchAll();
    expect(results.map((r) => r.object.id).sort()).toEqual(['mem_1', 'mem_2']);
    for (const r of results) {
      expect(typeof r.score).toBe('number');
    }
  });

  it('ranks title matches above body matches', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'Plain', body: 'router content' }),
      makeObject({ id: 'mem_2', title: 'Router guide', body: 'generic content' }),
    ]);
    const results = await index.search('router');
    expect(results.map((r) => r.object.id)).toEqual(['mem_2', 'mem_1']);
  });

  it('filters by file_path via related.files', async () => {
    await index.rebuild([
      makeObject({
        id: 'mem_1',
        title: 'One',
        body: 'shared',
        related: { files: ['src/a.ts'], docs: [], decisions: [] },
      }),
      makeObject({
        id: 'mem_2',
        title: 'Two',
        body: 'shared',
        related: { files: ['src/b.ts'], docs: [], decisions: [] },
      }),
    ]);
    const results = await index.search('shared', { file_path: 'src/a.ts' });
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('filters by file_path via source.path', async () => {
    await index.rebuild([
      makeObject({ id: 'mem_1', title: 'One', body: 'shared', source: { kind: 'file', path: 'docs/spec.md' } }),
      makeObject({ id: 'mem_2', title: 'Two', body: 'shared' }),
    ]);
    const results = await index.search('shared', { file_path: 'docs/spec.md' });
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('matches file_path as suffix of related file path', async () => {
    await index.rebuild([
      makeObject({
        id: 'mem_1',
        title: 'One',
        body: 'shared',
        related: { files: ['src/adapters/x.ts'], docs: [], decisions: [] },
      }),
    ]);
    const results = await index.search('shared', { file_path: 'adapters/x.ts' });
    expect(results.map((r) => r.object.id)).toEqual(['mem_1']);
  });

  it('filters out objects with non-matching file_path', async () => {
    await index.rebuild([
      makeObject({
        id: 'mem_1',
        title: 'One',
        body: 'shared',
        related: { files: ['src/a.ts'], docs: [], decisions: [] },
      }),
    ]);
    const results = await index.search('shared', { file_path: 'src/other.ts' });
    expect(results).toEqual([]);
  });

  it('applies limit after file_path filter', async () => {
    await index.rebuild([
      makeObject({
        id: 'mem_1',
        title: 'One',
        body: 'shared',
        related: { files: ['src/a.ts'], docs: [], decisions: [] },
      }),
      makeObject({
        id: 'mem_2',
        title: 'Two',
        body: 'shared',
        related: { files: ['src/a.ts'], docs: [], decisions: [] },
      }),
      makeObject({
        id: 'mem_3',
        title: 'Three',
        body: 'shared',
        related: { files: ['src/a.ts'], docs: [], decisions: [] },
      }),
      makeObject({
        id: 'mem_4',
        title: 'Four',
        body: 'shared',
        related: { files: ['src/b.ts'], docs: [], decisions: [] },
      }),
    ]);
    const results = await index.search('shared', { file_path: 'src/a.ts', limit: 2 });
    expect(results).toHaveLength(2);
    expect(['mem_1', 'mem_2', 'mem_3']).toContain(results[0].object.id);
    expect(['mem_1', 'mem_2', 'mem_3']).toContain(results[1].object.id);
  });

  it('rebuild is idempotent', async () => {
    const objects = [
      makeObject({ id: 'mem_1', title: 'First', body: 'unique term alpha' }),
      makeObject({ id: 'mem_2', title: 'Second', body: 'unique term beta' }),
    ];
    await index.rebuild(objects);
    const first = await index.search('unique');
    await index.rebuild(objects);
    const second = await index.search('unique');
    expect(second.map((r) => r.object.id).sort()).toEqual(first.map((r) => r.object.id).sort());
  });

  it('reconstructs full memory object', async () => {
    const obj = makeObject({
      id: 'mem_1',
      title: 'Title',
      body: 'body text',
      type: 'decision',
      status: 'superseded',
      review_state: 'rejected',
      confidence: 'high',
      importance: 0.9,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      created_by: 'user:alice',
      schema_version: 1,
      source: { kind: 'file', path: '/docs/spec.md' },
      related: { files: ['a.ts'], docs: ['b.md'], decisions: ['c'] },
      tags: ['alpha', 'beta'],
      superseded_by: 'mem_2',
    });
    await index.rebuild([obj]);
    const results = await index.search('body', { includeSuperseded: true });
    expect(results).toHaveLength(1);
    expect(results[0].object).toEqual(obj);
  });
});

describe('tool reuse 4.1.0 (tool_fields / tool_meta / edges)', () => {
  let dir: string;
  let index: SQLiteSearchIndex;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-idx-tool-'));
    index = new SQLiteSearchIndex(join(dir, 'index.sqlite'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const toolObject = (partial: Record<string, unknown> = {}) =>
    makeObject({
      id: 'mem_tool_1',
      type: 'tool',
      title: 'Tool: parser',
      body: 'notesbodyword parse backtest report',
      status: 'active',
      tags: ['mt5', 'report'],
      ...partial,
    } as never);

  it('indexes tool_fields and returns tool_meta extra fields from search/getByIds', async () => {
    const tool = toolObject({
      name: 'parser',
      script_path: 'scripts/betaentrypoint.ts',
      language: 'python',
      contract_input: 'alphacontract file',
      contract_output: 'trades list',
      contract_environment: 'python 3.12',
      run_command: 'python parse.py runcommandmarker',
      cwd: 'scriptscwdmarker',
      usage_count: 3,
      deprecation_reason: 'brokenparserword reason',
      source_digest: 'sha256:abc',
    });
    const note = makeObject({ id: 'mem_note_1', title: 'Note', body: 'plain notes' });
    await index.rebuild([tool, note]);
    for (const word of [
      'alphacontract',
      'betaentrypoint',
      'runcommandmarker',
      'scriptscwdmarker',
      'brokenparserword',
      'parse',
    ]) {
      expect((await index.search(word)).map((r) => r.object.id)).toContain('mem_tool_1');
    }
    const found = await index.getByIds(['mem_tool_1']);
    expect(found.get('mem_tool_1')).toMatchObject({
      id: 'mem_tool_1',
      type: 'tool',
      name: 'parser',
      script_path: 'scripts/betaentrypoint.ts',
      language: 'python',
      contract_input: 'alphacontract file',
      run_command: 'python parse.py runcommandmarker',
      cwd: 'scriptscwdmarker',
      usage_count: 3,
      deprecation_reason: 'brokenparserword reason',
    });
    const searched = await index.search('alphacontract');
    expect(searched[0]?.object).toMatchObject({ name: 'parser', script_path: 'scripts/betaentrypoint.ts' });
    const noteResult = await index.search('plain');
    expect(noteResult[0]?.object).not.toHaveProperty('name');
  });

  it('migrates an old index without tool_fields/tool_meta and keeps rows on reopen', async () => {
    const file = join(dir, 'old.sqlite');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE VIRTUAL TABLE memory_search USING fts5(memory_id, type, title, body, tags, status, review_state, facet);
      CREATE TABLE memory_meta (
        memory_id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL, review_state TEXT NOT NULL,
        importance REAL NOT NULL, created_at TEXT NOT NULL, confidence TEXT NOT NULL, created_by TEXT NOT NULL,
        updated_at TEXT NOT NULL, superseded_by TEXT, source TEXT NOT NULL, related TEXT NOT NULL,
        tags TEXT NOT NULL, schema_version INTEGER NOT NULL, facet TEXT
      );
      INSERT INTO memory_search(memory_id, type, title, body, tags, status, review_state, facet)
        VALUES ('mem_legacy', 'tool', 'Tool: old-tool', 'oldbodyword', 'legacytag', 'candidate', 'accepted', NULL);
      INSERT INTO memory_meta(memory_id, type, status, review_state, importance, created_at, confidence, created_by,
        updated_at, superseded_by, source, related, tags, schema_version, facet)
        VALUES ('mem_legacy', 'tool', 'candidate', 'accepted', 0.5, '2026-01-01T00:00:00Z', 'medium', 'user:test',
        '2026-01-01T00:00:00Z', NULL, '{"kind":"manual"}', '{"files":[],"docs":[],"decisions":[]}', '["legacytag"]', 1, NULL);
    `);
    db.close();
    const migrated = new SQLiteSearchIndex(file);
    expect((await migrated.search('oldbodyword')).map((r) => r.object.id)).toEqual(['mem_legacy']);
    expect((await migrated.search('legacytag')).map((r) => r.object.id)).toEqual(['mem_legacy']);
    const legacy = (await migrated.getByIds(['mem_legacy'])).get('mem_legacy') as Record<string, unknown>;
    expect(legacy.status).toBe('candidate');
    expect(legacy.name).toBeUndefined();
    const check = new DatabaseSync(file);
    try {
      expect(
        (check.prepare('PRAGMA table_info(memory_meta)').all() as Array<{ name: string }>).map((c) => c.name)
      ).toContain('tool_meta');
      expect(
        (check.prepare('PRAGMA table_info(memory_search)').all() as Array<{ name: string }>).map((c) => c.name)
      ).toContain('tool_fields');
    } finally {
      check.close();
    }
    const reopened = new SQLiteSearchIndex(file);
    expect((await reopened.search('oldbodyword')).map((r) => r.object.id)).toEqual(['mem_legacy']);
    await reopened.rebuild([
      toolObject({
        id: 'mem_legacy',
        status: 'candidate',
        name: 'old-tool',
        script_path: 'old.py',
        language: 'python',
        contract_input: 'legacycontractword',
      }),
    ]);
    expect((await reopened.search('legacycontractword')).map((r) => r.object.id)).toEqual(['mem_legacy']);
    expect(((await reopened.getByIds(['mem_legacy'])).get('mem_legacy') as Record<string, unknown>).name).toBe(
      'old-tool'
    );
  });

  it('4.1.2: refreshes the derived tool projection of a stale index on open without rebuild', async () => {
    const file = join(dir, 'stale-projection.sqlite');
    const oldIndex = new SQLiteSearchIndex(file);
    await oldIndex.rebuild([
      toolObject({
        id: 'mem_tool_projection',
        related: { files: ['tools/unique_related_artifact.py'], docs: [], decisions: [] },
      }),
    ]);
    const db = new DatabaseSync(file);
    db.prepare(`UPDATE memory_search SET tool_fields = '' WHERE memory_id = ?`).run('mem_tool_projection');
    db.prepare(`UPDATE memory_edges_meta SET value = '1' WHERE key = 'projection_version'`).run();
    db.close();

    const upgraded = new SQLiteSearchIndex(file);
    expect((await upgraded.search('unique_related_artifact')).map((r) => r.object.id)).toEqual(['mem_tool_projection']);
    const check = new DatabaseSync(file);
    try {
      expect(
        (
          check.prepare(`SELECT value FROM memory_edges_meta WHERE key = 'projection_version'`).get() as {
            value: string;
          }
        ).value
      ).toBe('2');
    } finally {
      check.close();
    }
  });

  it('finds linked reviews/complaints via memory_edges and summarizes them', async () => {
    const tool = toolObject({ id: 'mem_tool_1' });
    const pitfall = makeObject({
      id: 'mem_pitfall',
      type: 'note',
      facet: 'pitfall',
      title: 'Pitfall note',
      body: 'threadsafetymarker found',
      related: { files: [], docs: [], decisions: ['mem_tool_1'] },
    } as never);
    const howto = makeObject({
      id: 'mem_howto',
      type: 'note',
      facet: 'howto',
      title: 'Howto note',
      body: 'use [parser](mem_tool_1) carefully howtomarker',
    } as never);
    const complaint = makeObject({
      id: 'mem_complaint',
      type: 'complaint',
      status: 'open',
      title: 'Complaint',
      body: 'complaintmarker broken',
      about: 'mem_tool_1',
      rule: 'tool-rule',
      evidence: 'evidence',
      proposal: 'proposal',
    } as never);
    const bare = makeObject({
      id: 'mem_bare',
      type: 'note',
      facet: 'howto',
      title: 'Bare note',
      body: 'baremarker mentions mem_tool_1 without link',
    } as never);
    await index.rebuild([tool, pitfall, howto, complaint, bare]);
    const edges = await index.edgesTouching('mem_tool_1');
    expect(edges).toContainEqual({
      from: 'mem_complaint',
      to: 'mem_tool_1',
      type: 'complain',
      source: 'mem_complaint',
    });
    const options = {
      originTypes: ['note', 'complaint'],
      edgeTypes: ['related_to', 'links_to', 'complain'],
      facets: ['howto', 'pitfall'],
      targetType: 'tool',
    };
    expect(await index.linkedSignalTargets('threadsafetymarker', options)).toEqual(['mem_tool_1']);
    expect(await index.linkedSignalTargets('howtomarker', options)).toEqual(['mem_tool_1']);
    expect(await index.linkedSignalTargets('complaintmarker', options)).toEqual(['mem_tool_1']);
    expect(await index.linkedSignalTargets('baremarker', options)).toEqual([]);
    const summary = await index.reviewSummariesForTargets(['mem_tool_1']);
    expect(
      summary
        .get('mem_tool_1')
        ?.notes.map((n) => n.id)
        .sort()
    ).toEqual(['mem_howto', 'mem_pitfall']);
    expect(summary.get('mem_tool_1')?.notes.find((n) => n.id === 'mem_pitfall')?.facet).toBe('pitfall');
    expect(summary.get('mem_tool_1')?.complaints).toEqual([
      { id: 'mem_complaint', status: 'open', title: 'Complaint' },
    ]);
    // старая жалоба без материализованного ребра не находится до rebuild; rebuild его восстанавливает
    const raw = new DatabaseSync(join(dir, 'index.sqlite'));
    try {
      raw.exec("DELETE FROM memory_edges WHERE type = 'complain'");
    } finally {
      raw.close();
    }
    expect(await index.linkedSignalTargets('complaintmarker', options)).toEqual([]);
    await index.rebuild([tool, pitfall, howto, complaint, bare]);
    expect(await index.linkedSignalTargets('complaintmarker', options)).toEqual(['mem_tool_1']);
  });
});
