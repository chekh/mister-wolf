// tests/integration/base-set-init.test.ts
// Полный `wolf init` в tmp-проекте, редакция S-DELIVERY 3.0.0: состав набора
// (10 агентов, 39 скиллов, 3 команды, БЕЗ плагинов и лиц) + идемпотентность
// повторного init + проверки контента отрендеренных файлов.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';

const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/bootstrap/cli.js');

function runCli(args: string[], cwd: string): { stdout: string; stderr: string; status: number | null } {
  // npm_command срезаем: `npx vitest` проставляет 'exec' → isNpxRun() true → набор не пишется
  const { npm_command: _drop, ...env } = process.env;
  const r = spawnSync('node', [cliPath, ...args], { cwd, encoding: 'utf-8', timeout: 60_000, env });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
}

const MODEL = 'zai-coding-plan/glm-5.3';
const AGENTS = [
  'mr-wolf',
  'wolf-architect',
  'wolf-developer',
  'wolf-editor',
  'wolf-expert',
  'wolf-integrator',
  'wolf-researcher',
  'wolf-reviewer',
  'wolf-steward',
  'wolf-tester',
];
const MAP_FORM_DENY = [
  'wolf-architect',
  'wolf-developer',
  'wolf-editor',
  'wolf-integrator',
  'wolf-researcher',
  'wolf-reviewer',
  'wolf-steward',
  'wolf-tester',
];

