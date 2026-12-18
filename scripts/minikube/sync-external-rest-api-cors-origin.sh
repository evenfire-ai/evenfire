#!/usr/bin/env bash
# Align the profiles/external-rest-api browser origin and the URLs it publishes
# to the desktop with a branch profile's own ports.
#
# The Profile UI origin is also written to
# EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL, which external-rest-api
# publishes as profileUiBaseUrl in GET /api/v1/desktop/environment. The minikube
# overlay sets it to port 3001
# (deploy/overlays/minikube/patches/external-rest-api-profile-ui-base.yaml);
# left there, a branch profile would tell the desktop to open share links on a
# Profile UI that is not the one it serves.
#
# The same response publishes externalRestApiBaseUrl
# (EXTERNAL_REST_API_PUBLIC_BASE_URL) and rpcProxyBaseUrl
# (EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL). deploy/base pins them to the
# default port-forwards 8091 and 8094, but a branch profile forwards
# external-rest-api and rpc-proxy on its own generated ports. The desktop drops
# a discovery answer whose externalRestApiBaseUrl is not the REST it called, and
# refuses a desktop sign-in code whose environment (also publicBaseUrl) is not
# the one it started with, so both are rewritten to the profile's
# EXTERNAL_REST_API_URL and RPC_PROXY_URL. All four values change in one patch
# and one rollout.
#
# The overlay allows two origins (http://localhost:3001 and
# http://127.0.0.1:3001) so the published one is accepted by this same pod. A
# branch profile replaces that list with its single Profile UI origin, which is
# also the origin it publishes, so the published origin stays allowed.
#
# WHY THIS EXISTS
# The base manifest pins EXTERNAL_REST_API_CORS_ORIGIN to the default local
# Profile UI origin, port 3001 (deploy/base/profiles/external-rest-api.yaml),
# while a branch-owned Minikube
# profile serves Profile UI on a generated port (scripts/minikube-profiles/
# branch-profile.sh: PROFILE_UI_URL). external-rest-api's browser mutation
# guard requires the request Origin to be one of the configured origins
# (external-rest-api/src/middleware/browserMutationGuard.ts), and Next's rewrite
# proxy forwards the browser Origin unchanged. Password login and every other
# cookie-bearing POST from the profile UI therefore returned 403 on a branch
# profile (review item C-8, owner decision OD-8).
#
# The guard and the CORS checks stay exactly as they are: this script gives the
# profile-scoped deployment the one origin it actually serves. Production and
# clerum-dev keep using their own manifests and never reach this path.
#
# WHERE IT RUNS
# profiles/external-rest-api is a literal Deployment env, so a plain
# `kubectl apply` of the overlay merges it back to the manifest value. The
# branch-profile harness therefore writes it right after every complete
# overlay apply, with --write-era-only:
#   * Makefile minikube-deploy-all-body       (make minikube-deploy-all, pre-gate-sync)
#   * scripts/minikube/full-setup.sh          (make minikube-setup, branch-profile-setup)
#
# THE OTHER COPIES OF THE PROFILE UI ORIGIN
# control-api-config (CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL, read by
# control-api, HCC and workflow-recipes), clerum-channel-reader-config
# (CLERUM_PROFILE_UI_URL) and the evenfire.ai/profile-ui-origin annotation on
# those three Deployments are NOT written here: they come from the generated
# patches/profile-ui-origin.yaml in the minikube overlay render
# (scripts/minikube/render-profile-ui-origin-patch.sh), so every apply carries
# them. Both writers resolve the origin with scripts/minikube/lib/profile-ui-origin.sh.
# --verify-cluster-origin only READS those copies and fails, with the remedy,
# when the applied render does not carry this branch's origin; it never writes
# or restarts anything in control-plane or channels. The deploy paths run it
# at their end; the standalone target runs it before the external-rest-api
# rewrite. An applied overlay that predates the generated patch (an upgrade lane
# installing an older release) is reported and skipped.
#
# ORIGIN SOURCE
# Every value comes only from the branch profile's own ports.env: PROFILE_UI_URL
# first, then http://127.0.0.1:${PROFILE_UI_PORT}; likewise EXTERNAL_REST_API_URL
# / EXTERNAL_REST_API_PORT and RPC_PROXY_URL / RPC_PROXY_PORT. An ambient
# PROFILE_UI_URL (operator shell, wrapper, dotenv) must not diverge from that
# file, so a disagreement is refused before any cluster call instead of being
# written onto the profile Deployment.
#
# NOT A BRANCH PROFILE -> NO-OP
# A branch-owned profile always carries a persisted ports.env written by
# scripts/minikube-profiles/branch-profile.sh. Without one this script logs and
# exits 0 before touching the cluster, so shared profiles (clerum-test,
# clerum-dev, ...) keep their manifest value. A profile whose name is
# branch-scoped but whose ports are missing fails loud instead: silently
# skipping there would leave the profile UI login broken with a 403.
#
# Usage:
#   scripts/minikube/sync-external-rest-api-cors-origin.sh --context <name>
#   scripts/minikube/sync-external-rest-api-cors-origin.sh --context <name> --write-era-only
#   scripts/minikube/sync-external-rest-api-cors-origin.sh --context <name> --verify-cluster-origin [--overlay-dir <dir>]
#   scripts/minikube/sync-external-rest-api-cors-origin.sh --context <name> --dry-run
#   CLERUM_PROFILE_PORTS_ENV=/path/to/ports.env ... (explicit ports file)
set -euo pipefail

