import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  registerTool,
  findTools,
  useTool,
  deprecateTool,
  type ToolLibrarianDeps,
  type ToolObject,
  type ToolFindResult,
} from '../../../src/app/use-cases/tool-librarian.js';
import { addMemoryObject } from '../../../src/app/use-cases/add-memory-object.js';
import { MarkdownMemoryStore } from '../../../src/adapters/fs/markdown-memory-store.js';
import { JsonlEventLog } from '../../../src/adapters/fs/jsonl-event-log.js';
import { SystemClock } from '../../../src/adapters/fs/system-clock.js';
import { HashIdGenerator } from '../../../src/adapters/fs/hash-id-generator.js';
import { FsFileSystem } from '../../../src/adapters/fs/fs-file-system.js';
import { eventsPath } from '../../../src/adapters/fs/project-paths.js';
import { SQLiteSearchIndex } from '../../../src/adapters/sqlite/sqlite-search-index.js';
import { WikiIndex } from '../../../src/adapters/sqlite/wiki-index.js';
import { learningSignalRevision } from '../../../src/domain/learning-signals.js';
import { readCallMetrics } from '../../../src/adapters/sqlite/call-metrics.js';
import { UserFacingError } from '../../../src/domain/errors.js';
import type { FileSystem } from '../../../src/ports/file-system.port.js';

