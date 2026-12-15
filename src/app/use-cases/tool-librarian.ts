import { join, isAbsolute, relative, resolve, sep } from 'path';
import { createHash } from 'node:crypto';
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
import { addMemoryObject } from './add-memory-object.js';
import { transitionMemoryObject } from './transition-memory-object.js';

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
}

const LIVE_STATUSES = ['candidate', 'active'];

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
    if (!LIVE_STATUSES.includes(obj.status)) continue;
    const t = asTool(obj);
    const existingTokens = tokenize(`${t.name} ${t.contract_input ?? ''} ${t.contract_output ?? ''}`);
    const nameMatch = t.name === input.name;
    const tokenMatch = [...newTokens].some((tok) => existingTokens.has(tok));
    if (nameMatch || tokenMatch) similar.push({ id: t.id, name: t.name, status: t.status });
  }
  return similar;
}

/** Валидный идентификатор инструмента (он же имя файла и ключ lookup). */
const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** 4.1.0: теги карточки нормализуются — trim, lowercase, без пустых, уникальные. */
function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

export function normalizeTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map(normalizeTag).filter(Boolean))];
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*\S+/i,
];

/** Отказ без эха значения: секретоподобные метаданные не сохраняются. */
function assertNoSecret(field: string, value: string | undefined): void {
  if (value === undefined) return;
  if (SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new UserFacingError(
      `Tool metadata field "${field}" contains a secret-like value; remove secrets before registering`
    );
  }
}

function validateSecretInput(input: {
  contractIn?: string;
  contractOut?: string;
  contractEnvironment?: string;
  notes?: string;
  runCommand?: string;
  cwd?: string;
}): void {
  assertNoSecret('contract_input', input.contractIn);
  assertNoSecret('contract_output', input.contractOut);
  assertNoSecret('contract_environment', input.contractEnvironment);
  assertNoSecret('notes', input.notes);
  assertNoSecret('run_command', input.runCommand);
  assertNoSecret('cwd', input.cwd);
}

