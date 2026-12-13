import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UserFacingError } from '../../domain/errors.js';
import type { WikiContribution, WikiPage } from '../../domain/wiki.js';
import type { KnowledgeEdge } from './document-knowledge-index.js';
import { DEFAULT_BUSY_TIMEOUT_MS, withWriteTransaction } from './sqlite-connection.js';

// Revisions own the full text. FTS and edges project only the latest accepted contribution.
const SCHEMA = `
  CREATE TABLE wiki_revisions (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL, revision TEXT NOT NULL UNIQUE, page TEXT NOT NULL
  );
  CREATE INDEX wiki_history ON wiki_revisions(id, seq);
  CREATE TABLE wiki_heads (
    id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE REFERENCES wiki_revisions(seq), folded_title TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE wiki_search USING fts5(
    title, questions, aliases, keywords, summary,
    content='', contentless_delete=1, tokenize='unicode61'
  );
  CREATE TABLE wiki_edges (
    origin TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL,
    PRIMARY KEY (origin, target, type)
  );
  CREATE INDEX wiki_incoming ON wiki_edges(target);
  PRAGMA user_version = 1;
`;

function schemaVersion(db: DatabaseSync): number {
  const version = db.prepare('PRAGMA user_version').get()!.user_version as number;
  if (version > 1) throw new UserFacingError('Unsupported Wiki database version. Upgrade Wolf before continuing.');
  return version;
}

function pages(rows: Array<{ page: string }>): WikiPage[] {
  return rows.map(({ page }) => JSON.parse(page) as WikiPage);
}

export class WikiIndex {
  constructor(private readonly file: string) {}

  private read<T>(empty: T, query: (db: DatabaseSync) => T): T {
    if (!existsSync(this.file)) return empty;
    const db = new DatabaseSync(this.file, { readOnly: true, timeout: DEFAULT_BUSY_TIMEOUT_MS });
    try {
      // The first writer may still be creating the schema.
      return schemaVersion(db) === 0 ? empty : query(db);
    } finally {
      db.close();
    }
  }

  get(id: string, revision?: string): WikiPage | null {
    return this.read(null, (db) => {
      const row =
        revision === undefined
          ? db.prepare('SELECT page FROM wiki_revisions WHERE id = ? ORDER BY seq DESC LIMIT 1').get(id)
          : db.prepare('SELECT page FROM wiki_revisions WHERE id = ? AND revision = ?').get(id, revision);
      return row ? (JSON.parse(row.page as string) as WikiPage) : null;
    });
  }

  save(input: WikiContribution): WikiPage {
    mkdirSync(dirname(this.file), { recursive: true });
    const db = new DatabaseSync(this.file, { timeout: DEFAULT_BUSY_TIMEOUT_MS });
    try {
      return withWriteTransaction(db, () => {
        if (schemaVersion(db) === 0) db.exec(SCHEMA);
        const { baseRevision, ...fields } = input;
        const { id, title, questions, aliases, keywords, summary, sources, related } = fields;
        // Compare only after BEGIN IMMEDIATE so a second writer sees the winning revision.
        const current = db
          .prepare('SELECT seq, revision FROM wiki_revisions WHERE id = ? ORDER BY seq DESC LIMIT 1')
          .get(id);
        if (current?.revision !== baseRevision) {
          throw new UserFacingError(
            `Wiki revision conflict for ${id}. Read the page and retry with its current baseRevision.`
          );
        }
        const page: WikiPage = {
          ...fields,
          revision: randomBytes(32).toString('hex'),
          createdAt: new Date().toISOString(),
        };
        const { lastInsertRowid: seq } = db
          .prepare('INSERT INTO wiki_revisions(id, revision, page) VALUES (?, ?, ?)')
          .run(id, page.revision, JSON.stringify(page));
        if (current) {
          db.prepare('DELETE FROM wiki_search WHERE rowid = ?').run(current.seq);
          db.prepare('DELETE FROM wiki_edges WHERE origin = ?').run(id);
        }
        db.prepare(
          `INSERT INTO wiki_heads(id, seq, folded_title) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, folded_title = excluded.folded_title`
        ).run(id, seq, title.trim().toLowerCase());
        db.prepare(
          'INSERT INTO wiki_search(rowid, title, questions, aliases, keywords, summary) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(seq, title, questions.join('\n'), aliases.join('\n'), keywords.join('\n'), summary);
        const edge = db.prepare('INSERT OR IGNORE INTO wiki_edges VALUES (?, ?, ?)');
        for (const source of sources) edge.run(id, source.id, 'summarizes');
        for (const target of related) edge.run(id, target, 'related_to');
        return page;
      });
    } finally {
      db.close();
    }
  }

  history(id: string, limit: number, offset: number): WikiPage[] {
    return this.read([], (db) =>
      pages(
        db
          .prepare('SELECT page FROM wiki_revisions WHERE id = ? ORDER BY seq DESC LIMIT ? OFFSET ?')
          .all(id, limit, offset) as Array<{ page: string }>
      )
    );
  }

  search(query: string, limit: number): WikiPage[] {
    const title = query.trim().toLowerCase();
    const words = [...new Set(title.match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
    if (!words.length) return [];
    return this.read([], (db) => {
      const find = db.prepare(`
        SELECT r.page FROM wiki_search
          JOIN wiki_heads h ON h.seq = wiki_search.rowid
          JOIN wiki_revisions r ON r.seq = h.seq
        WHERE wiki_search MATCH ?
        ORDER BY (h.folded_title = ?) DESC, bm25(wiki_search, 7, 9, 6, 3, 1), h.id
        LIMIT ?
      `);
      const terms = words.map((word) => `"${word}"*`);
      let rows = find.all(terms.join(' '), title, limit);
      if (rows.length === 0 && terms.length > 1) rows = find.all(terms.join(' OR '), title, limit);
      return pages(rows as Array<{ page: string }>);
    });
  }

  edges(id: string): KnowledgeEdge[] {
    return this.read(
      [],
      (db) =>
        db
          .prepare(
            `
      SELECT origin AS "from", target AS "to", type, origin AS source
      FROM wiki_edges WHERE origin = ? OR target = ? ORDER BY origin, target, type
    `
          )
          .all(id, id) as unknown as KnowledgeEdge[]
    );
  }

  status(): { pages: number; revisions: number } {
    return this.read({ pages: 0, revisions: 0 }, (db) => {
      const row = db
        .prepare(
          `
        SELECT (SELECT count(*) FROM wiki_heads) AS pages, (SELECT count(*) FROM wiki_revisions) AS revisions
      `
        )
        .get()!;
      return { pages: row.pages as number, revisions: row.revisions as number };
    });
  }
}
