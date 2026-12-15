import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UserFacingError } from '../../domain/errors.js';
import type { DeltaReceipt, PreparedDelta, WikiContribution, WikiPage } from '../../domain/wiki.js';
import type { KnowledgeEdge } from './document-knowledge-index.js';
import { openSqlite, withWriteRetry, withWriteTransaction } from './sqlite-connection.js';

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

// Additive to 3.9.0. Only proposals awaiting review need a copy of the input.
// Applied changes already have a durable page revision, including original evidence.
const DELTA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS wiki_deltas (
    seq INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL,
    page_id TEXT, revision TEXT, proposal TEXT
  );
  CREATE INDEX IF NOT EXISTS wiki_pending ON wiki_deltas(seq) WHERE proposal IS NOT NULL;
`;

// Move resolved proposal payloads out of the partial pending index. The original
// receipt stays in place for replay detection, including on 3.10 readers.
const REVIEW_SCHEMA = `CREATE TABLE IF NOT EXISTS wiki_reviews (
  seq INTEGER PRIMARY KEY, author TEXT NOT NULL, reason TEXT NOT NULL,
  created_at TEXT NOT NULL, key TEXT, proposal TEXT, changes TEXT NOT NULL,
  undo INTEGER UNIQUE REFERENCES wiki_reviews(seq)
);
CREATE TABLE IF NOT EXISTS wiki_reviewed (
  page_id TEXT PRIMARY KEY, revision TEXT NOT NULL
)`;

export interface StewardEvent {
  seq: number;
  author: string;
  reason: string;
  createdAt: string;
  key?: string;
  undo?: number;
  changes: Array<{ id: string; before: string; after: string }>;
}
export interface StewardReview {
  author: string;
  reason: string;
  key?: string;
  page?: WikiContribution;
  merge?: { id: string; revision: string };
  undo?: number;
}

function readPage(db: DatabaseSync, id: string, revision: string): WikiPage {
  const row = db.prepare('SELECT page FROM wiki_revisions WHERE id=? AND revision=?').get(id, revision);
  if (!row) throw new UserFacingError(`Unknown Wiki revision for ${id}.`);
  return JSON.parse(row.page as string) as WikiPage;
}

function hasDeltas(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wiki_deltas'").get();
}

function findReceipt(db: DatabaseSync, key: string): DeltaReceipt | null {
  const row = db
    .prepare('SELECT action, page_id, revision, proposal IS NOT NULL AS queued FROM wiki_deltas WHERE key=?')
    .get(key);
  if (!row) return null;
  return {
    key,
    action: row.action as string,
    status: row.queued
      ? 'queued'
      : ['correct', 'dispute', 'gap'].includes(row.action as string)
        ? 'resolved'
        : 'applied',
    ...(row.page_id ? { id: row.page_id as string, revision: row.revision as string } : {}),
  };
}

function checkBase(db: DatabaseSync, id: string, revision?: string, restoring = false) {
  // Compare only after BEGIN IMMEDIATE so a second writer sees the winning revision.
  const current = db
    .prepare(
      "SELECT seq, revision, json_extract(page,'$.mergedInto') AS redirect FROM wiki_revisions WHERE id = ? ORDER BY seq DESC LIMIT 1"
    )
    .get(id);
  if (current?.revision !== revision) {
    throw new UserFacingError(
      `Wiki revision conflict for ${id}. Read the page and retry with its current baseRevision.`
    );
  }
  if (current?.redirect && !restoring) throw new UserFacingError(`Wiki page merged into ${current.redirect}.`);
  return current;
}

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
    const db = openSqlite(this.file, { readOnly: true });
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

  private write<T>(fn: (db: DatabaseSync) => T): T {
    // REQ-A3: a busy write reopens and retries instead of surfacing SQLITE_BUSY.
    return withWriteRetry(() => {
      mkdirSync(dirname(this.file), { recursive: true });
      const db = openSqlite(this.file);
      try {
        return withWriteTransaction(db, () => {
          if (schemaVersion(db) === 0) db.exec(SCHEMA);
          return fn(db);
        });
      } finally {
        db.close();
      }
    });
  }

  save(input: WikiContribution): WikiPage {
    return this.write((db) => this.savePage(db, input));
  }

  private savePage(
    db: DatabaseSync,
    input: WikiContribution,
    options: { mergedInto?: string; restoring?: boolean } = {}
  ): WikiPage {
    const { baseRevision, ...fields } = input;
    const { id, title, questions, aliases, keywords, summary, sources, related } = fields;
    const current = checkBase(db, id, baseRevision, options.restoring);
    const page: WikiPage = {
      ...fields,
      ...(options.mergedInto ? { mergedInto: options.mergedInto } : {}),
      revision: randomBytes(32).toString('hex'),
      createdAt: new Date().toISOString(),
    };
    const { lastInsertRowid: seq } = db
      .prepare('INSERT INTO wiki_revisions(id, revision, page) VALUES (?, ?, ?)')
      .run(id, page.revision, JSON.stringify(page));
    if (current) {
      if (!current.redirect) db.prepare('DELETE FROM wiki_search WHERE rowid = ?').run(current.seq);
      db.prepare('DELETE FROM wiki_edges WHERE origin = ?').run(id);
    }
    db.prepare(
      `INSERT INTO wiki_heads(id, seq, folded_title) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, folded_title = excluded.folded_title`
    ).run(id, seq, title.trim().toLowerCase());
    if (options.mergedInto) {
      db.prepare("INSERT INTO wiki_edges VALUES (?, ?, 'merged_into')").run(id, options.mergedInto);
      return page;
    }
    db.prepare(
      'INSERT INTO wiki_search(rowid, title, questions, aliases, keywords, summary) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(seq, title, questions.join('\n'), aliases.join('\n'), keywords.join('\n'), summary);
    const edge = db.prepare('INSERT OR IGNORE INTO wiki_edges VALUES (?, ?, ?)');
    for (const source of sources) edge.run(id, source.id, 'summarizes');
    for (const target of related) edge.run(id, target, 'related_to');
    return page;
  }

  receipt(key: string): DeltaReceipt | null {
    return this.read(null, (db) => (hasDeltas(db) ? findReceipt(db, key) : null));
  }

  applyDelta(entries: PreparedDelta[]): DeltaReceipt[] {
    if (!entries.length) return [];
    return this.write((db) => {
      db.exec(DELTA_SCHEMA);
      const record = db.prepare(`
        INSERT INTO wiki_deltas(key, action, author, created_at, page_id, revision, proposal)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      return entries.map(({ key, action, author, input, page, guard }): DeltaReceipt => {
        // An earlier commit may have advanced the page, so check idempotency before CAS.
        const existing = findReceipt(db, key);
        if (existing) return { ...existing, status: 'duplicate' };
        if (guard) checkBase(db, guard.id, guard.revision);
        const saved = page ? this.savePage(db, page) : undefined;
        const target = saved ?? guard;
        record.run(
          key,
          action,
          author,
          saved?.createdAt ?? new Date().toISOString(),
          target?.id ?? null,
          target?.revision ?? null,
          saved ? null : JSON.stringify(input)
        );
        return {
          key,
          action,
          status: saved ? 'applied' : 'queued',
          ...(target ? { id: target.id, revision: target.revision } : {}),
        };
      });
    });
  }

  pending(limit: number, offset: number) {
    return this.read([], (db) => {
      if (!hasDeltas(db)) return [];
      const rows = db
        .prepare(
          `
        SELECT key, author, action, proposal, created_at FROM wiki_deltas
        WHERE proposal IS NOT NULL ORDER BY seq LIMIT ? OFFSET ?
      `
        )
        .all(limit, offset);
      return rows.map((row) => ({
        key: row.key as string,
        author: row.author as string,
        action: row.action as string,
        input: JSON.parse(row.proposal as string) as unknown,
        createdAt: row.created_at as string,
      }));
    });
  }

  feedback(input: { id: string; revision: string; signal: string }) {
    return this.write((db) => {
      checkBase(db, input.id, input.revision);
      // One outcome per page, revision and signal per UTC day: `n` stays 1 and a
      // repeated call (a retry, a second session on the same day) is a no-op, so
      // duplicates cannot inflate the Steward worklist. Distinct signals on the
      // same revision are separate rows.
      db.exec(`CREATE TABLE IF NOT EXISTS wiki_feedback(day TEXT, id TEXT,revision TEXT,signal TEXT,n INTEGER NOT NULL,
      PRIMARY KEY(day,id,revision,signal));
      DELETE FROM wiki_feedback WHERE day<date('now','-29 days');`);
      db.prepare(
        `INSERT INTO wiki_feedback VALUES(date('now'),?,?,?,1)
      ON CONFLICT(day,id,revision,signal) DO NOTHING`
      ).run(input.id, input.revision, input.signal);
      return { recorded: true };
    });
  }

  signals(limit: number, offset = 0) {
    return this.read([], (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wiki_feedback'").get()) return [];
      return db
        .prepare(
          `SELECT f.id,f.revision,sum(n) total,
        sum(CASE WHEN signal NOT IN ('used','helpful') THEN n ELSE 0 END) problems,
        sum(CASE WHEN signal='helpful' THEN n ELSE 0 END) helpful,
        sum(CASE WHEN signal='incorrect' THEN n ELSE 0 END) incorrect,
        sum(CASE WHEN signal='irrelevant' THEN n ELSE 0 END) irrelevant,
        sum(CASE WHEN signal='insufficient' THEN n ELSE 0 END) insufficient,
        sum(CASE WHEN signal='outdated' THEN n ELSE 0 END) outdated
        FROM wiki_feedback f JOIN wiki_heads h ON h.id=f.id JOIN wiki_revisions r ON r.seq=h.seq AND r.revision=f.revision
        WHERE day>=date('now','-29 days') GROUP BY f.id,f.revision ORDER BY problems DESC,total DESC,f.id LIMIT ? OFFSET ?`
        )
        .all(limit, offset) as unknown as {
        id: string;
        revision: string;
        total: number;
        problems: number;
        helpful: number;
        incorrect: number;
        irrelevant: number;
        insufficient: number;
        outdated: number;
      }[];
    });
  }

  confirm(input: { query: string; id: string; revision: string; author: string; reason: string }) {
    return this.write((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS wiki_confirmations (
        query TEXT NOT NULL, source TEXT NOT NULL, revision TEXT NOT NULL,
        author TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(query,source)
      )`);
      // 3.13.x stored raw query tails (?!.:;,); retrieval now matches stripped
      // queries, so normalize legacy rows once — idempotent after the first run
      db.exec(
        `UPDATE wiki_confirmations SET query = rtrim(query, ' ?!.:;,')
         WHERE query != rtrim(query, ' ?!.:;,')`
      );
      const result = db
        .prepare(
          `INSERT INTO wiki_confirmations VALUES (?,?,?,?,?,?)
        ON CONFLICT(query,source) DO UPDATE SET revision=excluded.revision,author=excluded.author,
        reason=excluded.reason,created_at=excluded.created_at WHERE revision<>excluded.revision`
        )
        .run(input.query, input.id, input.revision, input.author, input.reason, new Date().toISOString());
      return { id: input.id, revision: input.revision, status: result.changes ? 'confirmed' : 'duplicate' };
    });
  }

  confirmed(query: string) {
    return this.read([], (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='wiki_confirmations'").get()) return [];
      return db
        .prepare(
          'SELECT source AS id,revision,author,reason FROM wiki_confirmations WHERE query=? ORDER BY created_at DESC,source LIMIT 12'
        )
        .all(query) as unknown as { id: string; revision: string; author: string; reason: string }[];
    });
  }

  confirmations(limit = 200) {
    return this.read([], (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='wiki_confirmations'").get()) return [];
      return db
        .prepare(
          'SELECT query, source AS id, revision FROM wiki_confirmations ORDER BY created_at DESC, source LIMIT ?'
        )
        .all(limit) as unknown as Array<{ query: string; id: string; revision: string }>;
    });
  }

  /** The page head was produced by a Steward review (status 'reviewed'). */
  isReviewed(id: string, revision: string): boolean {
    return this.read(false, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='wiki_reviewed'").get()) return false;
      const row = db.prepare('SELECT revision FROM wiki_reviewed WHERE page_id = ?').get(id);
      return Boolean(row && row.revision === revision);
    });
  }

  /**
   * 3.15.0 phase B (design §4.6): full current pages for the vector indexer —
   * a full-pass consumer (build), not the warm retrieval path.
   */
  all(): WikiPage[] {
    return this.read([], (db) =>
      pages(
        db
          .prepare('SELECT r.page FROM wiki_heads h JOIN wiki_revisions r ON r.seq = h.seq ORDER BY h.id')
          .all() as Array<{ page: string }>
      )
    );
  }

  atlas() {
    return this.read([], (db) =>
      db
        .prepare(
          `
      SELECT h.id,r.revision,json_extract(r.page,'$.title') title,json_extract(r.page,'$.type') type,
      json_extract(r.page,'$.sources') sources,json_extract(r.page,'$.related') related,
      json_extract(r.page,'$.conflicted') OR json_extract(r.page,'$.partial') weak
      FROM wiki_heads h JOIN wiki_revisions r ON r.seq=h.seq
      WHERE json_extract(r.page,'$.mergedInto') IS NULL ORDER BY h.id
    `
        )
        .all()
        .map((row) => ({
          id: String(row.id),
          revision: String(row.revision),
          title: String(row.title),
          type: String(row.type),
          weak: !!row.weak,
          sources: JSON.parse(String(row.sources)) as WikiPage['sources'],
          related: JSON.parse(String(row.related)) as string[],
        }))
    );
  }

  heads(limit: number, offset: number): WikiPage[] {
    return this.read([], (db) =>
      pages(
        db
          .prepare(
            `
      SELECT r.page FROM wiki_heads h JOIN wiki_revisions r ON r.seq=h.seq
      WHERE NOT EXISTS (SELECT 1 FROM wiki_edges WHERE origin=h.id AND type='merged_into')
      ORDER BY h.id LIMIT ? OFFSET ?
    `
          )
          .all(limit, offset) as Array<{ page: string }>
      )
    );
  }

  pendingCount(): number {
    return this.read(0, (db) =>
      hasDeltas(db)
        ? (db.prepare('SELECT count(*) AS n FROM wiki_deltas WHERE proposal IS NOT NULL').get()!.n as number)
        : 0
    );
  }

  reviews(limit: number, offset: number): StewardEvent[] {
    return this.read([], (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wiki_reviews'").get()) return [];
      return db
        .prepare(
          'SELECT seq, author, reason, created_at, key, undo, changes FROM wiki_reviews ORDER BY seq DESC LIMIT ? OFFSET ?'
        )
        .all(limit, offset)
        .map((row) => ({
          seq: row.seq as number,
          author: row.author as string,
          reason: row.reason as string,
          createdAt: row.created_at as string,
          ...(row.key ? { key: row.key as string } : {}),
          ...(row.undo ? { undo: row.undo as number } : {}),
          changes: JSON.parse(row.changes as string) as StewardEvent['changes'],
        }));
    });
  }

  review(input: StewardReview): StewardEvent {
    const { author, reason, page, merge, undo } = input;
    return this.write((db) => {
      db.exec(DELTA_SCHEMA);
      db.exec(REVIEW_SCHEMA);
      let key = input.key;
      let proposal: string | null = null;
      const changes: StewardEvent['changes'] = [];
      const save = (edit: WikiContribution, options?: { mergedInto?: string; restoring?: boolean }) => {
        if (!edit.baseRevision) throw new UserFacingError('A Steward edit requires an existing revision.');
        const saved = this.savePage(db, { ...edit, author }, options);
        if (!options?.restoring)
          db.prepare(
            `INSERT INTO wiki_reviewed(page_id, revision) VALUES (?, ?)
             ON CONFLICT(page_id) DO UPDATE SET revision = excluded.revision`
          ).run(saved.id, saved.revision);
        changes.push({ id: saved.id, before: edit.baseRevision, after: saved.revision });
      };
      if (undo !== undefined) {
        if (page || merge || key) throw new UserFacingError('Undo must be a separate review.');
        const event = db
          .prepare(
            `SELECT key, proposal, changes FROM wiki_reviews WHERE seq=? AND undo IS NULL
          AND NOT EXISTS (SELECT 1 FROM wiki_reviews WHERE undo=?)`
          )
          .get(undo, undo);
        if (!event) throw new UserFacingError('Unknown or already reversed Steward review.');
        if (event.key) {
          key = event.key as string;
          const result = db
            .prepare('UPDATE wiki_deltas SET proposal=? WHERE key=? AND proposal IS NULL')
            .run(event.proposal, key);
          if (!result.changes) throw new UserFacingError('Proposal is already open.');
        }
        // Compensating writes keep the immutable history and CAS against each
        // edited head. A later write on either side rolls back the entire undo.
        for (const { id, before, after } of JSON.parse(event.changes as string) as StewardEvent['changes']) {
          const original = readPage(db, id, before);
          save({ ...original, baseRevision: after }, { restoring: true });
        }
      } else {
        if ((!page && !key) || (merge && !page)) throw new UserFacingError('Expected a proposal or a Wiki edit.');
        if (key) {
          const row = db
            .prepare('SELECT page_id, revision, proposal FROM wiki_deltas WHERE key=? AND proposal IS NOT NULL')
            .get(key);
          if (!row) throw new UserFacingError('Unknown or resolved Wiki proposal.');
          if (page && !row.page_id)
            throw new UserFacingError(
              'This proposal has no target page: resolve it with a key-only review (pass "key" without "page").'
            );
          if (page && row.page_id !== page.id)
            throw new UserFacingError('Wiki proposal target mismatch: the proposal belongs to another page.');
          if (page && row.revision !== page.baseRevision)
            throw new UserFacingError(
              'The proposal base is stale: the page head moved on. Resolve it with a key-only review (pass "key" without "page"), or re-contribute from the current head.'
            );
          proposal = row.proposal as string;
          db.prepare('UPDATE wiki_deltas SET proposal=NULL WHERE key=?').run(key);
        }
        if (page) {
          save(page);
          if (merge) {
            if (
              merge.id === page.id ||
              db.prepare("SELECT 1 FROM wiki_edges WHERE target=? AND type='merged_into'").get(merge.id)
            ) {
              throw new UserFacingError('Cannot merge a Wiki page into itself or chain redirects.');
            }
            const duplicate = readPage(db, merge.id, merge.revision);
            save({ ...duplicate, baseRevision: merge.revision }, { mergedInto: page.id });
          }
        }
      }
      const createdAt = new Date().toISOString();
      const result = db
        .prepare(
          'INSERT INTO wiki_reviews(author, reason, created_at, key, proposal, changes, undo) VALUES (?,?,?,?,?,?,?)'
        )
        .run(author, reason, createdAt, key ?? null, proposal, JSON.stringify(changes), undo ?? null);
      return {
        seq: Number(result.lastInsertRowid),
        author,
        reason,
        createdAt,
        ...(key ? { key } : {}),
        ...(undo ? { undo } : {}),
        changes,
      };
    });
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

  search(query: string, limit: number, questions = true): WikiPage[] {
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
      const expression = (join: string) =>
        questions ? terms.join(join) : '{title aliases keywords summary} : (' + terms.join(join) + ')';
      let rows = find.all(expression(' '), title, limit);
      if (rows.length === 0 && terms.length > 1) rows = find.all(expression(' OR '), title, limit);
      return pages(rows as Array<{ page: string }>);
    });
  }

  /** 4.1.0 (REQ-08, ADR-5): обратный поиск страниц только по sources. */
  pagesBySource(sourceId: string): WikiPage[] {
    return this.read([], (db) =>
      pages(
        db
          .prepare(
            `SELECT r.page FROM wiki_edges e
               JOIN wiki_heads h ON h.id = e.origin
               JOIN wiki_revisions r ON r.seq = h.seq
             WHERE e.target = ? AND e.type = 'summarizes'
             ORDER BY h.id`
          )
          .all(sourceId) as Array<{ page: string }>
      )
    );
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
