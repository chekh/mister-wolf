import type { EmbeddableKind } from '../domain/embeddings.js';

/**
 * 3.15.0 phase B (design §4.2): a fragment is one embedded unit of a source —
 * a wiki page, a memory object (possibly split into #p1..#pN parts) or a
 * document section (`all` indexing mode).
 */
export interface VectorFragmentInput {
  fragmentId: string;
  /** Stable source identity for purge/validation: `wiki:<id>` | `mem_<id>` | `doc:<path>#<anchor>`. */
  sourceId: string;
  sourceKind: 'wiki' | 'memory' | 'document';
  sourceRevision: string;
  /** Intelligence-layer kind (REQ-B4). */
  kind: EmbeddableKind | 'doc';
  title: string | null;
  /** The exact text whose embedding is stored (hash↔vector atomicity, design §4.7). */
  text: string;
  /** JSON coordinates of the source ({path|page, startLine, endLine}) or null. */
  textRef: string | null;
  contentHash: string;
  dim: number;
  /** L2-normalized embedding (normalization happens at upsert — search is a dot product). */
  embedding: Float32Array;
  model: string;
}

export interface VectorFragmentMeta {
  fragmentId: string;
  contentHash: string;
  sourceRevision: string;
}

export interface VectorHit {
  fragmentId: string;
  sourceId: string;
  sourceRevision: string;
  kind: string;
  title: string | null;
  text: string;
  /** Dot product of normalized vectors (= cosine). */
  score: number;
}

export interface VectorStoreStats {
  fragments: number;
  bytes: number;
  schemaVersion: number | null;
  model: string | null;
  dim: number | null;
  lastBuildAt: string | null;
}

export interface VectorQueryFilter {
  kinds?: readonly string[];
}

/**
 * Vector fragment storage and exact nearest-neighbour search (design §4.4
 * ADR-3: BLOB float32 + JS dot-product scan). The interface allows a future
 * engine swap (vec0) without touching the layers above.
 */
export interface VectorStore {
  /** Write a batch atomically (one transaction per call). */
  upsert(fragments: readonly VectorFragmentInput[]): void;
  /** Stored fragment metadata for incremental diffing (design §4.7). */
  existing(): Map<string, VectorFragmentMeta>;
  /** Exact top-k by dot product; streaming scan, the database is not loaded into RAM. */
  queryKnn(vector: Float32Array, k: number, filter?: VectorQueryFilter): VectorHit[];
  /** Delete all fragments of the given sources (a vanished object/page). */
  purgeBySource(sourceIds: readonly string[]): void;
  stats(): VectorStoreStats;
  count(): number;
  /** Release any held resources (no-op for per-operation connections; kept for the contract). */
  close(): void;
}

/** Stored meta (model/dim) disagrees with the requested configuration. */
export class VectorStoreMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VectorStoreMismatchError';
  }
}
