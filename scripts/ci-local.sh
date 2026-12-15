#!/usr/bin/env bash
# CI on this machine: run scripts/check.sh on one commit, checked out clean,
# and optionally report it on GitHub as the commit status "ci/local".
# GitHub Actions minutes aren't used (the workflow is manual-only); commit
# statuses are plain API calls.
#
#   bash scripts/ci-local.sh --post [commit]      # check a pushed commit (default
#                                                 # HEAD) and post its status
#   bash scripts/ci-local.sh [commit]             # the same, without posting
#   bash scripts/ci-local.sh --unpushed [commit]  # check your own commit before
#                                                 # pushing it
#
# THE COMMIT'S CODE RUNS HERE, with your files and logins, so only commits on
# this repo's own branches run. Never use --unpushed on someone else's pull
# request: read the diff first, or check it in a container.
#
# The commit is checked out into a throwaway worktree with its own npm ci, so
# uncommitted edits and stale node_modules can't affect the result. app sync
# runs against $CLAWCARDS_IOS, or a ClawCards-iOS folder next to this repo.
set -uo pipefail

die() { echo "ci-local: $*" >&2; exit 2; }

start=$PWD
cd "$(dirname "$0")/.." || exit 2
repo=$(git rev-parse --show-toplevel) || exit 2
# The main checkout, when this runs from a worktree: where siblings live.
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")

post=0 unpushed=0 ref=""
for arg in "$@"; do
  case "$arg" in
    --post) post=1 ;;
    --unpushed) unpushed=1 ;;
    -*) die "unknown option $arg" ;;
    *) [ -z "$ref" ] || die "one commit at a time (got $ref and $arg)"; ref=$arg ;;
  esac
done
[ "$post$unpushed" != 11 ] || die "--post reports on a pushed commit; push first, then run it without --unpushed"
sha=$(git rev-parse --verify --quiet "${ref:-HEAD}^{commit}") || die "no commit ${ref:-HEAD}"
short=$(git rev-parse --short "$sha")

# The app repo: an explicit path must be one, so a typo can't turn into a SKIP.
if [ -n "${CLAWCARDS_IOS:-}" ]; then
  ios=$(cd "$start" && cd "$CLAWCARDS_IOS" 2>/dev/null && pwd) && [ -d "$ios/Shared" ] \
    || die "CLAWCARDS_IOS=$CLAWCARDS_IOS isn't a ClawCards-iOS checkout"
else
  ios=$main/../ClawCards-iOS
fi

if [ "$unpushed" = 0 ]; then
  git fetch -q origin || die "git fetch origin failed"
  # Branches only people with push access can write; refs fetched from pull
  # requests (origin/pr/…, origin/pull/…) don't count.
  on=$(git for-each-ref --contains "$sha" --format='%(refname)' refs/remotes/origin |
    grep -vE '^refs/remotes/origin/(HEAD|pr/|pull/)' | head -1)
  [ -n "$on" ] || die "$short isn't on a branch of origin: push it, or use --unpushed if it's your own code"
  # As CI on a pull request would, judge the branch together with main.
  if ! git merge-base --is-ancestor origin/main "$sha" && ! git merge-base --is-ancestor "$sha" origin/main; then
    die "$short is behind origin/main: rebase, push, then run again"
  fi
fi

# package.json's engines floor; newer versions run but are named in the output.
node_version=$(node --version 2>/dev/null) || die "node not found"
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 16) ? 0 : 1)' \
  || die "needs Node 24.16 or later, found $node_version"
python_version=$(python3 --version 2>/dev/null) || die "python3 not found"

if [ "$post" = 1 ]; then
  slug=$(gh repo view --json nameWithOwner --jq .nameWithOwner) || die "gh can't see this repo"
fi
if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
  echo "note: uncommitted changes here aren't part of this run; it checks the commit"
fi

code=1 summary=""
tmp=$(mktemp -d "${TMPDIR:-/tmp}/clawcards-ci.XXXXXX") || exit 2
# git removes the checkout; only the two logs are left, so no recursive delete.
trap 'git worktree remove --force "$tmp/tree" >/dev/null 2>&1; rm -f "$tmp/npm.log" "$tmp/check.log"; rmdir "$tmp" 2>/dev/null' EXIT
git worktree add -q --detach "$tmp/tree" "$sha" || die "can't check out $short"

echo "ci/local: $(git log -1 --format='%h %s' "$sha")"
echo "with Node $node_version, $python_version"
if ! (cd "$tmp/tree" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error) >"$tmp/npm.log" 2>&1; then
  summary="npm ci failed"
  echo "FAIL  npm ci"; tail -15 "$tmp/npm.log" | sed 's/^/      /'
elif [ ! -f "$tmp/tree/scripts/check.sh" ]; then
  summary="no scripts/check.sh in this commit"; echo "FAIL  $summary"
else
  (cd "$tmp/tree" && CLAWCARDS_IOS="$ios" bash scripts/check.sh) | tee "$tmp/check.log"
  code=${PIPESTATUS[0]}
  summary=$(grep '^SUMMARY: ' "$tmp/check.log" | tail -1 | sed 's/^SUMMARY: //')
  # No summary means check.sh never finished: that isn't a pass.
  [ -n "$summary" ] || { summary="check.sh printed no SUMMARY"; code=1; }
fi

[ "$code" = 0 ] && echo "ci/local: pass ($summary)" || echo "ci/local: FAIL ($summary)"

if [ "$post" = 1 ]; then
  state=success; [ "$code" = 0 ] || state=failure
  if gh api -X POST "repos/$slug/statuses/$sha" -f state="$state" -f context="ci/local" \
      -f description="$(printf '%s' "$summary" | cut -c1-140)" --silent; then
    echo "posted ci/local = $state on $slug@$short"
  else
    echo "ci-local: the checks finished, but the status couldn't be posted (gh's error is above)" >&2
    exit 3
  fi
fi
exit "$code"
