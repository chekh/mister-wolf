#!/usr/bin/env node
// Capture canonical retrieval outputs from the CURRENT build (dist/) into
// golden JSON files. Run BEFORE changing retrieval code:
//   npm run build && node scripts/capture-retrieval-goldens.mjs --out tests/goldens
// The synthetic fixture is persisted next to the goldens
// (tests/goldens/retrieval-fixture/) so the golden test can replay the exact
// same project state, including SQLite caches built by the capturing build.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the run hermetic: never register the temp fixture in the real user registry.
process.env.XDG_CONFIG_HOME ??= mkdtempSync(join(tmpdir(), 'wolf-golden-xdg-'));

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv[process.argv.indexOf('--out') + 1];
if (!outArg) throw Error('Usage: node scripts/capture-retrieval-goldens.mjs --out tests/goldens');
const outDir = resolve(repoRoot, outArg);

const { createCliContainer } = await import(join(repoRoot, 'dist/bootstrap/container.js'));
const { learningSignalRevision } = await import(join(repoRoot, 'dist/domain/learning-signals.js'));

const author = 'agent:golden';
const now = '2026-12-14T09:00:00.000Z';
const Q_MAIN = 'reconnect recovery backoff';
const Q_BILLING = 'Почему прервалась подписка?';
const Q_ONCALL = 'escalation runbook';

function memoryObject(overrides) {
  return {
    id: overrides.id,
    type: overrides.type,
    title: overrides.title,
    status: overrides.status ?? 'active',
    review_state: 'accepted',
    confidence: 'high',
    importance: 0.8,
    created_at: now,
    updated_at: now,
    created_by: 'user:golden',
    schema_version: 1,
    source: { kind: 'manual' },
    related: { files: [], docs: [], decisions: [] },
    tags: ['golden'],
    superseded_by: null,
    body: overrides.body ?? '',
    ...overrides,
  };
}

