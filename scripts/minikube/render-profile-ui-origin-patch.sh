#!/usr/bin/env bash
# Writes (ensure) or verifies (check) the minikube overlay's generated
# patches/profile-ui-origin.yaml for one Minikube profile.
#
# The patch carries the profile's Profile UI origin into the render: the
# control-api-config key every in-cluster link producer reads, the
# channel-reader config key, and a pod-template annotation on control-api,
# host-context-controller and workflow-recipes so the apply itself rolls them
# when the origin changes. A branch profile gets the origin recorded in its
# ports.env; any other profile gets the shared port 3001 origin. The rules that
# decide which are in scripts/minikube/lib/profile-ui-origin.sh, shared with
# scripts/minikube/sync-external-rest-api-cors-origin.sh so the two writers of
# this origin cannot disagree.
#
#   ensure  rewrite the patch unconditionally (a file left by another profile or
#           an older origin is replaced), then check it.
#   check   fail if the patch is missing, names another profile, or carries
#           another origin. Writes nothing. A diagnostic before an apply, not a
#           lock: two deploys from one checkout to two profiles can still race.
#
# --overlay-dir is required, never derived from this script's location: the
# branch-profile harness runs a copy of scripts/minikube from its profile cache
# (scripts/minikube-profiles/branch-profile.sh), and the overlay to render may
# be a copy too (MINIKUBE_IMAGE_TAG). The template, by contrast, always comes
# from the deploy/ tree next to this script, because an older deploy/ copy
# (an upgrade lane installing a previous release) does not carry one.
#
# An overlay whose kustomization does not list patches/profile-ui-origin.yaml
# predates this patch; both modes say so and exit 0 without writing.
#
# Usage:
#   render-profile-ui-origin-patch.sh <ensure|check> --context <profile> --overlay-dir <dir>
#                                     [--ports-env <path>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GENERATOR_REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TEMPLATE="${GENERATOR_REPO_ROOT}/deploy/overlays/minikube/patches/profile-ui-origin.yaml.template"
PATCH_RELATIVE="patches/profile-ui-origin.yaml"
# The origin every non-branch minikube profile serves Profile UI on, and the
# value deploy/base/control-plane/configmaps.yaml ships for control-api.
SHARED_PROFILE_UI_HOST="127.0.0.1"
SHARED_PROFILE_UI_PORT="3001"

# shellcheck source=scripts/minikube/lib/profile-ui-origin.sh
source "${SCRIPT_DIR}/lib/profile-ui-origin.sh"

log() {
  printf '[profile-ui-origin-patch] %s\n' "$*"
}

die() {
  log "ERROR: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: scripts/minikube/render-profile-ui-origin-patch.sh <ensure|check> --context <profile> --overlay-dir <dir> [--ports-env <path>]

  ensure   write <dir>/patches/profile-ui-origin.yaml for the profile, then check it
  check    verify the file names the profile and carries its Profile UI origin

The origin comes from the branch profile ports.env (--ports-env,
CLERUM_PROFILE_PORTS_ENV, or the profile cache); a profile without one gets the
shared port 3001 origin.
EOF
}

MODE="${1:-}"
case "${MODE}" in
  ensure | check) shift ;;
  -h | --help) usage; exit 0 ;;
  *) usage >&2; die "first argument must be ensure or check" ;;
esac

PROFILE=""
OVERLAY_DIR=""
PORTS_ENV=""
PORTS_ENV_EXPLICIT=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --context) PROFILE="${2:-}"; shift 2 ;;
    --context=*) PROFILE="${1#--context=}"; shift ;;
    --overlay-dir) OVERLAY_DIR="${2:-}"; shift 2 ;;
    --overlay-dir=*) OVERLAY_DIR="${1#--overlay-dir=}"; shift ;;
    --ports-env) PORTS_ENV="${2:-}"; PORTS_ENV_EXPLICIT=true; shift 2 ;;
    --ports-env=*) PORTS_ENV="${1#--ports-env=}"; PORTS_ENV_EXPLICIT=true; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -n "${PROFILE}" ]] || die "--context is required"
[[ -n "${OVERLAY_DIR}" ]] || die "--overlay-dir is required"
[[ -f "${OVERLAY_DIR}/kustomization.yaml" ]] || die "no kustomization.yaml in --overlay-dir ${OVERLAY_DIR}"

