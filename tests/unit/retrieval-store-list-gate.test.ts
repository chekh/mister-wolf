import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 3.15.0 phase A (REQ-A1/REQ-A2, design §3.1): the warm retrieval path must not
// traverse (reparse) the whole memory store. `store.list(` stays only in the
// modules whose job is a full pass (rebuild/validate/doctor, injections, stats).
const RETRIEVAL_MODULES = [
  'src/app/use-cases/adaptive-retrieval.ts',
  'src/app/use-cases/project-knowledge.ts',
  'src/app/use-cases/knowledge-atlas.ts',
  'src/app/use-cases/agent-wiki.ts',
  'src/app/use-cases/object-resolver.ts',
];

describe('retrieval store.list gate (REQ-A2)', () => {
  for (const module of RETRIEVAL_MODULES) {
    it(`${module} has zero store.list( occurrences`, () => {
      const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', module), 'utf-8');
      expect(
        source.includes('store.list('),
        `${module} must resolve memory objects via the index (resolveObjects/getByIds), not store.list()`
      ).toBe(false);
    });
  }
});
