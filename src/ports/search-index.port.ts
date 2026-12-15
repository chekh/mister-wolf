import { MemoryObject } from '../domain/schemas/memory-object-schema.js';
import type { KnowledgeEdge } from '../adapters/sqlite/document-knowledge-index.js';

export interface SearchResult {
  object: MemoryObject;
  score: number;
  /** Raw SQLite FTS5 bm25 rank (lower is better); absent for non-FTS results. */
  rawRank?: number;
}

export interface SearchOptions {
  type?: string;
  /** P212 (2.13 §5.3б): фильтр по фасету note; NULL у типов без фасета */
  facet?: string;
  includeSuperseded?: boolean;
  tags?: string[];
  status?: string;
  confidence?: 'low' | 'medium' | 'high';
  minImportance?: number;
  maxImportance?: number;
  createdAfter?: string;
  createdBefore?: string;
  file_path?: string;
  limit?: number;
}

export interface LinkedSignalTargetOptions {
  originTypes: readonly string[];
  edgeTypes: readonly string[];
  facets?: readonly string[];
  targetType?: string;
}

export interface ReviewSummary {
  notes: Array<{ id: string; facet?: string; title: string; updatedAt: string }>;
  complaints: Array<{ id: string; status: string; title: string }>;
}

export interface SearchIndex {
  rebuild(objects: MemoryObject[]): Promise<void>;
  indexObject(object: MemoryObject): Promise<void>;
  removeObject(id: string): Promise<void>;
  search(query: string, options?: SearchOptions): Promise<SearchResult[]>;
  /**
   * 3.15.0 phase A (design §3.3): full MemoryObject projections straight from
   * the index tables — no markdown reparse. Absent ids resolve to null; every
   * requested id has an entry in the returned map.
   */
  getByIds(ids: readonly string[]): Promise<Map<string, MemoryObject | null>>;
  /** Live origins (lesson/decision/rule by default via `types`) with an edge into any target root. */
  edgeOriginsForTargets(targetRoots: ReadonlySet<string>, types?: readonly string[]): Promise<string[]>;
  /** All materialized edges whose origin or target is exactly `id`. */
  edgesTouching(id: string): Promise<KnowledgeEdge[]>;
  /** Whether any memory object has an edge whose exact target is `id`. */
  hasMemoryEdgeTo(id: string): Promise<boolean>;
  /**
   * 4.1.0 (ADR-2/ADR-3): tool ids whose linked note/complaint (through
   * memory_edges) matches the FTS query. Used by findTools for review text.
   */
  linkedSignalTargets(query: string, options: LinkedSignalTargetOptions): Promise<string[]>;
  /** 4.1.0 (ADR-3): linked howto/pitfall notes and complaints per tool id. */
  reviewSummariesForTargets(targetIds: readonly string[]): Promise<Map<string, ReviewSummary>>;
  /** Atlas binding projection: decision/rule objects in active/accepted status. */
  listBindings(): Promise<Array<{ id: string; type: string; title: string; status: string }>>;
}
