import { z } from 'zod';
import { UserFacingError } from '../../domain/errors.js';

const id = z.string().regex(/^[\w.-]+$/);
const file = z
  .string()
  .min(1)
  .refine((p) => !p.includes('\\') && !p.includes(':') && !p.split('/').some((s) => !s || s === '.' || s === '..'));
const tree = z
  .array(
    z.strictObject({
      id,
      parent: id.optional(),
      depends: z.array(id).default([]),
      req: z.string().trim().min(1),
      input: file,
      expected: file,
      actual: file,
      mode: z.enum(['exact', 'json']),
    })
  )
  .min(1);
type Task = z.infer<typeof tree>[number];

export function artifactOrder(markdown: string, plan: string): Task[] {
  const blocks = [...markdown.matchAll(/^```wolf-tree[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  if (blocks.length !== 1) throw new UserFacingError('Expected one wolf-tree fence in ' + plan);
  let raw: unknown;
  try {
    raw = JSON.parse(blocks[0]![1]!);
  } catch {
    throw new UserFacingError('Invalid wolf-tree JSON in ' + plan);
  }
  const parsed = tree.safeParse(raw);
  if (!parsed.success)
    throw new UserFacingError(
      'Invalid wolf-tree: ' + parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join(', ')
    );
  const tasks = parsed.data;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (byId.size !== tasks.length) throw new UserFacingError('Duplicate task id');
  if (tasks.filter((t) => !t.parent).length !== 1) throw new UserFacingError('Expected one root task');
  const reserved = new Set([plan, ...tasks.flatMap((t) => [t.input, t.expected])]);
  const needs = new Map(tasks.map((t) => [t.id, new Set(t.depends)]));
  for (const t of tasks) {
    if (reserved.has(t.actual)) throw new UserFacingError('Conflicting output: ' + t.actual);
    reserved.add(t.actual);
    if (t.parent) {
      const parent = needs.get(t.parent);
      if (!parent) throw new UserFacingError('Unknown parent: ' + t.parent);
      parent.add(t.id);
    }
  }
  const ordered: Task[] = [];
  const done = new Set<string>();
  const active = new Set<string>();
  function visit(key: string) {
    if (done.has(key)) return;
    if (active.has(key)) throw new UserFacingError('Dependency cycle at ' + key);
    const task = byId.get(key);
    if (!task) throw new UserFacingError('Unknown dependency: ' + key);
    active.add(key);
    for (const dep of needs.get(key)!) visit(dep);
    active.delete(key);
    done.add(key);
    ordered.push(task);
  }
  for (const t of tasks) visit(t.id);
  return ordered;
}
