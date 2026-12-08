#!/usr/bin/env bash
# Contract for scripts/minikube/sync-external-rest-api-cors-origin.sh.
#
# Review item C-8 / owner decision OD-8: a branch profile serves Profile UI on a
# generated port, so EXTERNAL_REST_API_CORS_ORIGIN must be the Profile UI origin
# on the profile's external-rest-api or every cookie-bearing login POST is
# rejected by the browser mutation guard. The same origin is what
# external-rest-api must publish as profileUiBaseUrl
# (EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL). The same response publishes
# externalRestApiBaseUrl and rpcProxyBaseUrl, which on a branch profile must be
# the profile's own forwarded ports or the desktop drops every discovery answer.
# The script rewrites all four in one patch. This suite drives the real script with
# a PATH kubectl stub: no cluster, no context, no credentials.
#
# The control-plane copies of the same origin (control-api-config,
# clerum-channel-reader-config and the evenfire.ai/profile-ui-origin annotation
# on control-api, HCC and workflow-recipes) come from the overlay render, not
# from this script. Its --verify-cluster-origin guard only reads them, so the
# guard cases also assert that no write ever reaches control-plane or channels.
#
# Every negative assertion is paired with a positive witness proving the path
# under test actually ran (the stub call log and the captured patch payload).
# The stub logs the raw argv, so every call is also checked for the profile's
# --context: dropping it from the script must turn this suite red.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
SCRIPT="${ROOT}/scripts/minikube/sync-external-rest-api-cors-origin.sh"
MANIFEST="${ROOT}/deploy/base/profiles/external-rest-api.yaml"
OVERLAY_PATCH="${ROOT}/deploy/overlays/minikube/patches/external-rest-api-profile-ui-base.yaml"
GUARD="${ROOT}/external-rest-api/src/middleware/browserMutationGuard.ts"
DESKTOP_ROUTE="${ROOT}/external-rest-api/src/routes/desktop.ts"
BRANCH_PROFILE="${ROOT}/scripts/minikube-profiles/branch-profile.sh"

for file in "${SCRIPT}" "${MANIFEST}" "${OVERLAY_PATCH}" "${GUARD}" "${DESKTOP_ROUTE}" "${BRANCH_PROFILE}"; do
  [[ -f "${file}" ]] || { printf 'FAIL: missing file under test: %s\n' "${file}" >&2; exit 1; }
done

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/external-rest-api-cors-origin.XXXXXX")"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT

STUB_BIN="${TMP_DIR}/bin"
STATE_DIR="${TMP_DIR}/state"
LOG_FILE="${TMP_DIR}/kubectl.log"
OUT_DIR="${TMP_DIR}/out"
PORTS_ENV="${TMP_DIR}/ports.env"
mkdir -p "${STUB_BIN}" "${STATE_DIR}" "${OUT_DIR}"

PROFILE="clerum-feat-cors-1234abcd"
EXPECTED_ORIGIN="http://127.0.0.1:23118"
EXPECTED_EXTERNAL_REST_API_URL="http://127.0.0.1:23208"
EXPECTED_RPC_PROXY_URL="http://127.0.0.1:23211"

cat >"${STUB_BIN}/kubectl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

# Log the raw argv first, --context included, so the contract proves every call
# targeted the profile under test.
printf '%s\n' "$*" >>"${TEST_KUBECTL_LOG}"

while [[ "${1:-}" == --context* ]]; do
  if [[ "${1}" == "--context" ]]; then
    shift 2
  else
    shift
  fi
done

if [[ "${1:-}" == "get" && "${2:-}" == "deployment" && "${3:-}" == "external-rest-api" ]]; then
  if printf '%s\n' "$@" | grep -q '^jsonpath='; then
    [[ "${TEST_MISSING_DEPLOYMENT:-false}" != "true" ]] || exit 1
    if printf '%s\n' "$@" | grep -q 'EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL'; then
      printf '%s' "${TEST_CURRENT_PROFILE_UI_BASE:-}"
    elif printf '%s\n' "$@" | grep -q 'EXTERNAL_REST_API_PUBLIC_BASE_URL'; then
      printf '%s' "${TEST_CURRENT_PUBLIC_BASE:-}"
    elif printf '%s\n' "$@" | grep -q 'EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL'; then
      printf '%s' "${TEST_CURRENT_RPC_PROXY_BASE:-}"
    elif printf '%s\n' "$@" | grep -q 'EXTERNAL_REST_API_CORS_ORIGIN'; then
      printf '%s' "${TEST_CURRENT_ORIGIN:-}"
    else
      echo "unexpected jsonpath: $*" >&2
      exit 97
    fi
    exit 0
  fi
  if [[ "${TEST_MISSING_DEPLOYMENT:-false}" == "true" ]]; then
    echo 'Error from server (NotFound): deployments.apps "external-rest-api" not found' >&2
    exit 1
  fi
  exit 0
