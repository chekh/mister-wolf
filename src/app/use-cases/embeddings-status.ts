import { loadWolfConfigSync } from '../../adapters/fs/config-file.js';
import { missingModelFiles } from '../../adapters/embeddings/model-files.js';
import { EMBEDDING_DIM, onnxRuntimeAvailable } from '../../adapters/embeddings/onnx-embedding-provider.js';
import { SqliteVectorStore } from '../../adapters/sqlite/sqlite-vector-store.js';
import { vectorsPath } from '../../adapters/fs/project-paths.js';
import { wolfUserConfigDir } from '../../adapters/fs/user-config.js';
import { VectorStoreMismatchError } from '../../ports/vector-store.port.js';
import { existsSync } from 'fs';
import { join } from 'path';

/**
 * 3.15.0 phase B (REQ-B6): embeddings visibility for `wolf doctor` — only
 * speaks when something needs attention; a clean experiment stays silent.
 */
export async function embeddingsIssues(baseDir: string): Promise<string[]> {
  const config = loadWolfConfigSync(baseDir)?.embeddings;
  if (config === undefined || !config.enabled) return [];
  const issues: string[] = [];
  let userDir: string;
  try {
    userDir = wolfUserConfigDir();
  } catch {
    return ['embeddings enabled but no Wolf user config dir (WOLF_SANDBOX/XDG_CONFIG_HOME/HOME) is available'];
  }
  if (!(await onnxRuntimeAvailable())) {
    issues.push(
      'embeddings enabled but onnxruntime-node is not installed — npm install --no-save onnxruntime-node@1.19.2'
    );
  } else {
    const modelDir = join(userDir, 'models', ...config.model.split('/'), config.quantization);
    const missing = missingModelFiles(modelDir);
    if (missing.length > 0) {
      issues.push(
        `embeddings enabled but model files are missing (${missing.join(', ')}) — run "wolf embeddings build"`
      );
    }
  }
  if (config.storage.engine === 'vec0') {
    issues.push('embeddings.storage.engine=vec0 is reserved outside 3.15.0 — blob is the only engine');
  }
  const file = vectorsPath(baseDir);
  if (existsSync(file)) {
    try {
      new SqliteVectorStore(file, { model: config.model, dim: EMBEDDING_DIM }).stats();
    } catch (error) {
      if (error instanceof VectorStoreMismatchError) {
        issues.push('vector base does not match the configured model — run "wolf embeddings rebuild"');
      }
    }
  }
  return issues;
}
