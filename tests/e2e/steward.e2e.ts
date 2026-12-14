import { join } from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';
import { beforeAll, beforeEach, afterEach, expect, it } from 'vitest';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

let dir: string;
beforeAll(ensureBuilt);
beforeEach(() => {
  dir = tmpProject();
  writeFileSync(join(dir, 'policy.md'), '# Recovery\n\nRetry transport errors.');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function json(...args: string[]) {
  const result = runCli(args, dir);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
function input(cmd: string, value: unknown) {
  writeFileSync(join(dir, 'input.json'), JSON.stringify(value));
  return [...cmd.split(' '), '--input', 'input.json'];
}
const author = 'agent:lead';
const reason = 'Checked against current policy';
it('routes a proposal through review, undo and fresh evidence checks', () => {
  const { id, revision } = json('graph', 'search', 'transport').results[0].node;
  const page = {
    id: 'wiki:retry',
    type: 'topic',
    author,
    title: 'Retries',
    summary: 'Check transport.',
    sources: [{ id, revision }],
  };
  const baseRevision = json(...input('wiki contribute', page)).page.revision;
  const contribution = { action: 'correct', id: page.id, baseRevision, reason, sources: page.sources };
  const { key } = json(...input('wiki apply', { author, knowledge_delta: { contributions: [contribution] } }))
    .results[0];
  expect(json('steward', 'run', '--trigger', 'queue').dispatch).toBe(false);
  const packet = json('steward', 'run', '--tokens', '512');
  expect(packet.items[0]).toMatchObject({ key, priority: 'P2' });
  expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(512);
  expect(json('steward', 'status').pending).toBe(1);
  const edit = { ...page, baseRevision, summary: 'Retry transport errors.', aliases: ['restart'] };
  const { seq } = json(...input('steward review', { author, reason, key, page: edit }));
  expect(json('wiki', 'pending').proposals).toEqual([]);
  expect(json('wiki', 'search', 'restart').results).toHaveLength(1);
  json(...input('steward review', { author, reason, undo: seq }));
  expect(json('steward', 'history').events[0].undo).toBe(seq);
  expect(json('wiki', 'pending').proposals[0].key).toBe(key);
  const restored = json('wiki', 'open', page.id).page;
  expect(restored.summary).toBe(page.summary);
  writeFileSync(join(dir, 'policy.md'), '# Changed policy');
  expect(json('steward', 'worklist').items[0].priority).toBe('P1');
  expect(
    runCli(input('steward review', { author, reason, page: { ...edit, baseRevision: restored.revision } }), dir).status
  ).not.toBe(0);
  expect(json('steward', 'history').events).toHaveLength(2);
}, 60000);

it('resolves a stale proposal by key-only review when the page head moved on', () => {
  const { id, revision } = json('graph', 'search', 'transport').results[0].node;
  const page = {
    id: 'wiki:stale',
    type: 'topic',
    author,
    title: 'Stale proposal',
    summary: 'Original summary.',
    sources: [{ id, revision }],
  };
  const baseRevision = json(...input('wiki contribute', page)).page.revision;
  const contribution = { action: 'correct', id: page.id, baseRevision, reason, sources: page.sources };
  const { key } = json(...input('wiki apply', { author, knowledge_delta: { contributions: [contribution] } }))
    .results[0];
  // an independent edit moves the head while the proposal stays queued
  json(
    ...input('steward review', {
      author,
      reason: 'Independent edit moves the head',
      page: { ...page, baseRevision, summary: 'Head moved on.' },
    })
  );
  // a lead review marks the page reviewed
  expect(json('wiki', 'open', page.id).status).toBe('reviewed');
  // regression 3.14.1: the reviewed page must stay in adaptive output
  const adaptive = json('wiki', 'context', 'Head moved on');
  expect(adaptive.results[0]).toMatchObject({ id: 'wiki:stale', status: 'reviewed' });
  // a page review bound to the moved head is rejected with a directed error
  const stale = runCli(
    input('steward review', {
      author,
      reason,
      key,
      page: { ...page, baseRevision: json('wiki', 'open', page.id).page.revision },
    }),
    dir
  );
  expect(stale.status).not.toBe(0);
  expect(stale.stderr).toContain('proposal base is stale');
  // key-only review closes the stale proposal without touching page content
  json(...input('steward review', { author, reason: 'Duplicate of an accepted edit', key }));
  expect(json('wiki', 'pending').proposals).toEqual([]);
  expect(json('wiki', 'open', page.id).page.summary).toBe('Head moved on.');
}, 60000);

it('blocks recursion, keeps memory usable while disabled and leaves learning cursor untouched', () => {
  const env = { WOLF_STEWARD: 'off' };
  expect(runCli(['steward', 'run'], dir, env).status).not.toBe(0);
  expect(runCli(['steward', 'run'], dir, { WOLF_STEWARD_ACTIVE: '1' }).status).not.toBe(0);
  expect(runCli(['steward', 'run', '--seconds', '0'], dir).status).not.toBe(0);
  expect(
    runCli(
      ['add', '--type', 'lesson', '--title', 'Lesson', '--body', 'Keep evidence', '--created-by', author],
      dir,
      env
    ).status
  ).toBe(0);
  expect(json('steward', 'run', '--trigger', 'critical').dispatch).toBe(false);
  expect(json('steward', 'run').items[0].kind).toBe('lesson');
  expect(json('steward', 'status').signals).toBe(1);
}, 30000);

it('dismisses several signals in one command', () => {
  const ids = ['a', 'b'].map((tag) => {
    const res = runCli(
      ['add', '--type', 'lesson', '--title', `Batch ${tag}`, '--body', 'Evidence kept.', '--created-by', author],
      dir
    );
    expect(res.status).toBe(0);
    return res.stdout.match(/mem_[a-z0-9_]+/)?.[0];
  });
  const res = runCli(['learn', 'dismiss', ...ids], dir);
  expect(res.status).toBe(0);
  for (const id of ids) expect(res.stdout).toContain(`Signal dismissed: ${id}`);
});
