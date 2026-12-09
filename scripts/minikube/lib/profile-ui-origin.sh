# shellcheck shell=bash
# The PROFILE_UI_ORIGIN* globals are this library's outputs, read by callers.
# shellcheck disable=SC2034
# ======================================================================
# The Profile UI origin of a Minikube profile, resolved in one place
# ======================================================================
#
# A branch profile serves Profile UI on a generated port recorded in its
# ports.env (scripts/minikube-profiles/branch-profile.sh). Two writers need that
# origin and must never disagree about it:
#   * scripts/minikube/render-profile-ui-origin-patch.sh writes it into the
#     minikube overlay render (control-api-config, the channel-reader config and
#     a pod-template annotation on the control-api, HCC and workflow-recipes
#     Deployments);
#   * scripts/minikube/sync-external-rest-api-cors-origin.sh writes it onto
#     profiles/external-rest-api, which publishes it to the desktop.
# Two copies of the resolution rules drift apart one fix at a time; this file
# is the only copy.
#
# Sourced as a library. It sets no shell options (callers run under
# `set -euo pipefail` and keep that contract) and never exits: every function
# returns a status, and resolve_profile_ui_origin leaves its error text in
# PROFILE_UI_ORIGIN_ERROR for the caller to report.
#
# Usage:
#   source scripts/minikube/lib/profile-ui-origin.sh
#   if ! resolve_profile_ui_origin "$profile" "$ports_env" "$ports_env_explicit"; then
#     die "$PROFILE_UI_ORIGIN_ERROR"
#   fi
#   # PROFILE_UI_ORIGIN_BRANCH=true  -> PROFILE_UI_ORIGIN holds the branch origin
#   # PROFILE_UI_ORIGIN_BRANCH=false -> not a branch profile; PROFILE_UI_ORIGIN is empty
#   # PROFILE_UI_ORIGIN_PORTS_ENV    -> the ports.env path that was consulted
# ======================================================================

PROFILE_UI_ORIGIN_DEFAULT_CACHE_ROOT="${HOME}/.cache/clerum/minikube-profiles"

profile_ui_origin_is_branch_scoped_profile() {
  [[ "$1" =~ ^clerum-[a-z0-9][a-z0-9._-]*-[0-9a-f]{7,8}$ ]]
}

# Shared and protected contexts keep their manifest value. They are checked
# only after a ports.env was found, so an ordinary deploy against a shared
# profile stays a plain no-op instead of failing. The name list is
# case-insensitive, exactly like refuse_shared_profile_name in
# scripts/minikube-profiles/branch-profile.sh.
profile_ui_origin_is_shared_or_protected_profile() {
  local normalized
  normalized="$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  case "${normalized}" in
    clerum | clerum-dev | clerum-test | minikube | docker-desktop | default | *gke* | *prod* | *staging*) return 0 ;;
    *) return 1 ;;
  esac
}

# profile_ui_origin_overlay_lists_patch <overlay-dir>
# True when the overlay's kustomization renders patches/profile-ui-origin.yaml.
# An overlay older than the generated patch (an upgrade lane installing a
# previous release) does not, and every consumer leaves it alone.
profile_ui_origin_overlay_lists_patch() {
  [[ -f "$1/kustomization.yaml" ]] &&
    grep -Eq '^[[:space:]]*-[[:space:]]+patches/profile-ui-origin\.yaml[[:space:]]*$' "$1/kustomization.yaml"
}

# read_ports_env_value <ports.env> <key>
read_ports_env_value() {
  local file="$1" key="$2"
  awk -F= -v expected_key="${key}" '$1 == expected_key { sub(/^[^=]*=/, ""); print; exit }' "${file}"
}

# resolve_ports_env_origin <ports.env> <url-key> <port-key>
# The URL line wins; otherwise http://127.0.0.1:<port>. Prints the origin
# without a trailing slash, or nothing when neither key is usable.
resolve_ports_env_origin() {
  local file="$1" url_key="$2" port_key="$3" origin port
  origin="$(read_ports_env_value "${file}" "${url_key}")"
  if [[ -z "${origin}" ]]; then
    port="$(read_ports_env_value "${file}" "${port_key}")"
    if [[ "${port}" =~ ^[0-9]{2,5}$ ]]; then
      origin="http://127.0.0.1:${port}"
    fi
  fi
  printf '%s' "${origin%/}"
}

