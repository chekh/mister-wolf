import { collectiveMemory } from '../app/use-cases/collective-memory.js';
import { stewardAssignment } from '../adapters/fs/steward-assignment.js';
import { steward } from '../app/use-cases/steward.js';
import { MarkdownMemoryStore } from '../adapters/fs/markdown-memory-store.js';
import { JsonlEventLog } from '../adapters/fs/jsonl-event-log.js';
import { SQLiteSearchIndex } from '../adapters/sqlite/sqlite-search-index.js';
import { SystemClock } from '../adapters/fs/system-clock.js';
import { HashIdGenerator } from '../adapters/fs/hash-id-generator.js';
import { FsProjectInitializer } from '../adapters/fs/fs-project-initializer.js';
import { FsFileSystem } from '../adapters/fs/fs-file-system.js';
import { HeuristicProjectScanner } from '../adapters/fs/heuristic-project-scanner.js';
import {
  eventsPath,
  indexPath,
  relationsPath,
  memoryDir,
  cacheDir,
  vectorsPath,
} from '../adapters/fs/project-paths.js';
import { JsonlRelationLog } from '../adapters/fs/jsonl-relation-log.js';
import { FsMemoryLock } from '../adapters/fs/memory-lock.js';
import { loadWolfConfigSync } from '../adapters/fs/config-file.js';
import { resolveMemoryRoot } from '../adapters/fs/memory-root.js';
import { mergeTaxonomy } from '../domain/taxonomy.js';
import { CORE_TAXONOMY, type MemoryTypeDeclaration } from '../domain/memory-types.js';
import { ProjectsRegistry } from '../adapters/fs/projects-registry.js';
import { readSchemaVersionSync } from '../adapters/fs/schema-version.js';
import { wolfUserConfigDir } from '../adapters/fs/user-config.js';
import { existsSync } from 'fs';
import { join } from 'path';
import { DocumentKnowledgeIndex } from '../adapters/sqlite/document-knowledge-index.js';
import { SqliteVectorStore } from '../adapters/sqlite/sqlite-vector-store.js';
import { WikiIndex } from '../adapters/sqlite/wiki-index.js';
import {
  OnnxEmbeddingProvider,
  EMBEDDING_DIM,
  embeddingModelDir,
} from '../adapters/embeddings/onnx-embedding-provider.js';
import { EmbeddingsWorkerLock } from '../app/use-cases/embeddings-worker-lock.js';
import { DEFAULT_EMBEDDINGS_CONFIG } from '../domain/embeddings.js';
import type { DeliveryAdmission } from '../app/use-cases/memory-delivery-admission.js';
import { processGuidance, reviewHint } from '../app/use-cases/process-guidance.js';
import { transfer } from '../app/use-cases/work-transfer.js';
import { resolveCreatedBy } from '../domain/actor.js';
import { AgentWiki } from '../app/use-cases/agent-wiki.js';
import { ProjectKnowledge } from '../app/use-cases/project-knowledge.js';

/** Все декларации (core + project) из config.yaml; при ошибке загрузки — только core. */
function loadDeclarations(baseDir: string): readonly MemoryTypeDeclaration[] {
  try {
    return [...mergeTaxonomy(loadWolfConfigSync(baseDir)).types.values()];
  } catch {
    return CORE_TAXONOMY;
  }
}

/**
 * P331/2.14 §8.2: самолечение реестра — cwd с `.wolf/memory/` и без записи в
 * реестре получает её при любой команде, строящей контейнер (перенос клонированием:
 * реестр — локальный индекс, пересобирается сам). Sync + best-effort: ошибки
 * проглатываем — самолечение не должно ронять команду; изоляция тестов — env
 * (XDG/WOLF_SANDBOX в wolfUserConfigDir).
 */
function selfHealRegistry(baseDir: string): void {
  try {
    if (!existsSync(join(baseDir, '.wolf', 'memory'))) return;
    const version = readSchemaVersionSync(baseDir);
    if (version === null) return; // память без config.yaml — полу-инициализация, её подсветит doctor
    new ProjectsRegistry(wolfUserConfigDir()).registerIfAbsentSync(baseDir, version);
  } catch {
    // best-effort
  }
}

