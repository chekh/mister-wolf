import { createHash } from 'node:crypto';
import { z } from 'zod';
import { UserFacingError } from '../../domain/errors.js';
import { WikiContributionSchema, type DeltaAction } from '../../domain/wiki.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { AgentWiki } from './agent-wiki.js';
import { getLearningDue, type LearningQueriesDeps } from './learning-queries.js';

const windowSize = 20;
const threshold = 5;
const offset = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - windowSize)
  .default(0);
const selection = {
  limit: z.number().int().min(1).max(windowSize).default(5),
  offset,
  skip: z
    .number()
    .int()
    .min(0)
    .max(windowSize * 4)
    .default(0),
};
const reason = z.string().trim().min(1).max(1200);
const review = z
  .strictObject({
    author: reason.max(128),
    reason,
    key: WikiContributionSchema.shape.baseRevision,
    page: WikiContributionSchema.required({ baseRevision: true }).optional(),
    merge: z
      .strictObject({
        id: WikiContributionSchema.shape.id,
        revision: WikiContributionSchema.shape.baseRevision.unwrap(),
      })
      .optional(),
    undo: z.number().int().positive().optional(),
  })
  .refine(
    (r) => (r.undo ? !(r.key || r.page || r.merge) : !!r.page || (!!r.key && !r.merge)),
    'Use a key, a full page with optional merge, or undo alone.'
  );
export const stewardSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('worklist'), ...selection }),
  z.strictObject({
    action: z.literal('run'),
    claim: z.boolean().optional(),
    ...selection,
    trigger: z.enum(['manual', 'milestone', 'queue', 'critical']).default('manual'),
    seconds: z.number().int().min(1).max(600).default(120),
    tokens: z.number().int().min(512).max(16000).default(4000),
  }),
  z.strictObject({
    action: z.literal('finish'),
    token: z.string().uuid(),
    outcome: z.enum(['reviewed', 'deferred']),
    evidence: z.string().trim().min(1).max(512),
  }),
  z.strictObject({ action: z.literal('review'), input: review }),
  z.strictObject({ action: z.literal('history'), limit: z.number().int().min(1).max(50).default(10), offset }),
]);

interface Dependencies {
  wiki: AgentWiki;
  store: MemoryStore;
  refresh: () => Promise<unknown>;
  learning: LearningQueriesDeps;
  env: NodeJS.ProcessEnv;
  assignment?: {
    claim(key: string, seconds: number): Promise<{ token: string; until: number } | { blocked: string }>;
    finish(token: string, outcome: 'reviewed' | 'deferred', evidence: string): Promise<unknown>;
  };
}
interface Item {
  priority: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
  kind: string;
  id?: string;
  revision?: string;
  key?: string;
  target?: string;
  hint: string;
  seq?: number;
}

async function wikiItems({ wiki, store }: Dependencies, offset: number) {
  const proposals = wiki.index.pending(windowSize + 1, offset);
  const pages = wiki.index.heads(windowSize + 1, offset);
  const feedback = (wiki.index.signals?.(windowSize + 1, offset) ?? []).filter((s) => s.problems > 0);
  const more = feedback.length > windowSize || proposals.length > windowSize || pages.length > windowSize;
  pages.length = Math.min(windowSize, pages.length);
  const queue = proposals.slice(0, windowSize).map(({ key, input }) => ({
    key,
    proposal: input as Extract<DeltaAction, { action: 'dispute' | 'correct' | 'gap' }>,
  }));
  // Share one memory snapshot across all checks, and skip it for document-only windows.
  const cited = [...pages, ...queue.map((q) => q.proposal)].some((row) =>
    row.sources?.some((s) => s.id.startsWith('mem_'))
  );
  const memory = cited ? await store.list() : [];
  const knownMemory = new Map(memory.map((object) => [object.id, object]));
  const binding = new Set(
    memory
      .filter((m) => ['rule', 'decision'].includes(m.type) && ['active', 'accepted'].includes(m.status))
      .map((m) => m.id)
  );
  const items: Item[] = queue.map(({ key, proposal: p }) => ({
    key,
    kind: p.action,
    hint: p.reason.slice(0, 180),
    ...('id' in p ? { id: p.id, revision: p.baseRevision } : {}),
    priority:
      p.action === 'gap' ? 'P3' : p.action === 'dispute' && p.sources.some((s) => binding.has(s.id)) ? 'P0' : 'P2',
  }));
  for (const signal of feedback.slice(0, windowSize)) {
    items.push({
      id: signal.id,
      revision: signal.revision,
      kind: 'feedback',
      priority: 'P2',
      hint: signal.problems + ' negative feedback report(s). Verify independently.',
    });
  }
  const titles = new Map<string, string>();
  for (const { page, status } of await wiki.inspect(pages, (id) => Promise.resolve(knownMemory.get(id) ?? null))) {
    const { id, revision, title } = page;
    const base = { id, revision, hint: title.slice(0, 180) };
    const folded = title.trim().toLowerCase();
    const target = titles.get(folded);
    if (page.conflicted && page.sources.some((s) => binding.has(s.id)))
      items.push({ ...base, priority: 'P0', kind: 'binding-conflict' });
    else if (status === 'stale') items.push({ ...base, priority: 'P1', kind: 'stale' });
    else if (page.conflicted) items.push({ ...base, priority: 'P2', kind: 'conflict' });
    else if (target) items.push({ ...base, priority: 'P3', kind: 'possible-duplicate', target });
    else if (page.partial || page.related.length >= 3)
      items.push({ ...base, priority: 'P3', kind: page.partial ? 'partial' : 'region' });
    else if (!page.questions.length && !page.aliases.length) items.push({ ...base, priority: 'P4', kind: 'search' });
    titles.set(folded, id);
  }
  return { items, nextOffset: more ? offset + windowSize : null };
}

