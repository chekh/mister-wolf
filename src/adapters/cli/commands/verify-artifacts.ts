import { Command } from 'commander';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { artifactOrder } from '../../../app/use-cases/artifact-order.js';
import { UserFacingError } from '../../../domain/errors.js';

interface Options {
  prepare?: boolean;
  baseline?: string;
}

function decode(bytes: Buffer, mode: string, file: string) {
  if (mode === 'exact') return bytes;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new UserFacingError('Invalid JSON: ' + file);
  }
}

export function checkArtifacts(cwd: string, plan: string, options: Options) {
  const base = realpathSync(cwd);
  const name = relative(base, resolve(base, plan)).replaceAll('\\', '/');
  const sources = new Set<string>();
  function read(file: string, output = false) {
    const path = resolve(base, file);
    const rel = relative(base, path);
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel))
      throw new UserFacingError('Outside project: ' + file);
    try {
      const canonical = realpathSync(path);
      const stat = statSync(canonical, { bigint: true });
      const key = stat.dev + '-' + stat.ino;
      if (canonical !== path || !stat.isFile() || (output && sources.has(key))) throw new Error();
      sources.add(key);
      return readFileSync(path);
    } catch {
      throw new UserFacingError('Expected a readable, distinct regular file without symlinks: ' + file);
    }
  }
  const tasks = artifactOrder(read(name).toString('utf8'), name);
  const hash = createHash('sha256').update(JSON.stringify(tasks));
  const fingerprint = (bytes: Buffer) => hash.update(createHash('sha256').update(bytes).digest());
  const expected = tasks.map((t) => {
    fingerprint(read(t.input));
    const bytes = read(t.expected);
    fingerprint(bytes);
    return decode(bytes, t.mode, t.expected);
  });
  const digest = hash.digest('hex');
  if (options.baseline !== undefined && digest !== options.baseline)
    throw new UserFacingError('Artifact baseline changed. Review the tree, inputs and expectations.');
  const passed: string[] = [];
  for (const [index, t] of tasks.entries()) {
    if (!options.prepare && !isDeepStrictEqual(expected[index], decode(read(t.actual, true), t.mode, t.actual))) {
      throw new UserFacingError(t.id + ' (' + t.req + '): ' + t.actual + ' differs from ' + t.expected);
    }
    passed.push(t.id);
  }
  return { phase: options.prepare ? 'prepared' : 'compared', digest, passed };
}

export function verifyArtifactsCommand(): Command {
  return new Command('verify-artifacts')
    .description('Validate a wolf-tree and compare outputs in dependency order')
    .argument('<plan>', 'Markdown plan with one wolf-tree block')
    .option('--prepare', 'Check the tree and fixtures before outputs exist')
    .option('--baseline <sha256>', 'Reject changes to the prepared tree or fixtures')
    .action((plan: string, options: Options) => {
      console.log(JSON.stringify(checkArtifacts(process.cwd(), plan, options)));
    });
}
