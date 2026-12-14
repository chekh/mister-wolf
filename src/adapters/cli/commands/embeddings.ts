import { statSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { createCliContainer } from '../../../bootstrap/container.js';
import { removeSqliteFiles } from '../../../adapters/sqlite/sqlite-connection.js';
import { vectorsPath } from '../../../adapters/fs/project-paths.js';
import { wolfUserConfigDir } from '../../../adapters/fs/user-config.js';
import { ensureModelFiles, missingModelFiles } from '../../../adapters/embeddings/model-files.js';
import {
  EMBEDDING_DIM,
  onnxRuntimeAvailable,
  ProviderUnavailableError,
} from '../../../adapters/embeddings/onnx-embedding-provider.js';
import { EmbeddingsWorkerLock } from '../../../app/use-cases/embeddings-worker-lock.js';
import { buildVectorIndex } from '../../../app/use-cases/vector-indexer.js';
import type { EmbeddingsConfig } from '../../../domain/embeddings.js';
import { UserFacingError } from '../../../domain/errors.js';
import { safeCwd } from '../cli-entry.js';

/**
 * 3.15.0 phase B (REQ-B7, design §4.9): `wolf embeddings status|build|pause|
 * resume|rebuild|purge`. status is read-only (lock files are read, not
 * written); build/rebuild hold the machine-level worker lock; purge deletes
 * ONLY the vector cache database — knowledge files are never touched.
 */

function userDir(): string {
  try {
    return wolfUserConfigDir();
  } catch {
    throw new UserFacingError(
      'Cannot resolve the Wolf user config directory (WOLF_SANDBOX/XDG_CONFIG_HOME/HOME are unset) — embeddings cannot place model files or locks.'
    );
  }
}

function modelDir(config: EmbeddingsConfig): string {
  return join(userDir(), 'models', ...config.model.split('/'), config.quantization);
}

async function ensureModel(config: EmbeddingsConfig): Promise<void> {
  const missing = missingModelFiles(modelDir(config));
  if (missing.length === 0) return;
  await ensureModelFiles(userDir(), config.model, config.quantization, (line) => console.error(line));
}

/** Design §4.7 step 3: load the provider lazily; absent → clear instructions, exit 1. */
async function ensureRuntime(config: EmbeddingsConfig): Promise<void> {
  if (config.storage.engine === 'vec0') {
    // ADR-3: accepted in config, rejected at use time — outside 3.15.0.
    throw new UserFacingError(
      'embeddings.storage.engine=vec0 is outside 3.15.0: the only engine is "blob". Set storage.engine: blob.'
    );
  }
  if (!(await onnxRuntimeAvailable())) {
    throw new ProviderUnavailableError(
      'the onnxruntime-node package is not installed (install it first, then run "wolf embeddings build" to fetch the model files)'
    );
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function embeddingsCommand(): Command {
  const command = new Command('embeddings').description(
    'Optional vector search over the intelligence layer (experimental, off by default)'
  );

  command
    .command('status')
    .description('Show embeddings availability, vector store and worker state')
    .action(async () => {
      const container = createCliContainer(safeCwd());
      const config = container.vectors.config;
      const file = vectorsPath(container.memoryRoot, container.worktree);
      const lock = new EmbeddingsWorkerLock(join(userDir(), 'embeddings'));
      const runtimeAvailable = (await onnxRuntimeAvailable()) && missingModelFiles(modelDir(config)).length === 0;
      let storage: {
        fragments: number;
        bytes: number;
        schemaVersion: number | null;
        model: string | null;
        lastBuildAt: string | null;
      };
      let corrupt = false;
      try {
        const stats = container.vectors.store.stats();
        storage = {
          fragments: stats.fragments,
          bytes: stats.bytes,
          schemaVersion: stats.schemaVersion,
          model: stats.model,
          lastBuildAt: stats.lastBuildAt,
        };
      } catch {
        // Corrupt/foreign base: status reports it, rebuild recreates the file (REQ-B3).
        corrupt = true;
        storage = { fragments: 0, bytes: 0, schemaVersion: null, model: null, lastBuildAt: null };
      }
      const holder = lock.holderInfo();
      const workerState =
        holder === null ? 'absent' : Date.now() - holder.heartbeatAt > lock.timing.staleMs ? 'idle' : 'running';
      console.log(
        JSON.stringify(
          {
            enabled: config.enabled,
            provider: { available: runtimeAvailable, model: config.model, dim: EMBEDDING_DIM },
            storage: {
              path: file,
              sizeMb: storage.bytes / 1024 / 1024,
              ...storage,
              ...(corrupt ? { corrupt: true } : {}),
            },
            worker: {
              state: workerState,
              ...(holder ? { pid: holder.pid, heartbeatAgeMs: Date.now() - holder.heartbeatAt } : {}),
              queue: lock.requests().length,
            },
            paused: lock.paused(),
            lastBuildAt: storage.lastBuildAt,
          },
          null,
          2
        )
      );
    });

  command
    .command('build')
    .description('Incrementally index the intelligence layer (fetches the model on first run)')
    .option('--worker', 'Stay resident after the build; exit on the idle timeout or when another project waits', false)
    .action(async (options: { worker?: boolean }) => {
      const container = createCliContainer(safeCwd());
      const config = container.vectors.config;
      const file = vectorsPath(container.memoryRoot, container.worktree);
      const lock = new EmbeddingsWorkerLock(join(userDir(), 'embeddings'));
      await ensureRuntime(config);
      await ensureModel(config);
      // Doc fragments come from the document index (§4.6) — make it current first.
      await container.knowledge.refresh();
      const build = () =>
        buildVectorIndex(
          {
            store: container.store,
            index: container.index,
            wiki: container.pages.index,
            documents: container.documents,
          },
          {
            provider: container.vectors.provider,
            vectorStore: container.vectors.store,
            vectorStoreBytes: () => fileSize(file),
            lock,
            project: container.memoryRoot,
            config,
            log: (line) => console.error(line),
          }
        );
      let result = await build();
      if (options.worker === true) {
        // Resident mode (ADR-4): serve repeat requests for the own project;
        // release the machine as soon as a foreign project waits; exit on idle.
        const deadline = Date.now() + config.resources.workerIdleTimeoutSec * 1000;
        while (Date.now() < deadline) {
          const requests = lock.requests();
          if (requests.some((r) => r.project !== container.memoryRoot)) break;
          if (requests.some((r) => r.project === container.memoryRoot)) {
            result = await build();
            continue;
          }
          await sleep(lock.timing.pollMs);
        }
      }
      console.log(JSON.stringify(result, null, 2));
    });

  command
    .command('rebuild')
    .description('Purge the vector base and build from scratch')
    .action(async () => {
      const container = createCliContainer(safeCwd());
      const config = container.vectors.config;
      const file = vectorsPath(container.memoryRoot, container.worktree);
      const lock = new EmbeddingsWorkerLock(join(userDir(), 'embeddings'));
      await ensureRuntime(config);
      await ensureModel(config);
      await container.knowledge.refresh();
      // Design §4.9: rebuild = purge + build with a fresh model session; a base
      // for another model/dim is replaced here without a mismatch error.
      removeSqliteFiles(file);
      const result = await buildVectorIndex(
        { store: container.store, index: container.index, wiki: container.pages.index, documents: container.documents },
        {
          provider: container.vectors.provider,
          vectorStore: container.vectors.store,
          vectorStoreBytes: () => fileSize(file),
          lock,
          project: container.memoryRoot,
          config,
          log: (line) => console.error(line),
          incremental: false,
        }
      );
      console.log(JSON.stringify(result, null, 2));
    });

  command
    .command('pause')
    .description('Create the cooperative pause flag (a running build stops at the batch edge)')
    .action(async () => {
      const lock = new EmbeddingsWorkerLock(join(userDir(), 'embeddings'));
      lock.setPaused(true);
      console.log(JSON.stringify({ paused: true, workerStillRunning: lock.holderInfo() !== null }, null, 2));
    });

  command
    .command('resume')
    .description('Remove the pause flag (the next build continues incrementally)')
    .action(async () => {
      const lock = new EmbeddingsWorkerLock(join(userDir(), 'embeddings'));
      lock.setPaused(false);
      console.log(JSON.stringify({ paused: false }, null, 2));
    });

  command
    .command('purge')
    .description('Delete the vector cache database (knowledge is not touched)')
    .action(async () => {
      const container = createCliContainer(safeCwd());
      const file = vectorsPath(container.memoryRoot, container.worktree);
      const removed = fileSize(file);
      removeSqliteFiles(file);
      console.log(JSON.stringify({ removed }, null, 2));
    });

  return command;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
