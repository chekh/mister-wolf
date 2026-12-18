import type { FileSystem } from '../../ports/file-system.port.js';
import { toolSourceChanged, type ToolObject } from './tool-librarian.js';
import { isLiveMemoryObject } from '../../domain/knowledge-edges.js';
import { applyKnowledgeDelta } from './knowledge-delta.js';
import { readKnowledgeDocument } from '../../adapters/fs/knowledge-markdown.js';
import type { WikiIndex } from '../../adapters/sqlite/wiki-index.js';
import type { DocumentKnowledgeIndex } from '../../adapters/sqlite/document-knowledge-index.js';
import { UserFacingError } from '../../domain/errors.js';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import { WikiRequestSchema, type WikiPage, type WikiContribution } from '../../domain/wiki.js';
import type { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';

type Citation = WikiPage['sources'][number];
type SourceCheck = Citation & {
  state: 'matching' | 'changed' | 'missing' | 'out_of_scope';
  currentRevision: string | null;
  source_changed?: boolean;
  path?: string;
  // 4.1.0 (REQ-08): имя/статус инструмента среди источников страницы.
  title?: string;
  name?: string;
  status?: string;
};
/** id → current memory object (or null): index lookup with point store.get fallback. */
export type RevisionResolver = (id: string) => Promise<MemoryObject | null>;

export function wikiNode(page: WikiPage) {
  const { id, title, type, revision } = page;
  return {
    kind: 'wiki' as const,
    id,
    title,
    type,
    revision,
    ...(page.mergedInto ? { mergedInto: page.mergedInto } : {}),
  };
}

export class AgentWiki {
  constructor(
    private readonly root: string,
    readonly index: WikiIndex,
    private readonly documents: DocumentKnowledgeIndex,
    private readonly store: MemoryStore,
    private readonly fs?: FileSystem
  ) {}

  // Inspect files only for the final context rows or an explicitly opened page.
  async checkoutState(id: string, revision: string) {
    if (!this.fs) return undefined;
    const card = await this.store.get(id);
    if (card?.type !== 'tool' || learningSignalRevision(card) !== revision) return true;
    return toolSourceChanged({ fs: this.fs, baseDir: this.root }, card as ToolObject);
  }

  /** Current indexed document paths; null when no document inventory is available. */
  private documentScope(): Set<string> | null {
    const documents = this.documents as unknown as {
      hasInventory?: () => boolean;
      state?: () => { inventory?: { paths?: unknown }; stamps?: Map<string, string> };
    };
    if (typeof documents?.hasInventory !== 'function' || typeof documents?.state !== 'function') return null;
    try {
      if (!documents.hasInventory()) return null;
      const state = documents.state();
      if (!state?.inventory || !Array.isArray(state.inventory.paths)) return null;
      return new Set([
        ...state.inventory.paths.filter((p): p is string => typeof p === 'string'),
        ...(state.stamps?.keys() ?? []),
      ]);
    } catch {
      return null;
    }
  }

  // A read checks the cited files and, for documents, the current indexed scope.
  // Never reuse a previous request's freshness verdict in a long-lived MCP server.
  private async checkSources(citations: Citation[], resolveRevision?: RevisionResolver) {
    const files = new Map<string, string | null>();
    const checks = new Map<Citation, SourceCheck>();
    const scope = this.documentScope();
    for (const citation of citations) {
      const { id, revision } = citation;
      let currentRevision: string | null;
      let path: string | undefined;
      let title: string | undefined;
      let name: string | undefined;
      let status: string | undefined;
      let state: SourceCheck['state'];
      if (id.startsWith('doc:')) {
        path = decodeURIComponent(id.slice(4).split('#')[0]);
        if (!files.has(path)) files.set(path, (await readKnowledgeDocument(this.root, path))?.revision ?? null);
        currentRevision = files.get(path)!;
        state = !currentRevision
          ? 'missing'
          : scope !== null && !scope.has(path)
            ? 'out_of_scope'
            : currentRevision === revision
              ? 'matching'
              : 'changed';
      } else {
        // 3.15.0 phase A: the caller's revision resolver (index-backed) or a
        // single point read replaces the previous full memory traversal here.
        const object = resolveRevision ? await resolveRevision(id) : await this.store.get(id);
        currentRevision = object ? learningSignalRevision(object) : null;
        if (object && object.type === 'tool') {
          title = object.title;
          status = object.status;
          const toolName = (object as { name?: unknown }).name;
          name = typeof toolName === 'string' && toolName.length > 0 ? toolName : object.title.replace(/^Tool:\s*/, '');
        }
        state = !currentRevision ? 'missing' : currentRevision === revision ? 'matching' : 'changed';
      }
      checks.set(citation, {
        ...citation,
        path,
        currentRevision,
        state,
        ...(title !== undefined ? { title } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(status !== undefined ? { status } : {}),
      });
    }
    return checks;
  }

  async inspect(pages: WikiPage[], resolveRevision?: RevisionResolver) {
    const checks = await this.checkSources(
      pages.flatMap((page) => page.sources),
      resolveRevision
    );
    return pages.map((page) => this.view(page, checks));
  }

  async inspectLive(pages: WikiPage[], resolve?: RevisionResolver) {
    const lookup: RevisionResolver = async (id) => {
      const object = await (resolve ? resolve(id) : this.store.get(id));
      return object && isLiveMemoryObject(object) ? object : null;
    };
    return this.inspect(pages, lookup);
  }

  async eligible(pages: WikiPage[], resolve?: RevisionResolver) {
    return (await this.inspectLive(pages, resolve)).filter(
      ({ status }) => status === 'reviewed' || status === 'unreviewed'
    );
  }

  private view(page: WikiPage, checks: Map<Citation, SourceCheck>) {
    const sources = page.sources.map((source) => checks.get(source)!);
    const stale = sources.some(({ state }) => state !== 'matching');
    const status = page.mergedInto
      ? 'merged'
      : stale
        ? 'stale'
        : page.conflicted
          ? 'conflicted'
          : page.partial
            ? 'partial'
            : this.index.isReviewed(page.id, page.revision)
              ? 'reviewed'
              : 'unreviewed';
    return { page, status, sources };
  }

  async prepare(input: WikiContribution, refresh: () => Promise<unknown>) {
    if (new Set(input.related).size !== input.related.length) throw new UserFacingError('Duplicate Wiki reference.');
    for (const target of input.related) {
      if (input.id === target || !this.index.get(target))
        throw new UserFacingError(`Invalid related Wiki page: ${target}`);
    }
    const { sources, checks } = await this.validateSources(input.sources, refresh);
    return { contribution: { ...input, sources }, checks };
  }

  private async contribute(input: WikiContribution, refresh: () => Promise<unknown>) {
    const { contribution, checks } = await this.prepare(input, refresh);
    const page = this.index.save(contribution);
    return this.view(page, checks);
  }

  private async validateSources(citations: Citation[], refresh: () => Promise<unknown>) {
    if (new Set(citations.map((s) => s.id)).size !== citations.length)
      throw new UserFacingError('Duplicate Wiki reference.');
    const documents = citations.filter(({ id }) => id.startsWith('doc:'));
    if (documents.length > 0) await refresh();
    // Keep the ranges of the cited revision even after cache removal or a later edit.
    const sources = citations.map(({ id, revision }) => {
      if (!id.startsWith('doc:')) return { id, revision };
      const node = this.documents.get(id);
      if (!node || node.revision !== revision) {
        throw new UserFacingError(`Missing or changed Wiki source: ${id}. Run wolf graph search again.`);
      }
      return { id, revision, startLine: node.startLine, endLine: node.endLine };
    });
    const checks = await this.checkSources(sources);
    const outOfScope = [...checks.values()].find((s) => s.state === 'out_of_scope');
    if (outOfScope)
      throw new UserFacingError(
        `Wiki source is outside the current indexed scope (out_of_scope): ${outOfScope.id}. Run wolf graph search again.`
      );
    if ([...checks.values()].some((s) => s.state !== 'matching'))
      throw new UserFacingError('Missing or changed Wiki source. Run wolf graph search again.');
    return { sources, checks };
  }

  async run(raw: unknown, refresh: () => Promise<unknown>) {
    const parsed = WikiRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new UserFacingError(`Invalid Wiki request at ${issue.path.join('.')}: ${issue.message}`);
    }
    const request = parsed.data;
    if (['apply', 'contribute', 'search', 'open', 'sources'].includes(request.action)) await refresh();
    switch (request.action) {
      case 'apply':
        return applyKnowledgeDelta(
          this.index,
          request.input,
          async (sources) => (await this.validateSources(sources, refresh)).sources
        );
      case 'pending': {
        const rows = this.index.pending(request.limit + 1, request.offset);
        return {
          proposals: rows.slice(0, request.limit),
          nextOffset: rows.length > request.limit ? request.offset + request.limit : null,
        };
      }
      case 'status':
        return this.index.status();
      case 'contribute':
        return this.contribute(request.input, refresh);
      case 'search': {
        const hits = await this.inspect(this.index.search(request.query, request.limit));
        return {
          results: hits.map(({ page, status }) => ({
            ...wikiNode(page),
            status,
            summary: page.summary.slice(0, 480),
            sourceCount: page.sources.length,
          })),
        };
      }
      case 'history': {
        const rows = this.index.history(request.id, request.limit + 1, request.offset);
        if (!rows.length && !this.index.get(request.id))
          throw new UserFacingError(`Wiki page not found: ${request.id}`);
        return {
          revisions: rows.slice(0, request.limit),
          nextOffset: rows.length > request.limit ? request.offset + request.limit : null,
        };
      }
      case 'open':
      case 'sources': {
        const page = this.index.get(request.id, request.revision);
        if (!page) throw new UserFacingError(`Wiki page or revision not found: ${request.id}`);
        const [view] = await this.inspect([page]);
        for (const source of view.sources) {
          if (source.name && source.currentRevision)
            source.source_changed = await this.checkoutState(source.id, source.currentRevision);
        }
        return request.action === 'open'
          ? view
          : { id: page.id, revision: page.revision, status: view.status, sources: view.sources };
      }
    }
  }
}
