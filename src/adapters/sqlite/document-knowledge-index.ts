import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_BUSY_TIMEOUT_MS, withWriteTransaction } from './sqlite-connection.js';

export interface DocumentNode {
  id: string;
  kind: 'document' | 'section';
  path: string;
  title: string;
  revision: string;
  anchor: string | null;
  startLine: number;
  endLine: number;
}

export interface KnowledgeEdge {
  from: string;
  to: string;
  type: string;
  source: string;
}

export interface DocumentProjection {
  root: DocumentNode;
  stamp: string;
  sections: Array<{ node: DocumentNode; text: string }>;
  edges: KnowledgeEdge[];
}

export function documentNodeId(path: string, anchor?: string | null): string {
  const id = `doc:${encodeURIComponent(path).replaceAll('%2F', '/')}`;
  return anchor == null ? id : `${id}#${encodeURIComponent(anchor)}`;
}

interface FileInventory {
  signature: string;
  paths: string[];
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS knowledge_documents (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, revision TEXT NOT NULL, node TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS knowledge_documents_path ON knowledge_documents(path);
  CREATE VIRTUAL TABLE IF NOT EXISTS document_search USING fts5(
    path, title, body, tokenize = 'unicode61'
  );
  CREATE TABLE IF NOT EXISTS knowledge_document_edges (
    path TEXT NOT NULL, origin TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL,
    PRIMARY KEY (path, origin, target, type)
  );
  CREATE INDEX IF NOT EXISTS knowledge_edges_origin ON knowledge_document_edges(origin);
  CREATE INDEX IF NOT EXISTS knowledge_edges_target ON knowledge_document_edges(target);
  CREATE TABLE IF NOT EXISTS knowledge_refresh (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation INTEGER NOT NULL, inventory TEXT
  );
  INSERT OR IGNORE INTO knowledge_refresh VALUES (1, 0, NULL);
  CREATE TABLE IF NOT EXISTS knowledge_file_stamps (path TEXT PRIMARY KEY, stamp TEXT NOT NULL);
`;

export class DocumentKnowledgeIndex {
  constructor(private readonly file: string) {}

  private use<T>(read: (db: DatabaseSync) => T): T {
    mkdirSync(dirname(this.file), { recursive: true });
    const db = new DatabaseSync(this.file, { timeout: DEFAULT_BUSY_TIMEOUT_MS });
    try {
      if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
        withWriteTransaction(db, () => {
          db.exec(SCHEMA);
          db.exec('PRAGMA user_version = 1');
        });
      }
      return read(db);
    } finally {
      db.close();
    }
  }

  state(): { generation: number; inventory: FileInventory | null; stamps: Map<string, string> } {
    return this.use((db) => {
      db.exec('BEGIN');
      const refresh = db.prepare('SELECT generation, inventory FROM knowledge_refresh').get();
      const rows = db.prepare('SELECT path, stamp FROM knowledge_file_stamps').all() as Array<{
        path: string;
        stamp: string;
      }>;
      db.exec('COMMIT');
      return {
        generation: refresh?.generation as number,
        inventory: refresh?.inventory ? (JSON.parse(refresh.inventory as string) as FileInventory) : null,
        stamps: new Map(rows.map(({ path, stamp }) => [path, stamp])),
      };
    });
  }

  update(
    generation: number,
    removed: readonly string[],
    changed: readonly DocumentProjection[],
    inventory?: FileInventory
  ): boolean {
    if (removed.length === 0 && changed.length === 0 && !inventory) return true;
    return this.use((db) =>
      withWriteTransaction(db, () => {
        if (db.prepare('SELECT generation FROM knowledge_refresh').get()?.generation !== generation) return false;
        const deleteSearch = db.prepare(
          'DELETE FROM document_search WHERE rowid IN (SELECT rowid FROM knowledge_documents WHERE path = ?)'
        );
        const deleteStamp = db.prepare('DELETE FROM knowledge_file_stamps WHERE path = ?');
        const deleteNodes = db.prepare('DELETE FROM knowledge_documents WHERE path = ?');
        const deleteEdges = db.prepare('DELETE FROM knowledge_document_edges WHERE path = ?');
        for (const path of [...removed, ...changed.map(({ root }) => root.path)]) {
          deleteSearch.run(path);
          deleteNodes.run(path);
          deleteEdges.run(path);
          deleteStamp.run(path);
        }

        const insertNode = db.prepare('INSERT INTO knowledge_documents VALUES (?, ?, ?, ?)');
        const insertText = db.prepare('INSERT INTO document_search(rowid, path, title, body) VALUES (?, ?, ?, ?)');
        const insertEdge = db.prepare('INSERT OR IGNORE INTO knowledge_document_edges VALUES (?, ?, ?, ?)');
        const storeNode = (node: DocumentNode) => {
          return insertNode.run(node.id, node.path, node.revision, JSON.stringify(node)).lastInsertRowid;
        };
        const insertStamp = db.prepare('INSERT INTO knowledge_file_stamps VALUES (?, ?)');
        for (const { root, stamp, sections, edges } of changed) {
          insertStamp.run(root.path, stamp);
          const rootRow = storeNode(root);
          for (const { node, text } of sections) {
            const row = node.id === root.id ? rootRow : storeNode(node);
            insertText.run(row, node.path, node.title, text);
          }
          for (const edge of edges) insertEdge.run(root.path, edge.from, edge.to, edge.type);
        }
        db.prepare('UPDATE knowledge_refresh SET generation = generation + 1, inventory = coalesce(?, inventory)').run(
          inventory ? JSON.stringify(inventory) : null
        );
        return true;
      })
    );
  }

  get(id: string): DocumentNode | null {
    return this.use((db) => {
      const row = db.prepare('SELECT node FROM knowledge_documents WHERE id = ?').get(id);
      return row ? (JSON.parse(row.node as string) as DocumentNode) : null;
    });
  }

  search(query: string, limit: number): Array<{ node: DocumentNode; excerpt: string }> {
    const words = [...new Set(query.match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
    if (words.length === 0) return [];
    return this.use((db) => {
      const find = db.prepare(`
        SELECT d.node, snippet(document_search, 2, '', '', ' … ', 32) AS excerpt
        FROM document_search JOIN knowledge_documents d ON d.rowid = document_search.rowid
        WHERE document_search MATCH ?
        ORDER BY bm25(document_search, 3, 5, 1), d.id LIMIT ?
      `);
      const terms = words.map((word) => `"${word}"*`);
      let rows = find.all(terms.join(' '), limit) as Array<{ node: string; excerpt: string }>;
      if (rows.length === 0 && terms.length > 1) {
        rows = find.all(terms.join(' OR '), limit) as Array<{ node: string; excerpt: string }>;
      }
      return rows.map(({ node, excerpt }) => ({ node: JSON.parse(node) as DocumentNode, excerpt }));
    });
  }

  edges(id: string, type?: string): KnowledgeEdge[] {
    return this.use(
      (db) =>
        db
          .prepare(
            `
      SELECT origin AS "from", target AS "to", type, path AS source
      FROM knowledge_document_edges
      WHERE (origin = ? OR target = ?) AND (? IS NULL OR type = ?)
      ORDER BY path, origin, target, type
    `
          )
          .all(id, id, type ?? null, type ?? null) as unknown as KnowledgeEdge[]
    );
  }
}
