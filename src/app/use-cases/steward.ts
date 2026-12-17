import { createHash } from 'node:crypto';
import { z } from 'zod';
import { UserFacingError } from '../../domain/errors.js';
import { WikiContributionSchema, type DeltaAction } from '../../domain/wiki.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { AgentWiki } from './agent-wiki.js';
import { getLearningDue, MAX_SIGNAL_PAGE_LIMIT, type LearningQueriesDeps } from './learning-queries.js';
import type { LearningSignal } from '../../ports/learning-signal-index.port.js';
import type { StewardSignalRecord } from '../../domain/steward-signal.js';

const windowSize = 20;
const threshold = 5;
const scanLimit = MAX_SIGNAL_PAGE_LIMIT;
const pendingPageLimit = 200;
const feedbackPageLimit = 200;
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

interface AssignmentStore {
  claim(
    key: string,
    seconds: number,
    signals?: StewardSignalRecord[]
  ): Promise<{ token: string; key?: string; until: number } | { blocked: string; until?: number; evidence?: string }>;
  finish(token: string, outcome: 'reviewed' | 'deferred', evidence: string): Promise<unknown>;
  reviewed?(): Promise<Set<string>>;
  last?(): Promise<{ key: string; until: number; outcome?: 'deferred' | 'reviewed'; evidence?: string } | undefined>;
}
interface Dependencies {
  wiki: AgentWiki;
  store: MemoryStore;
  refresh: () => Promise<unknown>;
  learning: LearningQueriesDeps;
  env: NodeJS.ProcessEnv;
  assignment?: AssignmentStore;
}
interface FeedbackCounts {
  incorrect: number;
  outdated: number;
  insufficient: number;
  irrelevant: number;
}
interface Item {
  priority: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
  kind: string;
  id?: string;
  revision?: string;
  key?: string;
  target?: string;
  feedback?: FeedbackCounts;
  hint: string;
  seq?: number;
}
type ProposalInput = Extract<DeltaAction, { action: 'dispute' | 'correct' | 'gap' }>;

function proposalItem(key: string, p: ProposalInput, binding: ReadonlySet<string>): Item {
  return {
    key,
    kind: p.action,
    hint: p.reason.slice(0, 180),
    ...('id' in p ? { id: p.id, revision: p.baseRevision } : {}),
    priority:
      p.action === 'gap' ? 'P3' : p.action === 'dispute' && p.sources.some((s) => binding.has(s.id)) ? 'P0' : 'P2',
  };
}

function feedbackItem(signal: {
  id: string;
  revision: string;
  problems: number;
  incorrect: number;
  outdated: number;
  insufficient: number;
  irrelevant: number;
}): Item {
  return {
    id: signal.id,
    revision: signal.revision,
    kind: 'feedback',
    priority: 'P2',
    feedback: {
      incorrect: signal.incorrect ?? 0,
      outdated: signal.outdated ?? 0,
      insufficient: signal.insufficient ?? 0,
      irrelevant: signal.irrelevant ?? 0,
    },
    hint: signal.problems + ' negative feedback report(s). Verify independently.',
  };
}

function itemIdentity(item: Item): string {
  return JSON.stringify({
    kind: item.kind,
    id: item.id ?? null,
    key: item.key ?? null,
    revision: item.revision ?? null,
    target: item.target ?? null,
    feedback: item.feedback
      ? {
          incorrect: item.feedback.incorrect,
          outdated: item.feedback.outdated,
          insufficient: item.feedback.insufficient,
          irrelevant: item.feedback.irrelevant,
        }
      : null,
  });
}

function signalRecord(item: Item): StewardSignalRecord {
  return {
    identity: itemIdentity(item),
    kind: item.kind,
    ...(item.id !== undefined ? { id: item.id } : {}),
    ...(item.key !== undefined ? { key: item.key } : {}),
    ...(item.revision !== undefined ? { revision: item.revision } : {}),
    ...(item.target !== undefined ? { target: item.target } : {}),
    ...(item.feedback ? { feedback: item.feedback } : {}),
  };
}

function signalItem(signal: LearningSignal): Item {
  return {
    priority: signal.type === 'complaint' ? 'P2' : 'P3',
    kind: signal.type,
    id: signal.memory_id,
    revision: signal.revision,
    seq: signal.seq,
    hint: signal.title.slice(0, 180),
  };
}

