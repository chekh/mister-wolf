import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

const projects: string[] = [];
beforeAll(ensureBuilt);
afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = tmpProject();
  projects.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function wolf(dir: string, ...args: string[]): string {
  const result = runCli(args, dir);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

it('indexes a new document without registration and traverses both native and document links', () => {
  const dir = project();
  mkdirSync(join(dir, 'engineering'));
  writeFileSync(
    join(dir, 'engineering', 'contract.md'),
    '# Contract\n\n## Quartz envelope\n\nA unique quartz payload.\n'
  );
  writeFileSync(
    join(dir, 'overview.md'),
    '# Design\n\nRead [the contract][contract].\n\n[contract]: engineering/contract.md#quartz-envelope\n'
  );

  const decision = wolf(
    dir,
    'add',
    '--type',
    'decision',
    '--title',
    'Adopt quartz',
    '--body',
    'See [the exact contract](engineering/contract.md#quartz-envelope).',
    '--created-by',
    'agent:test'
  )
    .trim()
    .split(' ')
    .at(-1)!;
  writeFileSync(join(dir, 'decision.md'), `# Adoption\n\nRead [the accepted decision](memory:${decision}).\n`);
  const previous = wolf(
    dir,
    'add',
    '--type',
    'decision',
    '--title',
    'Obsolete quartz',
    '--body',
    'Earlier approach.',
    '--created-by',
    'agent:test'
  )
    .trim()
    .split(' ')
    .at(-1)!;
  wolf(dir, 'supersede', previous, decision);

  const id = 'doc:engineering/contract.md#quartz-envelope';
  const hit = JSON.parse(wolf(dir, 'graph', 'search', 'quartz payload')).results.find(
    (result: { node: { id: string } }) => result.node.id === id
  );
  expect(hit?.node).toMatchObject({ kind: 'section', startLine: 3 });
  const result = JSON.parse(wolf(dir, 'graph', 'open', id, '--revision', hit.node.revision));
  expect(result.text).toContain('A unique quartz payload.');
  expect(JSON.parse(wolf(dir, 'graph', 'links', id)).edges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'links_to', target: expect.objectContaining({ id: decision }), resolved: true }),
      expect.objectContaining({
        type: 'links_to',
        target: expect.objectContaining({ id: 'doc:overview.md#design' }),
        resolved: true,
      }),
    ])
  );
  expect(JSON.parse(wolf(dir, 'graph', 'links', decision)).edges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'links_to', target: expect.objectContaining({ id }) }),
      expect.objectContaining({
        type: 'superseded_by',
        target: expect.objectContaining({ id: previous, status: 'superseded' }),
      }),
    ])
  );

  const firstPage = JSON.parse(wolf(dir, 'graph', 'links', id, '--limit', '1'));
  const nextPage = JSON.parse(
    wolf(dir, 'graph', 'links', id, '--limit', '1', '--offset', String(firstPage.nextOffset))
  );
  expect(firstPage.edges[0]).not.toEqual(nextPage.edges[0]);
  expect(JSON.parse(wolf(dir, 'graph', 'links', 'doc:decision.md#adoption')).edges).toContainEqual(
    expect.objectContaining({ to: decision, type: 'links_to', resolved: true })
  );
  expect(wolf(dir, 'brief', '--topic', 'quartz payload')).toContain(id);
  expect(wolf(dir, 'brief', '--topic', 'quartz payload')).not.toContain('Obsolete quartz');
  writeFileSync(
    join(dir, 'engineering', 'contract.md'),
    '# Contract\n\n## Quartz envelope\n\nA changed quartz payload.\n'
  );
  const stale = runCli(['graph', 'open', id, '--revision', hit.node.revision], dir);
  expect(stale.status).not.toBe(0);
  expect(stale.stderr).toContain('Knowledge source changed');
  rmSync(join(dir, 'engineering', 'contract.md'));
  expect(JSON.parse(wolf(dir, 'graph', 'links', decision)).edges).toContainEqual(
    expect.objectContaining({ to: id, resolved: false, target: null })
  );
});

it('indexes a linked worktree independently, including uncommitted changes', () => {
  const main = project();
  const linked = project();
  rmSync(linked, { recursive: true });
  git(main, 'init', '-b', 'main');
  writeFileSync(join(main, 'spec.md'), '# Mapping\n\nBaseline material.\n');
  git(main, 'add', '.');
  git(main, '-c', 'user.name=Wolf', '-c', 'user.email=wolf@example.test', 'commit', '-m', 'Initial docs');
  git(main, 'worktree', 'add', '-b', 'experiment', linked);
  writeFileSync(join(linked, 'spec.md'), '# Mapping\n\nWorktreeonly material.\n');
  wolf(main, 'scan');
  const primary = JSON.parse(wolf(main, 'graph', 'open', 'doc:spec.md#mapping'));
  const experiment = JSON.parse(wolf(linked, 'graph', 'open', 'doc:spec.md#mapping'));
  expect(primary.text).toContain('Baseline material');
  expect(experiment.text).toContain('Worktreeonly material');
  expect(primary.node.revision).not.toBe(experiment.node.revision);
  expect(JSON.parse(wolf(main, 'graph', 'search', 'Worktreeonly')).results).toEqual([]);
  expect(JSON.parse(wolf(linked, 'graph', 'search', 'Worktreeonly')).results).toHaveLength(1);
});

it('detects new documents and oversized documents edited into range after warming the inventory', () => {
  const dir = project();
  const large = join(dir, 'large.md');
  writeFileSync(large, '# Large file\n' + 'x'.repeat(1024 * 1024));
  expect(JSON.parse(wolf(dir, 'graph', 'search', 'quasar')).results).toEqual([]);

  writeFileSync(large, '# Quasar\nA shortened document.\n');
  expect(JSON.parse(wolf(dir, 'graph', 'search', 'quasar')).results[0].node.id).toBe('doc:large.md#quasar');

  writeFileSync(join(dir, 'new.md'), '# Pulsar\nA newly discovered document.\n');
  expect(JSON.parse(wolf(dir, 'graph', 'search', 'pulsar')).results[0].node.id).toBe('doc:new.md#pulsar');
});

it('ignores symbolic directory cycles and out-of-project source links', () => {
  const dir = project();
  const other = project();
  writeFileSync(join(other, 'secret.md'), '# Secretword\n');
  symlinkSync(other, join(dir, 'external'), 'dir');
  symlinkSync(dir, join(dir, 'cycle'), 'dir');
  writeFileSync(join(dir, 'links.md'), '# Links\n\n[External](external/secret.md).\n');
  writeFileSync(join(dir, '.env'), 'TOKEN=PrivateValue');
  expect(runCli(['graph', 'open', 'doc:.env'], dir).status).not.toBe(0);
  expect(JSON.parse(wolf(dir, 'graph', 'search', 'secretword')).results).toEqual([]);
  expect(JSON.parse(wolf(dir, 'graph', 'links', 'doc:links.md#links')).edges).toContainEqual(
    expect.objectContaining({ to: 'doc:external/secret.md', resolved: false })
  );
});
