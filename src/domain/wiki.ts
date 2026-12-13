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

const contribution = z.strictObject({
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

const limit = z.number().int().min(1).max(50).default(10);
export const WikiRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('contribute'), input: contribution }),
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

export type WikiContribution = z.infer<typeof contribution>;
export type WikiPage = Omit<WikiContribution, 'baseRevision'> & { revision: string; createdAt: string };
