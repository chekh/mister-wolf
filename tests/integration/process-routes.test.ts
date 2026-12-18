import { createHash } from 'node:crypto';
import { it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCliContainer } from '../../src/bootstrap/container.js';
import { addMemoryObject } from '../../src/app/use-cases/add-memory-object.js';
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
  run(['brief']);
  run(['learn', 'ack']);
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
  const status = JSON.parse(run(['steward', 'status']));
  expect(status.signals).toBe(5);
  expect(status.availableSignals).toBe(0);
  expect(status.queueReady).toBe(false);
}, 30000);

it('F01: cycles through queues of 5, 6, 12 and 50 reviewed signals without repeating earlier batches', async () => {
  for (const total of [5, 6, 12, 50]) {
    const { root, run } = fixture();
    run(['brief']);
    run(['learn', 'ack']);
    const deps = createCliContainer(root);
    const addDeps = {
      store: deps.store,
      log: deps.log,
      clock: deps.clock,
      idGen: deps.idGen,
      index: deps.index,
      declarations: deps.declarations,
      lock: deps.lock,
      fs: deps.fs,
      baseDir: root,
    };
    for (let i = 1; i <= total; i++)
      await addMemoryObject(addDeps, {
        type: 'lesson',
        title: `queue-${total}-${i}`,
        body: `signal ${total}-${i}`,
        createdBy: 'user:test',
      });
    const stew = (input: unknown) => deps.wiki.run({ action: 'steward', input });
    const seen: string[] = [];
    const batchSizes: number[] = [];
    for (let cycle = 0; cycle < 20; cycle++) {
      const packet = (await stew({ action: 'run', trigger: 'queue', claim: true })) as {
        dispatch: boolean;
        items: { id: string }[];
        claim?: { token: string };
      };
      if (!packet.dispatch) break;
      const ids = packet.items.map((item) => item.id);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.length).toBeLessThanOrEqual(5);
      for (const id of ids) expect(seen).not.toContain(id);
      seen.push(...ids);
      batchSizes.push(ids.length);
      await stew({
        action: 'finish',
        token: packet.claim!.token,
        outcome: 'reviewed',
        evidence: `result-${total}-${cycle}`,
      });
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(batchSizes[0]).toBe(5);
    expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(total);
    const status = (await stew({ action: 'status' })) as {
      signals: number;
      availableSignals: number;
      queueReady: boolean;
    };
    expect(status.signals).toBe(total);
    expect(status.availableSignals).toBe(0);
    expect(status.queueReady).toBe(false);
    expect(JSON.parse(run(['steward', 'run', '--trigger', 'queue', '--claim']))).toMatchObject({
      dispatch: false,
      claim: { blocked: 'reviewed' },
    });
  }
}, 60000);

it('F02: a new negative Wiki feedback changes signal identity and makes it reviewable again', () => {
  const { root, run } = fixture();
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/f02.md'), '# F02 source\nEvidence.');
  const { id, revision } = JSON.parse(run(['graph', 'search', 'F02 source'])).results.find(
    (r: { node: { path?: string } }) => r.node.path === 'docs/f02.md'
  ).node;
  const page = {
    id: 'wiki:f02',
    type: 'topic',
    title: 'F02',
    summary: 'Feedback fixture.',
    author: 'agent:lead',
    sources: [{ id, revision }],
  };
  const { page: contributed } = JSON.parse(run(['wiki', 'contribute', '--input', '-'], page));
  const rev = contributed.revision;
  run(['wiki', 'feedback', '--input', '-'], { id: contributed.id, revision: rev, signal: 'outdated' });
  const first = JSON.parse(run(['steward', 'run', '--claim']));
  const feedback = first.items.find((item: { kind: string }) => item.kind === 'feedback');
  expect(feedback).toMatchObject({
    id: 'wiki:f02',
    revision: rev,
    kind: 'feedback',
    feedback: { incorrect: 0, outdated: 1, insufficient: 0, irrelevant: 0 },
  });
  run(['steward', 'finish', '--token', first.claim.token, '--outcome', 'reviewed', '--evidence', 'f02-1']);
  expect(JSON.parse(run(['steward', 'run', '--claim']))).toMatchObject({
    dispatch: false,
    claim: { blocked: 'reviewed' },
  });
  run(['wiki', 'feedback', '--input', '-'], { id: contributed.id, revision: rev, signal: 'incorrect' });
  const next = JSON.parse(run(['steward', 'run', '--claim']));
  expect(next.dispatch).toBe(true);
  expect(next.items.find((item: { kind: string }) => item.kind === 'feedback')).toMatchObject({
    feedback: { incorrect: 1, outdated: 1, insufficient: 0, irrelevant: 0 },
  });
  run(['steward', 'finish', '--token', next.claim.token, '--outcome', 'reviewed', '--evidence', 'f02-2']);
  expect(JSON.parse(run(['steward', 'run', '--claim']))).toMatchObject({
    dispatch: false,
    claim: { blocked: 'reviewed' },
  });
}, 30000);

