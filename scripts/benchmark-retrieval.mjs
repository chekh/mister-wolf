// Run from a disposable project copy. Queries remain local and are omitted from the report.
import { readFileSync } from 'node:fs';
import { createCliContainer } from '../dist/bootstrap/container.js';

const [fixture, external] = process.argv.slice(2);
if (!fixture) throw Error('Usage: node benchmark-retrieval.mjs cases.json [external.json]');
const cases = JSON.parse(readFileSync(fixture, 'utf8'));
const extra = external ? JSON.parse(readFileSync(external, 'utf8')) : {};
const { knowledge } = createCliContainer(process.cwd());
const modes = ['fts', 'graph', 'wiki', 'questions', 'adaptive', 'vector', 'hybrid'];
const VECTOR_MODES = new Set(['vector', 'hybrid']);
// 3.15.0 phase B (REQ-B9): vector/hybrid need embeddings enabled, an installed
// onnxruntime-node and model files — otherwise the mode is SKIPped with the reason.
async function vectorSkipReason(mode) {
  const { loadWolfConfigSync } = await import('../dist/adapters/fs/config-file.js');
  const { embeddingsIssues } = await import('../dist/app/use-cases/embeddings-status.js');
  const config = loadWolfConfigSync(process.cwd())?.embeddings;
  if (!config?.enabled) return 'embeddings.enabled is false';
  if (mode === 'hybrid' && config.retrieval.mode !== 'hybrid') return `retrieval.mode is ${config.retrieval.mode}`;
  const issues = await embeddingsIssues(process.cwd());
  return issues.length > 0 ? issues.join('; ') : null;
}
const vectorUnavailable = {};
for (const mode of VECTOR_MODES) vectorUnavailable[mode] = await vectorSkipReason(mode);
const report = [];
const ids = new Set();
for (const { id, query, expected, language } of cases) {
  if (!id || ids.has(id) || !Array.isArray(expected) || !expected.length || !query)
    throw Error('Each case needs a unique id, query and expected source IDs.');
  ids.add(id);
}
for (const mode of [...modes, ...Object.keys(extra)]) {
  if (Object.hasOwn(extra, mode) && modes.includes(mode))
    throw Error('External mode name conflicts with built-in mode');
  for (const { id, query, expected, language } of cases) {
    if (VECTOR_MODES.has(mode) && vectorUnavailable[mode]) {
      report.push({ id, language, mode, skipped: vectorUnavailable[mode] });
      continue;
    }
    const start = performance.now();
    const response = modes.includes(mode)
      ? await knowledge.retrieve({ action: 'context', query, mode, budget: 2500 })
      : null;
    const elapsed = performance.now() - start;
    const item = response
      ? { ids: response.results.map((r) => r.id), ms: elapsed, bytes: Buffer.byteLength(JSON.stringify(response)) }
      : extra[mode][id];
    if (!Array.isArray(item?.ids)) throw Error('Missing ranking for ' + mode + ' ' + id);
    const top = [...new Set(item.ids)].slice(0, 5);
    const gold = new Set(expected);
    const matches = top.filter((x) => gold.has(x)).length;
    report.push({
      id,
      language,
      mode,
      precisionAt5: matches / 5,
      recallAt5: matches / gold.size,
      hit: matches > 0,
      ms: item.ms,
      bytes: item.bytes,
    });
  }
}
console.log(JSON.stringify(report, null, 2));
