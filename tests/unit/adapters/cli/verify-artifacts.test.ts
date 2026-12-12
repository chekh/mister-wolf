import { it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkArtifacts } from '../../../../src/adapters/cli/commands/verify-artifacts.js';

let dir: string;
const root = { id: 'report', req: 'REQ-01', input: 'in', expected: 'out', actual: 'run', mode: 'json' };
const leaf = { ...root, id: 'format', parent: 'report', actual: 'part', mode: 'exact' };
function put(file: string, data: string) {
  writeFileSync(join(dir, file), data);
}
function plan(nodes: unknown[]) {
  put('plan.md', '## Tasks\n\n```wolf-tree\n' + JSON.stringify(nodes) + '\n```\n');
}
const check = (prepare = false, baseline?: string) => checkArtifacts(dir, 'plan.md', { prepare, baseline });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-verify-'));
  plan([root, leaf]);
  put('in', 'sample');
  put('out', '{"a":1,"b":2}');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
it('pins inputs before an actual exists and checks children before the integrated result', () => {
  const hash = check(true).digest;
  put('run', '{"b":2,"a":1}');
  put('part', '{"a":1,"b":2}');
  expect(check(false, hash).passed).toEqual(['format', 'report']);
  put('in', 'another');
  expect(() => check(false, hash)).toThrow(/baseline/);
});
it('rejects a matching parent on a failed leaf and preserves the oracle', () => {
  put('run', '{"b":2,"a":1}');
  put('part', '{"b":2,"a":1}');
  expect(() => check()).toThrow(/format/);
  expect(readFileSync(join(dir, 'out'), 'utf8')).toBe('{"a":1,"b":2}');
});
it('checks integrated behavior independently', () => {
  put('part', '{"a":1,"b":2}');
  put('run', '{}');
  expect(() => check()).toThrow(/report/);
});
it('invalidates changed expectations and rejects malformed JSON', () => {
  const hash = check(true).digest;
  put('out', '{}');
  expect(() => check(true, hash)).toThrow(/baseline/);
  put('out', '{');
  expect(() => check(true)).toThrow(/JSON/);
});
it('rejects invalid graphs and shared actuals', () => {
  for (const nodes of [
    [],
    [root, root],
    [root, { ...leaf, parent: 'missing' }],
    [root, leaf, { ...leaf, id: 'two' }],
    [root, { ...leaf, depends: ['report'] }],
    [{ ...root, depends: ['missing'] }],
    [root, { ...leaf, actual: 'in' }],
  ]) {
    plan(nodes);
    expect(() => check(true)).toThrow();
  }
});
it('respects cross-branch dependencies', () => {
  plan([root, { ...leaf, depends: ['parse'] }, { ...leaf, id: 'parse', actual: 'parsed' }]);
  expect(check(true).passed).toEqual(['parse', 'format', 'report']);
});
it('rejects absent files, symlinks, path traversal and ambiguous plans', () => {
  expect(() => check()).toThrow(/part/);
  symlinkSync('out', join(dir, 'part'));
  expect(() => check()).toThrow(/part/);
  plan([{ ...root, input: '../in' }]);
  expect(() => check(true)).toThrow();
  put('plan.md', 'no tree');
  expect(() => check(true)).toThrow();
});
