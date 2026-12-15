import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

  it('a corrupt lock does not hang acquire: it is cleared once stale', async () => {
    writeFileSync(join(dir, 'worker.lock'), 'not-json');
    const old = new Date(Date.now() - 10_000);
    utimesSync(join(dir, 'worker.lock'), old, old);
    const handle = await lock().acquire('project-live');
    expect(lock().holderInfo()?.project).toBe('project-live');
    handle.release();
    expect(lock().holderInfo()).toBeNull();
  });

  it('a fresh corrupt lock costs poll intervals, not a busy loop', async () => {
    writeFileSync(join(dir, 'worker.lock'), '');
    const started = Date.now();
    const cpuBefore = process.cpuUsage();
    const handle = await lock().acquire('project-live');
    const elapsed = Date.now() - started;
    const cpu = process.cpuUsage(cpuBefore);
    // One stale window of waiting, and the CPU time spent is negligible.
    expect(elapsed).toBeGreaterThanOrEqual(TIMING.staleMs);
    expect(cpu.user + cpu.system).toBeLessThan(300_000);
    expect(lock().holderInfo()?.project).toBe('project-live');
    handle.release();
  });

  it('the holder refreshes its heartbeat on a timer, without a manual call', async () => {
    const handle = await lock({ heartbeatMs: 50 }).acquire('project-main');
    const first = lock().holderInfo()!.heartbeatAt;
    await sleep(200);
    const second = lock().holderInfo()!.heartbeatAt;
    expect(second).toBeGreaterThan(first);
    handle.release();
  });

  it('a parsed lock without a usable heartbeat is treated as corrupt', async () => {
    writeFileSync(join(dir, 'worker.lock'), JSON.stringify({ pid: process.pid }));
    const old = new Date(Date.now() - 10_000);
    utimesSync(join(dir, 'worker.lock'), old, old);
    const handle = await lock().acquire('project-live');
    expect(lock().holderInfo()?.project).toBe('project-live');
    handle.release();
  });

  it('a stale heartbeat of a live pid is stolen after the stale window', async () => {
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        id: 'old-holder',
        pid: process.pid,
        hostname: 'here',
        project: 'project-old',
        startedAt: new Date(Date.now() - 10_000).toISOString(),
        heartbeatAt: Date.now() - TIMING.staleMs - 1_000,
      })
    );
    const handle = await lock().acquire('project-new');
    expect(lock().holderInfo()?.project).toBe('project-new');
    handle.release();
  });

  it('an orphaned publish temporary is cleaned on the next acquire', async () => {
    const orphan = join(dir, 'worker.lock.12345.deadbeef.tmp');
    writeFileSync(orphan, '{}');
    const old = new Date(Date.now() - 10_000);
    utimesSync(orphan, old, old);
    const handle = await lock().acquire('project-main');
    expect(existsSync(orphan)).toBe(false);
    handle.release();
  });

  it('a stolen lock is never overwritten by the previous holder', async () => {
    const handle = await lock({ heartbeatMs: 50 }).acquire('project-main');
    // Another process takes the lock over while the first one is still alive.
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        id: 'foreign',
        pid: process.pid,
        hostname: 'other',
        project: 'project-other',
        startedAt: new Date().toISOString(),
        heartbeatAt: Date.now(),
      })
    );
    await sleep(200);
    expect(lock().holderInfo()?.id).toBe('foreign');
    handle.heartbeat();
    handle.release();
    expect(lock().holderInfo()?.id).toBe('foreign');
  });

  it('tryAcquire recovers an abandoned stale lock and leaves live holders alone', () => {
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        id: 'dead-holder',
        pid: 999999,
        hostname: 'ghost',
        project: 'project-dead',
        startedAt: new Date(Date.now() - 10_000).toISOString(),
        heartbeatAt: Date.now() - TIMING.staleMs - 1_000,
      })
    );
    const recovered = lock().tryAcquire('project-recovered');
    expect(recovered).not.toBeNull();
    try {
      expect(lock().holderInfo()?.project).toBe('project-recovered');
      expect(lock().tryAcquire('project-other')).toBeNull();
      expect(lock().holderInfo()?.project).toBe('project-recovered');
    } finally {
      recovered?.release();
    }
    expect(lock().holderInfo()).toBeNull();
  });

  it('a lock with an implausible future heartbeat is treated as corrupt and recovered', () => {
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        id: 'future-holder',
        pid: process.pid,
        hostname: 'here',
        project: 'project-future',
        startedAt: new Date().toISOString(),
        heartbeatAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      })
    );
    const old = new Date(Date.now() - 10_000);
    utimesSync(join(dir, 'worker.lock'), old, old);
    const handle = lock().tryAcquire('project-recovered');
    expect(handle).not.toBeNull();
    expect(lock().holderInfo()?.project).toBe('project-recovered');
    handle?.release();
  });

  it('replacing the lock file stops the old heartbeat sidecar from affecting the new holder', async () => {
    const handle = await lock({ heartbeatMs: 50 }).tryAcquire('project-old');
    expect(handle).not.toBeNull();
    handle?.heartbeat();
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        id: 'foreign',
        pid: process.pid,
        hostname: 'other',
        project: 'project-other',
        startedAt: new Date().toISOString(),
        heartbeatAt: Date.now(),
      })
    );
    await sleep(120);
    expect(lock().holderInfo()?.id).toBe('foreign');
    handle?.release();
    expect(lock().holderInfo()?.id).toBe('foreign');
    expect(JSON.parse(readFileSync(join(dir, 'worker.lock'), 'utf8')).id).toBe('foreign');
  });
});