async function applyReview({ wiki, refresh }: Dependencies, input: z.infer<typeof review>) {
  const { page, merge, author } = input;
  if (!page) return wiki.index.review(input);
  if (page.author !== author) throw new UserFacingError('Review and page authors must match.');
  if (merge) {
    for (const { id, revision } of [merge, { id: page.id, revision: page.baseRevision }]) {
      const previous = wiki.index.get(id, revision);
      if (!previous || previous.sources.some((s) => !page.sources.some((t) => t.id === s.id)))
        throw new UserFacingError('Merge requires both revisions and all source IDs.');
    }
    if (page.related.includes(merge.id)) throw new UserFacingError('Remove the duplicate from related pages.');
  }
  const { contribution } = await wiki.prepare(page, refresh);
  return wiki.index.review({ ...input, page: contribution });
}

export async function steward(deps: Dependencies, raw: unknown) {
  const parsed = stewardSchema.safeParse(raw);
  if (!parsed.success) throw new UserFacingError('Invalid Steward request: ' + parsed.error.issues[0].message);
  const request = parsed.data;
  const { wiki, env } = deps;
  const enabled = env.WOLF_STEWARD !== 'off';
  const nested = env.WOLF_STEWARD_ACTIVE === '1' || env.WOLF_ACTOR === 'agent:wolf-steward';
  if (request.action === 'history') return { events: wiki.index.reviews(request.limit, request.offset) };
  if (request.action === 'finish' || request.action === 'review' || request.action === 'run') {
    if (nested) throw new UserFacingError('Nested Steward runs and reviews are forbidden.');
    if (!enabled) throw new UserFacingError('Steward disabled by WOLF_STEWARD=off.');
    if (request.action === 'finish') {
      if (!deps.assignment) throw new UserFacingError('Assignment store unavailable');
      return deps.assignment.finish(request.token, request.outcome, request.evidence);
    }
    if (request.action === 'review') return applyReview(deps, request.input);
  }
  if (!enabled && request.action === 'worklist') return { items: [], nextOffset: null };
  const due = enabled ? getLearningDue(deps.learning, { limit: windowSize }) : null;
  const pending = wiki.index.pendingCount();
  const signals = due?.pending_count ?? 0;
  const flagged = enabled ? (wiki.index.signals?.(threshold) ?? []).filter((s) => s.problems > 0).length : 0;
  const queueReady = pending + signals + flagged >= threshold;
  if (request.action === 'status')
    return {
      enabled,
      nested,
      pending,
      signals,
      flaggedAtThreshold: flagged,
      threshold,
      queueReady: enabled && queueReady,
      learning: due?.mode ?? null,
    };
  const run = request.action === 'run' ? request : null;
  const skip = run?.trigger === 'queue' && !queueReady;
  const { items, nextOffset } = skip
    ? { items: [] as Item[], nextOffset: null }
    : await wikiItems(deps, request.offset);
  // Signals use the governed learning cursor. Never acknowledge through this path.
  if (!skip)
    for (const signal of due?.items ?? []) {
      items.push({
        priority: signal.type === 'complaint' ? 'P2' : 'P3',
        kind: signal.type,
        id: signal.memory_id,
        revision: signal.revision,
        seq: signal.seq,
        hint: signal.title.slice(0, 180),
      });
    }
  items.sort((a, b) => a.priority.localeCompare(b.priority));
  if (!run)
    return {
      items: items.slice(request.skip, request.skip + request.limit),
      nextOffset,
      totalInWindow: items.length,
      nextSkip: request.skip + request.limit < items.length ? request.skip + request.limit : null,
    };
  const packet = {
    trigger: run.trigger,
    budget: { tokens: run.tokens, seconds: run.seconds },
    agent: 'wolf-steward',
    environment: { WOLF_STEWARD_ACTIVE: '1' },
    items: [] as Item[],
    dispatch: false,
    nextOffset,
  };
  for (const item of items.slice(request.skip)) {
    if (run.trigger === 'critical' && item.priority !== 'P0') break;
    packet.items.push(item);
    const reserve = run.claim ? 192 : 0;
    // Conservative UTF-8 byte ceiling; the harness enforces generation and wall time.
    if (Buffer.byteLength(JSON.stringify(packet)) + 1 + reserve > run.tokens) {
      item.hint = '';
      if (Buffer.byteLength(JSON.stringify(packet)) + 1 + reserve > run.tokens) {
        packet.items.pop();
        break;
      }
    }
    if (packet.items.length === run.limit) break;
  }
  packet.dispatch = packet.items.length > 0;
  if (run.claim && packet.dispatch) {
    if (!deps.assignment) throw new UserFacingError('Assignment store unavailable');
    // The same selected evidence must not become a fresh batch just because
    // the host truncated display hints or changed the time budget.
    const selected = items.slice(request.skip, request.skip + packet.items.length);
    // Hints are display-only and can be cleared by the token ceiling; the
    // identity of the selected evidence must not change with the display.
    const key = createHash('sha256')
      .update(JSON.stringify(selected.map(({ hint: _hint, ...item }) => item)))
      .digest('hex');
    const claim = await deps.assignment.claim(key, run.seconds);
    if ('blocked' in claim) return { ...packet, items: [], dispatch: false, claim };
    return { ...packet, claim };
  }
  return packet;
}
