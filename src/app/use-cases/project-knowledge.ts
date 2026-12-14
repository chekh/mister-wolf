import { wikiNode, type AgentWiki } from './agent-wiki.js';
import { basename, posix } from 'node:path';
import { directoriesCurrent, directorySignature } from '../../adapters/fs/knowledge-inventory.js';
import {
  createKnowledgeLinkExtractor,
  extractKnowledgeLinks,
  knowledgeDocumentStamp,
  readKnowledgeDocument,
  resolveKnowledgeLink,
  splitKnowledgeMarkdown,
} from '../../adapters/fs/knowledge-markdown.js';
import {
  documentNodeId,
  type DocumentKnowledgeIndex,
  type DocumentNode,
  type DocumentProjection,
  type KnowledgeEdge,
} from '../../adapters/sqlite/document-knowledge-index.js';
import type { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import { UserFacingError } from '../../domain/errors.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { ProjectScanner } from '../../ports/project-scanner.port.js';
import type { RelationLog } from '../../ports/relation-log.port.js';
import type { SearchIndex } from '../../ports/search-index.port.js';

type MemoryNode = {
  id: string;
  kind: 'memory';
  title: string;
  type: string;
  status: string;
  revision: string;
  scope?: string;
  supersededBy?: string;
};

type FileNode = { id: string; kind: 'file'; path: string; title: string; revision: string };
type KnowledgeNode = DocumentNode | MemoryNode | FileNode | (ReturnType<typeof wikiNode> & { status: string });

export type KnowledgeRequest =
  | { action: 'search'; query: string; limit?: number; history?: boolean; indexed?: boolean }
  | { action: 'links'; id: string; type?: string; limit?: number; offset?: number }
  | { action: 'open'; id: string; revision?: string; fromLine?: number; lines?: number };

function memoryNode(object: MemoryObject): MemoryNode {
  return {
    id: object.id,
    kind: 'memory',
    title: object.title,
    type: object.type,
    status: object.status,
    revision: learningSignalRevision(object),
    scope: typeof object.scope === 'string' ? object.scope : undefined,
    supersededBy: typeof object.superseded_by === 'string' ? object.superseded_by : undefined,
  };
}

function markdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

function linkTarget(path: string, link: string): string | null {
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

function projectDocument(path: string, content: { text: string; revision: string; stamp: string }): DocumentProjection {
  const { text, revision, stamp } = content;
  const parts = splitKnowledgeMarkdown(text);
  const title = parts.find((part) => part.title)?.title ?? basename(path);
  const root: DocumentNode = {
    id: documentNodeId(path),
    kind: 'document',
    path,
    title,
    revision,
    anchor: null,
    startLine: 1,
    endLine: text.split('\n').length,
  };
  const sections = parts.map((part) => ({
    node: {
      ...root,
      id: documentNodeId(path, part.anchor ?? (parts.length > 1 ? '' : null)),
      kind: 'section' as const,
      anchor: part.anchor,
      title: part.title ?? title,
      startLine: part.startLine,
      endLine: part.endLine,
    },
    text: part.text,
  }));
  const edges: KnowledgeEdge[] = [];
  const linksFor = createKnowledgeLinkExtractor(text);
  for (const { node, text: sectionText } of sections) {
    if (node.id !== root.id) edges.push({ from: root.id, to: node.id, type: 'contains', source: path });
    for (const link of linksFor(sectionText)) {
      const to = linkTarget(path, link);
      if (to) edges.push({ from: node.id, to, type: 'links_to', source: path });
    }
  }
  return { root, stamp, sections, edges };
}

export function memoryEdges(object: MemoryObject): KnowledgeEdge[] {
  const edges: KnowledgeEdge[] = [];
  const add = (type: string, to: string) => edges.push({ from: object.id, to, type, source: object.id });
  if (object.superseded_by) add('superseded_by', object.superseded_by);
  if (typeof object.thread === 'string') add('in_thread', object.thread);
  for (const id of object.related.decisions) add('related_to', id);
  const sourcePath = object.source?.path?.replaceAll('\\', '/');
  for (const path of new Set([
    ...object.related.docs,
    ...object.related.files,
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

export interface KnowledgeDependencies {
  scanner: ProjectScanner;
  store: MemoryStore;
  index: SearchIndex;
  relations: RelationLog;
  documents: DocumentKnowledgeIndex;
  wiki: AgentWiki;
}

export class ProjectKnowledge {
  constructor(
    private readonly root: string,
    private readonly deps: KnowledgeDependencies
  ) {}

  async retrieve(raw: unknown) {
    const { retrieve } = await import('./adaptive-retrieval.js');
    return retrieve(
      this.deps,
      raw,
      () => this.refresh(),
      async (id, revision, paths) => this.open({ action: 'open', id, revision, lines: 12 }, paths)
    );
  }

  async atlas(indexed: boolean, query?: string) {
    const { documents, store, wiki } = this.deps;
    if (!indexed) await this.refresh();
    else if (!documents.hasInventory()) throw new UserFacingError('Build the graph with wolf wiki map first.');
    const { buildAtlas } = await import('./knowledge-atlas.js');
    const objects = await store.list();
    return buildAtlas(
      documents.atlas(),
      wiki.index.atlas(),
      objects
        .filter((m) => ['decision', 'rule'].includes(m.type) && ['active', 'accepted'].includes(m.status))
        .map((m) => ({ id: m.id, title: m.title, type: m.type, targets: memoryEdges(m).map((e) => e.to) })),
      query
        ? [...documents.search(query, 30).map((hit) => hit.node.id), ...wiki.index.search(query, 20).map((p) => p.id)]
        : [],
      new Map(objects.map((m) => [m.id, learningSignalRevision(m)])),
      wiki.index.confirmations()
    );
  }

  async refresh(rebuild = false): Promise<Set<string>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = this.deps.documents.state();
      const cached =
        !rebuild && state.inventory && directoriesCurrent(this.root, state.inventory.signature)
          ? state.inventory
          : undefined;
      const signature = cached?.signature ?? directorySignature(this.root);
      if (!signature) continue;
      const paths = cached ? new Set(cached.paths) : await this.scanPaths();
      if (!cached && !directoriesCurrent(this.root, signature)) continue;
      const docs = [...paths].filter(markdownPath);
      const seen = new Set<string>();
      const changed: DocumentProjection[] = [];
      for (let start = 0; start < docs.length; start += 16) {
        const batch = docs.slice(start, start + 16);
        await Promise.all(
          batch.map(async (path) => {
            const stamp = knowledgeDocumentStamp(this.root, path);
            if (!stamp) return;
            if (!rebuild && state.stamps.get(path) === stamp) {
              seen.add(path);
              return;
            }
            const content = await readKnowledgeDocument(this.root, path);
            if (!content) return;
            seen.add(path);
            changed.push(projectDocument(path, content));
          })
        );
      }
      const removed = [...state.stamps.keys()].filter((path) => !seen.has(path));
      const inventory = cached ? undefined : { signature, paths: [...paths] };
      if (this.deps.documents.update(state.generation, removed, changed, inventory, rebuild)) return paths;
    }
    throw new UserFacingError('The project knowledge index changed during refresh. Retry the request.');
  }

  private async scanPaths(): Promise<Set<string>> {
    const { files, docs, markdownPaths } = await this.deps.scanner.scan(this.root);
    const paths = [...files.map(({ path }) => path), ...docs.map(({ path }) => path), ...(markdownPaths ?? [])];
    return new Set(paths.map((path) => path.replaceAll('\\', '/')));
  }

  async maintain(action: 'status' | 'doctor' | 'optimize' | 'rebuild') {
    if (action === 'rebuild') {
      await this.refresh(true);
      return this.deps.documents.status();
    }
    return this.deps.documents[action]();
  }

  async run(request: KnowledgeRequest): Promise<unknown> {
    if (request.action === 'search' && request.indexed) {
      if (!this.deps.documents.hasInventory()) {
        throw new UserFacingError('No document snapshot. Run wolf graph search without --indexed or wolf scan first.');
      }
      return {
        snapshot: 'unchecked',
        ...(await this.search(request.query, request.limit ?? 12, request.history ?? false, true)),
      };
    }
    const paths = await this.refresh();
    switch (request.action) {
      case 'search':
        return this.search(request.query, request.limit ?? 12, request.history ?? false);
      case 'links':
        return this.links(request.id, paths, request.type, request.limit ?? 30, request.offset ?? 0);
      case 'open':
        return this.open(request, paths);
    }
  }

  async briefReferences(
    query: string,
    admittedMemory: readonly MemoryObject[]
  ): Promise<Array<{ id: string; title: string; revision: string }>> {
    await this.refresh();
    const documents = this.deps.documents.search(query, 5).map(({ node }) => node);
    const targets = new Set(documents.flatMap((node) => [node.id, documentNodeId(node.path)]));
    const matchedMemory = new Set((await this.deps.index.search(query, { limit: 30 })).map(({ object }) => object.id));
    for (const id of targets) {
      for (const edge of this.deps.documents.edges(id)) {
        if (edge.from === id && edge.to.startsWith('mem_')) matchedMemory.add(edge.to);
      }
    }
    const linkedMemory = admittedMemory.filter(
      (object) => matchedMemory.has(object.id) || memoryEdges(object).some((edge) => targets.has(edge.to))
    );
    return [...documents, ...linkedMemory.slice(0, 5).map(memoryNode)];
  }

  private async search(query: string, limit: number, history: boolean, indexed = false) {
    const [indexedMemory, docs] = await Promise.all([
      this.deps.index.search(query, { limit: limit + 1, includeSuperseded: history }),
      Promise.resolve(this.deps.documents.search(query, limit)),
    ]);
    const memory = indexedMemory.filter(({ object }) => object.id !== 'project-scan-latest');
    const pages = this.deps.wiki.index.search(query, limit);
    const wiki = indexed ? pages.map((page) => ({ page, status: 'unchecked' })) : await this.deps.wiki.inspect(pages);
    // Keep source matches visible alongside unreviewed agent contributions.
    const results: Array<{ node: KnowledgeNode; excerpt: string }> = [];
    for (let i = 0; results.length < limit && i < Math.max(memory.length, docs.length, wiki.length); i++) {
      if (docs[i]) results.push(docs[i]);
      if (wiki[i] && results.length < limit) {
        const { page, status } = wiki[i];
        results.push({ node: { ...wikiNode(page), status }, excerpt: page.summary.slice(0, 360) });
      }
      const match = memory[i];
      if (match && results.length < limit) {
        results.push({ node: memoryNode(match.object), excerpt: match.object.body.slice(0, 360) });
      }
    }
    return { results };
  }

  private async links(id: string, paths: Set<string>, type: string | undefined, limit: number, offset: number) {
    const [objects, relations] = await Promise.all([this.deps.store.list(), this.deps.relations.list()]);
    const memory = new Map(objects.map((object) => [object.id, memoryNode(object)]));
    const findNode = async (target: string) => {
      if (target.startsWith('wiki:')) {
        const entry = this.deps.wiki.index.get(target);
        if (!entry) return null;
        return { ...wikiNode(entry), status: (await this.deps.wiki.inspect([entry], objects))[0].status };
      }
      return memory.get(target) ?? this.deps.documents.get(target) ?? this.linkedFile(target, paths);
    };
    const node = await findNode(id);
    if (!node) throw new UserFacingError(`Knowledge node not found: ${id}`);

    const candidates = [
      ...this.deps.wiki.index.edges(id),
      ...this.deps.documents.edges(id, type),
      ...relations.map((relation) => ({
        from: relation.subject,
        to: relation.object,
        type: relation.predicate,
        source: relation.id,
      })),
      ...objects.flatMap(memoryEdges),
    ].filter((edge) => (edge.from === id || edge.to === id) && (!type || type === edge.type));
    const unique = [...new Map(candidates.map((edge) => [JSON.stringify(edge), edge])).values()];
    const edges = await Promise.all(
      unique.slice(offset, offset + limit).map(async (edge) => {
        const target = await findNode(edge.from === id ? edge.to : edge.from);
        return { ...edge, target, resolved: target !== null };
      })
    );
    return { node, edges, total: unique.length, nextOffset: offset + limit < unique.length ? offset + limit : null };
  }

  private async linkedFile(id: string, paths: Set<string>): Promise<FileNode | null> {
    if (!id.startsWith('doc:') || id.includes('#')) return null;
    const path = decodeDocumentPath(id);
    if (path === null || !paths.has(path) || markdownPath(path) || posix.basename(path).startsWith('.')) return null;
    const content = await readKnowledgeDocument(this.root, path);
    if (!content) return null;
    return { id, kind: 'file', title: posix.basename(path), path, revision: content.revision };
  }

  private async open(request: Extract<KnowledgeRequest, { action: 'open' }>, paths: Set<string>) {
    const { id, revision, fromLine, lines = 120 } = request;
    if (id.startsWith('wiki:')) {
      const entry = this.deps.wiki.index.get(id);
      if (!entry) throw new UserFacingError(`Knowledge node not found: ${id}`);
      const [{ status, sources }] = await this.deps.wiki.inspect([entry]);
      const node = { ...wikiNode(entry), status };
      ensureCurrent(node, revision);
      return { node, sources, ...page(entry.summary, 1, Infinity, fromLine, lines) };
    }
    const object = id.startsWith('doc:') ? null : await this.deps.store.get(id);
    if (object) {
      const node = memoryNode(object);
      ensureCurrent(node, revision);
      return { node, ...page(object.body, 1, Infinity, fromLine, lines) };
    }
    const document = this.deps.documents.get(id);
    const linked =
      document ||
      this.deps.documents.edges(id).length > 0 ||
      (await this.deps.store.list()).some((record) => memoryEdges(record).some((edge) => edge.to === id));
    const node = document ?? (linked ? await this.linkedFile(id, paths) : null);
    if (!node) throw new UserFacingError(`Knowledge node not found: ${id}`);
    const content = await readKnowledgeDocument(this.root, node.path);
    if (!content || node.revision !== content.revision) {
      throw new UserFacingError(`Knowledge source changed: ${node.id}. Run the query again for its current revision.`);
    }
    ensureCurrent(node, revision);
    const start = node.kind === 'file' ? 1 : node.startLine;
    const end = node.kind === 'file' ? Infinity : node.endLine;
    return { node, ...page(content.text, start, end, fromLine, lines) };
  }
}

function decodeDocumentPath(id: string): string | null {
  try {
    return decodeURIComponent(id.slice('doc:'.length));
  } catch {
    return null;
  }
}

function ensureCurrent(node: KnowledgeNode, expected?: string): void {
  if (expected && expected !== node.revision) {
    throw new UserFacingError(`Knowledge source changed: ${node.id}. Run the query again for its current revision.`);
  }
}

function page(text: string, start: number, end: number, fromLine: number | undefined, limit: number) {
  const lines = text.split(/\r?\n/);
  const first = Math.max(start, fromLine ?? start);
  const last = Math.min(end, lines.length, first + limit - 1);
  return {
    text: lines.slice(first - 1, last).join('\n'),
    startLine: first,
    endLine: last >= first ? last : null,
    nextLine: last < Math.min(end, lines.length) ? last + 1 : null,
  };
}
