import { createHash } from 'node:crypto';
import { learningSignalRevision } from '../../domain/learning-signals.js';
import type { ToolReference } from './tool-evidence.js';
import { join } from 'path';
import { MemoryStore } from '../../ports/memory-store.port.js';
import { EventLog } from '../../ports/event-log.port.js';
import { Clock } from '../../ports/clock.port.js';
import { IdGenerator } from '../../ports/id-generator.port.js';
import { SearchIndex } from '../../ports/search-index.port.js';
import { MemoryLock } from '../../ports/memory-lock.port.js';
import { FileSystem } from '../../ports/file-system.port.js';
import { MemoryTypeDeclaration } from '../../domain/memory-types.js';
import { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import { UserFacingError } from '../../domain/errors.js';
import { recordToolCounters } from '../../adapters/sqlite/call-metrics.js';
import { addMemoryObject } from './add-memory-object.js';
import { transitionMemoryObject } from './transition-memory-object.js';
import {
  TOOL_NAME_RE,
  TOOL_LIVE_STATUSES,
  normalizeTag,
  normalizeTags,
  assertNoSecret,
  validateSecretInput,
  projectFile,
  projectDir,
  sourceVersion,
  verifySharedSource,
} from './tool-card.js';

/** Поля типа tool (extra поверх MemoryObject; см. декларацию в memory-types.ts). */
export interface ToolFields {
  name: string;
  script_path: string;
  language: string;
  source_digest?: string;
  contract_input?: string;
  contract_output?: string;
  contract_environment?: string;
  run_command?: string;
  cwd?: string;
  usage_count?: number;
  recent_run_hashes?: string[];
  last_used_at?: string;
  deprecation_reason?: string;
}

export type ToolObject = MemoryObject & ToolFields;

export interface ToolWikiLookup {
  pagesBySource(sourceId: string): Array<{ id: string; title: string }>;
}

export interface ToolLibrarianDeps {
  store: MemoryStore;
  log: EventLog;
  clock: Clock;
  idGen: IdGenerator;
  index?: SearchIndex;
  lock?: MemoryLock;
  declarations?: readonly MemoryTypeDeclaration[];
  fs: FileSystem;
  baseDir: string;
  /** 4.1.0 (REQ-08): Wiki-страницы по sources (только mem_<id>), для findTools. */
  wiki?: ToolWikiLookup;
  sharedRoot?: string;
}

export interface RegisterToolInput {
  scriptPath: string;
  name: string;
  language: string;
  contractIn?: string;
  contractOut?: string;
  contractEnvironment?: string;
  runCommand?: string;
  cwd?: string;
  tags?: string[];
  notes?: string;
  force?: boolean;
  createdBy: string;
  resourcePaths?: string[];
  update?: string;
}

export interface FindToolsInput {
  references?: ToolReference[];
  resolveForDelivery?: (id: string) => Promise<MemoryObject | null>;
  query: string;
  tag?: string;
  /** active | candidate | deprecated | archived | all; default — active + candidate. */
  status?: string;
  includeDeprecated?: boolean;
  limit?: number;
}

export interface ToolFindReviews {
  notes: number;
  pitfalls: number;
  latest?: { id: string; facet?: string; title: string; updatedAt: string };
  complaints: { open: number; total: number };
}

export interface ToolFindResult {
  via: 'id' | ToolReference['via'] | 'exact' | 'search' | 'related';
  tool: ToolObject;
  source_changed: boolean;
  reviews: ToolFindReviews;
  warnings: string[];
  wiki: Array<{ id: string; title: string }>;
}

export interface RegisterToolResult {
  toolId: string;
  /** Project-relative entrypoint; source files stay in the project. */
  scriptPath: string;
  similar: { id: string; name: string; status: string }[];
  /** true, если register --update перегенерировал существующий exposed SKILL.md. */
  exposedSkillRefreshed?: boolean;
  /** 4.1.1: предупреждения обновления (например, сброс устаревшей run_command). */
  warnings?: string[];
}

function asTool(obj: MemoryObject): ToolObject {
  return obj as ToolObject;
}

/** Токены для дедупа: lowercase, длина > 3 символов. */
function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9а-яё_]+/)
      .filter((t) => t.length > 3)
  );
}

