import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import yaml from 'js-yaml';
import { z } from 'zod';
import type { FieldSpec, MemoryType, MemoryTypeDeclaration } from '../../domain/memory-types.js';
import type { WolfConfig } from '../../domain/taxonomy.js';
import { DEFAULT_EMBEDDINGS_CONFIG, resolveEmbeddingsConfig } from '../../domain/embeddings.js';
import type { EmbeddingsConfig } from '../../domain/embeddings.js';
import { getWolfVersion } from '../version.js';
import { configPath } from './project-paths.js';

// union, не discriminatedUnion: у трёх вариантов kind:'string' (required/optional/
// default) один дискриминатор — zod v4 бросает "Duplicate discriminator value"
// при любом fields-блоке project-типа (dogfood task-brief читался как битый конфиг)
const FieldSpecSchema: z.ZodType<FieldSpec> = z.union([
  z.object({ kind: z.literal('string'), required: z.literal(true), min: z.number().int().optional() }),
  z.object({ kind: z.literal('string'), optional: z.literal(true) }),
  z.object({ kind: z.literal('string'), default: z.string() }),
  z.object({ kind: z.literal('string[]'), required: z.literal(true), minItems: z.number().int().optional() }),
  z.object({ kind: z.literal('string[]'), default: z.array(z.string()).optional() }),
  z.object({ kind: z.literal('int'), default: z.number().int().optional() }),
  z.object({ kind: z.literal('enum'), values: z.array(z.string()).min(1), optional: z.literal(true).optional() }),
]);

const ProjectTypeDeclSchema = z.object({
  lifecycle: z.array(z.string()).min(1),
  subdir_thread: z.string().nullable().catch(null),
  subdir_shared: z.string().nullable().catch(null),
  fields: z.record(z.string(), FieldSpecSchema).catch({}),
});

// 3.15.0 phase B (REQ-B6, design §4.10): experimental embeddings block. Any
// junk inside silently yields defaults — the option must not break commands.
const EmbeddingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
    quantization: z.string().optional(),
    resources: z
      .object({
        threads: z.number().int().positive().optional(),
        batch_size: z.number().int().positive().optional(),
        batch_pause_ms: z.number().int().positive().optional(),
        worker_idle_timeout_sec: z.number().int().positive().optional(),
        max_storage_mb: z.number().int().positive().optional(),
      })
      .optional()
      .catch(undefined),
    indexing: z
      .object({
        mode: z.enum(['smart', 'all']).optional(),
        incremental: z.boolean().optional(),
        include: z.array(z.string()).optional(),
      })
      .optional()
      .catch(undefined),
    storage: z
      .object({
        engine: z.enum(['blob', 'vec0']).optional(),
        precision: z.string().optional(),
      })
      .optional()
      .catch(undefined),
    retrieval: z
      .object({
        mode: z.enum(['disabled', 'vector', 'hybrid']).optional(),
        fallback: z.string().optional(),
      })
      .optional()
      .catch(undefined),
  })
  .optional()
  .catch(undefined);