fi

# The control-plane copies the guard reads. Each answers its own variable so a
# case can misalign exactly one of them.
if [[ "${1:-}" == "get" && "${2:-}" == "configmap" && "${3:-}" == "control-api-config" ]]; then
  printf '%s' "${TEST_S1:-}"
  exit 0
fi
if [[ "${1:-}" == "get" && "${2:-}" == "configmap" && "${3:-}" == "clerum-channel-reader-config" ]]; then
  printf '%s' "${TEST_S6:-}"
  exit 0
fi
# Like the real kubectl, an annotation key whose dot is not escaped in the
# jsonpath reads as a nested path and answers nothing.
if [[ "${1:-}" == "get" && "${2:-}" == "deployment" && "${3:-}" != "external-rest-api" ]]; then
  annotation_query=false
  for arg in "$@"; do
    [[ "${arg}" == 'jsonpath={.spec.template.metadata.annotations.evenfire\.ai/profile-ui-origin}' ]] &&
      annotation_query=true
  done
  [[ "${annotation_query}" == "true" ]] || exit 0
  case "${3:-}" in
    control-api) printf '%s' "${TEST_S1A_CONTROL_API-${TEST_S1A:-}}"; exit 0 ;;
    host-context-controller) printf '%s' "${TEST_S1A_HCC-${TEST_S1A:-}}"; exit 0 ;;
    workflow-recipes) printf '%s' "${TEST_S1A_WRC-${TEST_S1A:-}}"; exit 0 ;;
  esac
fi

if [[ "${1:-}" == "patch" && "${2:-}" == "deployment" && "${3:-}" == "external-rest-api" ]]; then
  next_is_patch=false
  for arg in "$@"; do
    if [[ "${next_is_patch}" == "true" ]]; then
      printf '%s' "${arg}" >"${TEST_STATE_DIR}/last-patch.json"
      exit 0
    fi
    if [[ "${arg}" == "--patch" || "${arg}" == "-p" ]]; then
      next_is_patch=true
    elif [[ "${arg}" == --patch=* || "${arg}" == -p=* ]]; then
      printf '%s' "${arg#*=}" >"${TEST_STATE_DIR}/last-patch.json"
      exit 0
    fi
  done
  echo 'patch invoked without a payload' >&2
  exit 98
fi

if [[ "${1:-}" == "rollout" && "${2:-}" == "status" && "${3:-}" == "deployment/external-rest-api" ]]; then
  printf '%s\n' "$*" >"${TEST_STATE_DIR}/rollout-status"
  exit 0
fi

echo "unexpected kubectl invocation: $*" >&2
exit 99
SH
chmod +x "${STUB_BIN}/kubectl"

cat >"${PORTS_ENV}" <<'EOF'
PORT_BASE=23117
PROFILE_UI_PORT=23118
EXTERNAL_REST_API_PORT=23208
RPC_PROXY_PORT=23211
PROFILE_UI_URL=http://127.0.0.1:23118
PROFILE_UI_BASE_URL=http://127.0.0.1:23118
EXTERNAL_REST_API_URL=http://127.0.0.1:23208
RPC_PROXY_URL=http://127.0.0.1:23211
EOF

export TEST_KUBECTL_LOG="${LOG_FILE}"
export TEST_STATE_DIR="${STATE_DIR}"
export PATH="${STUB_BIN}:${PATH}"
# The default profile cache must never resolve to the operator's real profiles.
export CLERUM_PROFILE_CACHE_ROOT="${TMP_DIR}/cache-root"
unset MINIKUBE_PROFILE KUBECONTEXT CLERUM_PROFILE_PORTS_ENV PROFILE_UI_URL BRANCH_PROFILE_DEPLOY_DIR
# The applied render carries the branch origin unless a case says otherwise.
export TEST_S1="${EXPECTED_ORIGIN}" TEST_S6="${EXPECTED_ORIGIN}" TEST_S1A="${EXPECTED_ORIGIN}"

ASSERTIONS=0
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  if [[ -n "${CASE_OUT:-}" && -f "${CASE_OUT}" ]]; then
    printf -- '--- %s ---\n' "${CASE_OUT##*/}" >&2
    sed -n '1,40p' "${CASE_OUT}" >&2
  fi
  printf -- '--- kubectl stub log ---\n' >&2
  sed -n '1,40p' "${LOG_FILE}" >&2 2>/dev/null || true
  exit 1
}
ok() { ASSERTIONS=$((ASSERTIONS + 1)); }

CASE_RC=0
CASE_OUT=""
reset_case() {
  CASE_RC=0
  : >"${LOG_FILE}"
  rm -rf "${STATE_DIR}"
  mkdir -p "${STATE_DIR}"
}

