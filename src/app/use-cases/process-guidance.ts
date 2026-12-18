import type { DeliveryAdmission } from './memory-delivery-admission.js';
import type { MemoryObject } from '../../domain/schemas/memory-object-schema.js';
import { toolEvidence, type ToolReference } from './tool-evidence.js';
import { findTools, type ToolLibrarianDeps } from './tool-librarian.js';
import type { AgentWiki } from './agent-wiki.js';

type Channel = { run(input: unknown): Promise<unknown> };
export async function reviewHint(wiki: Channel): Promise<string> {
  try {
    const s = (await wiki.run({ action: 'steward', input: { action: 'status' } })) as {
      enabled: boolean;
      nested: boolean;
      queueReady: boolean;
      pending: number;
      signals: number;
      flaggedAtThreshold: number;
      threshold: number;
      available?: { pending?: number; signals?: number; flagged?: number; total?: number };
    };
    if (
      typeof s?.enabled !== 'boolean' ||
      typeof s.queueReady !== 'boolean' ||
      ![s.pending, s.signals, s.flaggedAtThreshold, s.threshold].every(Number.isFinite) ||
      (s.available !== undefined && typeof s.available.total !== 'number')
    )
      throw new Error('Invalid Steward status');
    if (!s.enabled || s.nested) return 'Steward: ' + (!s.enabled ? 'disabled' : 'nested review suppressed');
    const accumulated = s.pending + s.signals + s.flaggedAtThreshold;
    const count = typeof s.available?.total === 'number' ? s.available.total : accumulated;
    const separate = count !== accumulated ? ' (' + accumulated + ' accumulated)' : '';
    return (
      'Steward: ' +
      count +
      '/' +
      s.threshold +
      ' queue' +
      separate +
      '. ' +
      (s.queueReady
        ? 'L0: wolf steward run --trigger queue --claim. Assign one wolf-steward only on dispatch=true.'
        : 'At a major milestone check milestone separately. Critical conflicts use critical.')
    );
  } catch {
    return 'Steward status unavailable. Retry wolf steward status; do not infer an empty queue.';
  }
}

export async function processGuidance(
  deps: ToolLibrarianDeps & { pages: AgentWiki; wikiChannel: Channel },
  topic?: string,
  thread?: string,
  admission?: DeliveryAdmission
) {
  const lines = [
    '## Work route',
    'L0: before a material assumption or question, check current evidence. Show the case that separates options and recommend a choice. Ask only for missing owner input or authority. Preserve the check at handoff. Verify reusable tools and Wiki updates at acceptance.',
  ];
  // SQLite tool projections omit scope and applicability. Reuse the caller's
  // admission policy on full records, including the sources behind a Wiki hit.
  const allowed = new Map<string, MemoryObject | null>();
  const resolve = async (id: string) => {
    if (!allowed.has(id)) {
      const obj = await deps.store.get(id);
      allowed.set(id, obj && (!admission || admission.admitted(obj as Record<string, unknown>).admitted) ? obj : null);
    }
    return allowed.get(id) ?? null;
  };
  let query = topic?.trim().slice(0, 512);
  if (!query && thread) {
    try {
      const target = await resolve(thread);
      if (target?.type === 'thread') query = target.title.trim().slice(0, 512);
    } catch {
      // An unknown thread leaves the query empty; never invent relevance.
    }
  }
  if (!query) lines.push('For project work use brief --topic <goal> or focused Wiki and tool searches.');
  else {
    let references: ToolReference[] = [];
    try {
      const { views: hits, refs } = await toolEvidence(deps.pages, query, resolve);
      references = refs;
      lines.push(
        'Wiki (verify before use): ' +
          (hits.map(({ page, status }) => page.id + '@' + page.revision + ' ' + status).join(', ') ||
            'no match; verify primary sources')
      );
    } catch {
      lines.push('Wiki unavailable; verify primary sources.');
    }
    try {
      const hits = await findTools(deps, { query, limit: 3, references, resolveForDelivery: resolve });
      lines.push(
        'Tool candidates (check contract and warnings): ' +
          (hits
            .map(({ tool, via, warnings }) => {
              const purpose = (tool.contract_output || tool.body || tool.title)
                .replace(/[\s\p{Cc}]+/gu, ' ')
                .trim()
                .slice(0, 100);
              const caution = warnings.length ? ' [inspect] ' + warnings.map((w) => w.split(':')[0]).join('/') : '';
              return tool.id + caution + ' ' + tool.name.slice(0, 64) + ' (' + via + ') ' + JSON.stringify(purpose);
            })
            .join(', ') || 'no match')
      );
    } catch {
      lines.push('Tool lookup unavailable; check wolf tool list before creating a reusable script.');
    }
  }
  lines.push(await reviewHint(deps.wikiChannel));
  return lines.join('\n');
}
