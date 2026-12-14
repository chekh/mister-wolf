import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  openSync,
  closeSync,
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
    if (!info || typeof info.pid !== 'number') return null;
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

  private tryAcquire(project: string): WorkerHandle | null {
    this.ensureDir();
    try {
      const fd = openSync(join(this.dir, LOCK_FILE), 'wx');
      const now = Date.now();
      const id = randomBytes(8).toString('hex');
      const info: WorkerLockInfo = {
        id,
        pid: process.pid,
        hostname: hostname(),
        project,
        startedAt: new Date(now).toISOString(),
        heartbeatAt: now,
      };
      try {
        writeFileSync(fd, JSON.stringify(info));
      } finally {
        closeSync(fd);
      }
      return {
        heartbeat: () => this.writeHeartbeat(id, project, info.startedAt),
        release: () => this.releaseOwned(id),
      };
    } catch {
      return null;
    }
  }

  private writeHeartbeat(id: string, project: string, startedAt: string): void {
    // tmp+rename keeps readers from seeing a half-written record.
    const path = join(this.dir, LOCK_FILE);
    const tmp = `${path}.${process.pid}.tmp`;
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
  }

  /** Drop request files of dead pids (crashed waiters never leave the queue otherwise). */
  private dropDeadRequests(): void {
    for (const request of this.requests()) {
      if (!alive(request.pid)) rmSync(requestFile(this.dir, request.pid), { force: true });
    }
  }

  private stale(info: WorkerLockInfo): boolean {
    return (
      Number.isNaN(info.heartbeatAt) || info.heartbeatAt <= 0 || Date.now() - info.heartbeatAt > this.timing.staleMs
    );
  }

  private stealIfStale(): boolean {
    const info = this.holderInfo();
    if (info === null) return true; // lock file unreadable/garbage — treat as freeable
    if (!this.stale(info)) return false;
    // Liveness via process.kill(pid, 0) treats EPERM (a live process of
    // ANOTHER user, not signalable by us) as dead — a known limitation of the
    // machine-per-user approximation ("one worker per OS account", design
    // §4.5); multi-user hosts may transiently double-worker. Accepted for the
    // 3.15.0 prototype.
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
      if (holder !== null && alive(holder.pid) === false) {
        // Holder pid is dead without a stale heartbeat (SIGKILL leaves the
        // file untouched only if the machine crashed; a dead pid is enough).
        rmSync(join(this.dir, LOCK_FILE), { force: true });
        continue;
      }
      if (!this.stealIfStale()) {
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