run_sync() {
  local name="$1"
  shift
  CASE_OUT="${OUT_DIR}/${name}.out"
  reset_case
  PATH="${STUB_BIN}:${PATH}" bash "${SCRIPT}" "$@" >"${CASE_OUT}" 2>&1 || CASE_RC=$?
}

run_sync_env() {
  local name="$1" assignment="$2"
  shift 2
  CASE_OUT="${OUT_DIR}/${name}.out"
  reset_case
  PATH="${STUB_BIN}:${PATH}" env "${assignment}" bash "${SCRIPT}" "$@" >"${CASE_OUT}" 2>&1 || CASE_RC=$?
}

assert_rc() {
  local expected="$1" label="$2"
  [[ "${CASE_RC}" == "${expected}" ]] || fail "${label}: expected exit ${expected}, got ${CASE_RC}"
  ok
}

assert_out_has() {
  local needle="$1" label="$2"
  grep -Fq -- "${needle}" "${CASE_OUT}" || fail "${label}: output lacks '${needle}'"
  ok
}

assert_patch_has() {
  local needle="$1" label="$2"
  [[ -f "${STATE_DIR}/last-patch.json" ]] || fail "${label}: no patch payload was captured"
  grep -Fq -- "${needle}" "${STATE_DIR}/last-patch.json" || {
    printf 'FAIL: %s: patch payload lacks %s\n' "${label}" "${needle}" >&2
    cat "${STATE_DIR}/last-patch.json" >&2
    exit 1
  }
  ok
}

assert_patch_lacks() {
  local needle="$1" label="$2"
  [[ -f "${STATE_DIR}/last-patch.json" ]] || fail "${label}: no patch payload was captured"
  if grep -Fq -- "${needle}" "${STATE_DIR}/last-patch.json"; then
    fail "${label}: patch payload must not contain '${needle}'"
  fi
  ok
}

assert_no_patch() {
  local label="$1"
  [[ ! -f "${STATE_DIR}/last-patch.json" ]] || fail "${label}: unexpected patch payload"
  ok
}

assert_no_kubectl_calls() {
  local label="$1"
  if [[ -s "${LOG_FILE}" ]]; then
    fail "${label}: kubectl must not be called"
  fi
  ok
}

assert_log_has() {
  local needle="$1" label="$2"
  grep -Fq -- "${needle}" "${LOG_FILE}" || fail "${label}: kubectl log lacks '${needle}'"
  ok
}

# Every recorded call must target the profile under test, and no call may carry
# a second, different --context. The stub logs the raw argv for this.
assert_every_call_used_context() {
  local label="$1" line rest calls=0
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    calls=$((calls + 1))
    rest="${line#--context=${PROFILE}}"
    [[ "${line}" == "--context=${PROFILE} "* && "${rest}" != *"--context="* ]] ||
      fail "${label}: kubectl call did not target --context=${PROFILE}: ${line}"
  done <"${LOG_FILE}"
  [[ "${calls}" -gt 0 ]] || fail "${label}: no kubectl call was recorded to witness the context"
  ok
}

# A dry run may probe the deployment at most; an empty log is also valid.
assert_log_get_only() {
  local label="$1" line
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    [[ "${line}" == "--context=${PROFILE} get deployment external-rest-api "* ]] ||
      fail "${label}: dry run must not call kubectl beyond a deployment probe: ${line}"
  done <"${LOG_FILE}"
  ok
}

# ---- The contract this change is built on ----------------------------------
# The env var must be the one the manifest and the guard already use; a rename
# upstream has to break this suite, not silently disable the reconcile.
grep -Fq 'name: EXTERNAL_REST_API_CORS_ORIGIN' "${MANIFEST}" || {
  printf 'FAIL: base manifest no longer sets EXTERNAL_REST_API_CORS_ORIGIN\n' >&2
  exit 1
}
ok
grep -Fq 'configuredOrigins().has(origin)' "${GUARD}" || {
  printf 'FAIL: browser mutation guard no longer checks the configured origin\n' >&2
  exit 1
}
ok
grep -Fq 'EXTERNAL_REST_API_CORS_ORIGIN' "${ROOT}/external-rest-api/src/config.ts" || {
  printf 'FAIL: external-rest-api config no longer reads EXTERNAL_REST_API_CORS_ORIGIN\n' >&2
  exit 1
}
ok
grep -Fq 'name: EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL' "${OVERLAY_PATCH}" || {
  printf 'FAIL: minikube overlay no longer sets EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL\n' >&2
  exit 1
}
ok
grep -Fq "'EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL'" "${ROOT}/external-rest-api/src/config.ts" || {
  printf 'FAIL: external-rest-api config no longer reads EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL\n' >&2
  exit 1
}
ok

