import { createHash } from 'node:crypto';
import type { DocumentKnowledgeIndex } from '../../adapters/sqlite/document-knowledge-index.js';
import type { WikiIndex } from '../../adapters/sqlite/wiki-index.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { SearchIndex } from '../../ports/search-index.port.js';
import type { VectorStore } from '../../ports/vector-store.port.js';
import type { EmbeddingProvider } from '../../ports/embedding-provider.port.js';
import type { EmbeddingsConfig, EmbeddableKind } from '../../domain/embeddings.js';
import { isLiveMemoryObject } from '../../domain/knowledge-edges.js';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import type { EmbeddingsWorkerLock } from './embeddings-worker-lock.js';

/**
 * 3.15.0 phase B (design §4.6/§4.7): fragment enumeration of the intelligence
 * layer and incremental build. Build is an offline command — a full store pass
 * is allowed here (REQ-A2 exception: that is the command's purpose).
 */

export interface FragmentDeclaration {
  fragmentId: string;
  sourceId: string;
  sourceKind: 'wiki' | 'memory' | 'document';
  sourceRevision: string;
  kind: EmbeddableKind | 'doc';
  title: string | null;
  text: string;
  textRef: string | null;
}

export interface VectorIndexerDependencies {
  store: MemoryStore;
  index: SearchIndex;
  wiki: WikiIndex;
  documents: DocumentKnowledgeIndex;
}

/** ~512 mE5 tokens ≈ 1600 multilingual chars; longer bodies split on paragraphs. */
const FRAGMENT_MAX_CHARS = 1600;

const MEMORY_KINDS: ReadonlySet<string> = new Set(['decision', 'rule', 'lesson']);

function contentHashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Paragraph-boundary chunking for bodies longer than ~512 tokens. */
function splitFragment(text: string, max = FRAGMENT_MAX_CHARS): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let current = '';
  for (const paragraph of text.split('\n\n')) {
    const piece = paragraph.length > max ? paragraph.slice(0, max) : paragraph;
    if (current && current.length + piece.length + 2 > max) {
      parts.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n\n${piece}` : piece;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function fragmentIdOf(base: string, separator: string, index: number, total: number): string {
  return total > 1 ? `${base}${separator}${index + 1}` : base;
}

/** Fragments grouped per source (declaration order preserved) — the diff and purge/upsert run per source. */
function todoBySource(todo: readonly FragmentDeclaration[]): Map<string, FragmentDeclaration[]> {
  const bySource = new Map<string, FragmentDeclaration[]>();
  for (const fragment of todo) {
    const list = bySource.get(fragment.sourceId);
    if (list === undefined) bySource.set(fragment.sourceId, [fragment]);
    else list.push(fragment);
  }
  return bySource;
}

function wikiFragments(pages: ReturnType<WikiIndex['all']>, include: ReadonlySet<string>): FragmentDeclaration[] {
  const out: FragmentDeclaration[] = [];
  for (const page of pages) {
    if (page.mergedInto) continue;
    const kind: EmbeddableKind = page.type === 'region' ? 'region' : 'wiki';
    if (!include.has(kind)) continue;
    const text = `${page.title}\n\n${page.summary}`;
    const parts = splitFragment(text);
    for (let i = 0; i < parts.length; i++) {
      out.push({
        fragmentId: fragmentIdOf(page.id, '#s', i, parts.length),
        sourceId: page.id,
        sourceKind: 'wiki',
        sourceRevision: page.revision,
        kind,
        title: page.title,
        text: parts[i],
        textRef: JSON.stringify({ page: page.id }),
      });
    }
  }
  return out;
}

async function memoryFragments(store: MemoryStore, include: ReadonlySet<string>): Promise<FragmentDeclaration[]> {
  const out: FragmentDeclaration[] = [];
  for (const object of await store.list()) {
    if (!MEMORY_KINDS.has(object.type) || !include.has(object.type)) continue;
    if (!isLiveMemoryObject({ status: object.status })) continue;
    const text = `${object.title}\n\n${object.body}`.trim();
    const parts = splitFragment(text);
    for (let i = 0; i < parts.length; i++) {
      out.push({
        fragmentId: fragmentIdOf(object.id, '#p', i, parts.length),
        sourceId: object.id,
        sourceKind: 'memory',
        sourceRevision: learningSignalRevision(object),
        kind: object.type as EmbeddableKind,
        title: object.title,
        text: parts[i],
        textRef: null,
      });
    }
  }
  return out;
}

function documentFragments(documents: DocumentKnowledgeIndex): FragmentDeclaration[] {
  const out: FragmentDeclaration[] = [];
  for (const section of documents.sections()) {
    const text = `${section.title}\n\n${section.text}`;
    out.push({
      fragmentId: section.id,
      sourceId: section.id,
      sourceKind: 'document',
      sourceRevision: section.revision,
      kind: 'doc',
      title: section.title,
      text,
      textRef: JSON.stringify({ path: section.path, startLine: section.startLine, endLine: section.endLine }),
    });
  }
  return out;
}

/** Enumerate desired fragments per the config include/mode (REQ-B4, design §4.6). */
export async function enumerateFragments(
  deps: VectorIndexerDependencies,
  config: EmbeddingsConfig
): Promise<FragmentDeclaration[]> {
  const include = new Set<string>(config.indexing.include);
  const fragments = [...wikiFragments(deps.wiki.all(), include), ...(await memoryFragments(deps.store, include))];
  if (config.indexing.mode === 'all') fragments.push(...documentFragments(deps.documents));
  return fragments;
}

export type BuildStopReason = 'paused' | 'limit' | 'done';
export interface BuildResult {
  built: number;
  skipped: number;
  removed: number;
  stopped: BuildStopReason;
  sizeMb: number;
  ms: number;
  hint?: string;
}

export interface BuildOptions {
  provider: EmbeddingProvider;
  vectorStore: VectorStore;
  vectorStoreBytes?: () => number;
  lock: EmbeddingsWorkerLock;
  project: string;
  config: EmbeddingsConfig;
  log?: (line: string) => void;
  /** Overrides for tests; defaults come from config.resources. */
  batchSize?: number;
  batchPauseMs?: number;
  maxStorageMb?: number;
  incremental?: boolean;
}

/**
 * Incremental build (design §4.7): diff by content_hash, embed changed
 * fragments in batches, stop cooperatively on pause or the storage limit,
 * purge vanished sources. The machine-level lock is held for the duration.
 */
export async function buildVectorIndex(deps: VectorIndexerDependencies, options: BuildOptions): Promise<BuildResult> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const batchSize = options.batchSize ?? options.config.resources.batchSize;
  const batchPauseMs = options.batchPauseMs ?? options.config.resources.batchPauseMs;
  const maxStorageMb = options.maxStorageMb ?? options.config.resources.maxStorageMb;
  const incremental = options.incremental ?? options.config.indexing.incremental;

  const desired = await enumerateFragments(deps, options.config);
  const handle = await options.lock.acquire(options.project);
  try {
    const provider = options.provider;
    const store = options.vectorStore;
    const existing = incremental ? store.existing() : new Map();
    // Group desired fragments per source BEFORE the diff: a source with ANY
    // changed fragment goes into todo with ALL its desired fragments —
    // flush-or-keep of the whole source (purge → upsert below). A per-fragment
    // diff would, on a resume after a pause/limit stop inside this source,
    // count its already-written fragments as unchanged, leave only the missing
    // ones in todo, and the per-source purge would then silently drop that
    // recorded head.
    const desiredBySource = todoBySource(desired);
    const todo: FragmentDeclaration[] = [];
    let skipped = 0;
    for (const fragments of desiredBySource.values()) {
      const changed = fragments.some((fragment) => {
        const stored = existing.get(fragment.fragmentId);
        return (
          stored === undefined ||
          stored.contentHash !== contentHashOf(fragment.text) ||
          stored.sourceRevision !== fragment.sourceRevision
        );
      });
      if (changed) todo.push(...fragments);
      else skipped += fragments.length;
    }
    const desiredSources = new Set(desired.map((f) => f.sourceId));
    const existingBySource = new Map<string, Set<string>>();
    for (const [fragmentId] of existing) {
      const sourceId = fragmentId.split('#')[0];
      const set = existingBySource.get(sourceId) ?? new Set<string>();
      set.add(fragmentId);
      existingBySource.set(sourceId, set);
    }
    const vanishedSources = [...existingBySource.keys()].filter((sourceId) => !desiredSources.has(sourceId));

    let built = 0;
    let removed = 0;
    let stopped: BuildStopReason = 'done';
    let hint: string | undefined;
    const sizeBytes = options.vectorStoreBytes ?? (() => 0);
    const batchBytesOf = (batch: readonly FragmentDeclaration[]) =>
      // Storage estimate: text bytes + float32 vector + row overhead.
      batch.reduce((sum, f) => sum + Buffer.byteLength(f.text, 'utf8') + provider.dim * 4 + 256, 0);
    const overLimit = (batch: readonly FragmentDeclaration[]) =>
      sizeBytes() + batchBytesOf(batch) > maxStorageMb * 1024 * 1024;
    // todo carries whole sources (grouping before the diff above): stale
    // fragments are purged right BEFORE the new batches are written (purge →
    // upsert, design §4.7) — paragraph-count changes leave no orphans, and a
    // build stopped by pause/limit never destroys old vectors of a source it
    // has not rebuilt (the limit/pause checks below run before the purge).
    sourceLoop: for (const [sourceId, fragments] of todoBySource(todo)) {
      if (options.lock.paused()) {
        stopped = 'paused';
        break;
      }
      if (overLimit(fragments.slice(0, batchSize))) {
        stopped = 'limit';
        hint =
          `Vector storage would exceed max_storage_mb=${maxStorageMb}. ` +
          'Run "wolf embeddings purge" + "wolf embeddings build", narrow embeddings.indexing.include, or raise the limit.';
        break;
      }
      if (existingBySource.has(sourceId)) {
        removed += existingBySource.get(sourceId)!.size;
        store.purgeBySource([sourceId]);
      }
      for (let start = 0; start < fragments.length; start += batchSize) {
        if (options.lock.paused()) {
          stopped = 'paused';
          break sourceLoop;
        }
        const batch = fragments.slice(start, start + batchSize);
        if (overLimit(batch)) {
          stopped = 'limit';
          hint =
            `Vector storage would exceed max_storage_mb=${maxStorageMb}. ` +
            'Run "wolf embeddings purge" + "wolf embeddings build", narrow embeddings.indexing.include, or raise the limit.';
          break sourceLoop;
        }
        handle.heartbeat();
        const vectors = await provider.embedPassages(batch.map((f) => f.text));
        store.upsert(
          batch.map((fragment, i) => ({
            ...fragment,
            contentHash: contentHashOf(fragment.text),
            dim: provider.dim,
            embedding: vectors[i],
            model: provider.model,
          }))
        );
        built += batch.length;
        log(`embedded ${built}/${todo.length}`);
        if (start + batchSize < fragments.length && batchPauseMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, batchPauseMs));
        }
      }
    }
    // Vanished sources are stale rows, not pending work — purge them whenever
    // the build ran, including cooperative stops.
    if (vanishedSources.length > 0) {
      for (const sourceId of vanishedSources) removed += existingBySource.get(sourceId)?.size ?? 0;
      store.purgeBySource(vanishedSources);
    }
    const stats = store.stats();
    return {
      built,
      skipped,
      removed,
      stopped,
      sizeMb: stats.bytes / 1024 / 1024,
      ms: Date.now() - started,
      ...(hint !== undefined ? { hint } : {}),
    };
  } finally {
    handle.release();
  }
}
