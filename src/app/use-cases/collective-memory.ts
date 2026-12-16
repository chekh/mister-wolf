import { z } from 'zod';
import { WikiRequestSchema, WikiContributionSchema } from '../../domain/wiki.js';
import { UserFacingError } from '../../domain/errors.js';
import { retrievalSchema } from './adaptive-retrieval.js';
import { stewardSchema } from './steward.js';
import type { AgentWiki } from './agent-wiki.js';
import type { ProjectKnowledge } from './project-knowledge.js';
import { transferSchema } from './work-transfer.js';

const feedback = z.strictObject({
  id: WikiContributionSchema.shape.id,
  revision: WikiContributionSchema.shape.baseRevision.unwrap(),
  signal: z.enum(['used', 'helpful', 'insufficient', 'irrelevant', 'outdated', 'incorrect']),
});
export const collectiveSchema = z.discriminatedUnion('action', [
  ...WikiRequestSchema.options,
  z.strictObject({ action: z.literal('handoff'), input: transferSchema }),
  ...retrievalSchema.options,
  z.strictObject({
    action: z.enum(['map', 'regions', 'dependencies', 'coverage', 'gaps']),
    query: z.string().trim().min(1).max(512).optional(),
    region: z.string().min(1).max(128).optional(),
    indexed: z.boolean().default(false),
    offset: z.number().int().nonnegative().default(0),
  }),
  z.strictObject({ action: z.literal('steward'), input: stewardSchema }),
  z.strictObject({ action: z.literal('feedback'), input: feedback }),
  z.strictObject({ action: z.literal('signals'), limit: z.number().int().min(1).max(50).default(10) }),
]);

const requestFamily = (action: unknown): string => {
  if (action === 'context' || action === 'confirm') return 'retrieval';
  if (action === 'steward') return 'Steward';
  if (
    action === 'map' ||
    action === 'regions' ||
    action === 'dependencies' ||
    action === 'coverage' ||
    action === 'gaps'
  )
    return 'Atlas';
  if (action === 'feedback' || action === 'signals') return 'feedback';
  return 'Wiki';
};

export function collectiveMemory(
  pages: AgentWiki,
  knowledge: ProjectKnowledge,
  review: (input: unknown) => Promise<unknown>,
  handoff?: (input: unknown) => Promise<unknown>
) {
  return {
    async run(raw: unknown) {
      const parsed = collectiveSchema.safeParse(raw);
      if (!parsed.success) {
        // Keep the per-request wording of the operations this dispatcher
        // unifies: an owner fixing a nested input needs the family and, for
        // page requests, the field path (3.15.0 format).
        const issue = parsed.error.issues[0];
        const family = requestFamily((raw as { action?: unknown } | null)?.action);
        const at = family === 'Wiki' && issue.path.length ? ` at ${issue.path.join('.')}` : '';
        throw new UserFacingError(`Invalid ${family} request${at}: ${issue.message}`);
      }
      const r = parsed.data;
      switch (r.action) {
        case 'feedback':
          return pages.index.feedback(r.input);
        case 'signals':
          return { signals: pages.index.signals(r.limit) };
        case 'handoff':
          if (!handoff) throw new UserFacingError('Handoff unavailable');
          return handoff(r.input);
        case 'steward':
          return review(r.input);
        case 'context':
        case 'confirm':
          return knowledge.retrieve(r);
        case 'map':
        case 'regions':
        case 'dependencies':
        case 'coverage':
        case 'gaps':
          return (await knowledge.atlas(r.indexed, r.query))(r.action, r);
        default:
          return pages.run(r, () => knowledge.refresh());
      }
    },
  };
}
