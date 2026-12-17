/** Canonical thread association for thread-linked memory artifacts. */
export function threadAssociation(obj: { thread?: unknown; tags?: unknown; alias_origin?: unknown }): string | null {
  if (typeof obj.thread === 'string' && obj.thread.trim().length > 0) return obj.thread.trim();
  if (Array.isArray(obj.tags)) {
    for (const tag of obj.tags) {
      if (typeof tag === 'string' && tag.startsWith('thread:') && tag.length > 'thread:'.length) {
        return tag.slice('thread:'.length);
      }
    }
  }
  return null;
}

/** Typed checkpoints and legacy session checkpoints are history evidence, not thread work. */
export function isCheckpointArtifact(obj: { type?: unknown; tags?: unknown; alias_origin?: unknown }): boolean {
  if (obj.type === 'session-checkpoint') return true;
  if (obj.alias_origin === 'session-checkpoint') return true;
  return Array.isArray(obj.tags) && obj.tags.includes('wolf:checkpoint:v1');
}
