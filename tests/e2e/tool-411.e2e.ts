import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

let dirs: string[] = [];

beforeEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
});

beforeAll(() => {
  ensureBuilt();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function initProject(): string {
  const dir = tmpProject();
  dirs.push(dir);
  expect(runCli(['init', '--model', 'zai-coding-plan/glm-5.3'], dir).status).toBe(0);
  return dir;
}

function writeScript(dir: string, rel: string, content = 'print("ok")\n'): string {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
  return rel;
}

function registerTool(
  dir: string,
  rel: string,
  name: string,
  extra: string[] = []
): { id: string; stdout: string; stderr: string } {
  const r = runCli(['tool', 'register', rel, '--name', name, '--language', 'python', '--force', ...extra], dir);
  expect(r.status, r.stderr).toBe(0);
  return { id: r.stdout.match(/Registered tool \S+: (\S+)/)?.[1] ?? '', stdout: r.stdout, stderr: r.stderr };
}

describe('wolf tool 4.1.1 fixes', () => {
  it('natural language query and related resource path find the tool', () => {
    const dir = initProject();
    const resource = writeScript(dir, 'scripts/unique_extra_resource.py', 'print("resource")\n');
    const script = writeScript(dir, 'scripts/mt5_report.py', 'print("mt5")\n');
    registerTool(dir, script, 'mt5-report', [
      '--contract-out',
      'Разбор отчёта тестера MT5 и извлечение сделок',
      '--resource',
      resource,
    ]);

    const natural = runCli(['tool', 'find', 'чем можно разобрать отчёт тестера MT5 и извлечь сделки'], dir);
    expect(natural.status, natural.stderr).toBe(0);
    expect(natural.stdout).toContain('Tool: mt5-report');

    const byResource = runCli(['tool', 'find', 'уникальное имя unique_extra_resource.py'], dir);
    expect(byResource.status, byResource.stderr).toBe(0);
    expect(byResource.stdout).toContain('Tool: mt5-report');
  });

  it('add --type tool applies the same digest/secret/path checks as register', () => {
    const dir = initProject();
    writeScript(dir, 'scripts/add-tool.py', 'print("one")\n');
    const created = runCli(
      [
        'add',
        '--type',
        'tool',
        '--title',
        'skill: add-tool',
        '--set',
        'name=add-tool',
        '--set',
        'script_path=scripts/add-tool.py',
        '--set',
        'language=python',
        '--set',
        'run_command=python scripts/add-tool.py',
      ],
      dir
    );
    expect(created.status, created.stderr).toBe(0);
    expect(created.stdout).toContain('Created memory object:');
    const id = created.stdout.match(/Created memory object: (\S+)/)?.[1] ?? '';
    const card = JSON.parse(runCli(['get', id], dir).stdout) as { source_digest?: string; status: string };
    expect(card.status).toBe('active');
    expect(card.source_digest).toMatch(/^sha256:/);

    writeFileSync(join(dir, 'scripts/add-tool.py'), 'print("two")\n', 'utf-8');
    const drifted = runCli(['tool', 'find', 'add-tool'], dir);
    expect(drifted.status, drifted.stderr).toBe(0);
    expect(drifted.stdout).toContain('source_changed');

    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz';
    const rejected = runCli(
      [
        'add',
        '--type',
        'tool',
        '--title',
        'skill: secret',
        '--set',
        'name=secret-add',
        '--set',
        'script_path=scripts/add-tool.py',
        '--set',
        'language=python',
        '--set',
        `run_command=deploy --token=${secret}`,
      ],
      dir
    );
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('secret-like');
    expect(rejected.stderr).not.toContain(secret);

    const badPath = runCli(
      [
        'add',
        '--type',
        'tool',
        '--title',
        'skill: bad-path',
        '--set',
        'name=bad-path',
        '--set',
        'script_path=../outside.py',
        '--set',
        'language=python',
      ],
      dir
    );
    expect(badPath.status).toBe(1);
    expect(badPath.stderr).toContain('inside the project');

    const badDeprecate = runCli(['tool', 'deprecate', 'add-tool', '--reason', `token=${secret}`], dir);
    expect(badDeprecate.status).toBe(1);
    expect(badDeprecate.stderr).toContain('secret-like');
    expect(badDeprecate.stderr).not.toContain(secret);
    expect(runCli(['get', id], dir).stdout).toContain('"status": "active"');
  });

  it('expose protects a user-owned SKILL.md and deprecation is visible in the generated skill', () => {
    const dir = initProject();
    const script = writeScript(dir, 'scripts/check.py', 'print("check")\n');
    const { id } = registerTool(dir, script, 'check', ['--run-command', 'python scripts/check.py', '--cwd', '.']);
    const skillPath = join(dir, '.opencode', 'skills', 'check', 'SKILL.md');
    mkdirSync(dirname(skillPath), { recursive: true });
    const custom = '---\nname: check\n---\nMy hand-written skill.\n';
    writeFileSync(skillPath, custom, 'utf-8');
    const refused = runCli(['tool', 'expose', 'check'], dir);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('user-owned skill');
    expect(readFileSync(skillPath, 'utf-8')).toBe(custom);

    rmSync(skillPath);
    expect(runCli(['tool', 'expose', 'check'], dir).status).toBe(0);
    const active = readFileSync(skillPath, 'utf-8');
    expect(active).toContain(`generated from tool:${id}`);
    expect(active).toContain('- Run: `python scripts/check.py` (cwd: `.`)');
    expect(active).toContain('Reviews: check accumulated experience');
    expect(active).toContain('- Status: active');

    expect(runCli(['tool', 'deprecate', 'check', '--reason', 'replaced'], dir).status).toBe(0);
    const deprecated = readFileSync(skillPath, 'utf-8');
    expect(deprecated).toContain('> **Deprecated**: replaced.');
    const reexpose = runCli(['tool', 'expose', 'check'], dir);
    expect(reexpose.status).toBe(1);
    expect(reexpose.stderr).toContain('--allow-deprecated');
    expect(runCli(['tool', 'expose', 'check', '--allow-deprecated'], dir).status).toBe(0);
    expect(runCli(['tool', 'revive', 'check'], dir).status).toBe(0);
    expect(readFileSync(skillPath, 'utf-8')).not.toContain('**Deprecated**');
  });

  it('changing the entrypoint resets stale run_command with a warning; mem_* tool names resolve', () => {
    const dir = initProject();
    const a = writeScript(dir, 'scripts/a.py', 'print("a")\n');
    writeScript(dir, 'scripts/b.py', 'print("b")\n');
    const { id } = registerTool(dir, a, 'moved', ['--run-command', 'python scripts/a.py']);
    const upd = runCli(
      ['tool', 'register', 'scripts/b.py', '--name', 'moved', '--language', 'python', '--update', 'moved'],
      dir
    );
    expect(upd.status, upd.stderr).toBe(0);
    expect(upd.stderr).toContain('Run command cleared');
    const got = JSON.parse(runCli(['get', id], dir).stdout) as { run_command?: string; script_path: string };
    expect(got.script_path).toBe('scripts/b.py');
    expect(got.run_command).toBeUndefined();
    expect(runCli(['tool', 'find', 'moved'], dir).stdout).toContain('Run: (not set)');

    writeScript(dir, 'scripts/mem_check.py', 'print("mem")\n');
    registerTool(dir, 'scripts/mem_check.py', 'mem_check');
    expect(runCli(['tool', 'use', 'mem_check'], dir).status).toBe(0);
    expect(runCli(['tool', 'deprecate', 'mem_check', '--reason', 'test'], dir).status).toBe(0);
    expect(runCli(['tool', 'revive', 'mem_check'], dir).status).toBe(0);
    expect(runCli(['tool', 'expose', 'mem_check'], dir).status).toBe(0);
    expect(existsSync(join(dir, '.opencode', 'skills', 'mem_check', 'SKILL.md'))).toBe(true);
  });

  it('Wiki tool revision reacts to source/contract updates but not usage counters', () => {
    const dir = initProject();
    const script = writeScript(dir, 'scripts/wiki-tool.py', 'print("v1")\n');
    const { id } = registerTool(dir, script, 'wiki-tool', ['--contract-out', 'wikitoolword v1']);
    const openedCard = runCli(['graph', 'open', id], dir);
    const revision = (JSON.parse(openedCard.stdout) as { node: { revision: string } }).node.revision;
    const contribution = {
      id: 'wiki:wiki-tool-guide',
      type: 'topic',
      title: 'Wiki tool guide',
      summary: 'Guide',
      aliases: [],
      questions: [],
      author: 'agent:test',
      sources: [{ id, revision }],
    };
    writeFileSync(join(dir, 'wiki-tool.json'), JSON.stringify(contribution), 'utf-8');
    expect(runCli(['wiki', 'contribute', '--input', 'wiki-tool.json'], dir).status).toBe(0);

    expect(runCli(['tool', 'use', 'wiki-tool'], dir).status).toBe(0);
    const afterUse = JSON.parse(runCli(['wiki', 'open', 'wiki:wiki-tool-guide'], dir).stdout) as {
      sources: Array<{ state: string }>;
    };
    expect(afterUse.sources[0]?.state).toBe('matching');

    writeFileSync(join(dir, 'scripts/wiki-tool.py'), 'print("v2")\n', 'utf-8');
    expect(
      runCli(
        [
          'tool',
          'register',
          'scripts/wiki-tool.py',
          '--name',
          'wiki-tool',
          '--language',
          'python',
          '--update',
          'wiki-tool',
        ],
        dir
      ).status
    ).toBe(0);
    const afterSource = JSON.parse(runCli(['wiki', 'open', 'wiki:wiki-tool-guide'], dir).stdout) as {
      status: string;
      sources: Array<{ state: string }>;
    };
    expect(afterSource.sources[0]?.state).toBe('changed');
    expect(afterSource.status).toBe('stale');
  });

  it('aggregated tool counters are recorded and shown when analytics.collect is enabled', () => {
    const dir = initProject();
    const cfg = join(dir, '.wolf', 'config.yaml');
    writeFileSync(cfg, readFileSync(cfg, 'utf-8') + '\nanalytics:\n  collect: true\n', 'utf-8');
    const script = writeScript(dir, 'scripts/count.py', 'print("count")\n');
    const { id } = registerTool(dir, script, 'counter', ['--contract-out', 'countermarker']);
    expect(runCli(['tool', 'find', 'countermarker'], dir).status).toBe(0);
    expect(runCli(['tool', 'find', 'nomatchcounter'], dir).status).toBe(0);
    expect(runCli(['tool', 'use', 'counter'], dir).status).toBe(0);
    expect(
      runCli(['tool', 'register', script, '--name', 'counter', '--language', 'python', '--update', id], dir).status
    ).toBe(0);

    const telemetry = JSON.parse(runCli(['analytics', '--view', 'telemetry', '--json'], dir).stdout) as {
      tool_counters: Record<string, number>;
      tool_rates: { search_hit_rate_pct: number | null; reuse_rate_pct: number | null };
    };
    expect(telemetry.tool_counters).toMatchObject({
      tool_created: 1,
      tool_updated: 1,
      tool_reused: 1,
      tool_searches: 2,
      tool_search_hits: 1,
      tool_search_misses: 1,
    });
    expect(telemetry.tool_rates.search_hit_rate_pct).toBe(50);

    const stats = runCli(['tool', 'stats'], dir);
    expect(stats.status, stats.stderr).toBe(0);
    expect(stats.stdout).toContain('searches=2 hits=1 misses=1 reused=1 updated=1 created=1');
    expect(stats.stdout).toContain('search_hit_rate: 50.0%');
  });
});
