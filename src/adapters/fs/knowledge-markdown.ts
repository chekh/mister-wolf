import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat as pathStat } from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE_BYTES = 1024 * 1024;

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function fileStamp(stat: import('node:fs').Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

export async function knowledgeDocumentStamp(root: string, sourcePath: string): Promise<string | null> {
  try {
    const stat = await pathStat(path.join(root, sourcePath));
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fileStamp(stat) : null;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return null;
    throw error;
  }
}

/** Open a project-relative source with the same size limit as the project scanner. */
export async function readKnowledgeDocument(
  root: string,
  sourcePath: string
): Promise<{ text: string; revision: string; stamp: string } | null> {
  if (sourcePath.includes('\0')) return null;
  const requested = path.resolve(root, sourcePath);
  if (path.isAbsolute(sourcePath) || !isInside(path.resolve(root), requested)) return null;

  try {
    const canonicalRoot = await realpath(root);
    const canonicalSource = await realpath(requested);
    if (!isInside(canonicalRoot, canonicalSource)) return null;

    // O_NONBLOCK prevents waiting on a FIFO before we can verify its type.
    const handle = await open(canonicalSource, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
      const expectedPath = await realpath(requested);
      if (expectedPath !== canonicalSource) return null;
      const expected = await pathStat(expectedPath);
      if (expected.dev !== stat.dev || expected.ino !== stat.ino) return null;
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      // A file that changes while being read can be indexed on the next scan.
      const current = await handle.stat();
      if (offset !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) return null;
      if ((await realpath(requested)) !== canonicalSource) return null;
      const latest = await pathStat(canonicalSource);
      if (latest.dev !== stat.dev || latest.ino !== stat.ino || latest.ctimeMs !== current.ctimeMs) return null;

      const bytes = buffer.subarray(0, offset);
      if (bytes.includes(0)) return null;
      return {
        text: bytes.toString('utf8'),
        revision: createHash('sha256').update(bytes).digest('hex'),
        stamp: fileStamp(latest),
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return null;
    throw error;
  }
}

interface MarkdownSection {
  anchor: string | null;
  title: string | null;
  startLine: number;
  endLine: number;
  text: string;
}

interface MarkdownLine {
  text: string;
  ignored: boolean;
}

function markdownLines(lines: string[]): MarkdownLine[] {
  let fence: string | undefined;
  let comment = false;
  const frontmatterEnd =
    lines[0]?.replace(/^\uFEFF/, '') === '---' ? lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line)) : -1;
  return lines.map((line, index) => {
    if (index <= frontmatterEnd) return { text: '', ignored: true };
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      return { text: '', ignored: true };
    }
    if (!comment && marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      return { text: '', ignored: true };
    }

    // Drop HTML comments without moving line boundaries or dropping adjacent prose.
    const visible = line
      .split(/(<!--|-->)/)
      .map((part) => {
        if (part === '<!--') {
          comment = true;
          return '';
        }
        if (part === '-->' && comment) {
          comment = false;
          return '';
        }
        return comment ? '' : part;
      })
      .join('');
    return { text: visible.replace(/^\uFEFF/, ''), ignored: /^ {4}|^\t/.test(line) || (!visible && !!line) };
  });
}

