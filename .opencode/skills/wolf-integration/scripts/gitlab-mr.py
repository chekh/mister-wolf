# wolf:rendered base=gitlab-mr.py set=5.0.0
"""GitLab inspection and isolated local merge candidate. No remote writes."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
from urllib.parse import quote


class Stop(Exception):
    pass


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        print(json.dumps({"outcome": "BLOCKED", "reason": "INVALID_ARGS",
                          "merge_ready": False,
                          "blockers": ["NO_CANDIDATE_CI", "NO_SAFE_PUBLISHER"],
                          "unknowns": []}))
        raise SystemExit(2)


def run(*args, cwd=None, env=None):
    p = sp.run(args, cwd=cwd, text=True, capture_output=True, timeout=90,
               stdin=sp.DEVNULL, env=env)
    if p.returncode:
        if 'merge-tree' in args and p.returncode == 1:
            raise Stop('CONFLICT')
        raise Stop('FAILED_' + args[0] + '_' + args[1])
    return p.stdout.strip()


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def oid(value):
    require(isinstance(value, str) and re.fullmatch('[a-f0-9]{40}', value), 'INVALID_SHA')
    return value


def number(value):
    return isinstance(value, int) and not isinstance(value, bool)


def inspect(a, info):
    def api(path=''):
        endpoint = f'projects/{a.project}' + (f'/{path}' if path else '')
        return json.loads(run('glab', 'api', '--hostname', a.host, endpoint))
    mr = api(f'merge_requests/{a.iid}')
    require(mr['iid'] == a.iid and mr['project_id'] == a.project and
            mr['target_branch'] == a.target, 'WRONG_MR')
    source = oid(mr['sha'])
    pipe = mr.get('head_pipeline') or {}
    info.update(source=source, state=mr['state'], pipeline={k: pipe.get(k)
                for k in ('id', 'sha', 'status')}, merge_status=mr.get('detailed_merge_status'))
    project = api()
    info['project_rules'] = {k: project.get(k) for k in (
        'merge_method', 'only_allow_merge_if_pipeline_succeeds',
        'only_allow_merge_if_all_discussions_are_resolved')}
    if mr['state'] == 'merged':
        info['reported_merge'] = mr.get('merge_commit_sha')
        raise Stop('RECONCILE_MERGED')
    require(mr['state'] == 'opened' and mr['draft'] is False, 'NOT_READY')
    require(source == a.source, 'STALE_SOURCE')
    require(mr.get('blocking_discussions_resolved') is True, 'CHECK_DISCUSSIONS')
    require(mr.get('has_conflicts') is False, 'CHECK_CONFLICTS')
    approvals = api(f'merge_requests/{a.iid}/approvals')
    approved_by = approvals.get('approved_by')
    info.update(
        approved=approvals.get('approved'),
        approvals_required=approvals.get('approvals_required'),
        approvals_left=approvals.get('approvals_left'),
        approved_by_count=len(approved_by) if isinstance(approved_by, list) else 0,
        approvals_rule='reported' if (number(approvals.get('approvals_left')) or
                                      number(approvals.get('approvals_required')))
        else 'unavailable')
    info['unknowns'] = ['APPROVALS_RULE'] if info['approvals_rule'] == 'unavailable' else []
    if number(info['approvals_left']):
        require(info['approvals_left'] == 0, 'CHECK_APPROVALS')
    if number(info['approvals_required']) and info['approvals_required'] > 0:
        require(info['approved'] is True, 'CHECK_APPROVALS')
    branch = api('repository/branches/' + quote(a.target, safe=''))
    require(branch['name'] == a.target, 'WRONG_BRANCH')
    info['protected'] = branch.get('protected')
    require(info['protected'] is True, 'UNPROTECTED_TARGET')
    tip = oid(branch['commit']['id'])
    info['base'] = tip
    if a.base:
        require(tip == a.base, 'STALE_TARGET')
    return tip


def validate_build_path(path):
    p = Path(path)
    require(p.is_absolute(), 'CHECK_BUILD_INPUT')
    resolved = p.resolve()
    roots = [Path.cwd().resolve()]
    try:
        roots.append(Path(run('git', 'rev-parse', '--show-toplevel')).resolve())
    except Stop:
        pass
    for root in roots:
        require(resolved != root and root not in resolved.parents, 'CHECK_BUILD_INPUT')
    return resolved


def build(a, tip, info):
    repo = validate_build_path(a.build)
    repo.mkdir(mode=0o700, exist_ok=False)
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_TERMINAL_PROMPT='0', GIT_NO_REPLACE_OBJECTS='1')
    def git(*args):
        return run('git', *args, cwd=repo, env=env)
    git('init', '--bare', '--template=','.')
    git('fetch', '--no-tags', '--no-recurse-submodules', '--', a.remote,
        f'refs/heads/{a.target}:refs/wolf/base',
        f'refs/merge-requests/{a.iid}/head:refs/wolf/source')
    require(git('rev-parse', 'refs/wolf/base') == tip, 'STALE_TARGET')
    require(git('rev-parse', 'refs/wolf/source') == a.source, 'STALE_SOURCE')
    require(git('rev-list', '--count', tip + '..' + a.source) != '0', 'ALREADY_INCLUDED')
    tree = oid(git('merge-tree', '--write-tree', tip, a.source))
    msg = f'Integrate {a.host}/{a.project}!{a.iid} task {a.task} into {a.target}'
    candidate = oid(git('commit-tree', tree, '-p', tip, '-p', a.source, '-m', msg))
    require(git('show', '-s', '--format=%T %P', candidate) ==
            f'{tree} {tip} {a.source}', 'BAD_CANDIDATE')
    git('update-ref', 'refs/wolf/candidate', candidate)
    info.update(candidate=candidate, tree=tree, repository=str(repo))
    a.base = tip
    inspect(a, info)


def main():
    parser = JsonArgumentParser(description=__doc__)
    for key in ('host', 'project', 'iid', 'target', 'source'):
        parser.add_argument('--' + key, required=True, type=int if key in ('project','iid') else str)
    for key in ('base', 'build', 'remote', 'task'):
        parser.add_argument('--' + key)
    a = parser.parse_args()
    info = dict(host=a.host, project=a.project, iid=a.iid, target=a.target,
                expected_source=a.source, expected_base=a.base,
                merge_ready=False,
                blockers=['NO_CANDIDATE_CI', 'NO_SAFE_PUBLISHER'],
                unknowns=[])
    try:
        require(a.project > 0 and a.iid > 0 and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]*', a.host),
                'INVALID_ADDRESS')
        oid(a.source)
        if a.base:
            oid(a.base)
        try:
            run('git', 'check-ref-format', 'refs/heads/' + a.target)
        except Stop:
            raise Stop('INVALID_TARGET')
        tip = inspect(a, info)
        if a.build:
            require(a.base and a.task and re.fullmatch(r'[A-Za-z0-9_.@-]+', a.task)
                    and a.remote and a.remote.startswith(('https://' + a.host + '/',
                    'git@' + a.host + ':', 'ssh://git@' + a.host + '/')), 'CHECK_BUILD_INPUT')
            build(a, tip, info)
        info['outcome'] = 'CANDIDATE_BUILT' if a.build else 'INSPECTED'
    except Stop as e:
        info.update(outcome='BLOCKED', reason=str(e))
    except (OSError, ValueError, TypeError, KeyError, AttributeError, sp.SubprocessError) as e:
        info.update(outcome='BLOCKED', reason=type(e).__name__)
    print(json.dumps(info))
    return 2 if info['outcome'] == 'BLOCKED' else 0


if __name__ == '__main__':
    sys.exit(main())
