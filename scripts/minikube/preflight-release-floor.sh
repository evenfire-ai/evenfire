#!/usr/bin/env bash
# The release-floor check that runs before a minikube profile is changed: before
# the CRDs, the pull of published images and a full overlay apply, so that an
# older release never reaches the cluster or replaces the images that the profile
# has; and before a database reset, so that a refused release leaves the data
# intact.
# Used by full-setup.sh, pre-gate-sync.sh, make minikube-deploy-all, make
# minikube-db-reset and, for control-api, make minikube-deploy-service.
#
# --before apply (default): the guard judges the recorded floor and, unless that
# names the new schema of control-api, the database. It continues unchecked when
# the cluster does not show the floor, or when none is recorded and the database
# cannot be read.
# --before database-reset: without a recorded floor nothing is checked, because the
# reset removes the schema the guard would look at. A setup that will reset the
# database uses it before its first change as well. With a recorded floor it never
# continues unchecked: one that cannot be read or used stops it before the wipe.
# --before migration: like apply, but it never continues unchecked. The caller has
# stopped the services already and starts them again only when this passes.
# --before restart: the same, for control-api alone. Its restart repairs nothing.
#
# --image-source unbuilt: for a check before a build. The tag still names the
# previous build, so no image is read, and only the deploy tooling of this
# checkout is judged. The caller has to check again after the build.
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
    --image-source) IMAGE_SOURCE="${2:?--image-source requires local, ghcr or unbuilt}" ;;
    --before) BEFORE="${2:?--before requires apply, migration, restart or database-reset}" ;;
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
  unbuilt) label_source=registry ;;
  *)
    printf "[release-floor] ERROR: --image-source must be local, ghcr or unbuilt, got '%s'\n" \
      "$IMAGE_SOURCE" >&2
    exit 2
    ;;
esac

case "$BEFORE" in
  apply) step='the apply' ;;
  migration) step='the migration' ;;
  restart) step='the restart' ;;
  database-reset) step='the database reset' ;;
  *)
    printf "[release-floor] ERROR: --before must be apply, migration, restart or database-reset, got '%s'\n" "$BEFORE" >&2
    exit 2
    ;;
esac

# Prints none (no ConfigMap, or one without requiredCapabilities) | recorded |
# malformed (a value that the guard cannot use) | unreadable (kubectl failed) |
# unparsable. The guard judges what a recorded floor asks for.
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
    exit 10 unless data.key?("requiredCapabilities")
    entries = data["requiredCapabilities"].to_s.split(",").map(&:strip)
    exit 11 if entries.empty? || !entries.all? { |entry| entry.match?(/\A[a-z0-9-]+:[a-z0-9-]+\z/) }
  ' || status=$?
  case "$status" in
    0) echo recorded ;;
    10) echo none ;;
    11) echo malformed ;;
    *) echo unparsable ;;
  esac
}

# stop_unusable <record>: the way out is the one of docs/deploy/minikube.md. Only a
# floor that may be damaged is offered for deletion.
stop_unusable() {
  local problem
  if [ "$1" = recorded ]; then
    {
      printf '[release-floor] ERROR: the release floor is recorded and in order, but the check could not read the control database, or not the floor at its first try; the error above says which. Stopping before %s.\n' "$step"
      printf '[release-floor] Bring back what that error names and run this again. Keep ConfigMap control-plane/control-api-release-floor: what it records is still needed.\n'
    } >&2
    exit 3
  fi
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
    recorded | malformed) ;; # the guard refuses a malformed one
    none)
      printf '[release-floor] no release floor is recorded; the reset removes the schema the check protects.\n' >&2
      exit 0
      ;;
    *) stop_unusable "$record" ;;
  esac
fi

# The label that the shim gives to an image that is not built yet: every name the
# guard may look for. That is what the recorded floor names and the capability of
# the schema. A floor that cannot be read or used is reported by the guard before it
# reads a label.
unbuilt_label() {
  { kubectl --context="$CONTEXT" get configmap control-api-release-floor \
    -n control-plane -o json --ignore-not-found || true; } | ruby -rjson -e '
    floor = begin
      JSON.parse($stdin.read).dig("data", "requiredCapabilities").to_s
    rescue JSON::ParserError
      ""
    end
    puts (["identity-foundation"] + floor.split(",").map { |entry| entry.strip.split(":").last.to_s }).uniq.join(",")
  '
}

if [ "$IMAGE_SOURCE" = unbuilt ]; then
  UNBUILT_IMAGE_CAPABILITIES="$(unbuilt_label)"
  export UNBUILT_IMAGE_CAPABILITIES
  PATH="$ROOT/scripts/minikube/unbuilt-image-shim:$PATH"
fi

status=0
reason="$(CONTEXT="$CONTEXT" ALLOWED_CONTEXTS="$CONTEXT" \
  CONTROL_API_IMAGE_LABEL_SOURCE="$label_source" \
  CONTROL_API_FLOOR_DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-30}" \
  bash "$ROOT/deploy/scripts/run-control-api-db-migration.sh" \
  --check-release-floor --overlay "$OVERLAY")" || status=$?

# The guard gives target_unreadable for a floor it cannot read or use, and for a
# database it cannot read when the floor does not name the new schema. Only an unready cluster or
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
    migration:none | restart:none)
      printf '[release-floor] ERROR: target_unreadable: no release floor is recorded and the control database could not be read, so nobody knows whether this release may run on it. Stopping before %s.\n' "$step" >&2
      exit 3
      ;;
    *) stop_unusable "$record" ;;
  esac
fi
if [ "$status" != 0 ]; then
  printf '[release-floor] ERROR: refusing to continue with %s: %s\n' "$OVERLAY" "${reason:-the check failed}" >&2
  exit "$status"
fi
if [ "$IMAGE_SOURCE" = unbuilt ]; then
  reason="$reason (only the deploy tooling was checked; the images are not built yet)"
fi
printf '[release-floor] %s\n' "$reason" >&2
