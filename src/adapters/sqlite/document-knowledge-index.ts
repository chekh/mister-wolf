import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqlite, withWriteRetry, withWriteTransaction } from './sqlite-connection.js';

/**
 * Candidate spellings of a node id. Search returns percent-encoded section
 * anchors; accept decoded input (and re-encoded anchors) so both forms resolve.
 */
function nodeIdVariants(id: string): string[] {
  if (!id.includes('#')) return [id];
  const variants = new Set<string>([id]);
  const hash = id.indexOf('#');
  const head = id.slice(0, hash + 1);
  const anchor = id.slice(hash + 1);
  try {
    const decodedAnchor = decodeURIComponent(anchor);
    variants.add(head + encodeURIComponent(decodedAnchor));
    variants.add(head + decodedAnchor);
  } catch {
    // malformed escape sequence — the exact id is the only candidate
  }
  return [...variants];
}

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

function indexStatus(db: DatabaseSync) {
  // Read every counter in one snapshot, without deserializing the project inventory.
  return db
    .prepare(
      `
    SELECT generation,
      (SELECT count(*) FROM knowledge_file_stamps) AS documents,
      (SELECT count(*) FROM knowledge_documents) AS nodes,
      (SELECT count(*) FROM knowledge_document_edges) AS edges,
      (SELECT count(*) FROM document_search) AS searchRows,
      page_count * page_size AS bytes,
      freelist_count * page_size AS freeBytes
    FROM knowledge_refresh, pragma_page_count, pragma_page_size, pragma_freelist_count
  `
    )
    .get() as {
    generation: number;
    documents: number;
    nodes: number;
    edges: number;
    searchRows: number;
    bytes: number;
    freeBytes: number;
  };
}

export class DocumentKnowledgeIndex {
  constructor(private readonly file: string) {}

