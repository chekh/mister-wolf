import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCliContainer } from '../../../src/bootstrap/container.js';
import { ProjectKnowledge } from '../../../src/app/use-cases/project-knowledge.js';
import { buildVectorIndex } from '../../../src/app/use-cases/vector-indexer.js';
import { EmbeddingsWorkerLock } from '../../../src/app/use-cases/embeddings-worker-lock.js';
import { SqliteVectorStore } from '../../../src/adapters/sqlite/sqlite-vector-store.js';
import { DEFAULT_EMBEDDINGS_CONFIG } from '../../../src/domain/embeddings.js';
import type { EmbeddingsConfig } from '../../../src/domain/embeddings.js';
import { ProviderUnavailableError } from '../../../src/adapters/embeddings/onnx-embedding-provider.js';
import type { EmbeddingProvider } from '../../../src/ports/embedding-provider.port.js';
import type { VectorKnowledgeDependencies } from '../../../src/app/use-cases/vector-retrieval.js';
import { createHash } from 'node:crypto';

/**
 * 3.15.0 phase B (REQ-B8, design §4.8, ADR-7): vector/hybrid modes, the
 * fallback matrix (no config / disabled / paused / foreign model / corrupt
 * base / missing package) and RRF merging — with a deterministic fake
 * provider, plus one real-provider fallback path (missing ORT).
 */

let dir: string;
let app: ReturnType<typeof createCliContainer>;

const DIM = 8;
const MODEL = 'test-model';
const TIMING = { heartbeatMs: 200, staleMs: 500, pollMs: 25, idleTimeoutMs: 300 };

function fakeVector(text: string): Float32Array {
  const vec = new Float32Array(DIM);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    const digest = createHash('sha256').update(word, 'utf8').digest();
    vec[digest[0] % DIM] += 1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIM; i++) vec[i] /= norm;
  return vec;
}

const fakeProvider = (): EmbeddingProvider => ({
  model: MODEL,
  dim: DIM,
  embedPassages: async (texts) => texts.map(fakeVector),
  embedQuery: async (text) => fakeVector(text),
  release: async () => {},
});

function config(overrides: Partial<EmbeddingsConfig> = {}): EmbeddingsConfig {
  const base = structuredClone(DEFAULT_EMBEDDINGS_CONFIG);
  const merged = {
    ...base,
    ...overrides,
    resources: { ...base.resources, ...overrides.resources },
    indexing: { ...base.indexing, ...overrides.indexing },
    storage: { ...base.storage, ...overrides.storage },
    retrieval: { ...base.retrieval, ...overrides.retrieval },
    enabled: overrides.enabled ?? true,
  };
  return merged;
}

function vectors(overrides: Partial<VectorKnowledgeDependencies> = {}, cfg = config()): VectorKnowledgeDependencies {
  const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: cfg.model, dim: DIM });
  return { config: cfg, store, provider: fakeProvider(), paused: () => false, ...overrides };
}

async function seed(): Promise<void> {
  writeFileSync(join(dir, 'queue.md'), '# Queue\n\nThe nightly restart keeps the worker memory bounded.');
  const now = new Date().toISOString();
  const save = async (type: string, title: string, body: string) => {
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
    return id;
  };
  await save('decision', 'Worker restart policy', 'Restart the nightly worker to bound memory growth.');
  const refresh = await app.knowledge.refresh();
  const hit = await app.documents.search('Queue', 3);
  await app.wiki.run({
    action: 'contribute',
    input: {
      author: 'agent:lead',
      id: 'wiki:queue',
      type: 'topic',
      title: 'Queue health',
      summary: 'The nightly worker restart keeps memory bounded.',
      aliases: [],
      questions: [],
      keywords: [],
      related: [],
      sources: [{ id: hit[0].node.id, revision: (await app.documents.get(hit[0].node.id))!.revision }],
    },
  });
  await refresh.has('queue.md');
}

async function buildVectors(cfg: EmbeddingsConfig): Promise<SqliteVectorStore> {
  const store = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: cfg.model, dim: DIM });
  const lock = new EmbeddingsWorkerLock(join(tmpdir(), `wolf-emb-lock-${Date.now()}`), TIMING);
  await buildVectorIndex(
    { store: app.store, index: app.index, wiki: app.pages.index, documents: app.documents },
    {
      provider: fakeProvider(),
      vectorStore: store,
      vectorStoreBytes: () => store.fileBytes(),
      lock,
      project: dir,
      config: cfg,
      batchPauseMs: 0,
    }
  );
  return store;
}

function knowledgeWith(vectorsDeps?: VectorKnowledgeDependencies): ProjectKnowledge {
  return new ProjectKnowledge(dir, {
    scanner: app.scanner,
    store: app.store,
    index: app.index,
    relations: app.relations,
    documents: app.documents,
    wiki: app.pages,
    vectors: vectorsDeps,
  });
}

