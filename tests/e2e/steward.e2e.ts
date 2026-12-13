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