const ConfigFileSchema = z.object({
  // P214 (C7): штамп версии писавшего бинарья; drift-чек легаси-дампов — в validate
  wolf_version: z.string().optional(),
  schema_version: z.number().int().optional().catch(undefined),
  artifact_sources: z.array(z.string()).catch([]),
  memory_types: z
    .object({
      core: z.unknown().optional(),
      project: z.record(z.string(), ProjectTypeDeclSchema).optional().catch({}),
    })
    .optional()
    .catch({}),
  // Ф20/Ф21: классы ошибок + порог паттерна (спека §2.1, §2.2); Ф26: decay TTL-override
  error_class_taxonomy: z.array(z.object({ id: z.string().min(1), match: z.array(z.string()).min(1) })).catch([]),
  learning: z
    .object({
      pattern_threshold: z.number().int().min(1).optional().catch(undefined),
      // Ф26: TTL по типам в СЕССИЯХ (ключ — тип, значение — сессий без срабатывания)
      decay_ttl: z.record(z.string(), z.number().int().min(1)).optional().catch(undefined),
      // E1.2: пороги effectiveness-панели (проценты); битый блок → дефолты
      effectiveness_thresholds: z
        .object({
          noise_ok: z.number().optional(),
          noise_warn: z.number().optional(),
          silent_ok: z.number().optional(),
        })
        .optional()
        .catch(undefined),
    })
    .catch({}),
  // M3: $-прайсы ($/Mtok) и пороги lifecycle-аналитики (D7); битые блоки отбрасываются
  pricing: z
    .record(z.string(), z.object({ input: z.number(), output: z.number(), cache_read: z.number() }))
    .optional()
    .catch(undefined),
  analytics: z
    .object({
      collect: z.boolean().optional().catch(undefined),
      thresholds: z
        .object({
          new_days: z.number().int().min(1).optional(),
          workhorse_uses: z.number().int().min(1).optional(),
        })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
  // P109 (волна 2.12 4.D): мягкий лимит инъекций сессии; отсутствующие/битые
  // ключи = дефолты (§5.iii: старый волк strip'ает блок, новый — дефолты на старом конфиге)
  delivery: z
    .object({
      context_budget_tokens: z.number().int().positive().catch(200_000),
      context_warning_pct: z.number().min(0).catch(20),
    })
    .optional()
    .catch(undefined),
  // 2.13 §5.3: словарь фасетов «характер записи» (7–10 значений). БЕЗ catch:
  // битый блок — громкая ошибка конфига; отсутствие ключа — старые конфиги
  // читаются без ошибок (инвариант iii).
  facets: z
    .object({
      character: z.array(z.string().min(1)).min(7).max(10),
    })
    .optional(),
  // 3.15.0 phase B (REQ-B6): embeddings — экспериментальная секция, битый блок молча даёт дефолты.
  embeddings: EmbeddingsSchema,
});

export class ConfigLoadError extends Error {}

/** E1.2: пороги effectiveness → camelCase, undefined-поля отбрасываются. */
function mapEffectivenessThresholds(t?: {
  noise_ok?: number;
  noise_warn?: number;
  silent_ok?: number;
}): { noiseOk?: number; noiseWarn?: number; silentOk?: number } | undefined {
  if (t === undefined) return undefined;
  const out: { noiseOk?: number; noiseWarn?: number; silentOk?: number } = {};
  if (t.noise_ok !== undefined) out.noiseOk = t.noise_ok;
  if (t.noise_warn !== undefined) out.noiseWarn = t.noise_warn;
  if (t.silent_ok !== undefined) out.silentOk = t.silent_ok;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** M3: analytics.thresholds → camelCase, undefined-поля отбрасываются. */
function mapAnalyticsThresholds(t?: {
  new_days?: number;
  workhorse_uses?: number;
}): { newDays?: number; workhorseUses?: number } | undefined {
  if (t === undefined) return undefined;
  const out: { newDays?: number; workhorseUses?: number } = {};
  if (t.new_days !== undefined) out.newDays = t.new_days;
  if (t.workhorse_uses !== undefined) out.workhorseUses = t.workhorse_uses;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Схема → доменный WolfConfig; единственный маппинг для обоих загрузчиков (P214:
 * раньше async/sync-загрузчики несли две идентичные копии). */
function mapConfigFile(cfg: z.infer<typeof ConfigFileSchema>): WolfConfig {
  const mt = cfg.memory_types ?? {};
  return {
    artifact_sources: cfg.artifact_sources,
    schemaVersion: cfg.schema_version,
    wolfVersion: cfg.wolf_version,
    projectTypes: Object.entries(mt.project ?? {}).map(([name, d]) => ({
      name: name as MemoryType,
      lifecycle: d.lifecycle as MemoryTypeDeclaration['lifecycle'],
      subdirThread: d.subdir_thread,
      subdirShared: d.subdir_shared,
      fields: d.fields,
    })),
    rawCoreBlock: mt.core ?? null,
    errorClassTaxonomy: cfg.error_class_taxonomy,
    pricing: cfg.pricing,
    analytics:
      cfg.analytics === undefined
        ? undefined
        : { collect: cfg.analytics.collect, thresholds: mapAnalyticsThresholds(cfg.analytics.thresholds) },
    learning: {
      patternThreshold: cfg.learning?.pattern_threshold,
      decayTtl: cfg.learning?.decay_ttl,
      effectivenessThresholds: mapEffectivenessThresholds(cfg.learning?.effectiveness_thresholds),
    },
    facets: cfg.facets,
    embeddings: cfg.embeddings === undefined ? undefined : resolveEmbeddingsConfig(cfg.embeddings),
    delivery:
      cfg.delivery === undefined
        ? undefined
        : {
            contextBudgetTokens: cfg.delivery.context_budget_tokens,
            contextWarningPct: cfg.delivery.context_warning_pct,
          },
  };
}

export async function loadWolfConfig(baseDir: string): Promise<WolfConfig | null> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath(baseDir), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (err) {
    throw new ConfigLoadError(`Invalid YAML in ${configPath(baseDir)}: ${err instanceof Error ? err.message : err}`);
  }
  return mapConfigFile(ConfigFileSchema.parse(parsed));
}

/**
 * P104 (A6): процессная мемоизация sync-чтения по mtime+size+ino — sync-yaml-parse уходит
 * с горячего пути телеметрии (паттерн version.ts:5-16; конфиг живёт дольше процесса,
 * поэтому ключ по stat, а не «одно чтение навсегда»). ENOENT кэшируется как stat
 * «файла нет»: появление/изменение файла меняет stat → перечитывается. Ошибки парса
 * (ConfigLoadError) НЕ кэшируются — бросаются как раньше. ino в ключе добавлен после
 * находки 2026-11-20 (remote-сервер): перезапись «того же размера» в пределах одного
 * тика mtime (writeFileAtomic → tmp+rename = новый inode) иначе оставляет устаревшее
 * значение в кэше.
 */
const syncConfigCache = new Map<string, { stat: string; value: WolfConfig | null }>();

export function loadWolfConfigSync(baseDir: string): WolfConfig | null {
  const path = configPath(baseDir);
  let stat: string;
  try {
    const st = fsSync.statSync(path);
    stat = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') stat = 'ENOENT';
    else throw err;
  }
  const hit = syncConfigCache.get(path);
  if (hit !== undefined && hit.stat === stat) return hit.value;
  // stat уже источник истины о существовании: ENOENT → null без повторного чтения
  const value = stat === 'ENOENT' ? null : readWolfConfigSync(path);
  syncConfigCache.set(path, { stat, value });
  return value;
}

/** P109 (4.D): настройки мягкого лимита инъекций — delivery.context_budget_tokens
 * (дефолт 200 000 токенов) и delivery.context_warning_pct (дефолт 20; 0 = выключить
 * предупреждение). Отсутствующий/битый конфиг → дефолты; один вызов на CLI-процесс —
 * процессной мемоизации не требует (в отличие от loadWolfConfigSync для long-lived MCP). */
export function loadDeliverySettings(baseDir: string): {
  contextBudgetTokens: number;
  contextWarningPct: number;
} {
  try {
    const raw = fsSync.readFileSync(configPath(baseDir), 'utf-8');
    const cfg = ConfigFileSchema.parse(yaml.load(raw));
    return {
      contextBudgetTokens: cfg.delivery?.context_budget_tokens ?? 200_000,
      contextWarningPct: cfg.delivery?.context_warning_pct ?? 20,
    };
  } catch {
    return { contextBudgetTokens: 200_000, contextWarningPct: 20 };
  }
}

function readWolfConfigSync(path: string): WolfConfig | null {
  let raw: string;
  try {
    raw = fsSync.readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (err) {
    throw new ConfigLoadError(`Invalid YAML in ${path}: ${err instanceof Error ? err.message : err}`);
  }
  return mapConfigFile(ConfigFileSchema.parse(parsed));
}

/** camelCase → snake_case для вложенных опциональных секций; пустые объекты
 * схлопываются в undefined (js-yaml пропускает undefined-ключи, но `{}` бы написал). */
function renderLearning(l?: WolfConfig['learning']): Record<string, unknown> | undefined {
  if (!l) return undefined;
  const out: Record<string, unknown> = {};
  if (l.patternThreshold !== undefined) out.pattern_threshold = l.patternThreshold;
  if (l.decayTtl !== undefined) out.decay_ttl = l.decayTtl;
  if (l.effectivenessThresholds !== undefined) {
    const e: Record<string, number> = {};
    if (l.effectivenessThresholds.noiseOk !== undefined) e.noise_ok = l.effectivenessThresholds.noiseOk;
    if (l.effectivenessThresholds.noiseWarn !== undefined) e.noise_warn = l.effectivenessThresholds.noiseWarn;
    if (l.effectivenessThresholds.silentOk !== undefined) e.silent_ok = l.effectivenessThresholds.silentOk;
    if (Object.keys(e).length > 0) out.effectiveness_thresholds = e;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function renderAnalytics(a?: WolfConfig['analytics']): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (a?.collect !== undefined) out.collect = a.collect;
  const thresholds: Record<string, number> = {};
  if (a?.thresholds?.newDays !== undefined) thresholds.new_days = a.thresholds.newDays;
  if (a?.thresholds?.workhorseUses !== undefined) thresholds.workhorse_uses = a.thresholds.workhorseUses;
  if (Object.keys(thresholds).length > 0) out.thresholds = thresholds;
  return Object.keys(out).length > 0 ? out : undefined;
}

function renderDelivery(d?: WolfConfig['delivery']): Record<string, number> | undefined {
  if (!d) return undefined;
  const out: Record<string, number> = {};
  if (d.contextBudgetTokens !== undefined) out.context_budget_tokens = d.contextBudgetTokens;
  if (d.contextWarningPct !== undefined) out.context_warning_pct = d.contextWarningPct;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 3.15.0 phase B: the embeddings block round-trips only when the user
 * configured something non-default — an untouched experiment stays invisible
 * in regenerated config files.
 */
function renderEmbeddings(e?: EmbeddingsConfig): Record<string, unknown> | undefined {
  if (e === undefined) return undefined;
  if (JSON.stringify(e) === JSON.stringify(DEFAULT_EMBEDDINGS_CONFIG)) return undefined;
  return {
    enabled: e.enabled,
    provider: e.provider,
    model: e.model,
    quantization: e.quantization,
    resources: {
      threads: e.resources.threads,
      batch_size: e.resources.batchSize,
      batch_pause_ms: e.resources.batchPauseMs,
      worker_idle_timeout_sec: e.resources.workerIdleTimeoutSec,
      max_storage_mb: e.resources.maxStorageMb,
    },
    indexing: {
      mode: e.indexing.mode,
      incremental: e.indexing.incremental,
      include: [...e.indexing.include],
    },
    storage: { engine: e.storage.engine, precision: e.storage.precision },
    retrieval: { mode: e.retrieval.mode, fallback: e.retrieval.fallback },
  };
}

/**
 * P214 (C7/C8): конфиг без дампа memory_types.core (~570 строк канона) — вместо
 * него top-level `wolf_version`-штамп; drift легаси-дампов ловит validate.
 * Полный round-trip всех секций (фикс M8): pricing/analytics/learning/facets/
 * delivery/project переживают regenerate. Пустые секции опускаются целиком.
 */
export function renderConfigYaml(existing: WolfConfig | null): string {
  const doc: Record<string, unknown> = {
    wolf_version: getWolfVersion(),
    schema_version: existing?.schemaVersion,
    artifact_sources: existing?.artifact_sources ?? [],
    error_class_taxonomy:
      existing?.errorClassTaxonomy !== undefined && existing.errorClassTaxonomy.length > 0
        ? existing.errorClassTaxonomy
        : undefined,
    learning: renderLearning(existing?.learning),
    pricing: existing?.pricing,
    analytics: renderAnalytics(existing?.analytics),
    facets: existing?.facets,
    embeddings: renderEmbeddings(existing?.embeddings),
    delivery: renderDelivery(existing?.delivery),
  };
  const projectTypes = existing?.projectTypes ?? [];
  if (projectTypes.length > 0) {
    doc.memory_types = {
      project: Object.fromEntries(
        projectTypes.map((p) => [
          p.name,
          {
            lifecycle: p.lifecycle,
            subdir_thread: p.subdirThread,
            subdir_shared: p.subdirShared,
            fields: p.fields ?? {},
          },
        ])
      ),
    };
  }
  return yaml.dump(doc, { sortKeys: false });
}
