import type { AgentWiki, RevisionResolver } from './agent-wiki.js';
import { normalizeWikiQuery, type WikiPage } from '../../domain/wiki.js';

export type ToolReference = { id: string; revision: string; via: 'confirmed' | 'citation' };

// Lookup only. A partial FTS hit can guide reading but cannot nominate a tool.
// The librarian still checks the card revision, filters and active checkout.
export async function toolEvidence(pages: AgentWiki, query: string, resolve?: RevisionResolver) {
  const q = normalizeWikiQuery(query);
  const refs: ToolReference[] = [];
  const selected = new Map<string, WikiPage>();
  const bound = new Set<string>();
  if (q && q.length <= 512) {
    for (const { id, revision } of pages.index.confirmed(q)) {
      if (id.startsWith('mem_')) refs.push({ id, revision, via: 'confirmed' });
      if (id.startsWith('wiki:') && selected.size < 3) {
        const page = pages.index.get(id);
        if (page?.revision === revision) {
          selected.set(id, page);
          bound.add(id);
        }
      }
    }
    for (const page of pages.index.search(q, 5)) selected.set(page.id, page);
  }
  const inspected = await pages.inspectLive([...selected.values()], resolve);
  const views = resolve
    ? inspected.filter((view) => !view.sources.some((s) => s.id.startsWith('mem_') && s.state === 'missing'))
    : inspected;
  for (const { page, status, sources } of views) {
    if (status !== 'reviewed' && status !== 'unreviewed') continue;
    const phrases = [page.title, ...page.aliases, ...page.keywords, ...page.questions];
    if (!bound.has(page.id) && !phrases.some((text) => normalizeWikiQuery(text) === q)) continue;
    for (const { id, revision, name, status } of sources) {
      if (name && status === 'active' && refs.length < 32) refs.push({ id, revision, via: 'citation' });
    }
  }
  return { views: views.slice(0, 3), refs };
}
