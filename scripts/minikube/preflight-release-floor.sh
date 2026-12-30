#!/usr/bin/env bash
# The release-floor check that runs before a minikube profile is changed: before
# full-setup.sh pulls published images, so that a refused release does not
# replace those the profile has; before a full overlay apply, so that an older
# release never reaches the cluster; and before a database reset, so that a
# refused release leaves the data intact.
# Used by full-setup.sh, make minikube-deploy-all and make minikube-db-reset.
#
# --before apply (default): the guard judges the recorded floor, or the database
# when none is recorded. It continues unchecked when the cluster does not show
# the floor, or when none is recorded and the database cannot be read.
# --before database-reset: only a recorded floor counts, because the reset
# removes the schema the guard would otherwise look at. A setup that will reset
# the database uses it before its pull as well. It never continues unchecked: a
# floor that cannot be read or used stops it before the wipe.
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
# pre-gate-sync.sh puts its own builds into the daemon under the ghcr refs, and
# sets CONTROL_API_IMAGE_LABEL_SOURCE=docker so that those are judged.
case "$IMAGE_SOURCE" in
  local) label_source=docker ;;
  ghcr) label_source="${CONTROL_API_IMAGE_LABEL_SOURCE:-registry}" ;;
  *)
    printf "[release-floor] ERROR: --image-source must be local or ghcr, got '%s'\n" \
      "$IMAGE_SOURCE" >&2
    exit 2
    ;;
esac

case "$BEFORE" in
  apply) step='the apply' ;;
  database-reset) step='the database reset' ;;
  *)
    printf "[release-floor] ERROR: --before must be apply or database-reset, got '%s'\n" "$BEFORE" >&2
    exit 2
    ;;
esac

# Prints none (no ConfigMap, or one without requiredCapabilities) | recorded |
# unreadable (kubectl failed) | unparsable. The guard judges the value itself.
floor_record() {
  local floor status=0
  if ! floor="$(kubectl --context="$CONTEXT" get configmap control-api-release-floor \
    -n control-plane -o json --ignore-not-found)"; then
    echo unreadable
    return 0
  fi
  if [ -z "$floor" ]; then
    echo none
    return 0
  fi
  printf '%s' "$floor" | ruby -rjson -e '
    data = JSON.parse($stdin.read)["data"] || {}
    exit(data.key?("requiredCapabilities") ? 0 : 10)
  ' || status=$?
  case "$status" in
    0) echo recorded ;;
    10) echo none ;;
    *) echo unparsable ;;
  esac
}

# stop_unusable <record>: the way out is the one of docs/deploy/minikube.md.
stop_unusable() {
  local problem
  case "$1" in
    unreadable) problem='ConfigMap control-plane/control-api-release-floor could not be read' ;;
    unparsable) problem='ConfigMap control-plane/control-api-release-floor could not be parsed' ;;
    *) problem='requiredCapabilities in ConfigMap control-plane/control-api-release-floor could not be read or used' ;;
  esac
  {
    printf '[release-floor] ERROR: %s; the error above says why. Stopping before %s.\n' "$problem" "$step"
    printf '[release-floor] If the cluster did not answer, bring it back and run this again. If the record is damaged, delete it and run this again:\n'
    printf '[release-floor]   kubectl --context=%s -n control-plane delete configmap control-api-release-floor\n' "$CONTEXT"
  } >&2
  exit 3
}

if [ "$BEFORE" = database-reset ]; then
  record="$(floor_record)"
  case "$record" in
    recorded) ;;
    none)
      printf '[release-floor] no release floor is recorded; the reset removes the schema the check protects.\n' >&2
      exit 0
      ;;
    *) stop_unusable "$record" ;;
  esac
fi

status=0
reason="$(CONTEXT="$CONTEXT" ALLOWED_CONTEXTS="$CONTEXT" \
  CONTROL_API_IMAGE_LABEL_SOURCE="$label_source" \
  CONTROL_API_FLOOR_DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-30}" \
  bash "$ROOT/deploy/scripts/run-control-api-db-migration.sh" \
  --check-release-floor --overlay "$OVERLAY")" || status=$?

# The guard gives target_unreadable for a floor it cannot read or use, and for a
# database it cannot read when no floor is recorded. Only an unready cluster or
# database may be left unchecked, and only before an apply: that apply is what
# repairs it (the self-healing T2 contract, CLAUDE.md and
# docs/testing/minikube-t2-runbook.md). The next control-api migration run checks
# again and still refuses there. A damaged floor is not repaired by an apply.
if [ "$status" = 3 ] && [ "$reason" = target_unreadable ]; then
  record="$(floor_record)"
  case "$BEFORE:$record" in
    apply:none | apply:unreadable)
      printf '[release-floor] WARNING: target_unreadable: the release floor was NOT checked; continuing so the profile can be repaired. The next control-api migration checks it again.\n' >&2
      exit 0
      ;;
    *) stop_unusable "$record" ;;
  esac
fi
if [ "$status" != 0 ]; then
  printf '[release-floor] ERROR: refusing to continue with %s: %s\n' "$OVERLAY" "${reason:-the check failed}" >&2
  exit "$status"
fi
printf '[release-floor] %s\n' "$reason" >&2
