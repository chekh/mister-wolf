import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

/**
 * 3.15.0 phase B (design §4.3, ADR-6): minimal WordPiece-free mE5 tokenizer
 * (XLM-R sentencepiece-unigram) in pure TypeScript. Port of wave spike 2 —
 * validated token-id-exact against @huggingface/transformers on 30 RU/EN
 * fixture phrases (tests/unit/adapters/e5-tokenizer.test.ts).
 *
 * Pipeline (mirrors transformers.js 3.0.2 for this model):
 *   Sequence[Precompiled(approx), Replace(/ {2,}/ → ' ')] → Metaspace(▁, always)
 *   → Unigram Viterbi → fuse_unk → TemplateProcessing <s> A </s>
 *   → truncate(512, after special tokens).
 * Known limitation (kept from the reference): on overflow the truncation cuts
 * the FINAL ids, so the trailing </s> is lost on max-length inputs.
 */

interface TokenizerJson {
  normalizer: { type: string; normalizers: unknown[] };
  pre_tokenizer: { replacement?: string };
  model: { vocab: Array<[string, number]>; unk_id: number };
  added_tokens: Array<{ id: number; content: string }>;
  post_processor: {
    single: Array<{ SpecialToken?: { id: string }; Sequence?: { id: string } }>;
    special_tokens: Record<string, { ids: number[] }>;
  };
}

export interface E5TokenizerOptions {
  /** tokenizer_config.json `remove_space`; false for Xenova/multilingual-e5-small. */
  removeSpace?: boolean;
}