const retrieve = (k: ProjectKnowledge, mode: string, query = 'nightly worker restart') =>
  k.retrieve({ action: 'context', query, mode, budget: 2500 });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-vector-retrieval-'));
  writeFileSync(join(dir, 'package.json'), '{}');
  app = createCliContainer(dir);
  await seed();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('vector/hybrid retrieval', () => {
  it('pure vector finds a memory decision via the fake provider', async () => {
    const cfg = config({ retrieval: { mode: 'vector', fallback: 'adaptive' } });
    const store = await buildVectors(cfg);
    const result = await retrieve(knowledgeWith(vectors({ store }, cfg)), 'vector');
    expect(result.mode).toBe('vector');
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results.some((row) => row.via === 'vector' && row.kind === 'decision')).toBe(true);
    store.close();
  });

  it('hybrid merges adaptive and vector rank lists (RRF keeps both sides)', async () => {
    const cfg = config({ retrieval: { mode: 'hybrid', fallback: 'adaptive' } });
    const store = await buildVectors(cfg);
    const result = await retrieve(knowledgeWith(vectors({ store }, cfg)), 'hybrid');
    expect(result.mode).toBe('hybrid');
    expect(result.results.some((row) => row.kind === 'decision')).toBe(true);
    // The adaptive leg (fts/wiki) is present in the merged list too.
    expect(result.results.some((row) => row.id.startsWith('doc:') || row.id.startsWith('wiki:'))).toBe(true);
    store.close();
  });

  it('stale fragments are dropped with a dropped_stale counter', async () => {
    const cfg = config({ retrieval: { mode: 'vector', fallback: 'adaptive' } });
    const store = await buildVectors(cfg);
    const object = (await app.store.list({ type: 'decision' }))[0];
    await app.store.update(object.id, { body: 'Restart policy replaced entirely.' });
    app = createCliContainer(dir);
    const result = await retrieve(knowledgeWith(vectors({ store }, cfg)), 'vector');
    expect(result.results.some((row) => row.id === object.id)).toBe(false);
    expect(result.dropped_stale).toBeGreaterThanOrEqual(1);
    store.close();
  });

  it('fallback matrix: no config / disabled / paused / foreign model / corrupt base / missing ORT', async () => {
    // 1) vectors not wired at all.
    const noVectors = await retrieve(knowledgeWith(), 'vector');
    expect(noVectors.mode).toBe('adaptive');
    expect(noVectors.mode_fallback).toBe('vector→adaptive');
    // 2) enabled: false.
    const disabled = await retrieve(knowledgeWith(vectors({}, config({ enabled: false }))), 'vector');
    expect(disabled.mode_fallback).toBe('vector→adaptive');
    // 3) retrieval.mode gates: vector mode needs ≠ disabled; hybrid needs 'hybrid'.
    const gated = await retrieve(knowledgeWith(vectors({}, config())), 'hybrid');
    expect(gated.mode_fallback).toBe('hybrid→adaptive');
    // 4) paused.
    const paused = await retrieve(knowledgeWith(vectors({ paused: () => true }, config())), 'vector');
    expect(paused.mode_fallback).toBe('vector→adaptive');
    // 5) foreign model in the base.
    writeFileSync(join(dir, 'vectors-v1-main.sqlite'), 'garbage not a database');
    const broken = await retrieve(
      knowledgeWith(
        vectors(
          { store: new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: MODEL, dim: DIM }) },
          config()
        )
      ),
      'vector'
    );
    expect(broken.mode_fallback).toBe('vector→adaptive');
    // 6) real provider path without ORT: the lazy import fails → adaptive.
    const containerVectors = app.vectors;
    const noOrt = await retrieve(knowledgeWith({ ...containerVectors, config: config() }), 'vector');
    expect(noOrt.mode).toBe('adaptive');
    expect(noOrt.mode_fallback).toBe('vector→adaptive');
  });

  it('a provider failure that is not availability-shaped propagates (no silent fallback)', async () => {
    const cfg = config({ retrieval: { mode: 'vector', fallback: 'adaptive' } });
    const store = await buildVectors(cfg);
    const exploding: EmbeddingProvider = {
      ...fakeProvider(),
      embedQuery: async () => {
        throw new TypeError('boom');
      },
    };
    await expect(retrieve(knowledgeWith(vectors({ store, provider: exploding }, cfg)), 'vector')).rejects.toThrow(
      'boom'
    );
    store.close();
  });

  it('container default (no config.yaml) gracefully falls back through the public entry', async () => {
    const result = await app.knowledge.retrieve({
      action: 'context',
      query: 'nightly restart',
      mode: 'vector',
      budget: 2500,
    });
    expect(result.mode).toBe('adaptive');
    expect(result.mode_fallback).toBe('vector→adaptive');
  });

  it('ProviderUnavailableError from a wired provider falls back without error', async () => {
    const cfg = config();
    const store = await buildVectors(cfg);
    const unavailable: EmbeddingProvider = {
      ...fakeProvider(),
      embedQuery: async () => {
        throw new ProviderUnavailableError('test: no model');
      },
    };
    const result = await retrieve(knowledgeWith(vectors({ store, provider: unavailable }, cfg)), 'vector');
    expect(result.mode).toBe('adaptive');
    expect(result.mode_fallback).toBe('vector→adaptive');
    store.close();
  });
});

it('drops unchanged Wiki revisions after their primary document changes and respects a busy provider', async () => {
  const cfg = config({ retrieval: { mode: 'hybrid', fallback: 'adaptive' } });
  const store = await buildVectors(cfg);
  try {
    const deps = vectors({ store }, cfg);
    const k = knowledgeWith(deps);
    const before = await retrieve(k, 'vector');
    expect(before.results.some((r) => r.id === 'wiki:queue')).toBe(true);
    writeFileSync(join(dir, 'queue.md'), '# Queue\n\nPolicy withdrawn.');
    for (const mode of ['vector', 'hybrid']) {
      const result = await retrieve(k, mode);
      expect(result.results.some((r) => r.id === 'wiki:queue')).toBe(false);
      expect(result.dropped_stale).toBeGreaterThan(0);
    }
    const busy = knowledgeWith({ ...deps, tryLease: () => null });
    expect(await retrieve(busy, 'vector')).toMatchObject({ mode_fallback: 'vector→adaptive' });
  } finally {
    store.close();
  }
});
