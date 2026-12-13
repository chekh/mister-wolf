import { createHash } from 'node:crypto';
import type { WikiIndex } from '../../adapters/sqlite/wiki-index.js';
import { UserFacingError } from '../../domain/errors.js';
import {
  WikiContributionSchema,
  type DeltaAction,
  type DeltaInput,
  type PreparedDelta,
  type WikiContribution,
} from '../../domain/wiki.js';

type Sources = WikiContribution['sources'];
type Validate = (sources: Sources) => Promise<Sources>;

// The schema fixes field order. The author is deliberately outside the fingerprint:
// the same finding from two workers needs one edit or one review item.
function fingerprint(item: DeltaAction) {
  const sources = 'sources' in item ? item.sources : undefined;
  const normalized = {
    ...item,
    sources: sources?.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    ...('aliases' in item ? { aliases: unique(item.aliases).sort(), queries: unique(item.queries).sort() } : {}),
    ...('keywords' in item ? { keywords: unique(item.keywords).sort() } : {}),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function unique(values: string[]) {
  return [...new Set(values)];
}

function editPage(
  index: WikiIndex,
  item: Extract<DeltaAction, { action: 'create' | 'alias' | 'link' | 'extend' }>,
  author: string
) {
  if (item.action === 'create') {
    const { action, queries, ...fields } = item;
    return {
      ...fields,
      author,
      questions: unique(queries),
      aliases: unique(item.aliases),
      keywords: unique(item.keywords),
    };
  }
  // Build against the exact page the executor read. SQLite checks the head again
  // under the writer lock, after checking for a concurrently committed replay.
  const base = index.get(item.id, item.baseRevision);
  if (!base) throw new UserFacingError(`Unknown Wiki base revision: ${item.id}. Reopen the page.`);
  const { revision, createdAt, ...fields } = base;
  const page = { ...fields, author, baseRevision: revision };
  switch (item.action) {
    case 'alias':
      if (!item.aliases.length && !item.queries.length) throw new UserFacingError('An alias needs aliases or queries.');
      page.aliases = unique([...page.aliases, ...item.aliases]);
      page.questions = unique([...page.questions, ...item.queries]);
      if (page.aliases.length === base.aliases.length && page.questions.length === base.questions.length) return null;
      break;
    case 'link':
      if (item.id === item.target || !index.get(item.target))
        throw new UserFacingError(`Invalid related Wiki page: ${item.target}`);
      if (page.related.includes(item.target)) return null;
      page.related = [...page.related, item.target];
      break;
    case 'extend': {
      const byId = new Map(page.sources.map((s) => [s.id, s]));
      for (const source of item.sources) {
        const previous = byId.get(source.id);
        if (previous && previous.revision !== source.revision)
          throw new UserFacingError('An extension cannot replace existing evidence. Propose a correction.');
        byId.set(source.id, source);
      }
      const repeated = page.summary.split('\n\n').includes(item.summary) || page.summary === item.summary;
      if (repeated && byId.size === page.sources.length) return null;
      if (!repeated) page.summary += '\n\n' + item.summary;
      page.sources = [...byId.values()];
      break;
    }
  }
  return page;
}

export async function applyKnowledgeDelta(index: WikiIndex, input: DeltaInput, validate: Validate) {
  const {
    author,
    knowledge_delta: { contributions },
  } = input;
  const entries: PreparedDelta[] = [];
  const targets = new Set<string>();
  const keys = new Set<string>();
  const results = [];
  for (const item of contributions) {
    const key = fingerprint(item);
    const { action } = item;
    if (keys.has(key)) continue;
    keys.add(key);
    const prior = index.receipt(key);
    if (prior) {
      results.push({ ...prior, status: 'duplicate' as const });
      continue;
    }
    if ('id' in item) {
      if (targets.has(item.id)) throw new UserFacingError('Use one action per Wiki page in each knowledge_delta.');
      targets.add(item.id);
    }
    const entry: PreparedDelta = { key, action, author, input: item };
    if (item.action === 'correct' || item.action === 'dispute' || item.action === 'gap') {
      if (item.action !== 'gap') entry.guard = { id: item.id, revision: item.baseRevision };
      if (item.sources?.length) entry.input = { ...item, sources: await validate(item.sources) };
    } else {
      const edit = editPage(index, item, author);
      if (!edit) {
        if (index.get(item.id)?.revision !== ('baseRevision' in item ? item.baseRevision : undefined))
          throw new UserFacingError('Wiki revision conflict. Reopen the page.');
        results.push({ key, action, status: 'duplicate' as const, id: item.id });
        continue;
      }
      const parsed = WikiContributionSchema.safeParse(edit);
      if (!parsed.success) throw new UserFacingError(`Invalid merged Wiki page: ${parsed.error.issues[0].message}`);
      entry.page = { ...parsed.data, sources: await validate(parsed.data.sources) };
    }
    entries.push(entry);
  }
  const receipts = new Map([...results, ...index.applyDelta(entries)].map((r) => [r.key, r]));
  return { results: [...keys].map((key) => receipts.get(key)!) };
}
