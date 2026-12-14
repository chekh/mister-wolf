import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { UserFacingError } from '../../domain/errors.js';
import type { EmbeddingProvider } from '../../ports/embedding-provider.port.js';
import { E5Tokenizer } from './e5-tokenizer.js';

/**
 * 3.15.0 phase B (design §4.3, ADR-5/ADR-6): ONNX INT8 inference for
 * Xenova/multilingual-e5-small. `onnxruntime-node` is an optional peer
 * dependency (REQ-B1) — the import is lazy and lives ONLY in this module;
 * the rest of the codebase never touches it. A missing package or model file
 * raises ProviderUnavailableError (fallback tier), never a crash.
 */

/** Minimal ORT surface used here; the real package satisfies it structurally. */
interface OrtTensor {
  data: unknown;
  dims: readonly number[];
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): void;
}
interface OrtModule {
  Tensor: new (type: 'int64' | 'float32', data: BigInt64Array | Float32Array, dims: readonly number[]) => OrtTensor;
  InferenceSession: {
    create(
      path: string,
      options?: {
        executionProviders?: string[];
        executionMode?: string;
        intraOpNumThreads?: number;
        interOpNumThreads?: number;
        graphOptimizationLevel?: string;
      }
    ): Promise<OrtSession>;
  };
}

export interface OnnxEmbeddingProviderOptions {
  model: string;
  quantization: 'int8';
  threads: number;
  batchSize: number;
  batchDelayMs: number;
  /** Explicit model directory (tests); otherwise `resolve` under the Wolf user config dir. */
  modelDir?: string | (() => string);
}

const MODEL_FILE = 'model_quantized.onnx';
const TOKENIZER_FILE = 'tokenizer.json';
export const EMBEDDING_DIM = 384;
const MAX_TOKENS = 512;

export class ProviderUnavailableError extends UserFacingError {
  constructor(reason: string) {
    super(
      `Embeddings are unavailable: ${reason}. ` +
        'Install the optional runtime (npm install --no-save onnxruntime-node@1.19.2) ' +
        'and fetch the model with "wolf embeddings build".'
    );
    this.name = 'ProviderUnavailableError';
  }
}

/** Resolves the model directory lazily so commands that never embed never touch the user config dir. */
export function embeddingModelDir(userConfigDir: string, model: string, quantization: string): string {
  return join(userConfigDir, 'models', ...model.split('/'), quantization);
}

export function modelFiles(dir: string): { model: string; tokenizer: string } {
  return { model: join(dir, MODEL_FILE), tokenizer: join(dir, TOKENIZER_FILE) };
}

/** Cheap availability probe for status/doctor (does not create a session). */
export async function onnxRuntimeAvailable(): Promise<boolean> {
  try {
    const specifier = 'onnxruntime-node';
    await import(specifier);
    return true;
  } catch {
    return false;
  }
}

function loadOrt(): Promise<OrtModule> {
  const specifier = 'onnxruntime-node';
  return import(specifier)
    .then((mod) => mod as unknown as OrtModule)
    .catch(() => {
      throw new ProviderUnavailableError('the onnxruntime-node package is not installed');
    });
}

export class OnnxEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dim = EMBEDDING_DIM;
  private readonly quantization: string;
  private readonly threads: number;
  private readonly batchSize: number;
  private readonly batchDelayMs: number;
  private readonly modelDir: () => string;
  private session: OrtSession | null = null;
  private tokenizer: E5Tokenizer | null = null;
  private ort: OrtModule | null = null;

  constructor(options: OnnxEmbeddingProviderOptions) {
    this.model = options.model;
    this.quantization = options.quantization;
    this.threads = options.threads;
    this.batchSize = options.batchSize;
    this.batchDelayMs = options.batchDelayMs;
    if (typeof options.modelDir === 'function') {
      this.modelDir = options.modelDir;
    } else {
      const dir = options.modelDir ?? embeddingModelDir('.', options.model, options.quantization);
      this.modelDir = () => dir;
    }
  }

  /** Lazy load: tokenizer.json + ORT session (threads=1 is the owner contract, REQ-B5/Q3). */
  private async ensureLoaded(): Promise<void> {
    if (this.session) return;
    const dir = this.modelDir();
    const files = modelFiles(dir);
    if (!existsSync(files.model) || !existsSync(files.tokenizer)) {
      throw new ProviderUnavailableError(`model files are missing in ${dir} (${MODEL_FILE}, ${TOKENIZER_FILE})`);
    }
    const [ort, tokenizer] = await Promise.all([loadOrt(), Promise.resolve(E5Tokenizer.load(files.tokenizer))]);
    this.ort = ort;
    this.tokenizer = tokenizer;
    this.session = await ort.InferenceSession.create(files.model, {
      executionProviders: ['cpu'],
      executionMode: 'sequential',
      intraOpNumThreads: this.threads,
      interOpNumThreads: this.threads,
      graphOptimizationLevel: 'all',
    });
  }

  private async embed(text: string): Promise<Float32Array> {
    await this.ensureLoaded();
    const ort = this.ort!;
    const session = this.session!;
    const ids = BigInt64Array.from(this.tokenizer!.encode(text, MAX_TOKENS).map((v) => BigInt(v)));
    const seq = ids.length;
    const mask = new BigInt64Array(seq).fill(1n);
    // token_type_ids: all zeros (int64) — required by the mE5 graph (spike 1).
    const tokenTypes = new BigInt64Array(seq);
    const feeds: Record<string, OrtTensor> = {
      input_ids: new ort.Tensor('int64', ids, [1, seq]),
      attention_mask: new ort.Tensor('int64', mask, [1, seq]),
      token_type_ids: new ort.Tensor('int64', tokenTypes, [1, seq]),
    };
    const output = await session.run(feeds);
    const t = output[session.outputNames[0]];
    const [, steps, hidden] = t.dims;
    const data = t.data as Float32Array;
    // Mean pooling over the attention mask + L2 normalization (mE5 contract).
    const vec = new Float32Array(hidden);
    let maskSum = 0;
    for (let s = 0; s < steps; s++) {
      const m = Number(mask[s]);
      if (!m) continue;
      maskSum += m;
      const off = s * hidden;
      for (let h = 0; h < hidden; h++) vec[h] += data[off + h];
    }
    let norm2 = 0;
    for (let h = 0; h < hidden; h++) {
      vec[h] /= maskSum;
      norm2 += vec[h] * vec[h];
    }
    const norm = Math.sqrt(norm2);
    for (let h = 0; h < hidden; h++) vec[h] /= norm;
    return vec;
  }

  async embedPassages(texts: readonly string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      for (const text of batch) out.push(await this.embed('passage: ' + text));
      if (start + this.batchSize < texts.length && this.batchDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.batchDelayMs));
      }
    }
    return out;
  }

  async embedQuery(text: string): Promise<Float32Array> {
    return this.embed('query: ' + text);
  }

  async release(): Promise<void> {
    this.session?.release();
    this.session = null;
    this.tokenizer = null;
    this.ort = null;
  }
}
