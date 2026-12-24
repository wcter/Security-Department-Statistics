#!/usr/bin/env bash
# One check, start to finish. Run by the systemd timer that install.sh sets up.
set -euo pipefail
cd "$(dirname "$0")/.."

# Never overlap with a slow previous run.
exec 9>.git/collect.lock
flock -n 9 || { echo "Previous check is still running."; exit 0; }

# Start from what is published, so a dropped or interrupted run heals itself.
git fetch -q --depth 1 origin main
git reset -q --hard FETCH_HEAD

RGS_SOURCE=self-hosted node scripts/collect.mjs
node scripts/build.mjs
scripts/publish.sh main