if ! profile_ui_origin_overlay_lists_patch "${OVERLAY_DIR}"; then
  log "${OVERLAY_DIR}/kustomization.yaml does not use ${PATCH_RELATIVE} (an overlay older than this patch); nothing to ${MODE}"
  exit 0
fi

# The profile is written into the patch header; refuse anything that could do
# more than name it.
[[ "${PROFILE}" =~ ^[A-Za-z0-9._-]+$ ]] ||
  die "refusing profile name '${PROFILE}': only letters, digits, '.', '_' and '-' are allowed"

if ! resolve_profile_ui_origin "${PROFILE}" "${PORTS_ENV}" "${PORTS_ENV_EXPLICIT}"; then
  die "${PROFILE_UI_ORIGIN_ERROR}"
fi
if [[ "${PROFILE_UI_ORIGIN_BRANCH}" == "true" ]]; then
  ORIGIN="${PROFILE_UI_ORIGIN}"
else
  ORIGIN="http://${SHARED_PROFILE_UI_HOST}:${SHARED_PROFILE_UI_PORT}"
fi
# Already true for a branch origin (the resolver validated it); repeated so the
# shared fallback passes the same gate before it reaches the YAML.
validate_origin 'Profile UI origin' "${ORIGIN}" || exit 1

PATCH_FILE="${OVERLAY_DIR}/${PATCH_RELATIVE}"

render_expected() {
  local content
  [[ -f "${TEMPLATE}" ]] || die "missing template ${TEMPLATE}"
  content="$(cat "${TEMPLATE}")"
  # Both values passed the character gates above, so neither can carry a
  # pattern metacharacter of this substitution.
  content="${content//__PROFILE__/${PROFILE}}"
  content="${content//__PROFILE_UI_ORIGIN__/${ORIGIN}}"
  printf '%s\n' "${content}"
}

header_value() {
  local key="$1"
  awk -v key="# ${key}: " 'index($0, key) == 1 { print substr($0, length(key) + 1); exit }' "${PATCH_FILE}"
}

check_patch() {
  local header_profile header_origin expected
  [[ -f "${PATCH_FILE}" ]] ||
    die "${PATCH_FILE} is missing; generate it with: scripts/minikube/render-profile-ui-origin-patch.sh ensure --context ${PROFILE} --overlay-dir ${OVERLAY_DIR}"
  header_profile="$(header_value profile)"
  [[ "${header_profile}" == "${PROFILE}" ]] ||
    die "${PATCH_FILE} was generated for profile '${header_profile:-<none>}', not ${PROFILE}; rerun ensure (or the deploy target) for ${PROFILE}"
  header_origin="$(header_value origin)"
  [[ "${header_origin}" == "${ORIGIN}" ]] ||
    die "${PATCH_FILE} carries Profile UI origin '${header_origin:-<none>}', but ${PROFILE} serves ${ORIGIN}; rerun ensure (or the deploy target)"
  expected="$(render_expected)"
  [[ "$(cat "${PATCH_FILE}"; printf x)" == "${expected}"$'\n'x ]] ||
    die "${PATCH_FILE} differs from the template rendered for ${PROFILE} (${ORIGIN}); rerun ensure"
  log "${PATCH_FILE} carries ${ORIGIN} for ${PROFILE}"
}

if [[ "${MODE}" == "ensure" ]]; then
  [[ -d "${OVERLAY_DIR}/patches" ]] || die "missing ${OVERLAY_DIR}/patches"
  expected="$(render_expected)"
  # The temporary file sits next to the target so the rename is atomic, and
  # matches the profile-ui-origin.yaml* ignore rule so an interrupted run never
  # shows up as an untracked file.
  tmp="$(mktemp "${PATCH_FILE}.tmp.XXXXXX")"
  trap 'rm -f -- "${tmp}"' EXIT
  printf '%s\n' "${expected}" >"${tmp}"
  chmod 0644 "${tmp}"
  mv -f -- "${tmp}" "${PATCH_FILE}"
  trap - EXIT
  log "wrote ${PATCH_FILE} for ${PROFILE} (${ORIGIN})"
fi

check_patch
