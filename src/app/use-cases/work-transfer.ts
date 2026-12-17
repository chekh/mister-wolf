import { z } from 'zod';
import { addMemoryObject } from './add-memory-object.js';
import { UserFacingError } from '../../domain/errors.js';
import type { MemoryLock } from '../../ports/memory-lock.port.js';
import type { MemoryStore } from '../../ports/memory-store.port.js';

const text = z.string().trim().min(1).max(4096);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const base = { thread: id };
const observed = { revision: text, workspace: text, next: text };
const snapshot = z.strictObject({
  ...observed,
  goal: text,
  acceptance: text,
  progress: text,
  evidence: text,
  limits: text,
  restore: text,
  remaining: text,
  decisions: text,
  budget: text,
});
const tag = 'wolf:handoff:v1';
export const transferSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('show'), ...base }),
  z.strictObject({ action: z.literal('prepare'), ...base, previous: id.nullable(), from: id, snapshot }),
  z.strictObject({
    action: z.literal('accept'),
    ...base,
    previous: id,
    owner: id,
    ...observed,
    restored: z.literal(true),
  }),
  z.strictObject({ action: z.literal('clarify'), ...base, previous: id, reason: text }),
]);
type Dependencies = Parameters<typeof addMemoryObject>[0] & { lock: MemoryLock };
type Entry = { id: string; event: Exclude<z.infer<typeof transferSchema>, { action: 'show' }> };
export type HandoffEvent = Entry['event'];
export interface HandoffState {
  head: string | null;
  action: HandoffEvent['action'] | null;
  owner: string | null;
  from: string | null;
  pending: boolean;
}

async function handoffHistory(store: MemoryStore, thread: string) {
  const address = 'thread:' + thread;
  const records = (await store.list({ type: 'note', facet: 'history' })).filter(
    (row) => row.tags?.includes(tag) && row.tags?.includes(address)
  );
  const entries = new Map<string | null, Entry>();
  for (const row of records) {
    const event = transferSchema.parse(JSON.parse(row.body));
    if (event.action === 'show' || event.thread !== thread || entries.has(event.previous))
      throw new UserFacingError('Ambiguous handoff history. Reconcile before resuming.');
    entries.set(event.previous, { id: row.id, event });
  }
  let head: string | null = null;
  let prepared: Extract<HandoffEvent, { action: 'prepare' }> | undefined;
  let latest: HandoffEvent | undefined;
  let owner: string | null = null;
  let pending = false;
  while (entries.has(head)) {
    const entry: Entry = entries.get(head)!;
    entries.delete(head);
    head = entry.id;
    latest = entry.event;
    if (latest.action === 'prepare') {
      prepared = latest;
      owner = latest.from;
      pending = true;
    } else if (latest.action === 'accept') {
      owner = latest.owner;
      pending = false;
    } else if (latest.action === 'clarify') {
      pending = false;
    }
  }
  if (entries.size) throw new UserFacingError('Incomplete handoff history');
  return { head, latest, prepared, owner, pending };
}

export async function readHandoffState(store: MemoryStore, thread: string): Promise<HandoffState> {
  const history = await handoffHistory(store, thread);
  return {
    head: history.head,
    action: history.latest?.action ?? null,
    owner: history.owner,
    from: history.prepared?.from ?? null,
    pending: history.pending,
  };
}

// Immutable history. A predecessor ID is a compare-and-swap token, never authorization.
export async function transfer({ lock, ...deps }: Dependencies, input: unknown, actor: string) {
  const request = transferSchema.parse(input);
  const thread = request.thread;
  return lock.withLock(async () => {
    const target = await deps.store.get(thread);
    if (target?.type !== 'thread') throw new UserFacingError('A known thread is required');
    if (request.action !== 'show' && ['archived', 'completed'].includes(target.status))
      throw new UserFacingError('Reopen the thread before changing its handoff');
    const { head, latest, prepared } = await handoffHistory(deps.store, thread);
    if (request.action === 'show') return { thread, head, latest, snapshot: prepared?.snapshot };
    if (request.previous !== head) throw new UserFacingError('Handoff changed. Read the current head.');
    if (request.action === 'prepare') {
      if (latest?.action === 'accept' && latest.owner !== request.from)
        throw new UserFacingError('Current owner must transfer');
      if (latest && latest.action !== 'accept' && prepared?.from !== request.from)
        throw new UserFacingError('Pending handoff belongs to another sender');
    } else {
      if (latest?.action !== 'prepare' || !prepared) throw new UserFacingError('No pending handoff');
      if (
        request.action === 'accept' &&
        (request.revision !== prepared.snapshot.revision ||
          request.workspace !== prepared.snapshot.workspace ||
          request.next !== prepared.snapshot.next)
      )
        throw new UserFacingError('NEEDS_CONTEXT: verify revision, workspace state and next step');
    }
    const body = JSON.stringify(request);
    const { object } = await addMemoryObject(deps, {
      type: 'note',
      facet: 'history',
      createdBy: actor,
      title: 'Handoff ' + request.action + ' ' + thread,
      body,
      idFingerprint: body,
      tags: [tag, 'thread:' + thread],
    });
    return {
      thread,
      head: object.id,
      latest: request,
      snapshot: request.action === 'prepare' ? request.snapshot : prepared?.snapshot,
    };
  });
}