# The published desktop URLs: the env vars the manifest sets, the config reads
# and the discovery route publishes, and the ports.env keys the branch profile
# persists for the ports it forwards. A rename on either side must break this
# suite instead of leaving the base 8091/8094 values published.
for name in EXTERNAL_REST_API_PUBLIC_BASE_URL EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL; do
  grep -Fq "name: ${name}" "${MANIFEST}" || {
    printf 'FAIL: base manifest no longer sets %s\n' "${name}" >&2
    exit 1
  }
  ok
  grep -Fq "'${name}'" "${ROOT}/external-rest-api/src/config.ts" || {
    printf 'FAIL: external-rest-api config no longer reads %s\n' "${name}" >&2
    exit 1
  }
  ok
done
if ! grep -Fq 'externalRestApiBaseUrl: config.publicBaseUrl' "${DESKTOP_ROUTE}" ||
   ! grep -Fq 'rpcProxyBaseUrl: config.desktopRpcProxyBaseUrl' "${DESKTOP_ROUTE}"; then
  printf 'FAIL: desktop discovery no longer publishes the URLs this script rewrites\n' >&2
  exit 1
fi
ok
# shellcheck disable=SC2016 # the literal lines branch-profile.sh writes into ports.env
for key in 'EXTERNAL_REST_API_URL=${EXTERNAL_REST_API_URL}' 'RPC_PROXY_URL=${RPC_PROXY_URL}'; do
  grep -Fq "${key}" "${BRANCH_PROFILE}" || {
    printf 'FAIL: branch profile no longer persists %s in ports.env\n' "${key%%=*}" >&2
    exit 1
  }
  ok
done

ports_hash_before="$(shasum -a 256 "${PORTS_ENV}" | awk '{print $1}')"

# ---- 1. Drift: the shared manifest origin is replaced by the profile origin --
export TEST_CURRENT_ORIGIN='http://localhost:3001'
export TEST_CURRENT_PROFILE_UI_BASE='http://127.0.0.1:3001'
export TEST_CURRENT_PUBLIC_BASE='http://127.0.0.1:8091'
export TEST_CURRENT_RPC_PROXY_BASE='http://127.0.0.1:8094'
run_sync drift --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 0 'drift'
assert_out_has "Profile UI origin: ${EXPECTED_ORIGIN}" 'drift'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_CORS_ORIGIN\",\"value\":\"${EXPECTED_ORIGIN}\"" 'drift'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL\",\"value\":\"${EXPECTED_ORIGIN}\"" 'drift'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_PUBLIC_BASE_URL\",\"value\":\"${EXPECTED_EXTERNAL_REST_API_URL}\"" 'drift'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL\",\"value\":\"${EXPECTED_RPC_PROXY_URL}\"" 'drift'
assert_patch_lacks ':8091' 'drift'
assert_patch_lacks ':8094' 'drift'
assert_patch_lacks 'localhost:3001' 'drift'
assert_patch_lacks '127.0.0.1:3001' 'drift'
assert_log_has 'get deployment external-rest-api -n profiles' 'drift probes the profile deployment'
assert_log_has 'patch deployment external-rest-api -n profiles --type=strategic' 'drift patches the profile deployment'
assert_log_has 'rollout status deployment/external-rest-api -n profiles' 'drift waits for the rollout'
assert_every_call_used_context 'drift'

# ---- 2. Idempotent: a matching value performs no mutation -------------------
export TEST_CURRENT_ORIGIN="${EXPECTED_ORIGIN}"
export TEST_CURRENT_PROFILE_UI_BASE="${EXPECTED_ORIGIN}"
export TEST_CURRENT_PUBLIC_BASE="${EXPECTED_EXTERNAL_REST_API_URL}"
export TEST_CURRENT_RPC_PROXY_BASE="${EXPECTED_RPC_PROXY_URL}"
run_sync steady --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 0 'steady'
assert_out_has 'already match' 'steady'
assert_log_has 'EXTERNAL_REST_API_CORS_ORIGIN' 'steady reads the CORS origin'
assert_log_has 'EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL' 'steady reads the published profile-ui base'
assert_log_has 'EXTERNAL_REST_API_PUBLIC_BASE_URL' 'steady reads the published REST base'
assert_log_has 'EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL' 'steady reads the published rpc-proxy base'
assert_no_patch 'steady'
[[ ! -f "${STATE_DIR}/rollout-status" ]] || fail 'steady: unexpected rollout wait'
assert_every_call_used_context 'steady'
ok

# ---- 2b. A CORS origin already synced does not hide a stale profile-ui base --
# A profile synced before the published base existed has the right CORS origin
# and the overlay's port 3001 base.
export TEST_CURRENT_ORIGIN="${EXPECTED_ORIGIN}"
export TEST_CURRENT_PROFILE_UI_BASE='http://127.0.0.1:3001'
run_sync base-only-drift --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 0 'base-only-drift'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL\",\"value\":\"${EXPECTED_ORIGIN}\"" 'base-only-drift'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_CORS_ORIGIN\",\"value\":\"${EXPECTED_ORIGIN}\"" 'base-only-drift'
assert_log_has 'rollout status deployment/external-rest-api -n profiles' 'base-only-drift waits for the rollout'
assert_every_call_used_context 'base-only-drift'