async function findSimilar(
  store: MemoryStore,
  input: RegisterToolInput
): Promise<{ id: string; name: string; status: string }[]> {
  const newText = `${input.name} ${input.contractIn ?? ''} ${input.contractOut ?? ''}`;
  const newTokens = tokenize(newText);
  const tools = await store.list({ type: 'tool' });
  const similar: { id: string; name: string; status: string }[] = [];
  for (const obj of tools) {
    if (!TOOL_LIVE_STATUSES.includes(obj.status)) continue;
    const t = asTool(obj);
    const existingTokens = tokenize(`${t.name} ${t.contract_input ?? ''} ${t.contract_output ?? ''}`);
    const nameMatch = t.name === input.name;
    const tokenMatch = [...newTokens].some((tok) => existingTokens.has(tok));
    if (nameMatch || tokenMatch) similar.push({ id: t.id, name: t.name, status: t.status });
  }
  return similar;
}

/** Полный формат id памяти: mem_<YYYYMMDD>_[slug_]<hash6>[-N]. */
const TOOL_MEMORY_ID_RE = /^mem_\d{8}_(?:[a-z0-9]+(?:-[a-z0-9]+)*_)?[0-9a-f]{6}(?:-\d+)?$/;

/** Резолв ссылки на tool: полный mem_-id напрямую, иначе уникальное совпадение по полю name. */
async function resolveToolRef(deps: Pick<ToolLibrarianDeps, 'store'>, nameOrId: string): Promise<ToolObject> {
  if (TOOL_MEMORY_ID_RE.test(nameOrId)) {
    const obj = await deps.store.get(nameOrId);
    if (obj) {
      if (obj.type !== 'tool') throw new UserFacingError(`Tool not found: ${nameOrId}`);
      return asTool(obj);
    }
  }
  const matches = (await deps.store.list({ type: 'tool' })).filter((o) => asTool(o).name === nameOrId);
  if (matches.length === 0) throw new UserFacingError(`Tool not found: ${nameOrId}`);
  if (matches.length > 1) {
    throw new UserFacingError(
      `Ambiguous tool name "${nameOrId}" (${matches.length} objects): ${matches.map((m) => m.id).join(', ')}`
    );
  }
  return asTool(matches[0]!);
}

async function checkSource(deps: ToolLibrarianDeps, tool: ToolObject): Promise<void> {
  await projectFile(deps, tool.script_path);
  if (tool.cwd) await projectDir(deps, tool.cwd);
  const version = tool.source_digest;
  if (version?.startsWith('sha256:')) {
    const files = [tool.script_path, ...(tool.related?.files ?? [])];
    if ((await sourceVersion(deps, files)) !== version) {
      throw new UserFacingError(
        `Tool source changed: ${tool.name}; verify it and run "wolf tool register --update ${tool.name}"`
      );
    }
  }
}

