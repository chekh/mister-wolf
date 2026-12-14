import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBuilt, runCli, tmpProject } from './helpers.js';

/**
 * 3.15.0 phase B (REQ-B3/B7/B8, design §4.9): the embeddings CLI. The
 * always-on part (status/purge/build-without-runtime) runs everywhere — a
 * base install has no onnxruntime-node, and build must exit 1 with install
 * instructions instead of crashing. The full vector cycle runs only where the
 * optional runtime AND model files exist (local: WOLF_E5_MODEL_DIR).
 */

const hasOrt = await import('onnxruntime-node').then(
  () => true,
  () => false
);
const modelSrc = process.env.WOLF_E5_MODEL_DIR ?? '';
const hasModel =
  modelSrc !== '' && existsSync(join(modelSrc, 'model_quantized.onnx')) && existsSync(join(modelSrc, 'tokenizer.json'));

describe('wolf embeddings CLI', () => {
  let dir: string;
  let sandbox: string;

  beforeAll(() => {
    ensureBuilt();
    dir = tmpProject();
    runCli(['init'], dir);
    writeFileSync(join(dir, 'guide.md'), '# Queue ops\n\nRestart the worker nightly to bound memory growth.');
    sandbox = mkdtempSync(join(tmpdir(), 'wolf-e2e-xdg-'));
    const modelDir = join(sandbox, '.config', 'wolf', 'models', 'Xenova', 'multilingual-e5-small', 'int8');
    mkdirSync(modelDir, { recursive: true });
    if (hasModel) {
      copyFileSync(join(modelSrc, 'model_quantized.onnx'), join(modelDir, 'model_quantized.onnx'));
      copyFileSync(join(modelSrc, 'tokenizer.json'), join(modelDir, 'tokenizer.json'));
    }
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(sandbox, { recursive: true, force: true });
  });

  function enableEmbeddings(retrievalMode: string): void {
    appendFileSync(
      join(dir, '.wolf', 'config.yaml'),
      [
        'embeddings:',
        '  enabled: true',
        '  resources:',
        '    batch_size: 2',
        '    batch_pause_ms: 0',
        `  indexing:`,
        '    mode: all',
        `  retrieval:`,
        `    mode: ${retrievalMode}`,
        '',
      ].join('\n')
    );
  }

  it('status on a fresh project: disabled, nothing built, no worker', () => {
    const result = runCli(['embeddings', 'status'], dir, { XDG_CONFIG_HOME: join(sandbox, '.config') });
    expect(result.status).toBe(0);
    const status = JSON.parse(result.stdout);
    expect(status.enabled).toBe(false);
    expect(typeof status.provider.available).toBe('boolean');
    expect(status.storage.fragments).toBe(0);
    expect(status.worker.state).toBe('absent');
    expect(status.paused).toBe(false);
  });

  it.skipIf(hasOrt)('build without the optional runtime exits 1 with install instructions (graceful)', () => {
    enableEmbeddings('vector');
    const result = runCli(['embeddings', 'build'], dir, { XDG_CONFIG_HOME: join(sandbox, '.config') });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('onnxruntime-node');
    expect(result.stderr).toContain('wolf embeddings build');
  });

  it('purge on an empty project removes nothing', () => {
    const result = runCli(['embeddings', 'purge'], dir, { XDG_CONFIG_HOME: join(sandbox, '.config') });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ removed: 0 });
  });

  describe.skipIf(!hasOrt || !hasModel)('full vector cycle (requires onnxruntime-node + model files)', () => {
    // retrieval.mode 'hybrid' enables both vector and hybrid modes (§4.10).
    beforeAll(() => enableEmbeddings('hybrid'));

    it('build indexes, vector finds by meaning, hybrid merges, pause/purge/fallback work', async () => {
      const env = { XDG_CONFIG_HOME: join(sandbox, '.config') };
      // 1) incremental build: docs (mode all) indexed with the real model.
      const built = runCli(['embeddings', 'build'], dir, env);
      expect(built.status).toBe(0);
      const buildResult = JSON.parse(built.stdout);
      expect(buildResult.stopped).toBe('done');
      expect(buildResult.built).toBeGreaterThan(0);
      // 2) pure vector: a query about the queue finds the guide section.
      const vector = runCli(['wiki', 'context', 'как перезапускать воркер очереди', '--mode', 'vector'], dir, env);
      expect(vector.status).toBe(0);
      const vectorResult = JSON.parse(vector.stdout);
      expect(vectorResult.mode).toBe('vector');
      expect(vectorResult.results.some((row: { id: string }) => row.id.startsWith('doc:'))).toBe(true);
      // 3) hybrid merges vector and adaptive sides.
      const hybrid = runCli(['wiki', 'context', 'queue worker restart', '--mode', 'hybrid'], dir, env);
      expect(hybrid.status).toBe(0);
      const hybridResult = JSON.parse(hybrid.stdout);
      expect(hybridResult.mode).toBe('hybrid');
      expect(hybridResult.results.length).toBeGreaterThan(0);
      // 4) pause stops a build that actually has work: add a file, pause, build.
      writeFileSync(join(dir, 'more.md'), '# More\n\nExtra content to index for the pause check.');
      expect(runCli(['embeddings', 'pause'], dir, env).status).toBe(0);
      const paused = runCli(['embeddings', 'build'], dir, env);
      expect(paused.status).toBe(0);
      expect(JSON.parse(paused.stdout).stopped).toBe('paused');
      expect(runCli(['embeddings', 'resume'], dir, env).status).toBe(0);
      // 5) purge removes the vector base (knowledge files untouched).
      const purged = runCli(['embeddings', 'purge'], dir, env);
      expect(purged.status).toBe(0);
      expect(JSON.parse(purged.stdout).removed).toBeGreaterThan(0);
      const status = runCli(['embeddings', 'status'], dir, env);
      expect(JSON.parse(status.stdout).storage.fragments).toBe(0);
      // 6) retrieval.mode disabled (js-yaml rejects duplicate keys — rewrite the
      // value) → graceful fallback with mode_fallback.
      const configPath = join(dir, '.wolf', 'config.yaml');
      writeFileSync(configPath, readFileSync(configPath, 'utf8').replace('mode: hybrid', 'mode: disabled'));
      const disabled = runCli(['wiki', 'context', 'queue', '--mode', 'vector'], dir, env);
      expect(disabled.status).toBe(0);
      const disabledResult = JSON.parse(disabled.stdout);
      expect(disabledResult.mode).toBe('adaptive');
      expect(disabledResult.mode_fallback).toBe('vector→adaptive');
    });
  });
});