it('F03: checkpoint state includes handoff, diff shows ownership and checkpoints stay out of changes', async () => {
  const { root, run } = fixture();
  const thread = run(['thread', 'add', '--title', 'F03', '--goal', 'handoff diff']).match(/mem_[a-z0-9_-]+/)![0];
  const snap0 = JSON.parse(run(['session', 'snapshot', thread]));
  expect(snap0.handoff).toMatchObject({ head: null, action: null, owner: null, pending: false });
  const snapshotPayload = {
    revision: 'rev-1',
    workspace: 'clean',
    next: 'check',
    goal: 'handoff diff',
    acceptance: 'ok',
    progress: 'started',
    evidence: 'fixture',
    limits: 'readonly',
    restore: 'git',
    remaining: 'accept',
    decisions: 'none',
    budget: '1h',
  };
  const p1 = JSON.parse(
    run(['handoff', 'prepare', '--input', '-'], {
      thread,
      from: 'old',
      previous: null,
      snapshot: snapshotPayload,
    })
  );
  const a1 = JSON.parse(
    run(['handoff', 'accept', '--input', '-'], {
      thread,
      previous: p1.head,
      owner: 'new',
      revision: 'rev-1',
      workspace: 'clean',
      next: 'check',
      restored: true,
    })
  );
  const deps = createCliContainer(root);
  const diff1 = await diffThread(deps, thread, snap0.id);
  expect(diff1.handoff).toMatchObject({
    before: { head: null, action: null, owner: null, pending: false },
    after: { head: a1.head, action: 'accept', owner: 'new', pending: false },
    changed: true,
  });
  expect(diff1.added).toEqual(expect.arrayContaining([p1.head, a1.head]));
  expect(diff1.added).not.toContain(snap0.id);
  const cliDiff = run(['diff', thread, '--since', snap0.id]);
  expect(cliDiff).toContain('Handoff:');
  expect(cliDiff).toContain('owner: none -> new');
  expect(cliDiff).toContain('status: none -> accept');
  const snap1 = JSON.parse(run(['session', 'snapshot', thread]));
  expect(snap1.id).not.toBe(snap0.id);
  expect(snap1.handoff).toMatchObject({ head: a1.head, action: 'accept', owner: 'new', pending: false });
  const steady = await diffThread(deps, thread, snap1.id);
  expect(steady).toMatchObject({ added: [], removed: [], handoff: { changed: false } });
  const p2 = JSON.parse(
    run(['handoff', 'prepare', '--input', '-'], {
      thread,
      from: 'new',
      previous: a1.head,
      snapshot: { ...snapshotPayload, progress: 'second transfer' },
    })
  );
  const a2 = JSON.parse(
    run(['handoff', 'accept', '--input', '-'], {
      thread,
      previous: p2.head,
      owner: 'second',
      revision: 'rev-1',
      workspace: 'clean',
      next: 'check',
      restored: true,
    })
  );
  const diff2 = await diffThread(deps, thread, snap1.id);
  expect(diff2.handoff.before).toMatchObject({ owner: 'new', action: 'accept' });
  expect(diff2.handoff.after).toMatchObject({ head: a2.head, owner: 'second', action: 'accept' });
  expect(diff2.added).toEqual(expect.arrayContaining([p2.head, a2.head]));
  expect(diff2.added).not.toContain(snap1.id);
  const snap2 = JSON.parse(run(['session', 'snapshot', thread]));
  expect(snap2.id).not.toBe(snap1.id);
  expect(snap2.handoff).toMatchObject({ head: a2.head, owner: 'second', action: 'accept' });
  expect(await diffThread(deps, thread, snap2.id)).toMatchObject({
    added: [],
    removed: [],
    handoff: { changed: false },
  });
}, 30000);

