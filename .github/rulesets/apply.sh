#!/usr/bin/env bash
# Applies the repository's rulesets and the `npm` deployment environment.
#
# Dev-stage (default, no required reviewers):
#   .github/rulesets/apply.sh
#
# GA hardening (two or more reviewers, prevent_self_review=true):
#   .github/rulesets/apply.sh --ga <reviewer-login> <reviewer-login> [...]
set -euo pipefail

repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
here="$(cd "$(dirname "$0")" && pwd)"
ga=false
reviewers="[]"

if [ "${1:-}" = "--ga" ]; then
  shift
  if [ "$#" -lt 2 ]; then
    echo "usage: apply.sh [--ga <reviewer-login> <reviewer-login> [...]]" >&2
    exit 2
  fi
  ga=true
  reviewers="$(for login in "$@"; do gh api "users/${login}" --jq '{type: "User", id: .id}'; done | jq -s -c .)"
elif [ "$#" -gt 0 ]; then
  echo "usage: apply.sh [--ga <reviewer-login> <reviewer-login> [...]]" >&2
  exit 2
fi

for file in "${here}"/*.json; do
  name="$(jq -r .name "${file}")"
  id="$(gh api "repos/${repo}/rulesets" --jq ".[] | select(.name == \"${name}\") | .id")"
  if [ -z "${id}" ]; then
    gh api --method POST "repos/${repo}/rulesets" --input "${file}" --jq '"created ruleset \(.name)"'
  else
    gh api --method PUT "repos/${repo}/rulesets/${id}" --input "${file}" --jq '"updated ruleset \(.name)"'
  fi
done

if [ "${ga}" = true ]; then
  jq -n --argjson reviewers "${reviewers}" '{
    reviewers: $reviewers,
    prevent_self_review: true,
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true }
  }' | gh api --method PUT "repos/${repo}/environments/npm" --input - --jq '"configured environment \(.name) (GA)"'
else
  jq -n '{
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true }
  }' | gh api --method PUT "repos/${repo}/environments/npm" --input - --jq '"configured environment \(.name) (dev-stage)"'
fi

policies="$(gh api --paginate "repos/${repo}/environments/npm/deployment-branch-policies" \
  --jq '.branch_policies[] | "\(.id) \(.type) \(.name)"')"
found=false
while read -r id kind policy; do
  if [ -z "${id}" ]; then
    continue
  fi
  if [ "${kind}" = "tag" ] && [ "${policy}" = 'v*.*.*' ]; then
    found=true
  else
    gh api --method DELETE \
      "repos/${repo}/environments/npm/deployment-branch-policies/${id}" --silent
    echo "removed ${kind} policy ${policy} from environment npm"
  fi
done <<<"${policies}"
if [ "${found}" = false ]; then
  gh api --method POST "repos/${repo}/environments/npm/deployment-branch-policies" \
    -f name='v*.*.*' -f type='tag' --silent
fi

gh api --method PATCH "repos/${repo}" -F delete_branch_on_merge=true --silent
echo "done"