async function buildFixture(dir) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'golden-fixture' }));
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(
    join(dir, 'docs', 'transport.md'),
    [
      '# Transport recovery',
      '',
      '## Recovery',
      '',
      'Reconnect with exponential backoff after a dropped link.',
      '',
      '## Limits',
      '',
      'At most five attempts per window; see the rate limit policy.',
      '',
      'Related: [limits](limits.md)',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(dir, 'docs', 'billing.md'),
    [
      '# Billing pipeline',
      '',
      '## Subscription renewal',
      '',
      'The subscription renewal job recharges the account every month.',
      '',
      '## Invoices',
      '',
      'Invoices are issued after the recharge.',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(dir, 'docs', 'oncall.md'),
    [
      '# On-call runbook',
      '',
      '## Escalation',
      '',
      'Escalate a dropped page to the transport owner after two attempts.',
      '',
    ].join('\n')
  );
  writeFileSync(join(dir, 'docs', 'notes.md'), '# Notes\n\nMiscellaneous project notes live here.\n\n');

  const app = createCliContainer(dir);
  const objects = [
    memoryObject({
      id: 'mem_golden_dec_backoff',
      type: 'decision',
      title: 'Reconnect with exponential backoff',
      body: 'Chosen after the transport outage. Runbook: [transport recovery](../../../docs/transport.md).',
    }),
    memoryObject({
      id: 'mem_golden_dec_rate',
      type: 'decision',
      title: 'Rate limit policy',
      body: 'Keep retry budget under five attempts per window: [limits](../../../docs/transport.md#limits).',
    }),
    memoryObject({
      id: 'mem_golden_rule_retry',
      type: 'rule',
      title: 'Retry budget rule',
      body: 'Never exceed the retry budget. Follows [the backoff decision](memory:mem_golden_dec_backoff).',
    }),
    memoryObject({
      id: 'mem_golden_lesson_retry',
      type: 'lesson',
      title: 'Backoff beats immediate reconnect',
      body: 'Immediate reconnects storm the peer. Lesson learned from [transport recovery](../../../docs/transport.md).',
    }),
    memoryObject({
      id: 'mem_golden_lesson_old',
      type: 'lesson',
      title: 'Immediate reconnect lesson',
      status: 'superseded',
      superseded_by: 'mem_golden_lesson_retry',
      body: 'Superseded approach. See [transport recovery](../../../docs/transport.md).',
    }),
    memoryObject({
      id: 'mem_golden_dec_chain',
      type: 'decision',
      title: 'Escalation chain decision',
      body: 'Escalate through the on-call chain.',
      related: { files: [], docs: [], decisions: ['mem_golden_dec_backoff'] },
    }),
    memoryObject({
      id: 'mem_golden_note_scope',
      type: 'note',
      title: 'Golden scope note',
      body: 'Plain note without links.',
    }),
  ];
  for (const object of objects) {
    await app.store.save(object);
    await app.index.indexObject(object);
  }
  await app.knowledge.refresh();
  const docRevision = async (id) => (await app.knowledge.run({ action: 'open', id, lines: 1 })).node.revision;
  const recovery = 'doc:docs/transport.md#recovery';
  const renewal = 'doc:docs/billing.md#subscription-renewal';
  const recoveryRevision = await docRevision(recovery);
  const renewalRevision = await docRevision(renewal);
  if (!recoveryRevision || !renewalRevision) throw Error('Fixture documents are not indexed');

  const pageInput = (overrides) => ({
    author,
    id: overrides.id,
    type: overrides.type,
    title: overrides.title,
    summary: overrides.summary,
    aliases: overrides.aliases ?? [],
    questions: overrides.questions ?? [],
    keywords: overrides.keywords ?? [],
    related: overrides.related ?? [],
    sources: overrides.sources,
  });
  const billing = pageInput({
    id: 'wiki:billing',
    type: 'region',
    title: 'Billing',
    summary: 'Curated billing overview: renewal and subscriptions.',
    aliases: ['subscription'],
    questions: [Q_BILLING],
    sources: [
      { id: renewal, revision: renewalRevision },
      { id: 'mem_golden_dec_rate', revision: learningSignalRevision(objects[1]) },
    ],
  });
  const transport = pageInput({
    id: 'wiki:transport-overview',
    type: 'topic',
    title: 'Transport overview',
    summary: 'Curated transport recovery overview.',
    aliases: ['reconnection'],
    sources: [{ id: recovery, revision: recoveryRevision }],
  });
  const billingPage = (await app.wiki.run({ action: 'contribute', input: billing })).page;
  const transportPage = (await app.wiki.run({ action: 'contribute', input: transport })).page;

  const confirm = async (query, id, revision) =>
    app.knowledge.retrieve({
      action: 'confirm',
      input: { query, id, revision, author, reason: 'Golden fixture binding.' },
    });
  await confirm(Q_MAIN, recovery, recoveryRevision);
  await confirm('rate limit policy', 'mem_golden_dec_rate', learningSignalRevision(objects[1]));
  await confirm(Q_BILLING, 'wiki:billing', billingPage.revision);
  return { app, dir, billingPage, transportPage };
}

async function captureFixture() {
  const work = mkdtempSync(join(tmpdir(), 'wolf-golden-fixture-'));
  const { app, billingPage } = await buildFixture(work);
  const knowledge = app.knowledge;

  const context = [];
  for (const [query, modes] of [
    [Q_MAIN, ['fts', 'graph', 'wiki', 'questions', 'adaptive']],
    [Q_BILLING, ['adaptive', 'questions', 'wiki']],
    [Q_ONCALL, ['adaptive', 'graph']],
  ]) {
    for (const mode of modes) {
      context.push({
        id: `context:${mode}:${query}`,
        output: await knowledge.retrieve({ action: 'context', query, mode, budget: 2500 }),
      });
    }
  }

  const graph = [];
  const run = (request) => knowledge.run(request);
  graph.push({ id: 'search:plain:' + Q_MAIN, output: await run({ action: 'search', query: Q_MAIN, limit: 12 }) });
  graph.push({
    id: 'search:indexed:' + Q_MAIN,
    output: await run({ action: 'search', query: Q_MAIN, limit: 12, indexed: true, history: false }),
  });
  for (const id of ['doc:docs/transport.md', 'mem_golden_dec_backoff', 'wiki:billing', 'mem_golden_rule_retry']) {
    graph.push({ id: `links:${id}`, output: await run({ action: 'links', id, limit: 30, offset: 0 }) });
  }
  for (const id of ['doc:docs/transport.md#recovery', 'mem_golden_dec_rate', 'wiki:billing']) {
    graph.push({ id: `open:${id}`, output: await run({ action: 'open', id, lines: 12 }) });
  }

  const atlas = [];
  atlas.push({ id: 'map:plain', output: (await knowledge.atlas(false))('map', { offset: 0, indexed: false }) });
  atlas.push({
    id: 'map:query:' + Q_MAIN,
    output: (await knowledge.atlas(false, Q_MAIN))('map', { offset: 0, indexed: false, query: Q_MAIN }),
  });
  atlas.push({
    id: 'regions:query:' + Q_BILLING,
    output: (await knowledge.atlas(false, Q_BILLING))('regions', { offset: 0, indexed: false, query: Q_BILLING }),
  });
  atlas.push({
    id: 'map:region:wiki:billing',
    output: (await knowledge.atlas(false))('map', { offset: 0, region: 'wiki:billing', indexed: false }),
  });
  atlas.push({
    id: 'coverage:plain',
    output: (await knowledge.atlas(false))('coverage', { offset: 0, indexed: false }),
  });

  await app.index?.close?.();
  return { work, cases: { context, graph, atlas }, billingPageId: billingPage.id };
}

function assertCoverage(cases) {
  const via = new Set(cases.context.flatMap((c) => c.output.results.map((r) => r.via)));
  const missing = ['confirmed', 'citation', 'linked', 'phrase', 'wiki', 'fts'].filter((v) => !via.has(v));
  if (missing.length)
    throw Error(
      `Fixture does not cover retrieval branches: ${missing.join(', ')} (via values: ${[...via].join(', ')})`
    );
  const regions = cases.context.some((c) => c.output.results.some((r) => Array.isArray(r.regions) && r.regions.length));
  if (!regions) throw Error('Fixture does not cover the region annotation branch');
  const supersededFiltered = cases.context
    .filter((c) => c.id.startsWith('context:graph') || c.id.startsWith('context:adaptive'))
    .every((c) => !c.output.results.some((r) => r.id === 'mem_golden_lesson_old'));
  if (!supersededFiltered)
    throw Error('Fixture does not prove the superseded-object filter (mem_golden_lesson_old leaked)');
  const linked = cases.context
    .filter((c) => c.id.includes('graph') || c.id.includes('adaptive'))
    .flatMap((c) => c.output.results.filter((r) => r.via === 'linked').map((r) => r.id));
  if (linked.length < 2) throw Error(`Fixture has too few graph-linked rows (${linked.length})`);
}

const { work, cases } = await captureFixture();
assertCoverage(cases);

mkdirSync(outDir, { recursive: true });
const fixtureDir = join(outDir, 'retrieval-fixture');
rmSync(fixtureDir, { recursive: true, force: true });
cpSync(work, fixtureDir, { recursive: true });
rmSync(work, { recursive: true, force: true });

for (const [group, rows] of Object.entries(cases)) {
  const file = join(outDir, `retrieval-${group}.json`);
  writeFileSync(file, JSON.stringify({ fixture: 'retrieval-fixture', cases: rows }, null, 2) + '\n');
  console.log(`captured ${rows.length} cases -> ${file}`);
}
console.log(`fixture -> ${fixtureDir} (${existsSync(fixtureDir) ? 'ok' : 'MISSING'})`);