it('F04: a Wiki document source excluded from the indexed scope is out_of_scope and the page stays stale', () => {
  const { root, run } = fixture();
  mkdirSync(join(root, 'hub/docs'), { recursive: true });
  writeFileSync(join(root, 'hub/docs/f04.md'), '# F04Unique\n\nScoped document.');
  writeFileSync(join(root, '.gitignore'), 'hub/\n');
  writeFileSync(join(root, '.wolf/knowledge-projects.json'), '["hub"]');
  const { id, revision } = JSON.parse(run(['graph', 'search', 'F04Unique'])).results.find(
    (r: { node: { path?: string } }) => r.node.path === 'hub/docs/f04.md'
  ).node;
  JSON.parse(
    run(['wiki', 'contribute', '--input', '-'], {
      id: 'wiki:f04',
      type: 'topic',
      title: 'F04 page',
      summary: 'Scoped document summary.',
      author: 'agent:lead',
      sources: [{ id, revision }],
    })
  );
  expect(JSON.parse(run(['wiki', 'open', 'wiki:f04'])).sources[0].state).toBe('matching');
  rmSync(join(root, '.wolf/knowledge-projects.json'));
  const opened = JSON.parse(run(['wiki', 'open', 'wiki:f04']));
  expect(opened.status).toBe('stale');
  expect(opened.sources[0].state).toBe('out_of_scope');
  const sources = JSON.parse(run(['wiki', 'sources', 'wiki:f04']));
  expect(sources.status).toBe('stale');
  expect(sources.sources[0].state).toBe('out_of_scope');
  expect(JSON.parse(run(['wiki', 'search', 'F04 page'])).results[0].status).toBe('stale');
  expect(JSON.parse(run(['wiki', 'status'])).pages).toBe(1);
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

it('resolves cross-language tool evidence, detects checkout drift and expires old bindings', async () => {
  const { root, run } = fixture();
  const script = join(root, 'order.py');
  writeFileSync(script, 'print(1)');
  const register = [
    'tool',
    'register',
    'order.py',
    '--name',
    'replay-order',
    '--language',
    'python',
    '--tags',
    'order',
  ];
  const id = run([
    ...register,
    '--notes',
    'Replay event order and detect lost rows.',
    '--contract-out',
    'Applied rows',
  ]).match(/mem_[a-z0-9_-]+/)![0];
  const { revision } = JSON.parse(run(['graph', 'open', id])).node;
  const query = 'почему пропущен хвост';
  const phrase = 'проверка очередности';
  const find = (text: string, ...options: string[]) => run(['tool', 'find', text, ...options]);
  const brief = (text: string) => run(['brief', '--topic', text]).split('## Work route').at(-1)!;
  const context = () => JSON.parse(run(['wiki', 'context', query])).results.find((r: { id: string }) => r.id === id);
  expect(find(query)).not.toContain(id);
  run(['wiki', 'confirm', '--input', '-'], {
    query,
    id,
    revision,
    author: 'agent:lead',
    reason: 'The sequence reproduces the reported skipped rows.',
  });
  expect(find('ПОЧЕМУ   пропущен хвост?!')).toContain(id);
  expect(brief(query)).toContain('replay-order');
  expect(brief(query)).toContain('Applied rows');
  expect(find(query, '--tag', 'unrelated')).not.toContain(id);
  expect(find(query, '--status', 'deprecated')).not.toContain(id);
  expect(find(id)).toContain(id);
  expect(find(id.slice(0, -6) + '0000000')).not.toContain(id);
  expect(find('mem_00000000_eeeeee')).not.toContain(id);
  run(['wiki', 'contribute', '--input', '-'], {
    id: 'wiki:order',
    type: 'fragment',
    title: 'Replay',
    summary: 'How to tell loss from overlap',
    author: 'agent:lead',
    questions: [phrase],
    sources: [{ id, revision }],
  });
  expect(find(phrase)).toContain(id);
  expect(brief(phrase)).toContain('citation');
  expect(brief('проверка выделения памяти')).not.toContain(id);
  expect(context()).toMatchObject({ via: 'confirmed', source_changed: false });
  expect(JSON.parse(run(['get', id])).usage_count).toBe(0);
  writeFileSync(script, 'print(2)');
  expect(brief(query)).toContain('source_changed');
  expect(find(phrase)).toContain('source_changed');
  expect(JSON.parse(run(['wiki', 'open', 'wiki:order'])).sources[0]).toMatchObject({
    state: 'matching',
    source_changed: true,
  });
  expect(context().source_changed).toBe(true);
  await expect(
    createCliContainer(root).wiki.run({
      action: 'confirm',
      input: { id, revision, query: 'другая формулировка', author: 'agent:lead', reason: 'File drift' },
    })
  ).rejects.toThrow('Tool source changed');
  run([...register, '--update', 'replay-order']);
  expect(JSON.parse(run(['wiki', 'sources', 'wiki:order'])).sources[0]).toMatchObject({
    state: 'changed',
    source_changed: false,
  });
  expect(find(query)).not.toContain(id);
  expect(find(phrase)).not.toContain(id);
  expect(find(id)).toContain('replay-order');
}, 60000);

it('counts one use across handoff retries and keeps unkeyed calls compatible', () => {
  const { root, run } = fixture();
  writeFileSync(join(root, 'once.py'), 'print(1)');
  const id = run(['tool', 'register', 'once.py', '--name', 'count-once', '--language', 'python']).match(
    /mem_[a-z0-9_-]+/
  )![0];
  const revision = () => JSON.parse(run(['graph', 'open', id])).node.revision;
  const before = revision();
  for (const ref of ['count-once', id])
    expect(run(['tool', 'use', ref, '--run-id', 'task-34-1'])).toContain('usage_count: 1');
  expect(run(['tool', 'use', id, '--run-id', 'task-34-2'])).toContain('usage_count: 2');
  expect(run(['tool', 'use', id])).toContain('usage_count: 3');
  expect(run(['get', id])).not.toContain('task-34-1');
  expect(revision()).toBe(before);
}, 30000);

it('protects the shared card when a linked checkout has private files or a different resource', () => {
  const { root, run } = fixture();
  const linked = mkdtempSync(join(tmpdir(), 'wolf-routes-linked-'));
  dirs.push(linked);
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  };
  git('init', '-q');
  writeFileSync(join(root, 'shared.py'), 'print(1)');
  writeFileSync(join(root, 'input.txt'), 'OK');
  git('add', 'shared.py', 'input.txt');
  git('commit', '-qm', 'Fixture');
  git('worktree', 'add', '--detach', linked);
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('dist/bootstrap/cli.js'), ...args], {
      cwd: linked,
      encoding: 'utf8',
      env: { ...process.env, WOLF_SANDBOX: root },
    });
  const register = [
    'tool',
    'register',
    'shared.py',
    '--name',
    'shared-example',
    '--language',
    'python',
    '--resource',
    'input.txt',
  ];
  writeFileSync(join(linked, 'input.txt'), 'private');
  expect(invoke(...register).stderr).toContain('register after integration');
  expect(run(['tool', 'list'])).not.toContain('shared-example');
  writeFileSync(join(linked, 'input.txt'), 'OK');
  const ok = invoke(...register);
  expect(ok.status, ok.stderr).toBe(0);
  expect(run(['tool', 'find', 'shared-example'])).toContain('shared-example');
  writeFileSync(join(linked, 'shared.py'), 'print(2)');
  expect(invoke(...register, '--update', 'shared-example').stderr).toContain('register after integration');
  expect(run(['tool', 'find', 'shared-example'])).not.toContain('source_changed');
  expect(invoke('tool', 'find', 'shared-example').stdout).toContain('source_changed');
}, 30000);

