import { describe, it, expect } from 'vitest';
import { memoryEdges } from '../../../src/domain/knowledge-edges.js';
import type { MemoryObject } from '../../../src/domain/schemas/memory-object-schema.js';

function object(partial: Partial<MemoryObject> & Record<string, unknown>): MemoryObject {
  return {
    id: 'mem_complaint',
    type: 'complaint',
    title: 'Complaint',
    status: 'open',
    review_state: 'accepted',
    confidence: 'medium',
    importance: 0.5,
    created_at: '2026-12-15T00:00:00.000Z',
    updated_at: '2026-12-15T00:00:00.000Z',
    created_by: 'user:test',
    schema_version: 1,
    source: { kind: 'manual' },
    related: { files: [], docs: [], decisions: [] },
    tags: [],
    superseded_by: null,
    body: '',
    ...partial,
  } as MemoryObject;
}

describe('memoryEdges complaint (4.1.0 REQ-05, ADR-3)', () => {
  it('adds complain edge for about: mem_<tool-id> and memory: prefix', () => {
    const plain = memoryEdges(object({ id: 'mem_c1', about: 'mem_tool_1' }));
    expect(plain).toContainEqual({ from: 'mem_c1', to: 'mem_tool_1', type: 'complain', source: 'mem_c1' });
    const prefixed = memoryEdges(object({ id: 'mem_c2', about: 'memory:mem_tool_2' }));
    expect(prefixed).toContainEqual({ from: 'mem_c2', to: 'mem_tool_2', type: 'complain', source: 'mem_c2' });
  });

  it('does not add edges for agent or skill targets or non-complaint objects', () => {
    expect(memoryEdges(object({ about: 'agent:developer' }))).toEqual([]);
    expect(memoryEdges(object({ about: 'skill:wolf-execute' }))).toEqual([]);
    expect(memoryEdges(object({ type: 'note', about: 'mem_tool_1' }))).toEqual([]);
  });
});
