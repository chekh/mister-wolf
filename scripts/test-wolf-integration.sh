#!/usr/bin/env bash
set -euo pipefail
helper="$PWD/templates/base/skills/wolf-integration/scripts/gitlab-mr.py"
d=$(mktemp -d)
trap 'rm -rf -- "$d"' EXIT
cd "$d"
export HOME="$d" GIT_CONFIG_NOSYSTEM=1 PATH="$d:$PATH"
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
cat >glab <<'EOF'
#!/bin/sh
case "$4" in
projects/1/merge_requests/7) echo "{\"iid\":7,\"project_id\":1,\"target_branch\":\"main\",\"draft\":false,\"sha\":\"$S\",\"state\":\"${STATE:-opened}\",\"blocking_discussions_resolved\":true,\"has_conflicts\":false}";;
projects/1/repository/branches/main) echo "{\"name\":\"main\",\"commit\":{\"id\":\"$T\"}}";;
*) exit 1;;
esac
EOF
chmod +x glab
check() {
  local expected=$1 status=$2 rc=0 result
  shift 2
  result=$(python3 "$helper" --host example.invalid --project 1 --iid 7 --target main "$@") || rc=$?
  echo "$result"
  [[ $rc == "$status" && "$result" == *"\"$expected\""* ]]
}
check INSPECTED 0 --source "$S"
check STALE_SOURCE 2 --source "$T"
check STALE_TARGET 2 --source "$S" --base "$S"
STATE=merged check RECONCILE_MERGED 2 --source "$S"
build() {
  check "$1" "$2" --source "$S" --base "$T" --build "$3" --remote https://example.invalid/repo --task t1
}
build CANDIDATE_BUILT 0 out
[[ $(git -C out show -s --format=%P refs/wolf/candidate) == "$T $S" ]]
[[ $(git -C out rev-parse refs/wolf/candidate^{tree}) == $(git rev-parse "$S^{tree}") ]]
[[ $(git rev-parse main) == "$T" ]]
build FileExistsError 2 out
echo conflict >file
git commit -qam conflict
T=$(git rev-parse HEAD)
build CONFLICT 2 conflict