/** 4.1.0 (ADR-6): неразрушающая проверка дрейфа для find/list — не бросает. */
export async function toolSourceChanged(
  deps: Pick<ToolLibrarianDeps, 'fs' | 'baseDir'>,
  tool: Pick<ToolObject, 'script_path' | 'source_digest' | 'related' | 'cwd'>
): Promise<boolean> {
  try {
    await projectFile(deps, tool.script_path);
    if (tool.cwd) await projectDir(deps, tool.cwd);
    const version = tool.source_digest;
    if (version?.startsWith('sha256:')) {
      const files = [tool.script_path, ...(tool.related?.files ?? [])];
      if ((await sourceVersion(deps, files)) !== version) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export async function registerTool(deps: ToolLibrarianDeps, input: RegisterToolInput): Promise<RegisterToolResult> {
  const run = async (): Promise<RegisterToolResult> => {
    validateSecretInput(input);
    // Имя — стабильный ключ карточки и `tool use <name>`; не путь к исходнику.
    if (!TOOL_NAME_RE.test(input.name)) {
      throw new UserFacingError(`Invalid tool name "${input.name}": only [a-z0-9-_], starting with a digit/letter`);
    }
    const relDest = await projectFile(deps, input.scriptPath);
    const current = input.update ? await resolveToolRef(deps, input.update) : undefined;
    if (current && current.name !== input.name) throw new UserFacingError('Updating a tool cannot rename its identity');
    const normalizedCwd = input.cwd !== undefined ? await projectDir(deps, input.cwd) : undefined;
    const normalizedTags = input.tags !== undefined ? normalizeTags(input.tags) : undefined;
    const resourceInputs =
      input.resourcePaths ?? (current?.related.files ?? []).filter((p) => p !== current?.script_path);
    const files = [relDest];
    for (const resource of resourceInputs) files.push(await projectFile(deps, resource));
    const uniqueFiles = [...new Set(files)].sort();
    const version = await sourceVersion(deps, uniqueFiles);
    if (current) await verifySharedSource(deps, uniqueFiles, version, normalizedCwd ?? current.cwd);
    // Коллизия имени — всегда отказ (даже с --force): name — ключ lookup'а,
    // два активных объекта сделали бы адресное использование неоднозначным.
    const taken = (await deps.store.list({ type: 'tool' })).filter(
      (o) => TOOL_LIVE_STATUSES.includes(o.status) && asTool(o).name === input.name && o.id !== current?.id
    );
    if (taken.length > 0) {
      const list = taken.map((o) => `${o.id} [${o.status}]`).join('; ');
      throw new UserFacingError(`Name "${input.name}" is already taken: ${list}. Choose another name`);
    }

    // Dedup-подсказка (search-before-write): похожие по контракту — только предупреждение.
    const similar = await findSimilar(deps.store, input);
    if (similar.length > 0 && !input.force && !current) {
      const list = similar.map((s) => `${s.name} (${s.id}) [${s.status}]`).join('; ');
      throw new UserFacingError(`Similar tools found: ${list}. Confirm the intent with --force`);
    }

    const extra: Record<string, unknown> = {
      name: input.name,
      script_path: relDest,
      source_digest: version,
      language: input.language,
      // store.save не применяет zod-дефолты — usage_count задаём явно.
      usage_count: 0,
    };
    if (input.contractIn !== undefined) extra.contract_input = input.contractIn;
    if (input.contractOut !== undefined) extra.contract_output = input.contractOut;
    if (input.contractEnvironment !== undefined) extra.contract_environment = input.contractEnvironment;
    if (input.runCommand !== undefined) extra.run_command = input.runCommand;
    if (normalizedCwd !== undefined) extra.cwd = normalizedCwd;

    if (current) {
      const entrypointChanged = current.script_path !== relDest;
      const clearRunCommand = entrypointChanged && input.runCommand === undefined && current.run_command !== undefined;
      const warnings: string[] = [];
      if (clearRunCommand) {
        warnings.push(
          `Run command cleared because the entrypoint changed from ${current.script_path} to ${relDest}; pass --run-command to set a new one`
        );
      }
      const patch = {
        script_path: relDest,
        language: input.language,
        source_digest: version,
        related: { ...current.related, files: uniqueFiles },
        ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
        ...(input.contractIn !== undefined ? { contract_input: input.contractIn } : {}),
        ...(input.contractOut !== undefined ? { contract_output: input.contractOut } : {}),
        ...(input.contractEnvironment !== undefined ? { contract_environment: input.contractEnvironment } : {}),
        ...(input.runCommand !== undefined ? { run_command: input.runCommand } : {}),
        ...(clearRunCommand ? { run_command: undefined } : {}),
        ...(normalizedCwd !== undefined ? { cwd: normalizedCwd } : {}),
        ...(input.notes !== undefined ? { body: input.notes } : {}),
      };
      const updated = await deps.store.update(current.id, patch as Partial<MemoryObject>);
      // 2.25.1 (defect 1): exposed SKILL.md не должен расходиться с карточкой после
      // register --update. Перегенерируем только файл с нашим маркером; пользовательский
      // файл без маркера не трогаем. Источник истины — обновлённая карточка.
      const skillPath = join(deps.baseDir, '.opencode', 'skills', asTool(updated).name, 'SKILL.md');
      const exposed = await deps.fs.readSmallTextFile(skillPath);
      let exposedSkillRefreshed: true | undefined;
      if (exposed !== null && hasOwnGenerationMarker(exposed, updated.id)) {
        await deps.fs.writeFile(skillPath, toolSkillContent(asTool(updated)));
        exposedSkillRefreshed = true;
      }
      if (deps.index) await deps.index.indexObject(updated);
      const now = deps.clock.now();
      await deps.log.append({
        id: deps.idGen.generateEventId(now),
        type: 'memory.updated',
        timestamp: now.toISOString(),
        actor: input.createdBy,
        payload: { memory_id: current.id, kind: 'tool.reference.updated' },
      });
      recordToolCounters(deps.baseDir, { tool_updated: 1 });
      return {
        toolId: current.id,
        scriptPath: relDest,
        similar: similar.filter((s) => s.id !== current.id),
        exposedSkillRefreshed,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const { object } = await addMemoryObject(
      {
        store: deps.store,
        log: deps.log,
        clock: deps.clock,
        idGen: deps.idGen,
        index: deps.index,
        // lock не передаём: мы уже внутри deps.lock.withLock (FsMemoryLock не реентерабелен)
        declarations: deps.declarations,
        fs: deps.fs,
        baseDir: deps.baseDir,
        sharedRoot: deps.sharedRoot,
      },
      {
        type: 'tool',
        title: `Tool: ${input.name}`,
        body: input.notes ?? '',
        related: { files: uniqueFiles, docs: [], decisions: [] },
        tags: normalizedTags ?? [],
        createdBy: input.createdBy,
        extra,
      }
    );

    return { toolId: object.id, scriptPath: relDest, similar };
  };
  return deps.lock ? deps.lock.withLock(run) : run();
}

export async function listTools(
  deps: Pick<ToolLibrarianDeps, 'store'> & Partial<Pick<ToolLibrarianDeps, 'fs' | 'baseDir'>>,
  filters: { status?: string; tag?: string } = {}
): Promise<Array<ToolObject & { source_changed?: boolean }>> {
  const tools = await deps.store.list({ type: 'tool', status: filters.status });
  const tag = filters.tag !== undefined ? normalizeTag(filters.tag) : undefined;
  const filtered = tag ? tools.filter((o) => normalizeTags(asTool(o).tags ?? []).includes(tag)) : tools;
  const sorted = filtered.map(asTool).sort((a, b) => a.name.localeCompare(b.name));
  if (deps.fs && deps.baseDir) {
    const fsDeps = { fs: deps.fs, baseDir: deps.baseDir };
    return Promise.all(
      sorted.map(async (tool) => ({ ...tool, source_changed: await toolSourceChanged(fsDeps, tool) }))
    );
  }
  return sorted;
}

type StoreDeps = Omit<ToolLibrarianDeps, 'fs' | 'baseDir'> & Partial<Pick<ToolLibrarianDeps, 'fs' | 'baseDir'>>;

export async function useTool(
  deps: ToolLibrarianDeps,
  input: { nameOrId: string; actor: string; runId?: string }
): Promise<ToolObject> {
  const run = async (): Promise<ToolObject> => {
    const tool = await resolveToolRef(deps, input.nameOrId);
    await checkSource(deps, tool);
    let recent: string[] | undefined;
    if (input.runId !== undefined) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(input.runId))
        throw new UserFacingError('Invalid run ID. Use a short opaque identifier.');
      assertNoSecret('run-id', input.runId);
      const key = createHash('sha256').update(input.runId).digest('hex');
      if (tool.recent_run_hashes?.includes(key)) return tool;
      recent = [key, ...(tool.recent_run_hashes ?? []).slice(0, 31)];
    }
    const now = deps.clock.now();
    const usageCount = (tool.usage_count ?? 0) + 1;
    const patch = {
      ...(recent ? { recent_run_hashes: recent } : {}),
      usage_count: usageCount,
      last_used_at: now.toISOString(),
    } as unknown as Partial<MemoryObject>;
    const updated = await deps.store.update(tool.id, patch);
    await deps.log.append({
      id: deps.idGen.generateEventId(now),
      // 'tool.used' не входит в enum MemoryEventSchema (файл вне зоны C2) —
      // маркируем через payload.kind, тип оставляем валидным memory.updated.
      type: 'memory.updated',
      timestamp: now.toISOString(),
      actor: input.actor,
      payload: { memory_id: tool.id, usage_count: usageCount, kind: 'tool.used' },
    });
    if (deps.index) {
      await deps.index.indexObject(updated);
    }
    recordToolCounters(deps.baseDir, { tool_reused: 1 });
    return asTool(updated);
  };
  return deps.lock ? deps.lock.withLock(run) : run();
}

/** 4.1.1: маркер генерации принадлежит ровно этому id (без совпадения по подстроке с -2 и т.п.). */
function hasOwnGenerationMarker(content: string, id: string): boolean {
  const markerLine = `<!-- generated from tool:${id} -->`;
  return content.split(/\r?\n/).some((line) => line.trim() === markerLine);
}

/** Детерминированный контент SKILL.md из объекта tool — повторная генерация даёт тот же текст. */
export function toolSkillContent(tool: ToolObject): string {
  const description = tool.contract_output ?? 'script from Wolf memory';
  const cwd = tool.cwd ?? '.';
  const runLine = tool.run_command
    ? `- Run: \`${tool.run_command}\` (cwd: \`${cwd}\`)`
    : `- Run: (not set) — invoke \`${tool.script_path}\` directly from \`${cwd}\``;
  const reviewLine = `- Reviews: check accumulated experience with \`wolf tool find ${tool.name}\` (howto/pitfall notes and complaints) before relying on it.`;
  const statusWarning =
    tool.status === 'deprecated'
      ? [
          `> **Deprecated**${tool.deprecation_reason ? `: ${tool.deprecation_reason}` : ''}. Prefer an alternative; use only with a conscious decision.`,
          '',
        ]
      : [];
  // 6.5 (аудит opencode v2): frontmatter обязан быть первой строкой файла — маркер
  // генерации идёт после блока, иначе `name`/`description` скилла не парсятся.
  return [
    '---',
    `name: ${tool.name}`,
    `description: ${JSON.stringify(`Tool ${tool.name} — ${description}.`)}`,
    '---',
    `<!-- generated from tool:${tool.id} -->`,
    '',
    `# Tool ${tool.name}`,
    '',
    ...statusWarning,
    `- Status: ${tool.status}`,
    `- Tags: ${(tool.tags ?? []).join(', ') || '—'}`,
    `- Input: ${tool.contract_input ?? '—'}`,
    `- Output: ${tool.contract_output ?? '—'}`,
    `- Environment: ${tool.contract_environment ?? '—'}`,
    runLine,
    `- Working directory: \`${cwd}\` (relative to the project root)`,
    `- Script: \`${tool.script_path}\` (canonical file; Wolf does not execute it)`,
    reviewLine,
    '',
    '## Instruction',
    '',
    `Before running the script, verify the source is current: \`wolf tool expose ${tool.name}\` (idempotent; fails with "Tool source changed" if the script drifted from the card). Run the script and account for its output, then record the use: \`wolf tool use ${tool.name}\`.`,
    '',
  ].join('\n');
}

export async function exposeTool(
  deps: ToolLibrarianDeps,
  input: { nameOrId: string; actor?: string; allowDeprecated?: boolean }
): Promise<{ path: string; content: string }> {
  const tool = await resolveToolRef(deps, input.nameOrId);
  if (!TOOL_NAME_RE.test(tool.name)) throw new UserFacingError('Invalid tool name for exposure');
  if (tool.status === 'deprecated' && !input.allowDeprecated) {
    const reason = tool.deprecation_reason ? `: ${tool.deprecation_reason}` : '';
    throw new UserFacingError(
      `Tool "${tool.name}" is deprecated${reason}. Pass --allow-deprecated to re-expose it explicitly`
    );
  }
  await checkSource(deps, tool);
  const relPath = join('.opencode', 'skills', tool.name, 'SKILL.md');
  const skillPath = join(deps.baseDir, relPath);
  const existing = await deps.fs.readSmallTextFile(skillPath);
  // 4.1.2: readSmallTextFile возвращает null и для отсутствующего файла, и для
  // файла больше лимита (1 МиБ). Отдельно проверяем существование: если файл
  // есть, но проверить маркер нельзя, перезапись запрещена.
  const unreadable = existing === null && (await deps.fs.exists(skillPath));
  if (unreadable || (existing !== null && !hasOwnGenerationMarker(existing, tool.id))) {
    throw new UserFacingError(
      `Skill file ${relPath} already exists and ${
        unreadable ? 'cannot be verified as generated' : 'is not generated'
      } from tool ${tool.id}; refusing to overwrite a user-owned skill`
    );
  }
  const content = toolSkillContent(tool);
  await deps.fs.writeFile(skillPath, content);
  return { path: relPath, content };
}

/** 4.1.1: обновить только сгенерированный этим инструментом SKILL.md; пользовательский не трогаем. */
async function refreshExposedSkill(deps: StoreDeps, tool: ToolObject): Promise<void> {
  if (!deps.fs || !deps.baseDir) return;
  const skillPath = join(deps.baseDir, '.opencode', 'skills', tool.name, 'SKILL.md');
  const existing = await deps.fs.readSmallTextFile(skillPath);
  if (existing === null || !hasOwnGenerationMarker(existing, tool.id)) return;
  await deps.fs.writeFile(skillPath, toolSkillContent(tool));
}

export async function deprecateTool(
  deps: StoreDeps,
  input: { nameOrId: string; reason: string; actor: string }
): Promise<ToolObject> {
  if (!input.reason || input.reason.trim() === '') {
    throw new UserFacingError('Deprecation reason is required (--reason)');
  }
  assertNoSecret('deprecation_reason', input.reason);
  const tool = await resolveToolRef(deps, input.nameOrId);
  const { index, ...transitionDeps } = deps;
  // F-06: причина сохраняется до/вместе с переходом, не отдельным неиндексированным шагом.
  await deps.store.update(tool.id, { deprecation_reason: input.reason } as unknown as Partial<MemoryObject>);
  await transitionMemoryObject(transitionDeps, tool.id, 'deprecated', input.actor);
  const final = await deps.store.get(tool.id);
  if (!final) throw new Error(`Tool object disappeared: ${tool.id}`);
  if (index) await index.indexObject(final);
  await refreshExposedSkill(deps, asTool(final));
  return asTool(final);
}

export async function reviveTool(deps: StoreDeps, input: { nameOrId: string; actor: string }): Promise<ToolObject> {
  const tool = await resolveToolRef(deps, input.nameOrId);
  const { index, ...transitionDeps } = deps;
  await transitionMemoryObject(transitionDeps, tool.id, 'active', input.actor);
  const final = await deps.store.get(tool.id);
  if (!final) throw new Error(`Tool object disappeared: ${tool.id}`);
  if (index) await index.indexObject(final);
  await refreshExposedSkill(deps, asTool(final));
  return asTool(final);
}

function findStatusFilter(status: string | undefined, includeDeprecated: boolean | undefined): Set<string> {
  if (status === 'all') return new Set(['active', 'candidate', 'deprecated', 'archived']);
  if (status) return new Set([status]);
  const allowed = new Set(['active', 'candidate']);
  if (includeDeprecated) {
    allowed.add('deprecated');
    allowed.add('archived');
  }
  return allowed;
}

function isLegacyToolProjection(object: MemoryObject): boolean {
  const tool = object as Partial<ToolObject>;
  return !(typeof tool.name === 'string' && typeof tool.script_path === 'string' && typeof tool.language === 'string');
}

/** Служебные слова, которые не считаются значимыми при постепенном ослаблении поиска. */
const FIND_STOP_WORDS = new Set([
  'и',
  'в',
  'во',
  'не',
  'что',
  'он',
  'на',
  'я',
  'с',
  'со',
  'как',
  'а',
  'то',
  'все',
  'она',
  'так',
  'его',
  'но',
  'да',
  'ты',
  'к',
  'у',
  'же',
  'вы',
  'за',
  'бы',
  'по',
  'только',
  'ее',
  'мне',
  'было',
  'вот',
  'от',
  'меня',
  'еще',
  'нет',
  'о',
  'из',
  'ему',
  'теперь',
  'когда',
  'даже',
  'ну',
  'вдруг',
  'ли',
  'если',
  'уже',
  'или',
  'ни',
  'быть',
  'был',
  'него',
  'до',
  'вас',
  'нибудь',
  'опять',
  'уж',
  'вам',
  'ведь',
  'там',
  'потом',
  'себя',
  'ничего',
  'ей',
  'может',
  'они',
  'тут',
  'где',
  'есть',
  'надо',
  'ней',
  'для',
  'мы',
  'тебя',
  'их',
  'чем',
  'была',
  'сам',
  'чтоб',
  'без',
  'будто',
  'чего',
  'раз',
  'тоже',
  'себе',
  'под',
  'будет',
  'ж',
  'тогда',
  'кто',
  'этот',
  'того',
  'потому',
  'этого',
  'какой',
  'совсем',
  'ним',
  'здесь',
  'нужно',
  'можно',
  'the',
  'a',
  'an',
  'and',
  'or',
  'to',
  'of',
  'in',
  'on',
  'for',
  'with',
  'from',
  'by',
  'is',
  'are',
  'be',
  'how',
  'what',
  'which',
  'can',
  'could',
  'should',
  'into',
  'this',
  'that',
  'it',
  'as',
  'at',
]);

/**
 * 4.1.0 (REQ-03/REQ-04/REQ-05/REQ-08, design §Алгоритм выбора):
 * поиск карточек tool через FTS + связанные отзывы/жалобы; исходники читаются
 * только для финальных ≤limit результатов (проверка дрейфа).
 */
export async function findTools(deps: ToolLibrarianDeps, input: FindToolsInput): Promise<ToolFindResult[]> {
  const query = input.query?.trim() ?? '';
  if (!query) throw new UserFacingError('Tool find query must not be empty');
  if (!deps.index) throw new UserFacingError('Tool find requires the search index');
  const index = deps.index;
  const limit = Math.min(5, Math.max(1, Math.floor(input.limit ?? 5)));
  const bufferLimit = Math.min(10, limit + 5);
  const tag = input.tag !== undefined ? normalizeTag(input.tag) : undefined;
  const allowedStatuses = findStatusFilter(input.status, input.includeDeprecated);
  const matchesFilters = (tool: MemoryObject): boolean => {
    if (!allowedStatuses.has(tool.status)) return false;
    if (tag && !normalizeTags(asTool(tool).tags ?? []).includes(tag)) return false;
    return true;
  };

  type Candidate = {
    id: string;
    projected?: MemoryObject;
    score: number;
    rawRank?: number;
    stage: number;
  };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  const searchDirect = async (queryText: string, stage: number): Promise<void> => {
    const results = await index.search(queryText, {
      type: 'tool',
      includeSuperseded: true,
      ...(tag ? { tags: [tag] } : {}),
    });
    for (const result of results) {
      const id = result.object.id;
      if (seen.has(id) || !matchesFilters(result.object)) continue;
      seen.add(id);
      candidates.push({
        id,
        projected: result.object,
        score: result.score,
        rawRank: result.rawRank,
        stage,
      });
      if (candidates.length >= bufferLimit) break;
    }
  };

  // An ID (including a mistyped one) is never a bag of FTS tokens.
  const addressed = /^mem_\d+[_-]/i.test(query);
  const evidence = new Map<string, ToolReference>();
  if (addressed) {
    if (!TOOL_MEMORY_ID_RE.test(query)) return [];
    const card = await deps.store.get(query);
    if (card?.type === 'tool' && matchesFilters(card))
      candidates.push({ id: query, projected: card, score: 0, stage: 0 });
  } else if (input.references?.length) {
    const refs = input.references.slice(0, 32);
    const cards = await index.getByIds([...new Set(refs.map((r) => r.id))]);
    for (const ref of refs) {
      const card = cards.get(ref.id);
      if (!card || card.type !== 'tool' || card.status !== 'active' || !matchesFilters(card) || seen.has(ref.id))
        continue;
      if (learningSignalRevision(card) !== ref.revision) continue;
      evidence.set(ref.id, ref);
      seen.add(ref.id);
      candidates.push({ id: ref.id, projected: card, score: 0, stage: ref.via === 'confirmed' ? -2 : -1 });
    }
  }

  // 1-2. Точное/полнотекстовое совпадение: прежний строгий FTS-запрос.
  if (!addressed) await searchDirect(query, 0);

  // 3. Частичное совпадение значимых слов: OR по словам без служебных, bm25 ранжирует.
  const rawTokens = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const significant = [...new Set(rawTokens.filter((token) => token.length >= 3 && !FIND_STOP_WORDS.has(token)))];
  const relaxed = significant.join(' OR ');
  const needsRelaxed =
    significant.length > 0 &&
    (rawTokens.length > 1 || significant.length !== rawTokens.length || relaxed !== rawTokens.join(' '));
  if (!addressed && candidates.length < bufferLimit && needsRelaxed) await searchDirect(relaxed, 1);

  // 4. Связанные ресурсы/отзывы/жалобы: строгий запрос, затем ослабленный.
  if (!addressed && candidates.length < bufferLimit) {
    const linkedOptions = {
      originTypes: ['note', 'complaint'] as const,
      edgeTypes: ['related_to', 'links_to', 'complain'] as const,
      facets: ['howto', 'pitfall'] as const,
      targetType: 'tool',
    };
    const linkedIds: string[] = [];
    const addLinked = async (queryText: string): Promise<void> => {
      for (const id of await index.linkedSignalTargets(queryText, linkedOptions)) {
        if (!linkedIds.includes(id)) linkedIds.push(id);
      }
    };
    await addLinked(query);
    if (needsRelaxed) await addLinked(relaxed);
    const freshLinked = linkedIds.filter((id) => !seen.has(id));
    if (freshLinked.length > 0) {
      const cards = await index.getByIds(freshLinked);
      for (const id of freshLinked) {
        const object = cards.get(id) ?? null;
        if (!object || object.type !== 'tool' || !matchesFilters(object)) continue;
        seen.add(id);
        candidates.push({ id, projected: object, score: Number.NEGATIVE_INFINITY, stage: 2 });
        if (candidates.length >= bufferLimit) break;
      }
    }
  }

  // Точеный fallback store.get только для legacy-строк с NULL tool_meta (в пределах буфера).
  const legacyCards = new Map<string, ToolObject | null>();
  const ensureToolCard = async (id: string, projected?: MemoryObject): Promise<ToolObject | null> => {
    const base = projected ?? (await index.getByIds([id])).get(id) ?? null;
    if (!base || base.type !== 'tool') return null;
    if (!isLegacyToolProjection(base)) return base as ToolObject;
    if (!legacyCards.has(id)) legacyCards.set(id, (await deps.store.get(id)) as ToolObject | null);
    return legacyCards.get(id) ?? null;
  };

  const queryLower = query.toLowerCase();
  const isExactMatch = (tool: ToolObject): boolean => {
    if ((tool.name ?? '').toLowerCase() === queryLower) return true;
    if ((tool.script_path ?? '').toLowerCase() === queryLower) return true;
    if ((tool.tags ?? []).some((tagValue) => tagValue.toLowerCase() === queryLower)) return true;
    return (tool.related?.files ?? []).some((file) => {
      const lower = file.toLowerCase();
      return lower === queryLower || lower.split('/').pop() === queryLower;
    });
  };

  const resolved: Array<{
    id: string;
    card: ToolObject;
    score: number;
    rawRank?: number;
    stage: number;
    exact: boolean;
  }> = [];
  for (const candidate of candidates) {
    const admitted = input.resolveForDelivery ? await input.resolveForDelivery(candidate.id) : candidate.projected;
    if (input.resolveForDelivery && !admitted) continue;
    const card = await ensureToolCard(candidate.id, admitted ?? undefined);
    if (!card || !matchesFilters(card)) continue;
    resolved.push({
      id: candidate.id,
      card,
      score: candidate.score,
      rawRank: candidate.rawRank,
      stage: candidate.stage,
      exact: isExactMatch(card),
    });
  }
  resolved.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.stage !== b.stage) return a.stage - b.stage;
    const aRank = a.rawRank;
    const bRank = b.rawRank;
    if (aRank !== undefined && bRank !== undefined && aRank !== bRank) return aRank - bRank;
    if ((aRank !== undefined) !== (bRank !== undefined)) return aRank !== undefined ? -1 : 1;
    const usage = (b.card.usage_count ?? 0) - (a.card.usage_count ?? 0);
    if (usage !== 0) return usage;
    return (a.card.name ?? '').localeCompare(b.card.name ?? '');
  });
  const final = resolved.slice(0, limit);
  const recordSearch = (hits: number): void => {
    recordToolCounters(deps.baseDir, {
      tool_searches: 1,
      ...(hits > 0 ? { tool_search_hits: 1 } : { tool_search_misses: 1 }),
    });
  };
  if (final.length === 0) {
    recordSearch(0);
    return [];
  }

  // Только финальные ≤limit: перечитываем проекции из индекса, дрейф, отзывы/жалобы, Wiki.
  const finalIds = final.map((entry) => entry.id);
  const fresh = await index.getByIds(finalIds);
  const reviewSummaries = await index.reviewSummariesForTargets(finalIds);
  const results: ToolFindResult[] = [];
  for (const entry of final) {
    const card =
      addressed || input.resolveForDelivery
        ? entry.card
        : await ensureToolCard(entry.id, fresh.get(entry.id) ?? undefined);
    if (!card || !matchesFilters(card)) continue;
    const ref = evidence.get(entry.id);
    if (ref && (card.status !== 'active' || learningSignalRevision(card) !== ref.revision)) continue;
    const sourceChanged = await toolSourceChanged(deps, card);
    const summary = reviewSummaries.get(card.id) ?? { notes: [], complaints: [] };
    const notes = summary.notes;
    const pitfalls = notes.filter((note) => note.facet === 'pitfall').length;
    const latest = notes[0];
    const openComplaints = summary.complaints.filter((complaint) => complaint.status === 'open').length;
    const warnings: string[] = [];
    if (sourceChanged) warnings.push('source_changed');
    if (openComplaints > 0) warnings.push('complaint_open');
    if (pitfalls > 0) warnings.push('negative_review');
    if (card.status === 'deprecated') {
      warnings.push(card.deprecation_reason ? `deprecated:${card.deprecation_reason}` : 'deprecated');
    }
    if (card.status === 'candidate') warnings.push('legacy_candidate');
    let wiki: ToolFindResult['wiki'] = [];
    try {
      if (deps.wiki) wiki = deps.wiki.pagesBySource(card.id).map(({ id, title }) => ({ id, title }));
    } catch {
      warnings.push('wiki_unavailable');
    }
    results.push({
      tool: card,
      via: addressed ? 'id' : entry.exact ? 'exact' : (ref?.via ?? (entry.stage === 2 ? 'related' : 'search')),
      source_changed: sourceChanged,
      reviews: {
        notes: notes.length,
        pitfalls,
        ...(latest ? { latest } : {}),
        complaints: { open: openComplaints, total: summary.complaints.length },
      },
      warnings,
      wiki,
    });
  }
  recordSearch(results.length);
  return results;
}
