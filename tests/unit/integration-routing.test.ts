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
    ]) {
      expect(role).toContain(rule);
    }
    expect(base('skills/wolf-integration/SKILL')).toContain('NO_SAFE_PUBLISHER');
  });
});
