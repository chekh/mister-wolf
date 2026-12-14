import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';
import { beforeAll, beforeEach, afterEach, expect, it } from 'vitest';
import { cliPath, ensureBuilt, runCli, tmpProject } from './helpers.js';

let dir: string;
beforeAll(ensureBuilt);
beforeEach(() => {
  dir = tmpProject();
  writeFileSync(join(dir, 'guide #1.md'), '# Delivery\n\n## Retries\n\nReconnect after transport failure.\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function json(...args: string[]) {
  const result = runCli(args, dir);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
function input() {
  const { id, revision } = json('graph', 'search', 'transport failure').results[0].node;
  return {
    id: 'wiki:transport',
    type: 'topic',
    title: 'Transport recovery',
    summary: 'Reconnect after a transport failure.',
    aliases: ['обрыв связи'],
    questions: ['Почему пропали котировки?'],
    author: 'agent:writer',
    sources: [{ id, revision, startLine: 999 }],
  };
}
function submit(value: unknown, name = 'input.json') {
  writeFileSync(join(dir, name), JSON.stringify(value));
  return ['wiki', 'contribute', '--input', name];
}

it('preserves evidence outside the cache and exposes both directions of links', () => {
  const entry = input();
  const first = json(...submit(entry));
  expect(first).toMatchObject({ status: 'unreviewed', sources: [{ state: 'matching', startLine: 3 }] });
  expect(json('wiki', 'search', 'обрыв связи').results[0].id).toBe(entry.id);
  expect(json('graph', 'search', 'пропали котировки').results[0].node).toMatchObject({ id: entry.id, kind: 'wiki' });
  expect(json('graph', 'open', entry.id, '--revision', first.page.revision).text).toBe(entry.summary);
  const target = entry.sources[0].id;
  expect(json('graph', 'links', target, '--type', 'summarizes').edges[0].target.id).toBe(entry.id);
  json(...submit({ ...entry, id: 'wiki:delivery', type: 'region', related: [entry.id], partial: true }));
  expect(json('graph', 'links', 'wiki:delivery', '--type', 'related_to').edges[0].target.id).toBe(entry.id);
  expect(json('graph', 'links', entry.id, '--type', 'summarizes').edges[0].target.id).toBe(target);
  rmSync(join(dir, '.wolf', 'cache'), { recursive: true, force: true });
  expect(json('wiki', 'sources', entry.id).sources[0]).toMatchObject({ startLine: 3, state: 'matching' });
  writeFileSync(join(dir, 'guide #1.md'), '# Updated');
  expect(json('wiki', 'open', entry.id).status).toBe('stale');
  expect(runCli(submit({ ...entry, baseRevision: first.page.revision }), dir).status).toBe(1);
  rmSync(join(dir, 'guide #1.md'));
  expect(json('wiki', 'sources', entry.id).sources[0].state).toBe('missing');
  expect(json('wiki', 'history', entry.id).revisions).toHaveLength(1);
});

it('keeps both accepted revisions when writers race and a loser retries', async () => {
  const entry = input();
  const { page } = json(...submit(entry));
  const edits = ['east', 'west'].map((author) => ({ ...entry, author, baseRevision: page.revision, summary: author }));
  const runs = await Promise.allSettled(
    edits.map((edit) =>
      promisify(execFile)(process.execPath, [cliPath, ...submit(edit, edit.author + '.json')], { cwd: dir })
    )
  );
  expect(runs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const loser = runs.findIndex((r) => r.status === 'rejected');
  expect(runs[loser]).toMatchObject({ reason: { stderr: expect.stringContaining('Wiki revision conflict') } });
  const current = json('wiki', 'open', entry.id).page;
  json(...submit({ ...edits[loser], baseRevision: current.revision, summary: 'Combined' }));
  expect(json('wiki', 'history', entry.id, '--limit', '2')).toMatchObject({
    nextOffset: 2,
    revisions: [{ summary: 'Combined' }, { revision: current.revision }],
  });
  expect(json('wiki', 'open', entry.id, '--revision', page.revision).page.summary).toBe(entry.summary);
  expect(runCli(['graph', 'open', entry.id, '--revision', page.revision], dir).status).toBe(1);
});

it('rejects unsupported claims and tracks a superseded memory source', () => {
  const entry = input();
  for (const sources of [
    [],
    [{ id: entry.id, revision: 'a'.repeat(64) }],
    [{ id: 'mem_missing', revision: 'a'.repeat(64) }],
  ]) {
    expect(runCli(submit({ ...entry, sources }), dir).status).toBe(1);
  }
  expect(json('wiki', 'status').pages).toBe(0);
  const add = (title: string) => {
    const result = runCli(
      ['add', '--type', 'decision', '--title', title, '--body', 'Policy', '--created-by', 'agent:test'],
      dir
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim().split(' ').at(-1)!;
  };
  const id = add('Copperneedle');
  const { revision } = json('graph', 'open', id).node;
  expect(json(...submit({ ...entry, sources: [{ id, revision }], conflicted: true })).status).toBe('conflicted');
  const next = add('Silverneedle');
  expect(runCli(['supersede', id, next], dir).status).toBe(0);
  expect(json('wiki', 'search', 'обрыв связи').results[0].status).toBe('stale');
});

it('accepts one parallel delivery and exposes a verified answer to a new CLI process', async () => {
  const entry = input();
  const { id, revision } = entry.sources[0];
  const create = {
    action: 'create',
    id: entry.id,
    type: entry.type,
    title: entry.title,
    summary: entry.summary,
    sources: [{ id, revision }],
    queries: entry.questions,
  };
  const payload = {
    author: entry.author,
    knowledge_delta: { contributions: [create, { action: 'gap', reason: 'Who handles exhausted retries?' }] },
  };
  writeFileSync(join(dir, 'delta.json'), JSON.stringify(payload));
  const args = ['wiki', 'apply', '--input', 'delta.json'];
  const replies = await Promise.all(
    [1, 2].map(() => promisify(execFile)(process.execPath, [cliPath, ...args], { cwd: dir }))
  );
  expect(replies.map((r) => JSON.parse(r.stdout).results[0].status).sort()).toEqual(['applied', 'duplicate']);
  expect(json('wiki', 'status')).toEqual({ pages: 1, revisions: 1 });
  expect(json('wiki', 'pending').proposals).toHaveLength(1);
  const match = json('wiki', 'search', entry.questions[0]).results[0];
  const cite = json('wiki', 'sources', match.id).sources[0];
  expect(json('graph', 'open', cite.id, '--revision', cite.revision).text).toContain('transport failure');
});

it('names the live successor when confirming an archived memory source', () => {
  const created = (title: string, body: string) =>
    runCli(
      ['add', '--type', 'lesson', '--title', title, '--body', body, '--created-by', 'agent:writer'],
      dir
    ).stdout.match(/mem_[a-z0-9_]+/)?.[0];
  const old = created('Old rule', 'Retry twice.');
  const successor = created('New rule', 'Retry with backoff.');
  expect(runCli(['supersede', old!, successor!], dir).status).toBe(0);
  const { revision } = json('graph', 'open', old!).node;
  writeFileSync(
    join(dir, 'confirm.json'),
    JSON.stringify({ query: 'old rule', id: old, revision, author: 'agent:writer', reason: 'Try an archived source' })
  );
  const res = runCli(['wiki', 'confirm', '--input', 'confirm.json'], dir);
  expect(res.status).not.toBe(0);
  expect(res.stderr).toContain(`use its successor ${successor}`);
});
