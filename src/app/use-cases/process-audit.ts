import type { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import { classifyCouncilRecord } from './council-normalizer.js';

// Count each memory ID once. Never infer execution, ownership or readership from titles.
export function processAudit(objects: MemoryObject[], since?: string) {
  const counts = new Map<string, number>();
  const ids = new Set<string>();
  let toolUses = 0;
  // Counts of explicit stage evidence in existing result notes, never guesses
  // based on search matches, a card's age, or the absence of instrumentation.
  const observed: Record<string, number | null> = {
    retrieved: null,
    delivered: null,
    read: null,
    applied: null,
    reused: null,
  };
  for (const o of objects) {
    if (ids.has(o.id) || (since && Date.parse(o.created_at) < Date.parse(since))) continue;
    ids.add(o.id);
    const item = o as MemoryObject & { alias_origin?: string; facet?: string; usage_count?: number };
    const council = classifyCouncilRecord(o);
    const labels = (o.tags ?? []).filter((t) => /^wolf:(handoff|checkpoint|review|result):v1$/.test(t));
    const purpose = council.kind
      ? 'council-' + council.kind
      : labels.length > 1
        ? 'ambiguous'
        : (labels[0] ?? item.alias_origin ?? 'unknown');
    if (o.type === 'note' && item.facet === 'history' && purpose === 'wolf:result:v1' && o.body.trim()) {
      for (const field of Object.keys(observed)) {
        if ((o.tags ?? []).includes('wolf:evidence:' + field)) observed[field] = (observed[field] ?? 0) + 1;
      }
    }
    const key = JSON.stringify([o.type, item.facet ?? null, o.status, purpose]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (o.type === 'tool') toolUses += item.usage_count ?? 0;
  }
  return {
    total: ids.size,
    since: since ?? null,
    recordedLifetimeUsesForSelectedTools: toolUses,
    observed,
    groups: [...counts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, count]) => {
        const [type, facet, status, purpose] = JSON.parse(key);
        return { type, facet, status, purpose, count };
      }),
  };
}