ENV_NAME="EXTERNAL_REST_API_CORS_ORIGIN"
PROFILE_UI_BASE_ENV_NAME="EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL"
PUBLIC_BASE_ENV_NAME="EXTERNAL_REST_API_PUBLIC_BASE_URL"
RPC_PROXY_BASE_ENV_NAME="EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL"
NAMESPACE="profiles"
DEPLOYMENT="external-rest-api"
CONTAINER="external-rest-api"
ROLLOUT_TIMEOUT_SECONDS=180
ORIGIN_ANNOTATION="evenfire.ai/profile-ui-origin"
ORIGIN_ANNOTATED_DEPLOYMENTS=(control-api host-context-controller workflow-recipes)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SYNC_REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=scripts/minikube/lib/profile-ui-origin.sh
source "${SCRIPT_DIR}/lib/profile-ui-origin.sh"

PROFILE="${MINIKUBE_PROFILE:-${KUBECONTEXT:-}}"
PORTS_ENV=""
PORTS_ENV_EXPLICIT=false
DRY_RUN=false
WRITE_ERA=true
VERIFY_CLUSTER=true
OVERLAY_DIR=""

log() {
  printf '[external-rest-api-cors-origin] %s\n' "$*"
}

die() {
  log "ERROR: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: scripts/minikube/sync-external-rest-api-cors-origin.sh [options]

Options:
  --context <name>     Kubernetes context / Minikube profile (default: MINIKUBE_PROFILE)
  --ports-env <path>   Branch profile ports.env (default: CLERUM_PROFILE_PORTS_ENV or
                       $HOME/.cache/clerum/minikube-profiles/<profile>/ports.env)
  --write-era-only     Only rewrite profiles/external-rest-api (right after an overlay apply)
  --verify-cluster-origin
                       Only verify, read-only, that control-api-config,
                       clerum-channel-reader-config and the profile-ui-origin
                       annotation of control-api, host-context-controller and
                       workflow-recipes carry the Profile UI origin
  --overlay-dir <dir>  The minikube overlay that was applied, to tell whether it
                       renders the origin at all (default:
                       ${BRANCH_PROFILE_DEPLOY_DIR:-<repo>/deploy}/overlays/minikube)
  --dry-run            Print the resolved origins without calling the cluster
  -h, --help           Show this help

Without --write-era-only or --verify-cluster-origin the script verifies first
and then rewrites profiles/external-rest-api.

Both EXTERNAL_REST_API_CORS_ORIGIN and EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL
are set to the Profile UI origin, resolved from the branch profile ports.env:
  1. PROFILE_UI_URL from ports.env
  2. http://127.0.0.1:${PROFILE_UI_PORT} from the same file
EXTERNAL_REST_API_PUBLIC_BASE_URL and EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL
are set the same way from EXTERNAL_REST_API_URL / EXTERNAL_REST_API_PORT and
RPC_PROXY_URL / RPC_PROXY_PORT.

The same Profile UI origin must already be in the applied overlay render
(patches/profile-ui-origin.yaml); this script reads it there and fails with the
remedy otherwise. An ambient PROFILE_UI_URL that disagrees with that file is
refused. Without a branch profile ports.env this is a no-op. Shared or
protected contexts are refused outright, case-insensitively.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --context)
      PROFILE="${2:-}"
      shift 2
      ;;
    --context=*)
      PROFILE="${1#--context=}"
      shift
      ;;
    --ports-env)
      PORTS_ENV="${2:-}"
      PORTS_ENV_EXPLICIT=true
      shift 2
      ;;
    --ports-env=*)
      PORTS_ENV="${1#--ports-env=}"
      PORTS_ENV_EXPLICIT=true
      shift
      ;;
    --write-era-only)
      VERIFY_CLUSTER=false
      shift
      ;;
    --verify-cluster-origin)
      WRITE_ERA=false
      shift
      ;;
    --overlay-dir)
      OVERLAY_DIR="${2:-}"
      shift 2
      ;;
    --overlay-dir=*)
      OVERLAY_DIR="${1#--overlay-dir=}"
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