/** Резолв ссылки на tool: mem_-id напрямую, иначе уникальное совпадение по полю name. */
async function resolveToolRef(deps: Pick<ToolLibrarianDeps, 'store'>, nameOrId: string): Promise<ToolObject> {
  if (nameOrId.startsWith('mem_')) {
    const obj = await deps.store.get(nameOrId);
    if (!obj || obj.type !== 'tool') throw new UserFacingError(`Tool not found: ${nameOrId}`);
    return asTool(obj);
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

/** Resolve a project reference, including symlinks, without copying it. */
async function projectFile(deps: Pick<ToolLibrarianDeps, 'fs' | 'baseDir'>, source: string): Promise<string> {
  const root = resolve(deps.baseDir);
  const absolute = resolve(root, source);
  const inside = (base: string, target: string): boolean => {
    const rel = relative(base, target);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (/[\u0000-\u001f]/.test(source) || !inside(root, absolute)) {
    throw new UserFacingError(`Tool path must be inside the project: ${source}`);
  }
  if (!(await deps.fs.exists(absolute))) throw new UserFacingError(`Script not found: ${source}`);
  if (deps.fs.realPath && !inside(await deps.fs.realPath(root), await deps.fs.realPath(absolute))) {
    throw new UserFacingError(`Tool path escapes the project through a symlink: ${source}`);
  }
  return relative(root, absolute).split(sep).join('/');
}

/** 4.1.0 (F-10/ADR-4): cwd — existing directory inside the project; '.'/root allowed. */
async function projectDir(deps: Pick<ToolLibrarianDeps, 'fs' | 'baseDir'>, source: string): Promise<string> {
  const root = resolve(deps.baseDir);
  const trimmed = source.trim();
  if (trimmed === '' || /[\u0000-\u001f\u007f]/.test(source)) {
    throw new UserFacingError('Tool working directory must be a non-empty path inside the project');
  }
  const absolute = resolve(root, trimmed);
  const rel = relative(root, absolute);
  const inside = (base: string, target: string): boolean => {
    const r = relative(base, target);
    return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
  if (!inside(root, absolute)) {
    throw new UserFacingError(`Tool working directory must be inside the project: ${trimmed}`);
  }
  if (!(await deps.fs.exists(absolute))) {
    throw new UserFacingError(`Tool working directory not found: ${trimmed}`);
  }
  let isDir = false;
  try {
    isDir = await deps.fs.isDirectory(absolute);
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new UserFacingError(`Tool working directory is not a directory: ${trimmed}`);
  }
  if (deps.fs.realPath) {
    const realRoot = await deps.fs.realPath(root);
    const realAbs = await deps.fs.realPath(absolute);
    const relReal = relative(realRoot, realAbs);
    if (relReal === '..' || relReal.startsWith(`..${sep}`) || isAbsolute(relReal)) {
      throw new UserFacingError(`Tool working directory escapes the project through a symlink: ${trimmed}`);
    }
  }
  return rel === '' ? '.' : rel.split(sep).join('/');
}

async function sourceVersion(deps: Pick<ToolLibrarianDeps, 'fs' | 'baseDir'>, files: string[]): Promise<string> {
  const hash = createHash('sha256');
  for (const file of [...new Set(files)].sort()) {
    const rel = await projectFile(deps, file);
    const absolute = resolve(deps.baseDir, rel);
    let digest: string;
    try {
      if (deps.fs.fileDigest) digest = await deps.fs.fileDigest(absolute);
      else {
        const content = await deps.fs.readSmallTextFile(absolute);
        if (content === null) throw new Error('file cannot be fingerprinted');
        digest = createHash('sha256').update(content).digest('hex');
      }
    } catch (error) {
      throw new UserFacingError(`Cannot fingerprint tool file ${rel}: ${(error as Error).message}`);
    }
    hash.update(rel).update('\0').update(digest).update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

async function checkSource(deps: ToolLibrarianDeps, tool: ToolObject): Promise<void> {
  await projectFile(deps, tool.script_path);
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
  tool: Pick<ToolObject, 'script_path' | 'source_digest' | 'related'>
): Promise<boolean> {
  try {
    await projectFile(deps, tool.script_path);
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
    // Имя — стабильный ключ карточки и `tool use <name>`; не путь к исходнику.
    if (!NAME_RE.test(input.name)) {
      throw new UserFacingError(`Invalid tool name "${input.name}": only [a-z0-9-_], starting with a digit/letter`);
    }
    validateSecretInput(input);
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
    // Коллизия имени — всегда отказ (даже с --force): name — ключ lookup'а,
    // два активных объекта сделали бы адресное использование неоднозначным.
    const taken = (await deps.store.list({ type: 'tool' })).filter(
      (o) => LIVE_STATUSES.includes(o.status) && asTool(o).name === input.name && o.id !== current?.id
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
      if (exposed !== null && exposed.includes(`generated from tool:${updated.id}`)) {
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
      return {
        toolId: current.id,
        scriptPath: relDest,
        similar: similar.filter((s) => s.id !== current.id),
        exposedSkillRefreshed,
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

type StoreDeps = Omit<ToolLibrarianDeps, 'fs' | 'baseDir'>;

export async function useTool(
  deps: ToolLibrarianDeps,
  input: { nameOrId: string; actor: string }
): Promise<ToolObject> {
  const run = async (): Promise<ToolObject> => {
    const tool = await resolveToolRef(deps, input.nameOrId);
    await checkSource(deps, tool);
    const now = deps.clock.now();
    const usageCount = (tool.usage_count ?? 0) + 1;
    const patch = { usage_count: usageCount, last_used_at: now.toISOString() } as unknown as Partial<MemoryObject>;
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
    return asTool(updated);
  };
  return deps.lock ? deps.lock.withLock(run) : run();
}

/** Детерминированный контент SKILL.md из объекта tool — повторная генерация даёт тот же текст. */
export function toolSkillContent(tool: ToolObject): string {
  const description = tool.contract_output ?? 'script from Wolf memory';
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
    `- Input: ${tool.contract_input ?? '—'}`,
    `- Output: ${tool.contract_output ?? '—'}`,
    `- Environment: ${tool.contract_environment ?? '—'}`,
    `- Script: \`${tool.script_path}\` (canonical file; Wolf does not execute it)`,
    '',
    '## Instruction',
    '',
    `Before running the script, verify the source is current: \`wolf tool expose ${tool.name}\` (idempotent; fails with "Tool source changed" if the script drifted from the card). Run the script and account for its output, then record the use: \`wolf tool use ${tool.name}\`.`,
    '',
  ].join('\n');
}

export async function exposeTool(
  deps: ToolLibrarianDeps,
  input: { nameOrId: string; actor?: string }
): Promise<{ path: string; content: string }> {
  const tool = await resolveToolRef(deps, input.nameOrId);
  if (!NAME_RE.test(tool.name)) throw new UserFacingError('Invalid tool name for exposure');
  await checkSource(deps, tool);
  const relPath = join('.opencode', 'skills', tool.name, 'SKILL.md');
  const content = toolSkillContent(tool);
  await deps.fs.writeFile(join(deps.baseDir, relPath), content);
  return { path: relPath, content };
}

export async function deprecateTool(
  deps: StoreDeps,
  input: { nameOrId: string; reason: string; actor: string }
): Promise<ToolObject> {
  if (!input.reason || input.reason.trim() === '') {
    throw new UserFacingError('Deprecation reason is required (--reason)');
  }
  const tool = await resolveToolRef(deps, input.nameOrId);
  const { index, ...transitionDeps } = deps;
  // F-06: причина сохраняется до/вместе с переходом, не отдельным неиндексированным шагом.
  await deps.store.update(tool.id, { deprecation_reason: input.reason } as unknown as Partial<MemoryObject>);
  await transitionMemoryObject(transitionDeps, tool.id, 'deprecated', input.actor);
  const final = await deps.store.get(tool.id);
  if (!final) throw new Error(`Tool object disappeared: ${tool.id}`);
  if (index) await index.indexObject(final);
  return asTool(final);
}

export async function reviveTool(deps: StoreDeps, input: { nameOrId: string; actor: string }): Promise<ToolObject> {
  const tool = await resolveToolRef(deps, input.nameOrId);
  const { index, ...transitionDeps } = deps;
  await transitionMemoryObject(transitionDeps, tool.id, 'active', input.actor);
  const final = await deps.store.get(tool.id);
  if (!final) throw new Error(`Tool object disappeared: ${tool.id}`);
  if (index) await index.indexObject(final);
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

  type Candidate = { id: string; projected?: MemoryObject; score: number; rawRank?: number };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const direct = await index.search(query, {
    type: 'tool',
    includeSuperseded: true,
    ...(tag ? { tags: [tag] } : {}),
  });
  for (const result of direct) {
    const id = result.object.id;
    if (seen.has(id) || !matchesFilters(result.object)) continue;
    seen.add(id);
    candidates.push({ id, projected: result.object, score: result.score, rawRank: result.rawRank });
    if (candidates.length >= bufferLimit) break;
  }

  if (candidates.length < bufferLimit) {
    const linkedIds = await index.linkedSignalTargets(query, {
      originTypes: ['note', 'complaint'],
      edgeTypes: ['related_to', 'links_to', 'complain'],
      facets: ['howto', 'pitfall'],
      targetType: 'tool',
    });
    const freshLinked = linkedIds.filter((id) => !seen.has(id));
    if (freshLinked.length > 0) {
      const cards = await index.getByIds(freshLinked);
      for (const id of freshLinked) {
        const object = cards.get(id) ?? null;
        if (!object || object.type !== 'tool' || !matchesFilters(object)) continue;
        seen.add(id);
        candidates.push({ id, projected: object, score: Number.NEGATIVE_INFINITY });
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

  const resolved: Array<{ id: string; card: ToolObject; score: number; rawRank?: number }> = [];
  for (const candidate of candidates) {
    const card = await ensureToolCard(candidate.id, candidate.projected);
    if (!card || !matchesFilters(card)) continue;
    resolved.push({ id: candidate.id, card, score: candidate.score, rawRank: candidate.rawRank });
  }
  resolved.sort((a, b) => {
    const aRank = a.rawRank;
    const bRank = b.rawRank;
    if (aRank !== undefined && bRank !== undefined && aRank !== bRank) return aRank - bRank;
    if ((aRank !== undefined) !== (bRank !== undefined)) return aRank !== undefined ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    const usage = (b.card.usage_count ?? 0) - (a.card.usage_count ?? 0);
    if (usage !== 0) return usage;
    return (a.card.name ?? '').localeCompare(b.card.name ?? '');
  });
  const final = resolved.slice(0, limit);
  if (final.length === 0) return [];

  // Только финальные ≤limit: перечитываем проекции из индекса, дрейф, отзывы/жалобы, Wiki.
  const finalIds = final.map((entry) => entry.id);
  const fresh = await index.getByIds(finalIds);
  const reviewSummaries = await index.reviewSummariesForTargets(finalIds);
  const results: ToolFindResult[] = [];
  for (const entry of final) {
    const card = await ensureToolCard(entry.id, fresh.get(entry.id) ?? undefined);
    if (!card) continue;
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
    const wiki = deps.wiki ? deps.wiki.pagesBySource(card.id).map((page) => ({ id: page.id, title: page.title })) : [];
    results.push({
      tool: card,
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
  return results;
}
