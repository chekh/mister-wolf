import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteVectorStore } from '../../../src/adapters/sqlite/sqlite-vector-store.js';
import { VectorStoreMismatchError } from '../../../src/ports/vector-store.port.js';
import type { VectorFragmentInput } from '../../../src/ports/vector-store.port.js';
import { createHash } from 'node:crypto';

/** 3.15.0 phase B (design §4.2/§4.4, REQ-B3): vector cache behaviour. */

let dir: string;
const MODEL = 'Xenova/multilingual-e5-small';
const DIM = 4; // tiny dim keeps the math readable; the code is dim-agnostic

function store(model = MODEL, dim = DIM): SqliteVectorStore {
  return new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model, dim });
}

function fragment(id: string, sourceId: string, vector: number[], text = `text of ${id}`): VectorFragmentInput {
  const embedding = new Float32Array(vector);
  return {
    fragmentId: id,
    sourceId,
    sourceKind: 'memory',
    sourceRevision: 'a'.repeat(64),
    kind: 'decision',
    title: `title ${id}`,
    text,
    textRef: null,
    contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
    dim: vector.length,
    embedding,
    model: MODEL,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-vector-store-'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('SqliteVectorStore', () => {
  it('upsert + queryKnn rank by dot product of normalized vectors', () => {
    const s = store();
    s.upsert([
      fragment('f1', 'mem_1', [1, 0, 0, 0]),
      fragment('f2', 'mem_2', [0.6, 0.8, 0, 0]),
      fragment('f3', 'mem_3', [-1, 0, 0, 0]),
    ]);
    const hits = s.queryKnn(new Float32Array([1, 0, 0, 0]), 2);
    expect(hits.map((hit) => hit.fragmentId)).toEqual(['f1', 'f2']);
    expect(hits[0].score).toBeCloseTo(1, 5);
    expect(hits[1].score).toBeCloseTo(0.6, 5);
    // L2 normalization happens at upsert: a non-unit input still matches cosine.
    s.upsert([fragment('f4', 'mem_4', [0, 0, 5, 0])]);
    const hits2 = s.queryKnn(new Float32Array([0, 0, 1, 0]), 1);
    expect(hits2[0].fragmentId).toBe('f4');
    expect(hits2[0].score).toBeCloseTo(1, 5);
  });

  it('reports stats and count', () => {
    const s = store();
    expect(s.count()).toBe(0);
    s.upsert([fragment('f1', 'mem_1', [1, 0, 0, 0]), fragment('f2', 'mem_2', [0, 1, 0, 0])]);
    const stats = s.stats();
    expect(stats.fragments).toBe(2);
    expect(stats.model).toBe(MODEL);
    expect(stats.dim).toBe(DIM);
    expect(stats.schemaVersion).toBe(1);
    expect(stats.bytes).toBeGreaterThan(0);
  });

  it('purgeBySource removes all fragments of a source only', () => {
    const s = store();
    s.upsert([
      fragment('wiki:a#s1', 'wiki:a', [1, 0, 0, 0]),
      fragment('wiki:a#s2', 'wiki:a', [0, 1, 0, 0]),
      fragment('mem_x', 'mem_x', [0, 0, 1, 0]),
    ]);
    s.purgeBySource(['wiki:a']);
    expect([...s.existing().keys()]).toEqual(['mem_x']);
  });

  it('incremental diff: changed fragment re-embeds, unchanged skips via existing()', () => {
    const s = store();
    s.upsert([fragment('mem_1', 'mem_1', [1, 0, 0, 0], 'original text')]);
    const stored = s.existing().get('mem_1');
    expect(stored).toBeDefined();
    // Same text → the indexer compares hashes and skips.
    const sameText = fragment('mem_1', 'mem_1', [1, 0, 0, 0], 'original text');
    expect(sameText.contentHash).toBe(stored!.contentHash);
    // Changed text → different hash → re-embed.
    const changed = fragment('mem_1', 'mem_1', [0.5, 0.5, 0.5, 0.5], 'changed text');
    expect(changed.contentHash).not.toBe(stored!.contentHash);
    s.upsert([changed]);
    expect(s.existing().get('mem_1')!.contentHash).toBe(changed.contentHash);
    expect(s.queryKnn(new Float32Array([0.5, 0.5, 0.5, 0.5]), 1)[0].fragmentId).toBe('mem_1');
  });

  it('a foreign model/dim is a clear rebuild error, not silent mixing', () => {
    const s = store();
    s.upsert([fragment('f1', 'mem_1', [1, 0, 0, 0])]);
    const other = new SqliteVectorStore(join(dir, 'vectors-v1-main.sqlite'), { model: 'BGE-M3', dim: DIM });
    expect(() => other.stats()).toThrow(VectorStoreMismatchError);
    expect(() => other.stats()).toThrow(/wolf embeddings rebuild/);
    // The original store keeps working.
    expect(s.count()).toBe(1);
  });

  it('scan streams in rowid chunks (no LIMIT/OFFSET) — many fragments in one pass', () => {
    const s = store();
    const fragments: VectorFragmentInput[] = [];
    for (let i = 0; i < 2500; i++) {
      const a = (i % 7) / 7;
      fragments.push(fragment(`f${i}`, `mem_${i}`, [a, 1 - a, 0, 0]));
    }
    s.upsert(fragments);
    const hits = s.queryKnn(new Float32Array([1, 0, 0, 0]), 5);
    expect(hits).toHaveLength(5);
    // L2-normalized [6/7, 1/7, 0, 0] · [1,0,0,0] = 6/√37 ≈ 0.9864.
    expect(hits[0].score).toBeCloseTo(6 / Math.sqrt(37), 4);
  });
});
