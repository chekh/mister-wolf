import { afterEach, beforeEach, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliContainer } from '../../src/bootstrap/container.js';

let dir: string;
let app: ReturnType<typeof createCliContainer>;
const query = 'Как восстановить котировки?';
const pageQuery = 'Почему прервалась подписка?';
const author = 'agent:lead';
const modeQuery = (mode: string, q = query, budget = 2500) =>
  app.knowledge.retrieve({ action: 'context', query: q, mode, budget });
async function fixture() {
  const initial = await modeQuery('fts', 'reconnect');
  const { id, revision } = initial.results[0];
  const input = { id, revision, query, author, reason: 'Verified recovery steps against the transport guide.' };
  return { id, revision, input };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-adaptive-'));
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'transport.md'), '# Recovery\n\nReconnect with backoff. [Limits](limits.md)');
  writeFileSync(join(dir, 'limits.md'), '# Limits\n\nAt most five attempts.');
  app = createCliContainer(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
it('learns only from explicit confirmation and drops stale boosts across sessions', async () => {
  const { input, id } = await fixture();
  expect((await modeQuery('adaptive')).results).toEqual([]);
  const action = 'confirm';
  await expect(app.knowledge.retrieve({ action, input: { ...input, revision: '0'.repeat(64) } })).rejects.toThrow();
  await expect(app.knowledge.retrieve({ action, input })).resolves.toMatchObject({ status: 'confirmed' });
  app = createCliContainer(dir);
  await expect(app.knowledge.retrieve({ action, input })).resolves.toMatchObject({ status: 'duplicate' });
  expect((await modeQuery('fts')).results).toEqual([]);
  const answer = await modeQuery('adaptive', query.toUpperCase());
  expect(answer.results[0]).toMatchObject({ id, via: 'confirmed' });
  expect(answer.results.some((r) => r.id === 'doc:limits.md')).toBe(true);
  writeFileSync(join(dir, 'transport.md'), '# New procedure\n\nChanged.');
  expect((await modeQuery('adaptive')).results).toEqual([]);
  await expect(app.knowledge.retrieve({ action, input })).rejects.toThrow();
});
it('keeps steward-reviewed pages in adaptive output and drops stale ones (3.14.1 regression)', async () => {
  const hit = (await modeQuery('fts', 'reconnect')).results[0];
  const pageInput = {
    author,
    id: 'wiki:reviewed',
    type: 'topic',
    title: 'Reviewed page',
    summary: 'Curated recovery overview.',
    aliases: [],
    questions: [],
    keywords: [],
    related: [],
    sources: [{ id: hit.id, revision: hit.revision }],
  };
  const { page } = await app.wiki.run({ action: 'contribute', input: pageInput });
  const q = 'Curated recovery overview';
  expect((await modeQuery('adaptive', q)).results[0]).toMatchObject({ id: 'wiki:reviewed', status: 'unreviewed' });
  // the Steward review marks the revision reviewed — the page must stay visible
  await app.pages.index.review({
    author,
    reason: 'Lead verified the summary against the source',
    page: { ...pageInput, baseRevision: page.revision },
  });
  const after = await modeQuery('adaptive', q);
  expect(after.results[0]).toMatchObject({ id: 'wiki:reviewed', status: 'reviewed' });
  // an equally matching unreviewed page ranks below the reviewed one
  await app.wiki.run({
    action: 'contribute',
    input: {
      ...pageInput,
      author: 'agent:other',
      id: 'wiki:reviewed-2',
      title: 'Reviewed page 2',
      sources: [{ id: hit.id, revision: hit.revision }],
    },
  });
  const both = await modeQuery('adaptive', q);
  // the reviewed page outranks everything else for the query; the unreviewed
  // twin and the source citation follow
  const ids = both.results.map((r) => r.id);
  expect(ids[0]).toBe('wiki:reviewed');
  expect(ids).toContain('wiki:reviewed-2');
  // a changed source makes the page stale — it leaves the output again
  writeFileSync(join(dir, 'transport.md'), '# New procedure\n\nChanged.');
  const stale = await modeQuery('adaptive', q);
  expect(stale.results.some((r) => r.id === 'wiki:reviewed')).toBe(false);
});
it('binds a Wiki page directly and surfaces it through confirmed citations', async () => {
  const hit = (await modeQuery('fts', 'reconnect')).results[0];
  const { id, revision } = hit;
  const contributed = await app.wiki.run({
    action: 'contribute',
    input: {
      author,
      id: 'wiki:recovery',
      type: 'topic',
      title: 'Recovery',
      summary: 'Curated recovery overview.',
      aliases: [],
      questions: [],
      sources: [{ id: hit.id, revision: hit.revision }],
    },
  });
  const pageRevision = contributed.page.revision;
  const bind = {
    query: 'как восстановить связь',
    id: 'wiki:recovery',
    revision: pageRevision,
    author,
    reason: 'Curated overview verified by the lead',
  };
  await expect(
    app.knowledge.retrieve({ action: 'confirm', input: { ...bind, revision: '0'.repeat(64) } })
  ).rejects.toThrow(/current revision of the Wiki page/);
  await expect(app.knowledge.retrieve({ action: 'confirm', input: bind })).resolves.toMatchObject({
    status: 'confirmed',
  });
  app = createCliContainer(dir);
  const answer = await modeQuery('adaptive', 'Как восстановить связь?');
  expect(answer.results[0]).toMatchObject({ id: 'wiki:recovery', via: 'confirmed', revision: pageRevision });
});
it('separates Wiki questions from aliases, includes original revisions, and bounds output', async () => {
  const { id, revision } = await fixture();
  await app.wiki.run({
    action: 'contribute',
    input: {
      author,
      id: 'wiki:transport',
      type: 'region',
      title: 'Transport',
      summary: 'Check connection.',
      aliases: ['канал'],
      questions: [pageQuery],
      sources: [{ id, revision }],
    },
  });
  expect((await modeQuery('wiki', pageQuery)).results).toEqual([]);
  expect((await modeQuery('wiki', 'канал')).results[0].id).toBe('wiki:transport');
  expect((await modeQuery('questions', pageQuery)).results[0].via).toBe('phrase');
  const answer = await modeQuery('adaptive', pageQuery);
  expect(answer.results).toContainEqual(expect.objectContaining({ id, revision, regions: ['wiki:transport'] }));
  const small = await modeQuery('adaptive', pageQuery, 256);
  expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThanOrEqual(768);
  await expect(modeQuery('adaptive', query, 0)).rejects.toThrow();
  writeFileSync(join(dir, 'transport.md'), '# Replaced');
  expect((await modeQuery('adaptive', pageQuery)).results).toEqual([]);
});

it('records the same outcome once per day and distinct signals separately', async () => {
  const source = await fixture();
  const page = {
    id: 'wiki:voice-dedupe',
    title: 'Transport',
    author,
    type: 'topic',
    summary: 'Check backoff.',
    sources: [{ id: source.id, revision: source.revision }],
  };
  await app.wiki.run({ action: 'contribute', input: page });
  const revision = app.pages.index.get(page.id)!.revision;
  const input = { id: page.id, revision, signal: 'insufficient' };
  await app.wiki.run({ action: 'feedback', input });
  await app.wiki.run({ action: 'feedback', input });
  await app.wiki.run({ action: 'feedback', input });
  expect(await app.wiki.run({ action: 'signals' })).toMatchObject({
    signals: [{ total: 1, insufficient: 1, problems: 1 }],
  });
  await app.wiki.run({ action: 'feedback', input: { ...input, signal: 'outdated' } });
  expect(await app.wiki.run({ action: 'signals' })).toMatchObject({
    signals: [{ total: 2, insufficient: 1, outdated: 1, problems: 2 }],
  });
});

it('aggregates only the evaluated revision and rejects late feedback after replacement', async () => {
  const source = await fixture();
  const page = {
    id: 'wiki:voice',
    title: 'Transport',
    author,
    type: 'topic',
    summary: 'Check backoff.',
    sources: [{ id: source.id, revision: source.revision }],
  };
  await app.wiki.run({ action: 'contribute', input: page });
  const revision = app.pages.index.get(page.id)!.revision;
  const input = { id: page.id, revision, signal: 'helpful' };
  await app.wiki.run({ action: 'feedback', input });
  await app.wiki.run({ action: 'feedback', input: { ...input, signal: 'incorrect' } });
  expect(await app.wiki.run({ action: 'signals' })).toMatchObject({
    signals: [{ total: 2, helpful: 1, incorrect: 1, problems: 1 }],
  });
  await app.wiki.run({ action: 'contribute', input: { ...page, baseRevision: revision, summary: 'Revised.' } });
  await expect(app.wiki.run({ action: 'feedback', input })).rejects.toThrow(/revision conflict/);
  expect(await app.wiki.run({ action: 'signals' })).toEqual({ signals: [] });
});