[[ -n "${PROFILE}" ]] || die "MINIKUBE_PROFILE or --context is required"
[[ "${WRITE_ERA}" == "true" || "${VERIFY_CLUSTER}" == "true" ]] ||
  die "--write-era-only and --verify-cluster-origin are mutually exclusive"
[[ -n "${OVERLAY_DIR}" ]] || OVERLAY_DIR="${BRANCH_PROFILE_DEPLOY_DIR:-${SYNC_REPO_ROOT}/deploy}/overlays/minikube"

if ! resolve_profile_ui_origin "${PROFILE}" "${PORTS_ENV}" "${PORTS_ENV_EXPLICIT}"; then
  die "${PROFILE_UI_ORIGIN_ERROR}"
fi
if [[ "${PROFILE_UI_ORIGIN_BRANCH}" != "true" ]]; then
  log "profile ${PROFILE} is not branch-owned (no ${PROFILE_UI_ORIGIN_PORTS_ENV}); nothing to sync"
  exit 0
fi
PORTS_ENV="${PROFILE_UI_ORIGIN_PORTS_ENV}"

# validate_origin reports on stderr; this script owns the exit.
require_origin() {
  validate_origin "$1" "$2" 2>/dev/null || die "refusing an unusable $1: $2"
}

# All four env vars are literal values in the profile Deployment (see
# deploy/base/profiles/external-rest-api.yaml and the minikube overlay patch),
# so the live values can be read back and compared before writing.
current_env_value() {
  local name="$1" jsonpath
  jsonpath="{.spec.template.spec.containers[?(@.name==\"${CONTAINER}\")].env[?(@.name==\"${name}\")].value}"
  "${KCTL[@]}" get deployment "${DEPLOYMENT}" -n "${NAMESPACE}" -o "jsonpath=${jsonpath}"
}

EXTERNAL_REST_API_ORIGIN="$(resolve_ports_env_origin "${PORTS_ENV}" EXTERNAL_REST_API_URL EXTERNAL_REST_API_PORT)"
[[ -n "${EXTERNAL_REST_API_ORIGIN}" ]] ||
  die "could not resolve EXTERNAL_REST_API_URL from ${PORTS_ENV}; the desktop would drop every discovery answer"
require_origin 'External REST API URL' "${EXTERNAL_REST_API_ORIGIN}"

RPC_PROXY_ORIGIN="$(resolve_ports_env_origin "${PORTS_ENV}" RPC_PROXY_URL RPC_PROXY_PORT)"
[[ -n "${RPC_PROXY_ORIGIN}" ]] ||
  die "could not resolve RPC_PROXY_URL from ${PORTS_ENV}; the desktop would be sent to the default rpc-proxy port"
require_origin 'RPC proxy URL' "${RPC_PROXY_ORIGIN}"

log "Profile: ${PROFILE}"
log "Profile UI origin: ${PROFILE_UI_ORIGIN}"
log "External REST API URL: ${EXTERNAL_REST_API_ORIGIN}"
log "RPC proxy URL: ${RPC_PROXY_ORIGIN}"

if [[ "${DRY_RUN}" == "true" ]]; then
  log "Dry run complete; cluster unchanged"
  exit 0
fi

KCTL=(kubectl --context="${PROFILE}")

