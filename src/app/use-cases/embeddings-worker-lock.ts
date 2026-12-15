import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * 3.15.0 phase B (REQ-B5, design §4.5, ADR-4): one indexing worker per machine
 * (approximated by the OS account), in the user-level embeddings directory.
 * Protocol, following the project's memory-lock patterns:
 *   worker.lock        JSON holder record, created with `wx` (atomic)
 *   request-<pid>.json queue entries of waiting processes (polling, no push)
 *   paused.flag        cooperative pause for the running build
 * Holder heartbeat every 5s; a heartbeat older than 30s means a crashed
 * holder — any waiter steals the lock and drops request files of dead pids.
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
  } catch {
    return false;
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

  holderInfo(): WorkerLockInfo | null {
    const info = readJson<WorkerLockInfo>(join(this.dir, LOCK_FILE));
    // A record is only a holder if it can drive the staleness rule: a parsed
    // JSON without a finite heartbeat ({"pid":1}) would otherwise look like a
    // live holder forever. Such a file is corrupt and is handled by mtime.
    if (
      !info ||
      typeof info.pid !== 'number' ||
      typeof info.id !== 'string' ||
      typeof info.heartbeatAt !== 'number' ||
      !Number.isFinite(info.heartbeatAt)
    )
      return null;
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
    const timer = this.startHeartbeat(id, project, info.startedAt);
    return {
      heartbeat: () => this.writeHeartbeat(id, project, info.startedAt),
      release: () => {
        clearInterval(timer);
        this.releaseOwned(id);
      },
    };
  }

  /**
   * Refresh the heartbeat on a timer so a long batch or a cold model load never
   * looks like a crashed holder. The timer stops as soon as the lock is no
   * longer ours: a stolen lock must not be rewritten under the new holder.
   */
  private startHeartbeat(id: string, project: string, startedAt: string): NodeJS.Timeout {
    const timer = setInterval(() => {
      if (!this.writeHeartbeat(id, project, startedAt)) clearInterval(timer);
    }, this.timing.heartbeatMs);
    timer.unref?.();
    return timer;
  }

  private writeHeartbeat(id: string, project: string, startedAt: string): boolean {
    if (this.holderInfo()?.id !== id) return false; // lost or stolen: stop refreshing
    // tmp+rename keeps readers from seeing a half-written record.
    const path = join(this.dir, LOCK_FILE);
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(
        tmp,
        JSON.stringify({
          id,
          pid: process.pid,
          hostname: hostname(),
          project,
          startedAt,
          heartbeatAt: Date.now(),
        } satisfies WorkerLockInfo)
      );
      renameSync(tmp, path);
      return true;
    } catch {
      rmSync(tmp, { force: true });
      return false;
    }
  }

  /** Remove publish temporaries left by processes killed between write and link. */
  private sweepTemporaries(): void {
    for (const name of readdirSync(this.dir)) {
      if (!/^worker\.lock\..+\.tmp$/.test(name)) continue;
      const path = join(this.dir, name);
      try {
        if (Date.now() - statSync(path).mtimeMs > this.timing.staleMs) rmSync(path, { force: true });
      } catch {
        // vanished meanwhile
      }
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

  private stealIfStale(): boolean {
    const info = this.holderInfo();
    if (info === null) {
      // Unreadable or empty lock: either a holder died between creation and the
      // record write (no longer possible: the record is published by an atomic
      // link) or the file is corrupt. Only age proves that nobody is about to
      // finish writing it, so wait out the stale window instead of spinning.
      const path = join(this.dir, LOCK_FILE);
      let ageMs: number;
      try {
        ageMs = Date.now() - statSync(path).mtimeMs;
      } catch {
        return false; // already gone: the next iteration will acquire it
      }
      if (ageMs < this.timing.staleMs) return false;
      try {
        unlinkSync(path);
      } catch {
        return false;
      }
      this.dropDeadRequests();
      return true;
    }
    if (!this.stale(info)) return false;
    // Liveness via process.kill(pid, 0) treats EPERM (a live process of
    // ANOTHER user, not signalable by us) as dead — a known limitation of the
    // machine-per-user approximation ("one worker per OS account", design
    // §4.5); multi-user hosts may transiently double-worker. Accepted for the
    // 3.15.0 prototype. A healthy holder now refreshes on a timer, so a stale
    // record here means a hung or killed process.
    try {
      unlinkSync(join(this.dir, LOCK_FILE));
    } catch {
      return false; // another waiter stole it first
    }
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
      const holder = this.holderInfo();
      const deadHolder = holder !== null && alive(holder.pid) === false;
      if (deadHolder) {
        // Holder pid is dead without a stale heartbeat (SIGKILL leaves the
        // file untouched only if the machine crashed; a dead pid is enough).
        rmSync(join(this.dir, LOCK_FILE), { force: true });
      }
      // Every iteration that made no progress must yield: an unreachable lock
      // costs one poll interval, never a busy loop.
      if (!deadHolder && !this.stealIfStale()) {
        writeFileSync(mine, JSON.stringify({ pid: process.pid, project, requestedAt: new Date().toISOString() }));
        await this.sleep(this.timing.pollMs);
      }
    }
  }

  /** Only the handle whose id is still in the lock file may unlink it. */
  private releaseOwned(id: string): void {
    const info = this.holderInfo();
    if (info !== null && info.id !== id) return; // stolen or replaced meanwhile
    rmSync(join(this.dir, LOCK_FILE), { force: true });
    rmSync(requestFile(this.dir, process.pid), { force: true });
  }

  release(): void {
    const info = this.holderInfo();
    if (info !== null && info.pid !== process.pid) return; // not ours (stolen meanwhile)
    rmSync(join(this.dir, LOCK_FILE), { force: true });
    rmSync(requestFile(this.dir, process.pid), { force: true });
  }
}
