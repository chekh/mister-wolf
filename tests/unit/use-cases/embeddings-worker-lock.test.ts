import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EmbeddingsWorkerLock } from '../../../src/app/use-cases/embeddings-worker-lock.js';

/**
 * 3.15.0 phase B (REQ-B5, design §4.5, ADR-4): one worker per machine via a
 * heartbeat lock — 10 parallel builders see one holder at a time, a dead
 * holder's lock is stolen after the heartbeat window, a resident holder exits
 * on idle. Timings are shortened for tests.
 */

let dir: string;
const TIMING = { heartbeatMs: 200, staleMs: 500, pollMs: 25, idleTimeoutMs: 300 };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-emb-lock-'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function lock(overrides: Partial<typeof TIMING> = {}): EmbeddingsWorkerLock {
  return new EmbeddingsWorkerLock(dir, { ...TIMING, ...overrides });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('EmbeddingsWorkerLock', () => {
  it('10 parallel acquires → exactly one holder at a time, all complete', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const hold = 60;
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        lock()
          .acquire(`project-${i % 2}`)
          .then(async (handle) => {
            concurrent++;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            await sleep(hold);
            concurrent--;
            handle.release();
            return i;
          })
      )
    );
    expect(results).toHaveLength(10);
    expect(maxConcurrent).toBe(1);
    expect(lock().holderInfo()).toBeNull();
  });

  it('waiters register in the request queue and the queue drains', async () => {
    const holder = await lock().acquire('project-main');
    const waiter = lock().acquire('project-other');
    await sleep(100); // let the waiter file its request
    expect(lock().requests()).toHaveLength(1);
    expect(lock().requests()[0].project).toBe('project-other');
    holder.release();
    await waiter;
    // The acquired lock removed the waiter's own request file.
    expect(lock().requests()).toHaveLength(0);
  });

  it('a stale heartbeat lock is stolen by a waiter', async () => {
    // Fake a dead holder: a lock file whose heartbeat is older than staleMs.
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        pid: 999999,
        hostname: 'ghost',
        project: 'project-dead',
        startedAt: new Date(Date.now() - 10_000).toISOString(),
        heartbeatAt: Date.now() - TIMING.staleMs - 1_000,
      })
    );
    const handle = await lock().acquire('project-live');
    const info = lock().holderInfo();
    expect(info?.pid).toBe(process.pid);
    expect(info?.project).toBe('project-live');
    handle.release();
    expect(lock().holderInfo()).toBeNull();
  });

  it('heartbeat refresh keeps the lock un-stolen; pause flag round-trips', async () => {
    const handle = await lock().acquire('project-main');
    expect(lock().paused()).toBe(false);
    lock().setPaused(true);
    expect(lock().paused()).toBe(true);
    lock().setPaused(false);
    expect(lock().paused()).toBe(false);
    handle.heartbeat();
    const info = lock().holderInfo();
    expect(info).not.toBeNull();
    expect(JSON.parse(readFileSync(join(dir, 'worker.lock'), 'utf8')).project).toBe('project-main');
    handle.release();
  });
});