describe('wolf init: базовый набор (S-DELIVERY 3.0.0)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wolf-base-set-'));
    writeFileSync(join(dir, 'package.json'), '{ "name": "base-set-it" }');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('создаёт полный набор: 10 агентов, 39 скиллов, 3 команды, БЕЗ плагинов и лиц (R-08/R-11/R-12b)', () => {
    const res = runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL], dir);
    expect(res.status).toBe(0);

    // 14 файловых целей «created» (10 агентов + 3 команды + AGENTS.md); скиллы
    // печатаются как `[skill] <имя> → <файл>` — 61 файловых целей (39 SKILL.md + references/scripts).
    const created = (res.stdout.match(/- base set: \S+ created/g) ?? []).length;
    expect(created).toBe(14);
    expect((res.stdout.match(/\[skill\] /g) ?? []).length).toBe(61);
    expect(existsSync(join(dir, '.opencode/skills/using-skills/references/artifact-refinement.md'))).toBe(true);
    expect(res.stdout).toMatch(/- base set: AGENTS\.md created/);

    const agents = readdirSync(join(dir, '.opencode/agents')).filter((f) => f.endsWith('.md'));
    expect(agents).toHaveLength(10);
    const installed = agents.map((f) => f.replace(/\.md$/, '')).sort();
    expect(installed).toEqual(AGENTS.slice().sort());

    const skills = readdirSync(join(dir, '.opencode/skills')).filter((d) =>
      existsSync(join(dir, '.opencode/skills', d, 'SKILL.md'))
    );
    expect(skills).toHaveLength(39);
    expect(skills).toContain('wolf-agent-language');
    expect(skills).toContain('wolf-learning-cycle');
    expect(skills).toContain('wolf-memory');
    expect(skills).toContain('wolf-knowledge-retrieve');
    expect(skills).toContain('wolf-knowledge-contribute');
    expect(skills).toContain('wolf-release');
    expect(skills).toContain('wolf-integration');
    expect(skills).toContain('wolf-requirements');
    expect(skills).toContain('wolf-test');

    const commands = readdirSync(join(dir, '.opencode/command')).filter((f) => f.endsWith('.md'));
    expect(commands).toHaveLength(3);

    // R-12b: плагины вне автозагрузки — каталог не создаётся вовсе
    expect(existsSync(join(dir, '.opencode/plugins')), 'plugins не рендерятся').toBe(false);

    // R-08: лица не сеются; данных в памяти проекта нет
    expect(existsSync(join(dir, '.wolf/memory/shared/faces')), 'faces не сеются').toBe(false);
    const list = runCli(['list', '--type', 'face'], dir).stdout;
    expect(list.match(/\[face\]/g)).toBeNull();
  });

  it('повторный init: все файловые outcomes skipped, дублей нет', () => {
    // два полных init --full в одном тесте под нагрузкой полного прогона
    // превышают дефолтные 5s; изолированно — ~2s
    expect(runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL], dir).status).toBe(0);
    const agentPath = join(dir, '.opencode/agents/mr-wolf.md');
    const before = readFileSync(agentPath, 'utf-8');

    // повторный init на живом проекте — под K6-гейтом подтверждения: --yes применяет план
    const again = runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL, '--yes'], dir);
    expect(again.status).toBe(0);
    expect(again.stdout).not.toMatch(/- base set: \S+ created/); // всё skipped (wx-политика)
    expect(again.stdout).toMatch(/- base set: \S+ skipped/);
    expect(readFileSync(agentPath, 'utf-8')).toBe(before); // существующее не тронуто

    const list = runCli(['list', '--type', 'face'], dir).stdout;
    expect(list.match(/\[face\]/g)).toBeNull(); // лица не появились
  }, 30_000);

  it('контент отрендеренных агентов: agent-id ×9, штампы, словари исследователя/ревьюера, using-skills (§11.3)', () => {
    expect(runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL], dir).status).toBe(0);

    for (const a of AGENTS) {
      const body = readFileSync(join(dir, '.opencode/agents', `${a}.md`), 'utf-8');
      expect(body, a).toContain(`agent-id: ${a}`);
      expect(body, a).toContain('wolf:rendered base='); // штамп рендера
      expect(body, a).not.toContain('{{model.'); // плейсхолдеры подставлены
      expect(body, a).not.toContain('{{tool.'); // манифест-контракт рендера
    }

    // исследователь: честный отчёт с пробелами; ревьюер: словарь вердиктов
    const researcher = readFileSync(join(dir, '.opencode/agents/wolf-researcher.md'), 'utf-8');
    expect(researcher).toContain('FINDINGS/CONFIDENCE/GAPS');
    expect(researcher).toContain('QUESTION/NEEDS_CONTEXT');
    const reviewer = readFileSync(join(dir, '.opencode/agents/wolf-reviewer.md'), 'utf-8');
    expect(reviewer).toContain('APPROVED | CHANGES_REQUIRED | INCONCLUSIVE');

    // исполнители не нанимают (map-форма permission; wolf-expert — list-form permissions)
    for (const a of MAP_FORM_DENY) {
      const fm = readFileSync(join(dir, '.opencode/agents', `${a}.md`), 'utf-8').split('---')[1] ?? '';
      expect(fm, `${a}: task deny`).toMatch(/task:\s*deny/);
    }
    const expertFm = readFileSync(join(dir, '.opencode/agents/wolf-expert.md'), 'utf-8').split('---')[1] ?? '';
    expect(expertFm).toContain("action: 'task'");
    expect(expertFm).toContain("effect: 'deny'");
    const mrWolfFm = readFileSync(join(dir, '.opencode/agents/mr-wolf.md'), 'utf-8').split('---')[1] ?? '';
    expect(mrWolfFm).toMatch(/"wolf-developer":\s*allow/); // нанимает wolf-*

    const steward = readFileSync(join(dir, '.opencode/agents/wolf-steward.md'), 'utf-8');
    const permissions = steward.split('---')[1] ?? '';
    for (const action of ['task', 'bash', 'edit']) expect(permissions).toContain(`${action}: deny`);
    expect(steward).toContain('Return recommendations only');
    const lead = readFileSync(join(dir, '.opencode/agents/mr-wolf.md'), 'utf-8');
    expect(lead).toContain('"wolf-steward": allow');
    expect(lead).toContain('wolf-learning-cycle');
    expect(lead).toContain('Before a consequential assumption or question');
    const readSkill = (path: string) => readFileSync(join(dir, '.opencode/skills', path), 'utf8');
    for (const name of ['using-skills', 'wolf-requirements', 'wolf-brainstorm']) {
      expect(readSkill(name + '/SKILL.md')).toContain('artifact-refinement.md#resolve-a-question');
    }
    const example = readSkill('using-skills/references/artifact-refinement.md');
    expect(example).toContain('## Resolve a question');
    expect(example).toContain('Two stored rows after the limit');
    expect(readSkill('using-skills/references/project-tools.md')).toContain('--run-id');
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).not.toContain('if the first two give nothing');
    expect(lead).toContain('Observable example loop');
    expect(lead).toContain('before the first product edit or implementation');
    expect(lead).toContain('with `wolf-execute` for development');
    const developer = readFileSync(join(dir, '.opencode/agents/wolf-developer.md'), 'utf8');
    expect(developer).toContain('Reproduce the TASK example first');
    const tester = readFileSync(join(dir, '.opencode/agents/wolf-tester.md'), 'utf8');
    expect(tester).toContain('Replay the assigned example');
    expect(readFileSync(join(dir, '.opencode/skills/using-skills/SKILL.md'), 'utf8')).toContain(
      'references/artifact-refinement.md'
    );
    expect(existsSync(join(dir, '.opencode/skills/using-skills/references/artifact-refinement.md'))).toBe(true);
    expect(readFileSync(join(dir, '.opencode/skills/wolf-knowledge-contribute/SKILL.md'), 'utf8')).toContain(
      'wolf wiki feedback'
    );
    const cycle = readFileSync(join(dir, '.opencode/skills/wolf-learning-cycle/SKILL.md'), 'utf-8');
    for (const guard of [
      'WOLF_STEWARD=off',
      'WOLF_STEWARD_ACTIVE=1',
      'wolf steward run --trigger',
      'wolf steward review --input -',
      'wolf steward history',
      'wolf learn ack --seq',
      'wolf learn accept',
      'wolf learn apply',
      'wolf learn rollback',
    ])
      expect(cycle).toContain(guard);

    // using-skills в rendered-виде: маршруты и плотность
    const core = readFileSync(join(dir, '.opencode/skills/using-skills/SKILL.md'), 'utf-8');
    expect(core).toContain('references/routes-intent.md');
    expect(core).toContain('Density standard|draft');
    expect(core).toContain('references/routes-state.md#project-wiki');
    expect(core).toContain('references/project-rules.md#hotfix');
    const stateRoute = readFileSync(join(dir, '.opencode/skills/using-skills/references/routes-state.md'), 'utf8');
    expect(stateRoute).toContain('L0 is the main reader and author');
    expect(stateRoute).toContain('Before investigating or drafting a TASK');
    expect(stateRoute).toContain('At verified completion');
    const contracts = readFileSync(join(dir, '.opencode/skills/using-skills/references/contracts.md'), 'utf8');
    expect(contracts).toContain('assign `wolf-knowledge-contribute` in TASK');
    expect(contracts).toContain('concrete input, expected output');
    const contribute = readFileSync(join(dir, '.opencode/skills/wolf-knowledge-contribute/SKILL.md'), 'utf8');
    expect(contribute).toContain('Author the entry yourself');
    expect(contribute).toContain('wolf wiki apply --input -');
    const labor = join(dir, '.opencode/skills/using-skills/references/division-of-labor.md');
    expect(existsSync(labor), 'division-of-labor доставлен').toBe(true);
    expect(readFileSync(labor, 'utf-8')).toContain(
      readFileSync(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          '../../templates/base/skills/using-skills/references/division-of-labor.md'
        ),
        'utf-8'
      )
    );
  });

  it('ships the 4.1.0 tool-reuse rules with 4.0.3 invariants preserved', () => {
    expect(runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL], dir).status).toBe(0);
    const read = (rel: string) => readFileSync(join(dir, '.opencode', rel), 'utf8');
    const lead = read('agents/mr-wolf.md');
    const developer = read('agents/wolf-developer.md');
    const execute = read('skills/wolf-execute/SKILL.md');
    const tools = read('skills/using-skills/references/project-tools.md');
    const steward = read('agents/wolf-steward.md');

    // REQ-07: новые правила библиотеки инструментов в пяти шаблонах
    expect(lead).toContain('wolf tool find');
    expect(lead).toContain('wolf tool list');
    expect(lead).toContain('Pass any suitable card');
    expect(lead).toContain('At acceptance');
    expect(lead).toContain('usage accounting');
    expect(lead).toContain('related.decisions=mem_<tool-id>');
    expect(lead).toContain('wolf tool deprecate');
    expect(lead).toContain('revive');
    expect(lead).toContain('expose');

    for (const text of [developer, execute]) {
      expect(text).toContain('wolf tool find');
      expect(text).toContain('--update');
      expect(text).toContain('related.decisions=mem_<tool-id>');
      expect(text).toContain('[tool](mem_<tool-id>)');
      expect(text).toContain('does not link');
      expect(text).toContain('wolf complain --about mem_<tool-id>');
      expect(text).toMatch(/never executes|does not execute/i);
    }
    expect(developer).toContain('tools used or');
    expect(developer).toContain('Reproduce the TASK example first');

    expect(tools).toContain('wolf tool find');
    expect(tools).toContain('--tags');
    expect(tools).toContain('--run-command');
    expect(tools).toContain('--cwd');
    expect(tools).toContain('legacy `candidate`');
    expect(tools).toContain('related.decisions=mem_<tool-id>');
    expect(tools).toContain('[tool](mem_<tool-id>)');
    expect(tools).toContain('plain `mem_<tool-id>` mention does not create a link');
    expect(tools).toContain('wolf complain --about mem_<tool-id>');
    expect(tools).toContain('accounting');
    expect(tools).toContain('does not execute the script');
    expect(tools).toContain('hides them by default');
    expect(tools).toContain('never deleted');
    // убраны старая формулировка «только --status active» и обязательный кандидат
    expect(tools).not.toContain('--status active');
    expect(tools).not.toMatch(/required candidate|mandatory candidate|must become active/i);

    // REQ-06/REQ-07: стюард остаётся read-only и возвращает рекомендации
    const stewardFm = steward.split('---')[1] ?? '';
    for (const action of ['task', 'bash', 'edit']) expect(stewardFm).toContain(`${action}: deny`);
    expect(steward).toContain('Return recommendations only');
    expect(steward).toContain('wolf tool deprecate');
    expect(steward).toContain('--reason');
    expect(steward).toContain('wolf tool revive');
    expect(steward).toContain('wolf tool expose');
    expect(steward).toContain('source_digest');
    expect(steward).toContain('wolf tool register --update');
    expect(steward).toContain('Do not delete memory');
    expect(steward).toContain('applies the commands');

    // R-03: инварианты 4.0.3 сохранены
    expect(lead).toContain('Observable example loop');
    expect(lead).toContain('references/project-rules.md');
    expect(execute).toContain('artifact-refinement.md');
    expect(execute).toContain('wolf-knowledge-contribute');
    const rules = read('skills/using-skills/references/project-rules.md');
    expect(rules).toContain('### Hotfix');
    expect(read('skills/using-skills/references/artifact-refinement.md')).toContain('The example through delivery');
    const stateRoute = read('skills/using-skills/references/routes-state.md');
    expect(stateRoute).toContain('## Project Wiki');
    expect(stateRoute).toContain('L0 is the main reader and author');
    const contracts = read('skills/using-skills/references/contracts.md');
    expect(contracts).toContain('assign `wolf-knowledge-contribute` in TASK');
    const contribute = read('skills/wolf-knowledge-contribute/SKILL.md');
    expect(contribute).toContain('Author the entry yourself');
    expect(contribute).toContain('wolf wiki apply --input -');
    const usingSkills = read('skills/using-skills/SKILL.md');
    expect(usingSkills).toContain('references/project-rules.md#hotfix');
    expect(usingSkills).toContain('references/routes-state.md#project-wiki');
  });

  it('ships the same behavior and hotfix routes in the repository’s own OpenCode set', () => {
    expect(runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL], dir).status).toBe(0);
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const targets = [
      'agents/mr-wolf.md',
      'agents/wolf-developer.md',
      'agents/wolf-steward.md',
      'agents/wolf-tester.md',
      'skills/using-skills/SKILL.md',
      'skills/using-skills/references/artifact-refinement.md',
      'skills/using-skills/references/contracts.md',
      'skills/using-skills/references/project-rules.md',
      'skills/using-skills/references/project-tools.md',
      'skills/using-skills/references/routes-execution.md',
      'skills/using-skills/references/routes-state.md',
      'skills/wolf-agent-language/SKILL.md',
      'skills/wolf-brainstorm/SKILL.md',
      'skills/wolf-debug/SKILL.md',
      'skills/wolf-execute/SKILL.md',
      'skills/wolf-knowledge-contribute/SKILL.md',
      'skills/wolf-knowledge-retrieve/SKILL.md',
    ];
    const body = (root: string, target: string) =>
      readFileSync(join(root, '.opencode', target), 'utf8')
        .replace(/^<!-- wolf:rendered[^\n]*\n/gm, '')
        .replace(/^model:[^\n]*\n/gm, '');
    for (const target of targets) expect(body(repo, target), target).toBe(body(dir, target));
  });

  it('wolf-*: wolf_* MCP-тулы запрещены в rendered permission (изоляция памяти исполнителей)', () => {
    expect(runCli(['init', '--full', '--platform', 'opencode', '--model', MODEL], dir).status).toBe(0);

    // исполнители (map-форма): deny обоих MCP-алиасов wolf (серверы «wolf» и «mr-wolf») внутри frontmatter
    for (const a of MAP_FORM_DENY) {
      const body = readFileSync(join(dir, '.opencode/agents', `${a}.md`), 'utf-8');
      const frontmatter = body.split('---')[1] ?? '';
      for (const pat of ['wolf_\\*', 'mr-wolf_\\*']) {
        expect(frontmatter, `${a}: ${pat}`).toMatch(new RegExp(`["']?${pat}["']?:\\s*deny`));
      }
    }
    // wolf-expert (list-форма): deny-записи перекрывают всё, кроме read/glob/grep
    const expertFm = readFileSync(join(dir, '.opencode/agents/wolf-expert.md'), 'utf-8').split('---')[1] ?? '';
    expect(expertFm).toMatch(/\{\s*action:\s*'\*',\s*resource:\s*'\*',\s*effect:\s*'deny'\s*\}/);
    // mr-wolf запрета не получает
    const mrWolfFm = readFileSync(join(dir, '.opencode/agents/mr-wolf.md'), 'utf-8');
    expect(mrWolfFm).not.toMatch(/["']?(wolf|mr-wolf)_\*["']?:\s*deny/);
  });
});
