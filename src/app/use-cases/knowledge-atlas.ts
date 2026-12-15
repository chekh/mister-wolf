import { createHash } from 'node:crypto';
import type { DocumentKnowledgeIndex } from '../../adapters/sqlite/document-knowledge-index.js';
import type { WikiIndex } from '../../adapters/sqlite/wiki-index.js';
import { UserFacingError } from '../../domain/errors.js';

type Binding = { id: string; title: string; type: string; targets: string[] };
type Region = {
  id: string;
  title: string;
  kind: string;
  members: Set<string>;
  dependencies: Set<string>;
  score: number;
};
const root = (id: string) => id.split('#')[0];
function add(map: Map<string, Set<string>>, key: string, value: string) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(value);
}

// One-hop neighbourhoods overlap. A link to a central index must not collapse
// every subsystem into one connected component.
export function buildAtlas(
  { docs, links }: ReturnType<DocumentKnowledgeIndex['atlas']>,
  pages: ReturnType<WikiIndex['atlas']>,
  rules: Binding[],
  hits: string[],
  memory = new Map<string, string>(),
  confirmed: Array<{ query: string; id: string; revision: string }> = []
) {
  const nodes = new Map(docs.map((d) => [d.id, d]));
  const paths = new Map(docs.map((d) => [d.path, d.id]));
  const bindings = new Map(
    rules.map(({ id, type, title }) => [id, { id, type, title: title.slice(0, 160), revision: memory.get(id) }])
  );
  const groups = new Map<string, Region>();
  const incoming = new Map<string, Set<string>>();
  const attached = new Map<string, Set<string>>();
  const covered = new Map<string, Set<string>>();
  const connected = new Set<string>();
  const outbound = new Map<string, Set<string>>();
  function group(kind: string, anchor: string, title: string) {
    const id =
      kind === 'wiki'
        ? anchor
        : 'region:' +
          createHash('sha256')
            .update(kind + '\0' + anchor)
            .digest('hex')
            .slice(0, 20);
    if (!groups.has(id)) groups.set(id, { id, kind, title, members: new Set(), dependencies: new Set(), score: 0 });
    return groups.get(id)!;
  }
  for (const d of docs) {
    const folder = d.path.includes('/') ? d.path.slice(0, d.path.lastIndexOf('/')) : '.';
    group('folder', folder, folder).members.add(d.id);
  }
  function link(id: string, target: string) {
    if (id === target) return;
    add(incoming, target, id);
    if (bindings.has(target)) add(attached, id, target);
    if (nodes.has(target)) {
      add(outbound, id, target);
      connected.add(target);
    }
    if (nodes.has(target) || bindings.has(target)) connected.add(id);
  }
  for (const { path, target } of links) {
    const id = paths.get(path);
    if (id) link(id, root(target));
  }
  for (const rule of rules)
    for (const target of rule.targets) {
      const id = root(target);
      if (nodes.has(id)) link(id, rule.id);
      else for (const source of incoming.get(id) ?? []) link(source, rule.id);
    }
  for (const p of pages)
    for (const source of p.sources) {
      if (!bindings.has(source.id)) continue;
      for (const doc of p.sources) if (nodes.has(root(doc.id))) link(root(doc.id), source.id);
    }
  for (const [target, sources] of incoming) {
    if (sources.size < 2 && !bindings.has(target)) continue;
    const g = group(
      bindings.has(target) ? 'constraint' : nodes.has(target) ? 'links' : 'component',
      target,
      bindings.get(target)?.title ?? nodes.get(target)?.path ?? target
    );
    if (nodes.has(target)) g.members.add(target);
    for (const source of sources) {
      g.members.add(source);
      connected.add(source);
    }
  }
  const freshPages = new Map<string, string>();
  const pageDocs = new Map<string, Set<string>>();
  for (const p of pages) {
    const ids = new Set(p.sources.map((s) => root(s.id)).filter((id) => nodes.has(id)));
    pageDocs.set(p.id, ids);
    const valid =
      !p.weak &&
      p.sources.every(
        (s) => (s.id.startsWith('doc:') ? nodes.get(root(s.id))?.revision : memory.get(s.id)) === s.revision
      );
    if (valid) freshPages.set(p.id, p.revision);
    for (const id of ids) {
      if (valid) add(covered, id, p.id);
      if (ids.size > 1) connected.add(id);
    }
    if (['region', 'topic', 'overview'].includes(p.type)) group('wiki', p.id, p.title).members = ids;
  }
  const membership = new Map<string, Set<string>>();
  for (const g of groups.values()) for (const id of g.members) add(membership, id, g.id);
  for (const g of groups.values())
    for (const id of g.members)
      for (const to of outbound.get(id) ?? []) {
        if (g.members.has(to)) continue;
        for (const dep of membership.get(to) ?? []) g.dependencies.add(dep);
      }
  for (const p of pages) for (const to of p.related) if (groups.has(to)) groups.get(p.id)?.dependencies.add(to);
  hits.forEach((hit, i) => {
    const matches = new Set<string>();
    if (groups.has(hit)) matches.add(hit);
    for (const id of pageDocs.get(hit) ?? [root(hit)]) for (const g of membership.get(id) ?? []) matches.add(g);
    for (const id of matches) groups.get(id)!.score += hits.length - i;
  });
  return (
    action: 'map' | 'regions' | 'dependencies' | 'coverage' | 'gaps',
    options: { offset: number; region?: string; query?: string; indexed?: boolean }
  ) => {
    const focus = options.region ? groups.get(options.region) : undefined;
    if (options.region !== undefined && !focus)
      throw new UserFacingError('Unknown Atlas region. Run wolf wiki regions.');
    // A confirmed topic owns its boost. Shared citations do not confirm sibling topics.
    const lift = new Map<string, number>();
    if (options.query && confirmed.length) {
      const strip = (t: string) => t.replace(/[?!.:;,]+$/u, '');
      const queryTokens = options.query.toLowerCase().split(/\s+/).filter(Boolean).map(strip);
      for (const binding of confirmed) {
        const overlap = queryTokens.filter((t) =>
          binding.query.toLowerCase().split(/\s+/).filter(Boolean).map(strip).includes(t)
        ).length;
        if (!overlap) continue;
        const bound = root(binding.id);
        const page = pageDocs.has(bound);
        const revision = page ? freshPages.get(bound) : (nodes.get(bound)?.revision ?? memory.get(bound));
        if (!revision || revision !== binding.revision) continue;
        const boost = (id: string) => lift.set(id, Math.max(lift.get(id) ?? 0, overlap * 8));
        if (groups.has(bound)) {
          boost(bound);
          continue;
        }
        for (const member of pageDocs.get(bound) ?? [bound])
          for (const id of membership.get(member) ?? [])
            if (!pageDocs.has(id) || (!page && freshPages.has(id))) boost(id);
      }
    }
    const selected = focus
      ? [focus]
      : [...groups.values()]
          .filter((g) => !options.query || g.score || lift.has(g.id))
          .sort(
            (a, b) =>
              b.score + (lift.get(b.id) ?? 0) - (a.score + (lift.get(a.id) ?? 0)) ||
              Number(b.kind === 'wiki') - Number(a.kind === 'wiki') ||
              b.members.size - a.members.size ||
              a.id.localeCompare(b.id)
          );
    const scope = new Set<string>();
    const rows: unknown[] = [];
    for (const g of selected) {
      let count = 0;
      for (const id of g.members) {
        scope.add(id);
        if (covered.has(id)) count++;
      }
      if (action === 'dependencies') {
        for (const to of g.dependencies) rows.push({ from: g.id, to });
      } else if (action === 'regions' || (!focus && action === 'map')) {
        rows.push({
          id: g.id,
          title: g.title.slice(0, 120),
          kind: g.kind,
          documents: g.members.size,
          covered: count,
          dependencies: g.dependencies.size,
        });
      }
    }
    let count = 0,
      isolated = 0;
    const seen = new Set<string>();
    for (const id of scope) {
      if (covered.has(id)) count++;
      if (!connected.has(id)) isolated++;
      if (action === 'gaps' && (!covered.has(id) || !connected.has(id)))
        rows.push({ id, isolated: !connected.has(id), uncovered: !covered.has(id) });
      if (action === 'map' && focus) {
        for (const ref of attached.get(id) ?? [])
          if (!seen.has(ref)) {
            seen.add(ref);
            rows.push(bindings.get(ref));
          }
        rows.push({ id, revision: nodes.get(id)!.revision, wiki: [...(covered.get(id) ?? [])].slice(0, 3) });
      }
    }
    const result = {
      indexed: !!options.indexed,
      regions: selected.length,
      documents: scope.size,
      covered: count,
      isolated,
      rows: [] as unknown[],
      nextOffset: null as number | null,
    };
    const budget = focus ? (pages.some((p) => p.id === focus.id && p.type === 'topic') ? 1500 : 1000) : 500;
    for (let i = options.offset; i < rows.length; i++) {
      result.rows.push(rows[i]);
      if (Buffer.byteLength(JSON.stringify(result)) + 20 > budget * 3) {
        result.rows.pop();
        if (!result.rows.length) throw new UserFacingError('Atlas row exceeds budget. Inspect the graph directly.');
        result.nextOffset = i;
        break;
      }
    }
    return result;
  };
}
