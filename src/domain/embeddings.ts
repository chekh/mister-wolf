/**
 * 3.15.0 phase B (REQ-B1..B11, design §4.10): embeddings configuration types.
 * The feature is an experiment — `enabled: false` by default; a missing or
 * broken config section silently yields the defaults (`.catch({})` pattern).
 */
export type EmbeddingsProviderId = 'onnx-e5-small';
export type EmbeddingsQuantization = 'int8';
export type EmbeddingsIndexingMode = 'smart' | 'all';
export type EmbeddingsRetrievalMode = 'disabled' | 'vector' | 'hybrid';
/** Fragment kinds of the intelligence layer (REQ-B4); doc sections only in `all` mode. */
export type EmbeddableKind = 'wiki' | 'decision' | 'rule' | 'lesson' | 'region';
export type EmbeddingsStorageEngine = 'blob' | 'vec0';

export interface EmbeddingsConfig {
  enabled: boolean;
  provider: EmbeddingsProviderId;
  /** Model repo id (design §4.3); BGE-M3 is a config-string swap hook, not implemented in 3.15.0. */
  model: string;
  quantization: EmbeddingsQuantization;
  resources: {
    /** REQ-B5/Q3: ONNX threads (owner contract: 1). */
    threads: number;
    batchSize: number;
    batchPauseMs: number;
    workerIdleTimeoutSec: number;
    /** NFR-B11: build stops with status + hint above this vector-database size. */
    maxStorageMb: number;
  };
  indexing: {
    mode: EmbeddingsIndexingMode;
    /** REQ-B5: re-index only fragments whose content hash changed (code constant flow). */
    incremental: boolean;
    include: EmbeddableKind[];
  };
  storage: {
    /** ADR-3: blob is the only engine in 3.15.0; 'vec0' is accepted but rejected at use time. */
    engine: EmbeddingsStorageEngine;
    precision: 'float32';
  };
  retrieval: {
    mode: EmbeddingsRetrievalMode;
    fallback: 'adaptive';
  };
}

export const DEFAULT_EMBEDDINGS_CONFIG: EmbeddingsConfig = {
  enabled: false,
  provider: 'onnx-e5-small',
  model: 'Xenova/multilingual-e5-small',
  quantization: 'int8',
  resources: {
    threads: 1,
    batchSize: 8,
    batchPauseMs: 100,
    workerIdleTimeoutSec: 60,
    maxStorageMb: 256,
  },
  indexing: {
    mode: 'smart',
    incremental: true,
    include: ['wiki', 'decision', 'rule', 'lesson', 'region'],
  },
  storage: { engine: 'blob', precision: 'float32' },
  retrieval: { mode: 'disabled', fallback: 'adaptive' },
};

const EMBEDDABLE_KINDS: readonly EmbeddableKind[] = ['wiki', 'decision', 'rule', 'lesson', 'region'];

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function kindList(value: unknown): EmbeddableKind[] {
  if (!Array.isArray(value)) return [...DEFAULT_EMBEDDINGS_CONFIG.indexing.include];
  const picked = value.filter(
    (k): k is EmbeddableKind => typeof k === 'string' && EMBEDDABLE_KINDS.includes(k as EmbeddableKind)
  );
  return picked.length > 0 ? picked : [...DEFAULT_EMBEDDINGS_CONFIG.indexing.include];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Merge a raw `embeddings` block (already YAML-parsed, possibly junk) with the
 * defaults. Unknown values fall back per field — an experimental option must
 * never break a command because of a typo in its config block.
 */
export function resolveEmbeddingsConfig(raw: unknown): EmbeddingsConfig {
  const rawConfig = record(raw);
  const rawResources = record(rawConfig.resources);
  const rawIndexing = record(rawConfig.indexing);
  const rawStorage = record(rawConfig.storage);
  const rawRetrieval = record(rawConfig.retrieval);
  return {
    enabled: rawConfig.enabled === true,
    provider: oneOf<EmbeddingsProviderId>(rawConfig.provider, ['onnx-e5-small'], 'onnx-e5-small'),
    model:
      typeof rawConfig.model === 'string' && rawConfig.model.trim() !== ''
        ? rawConfig.model
        : DEFAULT_EMBEDDINGS_CONFIG.model,
    quantization: oneOf<EmbeddingsQuantization>(rawConfig.quantization, ['int8'], 'int8'),
    resources: {
      threads: positiveInt(rawResources.threads, DEFAULT_EMBEDDINGS_CONFIG.resources.threads),
      batchSize: positiveInt(rawResources.batch_size, DEFAULT_EMBEDDINGS_CONFIG.resources.batchSize),
      batchPauseMs: positiveInt(rawResources.batch_pause_ms, DEFAULT_EMBEDDINGS_CONFIG.resources.batchPauseMs),
      workerIdleTimeoutSec: positiveInt(
        rawResources.worker_idle_timeout_sec,
        DEFAULT_EMBEDDINGS_CONFIG.resources.workerIdleTimeoutSec
      ),
      maxStorageMb: positiveInt(rawResources.max_storage_mb, DEFAULT_EMBEDDINGS_CONFIG.resources.maxStorageMb),
    },
    indexing: {
      mode: oneOf<EmbeddingsIndexingMode>(rawIndexing.mode, ['smart', 'all'], 'smart'),
      incremental: rawIndexing.incremental === false ? false : DEFAULT_EMBEDDINGS_CONFIG.indexing.incremental,
      include: kindList(rawIndexing.include),
    },
    storage: {
      engine: oneOf<EmbeddingsStorageEngine>(rawStorage.engine, ['blob', 'vec0'], 'blob'),
      precision: 'float32',
    },
    retrieval: {
      mode: oneOf<EmbeddingsRetrievalMode>(rawRetrieval.mode, ['disabled', 'vector', 'hybrid'], 'disabled'),
      fallback: 'adaptive',
    },
  };
}
