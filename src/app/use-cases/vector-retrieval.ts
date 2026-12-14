import type { DocumentKnowledgeIndex } from '../../adapters/sqlite/document-knowledge-index.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { SearchIndex } from '../../ports/search-index.port.js';
import type { EmbeddingProvider } from '../../ports/embedding-provider.port.js';
import type { VectorStore } from '../../ports/vector-store.port.js';
import { VectorStoreMismatchError } from '../../ports/vector-store.port.js';
import type { EmbeddingsConfig } from '../../domain/embeddings.js';
import { ProviderUnavailableError } from '../../adapters/embeddings/onnx-embedding-provider.js';
import { isLiveMemoryObject } from '../../domain/knowledge-edges.js';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import { isSqliteError } from './vector-errors.js';
import type { AgentWiki } from './agent-wiki.js';
import { resolveObjects } from './object-resolver.js';

/**
 * 3.15.0 phase B (REQ-B8, design §4.8, ADR-7): `vector` and `hybrid`
 * retrieval modes. Unavailability (disabled in config, missing package/model,
 * broken/foreign-model base, pause) falls back to adaptive without any new
 * user-facing errors — the response carries `mode_fallback: '<requested>→adaptive'`.
 * Hybrid merges rank lists with RRF (k=60) and re-maps to the offer scale
 * 110−position; freshness validation and the byte budget follow adaptive.
 */

export interface ResultRow {
  id: string;
  revision: string;
  title: string;
  kind: string;
  via: string;
  excerpt: string;
  source?: string;
  startLine?: number;
  regions?: string[];
  status?: string;
}

export interface RetrievalResult {
  mode: string;
  budget: number;
  unit: string;
  truncated: boolean;
  results: ResultRow[];
  dropped_stale?: number;
  mode_fallback?: string;
}

export interface VectorKnowledgeDependencies {
  config: EmbeddingsConfig;
  store: VectorStore;
  provider: EmbeddingProvider;
  paused: () => boolean;
}

export interface VectorRetrievalDeps {
  documents: DocumentKnowledgeIndex;
  store: MemoryStore;
  index: SearchIndex;
  wiki: AgentWiki;
  vectors?: VectorKnowledgeDependencies;
}

type AdaptiveLeg = () => Promise<RetrievalResult>;

const VECTOR_TOP_K = 12;
const RRF_K = 60;

interface VectorLeg {
  ok: true;
  rows: ResultRow[];
  droppedStale: number;
}

type VectorLegFailure = { ok: false; reason: string };

function availabilityReason(
  mode: 'vector' | 'hybrid',
  vectors: VectorKnowledgeDependencies | undefined
): string | undefined {
  if (vectors === undefined) return 'embeddings are not configured';
  if (!vectors.config.enabled) return 'embeddings.enabled is false';
  if (vectors.paused()) return 'embeddings indexing is paused';
  // retrieval.mode gates the new modes (design §4.10): 'hybrid' enables both;
  // 'vector' enables the vector mode only; 'disabled' — none.
  if (mode === 'hybrid' && vectors.config.retrieval.mode !== 'hybrid')
    return `retrieval.mode is ${vectors.config.retrieval.mode}`;
  if (mode === 'vector' && vectors.config.retrieval.mode === 'disabled') return 'retrieval.mode is disabled';
  return undefined;
}

function fallbackable(error: unknown): boolean {
  return error instanceof ProviderUnavailableError || error instanceof VectorStoreMismatchError || isSqliteError(error);
}