async function wikiItems({ wiki, store }: Dependencies, offset: number) {
  const proposals = wiki.index.pending(windowSize + 1, offset);
  const pages = wiki.index.heads(windowSize + 1, offset);
  const feedback = (wiki.index.signals?.(windowSize + 1, offset) ?? []).filter((s) => s.problems > 0);
  const more = feedback.length > windowSize || proposals.length > windowSize || pages.length > windowSize;
  pages.length = Math.min(windowSize, pages.length);
  const queue = proposals.slice(0, windowSize).map(({ key, input }) => ({
    key,
    proposal: input as ProposalInput,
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
  const items: Item[] = queue.map(({ key, proposal: p }) => proposalItem(key, p, binding));
  for (const signal of feedback.slice(0, windowSize)) items.push(feedbackItem(signal));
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

async function reviewedIdentities(deps: Dependencies): Promise<Set<string>> {
  try {
    return (await deps.assignment?.reviewed?.()) ?? new Set<string>();
  } catch {
    return new Set<string>();
  }
}

async function collectWikiItems(deps: Dependencies, reviewed: ReadonlySet<string>, startOffset: number) {
  let offset = startOffset;
  let nextOffset: number | null = null;
  // Keep a bounded window for normal paging; only advance past a window when
  // every item in it was already reviewed.
  for (let round = 0; round < 20; round++) {
    const page = await wikiItems(deps, offset);
    const available = page.items.filter((item) => !reviewed.has(itemIdentity(item)));
    nextOffset = page.nextOffset;
    if (available.length > 0 || !nextOffset) return { items: available, nextOffset };
    offset = nextOffset;
  }
  return { items: [] as Item[], nextOffset };
}

async function collectDueSignals(deps: Dependencies, enabled: boolean, reviewed: ReadonlySet<string>) {
  const first = enabled ? getLearningDue(deps.learning, { limit: scanLimit }) : null;
  if (!first || first.mode === 'off' || first.pending_count === 0) return { due: first, items: [] as Item[] };
  const items: Item[] = [];
  const push = (signal: LearningSignal) => {
    const item = signalItem(signal);
    if (!reviewed.has(itemIdentity(item))) items.push(item);
  };
  for (const signal of first.items) push(signal);
  let offset = first.items.length;
  for (let round = 0; offset < first.pending_count && first.items.length > 0 && round < 100; round++) {
    const page = getLearningDue(deps.learning, { limit: scanLimit, offset });
    if (page.items.length === 0) break;
    for (const signal of page.items) push(signal);
    offset += page.items.length;
    if (page.items.length < scanLimit) break;
  }
  return { due: first, items };
}

async function countAvailablePending(deps: Dependencies, reviewed: ReadonlySet<string>) {
  let offset = 0;
  let available = 0;
  for (let round = 0; round < 100; round++) {
    const page = deps.wiki.index.pending(pendingPageLimit, offset);
    if (page.length === 0) break;
    for (const { key, input } of page) {
      const p = input as ProposalInput;
      const item = proposalItem(key, p, new Set());
      if (!reviewed.has(itemIdentity(item))) available++;
    }
    offset += page.length;
    if (page.length < pendingPageLimit) break;
  }
  return available;
}

async function countAvailableFeedback(deps: Dependencies, reviewed: ReadonlySet<string>) {
  let offset = 0;
  let total = 0;
  let available = 0;
  for (let round = 0; round < 100; round++) {
    const raw = deps.wiki.index.signals?.(feedbackPageLimit, offset) ?? [];
    if (raw.length === 0) break;
    for (const signal of raw) {
      if (signal.problems <= 0) continue;
      total++;
      const item = feedbackItem(signal);
      if (!reviewed.has(itemIdentity(item))) available++;
    }
    offset += raw.length;
    if (raw.length < feedbackPageLimit) break;
  }
  return { total, available };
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

  const reviewed = await reviewedIdentities(deps);
  const dueResult = await collectDueSignals(deps, enabled, reviewed);
  const due = dueResult.due;
  const pendingTotal = wiki.index.pendingCount();
  const pendingAvailable = await countAvailablePending(deps, reviewed);
  const feedbackTotals = await countAvailableFeedback(deps, reviewed);
  const signalsTotal = due?.pending_count ?? 0;
  const availablePending = pendingAvailable;
  const availableSignals = enabled ? dueResult.items.length : 0;
  const availableFlagged = enabled ? feedbackTotals.available : 0;
  const availableTotal = availablePending + availableSignals + availableFlagged;
  const accumulatedTotal = pendingTotal + signalsTotal + (enabled ? feedbackTotals.total : 0);
  // The threshold stays on accumulated work, but once every item has been reviewed
  // the queue is not ready again until new or changed evidence appears.
  const queueReady = enabled && accumulatedTotal >= threshold && availableTotal > 0;
  if (request.action === 'status')
    return {
      enabled,
      nested,
      pending: pendingTotal,
      signals: signalsTotal,
      flaggedAtThreshold: enabled ? feedbackTotals.total : 0,
      threshold,
      queueReady,
      learning: due?.mode ?? null,
      reviewed: reviewed.size,
      available: {
        pending: availablePending,
        signals: availableSignals,
        flagged: availableFlagged,
        total: availableTotal,
      },
      availablePending,
      availableSignals,
      availableFlagged,
      availableTotal,
    };

  const run = request.action === 'run' ? request : null;
  const queueSkip = run?.trigger === 'queue' && !queueReady;
  let items: Item[] = [];
  let nextOffset: number | null = null;
  if (!queueSkip) {
    const collected = await collectWikiItems(deps, reviewed, request.offset);
    items = [...collected.items, ...dueResult.items];
    nextOffset = collected.nextOffset;
    items.sort((a, b) => a.priority.localeCompare(b.priority));
  }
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
  if (!queueSkip) {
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
  }
  packet.dispatch = packet.items.length > 0;
  if (run.claim && !packet.dispatch && availableTotal === 0) {
    const last = await deps.assignment?.last?.();
    if (last?.outcome === 'reviewed')
      return { ...packet, items: [], dispatch: false, claim: { blocked: 'reviewed', evidence: last.evidence } };
  }
  if (run.claim && packet.dispatch) {
    if (!deps.assignment) throw new UserFacingError('Assignment store unavailable');
    const selected = items.slice(request.skip, request.skip + packet.items.length);
    const key = createHash('sha256')
      .update(JSON.stringify(selected.map(({ hint: _hint, ...item }) => item)))
      .digest('hex');
    const claim = await deps.assignment.claim(key, run.seconds, selected.map(signalRecord));
    if ('blocked' in claim) return { ...packet, items: [], dispatch: false, claim };
    return { ...packet, claim };
  }
  return packet;
}
