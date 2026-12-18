import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'path';
import { UserFacingError } from '../../domain/errors.js';
import type { FileSystem } from '../../ports/file-system.port.js';

/** Валидный идентификатор инструмента (он же имя файла и ключ lookup). */
export const TOOL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export const TOOL_LIVE_STATUSES: readonly string[] = ['candidate', 'active'];

/** 4.1.0: теги карточки нормализуются — trim, lowercase, без пустых, уникальные. */
export function normalizeTag(tag: string): string {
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
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token)\s*[:=]\s*\S+/i,
  /(?:^|[^\w])--?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token)\s+(?:=\s*)?[^\s]+/i,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token)\s+(?=[A-Za-z0-9._~+/=-]{8,}\b)(?=[A-Za-z0-9._~+/=-]*[0-9_./+=~-])[A-Za-z0-9._~+/=-]{8,}/i,
];

/** Отказ без эха значения: секретоподобные метаданные не сохраняются. */
export function assertNoSecret(field: string, value: string | undefined): void {
  if (value === undefined) return;
  if (SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new UserFacingError(
      `Tool metadata field "${field}" contains a secret-like value; remove secrets before registering`
    );
  }
}

const TOOL_SECRET_FIELDS = [
  'name',
  'script_path',
  'language',
  'contract_input',
  'contract_output',
  'contract_environment',
  'run_command',
  'cwd',
  'deprecation_reason',
  'owner_skill',
  'version',
  'source_url',
] as const;

export interface ToolSecretSource {
  title?: unknown;
  body?: unknown;
  tags?: unknown;
  related?: { files?: unknown; docs?: unknown; decisions?: unknown };
  [field: string]: unknown;
}

/** Единая проверка секретоподобных метаданных карточки инструмента (4.1.1). */
export function assertToolCardSecrets(source: ToolSecretSource): void {
  for (const field of TOOL_SECRET_FIELDS) {
    const value = source[field];
    if (typeof value === 'string') assertNoSecret(field, value);
  }
  if (typeof source.title === 'string') assertNoSecret('title', source.title);
  if (typeof source.body === 'string') assertNoSecret('body', source.body);
  if (Array.isArray(source.tags)) {
    for (const tag of source.tags) {
      if (typeof tag === 'string') assertNoSecret('tags', tag);
    }
  }
  for (const [field, values] of [
    ['related.files', source.related?.files],
    ['related.docs', source.related?.docs],
    ['related.decisions', source.related?.decisions],
  ] as const) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value === 'string') assertNoSecret(field, value);
    }
  }
}

export interface RegisterSecretInput {
  name?: string;
  scriptPath?: string;
  language?: string;
  contractIn?: string;
  contractOut?: string;
  contractEnvironment?: string;
  notes?: string;
  runCommand?: string;
  cwd?: string;
  tags?: readonly string[];
}

export function validateSecretInput(input: RegisterSecretInput): void {
  assertNoSecret('name', input.name);
  assertNoSecret('script_path', input.scriptPath);
  assertNoSecret('language', input.language);
  assertNoSecret('contract_input', input.contractIn);
  assertNoSecret('contract_output', input.contractOut);
  assertNoSecret('contract_environment', input.contractEnvironment);
  assertNoSecret('notes', input.notes);
  assertNoSecret('run_command', input.runCommand);
  assertNoSecret('cwd', input.cwd);
  for (const tag of input.tags ?? []) assertNoSecret('tags', tag);
}

/** Resolve a project reference, including symlinks, without copying it. */
export async function projectFile(deps: { fs: FileSystem; baseDir: string }, source: string): Promise<string> {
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
export async function projectDir(deps: { fs: FileSystem; baseDir: string }, source: string): Promise<string> {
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

export async function sourceVersion(deps: { fs: FileSystem; baseDir: string }, files: string[]): Promise<string> {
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

export interface ToolCardWriteDeps {
  fs?: FileSystem;
  baseDir?: string;
  sharedRoot?: string;
}

export async function verifySharedSource(deps: ToolCardWriteDeps, files: string[], version: string, cwd?: string) {
  if (!deps.sharedRoot || deps.sharedRoot === deps.baseDir || !deps.fs) return;
  const shared = { fs: deps.fs, baseDir: deps.sharedRoot };
  try {
    if (cwd) await projectDir(shared, cwd);
    if ((await sourceVersion(shared, files)) === version) return;
  } catch {
    // A missing file, unavailable cwd or scope error also prevents publication.
  }
  throw new UserFacingError(
    'Tool files or working directory differ in the shared project. Preserve the paths in the handoff and register after integration.'
  );
}

/** 4.1.1: единая нормализация/проверка карточки tool для всех путей записи. */
export async function normalizeToolCardForWrite(
  deps: ToolCardWriteDeps,
  object: Record<string, unknown>
): Promise<void> {
  assertToolCardSecrets(object as ToolSecretSource);
  const name = object.name;
  if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
    throw new UserFacingError(
      `Invalid tool name "${String(name ?? '')}": only [a-z0-9-_], starting with a digit/letter`
    );
  }
  const scriptPath = object.script_path;
  if (typeof scriptPath !== 'string' || scriptPath.trim() === '') {
    throw new UserFacingError('Tool script_path is required');
  }
  if (!deps.fs || !deps.baseDir) {
    throw new UserFacingError('Tool cards require project filesystem context; register with "wolf tool register"');
  }
  const context = { fs: deps.fs, baseDir: deps.baseDir };
  const normalizedScript = await projectFile(context, scriptPath);
  const related = (object.related ?? { files: [], docs: [], decisions: [] }) as {
    files?: unknown;
    docs?: unknown;
    decisions?: unknown;
  };
  const relatedFiles = Array.isArray(related.files)
    ? related.files.filter((file): file is string => typeof file === 'string')
    : [];
  const files = [normalizedScript];
  for (const file of relatedFiles) files.push(await projectFile(context, file));
  const uniqueFiles = [...new Set(files)].sort();
  const version = await sourceVersion(context, uniqueFiles);
  let normalizedCwd: string | undefined;
  if (object.cwd !== undefined) {
    if (typeof object.cwd !== 'string') throw new UserFacingError('Tool cwd must be a string path');
    normalizedCwd = await projectDir(context, object.cwd);
  }
  await verifySharedSource(deps, uniqueFiles, version, normalizedCwd);
  const tags = Array.isArray(object.tags)
    ? normalizeTags(object.tags.filter((tag): tag is string => typeof tag === 'string'))
    : [];
  object.script_path = normalizedScript;
  object.source_digest = version;
  object.tags = tags;
  object.related = { ...related, files: uniqueFiles };
  if (normalizedCwd !== undefined) object.cwd = normalizedCwd;
  if (object.usage_count === undefined) object.usage_count = 0;
}