  private use<T>(read: (db: DatabaseSync) => T): T {
    mkdirSync(dirname(this.file), { recursive: true });
    const db = openSqlite(this.file);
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

  atlas() {
    return this.use((db) => ({
      docs: db
        .prepare("SELECT id, path, revision FROM knowledge_documents WHERE instr(id,'#')=0 ORDER BY path")
        .all() as unknown as { id: string; path: string; revision: string }[],
      links: db
        .prepare("SELECT DISTINCT path,target FROM knowledge_document_edges WHERE type='links_to' ORDER BY path,target")
        .all() as unknown as { path: string; target: string }[],
    }));
  }

  /**
   * 3.15.0 phase B (design §4.6): every indexed section with its text, for the
   * vector indexer in `all` mode — a full-pass consumer, not the warm path.
   */
  sections(): Array<{
    id: string;
    path: string;
    revision: string;
    title: string;
    kind: string;
    startLine: number;
    endLine: number;
    text: string;
  }> {
    return this.use(
      (db) =>
        db
          .prepare(
            `
        SELECT d.id, d.path, d.revision,
               json_extract(d.node,'$.title') AS title,
               json_extract(d.node,'$.kind') AS kind,
               json_extract(d.node,'$.startLine') AS startLine,
               json_extract(d.node,'$.endLine') AS endLine,
               s.body AS text
        FROM knowledge_documents d JOIN document_search s ON s.rowid = d.rowid
        ORDER BY d.path, d.id
      `
          )
          .all() as Array<{
          id: string;
          path: string;
          revision: string;
          title: string;
          kind: string;
          startLine: number;
          endLine: number;
          text: string;
        }>
    );
  }

  status() {
    return this.use(indexStatus);
  }

  doctor() {
    return this.use((db) => {
      db.exec('BEGIN');
      const status = indexStatus(db);
      const integrity = db
        .prepare('PRAGMA integrity_check')
        .all()
        .map((row) => String(row.integrity_check));
      // SQLite integrity_check alone cannot detect an FTS row pointing at a different source.
      const unmappedSearchRows = db
        .prepare(
          `
        SELECT count(*) AS n FROM document_search s
        LEFT JOIN knowledge_documents d ON d.rowid = s.rowid
        WHERE d.id IS NULL OR d.path <> s.path OR json_extract(d.node, '$.title') <> s.title
      `
        )
        .get()!.n as number;
      // A file without headings uses its root as the only searchable section.
      const missingSections = db
        .prepare(
          `
        SELECT count(*) AS n FROM knowledge_documents d
        WHERE NOT EXISTS (SELECT 1 FROM document_search s WHERE s.rowid = d.rowid)
          AND (json_extract(d.node, '$.kind') = 'section'
            OR NOT EXISTS (SELECT 1 FROM knowledge_documents other WHERE other.path = d.path AND other.rowid <> d.rowid))
      `
        )
        .get()!.n as number;
      const storage = db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'dbstat'").get()
        ? db.prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC, name').all()
        : null;
      db.exec('COMMIT');
      return {
        ...status,
        ok: integrity.length === 1 && integrity[0] === 'ok' && unmappedSearchRows === 0 && missingSections === 0,
        integrity,
        unmappedSearchRows,
        missingSections,
        storage,
      };
    });
  }

  async optimize() {
    return withWriteRetry(() =>
      this.use((db) => {
        // VACUUM may renumber implicit knowledge_documents.rowid values used by FTS.
        withWriteTransaction(db, () => {
          db.exec("INSERT INTO document_search(document_search) VALUES ('optimize')");
          db.exec('PRAGMA optimize');
        });
        return indexStatus(db);
      })
    );
  }

  hasInventory(): boolean {
    return this.use((db) => !!db.prepare('SELECT 1 FROM knowledge_refresh WHERE inventory IS NOT NULL').get());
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

  async update(
    generation: number,
    removed: readonly string[],
    changed: readonly DocumentProjection[],
    inventory?: FileInventory,
    rebuild = false
  ): Promise<boolean> {
    if (removed.length === 0 && changed.length === 0 && !inventory) return true;
    return withWriteRetry(() =>
      this.use((db) =>
        withWriteTransaction(db, () => {
          if (db.prepare('SELECT generation FROM knowledge_refresh').get()?.generation !== generation) return false;
          if (rebuild) {
            // A full refresh also removes orphan rows that cannot be found by path.
            db.exec(`
            DELETE FROM document_search;
            DELETE FROM knowledge_documents;
            DELETE FROM knowledge_document_edges;
            DELETE FROM knowledge_file_stamps;
          `);
          } else {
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
          db.prepare(
            'UPDATE knowledge_refresh SET generation = generation + 1, inventory = coalesce(?, inventory)'
          ).run(inventory ? JSON.stringify(inventory) : null);
          return true;
        })
      )
    );
  }

  get(id: string): DocumentNode | null {
    return this.use((db) => {
      const row = nodeIdVariants(id)
        .map((variant) => db.prepare('SELECT node FROM knowledge_documents WHERE id = ?').get(variant))
        .find((row) => row !== undefined && row !== null);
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

  neighbours(ids: string[]) {
    if (!ids.length) return [];
    return this.use((db) => {
      const links = db.prepare(`SELECT target AS id FROM knowledge_document_edges WHERE origin=? AND type='links_to'
      UNION ALL SELECT origin AS id FROM knowledge_document_edges WHERE target=? AND type='links_to'
      ORDER BY id LIMIT 8`);
      const get = db.prepare('SELECT node FROM knowledge_documents WHERE id=?');
      const targets = new Set<string>();
      for (const id of ids) for (const row of links.all(id, id)) targets.add(String(row.id));
      return [...targets].map((id) => {
        const node = id.startsWith('doc:') ? get.get(id)?.node : null;
        return { id, node: node ? (JSON.parse(String(node)) as DocumentNode) : null };
      });
    });
  }

  edges(id: string, type?: string): KnowledgeEdge[] {
    return this.use((db) => {
      const statement = db.prepare(
        `
      SELECT origin AS "from", target AS "to", type, path AS source
      FROM knowledge_document_edges
      WHERE (origin = ? OR target = ?) AND (? IS NULL OR type = ?)
      ORDER BY path, origin, target, type
    `
      );
      const seen = new Set<string>();
      const rows: KnowledgeEdge[] = [];
      for (const variant of nodeIdVariants(id)) {
        for (const row of statement.all(variant, variant, type ?? null, type ?? null) as unknown as KnowledgeEdge[]) {
          const dedupe = JSON.stringify(row);
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          rows.push(row);
        }
      }
      return rows;
    });
  }
}
