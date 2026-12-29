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
#
# Continue unchecked only when no floor is recorded and the database cannot be
# read: that is the unready database a full-reconcile is meant to repair (the
# self-healing T2 contract). A floor ConfigMap that cannot be read or parsed,
# or a recorded floor that is malformed, refuses. Reading that ConfigMap does
# not need a ready database, so a fresh profile (no ConfigMap) and a repairable
# unready database still proceed. A failed kubectl read of the ConfigMap is
# not that repair path: the apply or reset that follows needs the same API.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
CONTEXT=""
OVERLAY=""
IMAGE_SOURCE=""
LABEL_SOURCE=""
BEFORE=apply
while [ "$#" -gt 0 ]; do
  case "$1" in
    --context) CONTEXT="${2:?--context requires a value}" ;;
    --overlay) OVERLAY="${2:?--overlay requires a path}" ;;
    --image-source) IMAGE_SOURCE="${2:?--image-source requires local or ghcr}" ;;
    --label-source) LABEL_SOURCE="${2:?--label-source requires registry or docker}" ;;
    --before) BEFORE="${2:?--before requires apply or database-reset}" ;;
    *)
      printf '[release-floor] ERROR: unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift 2
done
# Local builds exist only in the profile's daemon, ghcr images in the registry.
# --label-source, then CONTROL_API_IMAGE_LABEL_SOURCE, override that mapping so
# a caller that already chose where labels live can keep the same source.
if [ -z "$LABEL_SOURCE" ]; then
  LABEL_SOURCE="${CONTROL_API_IMAGE_LABEL_SOURCE:-}"
fi
if [ -n "$LABEL_SOURCE" ]; then
  case "$LABEL_SOURCE" in
    docker | registry) label_source="$LABEL_SOURCE" ;;
    *)
      printf "[release-floor] ERROR: label source must be registry or docker, got '%s'\n" \
        "$LABEL_SOURCE" >&2
      exit 2
      ;;
  esac
else
  case "$IMAGE_SOURCE" in
    local) label_source=docker ;;
    ghcr) label_source=registry ;;
    *)
      printf "[release-floor] ERROR: --image-source must be local or ghcr, got '%s'\n" \
        "$IMAGE_SOURCE" >&2
      exit 2
      ;;
  esac
fi

refuse() {
  printf '[release-floor] ERROR: refusing to continue with %s: %s\n' "$OVERLAY" "$1" >&2
  exit 3
}

# target_unreadable with no recorded floor: the database could not be read.
# That must not block an apply: it is what repairs an unready database (the
# self-healing T2 contract, CLAUDE.md and docs/testing/minikube-t2-runbook.md).
# The next control-api migration run checks again and still refuses there.
continue_unchecked() {
  printf '[release-floor] WARNING: target_unreadable: the release floor was NOT checked; continuing so the profile can be repaired. The next control-api migration checks it again.\n' >&2
  exit 0
}

# Prints none, recorded, or unreadable. A missing ConfigMap, or one without
# requiredCapabilities, is none. A failed read, JSON that does not parse, or a
# malformed requiredCapabilities value is unreadable.
inspect_floor() {
  local floor parsed
  if ! floor="$(kubectl --context="$CONTEXT" get configmap control-api-release-floor \
    -n control-plane -o json --ignore-not-found)"; then
    printf 'unreadable\n'
    return 0
  fi
  if [ -z "$floor" ]; then
    printf 'none\n'
    return 0
  fi
  if ! parsed="$(printf '%s' "$floor" | ruby -rjson -e '
    data = JSON.parse(STDIN.read).fetch("data", nil) || {}
    unless data.key?("requiredCapabilities")
      puts "none"
      exit 0
    end
    entries = data["requiredCapabilities"].to_s.split(",").map(&:strip)
    abort("malformed requiredCapabilities") if entries.empty? ||
      !entries.all? { |entry| entry.match?(/\A[a-z0-9-]+:[a-z0-9-]+\z/) }
    puts "recorded"
  ')"; then
    printf 'unreadable\n'
    return 0
  fi
  printf '%s\n' "$parsed"
}

case "$BEFORE" in
  apply | database-reset) ;;
  *)
    printf "[release-floor] ERROR: --before must be apply or database-reset, got '%s'\n" "$BEFORE" >&2
    exit 2
    ;;
esac

floor_state="$(inspect_floor)"
if [ "$floor_state" = unreadable ]; then
  refuse target_unreadable
fi

if [ "$BEFORE" = database-reset ] && [ "$floor_state" = none ]; then
  printf '[release-floor] no release floor is recorded; the reset removes the schema the check protects.\n' >&2
  exit 0
fi

status=0
reason="$(CONTEXT="$CONTEXT" ALLOWED_CONTEXTS="$CONTEXT" \
  CONTROL_API_IMAGE_LABEL_SOURCE="$label_source" \
  CONTROL_API_FLOOR_DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-30}" \
  bash "$ROOT/deploy/scripts/run-control-api-db-migration.sh" \
  --check-release-floor --overlay "$OVERLAY")" || status=$?

if [ "$status" = 3 ] && [ "$reason" = target_unreadable ]; then
  # The floor was readable above. target_unreadable now means no floor is
  # recorded and the database cannot be read. Before a reset that path already
  # returned; a recorded floor is judged without the database.
  if [ "$BEFORE" = apply ] && [ "$floor_state" = none ]; then
    continue_unchecked
  fi
  refuse target_unreadable
fi
if [ "$status" != 0 ]; then
  printf '[release-floor] ERROR: refusing to continue with %s: %s\n' "$OVERLAY" "${reason:-the check failed}" >&2
  exit "$status"
fi
printf '[release-floor] %s\n' "$reason" >&2
