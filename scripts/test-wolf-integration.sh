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
projects/1/merge_requests/7/approvals)
  if [ -n "${APPROVALS_JSON:-}" ]; then printf '%s\n' "$APPROVALS_JSON"
  else echo '{"user_has_approved":false,"user_can_approve":true,"approved":false,"approved_by":[]}'
  fi;;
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
  [[ "$result" != *'"outcome": "READY_TO_MERGE"'* && "$result" != *'"outcome": "MERGED"'* ]]
  [[ $rc == "$status" && "$result" == *"\"$expected\""* ]]
}
arg_error() {
  local rc=0 result
  result=$(python3 "$helper" "$@") || rc=$?
  echo "$result"
  [[ "$result" != *'"outcome": "READY_TO_MERGE"'* && "$result" != *'"outcome": "MERGED"'* ]]
  [[ $rc == 2 && "$result" == *'"INVALID_ARGS"'* && "$result" == *'"merge_ready": false'* ]]
  [[ "$result" == *'"blockers": ["NO_CANDIDATE_CI", "NO_SAFE_PUBLISHER"]'* && "$result" == *'"unknowns": []'* ]]
}
build() {
  check "$1" "$2" --source "$S" --base "$T" --build "$3" --remote https://example.invalid/repo --task t1
}
inspected=$(check INSPECTED 0 --source "$S")
[[ $inspected == *'"approvals_rule": "unavailable"'* && $inspected == *'"approved": false'* ]]
[[ $inspected == *'"approved_by_count": 0'* && $inspected == *'"approvals_left": null'* ]]
[[ $inspected == *'"protected": true'* && $inspected == *'"project_rules"'* ]]
[[ $inspected == *'"merge_ready": false'* ]]
[[ $inspected == *'"blockers": ["NO_CANDIDATE_CI", "NO_SAFE_PUBLISHER"]'* ]]
[[ $inspected == *'"unknowns": ["APPROVALS_RULE"]'* ]]
ee_ok=$(APPROVALS_JSON='{"approved":true,"approvals_required":1,"approvals_left":0,"approved_by":[{"user":{"id":1}}]}' \
  check INSPECTED 0 --source "$S")
[[ $ee_ok == *'"approvals_rule": "reported"'* && $ee_ok == *'"approved_by_count": 1'* ]]
[[ $ee_ok == *'"merge_ready": false'* && $ee_ok == *'"unknowns": []'* ]]
[[ $ee_ok == *'"blockers": ["NO_CANDIDATE_CI", "NO_SAFE_PUBLISHER"]'* ]]
APPROVALS_JSON='{"approved":false,"approvals_required":1,"approvals_left":1,"approved_by":[]}' check CHECK_APPROVALS 2 --source "$S"
APPROVALS_JSON='{"approved":true,"approvals_required":1,"approvals_left":1,"approved_by":[{"user":{"id":1}}]}' check CHECK_APPROVALS 2 --source "$S"
APPROVALS_JSON='{"approved":false,"approvals_required":1,"approvals_left":0,"approved_by":[]}' check CHECK_APPROVALS 2 --source "$S"
blocked=$(check STALE_SOURCE 2 --source "$T")
[[ $blocked == *'"outcome": "BLOCKED"'* && $blocked == *'"merge_ready": false'* ]]
[[ $blocked == *'"blockers": ["NO_CANDIDATE_CI", "NO_SAFE_PUBLISHER"]'* ]]
check STALE_TARGET 2 --source "$S" --base "$S"
STATE=merged check RECONCILE_MERGED 2 --source "$S"
blocked_protected=$(PROTECTED=false check UNPROTECTED_TARGET 2 --source "$S")
[[ $blocked_protected == *'"outcome": "BLOCKED"'* && $blocked_protected == *'"merge_ready": false'* ]]
[[ $blocked_protected == *'"unknowns": ["APPROVALS_RULE"]'* ]]
check INVALID_SHA 2 --source feature
arg_error --host example.invalid --project 1 --iid 7 --target main
arg_error --host example.invalid --project x --iid 7 --target main --source "$S"
check INVALID_TARGET 2 --source "$S" --target 'bad..name'
built=$(build CANDIDATE_BUILT 0 "$b/out")
[[ $built == *'"outcome": "CANDIDATE_BUILT"'* && $built == *'"merge_ready": false'* ]]
[[ $built == *'"blockers": ["NO_CANDIDATE_CI", "NO_SAFE_PUBLISHER"]'* ]]
[[ $built == *'"unknowns": ["APPROVALS_RULE"]'* ]]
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
