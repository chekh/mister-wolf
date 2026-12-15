import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * 3.15.0 phase B (REQ-B5, design §4.5, ADR-4): one indexing worker per machine
 * (approximated by the OS account), in the user-level embeddings directory.
 * Protocol, following the project's memory-lock patterns:
 *   worker.lock            immutable JSON holder record, published atomically
 *                          (`link`; `wx` fallback), never rewritten in place
 *   heartbeat-<id>.json    holder-specific heartbeat sidecar (tmp+rename)
 *   request-<pid>.json     queue entries of waiting processes (polling, no push)
 *   reclaim-<pid>-<hex>.json  short-lived quarantine for stale-lock recovery
 *   paused.flag            cooperative pause for the running build
 * Holder heartbeat every 5s; a stale heartbeat, a dead pid or an aged corrupt
 * file (mtime rule) lets a waiter reclaim the lock. Recovery moves the lock to
 * quarantine, re-validates the captured record and restores a fresh lock with
 * a non-overwriting link instead of deleting it. EPERM counts as alive (a
 * process of another user), matching the per-account approximation.
 */

export interface WorkerLockTiming {
  heartbeatMs: number;
  staleMs: number;
  pollMs: number;
  idleTimeoutMs: number;
}

export const DEFAULT_WORKER_TIMING: WorkerLockTiming = {
  heartbeatMs: 5_000,
  staleMs: 30_000,
  pollMs: 250,
  idleTimeoutMs: 60_000,
};

export interface WorkerLockInfo {
  /** Random handle identity: release() must not unlink a lock this handle no longer owns. */
  id: string;
  pid: number;
  hostname: string;
  project: string;
  startedAt: string;
  heartbeatAt: number;
}

export interface WorkerRequest {
  pid: number;
  project: string;
  requestedAt: string;
}

export interface WorkerHandle {
  /** Refresh holder heartbeat (tmp+rename); call at least every staleMs/2. */
  heartbeat(): void;
  release(): void;
}

const LOCK_FILE = 'worker.lock';
const PAUSED_FILE = 'paused.flag';

