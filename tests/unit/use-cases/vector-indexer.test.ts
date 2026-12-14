import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCliContainer } from '../../../src/bootstrap/container.js';
import { buildVectorIndex, enumerateFragments } from '../../../src/app/use-cases/vector-indexer.js';
import { EmbeddingsWorkerLock } from '../../../src/app/use-cases/embeddings-worker-lock.js';
import { SqliteVectorStore } from '../../../src/adapters/sqlite/sqlite-vector-store.js';
import { DEFAULT_EMBEDDINGS_CONFIG } from '../../../src/domain/embeddings.js';
import type { EmbeddingsConfig, EmbeddableKind } from '../../../src/domain/embeddings.js';
import type { EmbeddingProvider } from '../../../src/ports/embedding-provider.port.js';
import type { MemoryObject } from '../../../src/domain/schemas/memory-object-schema.js';

/**
 * 3.15.0 phase B (REQ-B4/B5, design §4.6/§4.7): fragment enumeration and the
 * incremental build flow with a deterministic fake provider (no ORT needed).
 * F1 (review): assertions check the FINAL STORE CONTENT — per-source
 * purge→upsert means a changed source carries only its new fragments, and a
 * build stopped by pause/limit leaves old vectors of not-yet-rebuilt sources.
 * F1-R1 (review): a stop INSIDE a long source (its purge already ran, part of
 * the new fragments recorded) must resume as a whole-source rebuild —
 * flush-or-keep, the recorded head is never dropped.
 */

let dir: string;
let app: ReturnType<typeof createCliContainer>;

const DIM = 8;
const MODEL = 'test-model';

/** Deterministic trigram-hash vectors: similar texts → similar vectors. */
function fakeVector(text: string): Float32Array {
  const vec = new Float32Array(DIM);
  const trigrams = text.toLowerCase().match(/.{1,3}/gu) ?? [];
  for (const tri of trigrams) {
    const digest = createHash('sha256').update(tri, 'utf8').digest();
    vec[digest[0] % DIM] += 1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIM; i++) vec[i] /= norm;
  return vec;
}

function fakeProvider(): EmbeddingProvider {
  return {
    model: MODEL,
    dim: DIM,
    embedPassages: async (texts) => texts.map(fakeVector),
    embedQuery: async (text) => fakeVector(text),
    release: async () => {},
  };
}

function config(overrides: Partial<EmbeddingsConfig> = {}): EmbeddingsConfig {
  const base = structuredClone(DEFAULT_EMBEDDINGS_CONFIG);
  return {
    ...base,
    ...overrides,
    resources: { ...base.resources, ...overrides.resources },
    indexing: { ...base.indexing, ...overrides.indexing },
    storage: { ...base.storage, ...overrides.storage },
    retrieval: { ...base.retrieval, ...overrides.retrieval },
  };
}

const TIMING = { heartbeatMs: 200, staleMs: 500, pollMs: 25, idleTimeoutMs: 300 };

/** Fragment text of a memory object, exactly as the indexer builds it. */
function objectText(object: Pick<MemoryObject, 'title' | 'body'>): string {
  return `${object.title}\n\n${object.body}`.trim();
}

function contentHashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function saveObject(type: string, title: string, body: string): Promise<MemoryObject> {
  const now = new Date().toISOString();
  const id = app.idGen.generateMemoryId(new Date(now), title);
  await app.store.save({
    id,
    type,
    title,
    body,
    status: 'active',
    review_state: 'accepted',
    confidence: 'medium',
    importance: 0.5,
    created_at: now,
    updated_at: now,
    created_by: 'user:test',
    schema_version: 1,
    source: { kind: 'manual' },
    related: { files: [], docs: [], decisions: [] },
    tags: [],
    superseded_by: null,
    memory_class: 'working',
    truth_role: 'accepted_knowledge',
    lifetime: 'long_term',
  });
  return (await app.store.get(id))!;
}

