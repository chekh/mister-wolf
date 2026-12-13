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