# validate_origin <label> <origin>
# Exactly what a browser sends in the Origin header: scheme, host and an
# optional port. No wildcard, no path, no list, no whitespace -- and therefore
# nothing that could break out of a YAML scalar or a JSON string.
validate_origin() {
  local label="$1" origin="$2"
  if [[ "${origin}" =~ ^https?://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{2,5})?$ ]]; then
    return 0
  fi
  printf 'refusing an unusable %s: %s\n' "${label}" "${origin}" >&2
  return 1
}

# resolve_profile_ui_origin <profile> [<ports.env>] [<explicit:true|false>]
#
# <ports.env> defaults to CLERUM_PROFILE_PORTS_ENV, then to the profile cache
# (CLERUM_PROFILE_CACHE_ROOT or ~/.cache/clerum/minikube-profiles). Only an
# explicit path (--ports-env) must exist; a defaulted one that is missing means
# "not a branch profile" unless the profile name says otherwise.
resolve_profile_ui_origin() {
  local profile="$1" ports_env="${2:-}" explicit="${3:-false}" cache_root origin
  PROFILE_UI_ORIGIN=""
  PROFILE_UI_ORIGIN_BRANCH=false
  PROFILE_UI_ORIGIN_ERROR=""
  PROFILE_UI_ORIGIN_PORTS_ENV=""

  if [[ -z "${profile}" ]]; then
    PROFILE_UI_ORIGIN_ERROR="MINIKUBE_PROFILE or --context is required"
    return 1
  fi
  # The profile name becomes a cache path and, in the generated patch, a
  # comment line; a newline or control character would forge either.
  if [[ "${profile}" == *[[:space:][:cntrl:]]* ]]; then
    PROFILE_UI_ORIGIN_ERROR="refusing a profile name with whitespace or control characters"
    return 1
  fi

  [[ -n "${ports_env}" ]] || ports_env="${CLERUM_PROFILE_PORTS_ENV:-}"
  if [[ -z "${ports_env}" ]]; then
    cache_root="${CLERUM_PROFILE_CACHE_ROOT:-${PROFILE_UI_ORIGIN_DEFAULT_CACHE_ROOT}}"
    ports_env="${cache_root}/${profile}/ports.env"
  fi
  PROFILE_UI_ORIGIN_PORTS_ENV="${ports_env}"

  if [[ ! -f "${ports_env}" ]]; then
    if [[ "${explicit}" == "true" ]]; then
      PROFILE_UI_ORIGIN_ERROR="profile ports file does not exist: ${ports_env}"
      return 1
    fi
    if profile_ui_origin_is_branch_scoped_profile "${profile}"; then
      PROFILE_UI_ORIGIN_ERROR="PROFILE_PORTS_MISSING: branch-scoped profile ${profile} has no persisted ports at ${ports_env}; refusing to leave the profile UI on the shared manifest origin"
      return 1
    fi
    return 0
  fi

  if profile_ui_origin_is_shared_or_protected_profile "${profile}"; then
    PROFILE_UI_ORIGIN_ERROR="refusing shared or protected context ${profile}: a branch profile ports file is not its owner"
    return 1
  fi

  origin="$(resolve_ports_env_origin "${ports_env}" PROFILE_UI_URL PROFILE_UI_PORT)"

  # The branch profile owns its Profile UI port. An ambient value (operator
  # shell, wrapper, dotenv) that disagrees with the file is refused before
  # anything is written.
  if [[ -n "${PROFILE_UI_URL:-}" && "${PROFILE_UI_URL%/}" != "${origin}" ]]; then
    PROFILE_UI_ORIGIN_ERROR="refusing ambient PROFILE_UI_URL='${PROFILE_UI_URL}': ${ports_env} records '${origin:-<no Profile UI origin>}'"
    return 1
  fi
  if [[ -z "${origin}" ]]; then
    PROFILE_UI_ORIGIN_ERROR="could not resolve PROFILE_UI_URL from ${ports_env}; the profile UI origin is unknown"
    return 1
  fi
  if ! PROFILE_UI_ORIGIN_ERROR="$(validate_origin 'browser origin' "${origin}" 2>&1)"; then
    return 1
  fi
  PROFILE_UI_ORIGIN_ERROR=""
  PROFILE_UI_ORIGIN="${origin}"
  PROFILE_UI_ORIGIN_BRANCH=true
  return 0
}
