import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  DocumentKnowledgeIndex,
  documentNodeId,
  type DocumentProjection,
} from '../../../src/adapters/sqlite/document-knowledge-index.js';

let dir: string;
let file: string;
let index: DocumentKnowledgeIndex;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-doc-index-'));
  file = join(dir, 'index.sqlite');
  index = new DocumentKnowledgeIndex(file);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function document(path: string, anchor?: string): DocumentProjection {
  const root = {
    id: documentNodeId(path),
    kind: 'document' as const,
    path,
    title: path,
    anchor: null,
    startLine: 1,
    endLine: 1,
    revision: 'abc',
  };
  const node = anchor ? { ...root, kind: 'section' as const, id: documentNodeId(path, anchor), anchor } : root;
  return {
    root,
    stamp: '1',
    sections: [{ node, text: 'quartz' }],
    edges: anchor ? [{ from: root.id, to: node.id, source: path, type: 'contains' }] : [],
  };
}

it('reports allocation and validates both single-root and section projections', async () => {
  expect(index.status()).toMatchObject({ generation: 0, nodes: 0, freeBytes: 0 });
  await index.update(0, [], [document('a.md'), document('b.md', 'intro')]);
  const status = index.status();
  expect(status).toMatchObject({ generation: 1, documents: 2, nodes: 3, searchRows: 2, edges: 1 });
  expect(status.bytes).toBeGreaterThan(status.freeBytes);
  const report = index.doctor();
  expect(report).toMatchObject({ ...status, ok: true, integrity: ['ok'], unmappedSearchRows: 0, missingSections: 0 });
  expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  if (report.storage) expect(report.storage.some((row) => row.name === 'document_search_content')).toBe(true);
});

it('resolves section nodes and edges from decoded and encoded id forms', async () => {
  await index.update(0, [], [document('a.md', 'введение')]);
  const encoded = documentNodeId('a.md', 'введение');
  const decoded = 'doc:a.md#введение';
  expect(encoded).toContain('%');
  expect(index.get(encoded)?.id).toBe(encoded);
  expect(index.get(decoded)?.id).toBe(encoded);
  expect(index.edges(decoded)).toHaveLength(1);
  expect(index.edges(encoded)).toHaveLength(1);
});

it('reports logical damage even when SQLite integrity_check succeeds', async () => {
  await index.update(0, [], [document('a.md'), document('b.md', 'intro')]);
  const db = new DatabaseSync(file);
  try {
    db.exec("DELETE FROM document_search WHERE path = 'a.md'; UPDATE document_search SET path = 'wrong.md'");
  } finally {
    db.close();
  }
  expect(index.doctor()).toMatchObject({ ok: false, integrity: ['ok'], unmappedSearchRows: 1, missingSections: 1 });
});

it('keeps content, generation and rowid mappings intact across optimization after a deletion', async () => {
  await index.update(0, [], [document('a.md'), document('b.md', 'intro')]);
  await index.update(1, ['a.md'], []);
  const before = index.search('quartz', 5);
  expect(before[0].node.id).toBe('doc:b.md#intro');
  expect(await index.optimize()).toMatchObject({ generation: 2, documents: 1 });
  expect(index.search('quartz', 5)).toEqual(before);
  expect(index.doctor().ok).toBe(true);
});
