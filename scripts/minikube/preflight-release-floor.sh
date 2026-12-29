#!/usr/bin/env bash
# The release-floor check that runs before a minikube profile is changed: before
# a full overlay apply, so that an older release never reaches the cluster, and
# before a database reset, so that a refused release leaves the data intact.
# Used by full-setup.sh, make minikube-deploy-all and make minikube-db-reset.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
CONTEXT=""
OVERLAY=""
IMAGE_SOURCE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --context) CONTEXT="${2:?--context requires a value}" ;;
    --overlay) OVERLAY="${2:?--overlay requires a path}" ;;
    --image-source) IMAGE_SOURCE="${2:?--image-source requires local or ghcr}" ;;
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

status=0
reason="$(CONTEXT="$CONTEXT" ALLOWED_CONTEXTS="$CONTEXT" \
  CONTROL_API_IMAGE_LABEL_SOURCE="$label_source" \
  CONTROL_API_FLOOR_DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-30}" \
  bash "$ROOT/deploy/scripts/run-control-api-db-migration.sh" \
  --check-release-floor --overlay "$OVERLAY")" || status=$?

# An unready database must not block these steps: they are what repairs one (the
# self-healing T2 contract, CLAUDE.md and docs/testing/minikube-t2-runbook.md).
# The next control-api migration run checks again and still refuses there.
if [ "$status" = 3 ] && [ "$reason" = target_unreadable ]; then
  printf '[release-floor] WARNING: target_unreadable: the release floor was NOT checked; continuing so the profile can be repaired. The next control-api migration checks it again.\n' >&2
  exit 0
fi
if [ "$status" != 0 ]; then
  printf '[release-floor] ERROR: refusing to continue with %s: %s\n' "$OVERLAY" "${reason:-the check failed}" >&2
  exit "$status"
fi
printf '[release-floor] %s\n' "$reason" >&2
