import type { RetrievalResult } from './vector-retrieval.js';

// All modes account for metadata, fallback markers and the CLI newline.
export function fitBudget(input: RetrievalResult): RetrievalResult {
  const result: RetrievalResult = { ...input, results: [] };
  const fits = () => Buffer.byteLength(JSON.stringify(result)) + 1 <= result.budget * 3;
  for (const item of input.results) {
    const row = { ...item, title: item.title.slice(0, 160), excerpt: item.excerpt.slice(0, 360) };
    result.results.push(row);
    if (fits()) continue;
    result.truncated = true;
    row.excerpt = row.excerpt.slice(0, 80);
    if (!fits()) result.results.pop();
  }
  return result;
}