function requestFile(dir: string, pid: number): string {
  return join(dir, `request-${pid}.json`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export class EmbeddingsWorkerLock {
  readonly dir: string;
  readonly timing: WorkerLockTiming;

  constructor(dir: string, timing: Partial<WorkerLockTiming> = {}) {
    this.dir = dir;
    this.timing = { ...DEFAULT_WORKER_TIMING, ...timing };
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true });
  }

  private heartbeatPath(id: string): string {
    return join(this.dir, `heartbeat-${encodeURIComponent(id)}.json`);
  }

  holderInfo(): WorkerLockInfo | null {
    return this.holderInfoFromPath(join(this.dir, LOCK_FILE));
  }

  private holderInfoFromPath(path: string): WorkerLockInfo | null {
    const info = readJson<WorkerLockInfo>(path);
    // A record is only a holder if it can drive the staleness rule: a parsed
    // JSON without a finite, sane heartbeat ({"pid":1} or a far-future value)
    // would otherwise look like a live holder forever. Such a file is corrupt
    // and is handled by mtime.
    if (
      !info ||
      !Number.isInteger(info.pid) ||
      info.pid <= 0 ||
      typeof info.id !== 'string' ||
      typeof info.heartbeatAt !== 'number' ||
      !Number.isFinite(info.heartbeatAt) ||
      info.heartbeatAt > Date.now() + this.timing.staleMs
    )
      return null;
    // The lock record is published once and never rewritten by the holder: a
    // fresh heartbeat is kept in a holder-specific sidecar, so a holder whose
    // lock was stolen cannot overwrite the new holder's record.
    const beat = readJson<{ id: string; heartbeatAt: number }>(this.heartbeatPath(info.id));
    if (
      beat &&
      beat.id === info.id &&
      typeof beat.heartbeatAt === 'number' &&
      Number.isFinite(beat.heartbeatAt) &&
      beat.heartbeatAt > info.heartbeatAt &&
      beat.heartbeatAt <= Date.now() + this.timing.staleMs
    )
      return { ...info, heartbeatAt: beat.heartbeatAt };
    return info;
  }

  requests(): WorkerRequest[] {
    this.ensureDir();
    return readdirSync(this.dir)
      .filter((name) => /^request-\d+\.json$/.test(name))
      .map((name) => readJson<WorkerRequest>(join(this.dir, name)))
      .filter((r): r is WorkerRequest => r !== null)
      .sort((a, b) => (a.requestedAt === b.requestedAt ? a.pid - b.pid : a.requestedAt < b.requestedAt ? -1 : 1));
  }

  paused(): boolean {
    return existsSync(join(this.dir, PAUSED_FILE));
  }

  setPaused(paused: boolean): void {
    this.ensureDir();
    if (paused) writeFileSync(join(this.dir, PAUSED_FILE), new Date().toISOString());
    else rmSync(join(this.dir, PAUSED_FILE), { force: true });
  }

  tryAcquire(project: string): WorkerHandle | null {
    const first = this.publish(project);
    if (first || !this.stealIfStale()) return first;
    return this.publish(project);
  }

  private publish(project: string): WorkerHandle | null {
    this.ensureDir();
    const path = join(this.dir, LOCK_FILE);
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    const info: WorkerLockInfo = {
      id,
      pid: process.pid,
      hostname: hostname(),
      project,
      startedAt: new Date(now).toISOString(),
      heartbeatAt: now,
    };
    // Write the record first and publish it with an atomic hard link: a reader
    // must never observe an empty lock file. `link` raises EEXIST when another
    // holder won, which is exactly the non-blocking "busy" answer.
    const tmp = join(this.dir, `worker.lock.${process.pid}.${id}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(info));
      linkSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      // A filesystem without hard links cannot publish this way: fall back to
      // an exclusive create. The record is written right after; a reader that
      // catches the tiny window treats the file as corrupt (mtime rule).
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      try {
        writeFileSync(path, JSON.stringify(info), { flag: 'wx' });
      } catch {
        return null;
      }
    }
    rmSync(tmp, { force: true });
    this.sweepTemporaries();
    const timer = this.startHeartbeat(id);
    return {
      heartbeat: () => {
        this.writeHeartbeat(id);
      },
      release: () => {
        clearInterval(timer);
        this.releaseOwned(id);
      },
    };
  }

  /**
   * Refresh the heartbeat on a timer so a long batch or a cold model load never
   * looks like a crashed holder. The timer stops only when the lock is no
   * longer ours; transient sidecar write errors are retried on the next tick.
   */
  private startHeartbeat(id: string): NodeJS.Timeout {
    const timer = setInterval(() => {
      if (this.writeHeartbeat(id) === 'lost') clearInterval(timer);
    }, this.timing.heartbeatMs);
    timer.unref?.();
    return timer;
  }

  private writeHeartbeat(id: string): 'ok' | 'lost' | 'error' {
    const current = this.holderInfo();
    if (current === null) return 'error'; // temporary quarantine/restore gap or corrupt record: retry
    if (current.id !== id) return 'lost'; // taken over by another holder: stop refreshing
    // The sidecar is keyed by the holder id and written via tmp+rename, so a
    // stale holder can never replace another holder's lock record.
    const path = this.heartbeatPath(id);
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ id, heartbeatAt: Date.now() }));
      renameSync(tmp, path);
      return 'ok';
    } catch {
      rmSync(tmp, { force: true });
      return 'error';
    }
  }

  private removeIfOld(path: string): void {
    try {
      if (Date.now() - statSync(path).mtimeMs > this.timing.staleMs) rmSync(path, { force: true });
    } catch {
      // vanished meanwhile
    }
  }

  /** Remove publish/heartbeat temporaries, orphan heartbeats and old quarantines. */
  private sweepTemporaries(): void {
    const current = this.holderInfo();
    const currentHeartbeat = current ? this.heartbeatPath(current.id) : null;
    for (const name of readdirSync(this.dir)) {
      const path = join(this.dir, name);
      if (/^heartbeat-.+\.json$/.test(name)) {
        if (path !== currentHeartbeat) this.removeIfOld(path);
        continue;
      }
      if (
        !/^worker\.lock\..+\.tmp$/.test(name) &&
        !/^heartbeat-.+\.json\.\d+\.tmp$/.test(name) &&
        !/^reclaim-\d+-[a-f0-9]+\.json$/.test(name)
      )
        continue;
      this.removeIfOld(path);
    }
  }

  /** Drop request files of dead pids (crashed waiters never leave the queue otherwise). */
  private dropDeadRequests(): void {
    for (const request of this.requests()) {
      if (!alive(request.pid)) rmSync(requestFile(this.dir, request.pid), { force: true });
    }
    this.sweepTemporaries();
  }

  private stale(info: WorkerLockInfo): boolean {
    return (
      Number.isNaN(info.heartbeatAt) || info.heartbeatAt <= 0 || Date.now() - info.heartbeatAt > this.timing.staleMs
    );
  }

  private reclaimable(path: string): boolean {
    const info = this.holderInfoFromPath(path);
    if (info === null) {
      // Unreadable or empty lock: only age proves that nobody is about to
      // finish writing it, so wait out the stale window instead of spinning.
      try {
        return Date.now() - Number(statSync(path).mtimeMs) >= this.timing.staleMs;
      } catch {
        return false;
      }
    }
    return this.stale(info) || !alive(info.pid);
  }

  private quarantineLock(path: string): string | null {
    const held = join(this.dir, `reclaim-${process.pid}-${randomBytes(4).toString('hex')}.json`);
    try {
      renameSync(path, held);
      return held;
    } catch {
      return null; // already gone: another waiter transitioned it first
    }
  }

  private restoreQuarantined(held: string, path: string): void {
    try {
      linkSync(held, path);
    } catch {
      // Accepted residual: a newer holder published during the quarantine/restore
      // gap, so its lock is kept here. The captured holder learns it lost
      // ownership on its next heartbeat tick; the gap is bounded by this
      // synchronous restore and never overwrites the newer lock.
    }
    rmSync(held, { force: true });
  }

  private stealIfStale(): boolean {
    const path = join(this.dir, LOCK_FILE);
    if (!this.reclaimable(path)) return false;
    // Move the lock to a unique quarantine path first, then validate what was
    // actually captured: a slow waiter may have moved a fresh lock published
    // by another process between the check and the rename. Restore such a lock
    // with a non-overwriting link instead of deleting it.
    const held = this.quarantineLock(path);
    if (held === null) return false;
    if (!this.reclaimable(held)) {
      this.restoreQuarantined(held, path);
      return false;
    }
    rmSync(held, { force: true });
    this.dropDeadRequests();
    return true;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Acquire the machine-level worker lock: try `wx`, steal a stale holder,
   * otherwise enqueue own request and poll. The returned handle must be
   * heartbeat()-refreshed during long builds and released afterwards.
   */
  async acquire(project: string): Promise<WorkerHandle> {
    this.ensureDir();
    const mine = requestFile(this.dir, process.pid);
    for (;;) {
      const handle = this.tryAcquire(project);
      if (handle !== null) {
        rmSync(mine, { force: true });
        return handle;
      }
      // tryAcquire already made one bounded recovery attempt.
      writeFileSync(mine, JSON.stringify({ pid: process.pid, project, requestedAt: new Date().toISOString() }));
      await this.sleep(this.timing.pollMs);
    }
  }

  /** Only the handle whose id is still in the lock file may remove it. */
  private releaseOwned(id: string): void {
    rmSync(this.heartbeatPath(id), { force: true });
    const path = join(this.dir, LOCK_FILE);
    const current = this.holderInfoFromPath(path);
    if (current !== null && current.id === id) {
      const held = this.quarantineLock(path);
      if (held !== null) {
        const captured = this.holderInfoFromPath(held);
        if (captured !== null && captured.id === id) rmSync(held, { force: true });
        else this.restoreQuarantined(held, path);
      }
    }
    rmSync(requestFile(this.dir, process.pid), { force: true });
  }

  release(): void {
    const info = this.holderInfo();
    if (info !== null && info.pid === process.pid) this.releaseOwned(info.id);
    else rmSync(requestFile(this.dir, process.pid), { force: true });
  }
}
