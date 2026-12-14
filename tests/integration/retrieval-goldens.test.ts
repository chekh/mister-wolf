import { afterAll, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCliContainer } from '../../src/bootstrap/container.js';

// REQ-A1/A2 golden compatibility: the captured outputs (pre-refactor baseline,
// scripts/capture-retrieval-goldens.mjs) must be reproduced by the current code
// on the exact same persisted fixture (tests/goldens/retrieval-fixture).
//
// Documented normalization (design §3.4 tie-break; §10 risk 1): the OLD tie order for
// equal scores followed the markdown listing order (raw readdir order), which is
// not reproducible from SQL after ADR-2. Arrays whose element order is not part
// of the contract are compared as canonical multisets:
//   - retrieve context: `results` rows (score-descending order is contractual,
//     order within equal-score tie groups is not);
//   - graph links: `edges` rows (wiki/document/relation segments keep their
//     order, memory-edge segment order follows the edge table);
//   - atlas: `rows` (group-member iteration order depends on the bindings order).
// Everything else — scalars, row content, counts, ids — is compared strictly.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const goldensDir = join(repoRoot, 'tests', 'goldens');

type GoldenCase = { id: string; output: unknown };
type GoldenFile = { fixture: string; cases: GoldenCase[] };

const loadGoldens = (name: string): GoldenFile => JSON.parse(readFileSync(join(goldensDir, name), 'utf8') as string);

const canonical = (value: unknown): string => JSON.stringify(value);
const sortRows = (output: unknown, key: string): unknown => {
  const record = output as Record<string, unknown[]>;
  return { ...record, [key]: [...record[key]].sort((a, b) => canonical(a).localeCompare(canonical(b))) };
};

function normalize(group: string, caseId: string, output: unknown): unknown {
  if (group === 'context') return sortRows(output, 'results');
  if (group === 'graph' && caseId.startsWith('links:')) return sortRows(output, 'edges');
  if (group === 'atlas') return sortRows(output, 'rows');
  return output;
}

describe('retrieval goldens (REQ-A1/A2: output is unchanged)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wolf-golden-replay-'));
  cpSync(join(goldensDir, 'retrieval-fixture'), dir, { recursive: true });
  const app = createCliContainer(dir);

  const runCase = async (group: string, { id, output }: GoldenCase): Promise<unknown> => {
    const [kind, parameter, ...rest] = id.split(':');
    const tail = rest.join(':');
    switch (kind) {
      case 'context':
        return app.knowledge.retrieve({ action: 'context', query: tail, mode: parameter, budget: 2500 });
      case 'search':
        return app.knowledge.run({
          action: 'search',
          query: tail,
          limit: 12,
          history: false,
          indexed: parameter === 'indexed',
        });
      case 'links':
        return app.knowledge.run({ action: 'links', id: id.slice('links:'.length), limit: 30, offset: 0 });
      case 'open':
        return app.knowledge.run({ action: 'open', id: id.slice('open:'.length), lines: 12 });
      case 'map':
        if (parameter === 'query')
          return (await app.knowledge.atlas(false, tail))('map', { offset: 0, indexed: false, query: tail });
        if (parameter === 'region')
          return (await app.knowledge.atlas(false))('map', { offset: 0, indexed: false, region: tail });
        return (await app.knowledge.atlas(false))('map', { offset: 0, indexed: false });
      case 'regions':
        return (await app.knowledge.atlas(false, tail))('regions', { offset: 0, indexed: false, query: tail });
      case 'coverage':
        return (await app.knowledge.atlas(false))('coverage', { offset: 0, indexed: false });
      default:
        throw Error(`Unknown golden case kind: ${kind} (${id}); captured: ${canonical(output).slice(0, 80)}`);
    }
  };

  for (const group of ['context', 'graph', 'atlas'] as const) {
    const golden = loadGoldens(`retrieval-${group}.json`);
    it(`reproduces ${golden.cases.length} ${group} cases`, async () => {
      expect(golden.fixture).toBe('retrieval-fixture');
      for (const goldenCase of golden.cases) {
        const actual = await runCase(group, goldenCase);
        expect(normalize(group, goldenCase.id, actual), `golden mismatch for ${goldenCase.id}`).toEqual(
          normalize(group, goldenCase.id, goldenCase.output)
        );
      }
    });
  }

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
