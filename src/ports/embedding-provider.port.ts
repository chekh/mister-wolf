/**
 * 3.15.0 phase B (design §4.3): embedding contract. Prefixes `query: ` /
 * `passage: ` are the provider's responsibility (REQ-B2), including
 * Russian-language texts. BGE-M3 would implement the same port (out of 3.15.0).
 */
export interface EmbeddingProvider {
  readonly model: string;
  readonly dim: number;
  embedPassages(texts: readonly string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
  /** Close the inference session; the provider is unusable afterwards. */
  release(): Promise<void>;
}