# ---- 2c. Profile UI values already synced do not hide a stale REST base ------
# A profile synced before this script owned the published desktop URLs keeps
# the base 8091/8094, and the desktop drops every discovery answer it gets.
for stale in public rpc; do
  export TEST_CURRENT_ORIGIN="${EXPECTED_ORIGIN}"
  export TEST_CURRENT_PROFILE_UI_BASE="${EXPECTED_ORIGIN}"
  export TEST_CURRENT_PUBLIC_BASE="${EXPECTED_EXTERNAL_REST_API_URL}"
  export TEST_CURRENT_RPC_PROXY_BASE="${EXPECTED_RPC_PROXY_URL}"
  if [[ "${stale}" == public ]]; then
    export TEST_CURRENT_PUBLIC_BASE='http://127.0.0.1:8091'
  else
    export TEST_CURRENT_RPC_PROXY_BASE='http://127.0.0.1:8094'
  fi
  run_sync "${stale}-only-drift" --context "${PROFILE}" --ports-env "${PORTS_ENV}"
  assert_rc 0 "${stale}-only-drift"
  assert_patch_has "\"name\":\"EXTERNAL_REST_API_PUBLIC_BASE_URL\",\"value\":\"${EXPECTED_EXTERNAL_REST_API_URL}\"" "${stale}-only-drift"
  assert_patch_has "\"name\":\"EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL\",\"value\":\"${EXPECTED_RPC_PROXY_URL}\"" "${stale}-only-drift"
  assert_log_has 'rollout status deployment/external-rest-api -n profiles' "${stale}-only-drift waits for the rollout"
  assert_every_call_used_context "${stale}-only-drift"
done
unset TEST_CURRENT_PUBLIC_BASE TEST_CURRENT_RPC_PROXY_BASE

# ---- 2d. A ports file without the REST or rpc-proxy port fails loud ---------
for missing in EXTERNAL_REST_API RPC_PROXY; do
  grep -v "^${missing}_" "${PORTS_ENV}" >"${TMP_DIR}/ports-no-${missing}.env"
  run_sync "no-${missing}" --context "${PROFILE}" --ports-env "${TMP_DIR}/ports-no-${missing}.env"
  assert_rc 1 "no-${missing}"
  assert_out_has "could not resolve ${missing}_URL" "no-${missing}"
  assert_no_kubectl_calls "no-${missing}"
  assert_no_patch "no-${missing}"
done

# ---- 3. Derived from PROFILE_UI_PORT when the URL line is absent ------------
cat >"${TMP_DIR}/ports-minimal.env" <<'EOF'
PROFILE_UI_PORT=24007
EXTERNAL_REST_API_PORT=24097
RPC_PROXY_PORT=24100
EOF
export TEST_CURRENT_ORIGIN=''
# --write-era-only: this case is about the external-rest-api values, and the
# stubbed control-plane render carries the main ports file's origin.
run_sync derived --context "${PROFILE}" --ports-env "${TMP_DIR}/ports-minimal.env" --write-era-only
assert_rc 0 'derived'
assert_patch_has '"value":"http://127.0.0.1:24007"' 'derived'
assert_patch_has '"name":"EXTERNAL_REST_API_PUBLIC_BASE_URL","value":"http://127.0.0.1:24097"' 'derived'
assert_patch_has '"name":"EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL","value":"http://127.0.0.1:24100"' 'derived'
assert_every_call_used_context 'derived'

# ---- 4. Non-branch profile: a plain no-op with zero kubectl calls ----------
run_sync non-branch --context 'clerum-feature-noports'
assert_rc 0 'non-branch'
assert_out_has 'nothing to sync' 'non-branch'
assert_no_kubectl_calls 'non-branch'

# ---- 5. Branch-scoped name without ports: fail loud, never silently skip ----
run_sync missing-ports --context "${PROFILE}"
assert_rc 1 'missing-ports'
assert_out_has 'PROFILE_PORTS_MISSING' 'missing-ports'
assert_no_kubectl_calls 'missing-ports'

# ---- 6. A branch ports file never lands on a shared or protected context ----
run_sync shared-context --context 'clerum-dev' --ports-env "${PORTS_ENV}"
assert_rc 1 'shared-context'
assert_out_has 'refusing shared or protected context' 'shared-context'
assert_no_kubectl_calls 'shared-context'

# ---- 7. That barrier folds case, exactly like branch-profile.sh -------------
for shared_name in 'CLERUM-DEV' 'GKE_proj_zone_cluster'; do
  run_sync shared-context-fold --context "${shared_name}" --ports-env "${PORTS_ENV}"
  assert_rc 1 "shared-context ${shared_name}"
  assert_out_has 'refusing shared or protected context' "shared-context ${shared_name}"
  assert_no_kubectl_calls "shared-context ${shared_name}"
