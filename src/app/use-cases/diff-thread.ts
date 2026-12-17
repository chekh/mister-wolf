import { z } from 'zod';
import { addMemoryObject } from './add-memory-object.js';
import type { MemoryLock } from '../../ports/memory-lock.port.js';
import { UserFacingError } from '../../domain/errors.js';
import { MemoryStore } from '../../ports/memory-store.port.js';
import { RelationLog } from '../../ports/relation-log.port.js';
import { isCheckpointArtifact, threadAssociation } from '../../domain/thread-association.js';
import { readHandoffState, type HandoffState } from './work-transfer.js';

export interface ThreadDiff {
  threadId: string;
  sinceCheckpointId: string;
  currentState: {
    before: string;
    after: string;
  };
  added: string[];
  removed: string[];
  relations: string[];
  handoff: {
    before: HandoffState | null;
    after: HandoffState;
    changed: boolean;
  };
}

const capturedHandoffShape = z.object({
  head: z.string().nullable(),
  action: z.enum(['prepare', 'accept', 'clarify']).nullable(),
  owner: z.string().nullable(),
  from: z.string().nullable(),
  pending: z.boolean(),
});

export async function diffThread(
  deps: { store: MemoryStore; relations?: RelationLog },
  threadId: string,
  checkpointId: string
): Promise<ThreadDiff> {
  const checkpoint = await deps.store.get(checkpointId);
  if (!checkpoint) throw new Error(`Checkpoint not found: ${checkpointId}`);
  // wave13-a: session-checkpoint → note+facet history (captured_state — passthrough)
  const isCheckpoint =
    isCheckpointArtifact(checkpoint) ||
    (checkpoint.type === 'note' && (checkpoint as { facet?: string }).facet === 'history');
  if (!isCheckpoint) throw new Error(`Memory object is not a checkpoint: ${checkpointId}`);

  const envelope = checkpoint.tags?.includes(checkpointTag)
    ? readCheckpointEnvelope(checkpoint.body, checkpointId)
    : undefined;
  const captured =
    envelope?.captured_state ??
    (
      checkpoint as {
        captured_state?: {
          thread_current_state?: string;
          related_ids?: string[];
          handoff?: HandoffState;
        };
      }
    ).captured_state;
  const owner = envelope?.thread ?? (checkpoint as { thread?: string }).thread;
  if (
    (owner && owner !== threadId) ||
    !captured ||
    typeof captured.thread_current_state !== 'string' ||
    !Array.isArray(captured.related_ids) ||
    !captured.related_ids.every((x) => typeof x === 'string') ||
    (checkpoint.tags ?? []).some((t) => ['wolf:handoff:v1', 'wolf:result:v1', 'wolf:review:v1'].includes(t))
  )
    throw new Error('Invalid checkpoint state or thread: ' + checkpointId);

  let beforeHandoff: HandoffState | null;
  try {
    beforeHandoff = captured.handoff ? capturedHandoffShape.parse(captured.handoff) : null;
  } catch {
    throw new Error('Invalid checkpoint handoff state: ' + checkpointId);
  }

  const thread = await deps.store.get(threadId);
  if (thread?.type !== 'thread') throw new Error(`Thread not found: ${threadId}`);

  const currentRelatedIds = await relatedIds(deps.store, threadId);
  const before = new Set(captured.related_ids ?? []);
  const after = new Set(currentRelatedIds);
  const added = [...after].filter((id) => !before.has(id));
  const removed = [...before].filter((id) => !after.has(id));
  const afterHandoff = await readHandoffState(deps.store, threadId);
  const handoffChanged =
    (beforeHandoff?.head ?? null) !== afterHandoff.head ||
    (beforeHandoff?.action ?? null) !== afterHandoff.action ||
    (beforeHandoff?.owner ?? null) !== afterHandoff.owner ||
    (beforeHandoff?.pending ?? false) !== afterHandoff.pending;

  const relationLines: string[] = [];
  if (deps.relations) {
    const relatedRelations = await deps.relations.list({ subject: threadId });
    for (const r of relatedRelations) {
      relationLines.push(`${r.subject} ${r.predicate} ${r.object}`);
    }
  }

  return {
    threadId,
    sinceCheckpointId: checkpointId,
    currentState: {
      before: captured.thread_current_state ?? '',
      after: (thread as { current_state?: string }).current_state ?? '',
    },
    added,
    removed,
    relations: relationLines,
    handoff: { before: beforeHandoff, after: afterHandoff, changed: handoffChanged },
  };
}

const checkpointTag = 'wolf:checkpoint:v1';
const shape = z.object({
  thread: z.string().min(1),
  captured_state: z.object({
    thread_current_state: z.string(),
    related_ids: z.array(z.string()),
    handoff: capturedHandoffShape.optional(),
  }),
});
function readCheckpointEnvelope(body: string, checkpointId: string) {
  try {
    const parsed = shape.safeParse(JSON.parse(body));
    if (!parsed.success) throw new Error(parsed.error.message);
    return parsed.data;
  } catch (error) {
    throw new Error(
      `Invalid checkpoint state or thread: ${checkpointId} (${error instanceof Error ? error.message : String(error)})`
    );
  }
}
async function relatedIds(store: MemoryStore, threadId: string) {
  const currentRelated = await store.list();
  // A single association rule (thread field or thread:<id> tag) covers notes,
  // decisions and checkpoints. Checkpoints themselves are excluded from work diffs.
  return currentRelated
    .filter((obj) => !isCheckpointArtifact(obj) && threadAssociation(obj) === threadId)
    .map((obj) => obj.id);
}

export async function saveCheckpoint(
  { lock, ...deps }: Parameters<typeof addMemoryObject>[0] & { lock: MemoryLock },
  thread: string,
  actor: string
) {
  return lock.withLock(async () => {
    const target = await deps.store.get(thread);
    if (target?.type !== 'thread') throw new UserFacingError('A known thread is required');
    const captured_state = {
      thread_current_state: (target as { current_state?: string }).current_state ?? '',
      related_ids: (await relatedIds(deps.store, thread)).sort(),
      handoff: await readHandoffState(deps.store, thread),
    };
    const body = JSON.stringify({ thread, captured_state });
    const tags = [checkpointTag, 'thread:' + thread];
    const previous = (await deps.store.list({ type: 'note', facet: 'history' })).find(
      (row) => row.status === 'active' && row.tags.includes(checkpointTag) && row.body.trim() === body
    );
    if (previous) return previous.id;
    const { object } = await addMemoryObject(deps, {
      type: 'note',
      facet: 'history',
      createdBy: actor,
      tags,
      body,
      title: 'Checkpoint ' + thread,
      idFingerprint: body,
    });
    return object.id;
  });
}
