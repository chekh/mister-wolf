#!/usr/bin/env node
// NFR-02 fixture: a deterministic tmp project with N tool cards (default 100).
// Usage: node tests/perf/seed-perf-project.mjs --cli <cli.js> --project <dir> --cards 100

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MODEL = 'zai-coding-plan/glm-5.3';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${key}`);
    out[key.slice(2)] = value;
    i++;
  }
  return out;
}

function runCli(cli, args, cwd, env) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env,
  });
  if (result.error) throw new Error(`CLI ${args[0]} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `CLI ${args.join(' ')} exited with ${result.status}: ${(result.stderr || result.stdout || '').trim()}`
    );
  }
  return result;
}

function toolCard(index, scriptPath, scriptContent) {
  const num = String(index).padStart(3, '0');
  const name = `tool-${num}`;
  const id = `mem_perf_tool_${num}`;
  const fileSha = createHash('sha256').update(scriptContent).digest('hex');
  // Same digest formula as ToolLibrarian.sourceVersion (sorted relative paths).
  const digest = createHash('sha256')
    .update(scriptPath)
    .update('\0')
    .update(fileSha)
    .update('\0')
    .digest('hex');
  const q = (value) => JSON.stringify(value);
  const frontmatter = [
    '---',
    `id: ${id}`,
    'type: tool',
    `title: ${q(`Tool: ${name}`)}`,
    'status: active',
    'review_state: accepted',
    'confidence: medium',
    'importance: 0.5',
    "created_at: '2026-12-15T00:00:00.000Z'",
    "updated_at: '2026-12-15T00:00:00.000Z'",
    'created_by: user:perf',
    'schema_version: 1',
    'source:',
    '  kind: manual',
    'related:',
    '  files:',
    `    - ${scriptPath}`,
    '  docs: []',
    '  decisions: []',
    'tags:',
    '  - perf',
    `  - ${name}`,
    `  - tag-${num}`,
    'superseded_by: null',
    'memory_class: working',
    'truth_role: accepted_knowledge',
    'lifetime: long_term',
    `name: ${name}`,
    `script_path: ${scriptPath}`,
    `source_digest: sha256:${digest}`,
    'language: python',
    'usage_count: 0',
    `contract_input: ${q(`input contract for ${name}`)}`,
    `contract_output: ${q(`parse report for ${name}`)}`,
    'contract_environment: python3',
    '---',
    '',
    '',
  ].join('\n');
  return { id, name, markdown: frontmatter };
}

const args = parseArgs(process.argv.slice(2));
if (!args.cli || !args.project) {
  console.error('Usage: node tests/perf/seed-perf-project.mjs --cli <cli.js> --project <dir> [--cards 100]');
  process.exit(1);
}
const cards = args.cards === undefined ? 100 : Number(args.cards);
if (!Number.isInteger(cards) || cards < 1) {
  console.error(`Invalid --cards value: ${args.cards}`);
  process.exit(1);
}
const cli = resolve(process.cwd(), args.cli);
const project = resolve(process.cwd(), args.project);
if (!existsSync(cli)) {
  console.error(`CLI not found: ${cli}`);
  process.exit(1);
}
if (existsSync(join(project, '.wolf'))) {
  console.error(`Project already initialized: ${project}`);
  process.exit(1);
}

mkdirSync(project, { recursive: true });
const packageJson = join(project, 'package.json');
if (!existsSync(packageJson)) writeFileSync(packageJson, '{ "name": "wolf-perf" }\n');

const { npm_command: _npxGuard, ...baseEnv } = process.env;
const env = { ...baseEnv, XDG_CONFIG_HOME: join(project, '.wolf-perf-xdg') };

runCli(cli, ['init', '--model', MODEL], project, env);

const toolsDir = join(project, '.wolf', 'memory', 'shared', 'tools');
const scriptsDir = join(project, 'tools');
mkdirSync(toolsDir, { recursive: true });
mkdirSync(scriptsDir, { recursive: true });

for (let i = 1; i <= cards; i++) {
  const num = String(i).padStart(3, '0');
  const scriptPath = `tools/tool-${num}.py`;
  const scriptContent = `print("tool-${num}")\n`;
  writeFileSync(join(project, scriptPath), scriptContent);
  const card = toolCard(i, scriptPath, scriptContent);
  writeFileSync(join(toolsDir, `${card.id}.md`), card.markdown);
}

runCli(cli, ['rebuild-index'], project, env);
console.log(JSON.stringify({ project, cli, cards, tool037: `mem_perf_tool_037` }));