describe('findTools (4.1.0 REQ-03/04/05/08, NFR-02/03)', () => {
  let dir: string;
  let store: MarkdownMemoryStore;
  let index: SQLiteSearchIndex;
  let wiki: WikiIndex;
  let deps: ToolLibrarianDeps;
  let counts: { digest: number; read: number };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-find-'));
    store = new MarkdownMemoryStore(dir);
    index = new SQLiteSearchIndex(join(dir, '.wolf', 'memory', 'index.sqlite'));
    wiki = new WikiIndex(join(dir, '.wolf', 'memory', 'wiki.sqlite'));
    const realFs = new FsFileSystem();
    counts = { digest: 0, read: 0 };
    const fs: FileSystem = {
      listDirectory: (p) => realFs.listDirectory(p),
      readSmallTextFile: async (p) => {
        counts.read++;
        return realFs.readSmallTextFile(p);
      },
      isDirectory: (p) => realFs.isDirectory(p),
      exists: (p) => realFs.exists(p),
      realPath: (p) => realFs.realPath!(p),
      fileDigest: async (p) => {
        counts.digest++;
        return realFs.fileDigest!(p);
      },
      writeFile: (p, c) => realFs.writeFile(p, c),
    };
    deps = {
      store,
      log: new JsonlEventLog(eventsPath(dir)),
      clock: new SystemClock(),
      idGen: new HashIdGenerator(),
      index,
      fs,
      baseDir: dir,
      wiki,
    };
    mkdirSync(join(dir, 'scripts'), { recursive: true });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function register(name: string, extra: Partial<Parameters<typeof registerTool>[1]> = {}) {
    const script = `scripts/${name}.py`;
    writeFileSync(join(dir, script), `print("${name}")\n`);
    const result = await registerTool(deps, {
      scriptPath: script,
      name,
      language: 'python',
      contractIn: `${name} input`,
      contractOut: `${name} output`,
      createdBy: 'user:test',
      force: true,
      ...extra,
    });
    return result.toolId;
  }

  async function addObject(input: Parameters<typeof addMemoryObject>[1]) {
    return addMemoryObject(
      { store, log: deps.log, clock: deps.clock, idGen: deps.idGen, index },
      { createdBy: 'user:test', ...input }
    );
  }

  it('validates query and finds tools by contract/path/notes; empty result is not an error', async () => {
    await expect(findTools(deps, { query: '   ' })).rejects.toThrow(UserFacingError);
    expect(await findTools(deps, { query: 'zzz-no-such-word' })).toEqual([]);
    const toolId = await register('extract', {
      contractIn: 'alphacontract input',
      notes: 'notesbodyword parse backtest',
      runCommand: 'touch should-not-exist',
    });
    for (const query of ['alphacontract', 'extract.py', 'notesbodyword']) {
      const results = await findTools(deps, { query });
      expect(results.map((r) => r.tool.id)).toContain(toolId);
    }
    expect(existsSync(join(dir, 'should-not-exist'))).toBe(false);
    expect(await findTools(deps, { query: 'zzz-no-such-word' })).toEqual([]);
  });

  it('returns ≤limit (default 5), includes relevant tool and full card fields', async () => {
    for (let i = 0; i < 7; i++) {
      await register(`tool${i}`, { contractOut: `sharedterm parse MT5 backtest report ${i}` });
    }
    const results = await findTools(deps, { query: 'parse MT5 backtest report' });
    expect(results.length).toBeLessThanOrEqual(5);
    expect(results.length).toBeGreaterThan(0);
    const first = results[0]!;
    expect(first.tool.name).toBeTruthy();
    expect(first.tool.status).toBe('active');
    expect(first.tool.script_path).toContain('scripts/');
    expect(first.tool.contract_input).toBeTruthy();
    expect((first.tool as ToolObject).tags).toEqual([]);
    expect(await findTools(deps, { query: 'sharedterm', limit: 3 })).toHaveLength(3);
  });

  it('filters by tag/status; hides deprecated by default and shows deprecated warning explicitly', async () => {
    const tagged = await register('tagged', { tags: ['MT5', 'report'], contractOut: 'filterterm' });
    await register('other', { contractOut: 'filterterm' });
    const byTag = await findTools(deps, { query: 'filterterm', tag: 'mt5' });
    expect(byTag.map((r) => r.tool.id)).toEqual([tagged]);
    expect(await findTools(deps, { query: 'filterterm', tag: 'missing' })).toEqual([]);

    await deprecateTool(deps, { nameOrId: tagged, reason: 'сломан парсер', actor: 'user:test' });
    expect(await findTools(deps, { query: 'сломан' })).toEqual([]);
    const deprecated = await findTools(deps, { query: 'сломан', includeDeprecated: true });
    expect(deprecated.map((r) => r.tool.id)).toContain(tagged);
    expect(deprecated.find((r) => r.tool.id === tagged)?.warnings).toContain('deprecated:сломан парсер');
    const byStatus = await findTools(deps, { query: 'filterterm', status: 'deprecated' });
    expect(byStatus.map((r) => r.tool.id)).toEqual([tagged]);
  });

  it('warns source_changed on drift/missing source, update clears it and preserves id/usage', async () => {
    const id = await register('drift', { contractOut: 'driftmarker' });
    await useTool(deps, { nameOrId: id, actor: 'user:test' });
    writeFileSync(join(dir, 'scripts/drift.py'), 'print("changed")\n');
    const changed = await findTools(deps, { query: 'driftmarker' });
    expect(changed[0]?.tool.status).toBe('active');
    expect(changed[0]?.source_changed).toBe(true);
    expect(changed[0]?.warnings).toContain('source_changed');

    await registerTool(deps, {
      scriptPath: 'scripts/drift.py',
      name: 'drift',
      language: 'python',
      contractOut: 'driftmarker',
      update: id,
      createdBy: 'user:test',
    });
    const updatedCard = (await store.get(id)) as ToolObject;
    expect(updatedCard.usage_count).toBe(1);
    const clean = await findTools(deps, { query: 'driftmarker' });
    expect(clean[0]?.tool.id).toBe(id);
    expect(clean[0]?.warnings ?? []).not.toContain('source_changed');

    unlinkSync(join(dir, 'scripts/drift.py'));
    const missing = await findTools(deps, { query: 'driftmarker' });
    expect(missing).toHaveLength(1);
    expect(missing[0]?.warnings).toContain('source_changed');
  });

  it('found by canonical review/complaint text, summarizes reviews and warnings', async () => {
    const id = await register('reviewed', { contractOut: 'reviewtarget' });
    await addObject({
      type: 'note',
      facet: 'pitfall',
      title: 'Pitfall review',
      body: 'threadsafetymarker found',
      related: { files: [], docs: [], decisions: [id] },
    });
    await addObject({
      type: 'note',
      facet: 'howto',
      title: 'Howto review',
      body: 'use [reviewed](mem_placeholder) howtomarker',
      related: { files: [], docs: [], decisions: [] },
    });
    // вторая заметка с markdown-ссылкой на карточку (links_to)
    const linkNote = (await store.list({ type: 'note' })).find((o) => o.title === 'Howto review')!;
    await store.update(linkNote.id, { body: `use [reviewed](${id}) howtomarker` } as never);
    await index.indexObject((await store.get(linkNote.id))!);
    // голое упоминание ID связью не является
    await addObject({
      type: 'note',
      facet: 'howto',
      title: 'Bare review',
      body: `baremarker mentions ${id} only`,
    });
    expect(await findTools(deps, { query: 'baremarker' })).toEqual([]);

    const byPitfall = await findTools(deps, { query: 'threadsafetymarker' });
    expect(byPitfall.map((r) => r.tool.id)).toContain(id);
    expect(byPitfall[0]?.warnings).toContain('negative_review');
    expect(byPitfall[0]?.reviews.pitfalls).toBe(1);

    const byMarker = await findTools(deps, { query: 'howtomarker' });
    expect(byMarker.map((r) => r.tool.id)).toContain(id);
    const byTool = await findTools(deps, { query: 'reviewtarget' });
    const result = byTool.find((r) => r.tool.id === id)!;
    expect(result.reviews.notes).toBe(2);
    expect(result.reviews.pitfalls).toBe(1);
    expect(result.reviews.latest?.title).toBeTruthy();
    expect(result.reviews.complaints).toEqual({ open: 0, total: 0 });

    // howto не выставляет negative_review
    const howtoId = await register('howto-only', { contractOut: 'howtoonlytarget' });
    await addObject({
      type: 'note',
      facet: 'howto',
      title: 'Positive howto',
      body: 'howtoonlymarker success',
      related: { files: [], docs: [], decisions: [howtoId] },
    });
    const positive = (await findTools(deps, { query: 'howtoonlymarker' })).find((r) => r.tool.id === howtoId)!;
    expect(positive.warnings).not.toContain('negative_review');
    expect(positive.reviews.pitfalls).toBe(0);

    // жалоба: ребро complain, поиск по тексту, complaint_open, статус не меняется
    await addObject({
      type: 'complaint',
      title: 'Broken tool',
      body: 'complaintmarker evidence text',
      extra: { about: id, rule: 'tool-rule', evidence: 'complaintmarker', proposal: 'fix it' },
    });
    const byComplaint = await findTools(deps, { query: 'complaintmarker' });
    expect(byComplaint.map((r) => r.tool.id)).toContain(id);
    const withComplaint = byComplaint.find((r) => r.tool.id === id)!;
    expect(withComplaint.reviews.complaints).toEqual({ open: 1, total: 1 });
    expect(withComplaint.warnings).toContain('complaint_open');
    expect((await store.get(id))?.status).toBe('active');

    // use не создаёт отзыв/жалобу
    const notesBefore = (await store.list({ type: 'note' })).length;
    const complaintsBefore = (await store.list({ type: 'complaint' })).length;
    await useTool(deps, { nameOrId: id, actor: 'user:test' });
    expect((await store.list({ type: 'note' })).length).toBe(notesBefore);
    expect((await store.list({ type: 'complaint' })).length).toBe(complaintsBefore);
  });

  it('shows Wiki links only via sources and enriches nothing when absent', async () => {
    const id = await register('wikified', { contractOut: 'wikimarker' });
    const card = (await store.get(id))!;
    wiki.save({
      id: 'wiki:wikified-procedure',
      type: 'topic',
      title: 'Wikified procedure',
      summary: 'Procedure summary',
      author: 'agent:test',
      keywords: [],
      aliases: [],
      questions: [],
      sources: [{ id, revision: learningSignalRevision(card) }],
      related: [],
      partial: false,
      conflicted: false,
    });
    const linked = await findTools(deps, { query: 'wikimarker' });
    expect(linked[0]?.wiki).toEqual([{ id: 'wiki:wikified-procedure', title: 'Wikified procedure' }]);

    const plainId = await register('plain', { contractOut: 'plainmarker' });
    const plain = await findTools(deps, { query: 'plainmarker' });
    expect(plain.map((r) => r.tool.id)).toEqual([plainId]);
    expect(plain[0]?.wiki).toEqual([]);
  });

  it('legacy candidate with NULL tool_meta is found via old columns with limited fallback', async () => {
    const id = await register('legacycard', { tags: ['legacytag'], contractOut: 'legacyout' });
    await store.update(id, { status: 'candidate' });
    const card = (await store.get(id)) as ToolObject;
    await index.rebuild([card]);
    const db = new DatabaseSync(join(dir, '.wolf', 'memory', 'index.sqlite'));
    try {
      db.prepare('UPDATE memory_meta SET tool_meta = NULL WHERE memory_id = ?').run(id);
    } finally {
      db.close();
    }
    const getSpy = vi.spyOn(store, 'get');
    const results = await findTools(deps, { query: 'legacycard' });
    expect(results).toHaveLength(1);
    expect(results[0]?.tool.name).toBe('legacycard');
    expect(results[0]?.warnings).toContain('legacy_candidate');
    expect(getSpy).toHaveBeenCalledWith(id);
    getSpy.mockRestore();
  });

  it('NFR-02: indexing does not read sources; find reads only final ≤limit results', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(await register(`batch${i}`, { contractOut: 'batchterm shared' }));
    counts.digest = 0;
    counts.read = 0;
    await index.indexObject((await store.get(ids[0]!))!);
    expect(counts.digest + counts.read).toBe(0);

    const results = await findTools(deps, { query: 'batchterm' });
    expect(results.length).toBe(5);
    expect(counts.digest + counts.read).toBeLessThanOrEqual(results.length);
    counts.digest = 0;
    counts.read = 0;
    const limited = await findTools(deps, { query: 'batchterm', limit: 2 });
    expect(limited).toHaveLength(2);
    expect(counts.digest + counts.read).toBeLessThanOrEqual(2);
  });

  it('sorts by raw bm25 rank before importance and confidence', async () => {
    const better = await register('rankbetter', {
      contractIn: 'rankterm rankterm rankterm',
      contractOut: 'rankterm',
    });
    const worse = await register('rankworse', { contractIn: 'rankterm noise', contractOut: 'other' });
    await store.update(worse, { importance: 1, confidence: 'high' } as never);
    await store.update(better, { importance: 0, confidence: 'low' } as never);
    await index.indexObject((await store.get(worse))!);
    await index.indexObject((await store.get(better))!);
    const results = await findTools(deps, { query: 'rankterm' });
    expect(results[0]?.tool.id).toBe(better);
  });
  it('natural language query finds by significant words and related resource path (4.1.1)', async () => {
    writeFileSync(join(dir, 'scripts', 'unique_extra_resource.py'), 'print("resource")\n');
    const id = await register('mt5-report', {
      contractOut: 'Разбор отчёта тестера MT5 и извлечение сделок',
      resourcePaths: ['scripts/unique_extra_resource.py'],
    });
    const natural = await findTools(deps, { query: 'чем можно разобрать отчёт тестера MT5 и извлечь сделки' });
    expect(natural[0]?.tool.id).toBe(id);
    const byResource = await findTools(deps, { query: 'уникальное имя unique_extra_resource.py' });
    expect(byResource.map((r) => r.tool.id)).toContain(id);
  });

  it('tool Wiki revision covers source/path/contracts but ignores usage counters (4.1.1)', async () => {
    const id = await register('revtool', { contractOut: 'revmarker' });
    const card = (await store.get(id)) as ToolObject;
    const initial = learningSignalRevision(card);
    const used = await useTool(deps, { nameOrId: id, actor: 'user:test' });
    expect(learningSignalRevision(used)).toBe(initial);

    writeFileSync(join(dir, 'scripts/revtool.py'), 'print("changed")\n');
    await registerTool(deps, {
      scriptPath: 'scripts/revtool.py',
      name: 'revtool',
      language: 'python',
      contractOut: 'revmarker',
      update: id,
      createdBy: 'user:test',
    });
    const afterSource = (await store.get(id)) as ToolObject;
    expect(learningSignalRevision(afterSource)).not.toBe(initial);

    await registerTool(deps, {
      scriptPath: 'scripts/revtool.py',
      name: 'revtool',
      language: 'python',
      contractOut: 'changed contract output',
      update: id,
      createdBy: 'user:test',
    });
    const afterContract = (await store.get(id)) as ToolObject;
    expect(learningSignalRevision(afterContract)).not.toBe(learningSignalRevision(afterSource));
  });
  it('records aggregated tool counters when analytics.collect is enabled (4.1.1)', async () => {
    mkdirSync(join(dir, '.wolf'), { recursive: true });
    writeFileSync(join(dir, '.wolf', 'config.yaml'), 'analytics:\n  collect: true\n');
    const id = await register('counter-tool', { contractOut: 'countermarker' });
    writeFileSync(join(dir, 'scripts', 'add-counter.py'), 'print("add")\n');
    await addMemoryObject(deps, {
      type: 'tool',
      title: 'Tool: add-counter',
      createdBy: 'user:test',
      extra: { name: 'add-counter', script_path: 'scripts/add-counter.py', language: 'python' },
    });
    await findTools(deps, { query: 'countermarker' });
    await findTools(deps, { query: 'nomatchcounter' });
    await useTool(deps, { nameOrId: id, actor: 'user:test' });
    await registerTool(deps, {
      scriptPath: 'scripts/counter-tool.py',
      name: 'counter-tool',
      language: 'python',
      update: id,
      createdBy: 'user:test',
    });
    const report = readCallMetrics(dir);
    expect(report.tool_counters).toMatchObject({
      tool_created: 2,
      tool_updated: 1,
      tool_reused: 1,
      tool_searches: 2,
      tool_search_hits: 1,
      tool_search_misses: 1,
    });
    expect(report.tool_rates.search_hit_rate_pct).toBe(50);
    expect(report.tool_rates.reuse_rate_pct).toBeCloseTo(((1 + 1) / 4) * 100, 1);
  });
});
