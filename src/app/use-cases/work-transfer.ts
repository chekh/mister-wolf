import { z } from 'zod';
import { addMemoryObject } from './add-memory-object.js';
import { UserFacingError } from '../../domain/errors.js';
import type { MemoryLock } from '../../ports/memory-lock.port.js';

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

// Immutable history. A predecessor ID is a compare-and-swap token, never authorization.
export async function transfer({ lock, ...deps }: Dependencies, input: unknown, actor: string) {
  const request = transferSchema.parse(input);
  const thread = request.thread;
  return lock.withLock(async () => {
    const target = await deps.store.get(thread);
    if (target?.type !== 'thread') throw new UserFacingError('A known thread is required');
    if (request.action !== 'show' && ['archived', 'completed'].includes(target.status))
      throw new UserFacingError('Reopen the thread before changing its handoff');
    const address = 'thread:' + thread;
    const records = (await deps.store.list({ type: 'note', facet: 'history' })).filter(
      (row) => row.tags.includes(tag) && row.tags.includes(address)
    );
    const entries = new Map<string | null, Entry>();
    for (const row of records) {
      const event = transferSchema.parse(JSON.parse(row.body));
      if (event.action === 'show' || event.thread !== thread || entries.has(event.previous))
        throw new UserFacingError('Ambiguous handoff history. Reconcile before resuming.');
      entries.set(event.previous, { id: row.id, event });
    }
    let head: string | null = null;
    let prepared: Extract<Entry['event'], { action: 'prepare' }> | undefined;
    let latest: Entry['event'] | undefined;
    while (entries.has(head)) {
      const entry: Entry = entries.get(head)!;
      entries.delete(head);
      head = entry.id;
      latest = entry.event;
      if (latest.action === 'prepare') prepared = latest;
    }
    if (entries.size) throw new UserFacingError('Incomplete handoff history');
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
      tags: [tag, address],
    });
    return {
      thread,
      head: object.id,
      latest: request,
      snapshot: request.action === 'prepare' ? request.snapshot : prepared?.snapshot,
    };
  });
}
