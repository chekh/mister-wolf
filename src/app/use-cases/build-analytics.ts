/**
 * M5 (ядро L2): `wolf analytics` — реестры и недельная активность (Q1–Q4, Q6, Q8, Q10–Q12).
 * Чистая детерминированная агрегация store + signals + event-log + run-log, без LLM.
 * Дизайн: docs/specs/2026-09-03-analytics-metrics-dashboard-design.md §5 M5, §6.2.
 */
import type { MemoryStore } from '../../ports/memory-store.port.js';
import type { EventLog } from '../../ports/event-log.port.js';
import type { RelationLog } from '../../ports/relation-log.port.js';
import type { Clock } from '../../ports/clock.port.js';
import type { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import type { MemoryEvent } from '../../domain/schemas/memory-event-schema.js';
import type { Relation } from '../../domain/schemas/relation-schema.js';
import {
  DEFAULT_PATTERN_THRESHOLD,
  mergeRunEntries,
  silentRuleIds,
  type SignalEvent,
} from '../../adapters/fs/session-metrics-log.js';
import { median, type EconomyResult, type RunLogEntry } from '../../domain/tool-economy.js';
import { UNCATEGORIZED_ERROR_CLASS } from '../../domain/error-class.js';
import type { RouterLogRow } from '../../domain/router-log.js';
import { runCostUsd, type PricingTable, type RawTokens } from '../../domain/pricing.js';
import { buildCallSlices, type CallSlices } from './accounting-slices.js';
import { mondayOf } from './generate-insights.js';
import { toolStats } from './tool-stats.js';
import { classifyCouncilRecord, type ClassifiedCouncilRecord } from './council-normalizer.js';

// ---------------------------------------------------------------------------
// Контракт отчёта (сквозной для задач 6–11: меняется ТОЛЬКО в задаче 6)
// ---------------------------------------------------------------------------

export interface LifecycleThresholds {
  newDays: number;
  workhorseUses: number;
}

export const DEFAULT_LIFECYCLE_THRESHOLDS: LifecycleThresholds = { newDays: 14, workhorseUses: 3 };

/** Override из config (analytics.thresholds) поверх дефолтов (D7). */
export function resolveLifecycleThresholds(override?: Partial<LifecycleThresholds>): LifecycleThresholds {
  return { ...DEFAULT_LIFECYCLE_THRESHOLDS, ...override };
}

export type LifecycleClass = 'new' | 'sleeper' | 'workhorse' | 'dead';

/** uses >= workhorseUses → workhorse; 1..workhorseUses-1 → sleeper; 0 && ageDays <= newDays → new; иначе dead. */
export function classifyLifecycle(uses: number, ageDays: number, t: LifecycleThresholds): LifecycleClass {
  if (uses >= t.workhorseUses) return 'workhorse';
  if (uses >= 1) return 'sleeper';
  return ageDays <= t.newDays ? 'new' : 'dead';
}

export interface MemoryLedgerRow {
  id: string;
  type: string;
  title: string;
  status: string;
  created_at: string;
  age_days: number;
  deliveries: number;
  triggers: number;
  complaints: number;
  holdout_prevented: number | null;
  holdout_checked: number | null;
  last_used: string | null;
  lifecycle: LifecycleClass;
}

export interface GarbageStats {
  dead: number;
  base: number;
  ratioPct: number | null;
}

export interface ToolLedgerRow {
  name: string;
  origin: 'script' | 'model-native';
  id: string | null;
  status: string | null;
  usageCount: number;
  lastUsedAt: string | null;
  errorCount: number;
  errorClasses: { id: string; count: number }[];
  promotion: 'expose-candidate' | 'register-candidate' | null;
}

export interface RuleRankingRow {
  id: string;
  title: string;
  status: string;
  prevented: number;
  checked: number | null;
  silent: boolean;
}

export interface WeeklyActivityWeek {
  week: string;
  writes: number;
  delivers: number;
  triggers: number;
  writeToDeliverPct: number | null;
  deliverToTriggerPct: number | null;
}

export interface OutlierRun {
  ts: string | null;
  model: string | null;
  agent: string | null;
  title: string | null;
  weighted: number;
  costUsd: number | null;
  tools: string[];
}

export interface AgentLedgerRow {
  agent: string;
  runs: number;
  processFailures: number;
  processFailureRatePct: number | null;
  weighted: number;
  avgDurationMs: number | null;
  costUsd: number | null;
  toolErrors: number;
  complaintsBy: number;
  complaintsAbout: number;
  completedRuns: number;
  accepted: number;
  holdoutPrevented: number | null;
}

/** D4: accepted-вердикты по строгой session-связке (link ненадёжен до P1). */
export interface AcceptanceStats {
  accepted: number;
  costPerAcceptedTask: number | null;
}

/** D5: coverage — scored-вердикты / run-сигналы (интерим-знаменатель, честный — P1). */
export interface CoverageStats {
  scored: number;
  runs: number;
  scoredTaskRatePct: number | null;
}

// --- T003 (волна 0 dogfooding-hardening, спека §8): машинная приёмка волн 1--3 ---

/** Core-инструменты контура (vitality: mcp_call ими за 72ч до now). */
export const CORE_TOOLS: readonly string[] = [
  'search',
  'get',
  'list',
  'add',
  'transition',
  'brief',
  'recap',
  'create_decision',
  'create_blocker',
  'resolve_blocker',
];

/** Router-доставка playbook: miss-rate per agent-id (router.log плагина wolf-router). */
export interface RouterAgentRow {
  agent: string;
  hits: number;
  misses: number;
  missRatePct: number | null;
}

/** mcp_call per-tool: объём, ошибки, латентность p50/p90 (линейная интерполяция). */
export interface ToolCallRow {
  tool: string;
  calls: number;
  errors: number;
  errorRatePct: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
}

/** Delivery-серии: burst = группа delivery в одном session_id с гэпом <=60 c. */
export interface BurstStats {
  bursts: number;
  /** delivery-сигналов с session_id !== null (все попадают в burst'ы). */
  deliveries: number;
  avgDeliveriesPerBurst: number | null;
  /** макс. подряд идущих доставок ОДНОГО detail.name внутри burst'а. */
  maxRepeatStreak: number | null;
  /** доля burst'ов с repeat-streak <= 2 (приёмка 1.3), %. */
  repeatStreakLe2SharePct: number | null;
  avgUniquePerBurst: number | null;
  /** delivery с session_id null (до T002) — честный счётчик, в burst'ы не входит. */
  withoutSession: number;
}

/** search -> get: get с detail.memory_id из результатов search той же пары за <=10 c. */
export interface SearchFollowStats {
  searches: number;
  followed: number;
  followRatePct: number | null;
}

export interface AcceptanceView {
  /** miss-rate per agent-id; sort: misses убыв., потом agent. */
  router: { rows: RouterAgentRow[]; lines: number; malformedLines: number };
  /** по mcp_call.tool_name; sort: calls убыв., потом tool. */
  toolCalls: ToolCallRow[];
  /** mcp_call errors по detail.error_class_id; sort count убыв., id по алфавиту. */
  errorClasses: { id: string; count: number }[];
  bursts: BurstStats;
  searchFollow: SearchFollowStats;
  /** mcp_call core-тулом за 72ч до now. */
  vitality: { coreCalls72h: number };
  /** эхо input.signalLogStats (0 если не передан). */
  dataQuality: { malformedLines: number };
}

// --- P110 (волна 2.12): панель наблюдаемости доставки ---

/** Строка .wolf/metrics/skill-invocations.jsonl (пишет плагин). */
export interface SkillInvocationRow {
  ts: string;
  skill: string;
  agent: string | null;
}

/** Топ доставляемых memory/tool по delivery-сигналам + applied-join по get/search. */
export interface DeliveryTopRow {
  name: string;
  deliveries: number;
  applied: number;
  appliedPct: number | null;
}

/** Промахи канона по router.log: total = все строки агента, fallbacks = variant=fallback. */
export interface DeliveryMissRow {
  agent: string;
  fallbacks: number;
  total: number;
  missRatePct: number | null;
}

export interface DeliveryView {
  /** сорт deliveries убыв., потом name. */
  topDelivered: DeliveryTopRow[];
  /** подсветка: deliveries >= 10 && appliedPct !== null && appliedPct < 10. */
  underApplied: string[];
  /** по router.log: total = все строки агента, fallbacks = variant=fallback. */
  missRateByAgent: DeliveryMissRow[];
  /** mean по двум каналам РАЗДЕЛЬНО. */
  avgInjectionBytes: { deliverySignals: number | null; routerLog: number | null };
  /** по row.ms (null-строки не считаются). */
  routerMs: { p50: number | null; p90: number | null; count: number };
  /** сорт count убыв., потом skill. */
  skills: { skill: string; count: number }[];
}

/** P2 D4: счётчик стадии — события + уникальные memory_ids. */
export interface StageCount {
  events: number;
  uniqueIds: number;
}

/** P2 D4: воронка added→retrieved→injected→cited→applied. */
export interface MemoryLifecycleFunnel {
  added: number;
  retrieved: StageCount;
  injected: StageCount;
  cited: StageCount;
  applied: StageCount;
  /** Уникальные id, доходившие до applied (D4), отсортирован. */
  appliedUniqueIds: string[];
}

/** P2 D4: атрибуция — доля accepted-вердиктов с предшествующей инъекцией в сессии. */
export interface AttributionCoverage {
  acceptedTotal: number;
  acceptedWithInjection: number;
  attributionCoveragePct: number | null;
  /** При pct === null: 'no task_evaluated' | 'no injected' | 'no accepted verdicts'. */
  reason?: string;
}

// --- P3 D2/D3: кампании (когорты с памятью/без) и per-memory ROI ---

/** P3 D2: порог когорты — n < MIN_COHORT_N → метрики n/a с reason (паттерн честных null). */
export const MIN_COHORT_N = 3;

export interface CampaignCohort {
  cohort: 'with_memory' | 'no_memory';
  n: number;
  /** Медиана weighted ранов когорты; null при n < MIN_COHORT_N или n = 0. */
  medianWeighted: number | null;
  /** Доля accepted среди вердиктов когорты, %; null — вердиктов в когорте нет. */
  acceptedSharePct: number | null;
  /** (раны с outcome !== 'ok') / n, %; null при n = 0. */
  processFailureRatePct: number | null;
  /** 'n<3: min 3 runs' | 'no runs' | null (n>=3 и раны есть). */
  reason: string | null;
}

export interface CampaignRow {
  campaign: string;
  runs: number;
  /** false → у кампании нет ни одного task_evaluated с detail.campaign_id === C (вердикт-колонки n/a). */
  hasVerdicts: boolean;
  withMemory: CampaignCohort;
  noMemory: CampaignCohort;
}

export interface CampaignView {
  /** sort: runs убыв., затем campaign по алфавиту. */
  rows: CampaignRow[];
}

/** P3 D3: per-memory ROI — корреляционная витрина (не причинность). */
export interface MemoryRoiRow {
  id: string;
  /** accepted task_evaluated в сессиях, где этот id инъецировался не позже вердикта (ts injected <= ts verdict). */
  associatedAccepted: number;
  /** applied-события этого id (число событий). */
  associatedApplied: number;
  /** injected-события этого id (число событий). */
  injectedTotal: number;
  /** max ts среди injected/applied-событий id; нет событий — null (практически не бывает: строка создаётся по injected). */
  lastActivity: string | null;
}

export interface MemoryRoi {
  /** sort: associatedAccepted убыв., затем injectedTotal убыв., затем id по алфавиту. */
  rows: MemoryRoiRow[];
}

/** P2 D5: координационное view. */
export interface CoordinationCount {
  kind: string;
  actorFrom: string;
  count: number;
}

export interface CoordinationRecentEvent {
  ts: string;
  kind: string;
  from: string;
  to: string | null;
  refs: string[];
}

export interface CoordinationBlockerPair {
  ref: string;
  openedAt: string;
  resolvedAt: string | null;
}

export interface CoordinationView {
  /** kind × actor_from; sort: count убыв., потом kind, потом actorFrom. */
  counts: CoordinationCount[];
  /** Последние 20 по ts, свежие первыми. */
  recent: CoordinationRecentEvent[];
  /** По refs coord_event kind=blocker, sort по ref. */
  blockers: CoordinationBlockerPair[];
}

/** D7: data-quality сигнального лога (битые строки не роняют контур — только метрика). */
export interface DataQualityStats {
  validEventRatePct: number | null;
  malformedLines: number;
  /** D6: повторы event_id в логе (вторая копия в аналитику не попадает); null — нет событий с event_id. */
  duplicateEventRatePct: number | null;
  /** D6: run-события с modelID null/'unknown' / все run-события; null — нет run-событий. */
  unknownModelRatePct: number | null;
  /** D6: run с tokens, чья модель есть в pricing / все run с tokens; null — pricing нет или нет run с tokens. */
  pricingCoveragePct: number | null;
  /** D6: всегда null до span-модели (P2). */
  completeTraceRatePct: null;
  completeTraceRateReason: string;
}

export interface StewardView {
  mutations: { kind: string; count: number }[];
  mutationsByWeek: { week: string; total: number }[];
  complaintFunnel: {
    filed: number;
    resolved: number;
    rejected: number;
    avgLifetimeHours: number | null;
    slaEscalations: number;
  };
  recidivismCount: number;
  churnIds: string[];
  autoMutationSharePct: number | null;
  /** 2.14 §7.4: затухание класса на каждый active-агрегат (метрика Т5). */
  aggregationDecay: {
    aggregateId: string;
    sources: number;
    lessonsBefore: number;
    lessonsAfter: number;
    complaintsBefore: number;
    complaintsAfter: number;
  }[];
}

export interface ExperimentReadiness {
  totalRuns: number;
  withArm: number;
  withArmPct: number | null;
  byArm: { arm: string; runs: number }[];
  byExperiment: { experiment: string; runs: number }[];
}

export interface CouncilWeekActivity {
  week: string;
  questions: number;
  opinions: number;
  syntheses: number;
}

export interface CouncilOpenQuestion {
  id: string;
  title: string;
  daysOpen: number;
  opinions: number;
  votes: Record<string, number>;
}

export interface CouncilsView {
  questions: { total: number; inWindow: number; open: number };
  opinions: {
    total: number;
    perQuestionMin: number | null;
    perQuestionAvg: number | null;
    perQuestionMax: number | null;
  };
  participation: { agent: string; opinions: number }[];
  votes: Record<string, number>;
  synthesis: { questionsWithSynthesis: number; sharePct: number | null; medianHours: number | null };
  /** Число мнений с непустыми утверждениями (2.18.3). */
  opinions_with_claims_count: number;
  /** @deprecated alias for opinions_with_claims_count */
  audited_count: number;
  /** F-02: суммарное количество непустых структурированных claims во всех мнениях */
  structured_claims_count?: number;
  unresolved_dissent_total: number;
  weeks: CouncilWeekActivity[];
  openQuestions: CouncilOpenQuestion[];
  /** REL-231-A (S12, AC-W5-4): укомплектованность envelope-советов — «заявлено N
   *  участников (actual+missing) — мнений M». Поле присутствует только при наличии
   *  envelope-синтезов: значения и ключи для legacy-наборов неизменны (NFR-02). */
  envelope_participation?: { synthesis_id: string; declared_participants: number; opinions: number }[];
}

export interface AnalyticsReport {
  generatedAt: string;
  thresholds: LifecycleThresholds;
  memory: {
    rows: MemoryLedgerRow[];
    garbage: GarbageStats;
    funnel: MemoryLifecycleFunnel;
    attribution: AttributionCoverage;
    /** P3 D3: per-memory ROI (расширение memory-блока). */
    roi: MemoryRoi;
  };
  tools: ToolLedgerRow[];
  rules: RuleRankingRow[];
  weeklyActivity: WeeklyActivityWeek[];
  outliers: OutlierRun[];
  agents: AgentLedgerRow[];
  steward: StewardView;
  readiness: ExperimentReadiness;
  councils: CouncilsView;
  coordination: CoordinationView;
  /** P3 D2: витрина кампаний (когорты with/no memory). */
  campaign: CampaignView;
  /** P110: панель наблюдаемости доставки (applied-join, miss-rate, байты/латентность, skills). */
  delivery: DeliveryView;
  /** D4 accepted-вердикты + T003 машинная приёмка волн 1–3 (один JSON-блок). */
  acceptance: AcceptanceStats & AcceptanceView;
  coverage: CoverageStats;
  dataQuality: DataQualityStats;
  /** 3.2.0 T-09 (REQ-11, S-21/S-22): срезы по уникальным вызовам; learning/council —
   * срезы тех же вызовов, к сумме не прибавляются; unknown tariff → basis unknown. */
  slices: CallSlices;
}

export interface AnalyticsDeps {
  store: MemoryStore;
  log: EventLog;
  relations: RelationLog;
  clock: Clock;
}

export interface AnalyticsInput {
  signals: SignalEvent[];
  runLogText: string | null;
  thresholds?: Partial<LifecycleThresholds>;
  patternThreshold?: number;
  weeks?: number;
  topOutliers?: number;
  pricing?: PricingTable;
  /** D7: счётчики readSignalLog — источник dataQuality (undefined → n/a). */
  signalLogStats?: { malformedLines: number; totalLines: number };
  /** T003: распарсенный .wolf/router.log (undefined → пустая структура). */
  routerLog?: { rows: RouterLogRow[]; lines: number; malformedLines: number };
  /** P110: распарсенный .wolf/metrics/skill-invocations.jsonl (undefined → пустые skills). */
  skillInvocations?: { rows: SkillInvocationRow[]; malformedLines: number };
}

// ---------------------------------------------------------------------------
// Внутренние хелперы
// ---------------------------------------------------------------------------

/** Passthrough-поля MemoryObject — читаем кастом, NaN/Infinity отбрасываем (прецедент effectiveness). */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

interface ComplaintRecord {
  objectId?: string;
  ts: string;
  actor: string;
  about: string;
}

function readComplaints(objects: MemoryObject[], signals: SignalEvent[]): ComplaintRecord[] {
  const complaints = objects.filter((object) => object.type === 'complaint');
  const ids = new Set(complaints.map((object) => object.id));
  const rows: ComplaintRecord[] = complaints.map((object) => ({
    objectId: object.id,
    ts: object.created_at,
    actor: object.created_by,
    about: String(object.about ?? ''),
  }));
  for (const signal of signals) {
    if (signal.event !== 'complaint') continue;
    const value = signal.detail?.object_id;
    const objectId = typeof value === 'string' ? value : undefined;
    if (objectId !== undefined && ids.has(objectId)) continue;
    rows.push({
      objectId,
      ts: signal.ts,
      actor: signal.orchestration.actor,
      about: String(signal.detail?.about ?? ''),
    });
  }
  return rows;
}

/** Memory ledger (Q1/Q2): per-object след использования + lifecycle-класс D7.
 * (funnel/attribution добавляет вызов buildAnalyticsReport — P2 D4.) */
function buildMemoryLedger(
  objects: MemoryObject[],
  events: MemoryEvent[],
  signals: SignalEvent[],
  complaintRecords: ComplaintRecord[],
  now: Date,
  t: LifecycleThresholds
): { rows: MemoryLedgerRow[]; garbage: GarbageStats } {
  const rows: MemoryLedgerRow[] = [];
  for (const o of objects) {
    // база: активная память минус archived и document-ref (прецедент noise-метрики)
    if (o.status === 'archived' || o.type === 'document-ref') continue;
    const rec = o as Record<string, unknown>;
    // tool-доставки пишутся по полю name (ToolFields), не по id объекта
    const toolName = o.type === 'tool' && typeof rec.name === 'string' ? rec.name : null;

    let lastUsed: string | null = null;
    const bump = (ts: string | null): void => {
      if (ts !== null && (lastUsed === null || ts > lastUsed)) lastUsed = ts;
    };

    // доставки: delivery-сигналы по detail.name === id (или tool-name)
    let deliveries = 0;
    for (const s of signals) {
      if (s.event !== 'delivery') continue;
      const name = s.detail?.name;
      if (name === o.id || (toolName !== null && name === toolName)) {
        deliveries += 1;
        bump(s.ts);
      }
    }
    // срабатывания: любое событие кроме memory.added с payload.memory_id === id (прецедент readIds)
    let triggers = 0;
    for (const ev of events) {
      if (ev.type === 'memory.added') continue;
      const mid = (ev.payload as Record<string, unknown> | undefined)?.memory_id;
      if (mid === o.id) {
        triggers += 1;
        bump(ev.timestamp);
      }
    }
    // Complaint objects are authoritative, with historic signals as a fallback.
    let complaints = 0;
    for (const complaint of complaintRecords) {
      if (complaint.objectId === o.id) {
        complaints += 1;
        bump(complaint.ts);
      }
    }
    // у tool-объектов last_used_at пишется использованием (ToolFields)
    if (toolName !== null && typeof rec.last_used_at === 'string') bump(rec.last_used_at);

    const ageDays = Math.floor((now.getTime() - Date.parse(o.created_at)) / 86_400_000);
    const uses = deliveries + triggers;
    rows.push({
      id: o.id,
      type: o.type,
      title: o.title,
      status: o.status,
      created_at: o.created_at,
      age_days: ageDays,
      deliveries,
      triggers,
      complaints,
      holdout_prevented: finiteNumber(rec.holdout_prevented),
      holdout_checked: finiteNumber(rec.holdout_checked),
      last_used: lastUsed,
      lifecycle: classifyLifecycle(uses, ageDays, t),
    });
  }
  const dead = rows.filter((r) => r.lifecycle === 'dead').length;
  const base = rows.length;
  return { rows, garbage: { dead, base, ratioPct: base > 0 ? (dead / base) * 100 : null } };
}

/** Каст tool-полей реестра (ToolFields в tool-librarian.ts): name — ключ lookup'а. */
function toolNameOf(o: MemoryObject): string | null {
  const rec = o as Record<string, unknown>;
  return o.type === 'tool' && typeof rec.name === 'string' && rec.name !== '' ? rec.name : null;
}

/** Tool ledger (Q3, D11): script = объекты type:'tool'; model-native = имена из логов минус script. */
function buildToolLedger(
  toolObjects: MemoryObject[],
  signals: SignalEvent[],
  runEntries: RunLogEntry[],
  patternThreshold: number
): ToolLedgerRow[] {
  // ошибки по имени тула: tool_error-сигналы, группа по error_class_id
  const errorsByName = new Map<string, { count: number; classes: Map<string, number> }>();
  for (const ev of signals) {
    if (ev.event !== 'tool_error' || typeof ev.tool_name !== 'string') continue;
    const tally = errorsByName.get(ev.tool_name) ?? { count: 0, classes: new Map<string, number>() };
    tally.count += 1;
    const cls = ev.error_class_id ?? UNCATEGORIZED_ERROR_CLASS;
    tally.classes.set(cls, (tally.classes.get(cls) ?? 0) + 1);
    errorsByName.set(ev.tool_name, tally);
  }
  const errorRow = (name: string): { errorCount: number; errorClasses: { id: string; count: number }[] } => {
    const tally = errorsByName.get(name);
    if (tally === undefined) return { errorCount: 0, errorClasses: [] };
    return {
      errorCount: tally.count,
      errorClasses: [...tally.classes.entries()]
        .map(([id, count]) => ({ id, count }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
    };
  };

  const rows: ToolLedgerRow[] = [];
  const scriptNames = new Set<string>();

  // script-ряды: реестр type:'tool' (каст ToolFields — прецедент tool-stats)
  for (const o of toolObjects) {
    const rec = o as Record<string, unknown>;
    const name = toolNameOf(o) ?? o.title;
    scriptNames.add(name);
    const usageCount = typeof rec.usage_count === 'number' ? rec.usage_count : 0;
    rows.push({
      name,
      origin: 'script',
      id: o.id,
      status: o.status,
      usageCount,
      lastUsedAt: typeof rec.last_used_at === 'string' ? rec.last_used_at : null,
      ...errorRow(name),
      promotion: o.status === 'candidate' && usageCount >= patternThreshold ? 'expose-candidate' : null,
    });
  }

  // model-native: имена из tool_error-сигналов ∪ run-entries tools[] (P1 D4: сигналы + legacy),
  // минус зарегистрированные script
  const nativeCounts = new Map<string, number>();
  const bumpNative = (name: string): void => {
    nativeCounts.set(name, (nativeCounts.get(name) ?? 0) + 1);
  };
  for (const ev of signals) {
    if (ev.event === 'tool_error' && typeof ev.tool_name === 'string') bumpNative(ev.tool_name);
  }
  for (const entry of runEntries) {
    for (const name of entry.tools ?? []) bumpNative(name);
  }
  for (const [name, usageCount] of nativeCounts) {
    if (scriptNames.has(name)) continue;
    rows.push({
      name,
      origin: 'model-native',
      id: null,
      status: null,
      usageCount,
      lastUsedAt: null,
      ...errorRow(name),
      promotion: usageCount >= patternThreshold ? 'register-candidate' : null,
    });
  }

  // сортировка: script первым, потом usageCount убыв., потом имя
  return rows.sort((a, b) => {
    if (a.origin !== b.origin) return a.origin === 'script' ? -1 : 1;
    return b.usageCount - a.usageCount || a.name.localeCompare(b.name);
  });
}

/** Rule ranking (Q4): все статусы; prevented из holdout_prevented; silent от silentRuleIds. */
function buildRuleRanking(ruleObjects: MemoryObject[], signals: SignalEvent[]): RuleRankingRow[] {
  const silent = silentRuleIds(signals).ids;
  return ruleObjects
    .map((o) => {
      const rec = o as Record<string, unknown>;
      return {
        id: o.id,
        title: o.title,
        status: o.status,
        prevented: finiteNumber(rec.holdout_prevented) ?? 0,
        checked: finiteNumber(rec.holdout_checked),
        silent: silent.has(o.id),
      };
    })
    .sort((a, b) => b.prevented - a.prevented || Number(a.silent) - Number(b.silent) || a.id.localeCompare(b.id));
}

/** Ключи недельных бакетов (понедельники ISO), от старой к новой; weeks — глубина окна. */
function weekBuckets(now: Date, weeks: number): string[] {
  const currentMondayMs = Date.parse(`${mondayOf(now.toISOString())}T00:00:00Z`);
  const keys: string[] = [];
  for (let i = weeks - 1; i >= 0; i--)
    keys.push(new Date(currentMondayMs - i * 7 * 86_400_000).toISOString().slice(0, 10));
  return keys;
}

/** Недельная активность Q6: write (memory.added) → deliver (delivery-сигналы) → trigger
 * (уникальные имена). prevented НЕ входит: holdout-счётчики кумулятивны, без
 * таймстампов (спека §5 M5, rev.4). */
function buildWeeklyActivity(
  events: MemoryEvent[],
  signals: SignalEvent[],
  now: Date,
  weeks: number
): WeeklyActivityWeek[] {
  const buckets = new Map<string, { week: string; writes: number; delivers: number; names: Set<string> }>();
  for (const week of weekBuckets(now, weeks)) {
    buckets.set(week, { week, writes: 0, delivers: 0, names: new Set<string>() });
  }
  for (const ev of events) {
    if (ev.type !== 'memory.added') continue;
    const b = buckets.get(mondayOf(ev.timestamp));
    if (b !== undefined) b.writes += 1;
  }
  for (const s of signals) {
    if (s.event !== 'delivery') continue;
    const b = buckets.get(mondayOf(s.ts));
    if (b === undefined) continue;
    b.delivers += 1;
    if (typeof s.detail?.name === 'string') b.names.add(s.detail.name); // прецедент delivery.triggeredObjects
  }
  return [...buckets.values()].map(({ week, writes, delivers, names }) => ({
    week,
    writes,
    delivers,
    triggers: names.size,
    writeToDeliverPct: writes > 0 ? (delivers / writes) * 100 : null,
    deliverToTriggerPct: delivers > 0 ? (names.size / delivers) * 100 : null,
  }));
}

/** Outliers Q8: top-N прогонов по finite weighted (P1 D4: сигналы + legacy run-log);
 * $ при pricing (D9 — без данных null). */
function buildOutliers(runEntries: RunLogEntry[], pricing: PricingTable | undefined, top: number): OutlierRun[] {
  return runEntries
    .filter((e) => finiteNumber(e.weighted) !== null)
    .sort((a, b) => (b.weighted ?? 0) - (a.weighted ?? 0))
    .slice(0, top)
    .map((e) => ({
      ts: typeof e.ts === 'string' ? e.ts : null,
      model: typeof e.model === 'string' ? e.model : null,
      agent: typeof e.agent === 'string' ? e.agent : null,
      title: typeof e.title === 'string' ? e.title : null,
      weighted: e.weighted as number,
      costUsd: runCostUsd(e.tokens, pricing, typeof e.model === 'string' ? e.model : null),
      tools: e.tools ?? [],
    }));
}

/** Перцентиль линейной интерполяцией по отсортированному массиву (p50/p90 mcp_call);
 * пустой массив → null. Дробный индекс: rank = p/100 × (n−1). */
function percentileInterp(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (idx - lo) * (sorted[hi]! - sorted[lo]!);
}

/** Acceptance D4: accepted-вердикт считается ТОЛЬКО при строгой session-связке —
 * session_id !== null и существует ≥1 run-сигнал с тем же session_id (без связки
 * вердикт не атрибутируется: link ненадёжен до P1). costPerAcceptedTask = сумма
 * weighted linked-ранов / число вердиктов. Атрибуция: каждому агенту множества
 * gen_ai.agent linked-ранов вердикта +1 (дедуп внутри одного вердикта).
 *
 * T003 (спека §8): тот же блок несёт машинную приёмку волн 1–3 — чистая агрегация
 * mcp_call/delivery-сигналов + router.log, без новых identity-полей (event_id/run_id
 * уже в SignalEventSchema v2). */
function buildAcceptance(
  signals: SignalEvent[],
  routerLog: AnalyticsInput['routerLog'],
  now: Date,
  signalLogMalformedLines = 0
): AcceptanceStats & AcceptanceView & { acceptedByAgent: Map<string, number> } {
  const runsBySession = new Map<string, SignalEvent[]>();
  for (const s of signals) {
    if (s.event !== 'run' || s.session_id === null) continue;
    const arr = runsBySession.get(s.session_id) ?? [];
    arr.push(s);
    runsBySession.set(s.session_id, arr);
  }
  const acceptedByAgent = new Map<string, number>();
  const acceptedSessions = new Set<string>();
  let accepted = 0;
  for (const s of signals) {
    if (s.event !== 'task_evaluated' || s.detail?.verdict !== 'accepted') continue;
    // strict-link: без session_id или без run-связки вердикт НЕ считается
    if (s.session_id === null || !runsBySession.has(s.session_id)) continue;
    accepted += 1;
    acceptedSessions.add(s.session_id);
    const agents = new Set<string>();
    for (const r of runsBySession.get(s.session_id)!) {
      if (typeof r.gen_ai.agent === 'string' && r.gen_ai.agent !== '') agents.add(r.gen_ai.agent);
    }
    for (const a of agents) acceptedByAgent.set(a, (acceptedByAgent.get(a) ?? 0) + 1);
  }
  let linkedWeighted = 0;
  for (const [session, runs] of runsBySession) {
    if (!acceptedSessions.has(session)) continue;
    for (const r of runs) linkedWeighted += finiteNumber(r.weighted) ?? 0;
  }

  // --- T003: toolCalls + errorClasses (по mcp_call) ---
  interface ToolAcc {
    calls: number;
    errors: number;
    durations: number[];
  }
  const toolsAcc = new Map<string, ToolAcc>();
  const errClasses = new Map<string, number>();
  for (const s of signals) {
    if (s.event !== 'mcp_call' || typeof s.tool_name !== 'string' || s.tool_name === '') continue;
    const acc = toolsAcc.get(s.tool_name) ?? { calls: 0, errors: 0, durations: [] };
    acc.calls += 1;
    if (s.outcome === 'error') {
      acc.errors += 1;
      const cls = s.detail?.error_class_id;
      const id = typeof cls === 'string' && cls !== '' ? cls : UNCATEGORIZED_ERROR_CLASS;
      errClasses.set(id, (errClasses.get(id) ?? 0) + 1);
    }
    const d = finiteNumber(s.duration_ms);
    if (d !== null) acc.durations.push(d);
    toolsAcc.set(s.tool_name, acc);
  }
  const toolCalls: ToolCallRow[] = [...toolsAcc.entries()]
    .map(([tool, a]) => ({
      tool,
      calls: a.calls,
      errors: a.errors,
      errorRatePct: a.calls > 0 ? (a.errors / a.calls) * 100 : null,
      p50Ms: percentileInterp(
        [...a.durations].sort((x, y) => x - y),
        50
      ),
      p90Ms: percentileInterp(
        [...a.durations].sort((x, y) => x - y),
        90
      ),
    }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const errorClasses = [...errClasses.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  // --- T003: burst'ы delivery по session_id (гэп > 60 c → новый burst) ---
  const deliveryBySession = new Map<string, SignalEvent[]>();
  let withoutSession = 0;
  for (const s of signals) {
    if (s.event !== 'delivery') continue;
    if (s.session_id === null) {
      withoutSession += 1;
      continue;
    }
    const arr = deliveryBySession.get(s.session_id) ?? [];
    arr.push(s);
    deliveryBySession.set(s.session_id, arr);
  }
  interface BurstAcc {
    count: number;
    names: Set<string>;
    streak: number;
  }
  const burstList: BurstAcc[] = [];
  for (const sessionDeliveries of deliveryBySession.values()) {
    const sorted = [...sessionDeliveries].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    let cur: BurstAcc | null = null;
    let prevMs = 0;
    let streakName: string | null = null;
    let streak = 0;
    for (const s of sorted) {
      const ms = Date.parse(s.ts);
      const name = typeof s.detail?.name === 'string' && s.detail.name !== '' ? s.detail.name : null;
      if (cur === null || ms - prevMs > 60_000) {
        if (cur !== null) burstList.push(cur);
        cur = { count: 0, names: new Set<string>(), streak: 0 };
        streakName = null;
        streak = 0;
      }
      cur.count += 1;
      if (name !== null) cur.names.add(name);
      if (name !== null && name === streakName) streak += 1;
      else {
        streakName = name;
        streak = name !== null ? 1 : 0;
      }
      if (streak > cur.streak) cur.streak = streak;
      prevMs = ms;
    }
    if (cur !== null) burstList.push(cur);
  }
  const deliveriesTotal = burstList.reduce((n, b) => n + b.count, 0);
  const bursts: BurstStats = {
    bursts: burstList.length,
    deliveries: deliveriesTotal,
    avgDeliveriesPerBurst: burstList.length > 0 ? deliveriesTotal / burstList.length : null,
    maxRepeatStreak: burstList.length > 0 ? Math.max(...burstList.map((b) => b.streak)) : null,
    repeatStreakLe2SharePct:
      burstList.length > 0 ? (burstList.filter((b) => b.streak <= 2).length / burstList.length) * 100 : null,
    avgUniquePerBurst: burstList.length > 0 ? burstList.reduce((n, b) => n + b.names.size, 0) / burstList.length : null,
    withoutSession,
  };

  // --- T003: search -> get follow (get из результатов search за <=10 c) ---
  // знаменатель — только joinable search (с валидным detail.memory_ids): без id результатов
  // джойн не определён (CLI search их не пишет), ложный ноль в знаменателе размывал бы метрику
  let joinableSearches = 0;
  let followed = 0;
  for (const sr of signals) {
    if (sr.event !== 'mcp_call' || sr.tool_name !== 'search') continue;
    const ids = sr.detail?.memory_ids;
    const results = new Set(Array.isArray(ids) ? ids.filter((v): v is string => typeof v === 'string') : []);
    if (results.size === 0) continue;
    joinableSearches += 1;
    const tSearch = Date.parse(sr.ts);
    const hit = signals.some((g) => {
      if (g.event !== 'mcp_call' || g.tool_name !== 'get') return false;
      const mid = g.detail?.memory_id;
      if (typeof mid !== 'string' || !results.has(mid)) return false;
      const dt = Date.parse(g.ts) - tSearch;
      return dt >= 0 && dt <= 10_000;
    });
    if (hit) followed += 1;
  }
  const searchFollow: SearchFollowStats = {
    searches: joinableSearches,
    followed,
    followRatePct: joinableSearches > 0 ? (followed / joinableSearches) * 100 : null,
  };

  // --- T003: vitality (core-инструменты за 72ч) ---
  const cutoffMs = now.getTime() - 72 * 3_600_000;
  let coreCalls72h = 0;
  for (const s of signals) {
    if (s.event !== 'mcp_call' || !CORE_TOOLS.includes(s.tool_name ?? '')) continue;
    if (Date.parse(s.ts) >= cutoffMs) coreCalls72h += 1;
  }

  // --- T003: router.log miss-rate per agent ---
  const routerAcc = new Map<string, { hits: number; misses: number }>();
  for (const row of routerLog?.rows ?? []) {
    const acc = routerAcc.get(row.agentId) ?? { hits: 0, misses: 0 };
    if (row.hit) acc.hits += 1;
    else acc.misses += 1;
    routerAcc.set(row.agentId, acc);
  }
  const router = {
    rows: [...routerAcc.entries()]
      .map(([agent, a]) => ({
        agent,
        hits: a.hits,
        misses: a.misses,
        missRatePct: a.hits + a.misses > 0 ? (a.misses / (a.hits + a.misses)) * 100 : null,
      }))
      .sort((a, b) => b.misses - a.misses || a.agent.localeCompare(b.agent)),
    lines: routerLog?.lines ?? 0,
    malformedLines: routerLog?.malformedLines ?? 0,
  };

  return {
    accepted,
    costPerAcceptedTask: accepted > 0 ? linkedWeighted / accepted : null,
    acceptedByAgent,
    router,
    toolCalls,
    errorClasses,
    bursts,
    searchFollow,
    vitality: { coreCalls72h },
    dataQuality: { malformedLines: signalLogMalformedLines },
  };
}

/**
 * P110: толерантный парсер .wolf/metrics/skill-invocations.jsonl (прецедент readJsonl):
 * битая строка → malformedLines++, не бросает; agent отсутствует → null.
 * Валидная строка = JSON-объект с непустой строкой в `skill`.
 */
export function parseSkillInvocations(text: string): { rows: SkillInvocationRow[]; malformedLines: number } {
  const rows: SkillInvocationRow[] = [];
  let malformedLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const rec = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
      if (rec === null || typeof rec.skill !== 'string' || rec.skill === '') {
        malformedLines += 1;
        continue;
      }
      rows.push({
        ts: typeof rec.ts === 'string' ? rec.ts : '',
        skill: rec.skill,
        agent: typeof rec.agent === 'string' && rec.agent !== '' ? rec.agent : null,
      });
    } catch {
      malformedLines += 1;
    }
  }
  return { rows, malformedLines };
}

/** P110: панель доставки — чистая агрегация signals + router.log + skill-invocations.
 * applied-join (только CLI-канал, session_id !== null): доставка (S, name N, ts T)
 * считается applied, если в той же сессии S есть get(memory_id=N) или
 * search(memory_ids ∋ N) с ts >= T. Пустые входы → пустые массивы/null-метрики. */
function buildDelivery(
  signals: SignalEvent[],
  routerLog: AnalyticsInput['routerLog'],
  skillInvocations: AnalyticsInput['skillInvocations']
): DeliveryView {
  // индекс get/search-вызовов по сессии (CLI-канал): tsMs + множество затронутых id
  const callsBySession = new Map<string, { tsMs: number; ids: Set<string> }[]>();
  for (const s of signals) {
    if (s.event !== 'mcp_call' || s.session_id === null) continue;
    if (s.tool_name !== 'get' && s.tool_name !== 'search') continue;
    let ids: Set<string>;
    if (s.tool_name === 'get') {
      const mid = s.detail?.memory_id;
      if (typeof mid !== 'string' || mid === '') continue;
      ids = new Set([mid]);
    } else {
      const mids = s.detail?.memory_ids;
      ids = new Set((Array.isArray(mids) ? mids : []).filter((v): v is string => typeof v === 'string' && v !== ''));
    }
    if (ids.size === 0) continue;
    const tsMs = Date.parse(s.ts);
    if (Number.isNaN(tsMs)) continue;
    const arr = callsBySession.get(s.session_id) ?? [];
    arr.push({ tsMs, ids });
    callsBySession.set(s.session_id, arr);
  }

  const byName = new Map<string, { deliveries: number; applied: number }>();
  let bytesSum = 0;
  let bytesCount = 0;
  for (const s of signals) {
    if (s.event !== 'delivery') continue;
    const name = s.detail?.name;
    if (typeof name !== 'string' || name === '') continue;
    const acc = byName.get(name) ?? { deliveries: 0, applied: 0 };
    acc.deliveries += 1;
    const b = finiteNumber(s.detail?.injection_bytes);
    if (b !== null) {
      bytesSum += b;
      bytesCount += 1;
    }
    // ponytail: O(D×G) на логах ~10^4 — достаточно; индекс по id, если вырастет
    if (s.session_id !== null) {
      const tMs = Date.parse(s.ts);
      const calls = callsBySession.get(s.session_id);
      if (!Number.isNaN(tMs) && calls !== undefined) {
        for (const c of calls) {
          if (c.tsMs >= tMs && c.ids.has(name)) {
            acc.applied += 1;
            break;
          }
        }
      }
    }
    byName.set(name, acc);
  }
  const topDelivered: DeliveryTopRow[] = [...byName.entries()]
    .map(([name, a]) => ({
      name,
      deliveries: a.deliveries,
      applied: a.applied,
      appliedPct: a.deliveries > 0 ? (a.applied / a.deliveries) * 100 : null,
    }))
    .sort((a, b) => b.deliveries - a.deliveries || a.name.localeCompare(b.name));
  const underApplied = topDelivered
    .filter((r) => r.deliveries >= 10 && r.appliedPct !== null && r.appliedPct < 10)
    .map((r) => r.name);

  const routerAcc = new Map<string, { fallbacks: number; total: number }>();
  let routerBytesSum = 0;
  let routerBytesCount = 0;
  const msValues: number[] = [];
  for (const row of routerLog?.rows ?? []) {
    const acc = routerAcc.get(row.agentId) ?? { fallbacks: 0, total: 0 };
    acc.total += 1;
    if (row.variant === 'fallback') acc.fallbacks += 1;
    routerAcc.set(row.agentId, acc);
    if (row.bytes !== null && row.bytes > 0) {
      routerBytesSum += row.bytes;
      routerBytesCount += 1;
    }
    if (row.ms !== null) msValues.push(row.ms);
  }
  const missRateByAgent: DeliveryMissRow[] = [...routerAcc.entries()]
    .map(([agent, a]) => ({
      agent,
      fallbacks: a.fallbacks,
      total: a.total,
      missRatePct: a.total > 0 ? (a.fallbacks / a.total) * 100 : null,
    }))
    .sort((a, b) => b.fallbacks - a.fallbacks || a.agent.localeCompare(b.agent));
  const msSorted = msValues.sort((x, y) => x - y);

  const skillsAcc = new Map<string, number>();
  for (const row of skillInvocations?.rows ?? []) {
    skillsAcc.set(row.skill, (skillsAcc.get(row.skill) ?? 0) + 1);
  }

  return {
    topDelivered,
    underApplied,
    missRateByAgent,
    avgInjectionBytes: {
      deliverySignals: bytesCount > 0 ? bytesSum / bytesCount : null,
      routerLog: routerBytesCount > 0 ? routerBytesSum / routerBytesCount : null,
    },
    routerMs: { p50: percentileInterp(msSorted, 50), p90: percentileInterp(msSorted, 90), count: msSorted.length },
    skills: [...skillsAcc.entries()]
      .map(([skill, count]) => ({ skill, count }))
      .sort((a, b) => b.count - a.count || a.skill.localeCompare(b.skill)),
  };
}

/** Coverage D5: scored = task_evaluated (любой verdict), runs = run-сигналы. */
function buildCoverage(signals: SignalEvent[]): CoverageStats {
  const scored = signals.filter((s) => s.event === 'task_evaluated').length;
  const runs = signals.filter((s) => s.event === 'run').length;
  return { scored, runs, scoredTaskRatePct: runs > 0 ? (scored / runs) * 100 : null };
}

// --- P2 D4/D5: lifecycle-воронка, атрибуция, координация ---

type MemoryStageName = 'retrieved' | 'injected' | 'cited' | 'applied';

/** Валидный memory_stage-сигнал (D4 guard): detail есть, stage — одна из четырёх,
 * memory_ids — массив непустых строк (≥1); малформ → null, отчёт не роняет. */
function memoryStageOf(s: SignalEvent): { stage: MemoryStageName; ids: string[] } | null {
  if (s.event !== 'memory_stage') return null;
  const d = s.detail as Record<string, unknown> | undefined;
  if (d === undefined) return null;
  const stage = d.stage;
  if (stage !== 'retrieved' && stage !== 'injected' && stage !== 'cited' && stage !== 'applied') {
    return null;
  }
  if (!Array.isArray(d.memory_ids)) return null;
  const ids = d.memory_ids.filter((id): id is string => typeof id === 'string' && id !== '');
  return ids.length > 0 ? { stage, ids } : null;
}

/** Воронка D4: added = все объекты store; стадии — события + уникальные memory_ids. */
function buildLifecycleFunnel(added: number, signals: SignalEvent[]): MemoryLifecycleFunnel {
  const acc: Record<MemoryStageName, { events: number; ids: Set<string> }> = {
    retrieved: { events: 0, ids: new Set() },
    injected: { events: 0, ids: new Set() },
    cited: { events: 0, ids: new Set() },
    applied: { events: 0, ids: new Set() },
  };
  for (const s of signals) {
    const st = memoryStageOf(s);
    if (st === null) continue;
    const a = acc[st.stage];
    a.events += 1;
    for (const id of st.ids) a.ids.add(id);
  }
  const count = (a: { events: number; ids: Set<string> }): StageCount => ({ events: a.events, uniqueIds: a.ids.size });
  return {
    added,
    retrieved: count(acc.retrieved),
    injected: count(acc.injected),
    cited: count(acc.cited),
    applied: count(acc.applied),
    appliedUniqueIds: [...acc.applied.ids].sort(),
  };
}

/** Атрибуция D4: доля accepted-вердиктов, перед которыми в той же сессии была
 * инъекция (memory_stage injected, session_id !== null, ts <= ts вердикта). */
function buildAttribution(signals: SignalEvent[]): AttributionCoverage {
  if (!signals.some((s) => s.event === 'task_evaluated')) {
    return { acceptedTotal: 0, acceptedWithInjection: 0, attributionCoveragePct: null, reason: 'no task_evaluated' };
  }
  // ts injected-сигналов по сессии (без session_id в атрибуции не участвуют)
  const injectedTsBySession = new Map<string, string[]>();
  for (const s of signals) {
    const st = memoryStageOf(s);
    if (st === null || st.stage !== 'injected' || s.session_id === null) continue;
    const arr = injectedTsBySession.get(s.session_id) ?? [];
    arr.push(s.ts);
    injectedTsBySession.set(s.session_id, arr);
  }
  if (injectedTsBySession.size === 0) {
    return { acceptedTotal: 0, acceptedWithInjection: 0, attributionCoveragePct: null, reason: 'no injected' };
  }
  let acceptedTotal = 0;
  let acceptedWithInjection = 0;
  for (const s of signals) {
    if (s.event !== 'task_evaluated' || s.detail?.verdict !== 'accepted') continue;
    acceptedTotal += 1;
    if (s.session_id === null) continue;
    if ((injectedTsBySession.get(s.session_id) ?? []).some((ts) => ts <= s.ts)) acceptedWithInjection += 1;
  }
  if (acceptedTotal === 0) {
    return { acceptedTotal: 0, acceptedWithInjection: 0, attributionCoveragePct: null, reason: 'no accepted verdicts' };
  }
  return {
    acceptedTotal,
    acceptedWithInjection,
    attributionCoveragePct: (acceptedWithInjection / acceptedTotal) * 100,
  };
}

// --- P3 D2/D3 ---

/** Валидный campaign_id run-сигнала (guard как experiment в buildReadiness). */
function runCampaignOf(s: SignalEvent): string | null {
  return s.event === 'run' && typeof s.campaign_id === 'string' && s.campaign_id !== '' ? s.campaign_id : null;
}

/** Медиана finite weighted ранов когорты (паттерн medianHours); значений нет → null. */
function medianWeightedOf(runs: SignalEvent[]): number | null {
  const values = runs
    .map((r) => finiteNumber(r.weighted))
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  return values.length % 2 === 1
    ? values[(values.length - 1) / 2]!
    : (values[values.length / 2 - 1]! + values[values.length / 2]!) / 2;
}

/** Когорта кампании: при n < MIN_COHORT_N вся строка метрик n/a + reason (спека D2:
 * «когорта с n < 3 → строка n/a с reason» — доли на малых выборках не показываем). */
function buildCohort(
  cohort: 'with_memory' | 'no_memory',
  runs: SignalEvent[],
  verdicts: SignalEvent[]
): CampaignCohort {
  const n = runs.length;
  const small = n < MIN_COHORT_N;
  return {
    cohort,
    n,
    medianWeighted: !small ? medianWeightedOf(runs) : null,
    acceptedSharePct: !small
      ? verdicts.length > 0
        ? (verdicts.filter((v) => v.detail?.verdict === 'accepted').length / verdicts.length) * 100
        : null
      : null,
    processFailureRatePct: !small && n > 0 ? (runs.filter((r) => r.outcome !== 'ok').length / n) * 100 : null,
    reason: n === 0 ? 'no runs' : small ? 'n<3: min 3 runs' : null,
  };
}

/** Кампании D2: источник — run-сигналы с топ-левел campaign_id; когорта рана — по принадлежности его
 * session_id к глобальному набору injected-сессий (паттерн buildAttribution), session_id null → no_memory.
 * Вердикты кампании (detail.campaign_id === C) атрибутируются той же упрощённой когортой: session_id
 * вердикта ∈ injected-сессий ⟺ with_memory — независимо от наличия ранов в когорте (решение спеки §2 D2). */
function buildCampaignView(signals: SignalEvent[]): CampaignView {
  const injectedSessions = new Set<string>();
  for (const s of signals) {
    const st = memoryStageOf(s);
    if (st !== null && st.stage === 'injected' && s.session_id !== null) injectedSessions.add(s.session_id);
  }
  const inWithMemory = (s: SignalEvent): boolean => s.session_id !== null && injectedSessions.has(s.session_id);

  // campaign → [with_memory, no_memory]
  const runsBy = new Map<string, [SignalEvent[], SignalEvent[]]>();
  for (const s of signals) {
    const c = runCampaignOf(s);
    if (c === null) continue;
    const pair = runsBy.get(c) ?? [[], []];
    pair[inWithMemory(s) ? 0 : 1].push(s);
    runsBy.set(c, pair);
  }
  const verdictsBy = new Map<string, [SignalEvent[], SignalEvent[]]>();
  for (const s of signals) {
    if (s.event !== 'task_evaluated') continue;
    const c = s.detail?.campaign_id;
    if (typeof c !== 'string' || c === '') continue;
    const pair = verdictsBy.get(c) ?? [[], []];
    pair[inWithMemory(s) ? 0 : 1].push(s);
    verdictsBy.set(c, pair);
  }
  const rows = [...runsBy.entries()]
    .map(([campaign, [withRuns, noRuns]]) => {
      const [withVerdicts, noVerdicts] = verdictsBy.get(campaign) ?? [[], []];
      return {
        campaign,
        runs: withRuns.length + noRuns.length,
        hasVerdicts: withVerdicts.length + noVerdicts.length > 0,
        withMemory: buildCohort('with_memory', withRuns, withVerdicts),
        noMemory: buildCohort('no_memory', noRuns, noVerdicts),
      };
    })
    .sort((a, b) => b.runs - a.runs || a.campaign.localeCompare(b.campaign));
  return { rows };
}

/** Per-memory ROI D3: строки создают валидные injected-события (≥1); associatedAccepted — accepted-вердикты
 * сессий, где id инъецировался не позже вердикта (каждый вердикт — один раз на id); applied чужих id
 * (без injected-строки) не учитывается. Корреляционная витрина, не причинность. */
function buildMemoryRoi(signals: SignalEvent[]): MemoryRoi {
  interface RoiAcc {
    injectedEvents: number;
    appliedEvents: number;
    lastActivity: string | null;
  }
  const acc = new Map<string, RoiAcc>();
  const rowOf = (id: string): RoiAcc => {
    let r = acc.get(id);
    if (r === undefined) {
      r = { injectedEvents: 0, appliedEvents: 0, lastActivity: null };
      acc.set(id, r);
    }
    return r;
  };
  const bump = (r: RoiAcc, ts: string): void => {
    if (r.lastActivity === null || ts > r.lastActivity) r.lastActivity = ts;
  };
  // инъекции id по сессии (session_id !== null) — база associatedAccepted
  const injectionsBySession = new Map<string, { id: string; ts: string }[]>();
  for (const s of signals) {
    const st = memoryStageOf(s);
    if (st === null) continue;
    if (st.stage === 'injected') {
      for (const id of st.ids) {
        const r = rowOf(id);
        r.injectedEvents += 1;
        bump(r, s.ts);
        if (s.session_id !== null) {
          const arr = injectionsBySession.get(s.session_id) ?? [];
          arr.push({ id, ts: s.ts });
          injectionsBySession.set(s.session_id, arr);
        }
      }
    } else if (st.stage === 'applied') {
      for (const id of st.ids) {
        const r = acc.get(id);
        if (r === undefined) continue;
        r.appliedEvents += 1;
        bump(r, s.ts);
      }
    }
  }
  const associated = new Map<string, number>();
  for (const s of signals) {
    if (s.event !== 'task_evaluated' || s.detail?.verdict !== 'accepted' || s.session_id === null) continue;
    const ids = new Set<string>();
    for (const inj of injectionsBySession.get(s.session_id) ?? []) {
      if (inj.ts <= s.ts) ids.add(inj.id);
    }
    for (const id of ids) associated.set(id, (associated.get(id) ?? 0) + 1);
  }
  const rows = [...acc.entries()]
    .map(([id, r]) => ({
      id,
      associatedAccepted: associated.get(id) ?? 0,
      associatedApplied: r.appliedEvents,
      injectedTotal: r.injectedEvents,
      lastActivity: r.lastActivity,
    }))
    .sort(
      (a, b) =>
        b.associatedAccepted - a.associatedAccepted || b.injectedTotal - a.injectedTotal || a.id.localeCompare(b.id)
    );
  return { rows };
}

/** Валидный coord_event-сигнал (D5 guard): kind/actor_from — строки, refs — массив строк. */
function coordEventOf(s: SignalEvent): { kind: string; from: string; to: string | null; refs: string[] } | null {
  if (s.event !== 'coord_event') return null;
  const d = s.detail as Record<string, unknown> | undefined;
  if (d === undefined || typeof d.kind !== 'string' || typeof d.actor_from !== 'string' || !Array.isArray(d.refs)) {
    return null;
  }
  return {
    kind: d.kind,
    from: d.actor_from,
    to: typeof d.actor_to === 'string' ? d.actor_to : null,
    refs: d.refs.filter((r): r is string => typeof r === 'string' && r !== ''),
  };
}

/** Координация D5: counts (kind × actor_from), последние 20 событий, blocker-пары
 * (ref → earliest blocker-открытие → первый memory.resolved не раньше openedAt). */
function buildCoordination(signals: SignalEvent[], events: MemoryEvent[]): CoordinationView {
  const parsed: { ts: string; kind: string; from: string; to: string | null; refs: string[] }[] = [];
  // ключ kind ⊕ actor_from; \u001f не встречается в именах агентов (unit-separator)
  const countAcc = new Map<string, { kind: string; actorFrom: string; count: number }>();
  for (const s of signals) {
    const c = coordEventOf(s);
    if (c === null) continue;
    parsed.push({ ts: s.ts, ...c });
    const key = `${c.kind}\u001f${c.from}`;
    const cur = countAcc.get(key);
    if (cur === undefined) countAcc.set(key, { kind: c.kind, actorFrom: c.from, count: 1 });
    else cur.count += 1;
  }
  const counts = [...countAcc.values()].sort(
    (a, b) => b.count - a.count || a.kind.localeCompare(b.kind) || a.actorFrom.localeCompare(b.actorFrom)
  );

  const recent = [...parsed].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).slice(0, 20);

  // openedAt по ref — самый ранний blocker-сигнал
  const openedByRef = new Map<string, string>();
  for (const p of parsed) {
    if (p.kind !== 'blocker') continue;
    for (const ref of p.refs) {
      const cur = openedByRef.get(ref);
      if (cur === undefined || p.ts < cur) openedByRef.set(ref, p.ts);
    }
  }
  // resolvedAt: первый memory.resolved с payload.memory_id === ref и timestamp >= openedAt
  const resolvedTsById = new Map<string, string[]>();
  for (const ev of events) {
    if (ev.type !== 'memory.resolved') continue;
    const mid = (ev.payload as Record<string, unknown> | undefined)?.memory_id;
    if (typeof mid !== 'string') continue;
    const arr = resolvedTsById.get(mid) ?? [];
    arr.push(ev.timestamp);
    resolvedTsById.set(mid, arr);
  }
  const blockers = [...openedByRef.entries()]
    .map(([ref, openedAt]) => {
      const resolvedAt = (resolvedTsById.get(ref) ?? []).filter((ts) => ts >= openedAt).sort()[0];
      return { ref, openedAt, resolvedAt: resolvedAt ?? null };
    })
    .sort((a, b) => a.ref.localeCompare(b.ref));

  return { counts, recent, blockers };
}

/** Agent ledger Q11: строки по run-агентам ∪ complaint-акторам `agent:<имя>`; три уровня —
 * объём (runs/weighted/duration/cost), проблемы (processFailures/toolErrors/жалобы), достижения
 * (completedRuns/accepted/holdout_prevented его rule/lesson). */
function buildAgents(
  signals: SignalEvent[],
  objects: MemoryObject[],
  pricing: PricingTable | undefined,
  acceptedByAgent: Map<string, number>,
  complaints: ComplaintRecord[]
): AgentLedgerRow[] {
  const AGENT_PREFIX = 'agent:';
  interface AgentAcc {
    runs: number;
    processFailures: number;
    completedRuns: number;
    accepted: number;
    weighted: number;
    durations: number[];
    cost: number | null;
    toolErrors: number;
    complaintsBy: number;
    complaintsAbout: number;
    holdoutSum: number;
    hasHoldout: boolean;
  }
  const acc = new Map<string, AgentAcc>();
  const rowOf = (name: string): AgentAcc => {
    let r = acc.get(name);
    if (r === undefined) {
      r = {
        runs: 0,
        processFailures: 0,
        completedRuns: 0,
        accepted: 0,
        weighted: 0,
        durations: [],
        cost: null,
        toolErrors: 0,
        complaintsBy: 0,
        complaintsAbout: 0,
        holdoutSum: 0,
        hasHoldout: false,
      };
      acc.set(name, r);
    }
    return r;
  };

  // проход 1: источники строк (run-агенты, complaint-акторы) + объём/ошибки
  for (const ev of signals) {
    if (ev.event === 'run' && typeof ev.gen_ai.agent === 'string' && ev.gen_ai.agent !== '') {
      const r = rowOf(ev.gen_ai.agent);
      r.runs += 1;
      if (ev.outcome === 'ok') r.completedRuns += 1;
      else r.processFailures += 1;
      r.weighted += finiteNumber(ev.weighted) ?? 0;
      const d = finiteNumber(ev.duration_ms);
      if (d !== null) r.durations.push(d);
      const cost = runCostUsd(ev.tokens, pricing, ev.gen_ai.modelID);
      if (cost !== null) r.cost = (r.cost ?? 0) + cost;
    }
  }
  for (const { actor } of complaints) {
    if (actor.startsWith(AGENT_PREFIX) && actor.length > AGENT_PREFIX.length) {
      rowOf(actor.slice(AGENT_PREFIX.length)).complaintsBy += 1;
    }
  }
  // tool-ошибки по агенту — только для существующих строк (строки создают run/complaint-actor)
  for (const ev of signals) {
    if (ev.event === 'tool_error' && typeof ev.gen_ai.agent === 'string' && acc.has(ev.gen_ai.agent)) {
      acc.get(ev.gen_ai.agent)!.toolErrors += 1;
    }
  }
  // проход 2: жалобы НА агента — detail.about содержит имя
  for (const { about } of complaints) {
    if (about === '') continue;
    for (const name of acc.keys()) {
      if (about.includes(name)) acc.get(name)!.complaintsAbout += 1;
    }
  }
  // достижения: holdout_prevented у rule/lesson с created_by === 'agent:<имя>'
  for (const o of objects) {
    if (o.type !== 'rule' && o.type !== 'lesson') continue;
    // план-код падал на моках без created_by: guard (схема требует, тестовые фикстуры — нет)
    if (typeof o.created_by !== 'string' || !o.created_by.startsWith(AGENT_PREFIX)) continue;
    const name = o.created_by.slice(AGENT_PREFIX.length);
    if (!acc.has(name)) continue;
    const p = finiteNumber((o as Record<string, unknown>).holdout_prevented);
    if (p !== null) {
      acc.get(name)!.holdoutSum += p;
      acc.get(name)!.hasHoldout = true;
    }
  }
  // D4: accepted-атрибуция — строки linked-ранов уже существуют (раны их создали)
  for (const [name, n] of acceptedByAgent) rowOf(name).accepted += n;

  return [...acc.entries()]
    .map(([agent, r]) => ({
      agent,
      runs: r.runs,
      processFailures: r.processFailures,
      processFailureRatePct: r.runs > 0 ? (r.processFailures / r.runs) * 100 : null,
      weighted: r.weighted,
      avgDurationMs: r.durations.length > 0 ? r.durations.reduce((s, v) => s + v, 0) / r.durations.length : null,
      costUsd: r.cost,
      toolErrors: r.toolErrors,
      complaintsBy: r.complaintsBy,
      complaintsAbout: r.complaintsAbout,
      completedRuns: r.completedRuns,
      accepted: r.accepted,
      holdoutPrevented: r.hasHoldout ? r.holdoutSum : null,
    }))
    .sort((a, b) => b.runs - a.runs || a.agent.localeCompare(b.agent));
}

/** Вид мутации события: update/supersede/resolve/transition; memory.updated с kind='tool.used'
 * → tool-mutation; added/scan.updated — не мутации. */
function mutationKindOf(ev: MemoryEvent): string | null {
  switch (ev.type) {
    case 'memory.updated': {
      const kind = (ev.payload as Record<string, unknown> | undefined)?.kind;
      return kind === 'tool.used' ? 'tool-mutation' : 'update';
    }
    case 'memory.superseded':
      return 'supersede';
    case 'memory.resolved':
      return 'resolve';
    case 'memory.transitioned':
      return 'transition';
    default:
      return null;
  }
}

const MUTATION_KINDS = ['update', 'supersede', 'resolve', 'transition', 'tool-mutation'] as const;

/** Окно «до/после» метрики затухания класса (§7.4) — 7 дней. */
const DECAY_WINDOW_MS = 7 * 86_400_000;

/**
 * 2.14 §7.4 (метрика Т5): затухание класса на каждый применённый агрегат.
 * Агрегат = active-урок с событием memory.aggregated (payload.aggregate_id === id);
 * anchor — timestamp ПЕРВОГО такого события (dose-completion-повтор окно не
 * сдвигает). Класс = множество тегов агрегата ∪ тегов исходников по рёбрам
 * aggregates (класс = множество тегов — решение ревью спеки Р3; свободные теги —
 * эвристика «≥1 общий тег», апгрейд — pattern_key). «Запись того же класса» =
 * memory.added с payload.type lesson/complaint, непустым пересечением payload.tags
 * с классом и memory_id ≠ агрегата (собственное добавление агрегата — сам акт
 * агрегации). До/после — счётчики в окнах (anchor−7д, anchor] и (anchor, anchor+7д]:
 * затухание меряется в фиксированном окне, «после» на свежем агрегате честно пустое.
 */
function buildAggregationDecay(
  events: MemoryEvent[],
  objects: MemoryObject[],
  aggregationEdges: Relation[]
): StewardView['aggregationDecay'] {
  // anchor каждого агрегата = минимальный timestamp его memory.aggregated
  const anchorById = new Map<string, string>();
  for (const ev of events) {
    if (ev.type !== 'memory.aggregated') continue;
    const id = (ev.payload as Record<string, unknown> | undefined)?.aggregate_id;
    if (typeof id !== 'string') continue;
    const cur = anchorById.get(id);
    if (cur === undefined || ev.timestamp < cur) anchorById.set(id, ev.timestamp);
  }
  if (anchorById.size === 0) return [];

  const byId = new Map(objects.map((o) => [o.id, o]));
  const sourceIdsByAgg = new Map<string, Set<string>>();
  for (const r of aggregationEdges) {
    const set = sourceIdsByAgg.get(r.subject) ?? new Set<string>();
    set.add(r.object);
    sourceIdsByAgg.set(r.subject, set);
  }

  const out: StewardView['aggregationDecay'] = [];
  for (const [aggregateId, anchorTs] of anchorById) {
    const agg = byId.get(aggregateId);
    // только применённые агрегаты: proposed/rejected не доказали затухание
    if (agg === undefined || agg.type !== 'lesson' || agg.status !== 'active') continue;
    const sourceIds = sourceIdsByAgg.get(aggregateId) ?? new Set<string>();
    const classTags = new Set<string>([...agg.tags, ...[...sourceIds].flatMap((id) => byId.get(id)?.tags ?? [])]);
    const anchor = Date.parse(anchorTs);
    let lessonsBefore = 0;
    let lessonsAfter = 0;
    let complaintsBefore = 0;
    let complaintsAfter = 0;
    for (const ev of events) {
      if (ev.type !== 'memory.added') continue;
      const payload = ev.payload as Record<string, unknown> | undefined;
      if (payload?.type !== 'lesson' && payload?.type !== 'complaint') continue;
      if (payload.memory_id === aggregateId) continue;
      // теги события из payload.tags; отсутствуют → класс не совпадает
      const tags = Array.isArray(payload?.tags) ? payload.tags : [];
      if (!tags.some((t) => typeof t === 'string' && classTags.has(t))) continue;
      const ts = Date.parse(ev.timestamp);
      if (ts > anchor - DECAY_WINDOW_MS && ts <= anchor) {
        if (payload.type === 'lesson') lessonsBefore += 1;
        else complaintsBefore += 1;
      } else if (ts > anchor && ts <= anchor + DECAY_WINDOW_MS) {
        if (payload.type === 'lesson') lessonsAfter += 1;
        else complaintsAfter += 1;
      }
    }
    out.push({ aggregateId, sources: sourceIds.size, lessonsBefore, lessonsAfter, complaintsBefore, complaintsAfter });
  }
  // свежие агрегаты сверху (ISO-строки сортируются лексикографически = хронология)
  return out.sort((a, b) => (anchorById.get(b.aggregateId) ?? '').localeCompare(anchorById.get(a.aggregateId) ?? ''));
}

/** Steward view Q12: мутации за окно weeks (то же, что weekly activity), жалобная воронка,
 * SLA-эскалации (dispatch_ages >= 3), рецидивы, churn, доля авто-мутаций,
 * затухание класса агрегатов (2.14 §7.4). */
function buildSteward(
  events: MemoryEvent[],
  complaints: ComplaintRecord[],
  objects: MemoryObject[],
  now: Date,
  weeks: number,
  aggregationEdges: Relation[]
): StewardView {
  const keys = weekBuckets(now, weeks);

  // мутации: виды + недели + churn + авто-доля
  const kindCount = new Map<string, number>(MUTATION_KINDS.map((k) => [k, 0]));
  const weekTotal = new Map<string, number>(keys.map((k) => [k, 0]));
  const mutationsById = new Map<string, number>();
  let totalMutations = 0;
  let autoMutations = 0;
  for (const ev of events) {
    const kind = mutationKindOf(ev);
    if (kind === null) continue;
    if (!weekTotal.has(mondayOf(ev.timestamp))) continue; // вне окна
    kindCount.set(kind, (kindCount.get(kind) ?? 0) + 1);
    weekTotal.set(mondayOf(ev.timestamp), (weekTotal.get(mondayOf(ev.timestamp)) ?? 0) + 1);
    totalMutations += 1;
    if (ev.actor === 'system:wolf') autoMutations += 1;
    const mid = (ev.payload as Record<string, unknown> | undefined)?.memory_id;
    if (typeof mid === 'string') mutationsById.set(mid, (mutationsById.get(mid) ?? 0) + 1);
  }

  // жалобная воронка
  const filed = complaints.filter(({ ts }) => weekTotal.has(mondayOf(ts))).length;
  let resolved = 0;
  let rejected = 0;
  for (const ev of events) {
    if (!weekTotal.has(mondayOf(ev.timestamp))) continue;
    if (ev.type === 'memory.resolved') resolved += 1;
    if (ev.type === 'memory.transitioned' && (ev.payload as Record<string, unknown> | undefined)?.to === 'rejected') {
      rejected += 1;
    }
  }
  // время жизни: resolved-событие − первый complaint по тому же id (в часах)
  const firstComplaintById = new Map<string, string>();
  for (const { objectId, ts } of complaints) {
    if (objectId === undefined) continue;
    const first = firstComplaintById.get(objectId);
    if (first === undefined || ts < first) firstComplaintById.set(objectId, ts);
  }
  const lifetimes: number[] = [];
  for (const ev of events) {
    if (ev.type !== 'memory.resolved') continue;
    const mid = (ev.payload as Record<string, unknown> | undefined)?.memory_id;
    if (typeof mid !== 'string') continue;
    const first = firstComplaintById.get(mid);
    if (first === undefined) continue;
    lifetimes.push((Date.parse(ev.timestamp) - Date.parse(first)) / 3_600_000);
  }
  const avgLifetimeHours = lifetimes.length > 0 ? lifetimes.reduce((s, v) => s + v, 0) / lifetimes.length : null;

  // SLA: объекты с dispatch_ages >= 3 (passthrough-поле)
  let slaEscalations = 0;
  for (const o of objects) {
    const dispatchAges = finiteNumber((o as Record<string, unknown>).dispatch_ages);
    if (dispatchAges !== null && dispatchAges >= 3) slaEscalations += 1;
  }

  // рецидивы: ≥2 жалобы на объект И update по нему строго между первой и последней жалобой
  const complaintTsById = new Map<string, string[]>();
  for (const { objectId, ts } of complaints) {
    if (objectId === undefined) continue;
    const times = complaintTsById.get(objectId) ?? [];
    times.push(ts);
    complaintTsById.set(objectId, times);
  }
  const updateTsById = new Map<string, string[]>();
  for (const ev of events) {
    if (ev.type !== 'memory.updated') continue;
    const mid = (ev.payload as Record<string, unknown> | undefined)?.memory_id;
    if (typeof mid !== 'string') continue;
    const arr = updateTsById.get(mid) ?? [];
    arr.push(ev.timestamp);
    updateTsById.set(mid, arr);
  }
  let recidivismCount = 0;
  for (const [id, tsList] of complaintTsById) {
    if (tsList.length < 2) continue;
    const sorted = [...tsList].sort();
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    if ((updateTsById.get(id) ?? []).some((ts) => ts > first && ts < last)) recidivismCount += 1;
  }

  const churnIds = [...mutationsById.entries()]
    .filter(([, n]) => n >= 2)
    .map(([id]) => id)
    .sort();

  return {
    mutations: MUTATION_KINDS.map((kind) => ({ kind, count: kindCount.get(kind) ?? 0 })),
    mutationsByWeek: keys.map((week) => ({ week, total: weekTotal.get(week) ?? 0 })),
    complaintFunnel: { filed, resolved, rejected, avgLifetimeHours, slaEscalations },
    recidivismCount,
    churnIds,
    autoMutationSharePct: totalMutations > 0 ? (autoMutations / totalMutations) * 100 : null,
    aggregationDecay: buildAggregationDecay(events, objects, aggregationEdges),
  };
}

/** Experiment readiness Q10: доля run-сигналов с experiment.arm; выборки по группам. */
function buildReadiness(signals: SignalEvent[]): ExperimentReadiness {
  const runs = signals.filter((s) => s.event === 'run');
  let withArm = 0;
  const byArm = new Map<string, number>();
  const byExperiment = new Map<string, number>();
  for (const ev of runs) {
    const experiment = ev.experiment as { arm?: unknown; id?: unknown } | undefined;
    const arm = experiment?.arm;
    if (typeof arm === 'string' && arm !== '') {
      withArm += 1;
      byArm.set(arm, (byArm.get(arm) ?? 0) + 1);
    }
    const id = experiment?.id;
    if (typeof id === 'string' && id !== '') byExperiment.set(id, (byExperiment.get(id) ?? 0) + 1);
  }
  const totalRuns = runs.length;
  return {
    totalRuns,
    withArm,
    withArmPct: totalRuns > 0 ? (withArm / totalRuns) * 100 : null,
    byArm: [...byArm.entries()].map(([arm, n]) => ({ arm, runs: n })).sort((a, b) => a.arm.localeCompare(b.arm)),
    byExperiment: [...byExperiment.entries()]
      .map(([experiment, n]) => ({ experiment, runs: n }))
      .sort((a, b) => b.runs - a.runs || a.experiment.localeCompare(b.experiment)),
  };
}

// ---------------------------------------------------------------------------
// Use-case
// ---------------------------------------------------------------------------

/** Парсер голоса мнения (поле vote → body `VOTE:` → TIMEOUT).
 * P203: перенесён из удалённого tally-use-case — чтение council-данных живое. */
function extractVote(op: MemoryObject): string {
  const raw = (op as Record<string, unknown>).vote;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  const m = op.body.match(/^VOTE:\s*(\S+)/m);
  return m ? m[1] : 'TIMEOUT';
}

/** A9 (2.18.0 REQ-01, NFR-01; 2.18.2 F-02): claims мнения; legacy-запись без поля → [] —
 * чтение исторических советов не падает и не даёт мусора; пустые/пробельные строки отсекаются. */
export function extractClaims(op: MemoryObject): string[] {
  const raw = (op as Record<string, unknown>).claims;
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
}

/** A9: метаданные синтеза (5 полей v2-контракта, design §3.1). */
export interface SynthesisMeta {
  accepted_claims: string[];
  rejected_alternatives: { claim: string; reason: string }[];
  unresolved_dissent: string[];
  confidence: MemoryObject['confidence'];
  required_validation: string[];
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
}

/** A9: v2-метаданные синтеза; legacy-синтез без новых полей → пустые списки и
 * confidence 'medium' (ADR-9) — чтение не падает (NFR-01). */
export function extractSynthesisMeta(s: MemoryObject): SynthesisMeta {
  const raw = s as Record<string, unknown>;
  const rejected = raw.rejected_alternatives;
  const conf = s.confidence;
  return {
    accepted_claims: stringList(raw.accepted_claims),
    rejected_alternatives: Array.isArray(rejected)
      ? rejected.filter(
          (r): r is { claim: string; reason: string } =>
            typeof r === 'object' &&
            r !== null &&
            typeof (r as { claim?: unknown }).claim === 'string' &&
            typeof (r as { reason?: unknown }).reason === 'string'
        )
      : [],
    unresolved_dissent: stringList(raw.unresolved_dissent),
    confidence: conf === 'low' || conf === 'high' ? conf : 'medium',
    required_validation: stringList(raw.required_validation),
  };
}

/** Консилиумы: вопросы/мнения/синтезы из councils-subdir + relations answers/based_on.
 * Чистая агрегация по уже выгруженным объектам; ровно два вызова relations.list
 * (predicate answers и based_on — без N+1 по вопросам). Голоса — extractVote
 * выше (единственный парсер).
 * REL-231-A (S12): записи читаются через единый normalizer — legacy-типы,
 * alias-notes и envelope-notes; один memory id считается один раз (дедуп,
 * приоритет представления legacy > alias > envelope). */
async function buildCouncils(
  objects: MemoryObject[],
  relations: RelationLog,
  now: Date,
  weeks: number
): Promise<CouncilsView> {
  const byId = new Map(objects.map((o) => [o.id, o]));
  // классификация + дедуп по id: при нескольких представлениях одного id
  // побеждает legacy, затем alias, затем envelope (на практике у id одно представление)
  const sourcePriority: Record<'legacy' | 'alias' | 'envelope', number> = { legacy: 0, alias: 1, envelope: 2 };
  const recordsById = new Map<string, { o: MemoryObject; rec: ClassifiedCouncilRecord }>();
  for (const o of objects) {
    const rec = classifyCouncilRecord(o);
    if (rec.kind === null) continue;
    const cur = recordsById.get(o.id);
    if (cur === undefined || sourcePriority[rec.source] < sourcePriority[cur.rec.source]) {
      recordsById.set(o.id, { o, rec });
    }
  }
  const records = [...recordsById.values()];
  const recById = new Map(records.map((r) => [r.o.id, r]));
  const questions = records.filter((r) => r.rec.kind === 'question');
  const opinions = records.filter((r) => r.rec.kind === 'opinion');
  const syntheses = records.filter((r) => r.rec.kind === 'synthesis');

  // вопрос → id его мнений; субъект-реляция засчитывается только если это
  // существующее в store мнение (парсер council-голосов — локальный, ниже)
  const answersByQuestion = new Map<string, string[]>();
  for (const r of await relations.list({ predicate: 'answers' })) {
    if (recById.get(r.subject)?.rec.kind !== 'opinion') continue;
    const arr = answersByQuestion.get(r.object) ?? [];
    arr.push(r.subject);
    answersByQuestion.set(r.object, arr);
  }

  // недельные бакеты (те же ключи, что weekly activity) по mondayOf(created_at)
  const buckets = new Map<string, CouncilWeekActivity>(
    weekBuckets(now, weeks).map((week) => [week, { week, questions: 0, opinions: 0, syntheses: 0 }])
  );
  const bump = (o: MemoryObject, key: 'questions' | 'opinions' | 'syntheses'): void => {
    const b = buckets.get(mondayOf(o.created_at));
    if (b !== undefined) b[key] += 1;
  };
  for (const { o } of questions) bump(o, 'questions');
  for (const { o } of opinions) bump(o, 'opinions');
  for (const { o } of syntheses) bump(o, 'syntheses');
  const weeksOut = [...buckets.values()];
  const inWindow = weeksOut.reduce((sum, w) => sum + w.questions, 0);

  // per-question статистика по ВСЕМ вопросам (вопрос без мнений — 0)
  const counts = questions.map(({ o }) => (answersByQuestion.get(o.id) ?? []).length);

  // участие: мнения по агенту (voter = created_by, прецедент CouncilTally);
  // envelope-мнение идентифицирует эксперта payload.expert_id (fallback created_by)
  const partAcc = new Map<string, number>();
  for (const { o, rec } of opinions) {
    const expert = rec.envelope?.payload.expert_id;
    const agent = typeof expert === 'string' && expert.trim() !== '' ? expert : o.created_by;
    partAcc.set(agent, (partAcc.get(agent) ?? 0) + 1);
  }
  // W8/F5: participation считает только МНЕНИЯ (expert_id envelope-мнений,
  // fallback created_by); actual_participants синтеза не создают opinions:1 —
  // участие-без-мнения видно в envelope_participation (declared vs opinions),
  // это и есть разделение «участие ≠ валидное мнение» (design §3)
  const participation = [...partAcc.entries()]
    .map(([agent, n]) => ({ agent, opinions: n }))
    .sort((a, b) => b.opinions - a.opinions || a.agent.localeCompare(b.agent));

  // голоса: legacy — единый парсер extractVote (поле vote → body VOTE: → TIMEOUT),
  // семантика старых council-opinion неизменна (NFR-02). REL-231-A AC-W5-3:
  // alias-мнение без голоса и envelope-мнение (payload.vote нет в контракте,
  // D-W5-1) в votes не попадают — TIMEOUT остаётся только у legacy-типа.
  const voteOf = (o: MemoryObject, rec: ClassifiedCouncilRecord): string | null => {
    if (rec.source === 'legacy') return extractVote(o);
    if (rec.source === 'alias') {
      const raw = (o as Record<string, unknown>).vote;
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
      const m = o.body.match(/^VOTE:\s*(\S+)/m);
      return m?.[1] ?? null;
    }
    return null;
  };
  const tally = (ops: string[]): Record<string, number> => {
    const v: Record<string, number> = {};
    for (const opId of ops) {
      const r = recById.get(opId);
      if (r === undefined) continue;
      const vote = voteOf(r.o, r.rec);
      if (vote === null) continue;
      v[vote] = (v[vote] ?? 0) + 1;
    }
    return v;
  };
  const votes = tally(opinions.map(({ o }) => o.id));

  // синтез: вопрос «с синтезом» = ∃ синтез с based_on → мнение этого вопроса;
  // берём самый ранний подходящий синтез (медиана времени до синтеза)
  const questionByOpinionId = new Map<string, string>();
  for (const [qid, opIds] of answersByQuestion) {
    for (const opId of opIds) questionByOpinionId.set(opId, qid);
  }
  const earliestSynByQuestion = new Map<string, string>();
  for (const r of await relations.list({ predicate: 'based_on' })) {
    const syn = recById.get(r.subject);
    if (syn?.rec.kind !== 'synthesis') continue;
    const qid = questionByOpinionId.get(r.object);
    if (qid === undefined) continue;
    const cur = earliestSynByQuestion.get(qid);
    if (cur === undefined || syn.o.created_at < cur) earliestSynByQuestion.set(qid, syn.o.created_at);
  }
  const questionsWithSynthesis = earliestSynByQuestion.size;
  const hours = [...earliestSynByQuestion].map(
    ([qid, synTs]) => (Date.parse(synTs) - Date.parse(byId.get(qid)!.created_at)) / 3_600_000
  );
  hours.sort((a, b) => a - b);
  const medianHours =
    hours.length === 0
      ? null
      : hours.length % 2 === 1
        ? hours[(hours.length - 1) / 2]!
        : (hours[hours.length / 2 - 1]! + hours[hours.length / 2]!) / 2;

  // открытые вопросы: возраст, число мнений, расклад голосов
  const openQuestions: CouncilOpenQuestion[] = questions
    .filter(({ o }) => o.status === 'open')
    .map(({ o }) => {
      const opIds = answersByQuestion.get(o.id) ?? [];
      return {
        id: o.id,
        title: o.title,
        daysOpen: Math.floor((now.getTime() - Date.parse(o.created_at)) / 86_400_000),
        opinions: opIds.length,
        votes: tally(opIds),
      };
    })
    .sort((a, b) => b.daysOpen - a.daysOpen || a.id.localeCompare(b.id));

  // REL-231-A: claims/meta envelope-записей лежат в payload, у legacy/alias — top-level
  const claimsOf = (r: { o: MemoryObject; rec: ClassifiedCouncilRecord }): string[] =>
    r.rec.envelope === undefined
      ? extractClaims(r.o)
      : extractClaims(r.rec.envelope.payload as unknown as MemoryObject);
  const synthesisMetaOf = (r: { o: MemoryObject; rec: ClassifiedCouncilRecord }): SynthesisMeta =>
    r.rec.envelope === undefined
      ? extractSynthesisMeta(r.o)
      : extractSynthesisMeta(r.rec.envelope.payload as unknown as MemoryObject);
  // AC-W5-4: «заявлено N участников — мнений M» по каждому envelope-синтезу
  const envelopeParticipation = syntheses
    .filter(({ rec }) => rec.source === 'envelope')
    .map(({ o, rec }) => ({
      synthesis_id: o.id,
      declared_participants:
        stringList(rec.envelope?.payload.actual_participants).length +
        stringList(rec.envelope?.payload.missing_participants).length,
      opinions: stringList(rec.envelope?.payload.opinion_ids).length,
    }))
    .sort((a, b) => a.synthesis_id.localeCompare(b.synthesis_id));

  return {
    questions: {
      total: questions.length,
      inWindow,
      open: questions.filter(({ o }) => o.status === 'open').length,
    },
    opinions: {
      total: opinions.length,
      perQuestionMin: questions.length > 0 ? Math.min(...counts) : null,
      perQuestionAvg: questions.length > 0 ? counts.reduce((s, v) => s + v, 0) / counts.length : null,
      perQuestionMax: questions.length > 0 ? Math.max(...counts) : null,
    },
    participation,
    votes,
    synthesis: {
      questionsWithSynthesis,
      sharePct: questions.length > 0 ? (questionsWithSynthesis / questions.length) * 100 : null,
      medianHours,
    },
    // A9 (2.18.0 REQ-01; 2.18.2 F-02; 2.18.3): аудируемость советов — мнения с валидными claims (≠0 = v2) и
    // суммарный неразрешённый dissent; legacy без полей даёт 0 (NFR-01)
    opinions_with_claims_count: opinions.reduce((sum, r) => sum + (claimsOf(r).length > 0 ? 1 : 0), 0),
    audited_count: opinions.reduce((sum, r) => sum + (claimsOf(r).length > 0 ? 1 : 0), 0),
    structured_claims_count: opinions.reduce((sum, r) => sum + claimsOf(r).length, 0),
    unresolved_dissent_total: syntheses.reduce((sum, r) => sum + synthesisMetaOf(r).unresolved_dissent.length, 0),
    weeks: weeksOut,
    openQuestions,
    // поле отсутствует без envelope-синтезов — legacy-наборы неизменны (NFR-02)
    ...(envelopeParticipation.length > 0 ? { envelope_participation: envelopeParticipation } : {}),
  };
}

/**
 * Полный аналитический отчёт M5 из трёх портов: чистая агрегация, детерминированная.
 * Не падает на пустой памяти — все блоки возвращают нули/null/пустые массивы.
 */
export async function buildAnalyticsReport(deps: AnalyticsDeps, input: AnalyticsInput): Promise<AnalyticsReport> {
  const thresholds = resolveLifecycleThresholds(input.thresholds);
  const now = deps.clock.now();
  // ponytail: store.list() — полный reparse всех md; ровно один вызов на отчёт (прецедент generateInsights)
  const allObjects = await deps.store.list();
  const events = await deps.log.readAll();
  const weeks = input.weeks ?? 8;

  // P1 D7: дедуп signals по event_id (остаётся первая копия по порядку) — повтор не
  // попадает ни в один построитель отчёта; считается метрикой duplicateEventRatePct.
  const seenEventIds = new Set<string>();
  let duplicateLines = 0;
  const signals: SignalEvent[] = [];
  for (const s of input.signals) {
    if (s.event_id === undefined) {
      signals.push(s);
      continue;
    }
    if (seenEventIds.has(s.event_id)) {
      duplicateLines += 1;
      continue;
    }
    seenEventIds.add(s.event_id);
    signals.push(s);
  }

  const complaints = readComplaints(allObjects, signals);
  const memory = {
    ...buildMemoryLedger(allObjects, events, signals, complaints, now, thresholds),
    // P2 D4: воронка added→applied + атрибуция accepted-вердиктов к инъекциям
    funnel: buildLifecycleFunnel(allObjects.length, signals),
    attribution: buildAttribution(signals),
    // P3 D3: per-memory ROI (корреляционная витрина)
    roi: buildMemoryRoi(signals),
  };
  // P1 D4: канонический источник run-метрик — сигналы + compat-мерж legacy run-log
  const runEntries = mergeRunEntries(signals, input.runLogText);
  const tools = buildToolLedger(
    allObjects.filter((o) => o.type === 'tool'),
    signals,
    runEntries,
    input.patternThreshold ?? DEFAULT_PATTERN_THRESHOLD
  );
  const rules = buildRuleRanking(
    allObjects.filter((o) => o.type === 'rule'),
    signals
  );
  const weeklyActivity = buildWeeklyActivity(events, signals, now, weeks);
  const outliers = buildOutliers(runEntries, input.pricing, input.topOutliers ?? 10);
  const acceptance = buildAcceptance(signals, input.routerLog, now, input.signalLogStats?.malformedLines ?? 0);
  const agents = buildAgents(signals, allObjects, input.pricing, acceptance.acceptedByAgent, complaints);
  // 2.14 §7.4: рёбра aggregates для метрики затухания (IO здесь — buildSteward чистый;
  // прецедент filtered-list — buildCouncils)
  const aggregationEdges = await deps.relations.list({ predicate: 'aggregates' });
  const steward = buildSteward(events, complaints, allObjects, now, weeks, aggregationEdges);
  const readiness = buildReadiness(signals);
  const councils = await buildCouncils(allObjects, deps.relations, now, weeks);
  const coordination = buildCoordination(signals, events); // P2 D5
  const campaign = buildCampaignView(signals); // P3 D2
  const delivery = buildDelivery(signals, input.routerLog, input.skillInvocations); // P110
  const coverage = buildCoverage(signals);
  // D6: unknown-model и pricing-coverage по дедуплицированным run-сигналам
  const runSignals = signals.filter((s) => s.event === 'run');
  const unknownModels = runSignals.filter((s) => s.gen_ai.modelID === null || s.gen_ai.modelID === 'unknown').length;
  const runsWithTokens = runSignals.filter((s) => s.tokens !== undefined);
  const pricedRuns =
    input.pricing === undefined
      ? 0
      : runsWithTokens.filter((s) => runCostUsd(s.tokens, input.pricing, s.gen_ai.modelID) !== null).length;
  // D7: без signalLogStats (старые вызывающие) → n/a; totalLines=0 → null-процент
  const dataQuality: DataQualityStats = {
    validEventRatePct:
      input.signalLogStats === undefined || input.signalLogStats.totalLines <= 0
        ? null
        : ((input.signalLogStats.totalLines - input.signalLogStats.malformedLines) / input.signalLogStats.totalLines) *
          100,
    malformedLines: input.signalLogStats?.malformedLines ?? 0,
    // доля событий-дубликатов среди всех событий с event_id (v1-записи без id не учитываются)
    duplicateEventRatePct:
      seenEventIds.size + duplicateLines > 0 ? (duplicateLines / (seenEventIds.size + duplicateLines)) * 100 : null,
    unknownModelRatePct: runSignals.length > 0 ? (unknownModels / runSignals.length) * 100 : null,
    pricingCoveragePct:
      input.pricing === undefined || runsWithTokens.length === 0 ? null : (pricedRuns / runsWithTokens.length) * 100,
    completeTraceRatePct: null,
    completeTraceRateReason: 'span model planned P2',
  };
  // 3.2.0 T-09 (REQ-11): срезы по уникальным вызовам — те же дедуплицированные
  // signals; council-сессии из существующих source.session_id council-записей.
  const councilSessions = new Set<string>();
  for (const o of allObjects) {
    if (classifyCouncilRecord(o).kind !== null && o.source?.session_id) councilSessions.add(o.source.session_id);
  }
  const slices = buildCallSlices(signals, { pricing: input.pricing, councilSessions });
  return {
    generatedAt: now.toISOString(),
    thresholds,
    memory,
    tools,
    rules,
    weeklyActivity,
    outliers,
    agents,
    steward,
    readiness,
    councils,
    coordination,
    campaign,
    delivery,
    // acceptedByAgent (Map, не-JSON) остаётся внутренним — в отчёт идут публичные поля
    acceptance: {
      accepted: acceptance.accepted,
      costPerAcceptedTask: acceptance.costPerAcceptedTask,
      router: acceptance.router,
      toolCalls: acceptance.toolCalls,
      errorClasses: acceptance.errorClasses,
      bursts: acceptance.bursts,
      searchFollow: acceptance.searchFollow,
      vitality: acceptance.vitality,
      dataQuality: acceptance.dataQuality,
    },
    coverage,
    dataQuality,
    slices,
  };
}

// ---------------------------------------------------------------------------
// Effectiveness (P221 §6.5: консолидация панели, ранее отдельный use-case-модуль)
// ---------------------------------------------------------------------------

/**
 * E1.2: панель эффективности памяти по пробегу (`analytics --view effectiveness`).
 * Только агрегация существующих данных (store, relations, event-log, signals,
 * run-log), без LLM и без выдуманных чисел: мало данных → null → панель печатает n/a.
 *
 * Методика шума: docs/research/memory-audit-2026-08-29.md «пишется-но-не-читается» —
 * объект шум, если нет ни одной связи (relations) и ни одного события в event-log
 * кроме memory.added; memory.scan.updated = подтверждение актуальности сканом =
 * использование. Объекты document-ref — функциональный «индекс документов»
 * (использование = регистрация/обновление сканом), исключены из метрики шума
 * и показываются отдельной строкой documents (калибровка 2026-08-30).
 * Объекты со статусом archived исключены аналогично (из числителя и знаменателя):
 * архивация — легитимный способ снижения шума; показываются строкой archived.
 * Пороги статусов — config learning.effectiveness_thresholds.
 */

// Локальные копии из learn-decay.ts (P221: новый импорт оттуда запрещён — файл
// умирает в параллельном потоке C; существующий импорт silentRuleIds остаётся)

/** Окно молчания правила для rule_utilization-дрейфа [ВА] (§16). */
const SILENT_RULE_WINDOW_SESSIONS = 30;
/** Минимум delivery-событий в логе, чтобы судить об утилизации правил [ВА] (§16). */
const SILENT_RULE_MIN_DELIVERIES = 20;

/** Пробег = упорядоченные уникальные session_id из run-событий
 * (порядок первого появления в логе = хронология). */
function countSessions(signals: SignalEvent[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ev of signals) {
    if (ev.event !== 'run' || ev.session_id === null) continue;
    if (!seen.has(ev.session_id)) {
      seen.add(ev.session_id);
      out.push(ev.session_id);
    }
  }
  return out;
}

/** Пороги статусов панели (проценты). */
export interface EffectivenessThresholds {
  noiseOk: number;
  noiseWarn: number;
  silentOk: number;
}

export const DEFAULT_EFFECTIVENESS_THRESHOLDS: EffectivenessThresholds = {
  noiseOk: 20,
  noiseWarn: 40,
  silentOk: 30,
};

/** M3: блок «Абсолюты» — из run-СИГНАЛОВ (rev.4), не из run-log. */
export interface TotalsBlock {
  runs: number;
  /** run-сигналы с outcome !== 'ok'. */
  processFailures: number;
  sumWeighted: number;
  /** null = ни один run-сигнал не несёт tokens (до M1-данных). */
  sumTokens: RawTokens | null;
  /** cache_read/(input+cache_read)×100; null при sumTokens null или знаменателе 0. */
  cacheHitRatio: number | null;
  avgDurationMs: number | null;
  costUsd: number | null;
  byModel: Array<{
    model: string;
    runs: number;
    processFailures: number;
    sumWeighted: number;
    avgDurationMs: number | null;
    costUsd: number | null;
    /** costUsd/(runs-processFailures); null если costUsd null или завершённых 0. */
    costPerCompletedRun: number | null;
  }>;
}

export type BlockStatus = 'OK' | 'WARN' | 'BAD' | 'NO_DATA';

/** Шум: null → NO_DATA; <noiseOk → OK; <=noiseWarn → WARN; иначе BAD. */
export function classifyNoise(share: number | null, t: EffectivenessThresholds): BlockStatus {
  if (share === null) return 'NO_DATA';
  if (share < t.noiseOk) return 'OK';
  return share <= t.noiseWarn ? 'WARN' : 'BAD';
}

/** Молчащие правила: null → NO_DATA; <silentOk → OK; иначе BAD. */
export function classifySilent(share: number | null, t: EffectivenessThresholds): BlockStatus {
  if (share === null) return 'NO_DATA';
  return share < t.silentOk ? 'OK' : 'BAD';
}

/** Override из config поверх дефолтов (E1.2); битые/чужие поля отбрасываются схемой. */
export function resolveThresholds(override?: Partial<EffectivenessThresholds>): EffectivenessThresholds {
  return { ...DEFAULT_EFFECTIVENESS_THRESHOLDS, ...override };
}

export interface EffectivenessReport {
  /** Блок 1: правила (информативный). prevented/checked — null при отсутствии holdout-данных (Ф22). */
  rules: { activeRules: number; prevented: number | null; checked: number | null };
  /** Блок 2: инструменты (информационный). */
  tools: { toolCount: number; totalUsage: number; economy: EconomyResult };
  /** Блок 3: доставка→срабатывание. */
  delivery: {
    deliveryEvents: number;
    triggeredObjects: number;
    activeRules: number;
    silentRules: number;
    /** false — окно молчания ещё не набралось (мало пробега), silentShare = null. */
    enoughDeliveryData: boolean;
    /** null — мало delivery-данных (окно silentRuleIds) или нет активных правил. */
    silentShare: number | null;
  };
  /** Блок 4: шум памяти («пишется-но-не-читается»); documents — document-ref, исключённые из метрики; archived — вне метрики (строка панели). */
  noise: { totalObjects: number; writeOnly: number; share: number | null; documents: number; archived: number };
  noiseStatus: BlockStatus;
  silentStatus: BlockStatus;
  /** Блок 5: роутинг по моделям (информационный); сортировка по tasks убыв. */
  routing: Array<{ model: string; tasks: number; medianWeighted: number | null }>;
  /** Блок 6 «Абсолюты» (M3). */
  totals: TotalsBlock;
}

/** M3: агрегация run-сигналов в блок абсолютов; пустые данные → нули/null, не выдумываем. */
function buildTotals(signals: SignalEvent[], pricing?: PricingTable): TotalsBlock {
  const runs = signals.filter((s) => s.event === 'run');
  const processFailures = runs.filter((s) => s.outcome !== 'ok').length;
  const sumWeighted = runs.reduce((sum, s) => sum + (s.weighted ?? 0), 0);

  let sumTokens: RawTokens | null = null;
  const durations: number[] = [];
  let costUsd: number | null = null;
  const byModelMap = new Map<
    string,
    { runs: number; processFailures: number; sumWeighted: number; durations: number[]; costUsd: number | null }
  >();
  for (const s of runs) {
    if (typeof s.duration_ms === 'number' && Number.isFinite(s.duration_ms)) durations.push(s.duration_ms);
    if (s.tokens !== undefined && s.tokens !== null) {
      if (sumTokens === null) sumTokens = { input: 0, output: 0, cache_read: 0 };
      sumTokens.input += s.tokens.input;
      sumTokens.output += s.tokens.output;
      sumTokens.cache_read += s.tokens.cache_read;
    }
    const c = runCostUsd(s.tokens, pricing, s.gen_ai.modelID);
    if (c !== null) costUsd = (costUsd ?? 0) + c;

    const model = s.gen_ai.modelID ?? 'unknown';
    const row = byModelMap.get(model) ?? { runs: 0, processFailures: 0, sumWeighted: 0, durations: [], costUsd: null };
    row.runs += 1;
    if (s.outcome !== 'ok') row.processFailures += 1;
    row.sumWeighted += s.weighted ?? 0;
    if (typeof s.duration_ms === 'number' && Number.isFinite(s.duration_ms)) row.durations.push(s.duration_ms);
    if (c !== null) row.costUsd = (row.costUsd ?? 0) + c;
    byModelMap.set(model, row);
  }

  const avg = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
  const denom = sumTokens === null ? 0 : sumTokens.input + sumTokens.cache_read;

  const byModel = [...byModelMap.entries()]
    .map(([model, row]) => {
      const completedRuns = row.runs - row.processFailures;
      return {
        model,
        runs: row.runs,
        processFailures: row.processFailures,
        sumWeighted: row.sumWeighted,
        avgDurationMs: avg(row.durations),
        costUsd: row.costUsd,
        costPerCompletedRun: row.costUsd === null || completedRuns === 0 ? null : row.costUsd / completedRuns,
      };
    })
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));

  return {
    runs: runs.length,
    processFailures,
    sumWeighted,
    sumTokens,
    cacheHitRatio: sumTokens === null || denom === 0 ? null : (sumTokens.cache_read / denom) * 100,
    avgDurationMs: avg(durations),
    costUsd,
    byModel,
  };
}

/**
 * Пять блоков отчёта из одних портов: чистая агрегация, детерминированная.
 * Не падает на пустой памяти — все блоки возвращают нули/null.
 */
export async function buildEffectivenessReport(
  deps: { store: MemoryStore; log: EventLog; relations: RelationLog },
  input: {
    signals: SignalEvent[];
    runLogText: string | null;
    thresholds: EffectivenessThresholds;
    pricing?: PricingTable;
  }
): Promise<EffectivenessReport> {
  // Блок 1 «Правила»: активные + суммы holdout-полей Ф22 по rule/lesson (все статусы)
  const activeRuleObjects = await deps.store.list({ type: 'rule', status: 'active' });
  const activeRules = activeRuleObjects.length;
  let prevented = 0;
  let checked = 0;
  let hasHoldoutData = false;
  for (const type of ['rule', 'lesson'] as const) {
    for (const o of await deps.store.list({ type })) {
      const rec = o as Record<string, unknown>;
      const p = finiteNumber(rec.holdout_prevented);
      const c = finiteNumber(rec.holdout_checked);
      if (p !== null || c !== null) hasHoldoutData = true;
      prevented += p ?? 0;
      checked += c ?? 0;
    }
  }

  // Блок 2 «Инструменты»: реестр + экономика (переиспользуем toolStats —
  // P1 D4: сигнальный источник + legacy run-log, insufficient от analyzeEconomy)
  const { tools: toolRows, economy } = await toolStats(
    { store: deps.store },
    { signals: input.signals, runLogText: input.runLogText }
  );

  // Блок 3 «Доставка→срабатывание»: сигнальный лог + окно молчания из learn-decay
  const deliveries = input.signals.filter((s) => s.event === 'delivery');
  const triggered = new Set<string>();
  for (const ev of deliveries) {
    if (typeof ev.detail?.name === 'string') triggered.add(ev.detail.name);
  }
  const silent = silentRuleIds(input.signals);
  // то же пре-условие, что внутри silentRuleIds (ранний выход при малом пробеге):
  // count=0 в этом случае — «не знаем», а не «нет молчащих»
  const sessions = countSessions(input.signals).length;
  const enoughDeliveryData = deliveries.length >= SILENT_RULE_MIN_DELIVERIES && sessions > SILENT_RULE_WINDOW_SESSIONS;
  // silentRuleIds возвращает ВСЕ молчащие delivery-имена (любой тип — call-injection,
  // lesson и т.д.); делим только на правила и считаем только правила (прецедент:
  // runDecayPass фильтрует по active rules) — иначе доля могла бы превысить 100%
  const activeRuleIds = new Set(activeRuleObjects.map((o) => o.id));
  const silentRules = [...silent.ids].filter((id) => activeRuleIds.has(id)).length;
  const silentShare = enoughDeliveryData && activeRules > 0 ? (silentRules / activeRules) * 100 : null;

  // Блок 4 «Шум памяти»: нет связей И нет событий кроме memory.added (event-log).
  // document-ref — функциональный «индекс документов» (использование = регистрация/
  // обновление сканом), из метрики шума исключён и из числителя, и из знаменателя
  // (калибровка 2026-08-30); показывается отдельной строкой documents.
  // archived — вне метрики и из числителя, и из знаменателя: архивация —
  // легитимный способ снижения шума (иначе transition, помечающий объект
  // «использованным», почти не улучшал метрику); показывается строкой archived.
  // memory.scan.updated = подтверждение актуальности = использование: readIds-фильтр
  // («любое событие кроме memory.added») засчитывает scan-события автоматически.
  const allObjects = await deps.store.list();
  const documents = allObjects.filter((o) => o.type === 'document-ref').length;
  const archived = allObjects.filter((o) => o.status === 'archived').length;
  const noiseBase = allObjects.filter((o) => o.type !== 'document-ref' && o.status !== 'archived');
  const linked = new Set<string>();
  for (const r of await deps.relations.list()) {
    linked.add(r.subject);
    linked.add(r.object);
  }
  const readIds = new Set<string>();
  for (const ev of await deps.log.readAll()) {
    if (ev.type === 'memory.added') continue;
    const mid = (ev.payload as Record<string, unknown> | undefined)?.memory_id;
    if (typeof mid === 'string') readIds.add(mid);
  }
  const writeOnly = noiseBase.filter((o) => !linked.has(o.id) && !readIds.has(o.id)).length;
  const noiseShare = noiseBase.length > 0 ? (writeOnly / noiseBase.length) * 100 : null;

  // Блок 5 «Роутинг»: группировка run-метрик (P1 D4: сигнальный источник + legacy
  // run-log) по model, медиана weighted (медианы переиспользуем)
  const weightedByModel = new Map<string, number[]>();
  for (const entry of mergeRunEntries(input.signals, input.runLogText)) {
    const w = finiteNumber(entry.weighted);
    if (w === null) continue;
    const model = typeof entry.model === 'string' && entry.model !== '' ? entry.model : 'unknown';
    const arr = weightedByModel.get(model) ?? [];
    arr.push(w);
    weightedByModel.set(model, arr);
  }
  const routing = [...weightedByModel.entries()]
    .map(([model, values]) => ({ model, tasks: values.length, medianWeighted: median(values) }))
    .sort((a, b) => b.tasks - a.tasks || a.model.localeCompare(b.model));

  const noise = { totalObjects: noiseBase.length, writeOnly, share: noiseShare, documents, archived };
  return {
    rules: { activeRules, prevented: hasHoldoutData ? prevented : null, checked: hasHoldoutData ? checked : null },
    tools: { toolCount: toolRows.length, totalUsage: toolRows.reduce((sum, r) => sum + r.usage_count, 0), economy },
    delivery: {
      deliveryEvents: deliveries.length,
      triggeredObjects: triggered.size,
      activeRules,
      silentRules,
      enoughDeliveryData,
      silentShare,
    },
    noise,
    noiseStatus: classifyNoise(noiseShare, input.thresholds),
    silentStatus: classifySilent(silentShare, input.thresholds),
    routing,
    totals: buildTotals(input.signals, input.pricing),
  };
}

// ---------------------------------------------------------------------------
// View filter (§6.2: выборки Стюарда для CLI/MCP — задачи 9–11)
// ---------------------------------------------------------------------------

export interface AnalyticsViewFilter {
  view:
    | 'memory'
    | 'tools'
    | 'rules'
    | 'weeklyActivity'
    | 'agents'
    | 'steward'
    | 'outliers'
    | 'readiness'
    | 'councils'
    | 'coordination'
    | 'campaign'
    | 'delivery'
    | 'acceptance'
    | 'all';
  class?: 'new' | 'sleeper' | 'workhorse' | 'dead';
  type?: string;
  origin?: 'script' | 'model-native';
  agent?: string;
  silent?: boolean;
  top?: number;
}

export type AnalyticsViewPayload =
  | {
      view: 'memory';
      rows: MemoryLedgerRow[];
      garbage: GarbageStats;
      funnel: MemoryLifecycleFunnel;
      attribution: AttributionCoverage;
      roi: MemoryRoi;
    }
  | { view: 'tools'; rows: ToolLedgerRow[] }
  | { view: 'rules'; rows: RuleRankingRow[] }
  | { view: 'weeklyActivity'; weeks: WeeklyActivityWeek[] }
  | { view: 'agents'; rows: AgentLedgerRow[] }
  | { view: 'steward'; steward: StewardView }
  | { view: 'outliers'; runs: OutlierRun[] }
  | { view: 'readiness'; readiness: ExperimentReadiness }
  | { view: 'councils'; councils: CouncilsView }
  | { view: 'coordination'; coordination: CoordinationView }
  | { view: 'campaign'; campaign: CampaignView }
  | { view: 'delivery'; delivery: DeliveryView }
  | { view: 'acceptance'; acceptance: AcceptanceView }
  | { view: 'all'; report: AnalyticsReport };

/** Срез отчёта по view-фильтру (§6.2); top ограничивает строки, дефолт 20. */
export function filterAnalytics(report: AnalyticsReport, filter: AnalyticsViewFilter): AnalyticsViewPayload {
  const top = filter.top ?? 20;
  switch (filter.view) {
    case 'memory': {
      let rows = report.memory.rows;
      if (filter.class !== undefined) rows = rows.filter((r) => r.lifecycle === filter.class);
      if (filter.type !== undefined) rows = rows.filter((r) => r.type === filter.type);
      return {
        view: 'memory',
        rows: rows.slice(0, top),
        garbage: report.memory.garbage,
        funnel: report.memory.funnel,
        attribution: report.memory.attribution,
        // P3 D3: roi без top-лимита (срез делает render-слой); строки уже отсортированы
        roi: report.memory.roi,
      };
    }
    case 'tools': {
      let rows = report.tools;
      if (filter.origin !== undefined) rows = rows.filter((r) => r.origin === filter.origin);
      return { view: 'tools', rows: rows.slice(0, top) };
    }
    case 'rules': {
      let rows = report.rules;
      if (filter.silent !== undefined) rows = rows.filter((r) => r.silent === filter.silent);
      return { view: 'rules', rows: rows.slice(0, top) };
    }
    case 'weeklyActivity':
      return { view: 'weeklyActivity', weeks: report.weeklyActivity };
    case 'agents': {
      let rows = report.agents;
      if (filter.agent !== undefined) rows = rows.filter((r) => r.agent === filter.agent);
      return { view: 'agents', rows: rows.slice(0, top) };
    }
    case 'steward':
      return { view: 'steward', steward: report.steward };
    case 'outliers':
      return { view: 'outliers', runs: report.outliers.slice(0, top) };
    case 'readiness':
      return { view: 'readiness', readiness: report.readiness };
    case 'councils':
      return { view: 'councils', councils: report.councils };
    case 'coordination':
      return { view: 'coordination', coordination: report.coordination };
    case 'campaign':
      return { view: 'campaign', campaign: report.campaign };
    case 'delivery':
      // P110: top-срез из фильтра, остальные блоки целиком (JSON-сериализуемые)
      return {
        view: 'delivery',
        delivery: { ...report.delivery, topDelivered: report.delivery.topDelivered.slice(0, top) },
      };
    case 'acceptance':
      // report.acceptance = AcceptanceStats & AcceptanceView — JSON несёт и D4-поля
      return { view: 'acceptance', acceptance: report.acceptance };
    case 'all':
      return { view: 'all', report };
  }
}
