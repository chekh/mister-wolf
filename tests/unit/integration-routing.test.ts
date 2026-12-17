import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const base = (path: string) => readFileSync('templates/base/' + path + '.md', 'utf8');

describe('primary branch handoff', () => {
  it('keeps acceptance with L0 and dispatches distinct procedures', () => {
    const lead = base('agents/mr-wolf');
    expect(lead).toContain('"wolf-integrator": allow');
    expect(lead).toContain('mode=integrate');
    expect(lead).toContain('mode=release');
    expect(lead).toContain('wolf-integration');
    expect(lead).not.toContain('wolf-release-engineer');
    expect(base('agents/wolf-developer')).toContain('Never merge into the primary branch');
  });
  it('keeps the integrator at L1 with no delegation or memory channel', () => {
    const role = base('agents/wolf-integrator');
    for (const rule of [
      'mode: subagent',
      'task: deny',
      '"wolf_*": deny',
      '"mr-wolf_*": deny',
      'mode=integrate: `wolf-integration`',
      'mode=release: `wolf-release`',
      '`wolf-agent-language`',
      'one JSON object in the',
    ]) {
      expect(role).toContain(rule);
    }
    const skill = base('skills/wolf-integration/SKILL');
    for (const rule of [
      'NO_SAFE_PUBLISHER',
      'Only L0 accepts content',
      'resolves blocking findings',
      'helper JSON',
      'trusted TASK policy',
      'never invent API calls',
      '40-character',
      'never a branch name',
      'approvals_rule',
      'CHECK_APPROVALS',
      'approved_by_count',
    ]) {
      expect(skill).toContain(rule);
    }
  });
});
