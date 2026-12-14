import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 3.15.0 phase B (REQ-B1, design §4.3): `onnxruntime-node` must be imported
 * lazily and ONLY inside the provider adapter. A base install without the
 * optional peer dependency must never touch the native module on import.
 */

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..', '..', 'src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name.endsWith('.ts')) out.push(path);
  }
  return out;
}

const ALLOWED = 'src/adapters/embeddings/onnx-embedding-provider.ts';
/** Static `from 'onnxruntime-node'` or dynamic `import('onnxruntime-node')` in import position. */
const IMPORT_OF_ORT = /(from\s+|import\s*\(\s*)['"]onnxruntime-node['"]/;

describe('onnxruntime-node import gate (REQ-B1)', () => {
  it('only the provider adapter imports the native module (in any position)', () => {
    const offenders = walk(srcRoot).filter((file) => {
      const source = readFileSync(file, 'utf8');
      return IMPORT_OF_ORT.test(source) && !file.replaceAll('\\', '/').endsWith(ALLOWED);
    });
    expect(
      offenders,
      'onnxruntime-node must stay confined to the ONNX adapter (lazy import; optional peer dependency)'
    ).toEqual([]);
  });

  it('the provider adapter imports it dynamically, never statically', () => {
    const source = readFileSync(join(srcRoot, 'adapters', 'embeddings', 'onnx-embedding-provider.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]onnxruntime-node['"]/);
    expect(source).toMatch(/import\(/);
  });
});
