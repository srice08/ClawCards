#!/usr/bin/env bash
# CI on this machine: run scripts/check.sh on one commit, checked out clean,
# and optionally report it on GitHub as the commit status "ci/local".
# GitHub Actions minutes aren't used (the workflow is manual-only); commit
# statuses are plain API calls.
#
#   bash scripts/ci-local.sh                 # check HEAD
#   bash scripts/ci-local.sh <commit>        # check another commit
#   bash scripts/ci-local.sh --post [commit] # ...and post the status (the
#                                            # commit must be pushed first)
#
# The commit is checked out into a throwaway worktree with its own npm ci, so
# uncommitted edits and stale node_modules can't affect the result. app sync
# runs against $CLAWCARDS_IOS, or a ClawCards-iOS folder next to this repo.
set -uo pipefail
cd "$(dirname "$0")/.."
repo=$(git rev-parse --show-toplevel)
# The main checkout, when this runs from a worktree: where siblings live.
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")

post=0
[ "${1:-}" = "--post" ] && { post=1; shift; }
ref=${1:-HEAD}
sha=$(git rev-parse --verify --quiet "$ref^{commit}") || { echo "ci-local: no commit $ref" >&2; exit 2; }

if [ "$post" = 1 ]; then
  slug=$(gh repo view --json nameWithOwner --jq .nameWithOwner) || { echo "ci-local: gh can't see this repo" >&2; exit 2; }
  if ! gh api "repos/$slug/commits/$sha" --silent 2>/dev/null; then
    echo "ci-local: $(git rev-parse --short "$sha") isn't on GitHub; push it before --post" >&2
    exit 2
  fi
fi

if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
  echo "note: uncommitted changes here aren't part of this run; it checks the commit"
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/clawcards-ci.XXXXXX")
# git removes the checkout; only the two logs are left, so no recursive delete.
trap 'git worktree remove --force "$tmp/tree" >/dev/null 2>&1; rm -f "$tmp/npm.log" "$tmp/check.log"; rmdir "$tmp" 2>/dev/null' EXIT
git worktree add -q --detach "$tmp/tree" "$sha" || exit 2

echo "ci/local: $(git log -1 --format='%h %s' "$sha")"
if [ -f "$tmp/tree/package-lock.json" ]; then
  if ! (cd "$tmp/tree" && npm ci --no-audit --no-fund --silent) >"$tmp/npm.log" 2>&1; then
    echo "FAIL  npm ci"; tail -15 "$tmp/npm.log" | sed 's/^/      /'
    summary="npm ci failed"; code=1
  fi
fi
if [ -z "${code:-}" ]; then
  if [ ! -f "$tmp/tree/scripts/check.sh" ]; then
    summary="no scripts/check.sh in this commit"; code=1; echo "FAIL  $summary"
  else
    ios=${CLAWCARDS_IOS:-$main/../ClawCards-iOS}
    (cd "$tmp/tree" && CLAWCARDS_IOS="$ios" bash scripts/check.sh) | tee "$tmp/check.log"
    code=${PIPESTATUS[0]}
    summary=$(grep '^SUMMARY: ' "$tmp/check.log" | tail -1 | sed 's/^SUMMARY: //')
    # No summary means check.sh never finished: that isn't a pass.
    [ -n "$summary" ] || { summary="check.sh printed no SUMMARY"; code=1; }
  fi
fi

if [ "$post" = 1 ]; then
  state=success; [ "$code" = 0 ] || state=failure
  if gh api -X POST "repos/$slug/statuses/$sha" -f state="$state" -f context="ci/local" \
      -f description="$(printf '%s' "$summary" | cut -c1-140)" --silent; then
    echo "posted ci/local = $state on $slug@$(git rev-parse --short "$sha")"
  else
    echo "ci-local: couldn't post the status" >&2; code=1
  fi
fi
[ "$code" = 0 ] && echo "ci/local: pass ($summary)" || echo "ci/local: FAIL ($summary)"
exit "$code"