done

# ---- 8. The profile file owns the origin; an ambient value never wins ------
export TEST_CURRENT_ORIGIN='http://localhost:3001'
run_sync_env ambient-mismatch 'PROFILE_UI_URL=http://evil.example:8080' \
  --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 1 'ambient-mismatch'
assert_out_has 'refusing ambient PROFILE_UI_URL' 'ambient-mismatch'
assert_no_kubectl_calls 'ambient-mismatch'
assert_no_patch 'ambient-mismatch'

# The matching value is tolerated and the file's origin is what gets written.
run_sync_env ambient-match "PROFILE_UI_URL=${EXPECTED_ORIGIN}" \
  --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 0 'ambient-match'
assert_patch_has "\"value\":\"${EXPECTED_ORIGIN}\"" 'ambient-match'
assert_every_call_used_context 'ambient-match'

# ---- 9. Unusable origins are refused before any cluster call --------------
for bad in '*' 'http://127.0.0.1:23118/login' 'http://127.0.0.1:23118,http://evil.test'; do
  cat >"${TMP_DIR}/ports-bad.env" <<EOF
PROFILE_UI_URL=${bad}
EOF
  unset TEST_CURRENT_ORIGIN
  run_sync bad-origin --context "${PROFILE}" --ports-env "${TMP_DIR}/ports-bad.env"
  assert_rc 1 "bad-origin ${bad}"
  assert_out_has 'refusing an unusable browser origin' "bad-origin ${bad}"
  assert_no_patch "bad-origin ${bad}"
  assert_no_kubectl_calls "bad-origin ${bad}"
done

# ---- 10. Missing deployment is a loud failure, not a silent success --------
export TEST_CURRENT_ORIGIN='http://localhost:3001'
export TEST_MISSING_DEPLOYMENT=true
run_sync missing-deployment --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 1 'missing-deployment'
assert_out_has 'apply the minikube overlay before syncing' 'missing-deployment'
assert_log_has 'get deployment external-rest-api -n profiles' 'missing-deployment probes the profile deployment'
assert_no_patch 'missing-deployment'
assert_every_call_used_context 'missing-deployment'
export TEST_MISSING_DEPLOYMENT=false

# ---- 11. Dry run never mutates -------------------------------------------
run_sync dry-run --context "${PROFILE}" --ports-env "${PORTS_ENV}" --dry-run
assert_rc 0 'dry-run'
assert_out_has "Profile UI origin: ${EXPECTED_ORIGIN}" 'dry-run'
assert_out_has "External REST API URL: ${EXPECTED_EXTERNAL_REST_API_URL}" 'dry-run'
assert_out_has "RPC proxy URL: ${EXPECTED_RPC_PROXY_URL}" 'dry-run'
assert_out_has 'Dry run complete; cluster unchanged' 'dry-run'
assert_no_patch 'dry-run'
assert_log_get_only 'dry-run'

# ---- 12. An explicit ports path must exist ------------------------------
run_sync explicit-missing --context "${PROFILE}" --ports-env "${TMP_DIR}/does-not-exist.env"
assert_rc 1 'explicit-missing'
assert_out_has 'profile ports file does not exist' 'explicit-missing'
assert_no_kubectl_calls 'explicit-missing'

# ---- 13. Guard: a control-plane copy on another origin fails loud, read-only --
GUARD_READS=(
  'get configmap control-api-config -n control-plane'
  'get configmap clerum-channel-reader-config -n channels'
  'get deployment control-api -n control-plane'
  'get deployment host-context-controller -n control-plane'
  'get deployment workflow-recipes -n control-plane'
)
assert_guard_read_everything() {
  local label="$1" needle
  for needle in "${GUARD_READS[@]}"; do
    assert_log_has "${needle}" "${label} reads ${needle}"
  done
  assert_log_has 'evenfire\.ai/profile-ui-origin' "${label} reads the origin annotation"
}
assert_guard_read_nothing() {
  local label="$1" needle
  for needle in "${GUARD_READS[@]}"; do
    if grep -Fq -- "${needle}" "${LOG_FILE}"; then
      fail "${label}: unexpected guard read '${needle}'"
    fi
  done
  ok
}
assert_no_control_plane_write() {
  local label="$1"
  if grep -E ' (patch|apply|rollout|scale|annotate|set|delete|edit|replace|label) ' "${LOG_FILE}" |
    grep -Eq -- '-n (control-plane|channels)|namespace=(control-plane|channels)|(control-api|host-context-controller|workflow-recipes|control-api-config|clerum-channel-reader-config)( |$)'; then
    fail "${label}: the guard wrote to control-plane or channels"
  fi
  ok
}
assert_no_era_write() {
  local label="$1"
  assert_no_patch "${label}"
  [[ ! -f "${STATE_DIR}/rollout-status" ]] || fail "${label}: unexpected external-rest-api rollout wait"
  ok
}
era_drift() {
  export TEST_CURRENT_ORIGIN='http://localhost:3001'
  export TEST_CURRENT_PROFILE_UI_BASE='http://127.0.0.1:3001'
  export TEST_CURRENT_PUBLIC_BASE='http://127.0.0.1:8091'
  export TEST_CURRENT_RPC_PROXY_BASE='http://127.0.0.1:8094'
}
era_aligned() {
  export TEST_CURRENT_ORIGIN="${EXPECTED_ORIGIN}"
  export TEST_CURRENT_PROFILE_UI_BASE="${EXPECTED_ORIGIN}"
  export TEST_CURRENT_PUBLIC_BASE="${EXPECTED_EXTERNAL_REST_API_URL}"
  export TEST_CURRENT_RPC_PROXY_BASE="${EXPECTED_RPC_PROXY_URL}"
}
cluster_aligned() {
  export TEST_S1="${EXPECTED_ORIGIN}" TEST_S6="${EXPECTED_ORIGIN}" TEST_S1A="${EXPECTED_ORIGIN}"
  unset TEST_S1A_CONTROL_API TEST_S1A_HCC TEST_S1A_WRC
}

