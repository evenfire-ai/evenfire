#!/usr/bin/env bash
# Runs a CI install command that downloads from the runner's Ubuntu apt mirror, and runs it again
# when it fails. The mirror sometimes refuses connections for a few minutes: apt then exits 100
# with "Unable to fetch some archives", and `playwright install --with-deps` fails the same way
# (it runs apt-get update and apt-get install itself). Same-commit reruns of those failures went
# green, so the command gets up to 3 attempts, APT_RETRY_PAUSE_SECONDS apart. Every failure is
# retried: a real error fails all 3 attempts and the step still fails with the command's own exit
# status. A hang is bounded by the step's or job's timeout-minutes, not here.
#
# Usage: retry-package-install.sh <command> [args...]
# scripts/tests/test-retry-package-install.sh pins this script and every workflow step that
# installs from the mirror through it.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi
attempts=3
pause="${APT_RETRY_PAUSE_SECONDS:-20}"

attempt=1
while :; do
  status=0
  "$@" || status=$?
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    echo "::error::The install failed $attempts times (last exit status $status): $*"
    exit "$status"
  fi
  echo "::warning::The install failed with exit status $status (attempt $attempt of $attempts); retrying in $pause s: $*"
  sleep "$pause"
  attempt=$((attempt + 1))
done
