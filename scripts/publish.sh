#!/usr/bin/env bash
# Commit whatever the collector changed and push it. Used by the GitHub workflow.
#
# If another collector pushed newer data in the meantime, this run's data is dropped
# instead of merged: the next check compares against the newer state and misses nothing.
set -euo pipefail
cd "$(dirname "$0")/.."
branch="${1:-main}"

git add -A data docs
if git diff --cached --quiet; then
  echo "Nothing to publish."
  exit 0
fi
git commit -q -m "snapshot: $(date -u '+%Y-%m-%d %H:%M UTC')"

# GitHub can be out of reach for a moment. Keep trying for about two minutes: losing the list
# of what was just posted to Discord would post it again.
for attempt in 1 2 3 4 5 6; do
  if git push -q origin "HEAD:$branch"; then
    echo "Published."
    exit 0
  fi
  [ "$attempt" = 6 ] && break
  sleep $((attempt * attempt * 2))
  git fetch -q origin "$branch" || continue
  if [ "$(git rev-parse HEAD)" = "$(git rev-parse FETCH_HEAD)" ]; then
    echo "Published." # it had arrived after all
    exit 0
  fi
  if ! git diff --quiet "HEAD~1" FETCH_HEAD -- data; then
    echo "Newer data is already published; dropping this run."
    git reset -q --hard FETCH_HEAD
    exit 0
  fi
  git rebase -q FETCH_HEAD || { git rebase --abort; git reset -q --hard FETCH_HEAD; echo "Could not merge; dropping this run."; exit 0; }
done
echo "Could not push after 6 attempts." >&2
exit 1
