import { normalizeWikiQuery } from '../../domain/wiki.js';
import { fitBudget } from './retrieval-policy.js';
import { z } from 'zod';
import { UserFacingError } from '../../domain/errors.js';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import { isLiveMemoryObject } from '../../domain/knowledge-edges.js';
import type { KnowledgeDependencies } from './project-knowledge.js';
import { resolveObjects, revisionResolver } from './object-resolver.js';
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\0]+$/);
const query = text(512).transform(normalizeWikiQuery).pipe(text(512));
export const retrievalSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('confirm'),
    input: z.strictObject({
      query: text(512),
      id: text(2048).regex(/^(doc:.+|mem_[a-zA-Z0-9_-]+|wiki:[^\s#]+)$/),
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      author: text(128),
      reason: text(600),
    }),
  }),
  z.strictObject({
    action: z.literal('context'),
    query: text(512),
    budget: z.number().int().min(256).max(16000).default(2500),
    mode: z.enum(['fts', 'graph', 'wiki', 'questions', 'adaptive', 'vector', 'hybrid']).default('adaptive'),
  }),
]);
type Result = {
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
};
type Open = (
  id: string,
  revision: string,
  paths: Set<string>
) => Promise<{ text: string; node: { kind: string; title: string }; startLine: number }>;
const live = (status: string) => isLiveMemoryObject({ status });
const root = (id: string) => id.split('#')[0];

