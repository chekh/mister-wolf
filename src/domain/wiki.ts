import { z } from 'zod';

const text = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .regex(/^[^\0]+$/);
const id = z
  .string()
  .max(128)
  .regex(/^wiki:[a-z0-9][a-z0-9_-]*$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const phrases = z.array(text(256)).max(32).default([]);
const source = z.strictObject({
  id: text(2048).regex(/^(?:doc:.+|mem_[a-zA-Z0-9_-]+)$/),
  revision,
  // Accepted for round trips only. The service derives both values from the graph.
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

export const WikiContributionSchema = z.strictObject({
  id,
  type: z.enum(['fragment', 'topic', 'region', 'overview']),
  title: text(240),
  summary: text(6000),
  author: text(128),
  baseRevision: revision.optional(),
  keywords: phrases,
  aliases: phrases,
  questions: phrases,
  sources: z.array(source).min(1).max(16),
  related: z.array(id).max(24).default([]),
  partial: z.boolean().default(false),
  conflicted: z.boolean().default(false),
});

const evidence = z
  .array(source.pick({ id: true, revision: true }))
  .min(1)
  .max(16);
const edit = { id, baseRevision: revision };
const proposal = { ...edit, reason: text(1200), sources: evidence };
const deltaAction = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('create'),
    id,
    type: WikiContributionSchema.shape.type,
    title: text(240),
    summary: text(2000),
    sources: evidence,
    keywords: phrases,
    aliases: phrases,
    queries: phrases,
  }),
  z.strictObject({ action: z.literal('extend'), ...edit, summary: text(1200), sources: evidence }),
  z.strictObject({ action: z.literal('alias'), ...edit, aliases: phrases, queries: phrases }),
  z.strictObject({ action: z.literal('link'), ...edit, target: id }),
  z.strictObject({ action: z.literal('correct'), ...proposal }),
  z.strictObject({ action: z.literal('dispute'), ...proposal }),
  z.strictObject({ action: z.literal('gap'), reason: text(1200), sources: evidence.optional() }),
]);
const deltaInput = z.strictObject({
  author: text(128),
  knowledge_delta: z.strictObject({ contributions: z.array(deltaAction).max(4) }),
});
export type DeltaInput = z.infer<typeof deltaInput>;
export type DeltaAction = z.infer<typeof deltaAction>;
export interface PreparedDelta {
  key: string;
  author: string;
  action: string;
  input: unknown;
  page?: WikiContribution;
  guard?: { id: string; revision: string };
}
export interface DeltaReceipt {
  key: string;
  action: string;
  status: 'applied' | 'queued' | 'duplicate' | 'resolved';
  id?: string;
  revision?: string;
}

const limit = z.number().int().min(1).max(50).default(10);
export const WikiRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('apply'), input: deltaInput }),
  z.strictObject({
    action: z.literal('pending'),
    limit,
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  }),
  z.strictObject({ action: z.literal('contribute'), input: WikiContributionSchema }),
  z.strictObject({ action: z.literal('search'), query: text(512), limit }),
  z.strictObject({ action: z.literal('open'), id, revision: revision.optional() }),
  z.strictObject({ action: z.literal('sources'), id, revision: revision.optional() }),
  z.strictObject({
    action: z.literal('history'),
    id,
    limit,
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  }),
  z.strictObject({ action: z.literal('status') }),
]);

export type WikiContribution = z.infer<typeof WikiContributionSchema>;
export type WikiPage = Omit<WikiContribution, 'baseRevision'> & {
  revision: string;
  createdAt: string;
  mergedInto?: string;
};

export function normalizeWikiQuery(value: string): string {
  return value
    .trim()
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/[?!.:;,]+$/u, '')
    .trim();
}
