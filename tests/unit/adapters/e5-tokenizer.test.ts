import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { E5Tokenizer } from '../../../src/adapters/embeddings/e5-tokenizer.js';

/**
 * 3.15.0 phase B gate (REQ-B2, design §4.3/ADR-6, spike 2): the own mE5
 * tokenizer must reproduce the @huggingface/transformers reference token ids
 * exactly on 30 RU/EN fixture phrases (incl. long/truncated and
 * normalization-heavy cases). 100% ids or the provider must fall back.
 */

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, '..', '..', 'fixtures', 'e5');

const LONG_PARTS = [
  'Семантический поиск позволяет находить документы по смыслу, а не по точному совпадению слов 🚀, что повышает полноту выдачи и снижает число пустых результатов.',
  'Der meteorologische Dienst prognostiziert für morgen vereiste Straßen — bitte fahren Sie vorsichtig!',
  'Zoë’s naïve résumé lists façade-rendering benchmarks from the café project; costs were ≈ €1.20 per 1 000 calls.',
  'データベースの最適化により、検索速度が大幅に向上しました 📈。ユーザーからの評判も上々です。',
  'الكتاب على الطاولة قريب من النافذة، والمكتبة مفتوحة حتى المساء.',
  'Кот 🐈‍⬛ (чёрный, дворовый) спит на коврике… а волк 🐺 воет где-то в заснеженной тундре.',
  'Runes: ᚠᚢᚦᚨᚱᚲ · math: 𝕳𝖊𝖑𝖑𝖔 𝕎𝕠𝕣𝕝𝕕 · super: ¹²³⁴⁵ · letters: ＡＢＣＤＥ.',
];

function buildLong(parts: string[], targetChars: number): string {
  let out = '';
  let i = 0;
  while (out.length < targetChars) {
    out += parts[i % parts.length] + ' ';
    i++;
  }
  return out.trim();
}

// 30 phrases (spike 2 / phrases.mjs): 10 RU, 10 EN, 5 mixed, 5 long.
const PHRASES: Array<{ name: string; kind: 'query' | 'passage'; text: string }> = [
  { name: 'ru01', kind: 'query', text: 'Как искать документы по смыслу, а не по совпадению слов?' },
  { name: 'ru02', kind: 'passage', text: 'Семантический поиск находит документы по векторному сходству смыслов.' },
  { name: 'ru03', kind: 'query', text: 'Волк — хищник семейства псовых?' },
  {
    name: 'ru04',
    kind: 'passage',
    text: 'Волк — крупное хищное млекопитающее семейства псовых, обитающее в лесах, степях и тундрах.',
  },
  { name: 'ru05', kind: 'query', text: 'Как объявить банкротство физическому лицу?' },
  {
    name: 'ru06',
    kind: 'passage',
    text: 'Банкротство граждан регулируется Федеральным законом №127-ФЗ «О несостоятельности (банкротстве)».',
  },
  { name: 'ru07', kind: 'query', text: 'Зачем нужна нормализация юникода в токенизаторе?' },
  {
    name: 'ru08',
    kind: 'passage',
    text: 'Нормализация юникода приводит текст к канонической форме перед разбиением на подслова.',
  },
  { name: 'ru09', kind: 'query', text: 'Сколько времени занимает поиск по тридцати тысячам векторов?' },
  {
    name: 'ru10',
    kind: 'passage',
    text: 'Полный перебор тридцати тысяч эмбеддингов занимает около ста миллисекунд.',
  },
  { name: 'en01', kind: 'query', text: 'How does vector search find semantically similar documents?' },
  {
    name: 'en02',
    kind: 'passage',
    text: 'Vector embeddings let us compare documents by meaning instead of exact keywords.',
  },
  { name: 'en03', kind: 'query', text: 'What is mean pooling in sentence embeddings?' },
  {
    name: 'en04',
    kind: 'passage',
    text: 'Mean pooling averages token embeddings weighted by the attention mask to produce one sentence vector.',
  },
  { name: 'en05', kind: 'query', text: 'Is the quick brown fox faster than the lazy dog?' },
  { name: 'en06', kind: 'passage', text: 'The quick brown fox jumps over the lazy dog near the river bank at dawn.' },
  { name: 'en07', kind: 'query', text: 'Why is ONNX quantization useful for local inference?' },
  {
    name: 'en08',
    kind: 'passage',
    text: 'INT8 quantization reduces model size and memory bandwidth while keeping accuracy close to full precision.',
  },
  { name: 'en09', kind: 'query', text: 'Can SQLite BLOB columns store float32 embeddings?' },
  {
    name: 'en10',
    kind: 'passage',
    text: 'A 384-dimensional float32 vector fits in 1536 bytes and stores fine in a SQLite BLOB column.',
  },
  { name: 'mx01', kind: 'query', text: 'Счёт №１２３４５ от 12.03.2024 на ＄９９．５０ оплачен?' },
  {
    name: 'mx02',
    kind: 'passage',
    text: 'Инвойс #12345 (99.50 USD, НДС 20%) — оплачен «12» марта 2024 г.; подтверждение ✅.',
  },
  { name: 'mx03', kind: 'query', text: 'user@example.com wrote: «проверьте orders-2024.csv»… when?' },
  {
    name: 'mx04',
    kind: 'passage',
    text: 'Версия 3.15.0 → релиз 14.12.2026, commit a1b2c3d4, тег v3.15.0; π ≈ 3.14159, √2 ~ 1.414.',
  },
  {
    name: 'mx05',
    kind: 'passage',
    text: 'Цены: кофе ２００¥, чай 50 ₽, торт €3.50 — итого ≈ 45.2 (＋10% сервис).',
  },
  { name: 'lg01', kind: 'passage', text: buildLong(LONG_PARTS, 3400) },
  { name: 'lg02', kind: 'query', text: buildLong(LONG_PARTS, 3300) },
  { name: 'lg03', kind: 'passage', text: buildLong(LONG_PARTS, 3200) },
  { name: 'lg04', kind: 'passage', text: buildLong(LONG_PARTS, 1800) },
  { name: 'lg05', kind: 'passage', text: buildLong(LONG_PARTS, 1200) },
];

const tokenizer = E5Tokenizer.load(FIXTURES);
const expected = JSON.parse(readFileSync(join(FIXTURES, 'expected.json'), 'utf8')) as Record<
  string,
  { ids: number[]; text: string }
>;

describe('E5Tokenizer golden ids (spike 2 gate)', () => {
  it('has 30 fixture phrases with a reference expected entry each', () => {
    expect(PHRASES).toHaveLength(30);
    for (const phrase of PHRASES) expect(expected[phrase.name]).toBeDefined();
  });

  for (const phrase of PHRASES) {
    it(`${phrase.name}: token ids match the reference exactly`, () => {
      const prefixed = (phrase.kind === 'query' ? 'query: ' : 'passage: ') + phrase.text;
      const ids = tokenizer.encode(prefixed, 512);
      expect(ids).toEqual(expected[phrase.name].ids);
    });
  }

  it('truncates to 512 and the e5 specials wrap the sequence', () => {
    const long = tokenizer.encode('passage: ' + buildLong(LONG_PARTS, 8000), 512);
    expect(long).toHaveLength(512);
    const short = tokenizer.encode('query: волк', 512);
    // XLM-R template: <s>=0 ... </s>=2
    expect(short[0]).toBe(0);
    expect(short[short.length - 1]).toBe(2);
  });
});