function slug(title: string): string {
  return title
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

export function splitKnowledgeMarkdown(text: string): MarkdownSection[] {
  const lines = text.split(/\r?\n/);
  const markdown = markdownLines(lines);
  const headings: { anchor: string; title: string; line: number }[] = [];
  const anchors = new Map<string, number>();
  for (let index = 0; index < markdown.length; index += 1) {
    const current = markdown[index];
    if (current.ignored) continue;
    const atx = /^ {0,3}#{1,6}(?:[ \t]+(.*)|$)/.exec(current.text);
    const next = markdown[index + 1];
    let title: string;
    if (atx) {
      title = (atx[1] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
    } else if (
      current.text.trim() &&
      !/^ {0,3}(?:[-+*>][ \t]|\d+[.)][ \t])/.test(current.text) &&
      next &&
      !next.ignored &&
      /^ {0,3}(?:=+|-+)[ \t]*$/.test(next.text)
    ) {
      title = current.text.trim();
    } else {
      continue;
    }
    if (!title) continue;

    const explicit = /\s+\{#([^\s}]+)\}$/.exec(title);
    if (explicit) title = title.slice(0, explicit.index);
    const base = (explicit?.[1] ?? slug(title)) || 'section';
    let suffix = anchors.get(base) ?? 0;
    let anchor = suffix === 0 ? base : `${base}-${suffix}`;
    while (anchors.has(anchor)) {
      suffix += 1;
      anchor = `${base}-${suffix}`;
    }
    anchors.set(base, suffix);
    anchors.set(anchor, 0);
    headings.push({ anchor, title, line: index });
  }

  const sections: MarkdownSection[] = [];
  const addSection = (start: number, end: number, anchor: string | null, title: string | null) => {
    sections.push({ anchor, title, startLine: start + 1, endLine: end, text: lines.slice(start, end).join('\n') });
  };
  if (!headings.length || lines.slice(0, headings[0].line).some((line) => line.trim())) {
    addSection(0, headings[0]?.line ?? lines.length, null, null);
  }
  for (const [index, heading] of headings.entries()) {
    addSection(heading.line, headings[index + 1]?.line ?? lines.length, heading.anchor, heading.title);
  }
  return sections;
}

/** Find the end of a Markdown label, respecting escapes and nested brackets. */
function labelEnd(text: string, start: number): number {
  let nesting = 0;
  // CommonMark limits link labels to 999 characters.
  for (let cursor = start; cursor < text.length && cursor - start <= 1000; cursor += 1) {
    if (text[cursor] === '\\') cursor += 1;
    else if (text[cursor] === '[') nesting += 1;
    else if (text[cursor] === ']' && --nesting === 0) return cursor;
  }
  return -1;
}

function referenceKey(label: string): string {
  return label.trim().replace(/\s+/gu, ' ').toLowerCase();
}

/** Parse an angle-bracketed destination or a bare destination with balanced parentheses. */
function destination(text: string, start: number): { href: string; end: number } | null {
  let cursor = start;
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  const angle = text[cursor] === '<';
  const destinationStart = cursor + (angle ? 1 : 0);
  let parentheses = 0;
  for (cursor = destinationStart; cursor < text.length; cursor += 1) {
    const character = text[cursor];
    if (character === '\\') {
      cursor += 1;
    } else if (angle) {
      if (character === '>') break;
      if (character === '\n' || character === '<') return null;
    } else {
      if (/\s/.test(character) || (character === ')' && parentheses === 0)) break;
      if (character === '(') parentheses += 1;
      if (character === ')') parentheses -= 1;
    }
  }
  if (parentheses !== 0 || (angle && text[cursor] !== '>')) return null;
  const href = text
    .slice(destinationStart, cursor)
    .replace(/\\([^\w\s])/gu, '$1')
    .replace(/&amp;/g, '&');
  return href ? { href, end: cursor + (angle ? 1 : 0) } : null;
}

function referenceDefinition(line: string): { key: string; href: string } | null {
  const start = line.indexOf('[');
  if (start < 0 || !/^ {0,3}$/.test(line.slice(0, start))) return null;
  const end = labelEnd(line, start);
  if (end < 0 || line[end + 1] !== ':') return null;
  const target = destination(line, end + 2);
  if (!target) return null;
  const remainder = line.slice(target.end).trim();
  if (remainder && !/^(?:"[^"]*"|'[^']*'|\([^)]*\))$/.test(remainder)) return null;
  return { key: referenceKey(line.slice(start + 1, end)), href: target.href };
}

function withoutCodeSpans(text: string): string {
  const runs = [...text.matchAll(/`+/g)];
  const nextRunOfLength = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const [index, run] of runs.entries()) {
    const length = run[0].length;
    const previous = nextRunOfLength.get(length);
    if (previous !== undefined) ends.set(previous, index);
    nextRunOfLength.set(length, index);
  }

  const pieces: string[] = [];
  let start = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const end = ends.get(index);
    if (end === undefined) continue;
    const opener = runs[index].index;
    const closer = runs[end].index + runs[end][0].length;
    pieces.push(text.slice(start, opener), text.slice(opener, closer).replace(/[^\n]/g, ' '));
    start = closer;
    index = end;
  }
  pieces.push(text.slice(start));
  return pieces.join('');
}

/** Load reference definitions once when extracting links from multiple sections. */
export function createKnowledgeLinkExtractor(documentText: string): (text: string) => string[] {
  const references = new Map<string, string>();
  for (const line of markdownLines(documentText.split(/\r?\n/))) {
    if (line.ignored) continue;
    const definition = referenceDefinition(line.text);
    if (definition && !references.has(definition.key)) references.set(definition.key, definition.href);
  }

  return (text) => linksFromMarkdown(text, references);
}

/** Extract explicit links, optionally using reference definitions from the whole document. */
export function extractKnowledgeLinks(text: string, documentText = text): string[] {
  return createKnowledgeLinkExtractor(documentText)(text);
}

function linksFromMarkdown(text: string, references: ReadonlyMap<string, string>): string[] {
  const visible = markdownLines(text.split(/\r?\n/))
    .map((line) => (line.ignored || referenceDefinition(line.text) ? '' : line.text))
    .join('\n');
  const searchable = withoutCodeSpans(visible);
  const links = new Set<string>();
  for (let cursor = 0; cursor < searchable.length; cursor += 1) {
    if (searchable[cursor] === '\\') {
      cursor += 1;
      continue;
    }
    if (searchable[cursor] !== '[' || searchable[cursor - 1] === '!') continue;
    const end = labelEnd(searchable, cursor);
    if (end < 0) continue;

    if (searchable[end + 1] === '(') {
      const target = destination(searchable, end + 2);
      if (target) {
        const closing = /^\)|^\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\))\s*\)/.exec(
          searchable.slice(target.end)
        );
        if (closing) {
          links.add(target.href);
          cursor = target.end + closing[0].length - 1;
          continue;
        }
      }
    }

    const label = searchable.slice(cursor + 1, end);
    const refEnd = searchable[end + 1] === '[' ? labelEnd(searchable, end + 1) : -1;
    const key = referenceKey(refEnd < 0 ? label : searchable.slice(end + 2, refEnd) || label);
    const target = references.get(key);
    if (target) {
      links.add(target);
      cursor = Math.max(end, refEnd);
    }
  }
  return [...links];
}

/** Resolve explicit local URLs to repository-relative paths and optional section anchors. */
export function resolveKnowledgeLink(sourcePath: string, link: string): { path: string; anchor?: string } | null {
  if (!link || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link)) return null;
  const hash = link.indexOf('#');
  const destination = hash < 0 ? link : link.slice(0, hash);
  try {
    const target = decodeURIComponent(destination.split('?')[0]);
    const anchor = hash < 0 ? undefined : decodeURIComponent(link.slice(hash + 1)) || undefined;
    if (/[\\\x00-\x1f]/.test(target) || (anchor && /[\x00-\x1f]/.test(anchor))) return null;

    const localPath = target
      ? path.posix.normalize(
          target.startsWith('/') ? target.slice(1) : path.posix.join(path.posix.dirname(sourcePath), target)
        )
      : path.posix.normalize(sourcePath);
    if (localPath === '.' || localPath === '..' || localPath.startsWith('../') || path.posix.isAbsolute(localPath)) {
      return null;
    }
    return anchor ? { path: localPath, anchor } : { path: localPath };
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}