async function seed(): Promise<void> {
  writeFileSync(
    join(dir, 'guide.md'),
    '# Guide\n\nDeploy steps for the wolf service.\n\n## Ops\n\nRestart the queue worker nightly.'
  );
  await saveObject(
    'decision',
    'Queue worker restart policy',
    'Restart the queue worker nightly to bound memory growth.'
  );
  await saveObject(
    'rule',
    'Never edit generated files',
    'Generated files are rebuilt by the build pipeline; edit sources instead.'
  );
  await saveObject(
    'lesson',
    'Deploy needs the schema check first',
    'A deploy without the schema check fails at runtime.'
  );
  const refresh = await app.knowledge.refresh();
  const hit = await app.documents.search('Deploy', 3);
  const docId = hit[0]?.node.id ?? 'doc:guide.md';
  await app.wiki.run({
    action: 'contribute',
    input: {
      author: 'agent:lead',
      id: 'wiki:deploy',
      type: 'topic',
      title: 'Deploy overview',
      summary: 'How to deploy the wolf service and keep the queue healthy.',
      aliases: [],
      questions: [],
      keywords: [],
      related: [],
      sources: [{ id: docId, revision: (await app.documents.get(docId))!.revision }],
    },
  });
  void refresh;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-vector-indexer-'));
  writeFileSync(join(dir, 'package.json'), '{}');
  app = createCliContainer(dir);
  await seed();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function deps() {
  return { store: app.store, index: app.index, wiki: app.pages.index, documents: app.documents };
}

function buildOptions(cfg: EmbeddingsConfig, lock: EmbeddingsWorkerLock, store: SqliteVectorStore) {
  return {
    provider: fakeProvider(),
    vectorStore: store,
    vectorStoreBytes: () => store.fileBytes(),
    lock,
    project: dir,
    config: cfg,
    batchSize: cfg.resources.batchSize,
    batchPauseMs: 0,
    maxStorageMb: cfg.resources.maxStorageMb,
    incremental: cfg.indexing.incremental,
  };
}

function freshLock(): EmbeddingsWorkerLock {
  return new EmbeddingsWorkerLock(join(tmpdir(), `wolf-emb-lock-${Date.now()}-${Math.random()}`), TIMING);
}

/**
 * A 5-fragment source (batch_size=2 → 3 batches): the indexer folds
 * title+paragraph-1 into fragment #p1 and keeps each remaining ~1000-char
 * paragraph as its own fragment (#p2..#p5). Prefix separates old/new bodies.
 */
function longBody(prefix: string): string {
  const para = (i: number) => (`${prefix} fragment ${i + 1} of 5 ` + 'y'.repeat(1200)).slice(0, 1000);
  return [para(1), para(2), para(3), para(4), para(5)].join('\n\n');
}

function longTexts(prefix: string, title: string): string[] {
  const para = (i: number) => (`${prefix} fragment ${i + 1} of 5 ` + 'y'.repeat(1200)).slice(0, 1000);
  return [`${title}\n\n${para(1)}`, para(2), para(3), para(4), para(5)];
}

/** Fake provider that trips the lock's pause after its first embedded batch. */
function providerPausingAfterFirstBatch(lock: EmbeddingsWorkerLock): EmbeddingProvider {
  const base = fakeProvider();
  let calls = 0;
  return {
    ...base,
    embedPassages: async (texts) => {
      const vectors = await base.embedPassages(texts);
      calls += 1;
      if (calls === 1) lock.setPaused(true);
      return vectors;
    },
  };
}

describe('vector indexer', () => {
  it('indexes the intelligence layer: wiki page + live decision/rule/lesson', async () => {
    const cfg = config();
    const declarations = await enumerateFragments(deps(), cfg);
    const kinds = new Set(declarations.map((f) => f.kind));
    expect(kinds).toEqual(new Set<EmbeddableKind>(['wiki', 'decision', 'rule', 'lesson']));
    const bySource = new Map(declarations.map((f) => [f.sourceId, f]));
    expect(bySource.get('wiki:deploy')?.text).toContain('Deploy overview');
    expect(declarations.find((f) => f.kind === 'lesson' && f.text.includes('schema check'))).toBeDefined();
    // Build writes them into the vector store.
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    const result = await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    expect(result.stopped).toBe('done');
    expect(result.built).toBe(declarations.length);
    expect(store.count()).toBe(declarations.length);
    store.close();
  });

  it('F1 final content: a changed source carries only its NEW fragments (old gone)', async () => {
    const cfg = config();
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    const lock = freshLock();
    const first = await buildVectorIndex(deps(), buildOptions(cfg, lock, store));
    expect(first.built).toBeGreaterThan(0);
    const second = await buildVectorIndex(deps(), buildOptions(cfg, lock, store));
    expect(second.built).toBe(0);
    expect(second.skipped).toBe(first.built);
    // Change one memory object → exactly its fragments rebuild.
    const lesson = (await app.store.list({ type: 'lesson' }))[0];
    const newBody = 'The schema check must run before every deploy, always.';
    await app.store.update(lesson.id, { body: newBody });
    app = createCliContainer(dir);
    const third = await buildVectorIndex(deps(), buildOptions(cfg, lock, store));
    expect(third.built).toBe(1);
    // Final content, not counters: the stored fragment of the changed source
    // is the NEW text only — the old body is nowhere in the store.
    const newFullText = `${lesson.title}\n\n${newBody}`;
    const hit = store.queryKnn(fakeVector(newFullText), 1)[0];
    expect(hit.sourceId).toBe(lesson.id);
    expect(hit.text).toBe(newFullText);
    const storedMeta = store.existing().get(lesson.id);
    expect(storedMeta?.contentHash).toBe(contentHashOf(newFullText));
    const storedTexts = [...store.existing().keys()].map((id) => id);
    expect(storedTexts).toContain(lesson.id);
    expect(store.count()).toBe(first.built); // 1:1 replacement, no orphan, no loss
    store.close();
  });

  it('a vanished source is purged from the store', async () => {
    const cfg = config();
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    const depsBuilt = deps();
    await buildVectorIndex(depsBuilt, buildOptions(cfg, freshLock(), store));
    const lesson = (await app.store.list({ type: 'lesson' }))[0];
    await app.store.update(lesson.id, { status: 'archived' });
    app = createCliContainer(dir);
    const result = await buildVectorIndex(depsBuilt, buildOptions(cfg, freshLock(), store));
    expect(result.removed).toBe(1);
    expect(store.existing().has(lesson.id)).toBe(false);
    store.close();
  });

  it('F1 final content: a paused build leaves old vectors of untouched AND changed sources in place', async () => {
    const cfg = config();
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    const lock = freshLock();
    await buildVectorIndex(deps(), buildOptions(cfg, lock, store));
    const before = store.count();
    // One CHANGED source and one NEW source are pending; the build is paused
    // before the first batch — nothing may be purged or written.
    const decision = (await app.store.list({ type: 'decision' }))[0];
    await app.store.update(decision.id, { body: 'Replaced decision body that must NOT appear after a pause.' });
    const pending = await saveObject(
      'lesson',
      'Brand new lesson after pause',
      'This pending source must stay out of the store while paused.'
    );
    app = createCliContainer(dir);
    lock.setPaused(true);
    const result = await buildVectorIndex(deps(), buildOptions(cfg, lock, store));
    expect(result.stopped).toBe('paused');
    expect(result.built).toBe(0);
    expect(store.count()).toBe(before); // processed: nothing; unprocessed: untouched
    // The changed source keeps its OLD vector/text.
    const oldFullText = objectText(decision);
    const hit = store.queryKnn(fakeVector(oldFullText), 1)[0];
    expect(hit.sourceId).toBe(decision.id);
    expect(hit.text).toBe(oldFullText);
    expect(store.existing().get(decision.id)?.contentHash).toBe(contentHashOf(oldFullText));
    // The pending new source never landed.
    expect(store.existing().has(pending.id)).toBe(false);
    lock.setPaused(false);
    store.close();
  });

  it('F1 final content: a limit stop keeps old vectors of processed AND unprocessed sources', async () => {
    const cfg = config();
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    const before = store.count();
    const decision = (await app.store.list({ type: 'decision' }))[0];
    await app.store.update(decision.id, { body: 'Changed decision body pending under a tiny storage limit.' });
    const pending = await saveObject(
      'lesson',
      'Pending lesson under limit',
      'Pending source that must not be written under the limit.'
    );
    app = createCliContainer(dir);
    const result = await buildVectorIndex(deps(), {
      ...buildOptions(cfg, freshLock(), store),
      maxStorageMb: 0.000001,
    });
    expect(result.stopped).toBe('limit');
    expect(result.hint).toContain('purge');
    expect(result.hint).toContain('include');
    expect(result.built).toBe(0);
    expect(store.count()).toBe(before);
    const oldFullText = objectText(decision);
    const hit = store.queryKnn(fakeVector(oldFullText), 1)[0];
    expect(hit.sourceId).toBe(decision.id);
    expect(hit.text).toBe(oldFullText);
    expect(store.existing().get(decision.id)?.contentHash).toBe(contentHashOf(oldFullText));
    expect(store.existing().has(pending.id)).toBe(false);
    store.close();
  });

  // F1-R1 regression: the diff groups per source BEFORE matching, so a source
  // with any changed fragment is rebuilt as a whole on resume — a partial stop
  // inside it (purge already ran, batches 1..k recorded) can never leave only
  // the missing tail in todo and purge the recorded head away.

  it('F1-R1: a pause INSIDE a long source resumes as a whole-source rebuild (no head loss)', async () => {
    const cfg = config({ resources: { batchSize: 2 } });
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    const title = 'Long source under a tiny batch';
    const long = await saveObject('lesson', title, longBody('old resume'));
    app = createCliContainer(dir);
    await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    const total = store.count();
    expect(total).toBeGreaterThan(5);
    // The whole body changes: 5 NEW fragments must replace the 5 old ones.
    await app.store.update(long.id, { body: longBody('new resume') });
    app = createCliContainer(dir);
    // Batch 1 lands, then the pause trips INSIDE the long source: its purge
    // already ran and 2 of the 5 new fragments are recorded.
    const lock = freshLock();
    const interrupted = await buildVectorIndex(deps(), {
      ...buildOptions(cfg, lock, store),
      provider: providerPausingAfterFirstBatch(lock),
    });
    expect(interrupted.stopped).toBe('paused');
    expect(interrupted.built).toBe(2);
    expect(interrupted.removed).toBe(5);
    // The purge of the 5 old fragments already ran; only batch 1 (2 new) is in.
    expect(store.count()).toBe(total - 5 + interrupted.built);
    const newTexts = longTexts('new resume', title);
    expect(store.existing().get(`${long.id}#p1`)?.contentHash).toBe(contentHashOf(newTexts[0]));
    expect(store.existing().get(`${long.id}#p2`)?.contentHash).toBe(contentHashOf(newTexts[1]));
    expect(store.existing().has(`${long.id}#p3`)).toBe(false);
    // Resume: flush-or-keep of the whole source — the recorded head survives.
    const resumed = await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    expect(resumed.stopped).toBe('done');
    expect(resumed.built).toBe(5);
    expect(resumed.removed).toBe(2);
    expect(store.count()).toBe(total); // 5 old → 5 new: no orphans, no loss
    const stored = store.existing();
    newTexts.forEach((text, i) => {
      expect(stored.get(`${long.id}#p${i + 1}`)?.contentHash).toBe(contentHashOf(text));
    });
    const sourceHits = store.queryKnn(fakeVector(newTexts[0]), store.count()).filter((h) => h.sourceId === long.id);
    expect(sourceHits).toHaveLength(5);
    expect(new Set(sourceHits.map((h) => h.text))).toEqual(new Set(newTexts));
    // Stable point: a repeated increment after the resume changes nothing.
    const stable = await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    expect(stable.stopped).toBe('done');
    expect(stable.built).toBe(0);
    expect(stable.skipped).toBe(total);
    expect(store.count()).toBe(total);
    store.close();
  });

  it('F1-R1: a limit stop INSIDE a long source resumes as a whole-source rebuild', async () => {
    const cfg = config({ resources: { batchSize: 2 } });
    const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM });
    const title = 'Long source under a storage limit';
    const long = await saveObject('lesson', title, longBody('old limit'));
    app = createCliContainer(dir);
    await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    const total = store.count();
    await app.store.update(long.id, { body: longBody('new limit') });
    app = createCliContainer(dir);
    // Fabricated byte counter: the per-batch limit check passes only for the
    // FIRST batch, so the stop lands inside the long source (2 of 5 written).
    let batches = 0;
    const provider: EmbeddingProvider = {
      ...fakeProvider(),
      embedPassages: async (texts) => {
        batches += 1;
        return texts.map(fakeVector);
      },
    };
    const interrupted = await buildVectorIndex(deps(), {
      ...buildOptions(cfg, freshLock(), store),
      provider,
      vectorStoreBytes: () => (batches >= 1 ? 1 << 30 : 0),
    });
    expect(interrupted.stopped).toBe('limit');
    expect(interrupted.hint).toContain('max_storage_mb');
    expect(interrupted.built).toBe(2);
    // The purge of the 5 old fragments already ran; only batch 1 (2 new) is in.
    expect(store.count()).toBe(total - 5 + interrupted.built);
    // Resume with the real byte counter: the source is rebuilt as a whole.
    const resumed = await buildVectorIndex(deps(), buildOptions(cfg, freshLock(), store));
    expect(resumed.stopped).toBe('done');
    expect(resumed.built).toBe(5);
    expect(resumed.removed).toBe(2);
    expect(store.count()).toBe(total);
    const newTexts = longTexts('new limit', title);
    const stored = store.existing();
    newTexts.forEach((text, i) => {
      expect(stored.get(`${long.id}#p${i + 1}`)?.contentHash).toBe(contentHashOf(text));
    });
    const sourceHits = store.queryKnn(fakeVector(newTexts[0]), store.count()).filter((h) => h.sourceId === long.id);
    expect(sourceHits).toHaveLength(5);
    expect(new Set(sourceHits.map((h) => h.text))).toEqual(new Set(newTexts));
    store.close();
  });

  it('mode all adds doc sections; mode smart excludes them (REQ-B10 hook)', async () => {
    const smart = await enumerateFragments(deps(), config());
    expect(smart.some((f) => f.kind === 'doc')).toBe(false);
    const all = await enumerateFragments(
      deps(),
      config({ indexing: { ...DEFAULT_EMBEDDINGS_CONFIG.indexing, mode: 'all' } })
    );
    expect(all.some((f) => f.kind === 'doc' && f.text.includes('Restart the queue worker nightly'))).toBe(true);
    expect(all.length).toBeGreaterThan(smart.length);
  });
});
