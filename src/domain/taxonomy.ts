import { CORE_TAXONOMY, MemoryType, MemoryTypeDeclaration, MemoryStatus } from './memory-types.js';
import { ALLOWED_TRANSITIONS } from './governance.js';
import type { PricingTable } from './pricing.js';
import type { LearningMode } from './learning-mode.js';
import type { EmbeddingsConfig } from './embeddings.js';

export interface WolfConfig {
  artifact_sources: string[];
  /** Маркер версии схемы проекта (спека §3, уровень 2); отсутствует = легаси. */
  schemaVersion?: number;
  projectTypes: MemoryTypeDeclaration[];
  /** Сырой core-блок как он лежит в файле (для drift-детекта); null — файла/блока нет */
  rawCoreBlock: unknown;
  /** Ф20: проектная таксономия классов ошибок — матчится раньше дефолтной таблицы (§2.1) */
  errorClassTaxonomy?: { id: string; match: string[] }[];
  /** Ф21: порог паттерна N≥3 — параметр процесса (§2.2, §16); Ф26: TTL-override по типам (сессии);
   * E1.2: пороги effectiveness-панели (проценты, undefined-поля отбрасываются);
   * 3.2.0 T-04: learning.mode (REQ-12, design §6) — off/suggest/apply-approved;
   * чтение в resolveLearningMode. Маппинг config.yaml → это поле — задача
   * владельца config-file (сейчас режим подаётся через env WOLF_LEARNING_MODE). */
  learning?: {
    patternThreshold?: number;
    decayTtl?: Record<string, number>;
    effectivenessThresholds?: { noiseOk?: number; noiseWarn?: number; silentOk?: number };
    mode?: LearningMode;
  };
  /** M3: $-прайсы ($/Mtok) из config.yaml; без прайса $-поля скрыты (D9). */
  pricing?: PricingTable;
  /** M3: пороги lifecycle-классификации D7 (analytics.thresholds из config.yaml). */
  analytics?: { collect?: boolean; thresholds?: { newDays?: number; workhorseUses?: number } };
  /** 2.13 §5.3: закрытые словари фасетов; character — словарь типа note (7–10 значений). */
  facets?: { character: string[] };
  /** P214 (C7): штамп версии Wolf, писавшей конфиг (wolf_version); без дампа —
   * несовпадение с бинарьём = warning «wolf migrate taxonomy». */
  wolfVersion?: string;
  /** P214 (C8): delivery round-trip (само чтение настроек — loadDeliverySettings). */
  delivery?: { contextBudgetTokens?: number; contextWarningPct?: number };
  /** 3.15.0 phase B (REQ-B6): resolved embeddings config; undefined = untouched defaults. */
  embeddings?: EmbeddingsConfig;
}

export class ProjectTypeConflictError extends Error {}

export function mergeTaxonomy(config: WolfConfig | null): {
  types: Map<MemoryType, MemoryTypeDeclaration>;
} {
  const types = new Map<MemoryType, MemoryTypeDeclaration>();
  for (const d of CORE_TAXONOMY) types.set(d.name, d);
  if (config) {
    for (const p of config.projectTypes) {
      if (types.has(p.name)) {
        throw new ProjectTypeConflictError(
          `Project type "${p.name}" conflicts with core type. Core types cannot be overridden.`
        );
      }
      for (const s of p.lifecycle) {
        if (!(s in ALLOWED_TRANSITIONS)) {
          throw new ProjectTypeConflictError(
            `Project type "${p.name}" uses unknown status "${s}". Valid: ${Object.keys(ALLOWED_TRANSITIONS).join(', ')}`
          );
        }
      }
      types.set(p.name, p);
    }
    // 2.13 §5.3: кастомный словарь facets.character подменяет enum фасета note
    // (по образцу projectTypes — вердикт линзы «исполнимость» спеки)
    if (config.facets?.character) {
      const noteDecl = types.get('note');
      if (noteDecl) {
        types.set('note', {
          ...noteDecl,
          fields: { ...noteDecl.fields, facet: { kind: 'enum', values: config.facets.character } },
        });
      }
    }
  }
  return { types };
}

/** Эффективные переходы для типа: глобальная матрица, обрезанная lifecycle'ом типа. */
export function transitionsFor(decl: MemoryTypeDeclaration): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const from of decl.lifecycle) {
    out[from] = (ALLOWED_TRANSITIONS[from] ?? []).filter((to) => decl.lifecycle.includes(to as MemoryStatus));
  }
  return out;
}

/** Каноничный core-блок из CORE_TAXONOMY. P214: рендер конфига его БОЛЬШЕ не
 * пишет (вместо дампа — wolf_version-штамп); используется только drift-чеком
 * `validate` для легаси-конфигов, где блок ещё лежит в файле. */
export function generateCoreConfigBlock(): Record<string, unknown> {
  const block: Record<string, unknown> = {};
  for (const d of CORE_TAXONOMY) {
    const entry: Record<string, unknown> = {
      lifecycle: [...d.lifecycle],
      subdir_thread: d.subdirThread,
      subdir_shared: d.subdirShared,
    };
    if (d.fields) entry.fields = d.fields;
    if (d.deprecated) entry.deprecated = true;
    block[d.name] = entry;
  }
  return block;
}
