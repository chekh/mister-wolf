import { basename, posix } from 'node:path';
import { documentNodeId, type KnowledgeEdge } from '../adapters/sqlite/document-knowledge-index.js';
import { extractKnowledgeLinks, resolveKnowledgeLink } from '../adapters/fs/knowledge-markdown.js';
import type { MemoryObject } from './schemas/memory-object-schema.js';

// Single source of truth for memory-object edges (3.15.0 phase A, design §3.2):
// both the SQLite materialization (memory_edges backfill and indexObject writes)
// and any in-process consumer compute the same edges from this module. It lives
// next to the domain schema so the SQLite adapter never imports a use-case.

/** Statuses the warm retrieval path treats as live (adaptive-retrieval live()). */
export const LIVE_MEMORY_STATUSES: ReadonlySet<string> = new Set(['active', 'accepted', 'resolved', 'completed']);

export function isLiveMemoryObject(object: { status: string }): boolean {
  return LIVE_MEMORY_STATUSES.has(object.status);
}

function markdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

export function linkTarget(path: string, link: string): string | null {
  if (/^(?:memory:)?mem_[a-z0-9_-]+$/i.test(link)) return link.replace(/^memory:/i, '');
  if (link.startsWith('doc:')) return link;
  const resolved = resolveKnowledgeLink(path, link);
  if (!resolved) return null;
  if (resolved.path.startsWith('.wolf/memory/')) {
    const id = posix.basename(resolved.path, '.md');
    if (/^mem_[a-z0-9_-]+$/i.test(id)) return id;
  }
  return documentNodeId(resolved.path, markdownPath(resolved.path) ? resolved.anchor : null);
}

export function memoryEdges(object: MemoryObject): KnowledgeEdge[] {
  const edges: KnowledgeEdge[] = [];
  const add = (type: string, to: string) => edges.push({ from: object.id, to, type, source: object.id });
  if (object.superseded_by) add('superseded_by', object.superseded_by);
  if (typeof object.thread === 'string') add('in_thread', object.thread);
  // related is schema-defaulted for parsed objects, but raw literals (tests,
  // repair flows) may omit it — the function stays defensive field by field.
  for (const id of object.related?.decisions ?? []) add('related_to', id);
  const sourcePath = object.source?.path?.replaceAll('\\', '/');
  // 4.1.0 (REQ-05, ADR-3): жалоба с about: mem_<tool-id> даёт ребро complain
  // к карточке; цель-агент или skill: рёбер не создаёт.
  if (object.type === 'complaint') {
    const about = (object as { about?: unknown }).about;
    if (typeof about === 'string' && /^(?:memory:)?mem_[a-z0-9_-]+$/i.test(about)) {
      add('complain', about.replace(/^memory:/i, ''));
    }
  }
  for (const path of new Set([
    ...(object.related?.docs ?? []),
    ...(object.related?.files ?? []),
    ...(sourcePath && sourcePath !== '.' ? [sourcePath] : []),
  ])) {
    const target = linkTarget('memory.md', path.replaceAll('\\', '/'));
    if (target) add('references', target);
  }
  for (const link of extractKnowledgeLinks(object.body)) {
    const target = linkTarget(sourcePath && markdownPath(sourcePath) ? sourcePath : 'memory.md', link);
    if (target) add('links_to', target);
  }
  return edges;
}
