import { createHash } from 'node:crypto';
import { it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCliContainer } from '../../src/bootstrap/container.js';
import { diffThread } from '../../src/app/use-cases/diff-thread.js';
import { stewardAssignment } from '../../src/adapters/fs/steward-assignment.js';
import { reviewHint } from '../../src/app/use-cases/process-guidance.js';

const dirs: string[] = [];
afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wolf-routes-'));
  dirs.push(root);
  writeFileSync(join(root, 'README.md'), '# workflow test');
  const run = (args: string[], data?: unknown) => {
    const { npm_command: _, ...env } = process.env;
    const r = spawnSync(process.execPath, [resolve('dist/bootstrap/cli.js'), ...args], {
      cwd: root,
      env: { ...env, WOLF_SANDBOX: root, WOLF_STEWARD: 'on', WOLF_LEARNING_MODE: 'suggest' },
      encoding: 'utf8',
      input: JSON.stringify(data),
      timeout: 20000,
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };
  run(['init', '--yes', '--platform', 'claude']);
  return { root, run };
}

it('restores by thread, rejects stale observations, serializes competing receivers across CLI and MCP', async () => {
  const { root, run } = fixture();
  const thread = run(['thread', 'add', '--title', 'Carry', '--goal', 'resume']).match(/mem_[a-z0-9_]+/)![0];
  const snapshot = {
    revision: 'abc',
    workspace: 'clean',
    next: 'check',
    goal: 'resume',
    acceptance: 'ok',
    progress: 'started',
    evidence: 'fixture',
    limits: 'readonly',
    restore: 'git',
    remaining: 'tests',
    decisions: 'none',
    budget: '1h',
  };
  const { head } = JSON.parse(
    run(['handoff', 'prepare', '--input', '-'], { thread, from: 'old', previous: null, snapshot })
  );
  const deps = createCliContainer(root);
  const invoke = (input: unknown) => deps.wiki.run({ action: 'handoff', input });
  expect(await invoke({ action: 'show', thread })).toMatchObject({ head, snapshot });
  const accept = {
    action: 'accept',
    thread,
    previous: head,
    owner: 'new',
    revision: 'abc',
    workspace: 'clean',
    next: 'check',
    restored: true,
  };
  await expect(invoke({ ...accept, workspace: 'dirty' })).rejects.toThrow('NEEDS_CONTEXT');
  const results = await Promise.allSettled([invoke(accept), invoke({ ...accept, owner: 'second' })]);
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(JSON.parse(run(['handoff', 'show', thread])).latest.action).toBe('accept');
  await expect(diffThread(deps, thread, head)).rejects.toThrow('Invalid checkpoint');
  expect(JSON.parse(run(['process', 'audit'])).groups).toContainEqual(
    expect.objectContaining({ purpose: 'wolf:handoff:v1', count: 2 })
  );
}, 30000);

it('checks nested enrollment, local ignore changes and removal of enrollment', async () => {
  const { root, run } = fixture();
  mkdirSync(join(root, 'hub/docs'), { recursive: true });
  writeFileSync(join(root, 'hub/docs/a.md'), '# ExampleUnlikely');
  writeFileSync(join(root, '.gitignore'), 'hub/\n');
  const query = () =>
    JSON.parse(run(['graph', 'search', 'ExampleUnlikely'])).results.map((r: { node: { path: string } }) => r.node.path);
  const file = join(root, '.wolf/knowledge-projects.json');
  expect(query()).not.toContain('hub/docs/a.md');
  writeFileSync(file, '["hub"]');
  expect(query()).toContain('hub/docs/a.md');
  writeFileSync(join(root, 'hub/.gitignore'), 'docs/a.md\n');
  expect(query()).not.toContain('hub/docs/a.md');
  writeFileSync(join(root, 'hub/.gitignore'), 'other\n');
  expect(query()).toContain('hub/docs/a.md');
  rmSync(file);
  expect(query()).not.toContain('hub/docs/a.md');
}, 30000);

it('reserves a bounded batch, recovers a deferral and distinguishes review from acknowledgment', () => {
  const { run } = fixture();
  for (let i = 0; i < 5; i++) run(['add', '--type', 'lesson', '--title', 'lesson' + i, '--body', 'observation' + i]);
  expect(run(['brief', '--topic', 'lesson'])).toContain('wolf steward run --trigger queue --claim');
  const claim = () => JSON.parse(run(['steward', 'run', '--trigger', 'queue', '--claim']));
  const first = claim();
  expect(first.dispatch).toBe(true);
  expect(claim()).toMatchObject({ dispatch: false, claim: { blocked: 'active' } });
  const finish = (token: string, outcome: string) =>
    run(['steward', 'finish', '--token', token, '--outcome', outcome, '--evidence', 'test-fixture']);
  finish(first.claim.token, 'deferred');
  const second = claim();
  expect(second.dispatch).toBe(true);
  finish(second.claim.token, 'reviewed');
  expect(claim()).toMatchObject({ dispatch: false, claim: { blocked: 'reviewed' } });
  expect(JSON.parse(run(['steward', 'status'])).queueReady).toBe(true);
}, 30000);

it('recovers abandoned reservations without allowing a stale completion', async () => {
  const { root } = fixture();
  let t = 0;
  const a = stewardAssignment(root, createCliContainer(root).lock, () => t);
  const first = await a.claim('test', 1);
  t = 62000;
  const next = await a.claim('test', 1);
  expect(next.token).not.toEqual(first.token);
  await expect(a.finish(first.token!, 'reviewed', 'stale')).rejects.toThrow('replaced');
});
it('does not report failed status as an empty queue', async () => {
  expect(
    await reviewHint({
      run: async () => {
        throw Error('offline');
      },
    })
  ).toContain('unavailable');
});

it('delivers tool and Wiki references, detects changed sources and does not count lookup as use', () => {
  const { root, run } = fixture();
  writeFileSync(join(root, 'census.py'), 'print("fixture")\n');
  run([
    'tool',
    'register',
    'census.py',
    '--name',
    'census',
    '--language',
    'python',
    '--run-command',
    'python3 census.py',
    '--tags',
    'census',
  ]);
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/census.md'), '# census\nEvidence');
  const { id, revision } = JSON.parse(run(['graph', 'search', 'census'])).results.find(
    (r: { node: { path?: string } }) => r.node.path === 'docs/census.md'
  ).node;
  run(['wiki', 'contribute', '--input', '-'], {
    id: 'wiki:census',
    type: 'fragment',
    title: 'census',
    summary: 'census description',
    author: 'agent:lead',
    sources: [{ id, revision }],
  });
  const brief = () => run(['brief', '--topic', 'census']);
  const first = brief();
  expect(first).toContain('wiki:census@');
  expect(first).toMatch(/Tool candidates .*: mem_/);
  expect(JSON.parse(run(['process', 'audit'])).recordedLifetimeUsesForSelectedTools).toBe(0);
  writeFileSync(join(root, 'docs/census.md'), '# census\nNew evidence');
  expect(brief()).toMatch(/wiki:census@[a-f0-9]+ stale/);
}, 30000);

it('supplies a portable expert role and the required route without installing a plugin', () => {
  const { run } = fixture();
  const profile = JSON.parse(run(['process', 'profile', 'wolf-expert']));
  expect(profile.rightsGranted).toBe(false);
  expect(profile.skills.map((s: { name: string }) => s.name)).toContain('wolf-council');
  expect(run(['process', 'skill', 'using-skills', 'routes-intent.md'])).toContain('wolf-requirements');
}, 30000);

it('records a packet-only opinion over stdin with explicit reading limits and idempotent retry', () => {
  const { run } = fixture();
  const record = (data: unknown) => JSON.parse(run(['council', 'record', '--input', '-'], data).split('\n')[0]);
  const q = {
    schema_version: 1,
    record_kind: 'question',
    task_id: 'MH-IFACE-COUNCIL-01',
    payload: { decision_owner: 'user:owner', question: 'Which interface?' },
  };
  const first = record({ ...q, request_key: 'question-1' });
  const opinion = {
    schema_version: 1,
    record_kind: 'opinion',
    task_id: q.task_id,
    request_key: 'opinion-arch',
    question_id: first.memory_id,
    question_revision: createHash('sha256')
      .update(JSON.stringify({ payload: q.payload, record_kind: q.record_kind, schema_version: 1, task_id: q.task_id }))
      .digest('hex'),
    payload: {
      expert_id: 'architect',
      round: 1,
      claims: ['Keep the current interface'],
      confidence: 'medium',
      channel: 'packet-only',
      isolation_limits: ['Design was supplied as an excerpt'],
    },
  };
  const saved = record(opinion);
  expect(saved.created).toBe(true);
  expect(record(opinion)).toMatchObject({ created: false, memory_id: saved.memory_id });
}, 30000);

it('replays changed census inputs with the original tool identity and a single use receipt', () => {
  const { run, root } = fixture();
  const input = join(root, 'fixture.json');
  writeFileSync(input, JSON.stringify(['decision', 'note/history', 'tool']));
  const script = join(root, 'census.cjs');
  writeFileSync(script, "console.log(require('./fixture.json').length)\n");
  const execute = () => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' }).stdout.trim();
  expect(execute()).toBe('3');
  run([
    'tool',
    'register',
    'census.cjs',
    '--name',
    'census',
    '--language',
    'javascript',
    '--run-command',
    'node census.cjs',
  ]);
  const lookup = () => run(['brief', '--topic', 'census']).match(/Tool candidates .*: (mem_[a-z0-9_]+)/)![1];
  const id = lookup();
  writeFileSync(input, JSON.stringify(['decision', 'note/history', 'tool', 'lesson']));
  expect(lookup()).toBe(id);
  expect(execute()).toBe('4');
  run(['tool', 'use', id]);
  expect(JSON.parse(run(['process', 'audit'])).recordedLifetimeUsesForSelectedTools).toBe(1);
}, 30000);

it('reuses unchanged typed checkpoints and rejects an unrelated thread', async () => {
  const { run, root } = fixture();
  const make = (title: string) => run(['thread', 'add', '--title', title, '--goal', title]).match(/mem_[a-z0-9_]+/)![0];
  const a = make('First'),
    b = make('Second');
  const checkpoint = () => JSON.parse(run(['session', 'snapshot', a])).id;
  const id = checkpoint();
  expect(checkpoint()).toBe(id);
  const deps = createCliContainer(root);
  expect(await diffThread(deps, a, id)).toMatchObject({ added: [], removed: [] });
  await expect(diffThread(deps, b, id)).rejects.toThrow('Invalid checkpoint');
}, 30000);

it('separates reported evidence from delivery and keeps unknown application counts explicit', () => {
  const { run } = fixture();
  run([
    'add',
    '--type',
    'note',
    '--facet',
    'history',
    '--title',
    'Verified prior lookup',
    '--tags',
    'wolf:result:v1,wolf:evidence:read',
    '--body',
    'Read source A at revision abc for comparison',
  ]);
  expect(JSON.parse(run(['process', 'audit'])).observed).toEqual({
    read: 1,
    retrieved: null,
    delivered: null,
    applied: null,
    reused: null,
  });
}, 30000);

it('delivers topic-aware guidance through call, brief and recap without inventing relevance', () => {
  const { root, run } = fixture();
  writeFileSync(join(root, 'census.py'), 'print("fixture")\n');
  run([
    'tool',
    'register',
    'census.py',
    '--name',
    'census',
    '--language',
    'python',
    '--run-command',
    'python3 census.py',
    '--tags',
    'census',
  ]);
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/census.md'), '# census\nEvidence');
  const { id, revision } = JSON.parse(run(['graph', 'search', 'census'])).results.find(
    (r: { node: { path?: string } }) => r.node.path === 'docs/census.md'
  ).node;
  run(['wiki', 'contribute', '--input', '-'], {
    id: 'wiki:census',
    type: 'fragment',
    title: 'census',
    summary: 'census description',
    author: 'agent:lead',
    sources: [{ id, revision }],
  });
  const { npm_command: _, ...env } = process.env;
  const call = spawnSync(process.execPath, [resolve('dist/bootstrap/cli.js'), 'call', '--for', 'census'], {
    cwd: root,
    env: { ...env, WOLF_SANDBOX: root, WOLF_STEWARD: 'on', WOLF_LEARNING_MODE: 'suggest' },
    encoding: 'utf8',
    timeout: 20000,
  });
  expect(call.status, call.stderr).toBe(0);
  expect(call.stderr).toContain('wiki:census@');
  expect(call.stderr).toMatch(/Tool candidates .*mem_/);
  const plain = run(['call']);
  expect(plain).toContain('No active call injections.');
  const recap = run(['recap']);
  expect(recap).toContain('Steward:');
  expect(recap).toContain('queue');
}, 30000);

it('rejects malformed and incomplete typed checkpoints with an explicit diagnostic', async () => {
  const { root, run } = fixture();
  const thread = run(['thread', 'add', '--title', 'Broken checkpoint', '--goal', 'diagnose']).match(
    /mem_[a-z0-9_-]+/
  )![0];
  const checkpoint = run([
    'add',
    '--type',
    'note',
    '--facet',
    'history',
    '--title',
    'Incomplete typed checkpoint',
    '--tags',
    'wolf:checkpoint:v1',
    '--body',
    '{"thread":"' + thread + '","captured_state":{}}',
  ]).match(/mem_[a-z0-9_-]+/)![0];
  const deps = createCliContainer(root);
  await expect(diffThread(deps, thread, checkpoint)).rejects.toThrow('Invalid checkpoint state');
}, 30000);
