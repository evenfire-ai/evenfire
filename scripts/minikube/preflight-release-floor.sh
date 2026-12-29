#!/usr/bin/env bash
# The release-floor check that runs before a minikube profile is changed: before
# a full overlay apply, so that an older release never reaches the cluster, and
# before a database reset, so that a refused release leaves the data intact.
# Used by full-setup.sh, make minikube-deploy-all and make minikube-db-reset.
#
# --before apply (default): the guard judges the recorded floor, or the database
# when none is recorded.
# --before database-reset: only a recorded floor counts, because the reset
# removes the schema the guard would otherwise look at.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
CONTEXT=""
OVERLAY=""
IMAGE_SOURCE=""
BEFORE=apply
while [ "$#" -gt 0 ]; do
  case "$1" in
    --context) CONTEXT="${2:?--context requires a value}" ;;
    --overlay) OVERLAY="${2:?--overlay requires a path}" ;;
    --image-source) IMAGE_SOURCE="${2:?--image-source requires local or ghcr}" ;;
    --before) BEFORE="${2:?--before requires apply or database-reset}" ;;
    *)
      printf '[release-floor] ERROR: unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift 2
done
# Local builds exist only in the profile's daemon, ghcr images in the registry.
case "$IMAGE_SOURCE" in
  local) label_source=docker ;;
  ghcr) label_source=registry ;;
  *)
    printf "[release-floor] ERROR: --image-source must be local or ghcr, got '%s'\n" \
      "$IMAGE_SOURCE" >&2
    exit 2
    ;;
esac

# target_unreadable: the floor could not be read, or none is recorded and the
# database could not be read either. That must not block these steps: they are
# what repairs an unready database or cluster (the self-healing T2 contract,
# CLAUDE.md and docs/testing/minikube-t2-runbook.md). The next control-api
# migration run checks again and still refuses there.
continue_unchecked() {
  printf '[release-floor] WARNING: target_unreadable: the release floor was NOT checked; continuing so the profile can be repaired. The next control-api migration checks it again.\n' >&2
  exit 0
}

case "$BEFORE" in
  apply) ;;
  database-reset)
    floor="$(kubectl --context="$CONTEXT" get configmap control-api-release-floor \
      -n control-plane -o json --ignore-not-found)" || continue_unchecked
    recorded=10
    if [ -n "$floor" ]; then
      recorded=0
      printf '%s' "$floor" | ruby -rjson -e '
        data = JSON.parse($stdin.read)["data"] || {}
        exit(data.key?("requiredCapabilities") ? 0 : 10)
      ' 2>/dev/null || recorded=$?
    fi
    case "$recorded" in
      0) ;;
      10)
        printf '[release-floor] no release floor is recorded; the reset removes the schema the check protects.\n' >&2
        exit 0
        ;;
      *) continue_unchecked ;;
    esac
    ;;
  *)
    printf "[release-floor] ERROR: --before must be apply or database-reset, got '%s'\n" "$BEFORE" >&2
    exit 2
    ;;
esac

status=0
reason="$(CONTEXT="$CONTEXT" ALLOWED_CONTEXTS="$CONTEXT" \
  CONTROL_API_IMAGE_LABEL_SOURCE="$label_source" \
  CONTROL_API_FLOOR_DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-30}" \
  bash "$ROOT/deploy/scripts/run-control-api-db-migration.sh" \
  --check-release-floor --overlay "$OVERLAY")" || status=$?

if [ "$status" = 3 ] && [ "$reason" = target_unreadable ]; then
  continue_unchecked
fi
if [ "$status" != 0 ]; then
  printf '[release-floor] ERROR: refusing to continue with %s: %s\n' "$OVERLAY" "${reason:-the check failed}" >&2
  exit "$status"
fi
printf '[release-floor] %s\n' "$reason" >&2
