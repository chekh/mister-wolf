import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, afterEach } from 'vitest';
import { createCliContainer } from '../../src/bootstrap/container.js';
import { EmbeddingsWorkerLock } from '../../src/app/use-cases/embeddings-worker-lock.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'wolf-401-'));
  afterCleanup.push(dir);
  return dir;
}
const afterCleanup: string[] = [];
afterEach(() => {
  for (const dir of afterCleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture(count: number) {
  const dir = setup();
  writeFileSync(join(dir, 'package.json'), '{}');
  const path = join(dir, 'receipt.md');
  writeFileSync(path, '# Vortex\n\nRetain the original receipt.');
  const app = createCliContainer(dir);
  const w = (action: string, x: Record<string, unknown> = {}) =>
    app.wiki.run({ action, ...x }) as Promise<Record<string, unknown>>;
  const [{ id, revision }] = (await w('context', { query: 'Vortex' })).results as { id: string; revision: string }[];
  const author = 'agent:lead',
    query = 'Violetbadger';
  for (let n = 1; n <= count; n++) {
    const input = {
      id: 'wiki:topic' + String(n).padStart(2, '0'),
      author,
      title: 'Vortex ' + n,
      summary: 'Preserve original.',
      type: 'topic',
      sources: [{ id, revision }],
      aliases: ['Receipt' + n],
    };
    const page = (await w('contribute', { input })).page as { id: string; revision: string };
    await w('feedback', { input: { id: page.id, revision: page.revision, signal: 'incorrect' } });
    if (n === 1)
      await w('confirm', { input: { author, query, id: page.id, revision: page.revision, reason: 'checked' } });
  }
  return { w, path, query };
}
it('limits confirmation to its own region', async () => {
  const { w, query } = await fixture(2);
  expect((await w('map', { query })).rows).toMatchObject([{ id: 'wiki:topic01' }]);
});
it('drops confirmation when a cited document changes', async () => {
  const { w, query, path } = await fixture(1);
  writeFileSync(path, '# Vortex\n\nCompletely changed policy.');
  expect((await w('map', { query })).regions).toBe(0);
});
it('makes problem 21 reachable from the first Steward window', async () => {
  const { w } = await fixture(21);
  const list = (offset: number) => w('steward', { input: { action: 'worklist', offset, limit: 20 } });
  expect((await list(0)).nextOffset).toBe(20);
  expect((await list(20)).items).toContainEqual(expect.objectContaining({ kind: 'feedback', id: 'wiki:topic21' }));
}, 20000);
it('nonblocking retrieval recovers abandoned locks but respects fresh and active ones', () => {
  const dir = setup(),
    path = join(dir, 'worker.lock'),
    lock = new EmbeddingsWorkerLock(dir);
  writeFileSync(path, '');
  expect(lock.tryAcquire('query')).toBeNull();
  utimesSync(path, 1, 1);
  const handle = lock.tryAcquire('query');
  try {
    expect(handle).not.toBeNull();
    expect(lock.tryAcquire('other')).toBeNull();
  } finally {
    handle?.release();
  }
});
