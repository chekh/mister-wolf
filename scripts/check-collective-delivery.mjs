// Read-only inspection of a rendered OpenCode project. Does not start an agent.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root = resolve(process.argv[2] ?? '.', '.opencode');
const checks = [
  ['agents/mr-wolf.md', 'Observable example loop', 'wolf-learning-cycle', 'wolf-knowledge-retrieve'],
  ['agents/wolf-developer.md', 'wolf-execute', 'first mismatch'],
  ['agents/wolf-tester.md', 'Replay the assigned example'],
  ['skills/using-skills/SKILL.md', 'references/artifact-refinement.md'],
  ['skills/using-skills/references/artifact-refinement.md', 'From an example to a verified change'],
  ['skills/wolf-agent-language/SKILL.md', 'one observable example'],
  ['skills/wolf-execute/SKILL.md', 'assigned example'],
  ['skills/wolf-knowledge-retrieve/SKILL.md', 'mr-wolf_wiki', 'context'],
  ['skills/wolf-knowledge-contribute/SKILL.md', 'wolf wiki feedback'],
  ['skills/wolf-learning-cycle/SKILL.md', 'wolf wiki signals'],
  ['agents/wolf-steward.md', 'Return recommendations only', 'edit: deny', 'task: deny'],
];
for (const [path, ...terms] of checks) {
  let source = '';
  try {
    source = readFileSync(resolve(root, path), 'utf8');
  } catch {}
  const missing = terms.filter((t) => !source.includes(t));
  if (missing.length) {
    console.error(path, missing);
    process.exitCode = 1;
  }
}
if (!process.exitCode)
  console.log('Rendered checks passed: ' + checks.length + '. Verify actual behavior in a fresh session.');
