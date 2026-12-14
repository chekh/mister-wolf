import { z } from 'zod';
import { UserFacingError } from '../../domain/errors.js';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import { memoryEdges, type KnowledgeDependencies } from './project-knowledge.js';

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\0]+$/);
const query = text(512)
  .transform((q) =>
    q
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\s+/gu, ' ')
      .replace(/[?!.:;,]+$/u, '')
  )
  .pipe(text(512));
const loose = (t: string) =>
  t
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/[?!.:;,]+$/u, '');
const schema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('confirm'),
    input: z.strictObject({
      query,
      id: text(2048).regex(/^(doc:.+|mem_[a-zA-Z0-9_-]+|wiki:[^\s#]+)$/),
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      author: text(128),
      reason: text(600),
    }),
  }),
  z.strictObject({
    action: z.literal('context'),
    query,
    budget: z.number().int().min(256).max(16000).default(2500),
    mode: z.enum(['fts', 'graph', 'wiki', 'questions', 'adaptive']).default('adaptive'),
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
const live = (status: string) => ['active', 'accepted', 'resolved', 'completed'].includes(status);
const root = (id: string) => id.split('#')[0];

export async function retrieve(
  { documents, store, wiki, index }: KnowledgeDependencies,
  raw: unknown,
  refresh: () => Promise<Set<string>>,
  open: Open
) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new UserFacingError('Invalid retrieval request: ' + parsed.error.issues[0].message);
  const request = parsed.data;
  const paths = await refresh();
  if (request.action === 'confirm') {
    const { id, revision } = request.input;
    if (id.startsWith('doc:') && !documents.get(id))
      throw new UserFacingError('Choose an indexed document or section.');
    if (id.startsWith('wiki:')) {
      const entry = wiki.index.get(id);
      if (!entry) throw new UserFacingError('Choose an existing Wiki page.');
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
    }
    if (!evidence.text.trim()) throw new UserFacingError('Empty evidence.');
    return wiki.index.confirm(request.input);
  }
  const { mode, query: q, budget } = request;
  const graph = mode === 'graph' || mode === 'adaptive';
  const useWiki = mode !== 'fts' && mode !== 'graph';
  const objects = await store.list();
  const memory = new Map(objects.filter((m) => live(m.status) && m.id !== 'project-scan-latest').map((m) => [m.id, m]));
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
  (await index.search(q, { limit: 12 })).forEach(({ object }, i) => recall(object.id, 84 - i * 3, 'fts'));
  async function cite(id: string, revision: string, score: number, via: string) {
    if (id.startsWith('wiki:')) {
      const entry = wiki.index.get(id);
      if (!entry || entry.revision !== revision || (ranked.get(id)?.score ?? 0) >= score) return;
      offer(score, { id, revision, kind: 'wiki', title: entry.title, excerpt: entry.summary, via });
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
  if (mode === 'adaptive') for (const c of wiki.index.confirmed(q)) await cite(c.id, c.revision, 120, 'confirmed');
  const pages = useWiki ? wiki.index.search(q, 8, mode !== 'wiki') : [];
  for (const [i, { page, status }] of (await wiki.inspect(pages, objects)).entries()) {
    if (
      (status !== 'unreviewed' && status !== 'reviewed') ||
      page.sources.some((s) => s.id.startsWith('mem_') && !memory.has(s.id))
    )
      continue;
    const exact = [...page.aliases, ...page.keywords, ...(mode === 'wiki' ? [] : page.questions)].some(
      (t) => loose(t) === q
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
    for (const m of memory.values()) {
      if (!['lesson', 'decision', 'rule'].includes(m.type)) continue;
      if (memoryEdges(m).some((e) => anchors.has(root(e.to)))) recall(m.id, 88, 'linked');
    }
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
    for (const { id, node } of documents.neighbours(seeds)) {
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
  const result = { mode, budget, unit: 'estimated_tokens', truncated: false, results: [] as Result[] };
  for (const { row } of [...ranked.values()].sort((a, b) => b.score - a.score)) {
    result.results.push(row);
    if (Buffer.byteLength(JSON.stringify(result)) + 1 > budget * 3) {
      result.truncated = true;
      row.excerpt = row.excerpt.slice(0, 80);
      if (Buffer.byteLength(JSON.stringify(result)) + 1 > budget * 3) result.results.pop();
    }
  }
  return result;
}
