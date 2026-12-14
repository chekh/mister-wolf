import { isLiveMemoryObject } from '../../domain/knowledge-edges.js';
import type { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { SearchIndex } from '../../ports/search-index.port.js';

const FALLBACK_CAP = 64;

export interface ResolveOptions {
  /** true (warm path) — live statuses only; false — any status (atlas/links). */
  liveOnly?: boolean;
  /** Cap on point store.get fallbacks per call (design §3.3). */
  cap?: number;
  /** Existing map: already known ids are not resolved again. */
  into?: Map<string, MemoryObject>;
}

/**
 * id → MemoryObject through an index lookup (design §3.3): getByIds returns full
 * projections without a markdown reparse; misses (the index lags behind the
 * files) fall back to point store.get — at most `cap` per call, the rest counts
 * as absent. A full reparse is forbidden here.
 */
export async function resolveObjects(
  ids: Iterable<string>,
  index: SearchIndex,
  store: MemoryStore,
  options: ResolveOptions = {}
): Promise<Map<string, MemoryObject>> {
  const { liveOnly = true, cap = FALLBACK_CAP, into = new Map() } = options;
  const found = await index.getByIds([...ids].filter((id) => !into.has(id)));
  const misses: string[] = [];
  for (const [id, object] of found) {
    if (!object) {
      misses.push(id);
      continue;
    }
    if (!liveOnly || isLiveMemoryObject(object)) into.set(id, object);
  }
  for (const id of misses.slice(0, cap)) {
    const object = await store.get(id);
    if (object && (!liveOnly || isLiveMemoryObject(object))) into.set(id, object);
  }
  return into;
}

/**
 * Revision resolver for wiki source validation (design §3.4): the map of
 * already-resolved objects; on a miss — a point store.get (the old full
 * reparse reduced to one file).
 */
export function revisionResolver(
  known: ReadonlyMap<string, MemoryObject>,
  store: MemoryStore
): (id: string) => Promise<MemoryObject | null> {
  return async (id) => known.get(id) ?? (await store.get(id));
}