export async function retrieve(
  deps: KnowledgeDependencies,
  raw: unknown,
  refresh: () => Promise<Set<string>>,
  open: Open
): Promise<import('./vector-retrieval.js').RetrievalResult | { id: string; revision: string; status: string }> {
  const { documents, store, wiki, index, vectors } = deps;
  const parsed = retrievalSchema.safeParse(raw);
  if (!parsed.success) throw new UserFacingError('Invalid retrieval request: ' + parsed.error.issues[0].message);
  const request = parsed.data;
  const target = request.action === 'confirm' ? request.input : request;
  const normalized = query.safeParse(target.query);
  if (!normalized.success) throw new UserFacingError('Invalid retrieval request: empty or oversized query.');
  target.query = normalized.data;
  const paths = await refresh();
  if (request.action === 'confirm') {
    const { id, revision } = request.input;
    if (id.startsWith('doc:') && !documents.get(id))
      throw new UserFacingError('Choose an indexed document or section.');
    if (id.startsWith('wiki:')) {
      const entry = wiki.index.get(id);
      if (!entry) throw new UserFacingError('Choose an existing Wiki page.');
      if (!(await wiki.eligible([entry])).length)
        throw new UserFacingError('Choose a current complete Wiki page with live sources.');
      if (entry.revision !== revision) throw new UserFacingError('Choose the current revision of the Wiki page.');
    }
    const evidence = await open(id, revision, paths);
    if (id.startsWith('mem_')) {
      const object = await store.get(id);
      const successor =
        object && !live(object.status) && typeof object.superseded_by === 'string' ? object.superseded_by : undefined;
      if (!object || !live(object.status) || learningSignalRevision(object) !== revision) {
        if (!object) throw new UserFacingError('Choose a current memory source.');
        if (!live(object.status))
          throw new UserFacingError(
            successor
              ? `Choose a current memory source: ${id} is ${object.status}; use its successor ${successor}.`
              : `Choose a current memory source: ${id} is ${object.status}.`
          );
        throw new UserFacingError('Choose the current revision of the memory source.');
      }
      if (object.type === 'tool') {
        if (await wiki.checkoutState(id, revision))
          throw new UserFacingError('Tool source changed. Verify the files and update the card before confirming.');
        if (!evidence.text.trim())
          throw new UserFacingError(
            'Empty evidence. Add verified notes with wolf tool register --update and confirm the new revision.'
          );
      }
    }
    if (!evidence.text.trim()) throw new UserFacingError('Empty evidence.');
    return wiki.index.confirm(request.input);
  }
  const { mode, query: q, budget } = request;
  // 3.15.0 phase B (REQ-B8): vector/hybrid dispatch after the shared schema and
  // refresh — one freshness pass per request, like the existing modes.
  if (mode === 'vector' || mode === 'hybrid') {
    const { vectorModeRetrieve } = await import('./vector-retrieval.js');
    // Context mode always returns the RetrievalResult shape; the union member
    // (confirm receipt) is unreachable for action='context'.
    const runAdaptive = async () =>
      (await retrieve(
        deps,
        { action: 'context', query: q, budget, mode: 'adaptive' },
        async () => paths,
        open
      )) as import('./vector-retrieval.js').RetrievalResult;
    return vectorModeRetrieve(mode, { documents, store, wiki, index, vectors }, { query: q, budget }, runAdaptive);
  }
  const graph = mode === 'graph' || mode === 'adaptive';
  const useWiki = mode !== 'fts' && mode !== 'graph';
  const ranked = new Map<string, { score: number; row: Result }>();
  function offer(score: number, row: Result) {
    row.title = row.title.slice(0, 160);
    row.excerpt = row.excerpt.slice(0, 360);
    if ((ranked.get(row.id)?.score ?? 0) < score) ranked.set(row.id, { score, row });
  }
  function recall(id: string, score: number, via: string, revision?: string) {
    const m = memory.get(id);
    if (!m) return;
    const current = learningSignalRevision(m);
    if (!revision || revision === current)
      offer(score, { id, revision: current, kind: m.type, title: m.title, status: m.status, excerpt: m.body, via });
  }
  const docs = documents.search(q, 12);
  docs.forEach(({ node, excerpt }, i) =>
    offer(85 - i * 3, {
      id: node.id,
      title: node.title,
      kind: node.kind,
      revision: node.revision,
      startLine: node.startLine,
      excerpt,
      via: 'fts',
    })
  );
  const ftsHits = await index.search(q, { limit: 12 });
  const confirmed = mode === 'adaptive' ? wiki.index.confirmed(q) : [];
  const pages = useWiki ? wiki.index.search(q, 8, mode !== 'wiki') : [];
  // Candidate ids are collected before resolving (design §3.4): fts hits,
  // confirmed bindings and page mem sources; resolution goes through the index
  // without any markdown reparse (§3.3).
  const resolved = await resolveObjects(
    [
      ...ftsHits.map(({ object }) => object.id),
      ...confirmed.filter((c) => c.id.startsWith('mem_')).map((c) => c.id),
      ...pages.flatMap((p) => p.sources.map((s) => s.id)).filter((id) => id.startsWith('mem_')),
    ],
    index,
    store,
    { liveOnly: false }
  );
  const memory = new Map(
    [...resolved].filter(([id, object]) => id !== 'project-scan-latest' && isLiveMemoryObject(object))
  );
  const resolveRevision = revisionResolver(resolved, store);
  ftsHits.forEach(({ object }, i) => recall(object.id, 84 - i * 3, 'fts'));
  async function cite(id: string, revision: string, score: number, via: string) {
    if (id.startsWith('wiki:')) {
      const entry = wiki.index.get(id);
      if (!entry || entry.revision !== revision || (ranked.get(id)?.score ?? 0) >= score) return;
      if ((await wiki.eligible([entry], resolveRevision)).length)
        offer(score, {
          id,
          revision,
          kind: 'wiki',
          title: entry.title,
          excerpt: entry.summary,
          via,
        });
      return;
    }
    if (id.startsWith('mem_')) return recall(id, score, via, revision);
    const node = documents.get(id);
    if (!node || node.revision !== revision || (ranked.get(id)?.score ?? 0) >= score) return;
    try {
      const hit = await open(id, revision, paths);
      offer(score, {
        id,
        revision,
        kind: node.kind,
        title: node.title,
        startLine: hit.startLine,
        excerpt: hit.text,
        via,
      });
    } catch (error) {
      if (!(error instanceof UserFacingError)) throw error;
    }
  }
  if (mode === 'adaptive') for (const c of confirmed) await cite(c.id, c.revision, 120, 'confirmed');
  for (const [i, { page, status }] of (await wiki.eligible(pages, resolveRevision)).entries()) {
    const exact = [...page.aliases, ...page.keywords, ...(mode === 'wiki' ? [] : page.questions)].some(
      (t) => normalizeWikiQuery(t) === q
    );
    // a Steward-reviewed page is verified content: it keeps its rank and edges
    // out an equally matching unreviewed page
    const score = (exact ? 99 : 86) + (status === 'reviewed' ? 2 : 0) - i * 3;
    offer(score, {
      id: page.id,
      revision: page.revision,
      kind: 'wiki',
      title: page.title,
      excerpt: page.summary,
      via: exact ? 'phrase' : 'wiki',
      source: page.sources[0].id,
      status,
    });
    for (const s of page.sources.slice(0, 2)) await cite(s.id, s.revision, score - 1, 'citation');
  }
  if (graph) {
    const anchors = new Set([...ranked.keys()].slice(0, 48).map(root));
    // Graph traversal over the materialized edges (design §3.4): SQL returns the
    // origins already filtered by live status and type; missing origins are
    // resolved into memory point-wise (no full traversal anymore).
    const origins = await index.edgeOriginsForTargets(anchors, ['lesson', 'decision', 'rule']);
    await resolveObjects(origins, index, store, { into: memory });
    for (const origin of origins) recall(origin, 88, 'linked');
    const regions = new Map<string, Set<string>>();
    if (useWiki) {
      const revisions = new Map<string, string>();
      for (const { row } of ranked.values()) revisions.set(root(row.id), row.revision);
      for (const p of wiki.index.atlas()) {
        if (p.type !== 'region' || p.weak) continue;
        for (const s of p.sources) {
          const key = root(s.id);
          if (!anchors.has(key) || revisions.get(key) !== s.revision) continue;
          const set = regions.get(key) ?? new Set<string>();
          set.add(p.id);
          regions.set(key, set);
        }
      }
    }
    const seeds: string[] = [];
    for (const { row } of [...ranked.values()].slice(0, 48)) {
      if (row.kind === 'wiki') continue;
      const key = root(row.id);
      const related = regions.get(key);
      if (related) row.regions = [...related].slice(0, 3);
      if (row.id.startsWith('doc:')) seeds.push(row.id);
    }
    const neighbours = documents.neighbours(seeds);
    await resolveObjects(
      neighbours.filter(({ id }) => id.startsWith('mem_')).map(({ id }) => id),
      index,
      store,
      { into: memory }
    );
    for (const { id, node } of neighbours) {
      if (id.startsWith('mem_')) recall(id, 87, 'linked');
      else if (node)
        offer(55, {
          id,
          title: node.title,
          kind: node.kind,
          revision: node.revision,
          startLine: node.startLine,
          via: 'linked',
          excerpt: '',
        });
    }
  }
  return fitBudget({
    mode,
    budget,
    unit: 'estimated_tokens',
    truncated: false,
    results: [...ranked.values()].sort((a, b) => b.score - a.score).map((x) => x.row),
  });
}
