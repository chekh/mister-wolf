import { it, expect } from 'vitest';
import { fitBudget } from '../../src/app/use-cases/retrieval-policy.js';
it('bounds multibyte packets including late metadata and preserves the best result', () => {
  for (const mode of ['fts', 'graph', 'wiki', 'questions', 'adaptive', 'vector', 'hybrid']) {
    for (const budget of [256, 1000, 2500]) {
      const results = Array.from({ length: 12 }, (_, i) => ({
        id: 'mem_' + i,
        title: 'Test',
        revision: 'a'.repeat(64),
        kind: 'decision',
        via: mode,
        excerpt: 'я'.repeat(360),
      }));
      const output = fitBudget({
        mode,
        budget,
        unit: 'estimated_tokens',
        results,
        truncated: false,
        dropped_stale: 12,
        mode_fallback: 'hybrid→adaptive',
      });
      expect(Buffer.byteLength(JSON.stringify(output)) + 1).toBeLessThanOrEqual(budget * 3);
      expect(output.results[0].id).toBe('mem_0');
      expect(output.truncated).toBe(true);
    }
  }
});