it('respects delivery scope for tool names, purposes and citing pages in brief and call', async () => {
  const { root, run } = fixture();
  writeFileSync(join(root, 'local.py'), 'print(1)');
  const {
    object: { id },
  } = await addMemoryObject(
    { ...createCliContainer(root), baseDir: root, defaultScope: 'worktree:other' },
    {
      type: 'tool',
      title: 'Tool: local-only',
      body: 'Confidential temporary result',
      createdBy: 'agent:lead',
      extra: { name: 'local-only', language: 'python', script_path: 'local.py' },
    }
  );
  const { revision } = JSON.parse(run(['graph', 'open', id])).node;
  run(['wiki', 'contribute', '--input', '-'], {
    id: 'wiki:local-example',
    type: 'fragment',
    title: 'local-only',
    summary: 'How to find a local result',
    author: 'agent:lead',
    sources: [{ id, revision }],
  });
  expect(run(['tool', 'find', 'local-only'])).toContain(id);
  const call = spawnSync(process.execPath, [resolve('dist/bootstrap/cli.js'), 'call', '--for', 'local-only'], {
    cwd: root,
    env: { ...process.env, WOLF_SANDBOX: root },
    encoding: 'utf8',
  });
  expect(call.status, call.stderr).toBe(0);
  for (const result of [run(['brief', '--topic', 'local-only']), call.stderr]) {
    const route = result.split('## Work route').at(-1)!;
    expect(route).toContain('Tool candidates');
    expect(route).not.toContain(id);
    expect(route).not.toContain('Confidential temporary result');
    expect(route).not.toContain('wiki:local-example');
  }
}, 30000);