const CONTROL_CHARS = /[\u0001-\u0008\u000B\u000E-\u001F\u007F\u008F\u009F]/g;
// Spaces and space-like codepoints normalize to ' ' (Precompiled approx).
const SPACE_CHARS =
  /[\u0009\u000A\u000C\u000D\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u2581\u3000\uFEFF\uFFFD]/g;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class E5Tokenizer {
  private readonly pieceId: Map<string, number>;
  private readonly addedIds: Map<string, number>;
  private readonly addedRe: RegExp | null;
  private readonly scoreById: number[];
  private readonly unkId: number;
  private readonly unkScore: number;
  private readonly maxPieceLen: number;
  private readonly preSpecials: number[];
  private readonly postSpecials: number[];
  private readonly meta: string;
  private readonly removeSpace: boolean;

  constructor(json: TokenizerJson, options: E5TokenizerOptions = {}) {
    if (json.normalizer.type !== 'Sequence' || json.normalizer.normalizers.length !== 2)
      throw new Error('unexpected normalizer config');
    this.removeSpace = options.removeSpace === true;
    this.meta = json.pre_tokenizer.replacement ?? '▁';
    this.unkId = json.model.unk_id;
    this.pieceId = new Map();
    this.scoreById = [];
    let minScore = Infinity;
    let maxPieceLen = 1;
    for (let i = 0; i < json.model.vocab.length; i++) {
      const [tok, score] = json.model.vocab[i];
      this.pieceId.set(tok, i);
      this.scoreById[i] = score;
      if (score < minScore) minScore = score;
      const cp = Array.from(tok).length;
      if (cp > maxPieceLen) maxPieceLen = cp;
    }
    this.unkScore = minScore - 10;
    this.maxPieceLen = maxPieceLen;
    this.addedIds = new Map(json.added_tokens.map((x) => [x.content, x.id]));
    // added_tokens splitter: literal specials (all normalized:false here) pass through unnormalized.
    this.addedRe =
      json.added_tokens.length > 0
        ? new RegExp(json.added_tokens.map((x) => escapeRe(x.content)).join('|'), 'g')
        : null;
    const specials = json.post_processor.special_tokens;
    this.preSpecials = [];
    this.postSpecials = [];
    let seenSequence = false;
    for (const part of json.post_processor.single) {
      if (part.SpecialToken !== undefined) {
        // special_tokens[...].ids are numeric token ids in tokenizer.json.
        const ids = specials[part.SpecialToken.id].ids;
        (seenSequence ? this.postSpecials : this.preSpecials).push(ids[0]);
      } else if (part.Sequence?.id === 'A') {
        seenSequence = true;
      }
    }
    if (!seenSequence) throw new Error('no Sequence A in the single post-processor template');
  }

  /** Normalizer: Sequence[Precompiled(approx), Replace(/ {2,}/ → ' ')]. */
  private normalize(t: string): string {
    let s = t.replace(CONTROL_CHARS, '');
    s = s.replace(SPACE_CHARS, ' ');
    // Precompiled approx: NFKC everywhere except the segment-keeping ～ character.
    s = s.includes('\uFF5E')
      ? s
          .split('\uFF5E')
          .map((part) => part.normalize('NFKC'))
          .join('\uFF5E')
      : s.normalize('NFKC');
    return s.replace(/ {2,}/g, ' ');
  }

  /** Pre-tokenizer Metaspace: spaces → ▁, prepend always. */
  private metaspace(t: string): string {
    let s = t.replaceAll(' ', this.meta);
    if (!s.startsWith(this.meta)) s = this.meta + s;
    return s;
  }

  /** Unigram Viterbi over codepoints; unk_score = minScore − 10. */
  private viterbi(str: string): string[] {
    const chars = Array.from(str);
    const n = chars.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const back = new Int32Array(n + 1).fill(-1);
    const pieceAt = new Array<string | null>(n + 1).fill(null);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      const bi = best[i];
      if (bi === -Infinity) continue;
      let hasSingleNode = false;
      let s = '';
      const end = Math.min(n, i + this.maxPieceLen);
      for (let j = i; j < end; j++) {
        s += chars[j];
        const id = this.pieceId.get(s);
        if (id !== undefined) {
          const cand = bi + this.scoreById[id];
          if (cand > best[j + 1]) {
            best[j + 1] = cand;
            back[j + 1] = i;
            pieceAt[j + 1] = s;
          }
          if (j === i) hasSingleNode = true;
        }
      }
      if (!hasSingleNode) {
        const cand = bi + this.unkScore;
        if (cand > best[i + 1]) {
          best[i + 1] = cand;
          back[i + 1] = i;
          pieceAt[i + 1] = chars[i];
        }
      }
    }
    const tokens: string[] = [];
    let p = n;
    while (p > 0) {
      tokens.push(pieceAt[p] as string);
      p = back[p];
    }
    return tokens.reverse();
  }

  /** fuse_unk (reference port): adjacent unk-id pieces collapse into one. */
  private fuseUnk(tokens: string[]): string[] {
    const fused: string[] = [];
    let i = 0;
    while (i < tokens.length) {
      fused.push(tokens[i]);
      if ((this.pieceId.get(tokens[i]) ?? this.unkId) !== this.unkId) {
        ++i;
        continue;
      }
      while (++i < tokens.length && (this.pieceId.get(tokens[i]) ?? this.unkId) === this.unkId) {
        // Spike port (validated 30/30): a run-leading unk piece is unresolvable
        // (pieceId → undefined), so this appends every following unk piece.
        if (this.pieceId.get(fused[fused.length - 1]) !== this.unkId) {
          fused[fused.length - 1] += tokens[i];
        }
      }
    }
    return fused;
  }

  private pipeline(seg: string): string[] {
    if (this.removeSpace) seg = seg.trim().split(/\s+/).join(' ');
    return this.fuseUnk(this.viterbi(this.metaspace(this.normalize(seg))));
  }

  /** Encode to token ids; specials wrap the sequence, truncation cuts the tail after 512. */
  encode(text: string, maxLength = 512): number[] {
    let tokens: string[] = [];
    if (this.addedRe) {
      let last = 0;
      for (const m of text.matchAll(this.addedRe)) {
        const seg = text.slice(last, m.index);
        if (seg) tokens.push(...this.pipeline(seg));
        tokens.push(m[0]);
        last = (m.index ?? 0) + m[0].length;
      }
      const rest = text.slice(last);
      if (rest) tokens.push(...this.pipeline(rest));
    } else {
      tokens = this.pipeline(text);
    }
    let ids = tokens.map((tok) => this.addedIds.get(tok) ?? this.pieceId.get(tok) ?? this.unkId);
    ids = [...this.preSpecials, ...ids, ...this.postSpecials];
    if (ids.length > maxLength) ids.length = maxLength;
    return ids;
  }

  /** Load from a model directory or a tokenizer.json file; sibling tokenizer_config.json is optional. */
  static load(path: string): E5Tokenizer {
    const file = path.endsWith('tokenizer.json') ? path : join(path, 'tokenizer.json');
    const json = JSON.parse(readFileSync(file, 'utf8')) as TokenizerJson;
    let removeSpace = false;
    const configPath = join(dirname(file), 'tokenizer_config.json');
    if (existsSync(configPath)) {
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as { remove_space?: boolean };
      removeSpace = config.remove_space === true;
    }
    return new E5Tokenizer(json, { removeSpace });
  }
}