/** Embed the query, scan top-k, validate freshness like adaptive (design §4.8). */
async function vectorLeg(
  deps: VectorRetrievalDeps,
  vectors: VectorKnowledgeDependencies,
  query: string,
  k = VECTOR_TOP_K
): Promise<VectorLeg | VectorLegFailure> {
  try {
    const vector = await vectors.provider.embedQuery(query);
    const hits = vectors.store.queryKnn(vector, k);
    const memoryIds = [...new Set(hits.map((hit) => hit.sourceId).filter((id) => id.startsWith('mem_')))];
    const resolved = await resolveObjects(memoryIds, deps.index, deps.store, { liveOnly: false });
    const rows: ResultRow[] = [];
    let droppedStale = 0;
    for (const hit of hits) {
      const { sourceId, sourceRevision } = hit;
      if (sourceId.startsWith('wiki:')) {
        const entry = deps.wiki.index.get(sourceId);
        if (!entry || entry.revision !== sourceRevision) {
          droppedStale++;
          continue;
        }
        rows.push({
          id: entry.id,
          revision: entry.revision,
          kind: 'wiki',
          title: entry.title,
          excerpt: hit.text,
          via: 'vector',
        });
      } else if (sourceId.startsWith('mem_')) {
        const object = resolved.get(sourceId);
        if (
          !object ||
          !isLiveMemoryObject({ status: object.status }) ||
          learningSignalRevision(object) !== sourceRevision
        ) {
          droppedStale++;
          continue;
        }
        rows.push({
          id: object.id,
          revision: learningSignalRevision(object),
          kind: object.type,
          title: object.title,
          status: object.status,
          excerpt: hit.text,
          via: 'vector',
        });
      } else {
        const node = deps.documents.get(sourceId);
        if (!node || node.revision !== sourceRevision) {
          droppedStale++;
          continue;
        }
        rows.push({
          id: node.id,
          revision: node.revision,
          kind: node.kind,
          title: node.title,
          ...(sourceId.includes('#') ? { startLine: node.startLine } : {}),
          excerpt: hit.text,
          via: 'vector',
        });
      }
    }
    return { ok: true, rows, droppedStale };
  } catch (error) {
    if (fallbackable(error)) return { ok: false, reason: (error as Error).message };
    throw error;
  }
}

/** RRF (k=60) over the rank lists, rows presented on the 110−position scale (ADR-7). */
function mergeHybrid(adaptiveRows: ResultRow[], vectorRows: ResultRow[]): ResultRow[] {
  const rrf = new Map<string, number>();
  for (const list of [adaptiveRows, vectorRows]) {
    list.forEach((row, i) => rrf.set(row.id, (rrf.get(row.id) ?? 0) + 1 / (RRF_K + i + 1)));
  }
  // The adaptive row wins on id collision: it carries open-derived fields.
  const byId = new Map<string, ResultRow>();
  for (const row of [...adaptiveRows, ...vectorRows]) if (!byId.has(row.id)) byId.set(row.id, row);
  return [...rrf.entries()]
    .sort((a, b) => b[1] - a[1])
    .flatMap(([id]) => {
      const row = byId.get(id);
      return row === undefined ? [] : [{ ...row }];
    });
}

/** Byte budget truncation identical to adaptive. */
function truncateToBudget(result: RetrievalResult, budget: number): void {
  for (const row of result.results) {
    row.title = row.title.slice(0, 160);
    row.excerpt = row.excerpt.slice(0, 360);
    if (Buffer.byteLength(JSON.stringify(result)) + 1 > budget * 3) {
      result.truncated = true;
      row.excerpt = row.excerpt.slice(0, 80);
      if (Buffer.byteLength(JSON.stringify(result)) + 1 > budget * 3) result.results.pop();
    }
  }
}

function assemble(mode: string, budget: number, rows: ResultRow[]): RetrievalResult {
  // Rows arrive in final order; presentation scores follow the offer scale
  // (110−position, ADR-7) and, as in adaptive, order itself is the contract —
  // no score field leaves the use-case.
  const result: RetrievalResult = {
    mode,
    budget,
    unit: 'estimated_tokens',
    truncated: false,
    results: rows.map((row) => ({ ...row })),
  };
  truncateToBudget(result, budget);
  return result;
}

export async function vectorModeRetrieve(
  mode: 'vector' | 'hybrid',
  deps: VectorRetrievalDeps,
  request: { query: string; budget: number },
  runAdaptive: AdaptiveLeg
): Promise<RetrievalResult> {
  const vectors = deps.vectors;
  if (vectors === undefined || availabilityReason(mode, vectors) !== undefined) {
    const adaptive = await runAdaptive();
    return { ...adaptive, mode_fallback: `${mode}→adaptive` };
  }
  if (mode === 'vector') {
    const leg = await vectorLeg(deps, vectors, request.query);
    if (!leg.ok) {
      const adaptive = await runAdaptive();
      return { ...adaptive, mode_fallback: `${mode}→adaptive` };
    }
    const result = assemble('vector', request.budget, leg.rows);
    if (leg.droppedStale > 0) result.dropped_stale = leg.droppedStale;
    return result;
  }
  // hybrid: both legs independently; a vector failure is a fallback, not an error.
  const adaptive = await runAdaptive();
  const leg = await vectorLeg(deps, vectors, request.query);
  if (!leg.ok) return { ...adaptive, mode_fallback: 'hybrid→adaptive' };
  const merged = mergeHybrid(adaptive.results, leg.rows);
  const result = assemble('hybrid', request.budget, merged);
  if (leg.droppedStale > 0) result.dropped_stale = leg.droppedStale;
  return result;
}
