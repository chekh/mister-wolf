import { expect, it } from 'vitest';
import { buildAtlas } from '../../../src/app/use-cases/knowledge-atlas.js';

const docs = ['a/one.md', 'b/two.md', 'b/alone.md'].map((path) => ({ id: 'doc:' + path, path, revision: 'r' }));
const links = [
  { path: docs[0].path, target: docs[1].id + '#title' },
  ...docs.slice(0, 2).map((d) => ({ path: d.path, target: 'doc:src/db.ts' })),
];
const rules = [{ type: 'decision', id: 'mem_db', title: 'Keep transactions', targets: ['doc:src/db.ts'] }];
const page = {
  id: 'wiki:db',
  type: 'region',
  title: 'Database',
  sources: [{ id: docs[0].id + '#a', revision: 'r' }],
  related: [],
  weak: false,
};
const opts = { offset: 0 };
it('finds overlapping regions, primary evidence, active decisions and outgoing dependencies', () => {
  const view = buildAtlas({ docs, links }, [page], rules, [docs[0].id + '#a']);
  const rows = view('map', { ...opts, query: 'transaction' }).rows as { id: string; kind: string }[];
  expect(rows.map((r) => r.kind).sort()).toEqual(['component', 'constraint', 'folder', 'wiki']);
  const region = rows.find((r) => r.kind === 'folder')!.id;
  expect(view('map', { ...opts, region }).rows).toMatchObject([{ id: 'mem_db' }, { id: docs[0].id, revision: 'r' }]);
  expect(view('dependencies', { ...opts, region }).rows.length).toBeGreaterThan(0);
  expect(view('coverage', opts)).toMatchObject({ covered: 1, isolated: 1, documents: 3 });
  expect(view('gaps', opts).rows).toContainEqual({ id: docs[2].id, isolated: true, uncovered: true });
  const rebuilt = buildAtlas({ docs: [...docs].reverse(), links }, [{ ...page, weak: true }], rules, []);
  expect(rebuilt('map', { ...opts, region })).toMatchObject({ covered: 0, documents: 1 });
  expect(() => view('map', { ...opts, region: 'missing' })).toThrow(/Unknown/);
});
it('lifts regions holding confirmed bindings when query terms overlap', () => {
  const view = buildAtlas({ docs, links }, [page], rules, [], new Map(), [
    { query: 'database transactions', id: docs[1].id, revision: 'r' },
  ]);
  const rows = view('map', { ...opts, query: 'database' }).rows as { id: string; kind: string }[];
  // without the binding lift this map is empty: no group scores for the query
  expect(rows.some((r) => r.kind === 'folder')).toBe(true);
  const noLift = buildAtlas({ docs, links }, [page], rules, [], new Map(), [
    { query: 'полностью другие слова', id: docs[1].id, revision: 'r' },
  ]);
  expect(noLift('map', { ...opts, query: 'database' }).rows).toEqual([]);
});
it('bounds large overviews and paginates without repeating rows', () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ id: 'doc:' + i, path: i + '/test.md', revision: 'r' }));
  const view = buildAtlas({ docs: many, links: [] }, [], [], []);
  const seen = new Set<string>();
  let offset: number | null = 0;
  while (offset !== null) {
    const result: ReturnType<typeof view> = view('map', { offset });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1500);
    for (const row of result.rows) seen.add((row as { id: string }).id);
    offset = result.nextOffset;
  }
  expect(seen.size).toBe(80);
});