# Every control-plane copy, misaligned one at a time, in the verify mode.
for stale in S1 S6 TEST_S1A_CONTROL_API TEST_S1A_HCC TEST_S1A_WRC; do
  cluster_aligned
  era_drift
  case "${stale}" in
    S1) export TEST_S1='http://127.0.0.1:3001'; expect='control-api-config' ;;
    S6) export TEST_S6='http://127.0.0.1:3001'; expect='clerum-channel-reader-config' ;;
    TEST_S1A_CONTROL_API) export TEST_S1A_CONTROL_API=''; expect='control-plane/control-api evenfire.ai' ;;
    TEST_S1A_HCC) export TEST_S1A_HCC='http://127.0.0.1:3001'; expect='control-plane/host-context-controller evenfire.ai' ;;
    TEST_S1A_WRC) export TEST_S1A_WRC='http://127.0.0.1:3001'; expect='control-plane/workflow-recipes evenfire.ai' ;;
  esac
  run_sync "guard-${stale}" --context "${PROFILE}" --ports-env "${PORTS_ENV}" --verify-cluster-origin
  assert_rc 1 "guard-${stale}"
  assert_out_has 'does not carry this branch' "guard-${stale}"
  assert_out_has "${expect}" "guard-${stale} names the stale copy"
  assert_out_has 'make minikube-deploy-all' "guard-${stale} prints the remedy"
  assert_guard_read_everything "guard-${stale}"
  assert_no_control_plane_write "guard-${stale}"
  assert_no_era_write "guard-${stale}"
  assert_every_call_used_context "guard-${stale}"
done
cluster_aligned

# ---- 14. Guard: an aligned render passes after the same reads, writing nothing --
era_drift
run_sync guard-aligned --context "${PROFILE}" --ports-env "${PORTS_ENV}" --verify-cluster-origin
assert_rc 0 'guard-aligned'
assert_out_has 'carry the branch Profile UI origin' 'guard-aligned'
assert_guard_read_everything 'guard-aligned'
assert_no_control_plane_write 'guard-aligned'
assert_no_era_write 'guard-aligned'
assert_every_call_used_context 'guard-aligned'

# ---- 15. The standalone target verifies before external-rest-api's own exit --
# An external-rest-api already on the branch origin must not hide a
# control-plane render that still carries another one.
era_aligned
export TEST_S1='http://127.0.0.1:3001'
run_sync standalone-era-aligned-s1-stale --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 1 'standalone-era-aligned-s1-stale'
assert_out_has 'does not carry this branch' 'standalone-era-aligned-s1-stale'
assert_log_has 'get configmap control-api-config -n control-plane' 'standalone-era-aligned-s1-stale reads S1'
assert_no_control_plane_write 'standalone-era-aligned-s1-stale'
cluster_aligned

# ---- 16. An applied overlay older than the generated patch is skipped --------
OLD_OVERLAY="${TMP_DIR}/old-overlay"
mkdir -p "${OLD_OVERLAY}"
grep -v 'patches/profile-ui-origin.yaml' "${ROOT}/deploy/overlays/minikube/kustomization.yaml" \
  >"${OLD_OVERLAY}/kustomization.yaml"
grep -q 'patches/k8s-api-ip.yaml' "${OLD_OVERLAY}/kustomization.yaml" ||
  fail 'old-overlay fixture lost the rest of the kustomization'
export TEST_S1='http://127.0.0.1:3001' TEST_S6='http://127.0.0.1:3001' TEST_S1A=''
era_drift
run_sync old-overlay --context "${PROFILE}" --ports-env "${PORTS_ENV}" \
  --verify-cluster-origin --overlay-dir "${OLD_OVERLAY}"