# Read-only. Runs before the external-rest-api rewrite and its "already match"
# exit, so an aligned external-rest-api cannot hide a control-plane render that
# still carries another origin.
verify_cluster_origin() {
  local live deployment jsonpath mismatches=""
  if ! profile_ui_origin_overlay_lists_patch "${OVERLAY_DIR}"; then
    log "applied overlay ${OVERLAY_DIR} does not render patches/profile-ui-origin.yaml (an older release); skipping the control-plane origin check"
    return 0
  fi
  live="$("${KCTL[@]}" get configmap control-api-config -n control-plane \
    -o 'jsonpath={.data.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL}' 2>/dev/null || true)"
  [[ "${live}" == "${PROFILE_UI_ORIGIN}" ]] ||
    mismatches+="${mismatches:+; }control-plane/control-api-config CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL='${live:-<unset>}'"
  live="$("${KCTL[@]}" get configmap clerum-channel-reader-config -n channels \
    -o 'jsonpath={.data.CLERUM_PROFILE_UI_URL}' 2>/dev/null || true)"
  [[ "${live}" == "${PROFILE_UI_ORIGIN}" ]] ||
    mismatches+="${mismatches:+; }channels/clerum-channel-reader-config CLERUM_PROFILE_UI_URL='${live:-<unset>}'"
  # jsonpath needs the dot in the annotation key escaped.
  jsonpath='{.spec.template.metadata.annotations.evenfire\.ai/profile-ui-origin}'
  for deployment in "${ORIGIN_ANNOTATED_DEPLOYMENTS[@]}"; do
    live="$("${KCTL[@]}" get deployment "${deployment}" -n control-plane \
      -o "jsonpath=${jsonpath}" 2>/dev/null || true)"
    [[ "${live}" == "${PROFILE_UI_ORIGIN}" ]] ||
      mismatches+="${mismatches:+; }control-plane/${deployment} ${ORIGIN_ANNOTATION}='${live:-<unset>}'"
  done
  if [[ -n "${mismatches}" ]]; then
    die "the applied overlay render does not carry this branch's Profile UI origin ${PROFILE_UI_ORIGIN}: ${mismatches}. Run: make minikube-deploy-all MINIKUBE_PROFILE=${PROFILE}"
  fi
  log "control-plane and channels carry the branch Profile UI origin ${PROFILE_UI_ORIGIN}"
}

sync_external_rest_api() {
  if ! "${KCTL[@]}" get deployment "${DEPLOYMENT}" -n "${NAMESPACE}" >/dev/null 2>&1; then
    die "missing ${NAMESPACE}/${DEPLOYMENT}; apply the minikube overlay before syncing the profile UI origin"
  fi

  local sync_env_names sync_env_values in_sync=true env_entries="" previous_values="" i name wanted current patch_payload
  sync_env_names=("${ENV_NAME}" "${PROFILE_UI_BASE_ENV_NAME}" "${PUBLIC_BASE_ENV_NAME}" "${RPC_PROXY_BASE_ENV_NAME}")
  sync_env_values=("${PROFILE_UI_ORIGIN}" "${PROFILE_UI_ORIGIN}" "${EXTERNAL_REST_API_ORIGIN}" "${RPC_PROXY_ORIGIN}")

  for i in "${!sync_env_names[@]}"; do
    name="${sync_env_names[$i]}"
    wanted="${sync_env_values[$i]}"
    current="$(current_env_value "${name}" || true)"
    [[ "${current}" == "${wanted}" ]] || in_sync=false
    env_entries+="${env_entries:+,}$(printf '{"name":"%s","value":"%s"}' "${name}" "${wanted}")"
    previous_values+="${previous_values:+, }${name} (was '${current:-<unset>}')"
  done

  if [[ "${in_sync}" == "true" ]]; then
    log "${NAMESPACE}/${DEPLOYMENT} ${sync_env_names[*]} already match the branch profile"
    return 0
  fi

  # Strategic merge so each env entry is replaced BY NAME and every other env
  # entry the overlay manages stays untouched.
  patch_payload="$(printf '{"spec":{"template":{"spec":{"containers":[{"name":"%s","env":[%s]}]}}}}' \
    "${CONTAINER}" "${env_entries}")"

  log "Patching ${NAMESPACE}/${DEPLOYMENT} ${previous_values}"
  "${KCTL[@]}" patch deployment "${DEPLOYMENT}" -n "${NAMESPACE}" \
    --type=strategic --patch "${patch_payload}" >/dev/null

  log "Waiting for the ${NAMESPACE}/${DEPLOYMENT} rollout"
  "${KCTL[@]}" rollout status "deployment/${DEPLOYMENT}" -n "${NAMESPACE}" \
    --timeout="${ROLLOUT_TIMEOUT_SECONDS}s" >/dev/null

  log "Branch profile origins synced on ${NAMESPACE}/${DEPLOYMENT}"
}

if [[ "${VERIFY_CLUSTER}" == "true" ]]; then
  verify_cluster_origin
fi
if [[ "${WRITE_ERA}" == "true" ]]; then
  sync_external_rest_api
fi
