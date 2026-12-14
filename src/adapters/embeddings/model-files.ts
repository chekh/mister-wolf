import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { embeddingModelDir, modelFiles } from './onnx-embedding-provider.js';

/**
 * 3.15.0 phase B (REQ-B1, design §4.3): model files are NOT npm dependencies —
 * `wolf embeddings build` fetches them over HTTPS into the user-level Wolf
 * cache, like curl, with retries and progress lines on stderr.
 */

const HF_BASE = 'https://huggingface.co';
const RETRY_BACKOFF_MS = [1000, 3000, 7000];
const PROGRESS_STEP_BYTES = 8 * 1024 * 1024;

export function modelFileUrls(model: string): Array<{ name: string; url: string }> {
  const base = `${HF_BASE}/${model}/resolve/main`;
  return [
    { name: 'model_quantized.onnx', url: `${base}/onnx/model_quantized.onnx` },
    { name: 'tokenizer.json', url: `${base}/tokenizer.json` },
  ];
}

function bytes(n: number): string {
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function fetchWithRetries(url: string, log: (line: string) => void): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_BACKOFF_MS.length) {
        log(
          `  retry ${attempt + 1}/${RETRY_BACKOFF_MS.length} in ${RETRY_BACKOFF_MS[attempt]}ms (${(error as Error).message})`
        );
        await new Promise<void>((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS[attempt]));
      }
    }
  }
  throw new Error(`Download failed for ${url}: ${(lastError as Error).message}`);
}

async function downloadOne(url: string, target: string, log: (line: string) => void): Promise<void> {
  log(`fetching ${url}`);
  const response = await fetchWithRetries(url, log);
  const total = Number(response.headers.get('content-length') ?? 0);
  const tmp = `${target}.part`;
  let received = 0;
  let nextMark = PROGRESS_STEP_BYTES;
  const source = Readable.fromWeb(response.body as never);
  source.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received >= nextMark) {
      nextMark = received + PROGRESS_STEP_BYTES;
      log(`  ${bytes(received)}${total ? ` / ${bytes(total)}` : ''}`);
    }
  });
  try {
    await pipeline(source, createWriteStream(tmp));
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean
    }
    throw error;
  }
  log(`  saved ${target} (${bytes(statSync(target).size)})`);
}

export interface EnsureModelResult {
  dir: string;
  downloaded: string[];
  alreadyPresent: string[];
}

/**
 * Make sure both model files exist under `<userConfig>/models/<model>/<quantization>/`;
 * download the missing ones. Returns the directory for the provider.
 */
export async function ensureModelFiles(
  userConfigDir: string,
  model: string,
  quantization: string,
  log: (line: string) => void
): Promise<EnsureModelResult> {
  const dir = embeddingModelDir(userConfigDir, model, quantization);
  mkdirSync(dir, { recursive: true });
  const downloaded: string[] = [];
  const alreadyPresent: string[] = [];
  for (const { name, url } of modelFileUrls(model)) {
    const target = join(dir, name);
    if (existsSync(target)) {
      alreadyPresent.push(name);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    await downloadOne(url, target, log);
    downloaded.push(name);
  }
  return { dir, downloaded, alreadyPresent };
}

/** Missing model files (availability checks for status/doctor — no download). */
export function missingModelFiles(dir: string): string[] {
  return modelFileUrls('')
    .map(({ name }) => name)
    .filter((name) => !existsSync(join(dir, name)));
}
