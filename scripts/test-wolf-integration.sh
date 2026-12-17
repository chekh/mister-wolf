#!/usr/bin/env bash
set -euo pipefail
helper="$PWD/templates/base/skills/wolf-integration/scripts/gitlab-mr.py"
d=$(mktemp -d)
b=$(mktemp -d)
trap 'rm -rf -- "$d" "$b"' EXIT
cd "$d"
export d HOME="$d" GIT_CONFIG_NOSYSTEM=1 PATH="$d:$PATH"
git config --global user.name Wolf
git config --global user.email test@example.invalid
git init -q -b main
echo base >file
git add file
git commit -qm base
export T=$(git rev-parse HEAD)
git switch -qc feature
echo feature >file
git commit -qam feature
export S=$(git rev-parse HEAD)
git update-ref refs/merge-requests/7/head "$S"
git switch -q main
git config --global url."file://$d/.git".insteadOf https://example.invalid/repo
cat >glab <<'STUB'
#!/bin/sh
case "$4" in
projects/1) echo '{"merge_method":"merge","only_allow_merge_if_pipeline_succeeds":true,"only_allow_merge_if_all_discussions_are_resolved":true}';;
projects/1/merge_requests/7/approvals) echo "{\"approved\":${APPROVED:-true},\"approvals_required\":1,\"approvals_left\":${APPROVALS_LEFT:-0}}";;
projects/1/merge_requests/7)
  sha="$S"
  if [ -n "${DRIFT_SOURCE:-}" ]; then
    n=$(cat "$d/s_count" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$d/s_count"
    [ "$n" -ge 2 ] && sha="$T"
  fi
  echo "{\"iid\":7,\"project_id\":1,\"target_branch\":\"main\",\"draft\":false,\"sha\":\"$sha\",\"state\":\"${STATE:-opened}\",\"blocking_discussions_resolved\":true,\"has_conflicts\":false}";;
projects/1/repository/branches/main)
  id="$T"
  if [ -n "${DRIFT_TARGET:-}" ]; then
    n=$(cat "$d/t_count" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$d/t_count"
    [ "$n" -ge 2 ] && id="$S"
  fi
  echo "{\"name\":\"main\",\"protected\":${PROTECTED:-true},\"commit\":{\"id\":\"$id\"}}";;
*) exit 1;;
esac
STUB
chmod +x glab
check() {
  local expected=$1 status=$2 rc=0 result
  shift 2
  result=$(python3 "$helper" --host example.invalid --project 1 --iid 7 --target main "$@") || rc=$?
  echo "$result"
  [[ $rc == "$status" && "$result" == *"\"$expected\""* ]]
}
arg_error() {
  local rc=0 result
  result=$(python3 "$helper" "$@") || rc=$?
  echo "$result"
  [[ $rc == 2 && "$result" == *'"INVALID_ARGS"'* ]]
}
build() {
  check "$1" "$2" --source "$S" --base "$T" --build "$3" --remote https://example.invalid/repo --task t1
}
inspected=$(check INSPECTED 0 --source "$S")
[[ $inspected == *'"approved": true'* && $inspected == *'"approvals_left": 0'* ]]
[[ $inspected == *'"protected": true'* && $inspected == *'"project_rules"'* ]]
check STALE_SOURCE 2 --source "$T"
check STALE_TARGET 2 --source "$S" --base "$S"
STATE=merged check RECONCILE_MERGED 2 --source "$S"
APPROVED=false check CHECK_APPROVALS 2 --source "$S"
APPROVALS_LEFT=1 check CHECK_APPROVALS 2 --source "$S"
PROTECTED=false check UNPROTECTED_TARGET 2 --source "$S"
arg_error --host example.invalid --project 1 --iid 7 --target main
arg_error --host example.invalid --project x --iid 7 --target main --source "$S"
check INVALID_TARGET 2 --source "$S" --target 'bad..name'
build CANDIDATE_BUILT 0 "$b/out"
[[ $(git -C "$b/out" show -s --format=%P refs/wolf/candidate) == "$T $S" ]]
[[ $(git -C "$b/out" rev-parse refs/wolf/candidate^{tree}) == $(git rev-parse "$S^{tree}") ]]
[[ $(git rev-parse main) == "$T" ]]
build FileExistsError 2 "$b/out"
build CHECK_BUILD_INPUT 2 relative-out
ln -s "$d/inside" "$b/escape"
build CHECK_BUILD_INPUT 2 "$b/escape"
rm -f "$d/s_count" "$d/t_count"
DRIFT_SOURCE=1 build STALE_SOURCE 2 "$b/drift-source"
rm -f "$d/s_count" "$d/t_count"
DRIFT_TARGET=1 build STALE_TARGET 2 "$b/drift-target"
echo conflict >file
git commit -qam conflict
T=$(git rev-parse HEAD)
build CONFLICT 2 "$b/conflict"
