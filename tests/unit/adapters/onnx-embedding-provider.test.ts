import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OnnxEmbeddingProvider, modelFiles } from '../../../src/adapters/embeddings/onnx-embedding-provider.js';

/**
 * 3.15.0 phase B (REQ-B2, design §4.3): real-inference smoke for the ONNX
 * provider. Runs only where the optional runtime and the model files exist
 * (CI without onnxruntime-node skips; local: point WOLF_E5_MODEL_DIR at a
 * directory holding model_quantized.onnx + tokenizer.json).
 */

const hasOrt = await import('onnxruntime-node').then(
  () => true,
  () => false
);
const modelDir = process.env.WOLF_E5_MODEL_DIR ?? '';
const hasModel =
  modelDir !== '' && existsSync(join(modelDir, 'model_quantized.onnx')) && existsSync(join(modelDir, 'tokenizer.json'));

describe.skipIf(!hasOrt || !hasModel)('OnnxEmbeddingProvider (requires onnxruntime-node + model files)', () => {
  it('loads the INT8 session and embeds passages at 384 dims, L2-normalized', async () => {
    const provider = new OnnxEmbeddingProvider({
      model: 'Xenova/multilingual-e5-small',
      quantization: 'int8',
      threads: 1,
      batchSize: 2,
      batchDelayMs: 0,
      modelDir,
    });
    try {
      const vectors = await provider.embedPassages([
        'Семантический поиск находит документы по векторному сходству смыслов.',
        'Vector embeddings let us compare documents by meaning instead of exact keywords.',
      ]);
      expect(vectors).toHaveLength(2);
      for (const vector of vectors) {
        expect(vector).toHaveLength(384);
        let norm = 0;
        for (const v of vector) norm += v * v;
        expect(Math.sqrt(norm)).toBeCloseTo(1, 5);
      }
      // REQ-B2 control cosine: a synonymous RU query ranks the RU passage over the EN one.
      const query = await provider.embedQuery('Как находить документы по смыслу, а не по словам?');
      const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i], 0);
      expect(dot(query, vectors[0])).toBeGreaterThan(dot(query, vectors[1]));
    } finally {
      await provider.release();
    }
  });

  it('model files live where the tests point (sanity)', () => {
    const files = modelFiles(modelDir);
    expect(existsSync(files.model)).toBe(true);
    expect(existsSync(files.tokenizer)).toBe(true);
  });
});