assert_rc 0 'old-overlay'
assert_out_has 'does not render patches/profile-ui-origin.yaml' 'old-overlay'
assert_guard_read_nothing 'old-overlay'
assert_no_era_write 'old-overlay'
# The same overlay through BRANCH_PROFILE_DEPLOY_DIR, the way full-setup and the
# upgrade lane point at a release tree.
mkdir -p "${TMP_DIR}/old-deploy/overlays"
cp -R "${OLD_OVERLAY}" "${TMP_DIR}/old-deploy/overlays/minikube"
run_sync_env old-overlay-deploy-dir "BRANCH_PROFILE_DEPLOY_DIR=${TMP_DIR}/old-deploy" \
  --context "${PROFILE}" --ports-env "${PORTS_ENV}" --verify-cluster-origin
assert_rc 0 'old-overlay-deploy-dir'
assert_out_has 'does not render patches/profile-ui-origin.yaml' 'old-overlay-deploy-dir'
assert_guard_read_nothing 'old-overlay-deploy-dir'
cluster_aligned

# ---- 17. Modes: what each flag writes and reads -------------------------------
# --write-era-only runs right after an apply: one external-rest-api patch, no
# control-plane read (the guard runs at the end of the deploy instead).
era_drift
export TEST_S1='http://127.0.0.1:3001'
run_sync write-era-only --context "${PROFILE}" --ports-env "${PORTS_ENV}" --write-era-only
assert_rc 0 'write-era-only'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL\",\"value\":\"${EXPECTED_ORIGIN}\"" 'write-era-only'
[[ "$(grep -c '^--context=[^ ]* patch ' "${LOG_FILE}")" == 1 ]] || fail 'write-era-only: expected exactly one patch'
ok
assert_log_has 'rollout status deployment/external-rest-api -n profiles' 'write-era-only waits for the rollout'
assert_guard_read_nothing 'write-era-only'
assert_every_call_used_context 'write-era-only'
cluster_aligned

# --verify-cluster-origin never writes, even with external-rest-api drifted.
era_drift
run_sync verify-only --context "${PROFILE}" --ports-env "${PORTS_ENV}" --verify-cluster-origin
assert_rc 0 'verify-only'
assert_out_has 'carry the branch Profile UI origin' 'verify-only'
assert_guard_read_everything 'verify-only'
assert_no_era_write 'verify-only'
if grep -Fq 'external-rest-api' "${LOG_FILE}"; then
  fail 'verify-only: must not touch profiles/external-rest-api'
fi
ok

# No flag: verify, then rewrite.
era_drift
run_sync both --context "${PROFILE}" --ports-env "${PORTS_ENV}"
assert_rc 0 'both'
assert_guard_read_everything 'both'
assert_patch_has "\"name\":\"EXTERNAL_REST_API_CORS_ORIGIN\",\"value\":\"${EXPECTED_ORIGIN}\"" 'both'
first_guard="$(grep -n 'get configmap control-api-config' "${LOG_FILE}" | head -1 | cut -d: -f1)"
first_patch="$(grep -n ' patch deployment external-rest-api' "${LOG_FILE}" | head -1 | cut -d: -f1)"
[[ -n "${first_guard}" && -n "${first_patch}" && "${first_guard}" -lt "${first_patch}" ]] ||
  fail 'both: the guard must run before the external-rest-api rewrite'
ok

run_sync exclusive --context "${PROFILE}" --ports-env "${PORTS_ENV}" --write-era-only --verify-cluster-origin
assert_rc 1 'exclusive'
assert_out_has 'mutually exclusive' 'exclusive'
assert_no_kubectl_calls 'exclusive'

# Without a branch profile every mode is the same no-op.
for mode in --write-era-only --verify-cluster-origin; do
  run_sync "non-branch${mode}" --context 'clerum-feature-noports' "${mode}"
  assert_rc 0 "non-branch${mode}"
  assert_out_has 'nothing to sync' "non-branch${mode}"
  assert_no_kubectl_calls "non-branch${mode}"
done

# ---- 18. A profile name that could forge a path or a line is refused --------
run_sync newline-profile --context "$(printf 'clerum-feat-cors-1234abcd\nclerum-dev')" --ports-env "${PORTS_ENV}" --dry-run
assert_rc 1 'newline-profile'
assert_out_has 'whitespace or control characters' 'newline-profile'
assert_no_kubectl_calls 'newline-profile'

ports_hash_after="$(shasum -a 256 "${PORTS_ENV}" | awk '{print $1}')"
[[ "${ports_hash_before}" == "${ports_hash_after}" ]] || fail 'persisted ports.env was rewritten'
ok

printf 'PASS: external REST browser origin follows the branch profile Profile UI (%s assertions)\n' "${ASSERTIONS}"
