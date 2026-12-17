import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const base = (path: string) => readFileSync('templates/base/' + path + '.md', 'utf8');
const norm = (text: string) => text.replace(/\s+/g, ' ').trim();
const LADDER =
  'INSPECTED → READY_FOR_CANDIDATE → CANDIDATE_BUILT → WAITING_CI → CANDIDATE_VERIFIED → READY_TO_MERGE → MERGED';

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
  it('assigns the full four-skill set per TASK mode and forbids omission', () => {
    const lead = norm(base('agents/mr-wolf'));
    expect(lead).toContain(
      'Assign the full mandatory skill set in the TASK INPUT and skill list; never omit any of the four (especially `wolf-git`)'
    );
    expect(lead).toContain(
      'INPUT mode=integrate: `wolf-agent-language`, `wolf-git`, `verification-before-completion`, `wolf-integration`'
    );
    expect(lead).toContain(
      'INPUT mode=release: `wolf-agent-language`, `wolf-git`, `verification-before-completion`, `wolf-release`'
    );
  });
  it('delegates every MR inspection including check-only and open MR by address', () => {
    const lead = base('agents/mr-wolf');
    for (const rule of [
      'Any PR/MR',
      'check-only',
      'merge-readiness',
      'already-open',
      'supplied by address (host/project/number)',
      'never run the integration helper or inspect the MR',
      'Missing acceptance also delegates inspection to the integrator',
      'wolf-agent-language',
    ]) {
      expect(lead).toContain(rule);
    }
  });
  it('requires integrator preflight loading of all four skills and reporting loaded IDs', () => {
    const role = norm(base('agents/wolf-integrator'));
    for (const rule of [
      'Before any technical work — before running the helper, git commands or reading files — check which mandatory skills are already loaded and load every missing one',
      'always: `wolf-agent-language`, `wolf-git`, `verification-before-completion`',
      'only the matching profile, never both profiles at once',
      'mode=integrate: `wolf-integration`',
      'mode=release: `wolf-release`',
      'Do not begin technical work until all four skills are loaded',
      'List the actual loaded skill IDs (all four) in the RESULT evidence',
      'If a skill is unavailable or did not load, return BLOCKED naming that skill',
      'Never skip `wolf-git`',
    ]) {
      expect(role).toContain(rule);
    }
    const integration = norm(base('skills/wolf-integration/SKILL'));
    expect(integration).toContain(
      'Before any technical work load `wolf-agent-language`, `wolf-git`, `verification-before-completion` and this profile skill `wolf-integration`'
    );
    expect(integration).toContain('List the actual loaded skill IDs (all four) in RESULT evidence');
    expect(integration).toContain('if any of the four is unavailable or not loaded, return BLOCKED naming it');
    const release = norm(base('skills/wolf-release/SKILL'));
    expect(release).toContain(
      'Before any technical work load `wolf-agent-language`, `wolf-git`, `verification-before-completion` and this profile skill `wolf-release`'
    );
    expect(release).toContain('List the actual loaded skill IDs (all four) in RESULT evidence');
  });
  it('defines the machine outcome ladder and merge-readiness truthfulness rules', () => {
    for (const file of ['agents/wolf-integrator', 'skills/wolf-integration/SKILL']) {
      const text = norm(base(file));
      expect(text, file).toContain(LADDER);
      for (const rule of [
        'READY_TO_MERGE is forbidden unless all technical conditions are confirmed from trusted evidence',
        'NO_CANDIDATE_CI',
        'NO_SAFE_PUBLISHER',
        'APPROVALS_RULE',
        'merge_ready:false',
        'DONE (or DONE_WITH_CONCERNS) is valid for a completed check-only inspection with merge_ready:false',
        'a directly requested merge with a missing mandatory condition is BLOCKED',
        'MERGED or merge_ready:true only with confirmed facts from a trusted source',
      ]) {
        expect(text, `${file}: ${rule}`).toContain(rule);
      }
    }
    const integral = norm(base('skills/wolf-integration/SKILL'));
    for (const field of [
      '"status":"DONE","mode":"integrate","outcome":"INSPECTED"',
      '"merge_ready":false',
      '"blockers":["NO_CANDIDATE_CI","NO_SAFE_PUBLISHER"]',
      '"unknowns":["APPROVALS_RULE"]',
      '"effects":[]',
      'mode, outcome, merge_ready, blockers, unknowns, effects, next and evidence',
    ]) {
      expect(integral, field).toContain(field);
    }
    const role = norm(base('agents/wolf-integrator'));
    expect(role).toContain(
      'Put status, mode, outcome, merge_ready, blockers, unknowns, effects, next and evidence only in one JSON object in the RESULT body'
    );
    expect(role).toContain(
      '{"status":"DONE","mode":"integrate","outcome":"INSPECTED","merge_ready":false,"blockers":["NO_CANDIDATE_CI","NO_SAFE_PUBLISHER"],"unknowns":["APPROVALS_RULE"],"effects":[]}'
    );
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

describe('5.0.1 policy selection', () => {
  it('keeps post-merge CI and source binding on the native path', () => {
    const [standard, strict] = base('skills/wolf-integration/SKILL').split('## Strict only');
    expect(standard).toContain('Standard is the default');
    expect(standard).toContain('--match-head-commit S');
    expect(standard).toContain('--raw-field sha=S');
    expect(standard).toContain('after merging');
    expect(standard).toContain('changed S needs fresh acceptance');
    expect(standard).not.toContain('NO_SAFE_PUBLISHER');
    expect(strict).toContain('NO_SAFE_PUBLISHER');
    expect(strict).toContain('NO_CANDIDATE_CI');
  });
  it('keeps project discovery local and recognizes inline work', () => {
    const lead = base('agents/mr-wolf');
    expect(lead).toContain('Never hire an architect');
    expect(lead).toContain('WOLF_LOOKUP_TIMEOUT_MS');
    expect(lead).toContain('inline Python heredocs');
    expect(lead).toContain('input → expected result plus a counterexample');
    expect(base('skills/wolf-agent-language/SKILL')).toContain('cross project boundaries');
  });
});
