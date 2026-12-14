import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadWolfConfigSync } from '../../../src/adapters/fs/config-file.js';
import { renderConfigYaml } from '../../../src/adapters/fs/config-file.js';
import { DEFAULT_EMBEDDINGS_CONFIG } from '../../../src/domain/embeddings.js';

/**
 * 3.15.0 phase B (REQ-B6, design §4.10): the embeddings config section —
 * full, partial, missing and broken blocks all yield usable config; the
 * untouched experiment stays invisible in regenerated YAML.
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wolf-emb-config-'));
  writeFileSync(join(dir, 'package.json'), '{}');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function configYaml(body: string): void {
  const { mkdirSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(join(dir, '.wolf'), { recursive: true });
  writeFileSync(join(dir, '.wolf', 'config.yaml'), body);
}

describe('embeddings config section', () => {
  it('missing section → resolved defaults, enabled off', () => {
    const cfg = loadWolfConfigSync(dir);
    const embeddings = cfg?.embeddings ?? DEFAULT_EMBEDDINGS_CONFIG;
    expect(embeddings.enabled).toBe(false);
    expect(embeddings.resources).toEqual(DEFAULT_EMBEDDINGS_CONFIG.resources);
    expect(embeddings.retrieval.mode).toBe('disabled');
  });

  it('full section round-trips field by field', () => {
    configYaml(
      [
        'embeddings:',
        '  enabled: true',
        '  provider: onnx-e5-small',
        '  model: Xenova/multilingual-e5-small',
        '  quantization: int8',
        '  resources:',
        '    threads: 1',
        '    batch_size: 4',
        '    batch_pause_ms: 50',
        '    worker_idle_timeout_sec: 30',
        '    max_storage_mb: 128',
        '  indexing:',
        '    mode: all',
        '    incremental: false',
        '    include: [wiki, decision]',
        '  storage:',
        '    engine: blob',
        '    precision: float32',
        '  retrieval:',
        '    mode: hybrid',
        '    fallback: adaptive',
        '',
      ].join('\n')
    );
    const cfg = loadWolfConfigSync(dir);
    expect(cfg?.embeddings).toMatchObject({
      enabled: true,
      model: 'Xenova/multilingual-e5-small',
      resources: {
        threads: 1,
        batchSize: 4,
        batchPauseMs: 50,
        workerIdleTimeoutSec: 30,
        maxStorageMb: 128,
      },
      indexing: { mode: 'all', incremental: false, include: ['wiki', 'decision'] },
      retrieval: { mode: 'hybrid', fallback: 'adaptive' },
    });
  });

  it('partial section fills the defaults for unspecified fields', () => {
    configYaml('embeddings:\n  enabled: true\n  retrieval:\n    mode: vector\n');
    const cfg = loadWolfConfigSync(dir);
    expect(cfg?.embeddings?.enabled).toBe(true);
    expect(cfg?.embeddings?.retrieval.mode).toBe('vector');
    expect(cfg?.embeddings?.resources.batchSize).toBe(DEFAULT_EMBEDDINGS_CONFIG.resources.batchSize);
    expect(cfg?.embeddings?.indexing.mode).toBe('smart');
  });

  it('a broken block silently yields defaults (the experiment must not break commands)', () => {
    configYaml('embeddings:\n  enabled: yes-please\n  resources: [not, an, object]\n');
    const cfg = loadWolfConfigSync(dir);
    expect(cfg?.embeddings).toBeUndefined();
  });

  it('vec0 engine is accepted in config (design ADR-3) but resolve keeps the value for the use-time gate', () => {
    configYaml('embeddings:\n  enabled: true\n  storage:\n    engine: vec0\n');
    const cfg = loadWolfConfigSync(dir);
    expect(cfg?.embeddings?.storage.engine).toBe('vec0');
  });

  it('renderConfigYaml omits an untouched experiment and preserves a configured one', () => {
    const bare = renderConfigYaml(null);
    expect(bare).not.toContain('embeddings');
    const configured = { ...DEFAULT_EMBEDDINGS_CONFIG, enabled: true };
    const rendered = renderConfigYaml({
      artifact_sources: [],
      projectTypes: [],
      rawCoreBlock: null,
      errorClassTaxonomy: [],
      embeddings: configured,
    });
    expect(rendered).toContain('embeddings:');
    expect(rendered).toContain('enabled: true');
    expect(rendered).toContain('batch_size: 8');
  });
});