export function createCliContainer(baseDir: string) {
  selfHealRegistry(baseDir);
  const mem = resolveMemoryRoot(baseDir);
  const fs = new FsFileSystem();
  // P300/2.14 §5.2: log создаётся раньше store (точка ребейза для P331)
  const log = new JsonlEventLog(eventsPath(mem.root));
  const deps = {
    store: new MarkdownMemoryStore(mem.root, undefined, log),
    log,
    index: new SQLiteSearchIndex(indexPath(mem.root)),
    relations: new JsonlRelationLog(relationsPath(mem.root)),
    clock: new SystemClock(),
    idGen: new HashIdGenerator(),
    initializer: new FsProjectInitializer(),
    fs,
    scanner: new HeuristicProjectScanner(fs),
    lock: new FsMemoryLock(memoryDir(mem.root)),
    declarations: loadDeclarations(mem.root),
    memoryRoot: mem.root,
    worktree: mem.worktree,
  };
  const documents = new DocumentKnowledgeIndex(
    join(cacheDir(mem.root), `knowledge-v1-${mem.worktree ?? 'main'}.sqlite`)
  );
  const pages = new AgentWiki(
    baseDir,
    new WikiIndex(join(memoryDir(mem.root), 'wiki.sqlite')),
    documents,
    deps.store,
    fs
  );
  // 3.15.0 phase B (REQ-B1/B8): embeddings wiring is lazy and cheap — the
  // provider object never imports onnxruntime-node at construction, so a base
  // install without optional dependencies boots exactly as before.
  const embeddingsConfig = loadWolfConfigSync(mem.root)?.embeddings ?? DEFAULT_EMBEDDINGS_CONFIG;
  const vectors = {
    config: embeddingsConfig,
    store: new SqliteVectorStore(vectorsPath(mem.root, mem.worktree), {
      model: embeddingsConfig.model,
      dim: EMBEDDING_DIM,
    }),
    provider: new OnnxEmbeddingProvider({
      model: embeddingsConfig.model,
      quantization: embeddingsConfig.quantization,
      threads: embeddingsConfig.resources.threads,
      batchSize: embeddingsConfig.resources.batchSize,
      batchDelayMs: embeddingsConfig.resources.batchPauseMs,
      modelDir: () => embeddingModelDir(wolfUserConfigDir(), embeddingsConfig.model, embeddingsConfig.quantization),
    }),
    tryLease: () => {
      try {
        return new EmbeddingsWorkerLock(join(wolfUserConfigDir(), 'embeddings')).tryAcquire(mem.root);
      } catch {
        return null;
      }
    },
    paused: () => {
      try {
        return new EmbeddingsWorkerLock(join(wolfUserConfigDir(), 'embeddings')).paused();
      } catch {
        return false; // no user config dir → no pause flag possible
      }
    },
  };
  const knowledge = new ProjectKnowledge(baseDir, { ...deps, documents, wiki: pages, vectors });
  const wiki = collectiveMemory(
    pages,
    knowledge,
    (input) =>
      steward(
        {
          wiki: pages,
          assignment: stewardAssignment(memoryDir(mem.root), deps.lock),
          store: deps.store,
          refresh: () => knowledge.refresh(),
          learning: { signals: deps.index, config: loadWolfConfigSync(mem.root) },
          env: process.env,
        },
        input
      ),
    (input) => transfer(deps, input, resolveCreatedBy(undefined, process.env, 'agent:lead'))
  );
  return {
    ...deps,
    documents,
    knowledge,
    wiki,
    pages,
    vectors,
    wikiIndex: pages.index,
    guidance: (topic?: string, thread?: string, admission?: DeliveryAdmission) =>
      processGuidance({ ...deps, baseDir, pages, wiki: pages.index, wikiChannel: wiki }, topic, thread, admission),
    reviewHint: () => reviewHint(wiki),
  };
}
