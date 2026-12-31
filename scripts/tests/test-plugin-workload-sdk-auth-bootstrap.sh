#!/usr/bin/env bash

set -u

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/e2e/e2e-plugin-workload-sdk.sh"
E2E_LIB="$ROOT_DIR/scripts/e2e/e2e-lib.sh"
DOTENV_LIB="$ROOT_DIR/scripts/e2e/load-dotenv.sh"
ADMIN_CREDENTIAL_LIB="$ROOT_DIR/scripts/e2e/admin-credentials.sh"
ADMIN_LOGIN_LIB="$ROOT_DIR/scripts/lib/admin-login.sh"
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# shellcheck source-path=SCRIPTDIR
# shellcheck source=../e2e/e2e-lib.sh
source "$E2E_LIB"
# shellcheck source=../e2e/load-dotenv.sh
source "$DOTENV_LIB"
# shellcheck source=../e2e/admin-credentials.sh
source "$ADMIN_CREDENTIAL_LIB"
# shellcheck source=../lib/admin-login.sh
source "$ADMIN_LOGIN_LIB"

unset E2E_DISABLE_CANONICAL_DOTENV

FAIL=0

pass() { printf 'PASS: %s\n' "$1"; }
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  FAIL=1
}

# Load only the production auth helpers. Sourcing the complete E2E gate would
# run cluster operations, while copying the functions here would let the test
# drift from the behavior it is intended to protect.
awk '
  /^is_local_default_operator_context\(\)/ { capture = 1 }
  capture { print }
  capture && /^}/ { exit }
' "$SCRIPT" >"$TMP_ROOT/auth-helpers.sh"

awk '
  /^# ─── control-api admin helpers/ { capture = 1 }
  capture && /^# session_curl / { exit }
  capture { print }
' "$SCRIPT" >>"$TMP_ROOT/auth-helpers.sh"

# shellcheck source=/dev/null
source "$TMP_ROOT/auth-helpers.sh"

for helper in \
  is_local_default_operator_context \
  operator_session_gate; do
  if declare -F "$helper" >/dev/null; then
    pass "production auth block exposes $helper"
  else
    fail "production auth block does not expose $helper"
  fi
done

reset_auth_environment() {
  unset E2E_ADMIN_TOKEN E2E_ADMIN_PASSWORD ADMIN_PASSWORD ADMIN_PASS TEST_ADMIN_PASSWORD
  unset KUBECONTEXT E2E_KUBECONTEXT E2E_K8S_CONTEXT
  E2E_ALLOWED_CONTEXTS='minikube,clerum-test'
}

set_test_context() {
  KUBECONTEXT=$1
  # shellcheck disable=SC2034
  E2E_KUBECONTEXT=$1
}

gate_status() {
  operator_session_gate >/dev/null 2>&1
  printf '%s' "$?"
}

if declare -F is_local_default_operator_context >/dev/null; then
  for context in \
    clerum-test \
    clerum-codex-auth-bootstrap-deadbeef \
    clerum-cursor-auth-bootstrap-deadbeef \
    clerum-detached-auth-bootstrap-deadbeef; do
    reset_auth_environment
    set_test_context "$context"
    if is_local_default_operator_context "$KUBECONTEXT"; then
      pass "$context qualifies for the local credential default"
    else
      fail "$context did not qualify for the local credential default"
    fi
  done
fi

# The sign-in of the production block against a pod that answers like control-api.
assert_operator_sign_in() { # <legacy|canonical> <the body that has to arrive> <email address>
  local accounts=$1 expected=$2 sent="$TMP_ROOT/sign-in-$1" result
  result="$(
    reset_auth_environment
    set_test_context 'clerum-test'
    # shellcheck disable=SC2030,SC2034 # read by the production block
    RESOLVED_ADMIN_PASSWORD='007d8 fixture"$value\!' ADMIN_EMAIL=$3 CONTROL_NS=control-plane E2E_ADMIN_USERNAME=''
    # shellcheck disable=SC2329
    control_api_pod() { printf 'control-api-fixture'; }
    # shellcheck disable=SC2329
    kctl() {
      local asked
      asked="$(cat)"
      printf '%s\n' "$*" >>"$sent.arguments"
      # The opening parentheses are for bash 3.2, which otherwise ends "$( )" at the first one.
      case "$(jq -r '.method + " " + .url' <<<"$asked")" in
        ('GET http://localhost:8090/api/v1/admin/auth/capabilities')
          printf '200 \n{"identityMode":"%s","setup":"done"}' "$accounts"
          ;;
        ('POST http://localhost:8090/api/v1/admin/auth/login')
          jq -cS '.body | fromjson' <<<"$asked" >"$sent"
          printf '200 fixture-session\n{"me":{}}'
          ;;
        (*) return 1 ;;
      esac
    }
    ensure_operator_session 2>&1 && printf '%s' "$E2E_ADMIN_TOKEN"
  )"
  if [[ "$result" == fixture-session && "$(cat "$sent")" == "$expected" ]]; then
    pass "the operator signs in with $accounts accounts, and the password arrives unchanged"
  else
    fail "the operator sign-in with $accounts accounts: got '$result'"
  fi
  if grep -Fq 'exec -i control-api-fixture -n control-plane -- node -e' "$sent.arguments" &&
     ! grep -Fq 007d8 "$sent.arguments"; then
    pass "the password is in no argument of kubectl with $accounts accounts"
  else
    fail "the arguments of kubectl with $accounts accounts are not the expected ones"
  fi
}

assert_operator_sign_in legacy '{"password":"007d8 fixture\"$value\\!","username":"admin"}' ''
assert_operator_sign_in canonical '{"email":"admin@example.test","password":"007d8 fixture\"$value\\!"}' admin@example.test

if declare -F operator_session_gate >/dev/null; then
  # shellcheck disable=SC2329
  ensure_operator_session() { return 0; }

  reset_auth_environment
  set_test_context 'clerum-codex-auth-bootstrap-deadbeef'
  status="$(gate_status)"
  if [[ "$status" == '0' ]]; then
    pass 'successful acquisition returns success from the operator session gate'
  else
    fail "successful acquisition returned $status instead of 0"
  fi

  # shellcheck disable=SC2329
  ensure_operator_session() { return 1; }

  for context in clerum-codex-auth-bootstrap-deadbeef gke_staging_audit; do
    reset_auth_environment
    set_test_context "$context"
    status="$(gate_status)"
    if [[ "$status" == '1' ]]; then
      pass "failed acquisition on $context fails instead of skipping"
    else
      fail "failed acquisition on $context returned $status instead of 1"
    fi
  done
fi

if declare -F is_local_default_operator_context >/dev/null; then
  for context in \
    example-production-deadbeef \
    clerum-codex-production-deadbeef \
    clerum-staging-audit-deadbeef \
    clerum-gke-dev-deadbeef; do
    reset_auth_environment
    set_test_context "$context"
    # shellcheck disable=SC2034
    E2E_ALLOWED_CONTEXTS="minikube,clerum-test,$KUBECONTEXT"
    if is_local_default_operator_context "$KUBECONTEXT"; then
      fail "$context qualified for the local default"
    else
      pass "$context never qualifies for the local credential default"
    fi
  done
fi

awk '
  /^# ─── authorized happy path/ { capture = 1 }
  capture && /^header "Admin grant guardrails"/ { exit }
  capture { print }
' "$SCRIPT" >"$TMP_ROOT/auth-call-site.sh"
if grep -Eq 'exit[[:space:]]+0|[Ss]kipping authenticated' "$TMP_ROOT/auth-call-site.sh"; then
  fail 'authenticated gate call site can still convert missing authentication into success'
else
  pass 'authenticated gate call site has no successful skip path'
fi

# shellcheck disable=SC2016
if grep -En 'jq .*--arg[[:space:]]+(p|password|admin_password)([[:space:]]|$)|jq .*--arg[[:space:]]+[^[:space:]]+[[:space:]]+"?\$admin_password' "$SCRIPT"; then
  fail 'operator password is passed through a jq command argument'
else
  pass 'operator password is not passed through jq command arguments'
fi

if grep -En '^[[:space:]]*export[[:space:]]+(E2E_ADMIN_TOKEN|[A-Z_]*ADMIN[A-Z_]*(COOKIE|TOKEN))([[:space:]]|$)' "$SCRIPT"; then
  fail 'auto-acquired admin session material is exported'
else
  pass 'auto-acquired admin session material is not exported'
fi

if grep -En "kctl exec.*\\\$(E2E_ADMIN_TOKEN|[A-Z_]*ADMIN[A-Z_]*(COOKIE|TOKEN)|session_cookie)|^[[:space:]]*'[^']*\\\$(E2E_ADMIN_TOKEN|[A-Z_]*ADMIN[A-Z_]*(COOKIE|TOKEN)|session_cookie)" "$SCRIPT"; then
  fail 'admin session material is passed as a kubectl/node process argument'
else
  pass 'admin session material is not passed as a kubectl/node process argument'
fi

assert_admin_resolution_contract() {
  local main_repo="$TMP_ROOT/main-repo"
  local worktree="$TMP_ROOT/branch-worktree"
  local canonical_main_repo
  local resolved

  git init -q -b main "$main_repo"
  git -C "$main_repo" config user.name 'E2E Contract Test'
  git -C "$main_repo" config user.email 'e2e-contract@example.invalid'
  printf '%s\n' fixture >"$main_repo/tracked.txt"
  git -C "$main_repo" add tracked.txt
  git -C "$main_repo" commit -q -m fixture
  git -C "$main_repo" worktree add -q -b credential-test "$worktree"
  canonical_main_repo="$(cd "$main_repo" && pwd -P)"

  printf '%s\n' \
    'ADMIN_PASSWORD=canonical-fixture-value' \
    'TEST_ADMIN_PASSWORD=canonical-secondary-value' \
    'E2E_ADMIN_PASSWORD=canonical-e2e-alias-value' \
    'E2E_DOTENV_SENTINEL=canonical-fixture-value' \
    >"$main_repo/.env"
  printf '%s\n' 'ADMIN_PASSWORD=worktree-decoy-value' >"$worktree/.env"

  if [[ "$(dotenv_canonical_root "$worktree")" == "$canonical_main_repo/.env" ]]; then
    pass 'worktree resolution prefers the primary checkout .env through git-common-dir'
  else
    fail 'worktree resolution did not find the primary checkout .env'
  fi

  # shellcheck disable=SC2034 # consumed through intentional indirect expansion
  E2E_ADMIN_PASSWORD='process-e2e-value'
  # shellcheck disable=SC2034 # consumed through intentional indirect expansion
  ADMIN_PASSWORD='process-admin-value'
  # shellcheck disable=SC2034 # consumed through intentional indirect expansion
  TEST_ADMIN_PASSWORD='process-test-value'
  resolved="$(e2e_resolve_admin_password "$worktree" 'fallback-value')"
  if [[ "$resolved" == 'canonical-fixture-value' ]]; then
    pass 'canonical .env wins over every explicit process alias'
  else
    fail 'canonical .env did not win over the process environment'
  fi

  E2E_DISABLE_CANONICAL_DOTENV=true
  unset E2E_DOTENV_SENTINEL
  if [[ -z "$(dotenv_canonical_root "$worktree")" ]] &&
     dotenv_load_canonical_root "$worktree" && [[ -z "${E2E_DOTENV_SENTINEL+x}" ]]; then
    pass 'isolated test mode does not load the canonical .env'
  else
    fail 'isolated test mode exposed the canonical .env'
  fi
  resolved="$(e2e_resolve_admin_password "$worktree" 'fallback-value')"
  if [[ "$resolved" == 'process-e2e-value' ]]; then
    pass 'isolated test mode resolves an explicit process credential'
  else
    fail 'isolated test mode did not use the process credential'
  fi
  E2E_DISABLE_CANONICAL_DOTENV=false
  if [[ "$(dotenv_canonical_root "$worktree")" == "$canonical_main_repo/.env" ]]; then
    pass 'the explicit false setting retains canonical .env resolution'
  else
    fail 'the explicit false setting disabled canonical .env resolution'
  fi
  unset E2E_DISABLE_CANONICAL_DOTENV

  printf '%s\n' 'TEST_ADMIN_PASSWORD=canonical-test-only' >"$main_repo/.env"
  resolved="$(e2e_resolve_admin_password "$worktree" 'fallback-value')"
  if [[ "$resolved" == 'canonical-test-only' ]]; then
    pass 'a canonical TEST_ADMIN_PASSWORD wins over an inherited E2E_ADMIN_PASSWORD'
  else
    fail 'canonical TEST_ADMIN_PASSWORD was shadowed by a process alias'
  fi

  rm -f "$main_repo/.env"
  resolved="$(e2e_resolve_admin_password "$worktree" 'fallback-value')"
  if [[ "$resolved" == 'process-e2e-value' ]]; then
    pass 'explicit aliases are used when the canonical .env has no admin value'
  else
    fail 'explicit alias precedence is incorrect without a canonical value'
  fi

  unset E2E_ADMIN_PASSWORD
  resolved="$(e2e_resolve_admin_password "$worktree" 'fallback-value')"
  if [[ "$resolved" == 'process-admin-value' ]]; then
    pass 'ADMIN_PASSWORD is retained when no higher-precedence value exists'
  else
    fail 'ADMIN_PASSWORD was overwritten by a lower-precedence value or fallback'
  fi

  unset ADMIN_PASSWORD TEST_ADMIN_PASSWORD ADMIN_PASS
  resolved="$(e2e_resolve_admin_password "$worktree" 'fallback-value')"
  if [[ "$resolved" == 'fallback-value' ]]; then
    pass 'the local fallback is used only when no configured value exists'
  else
    fail 'fallback resolution failed when every configured value was absent'
  fi
}

assert_missing_canonical_dotenv_is_optional() {
  local no_env_repo="$TMP_ROOT/no-canonical-env"
  mkdir -p "$no_env_repo"
  if (set -e; dotenv_load_canonical_root "$no_env_repo"); then
    pass 'missing canonical .env leaves documented defaults available'
  else
    fail 'missing canonical .env aborts the bootstrap under set -e'
  fi
}

assert_admin_resolution_contract
assert_missing_canonical_dotenv_is_optional

if grep -Fq 'ADMIN_PASSWORD="${E2E_ADMIN_PASSWORD:-changeme123!}"' "$ROOT_DIR/scripts/minikube/full-setup.sh"; then
  fail 'full-setup still overwrites the canonical admin password with the fallback'
else
  pass 'full-setup no longer overwrites a configured admin password'
fi

GENERATOR="$ROOT_DIR/scripts/minikube/generate-keys.sh"
if grep -Fq 'hashSync(process.env.ADMIN_PASSWORD, 12)' "$GENERATOR" &&
   grep -Fq "ADMIN_HASH='\$2b\$12\$9QdfGGp5KYg8osGa1n0.DuwQiB1RopCWIDJhmsuK4ygjTmIT8pvgy'" "$GENERATOR"; then
  pass 'admin bootstrap hash follows ADMIN_PASSWORD and keeps the fallback only for an absent value'
else
  fail 'admin bootstrap hash can still ignore the configured ADMIN_PASSWORD'
fi

if grep -Fq 'E2E_HARD_MAX_GATE_SECONDS=600' "$SCRIPT" &&
   grep -Fq 'E2E_GATE_MAX_SECONDS="${E2E_GATE_MAX_SECONDS:-600}"' "$SCRIPT" &&
   grep -Fq 'E2E_HARD_MAX_PHASE_WAIT_SECONDS=180' "$SCRIPT" &&
   grep -Fq 'E2E_HARD_MAX_POLL_INTERVAL_SECONDS=5' "$SCRIPT" &&
   grep -Fq 'validate_bounded_seconds E2E_GATE_MAX_SECONDS' "$SCRIPT" &&
   grep -Fq 'validate_bounded_seconds TIMEOUT_POD' "$SCRIPT"; then
  pass 'Plugin Workload SDK E2E rejects human-scale waits before creating resources'
else
  fail 'Plugin Workload SDK E2E lacks fail-closed wait ceilings'
fi

make_line="$(make -n MINIKUBE_PROFILE=clerum-codex-context-test test-e2e-plugin-workload-sdk 2>&1 || true)"
if [[ "$make_line" == *'KUBECONTEXT="${KUBECONTEXT:-clerum-codex-context-test}"'* ]]; then
  pass 'Plugin Workload SDK Make target propagates the explicit branch context'
else
  fail 'Plugin Workload SDK Make target lost the explicit branch context'
fi

if [[ "$make_line" != *'KUBECONTEXT="${KUBECONTEXT:-${E2E_KUBECONTEXT:-}}"'* ]]; then
  pass 'Plugin Workload SDK Make target does not fall back to global kubectl context'
else
  fail 'Plugin Workload SDK Make target still permits global kubectl context fallback'
fi

# USER_REF is placed in SQL, JSON, sed and grep patterns after it is set. Run the
# production is_uuid function and the block that sets and checks USER_REF, with
# the database lookup and the logging stubbed. Fixed-string anchors keep BSD awk
# and GNU awk on the same lines.
awk '
  index($0, "is_uuid()") == 1 { capture = 1 }
  capture { print }
  capture && $0 == "}" { exit }
' "$SCRIPT" >"$TMP_ROOT/is-uuid.sh"

# shellcheck disable=SC2016 # the anchors are literal script text
awk -v start='USER_REF="${E2E_SDK_USER_REF:-' -v stop='ok "SDK clientNotifications userRef targets' '
  index($0, start) == 1 { capture = 1 }
  capture { print }
  capture && index($0, stop) == 1 { exit }
' "$SCRIPT" >"$TMP_ROOT/user-ref-block.sh"

if [[ -s "$TMP_ROOT/is-uuid.sh" ]]; then
  pass 'production script exposes is_uuid'
else
  fail 'production script does not expose is_uuid'
fi

if [[ -s "$TMP_ROOT/user-ref-block.sh" ]]; then
  pass 'production script exposes the USER_REF block'
else
  fail 'production script does not expose the USER_REF block'
fi

# shellcheck disable=SC2016 # literal script text
if grep -Fq 'is_uuid "$USER_REF"' "$TMP_ROOT/user-ref-block.sh"; then
  pass 'the USER_REF block checks the value with is_uuid'
else
  fail 'the USER_REF block does not check the value with is_uuid'
fi

# Arguments: set|unset, the E2E_SDK_USER_REF value, the resolver stub output.
# Sets user_ref_output and user_ref_status.
run_user_ref_block() {
  user_ref_output="$(
    # shellcheck disable=SC2034 # read by the sourced block
    E2E_DESKTOP_USER_EMAIL='desktop-user@example.invalid'
    if [[ "$1" == set ]]; then
      # shellcheck disable=SC2034 # read by the sourced block
      E2E_SDK_USER_REF=$2
    else
      unset E2E_SDK_USER_REF
    fi
    RESOLVER_OUTPUT=$3
    # shellcheck disable=SC2329 # called by the sourced block
    resolve_e2e_desktop_user_id() { printf '%s' "$RESOLVER_OUTPUT"; }
    # shellcheck disable=SC2329 # called by the sourced block
    ok() { printf 'OK-REACHED\n'; }
    # shellcheck disable=SC2329 # called by the sourced block
    fail() { printf 'FAIL-CALLED: %s\n' "$1"; }
    # shellcheck source=/dev/null
    source "$TMP_ROOT/is-uuid.sh"
    # shellcheck source=/dev/null
    source "$TMP_ROOT/user-ref-block.sh"
  )"
  user_ref_status=$?
}

user_ref_uuid='3f6c2a1e-8b4d-4c7a-9e2f-0d1b5a6c7e8f'
user_ref_uuid_upper='3F6C2A1E-8B4D-4C7A-9E2F-0D1B5A6C7E8F'

run_user_ref_block set "$user_ref_uuid" ''
if [[ "$user_ref_status" == 0 && "$user_ref_output" == *OK-REACHED* && "$user_ref_output" != *FAIL-CALLED* ]]; then
  pass 'U-1 a lowercase UUID userRef runs the block to its last line'
else
  fail "U-1 a lowercase UUID userRef did not reach the end of the block (exit $user_ref_status)"
fi

run_user_ref_block set "$user_ref_uuid_upper" ''
if [[ "$user_ref_status" == 0 && "$user_ref_output" == *OK-REACHED* && "$user_ref_output" != *FAIL-CALLED* ]]; then
  pass 'U-2 an uppercase UUID userRef runs the block to its last line'
else
  fail "U-2 an uppercase UUID userRef did not reach the end of the block (exit $user_ref_status)"
fi

user_ref_injection="x' OR '1'='1"
run_user_ref_block set "$user_ref_injection" ''
if [[ "$user_ref_status" == 1 && "$user_ref_output" == *FAIL-CALLED* && "$user_ref_output" != *OK-REACHED* &&
      "$user_ref_output" != *"$user_ref_injection"* ]]; then
  pass 'U-3 a quoted SQL injection userRef fails before use without printing the value'
else
  fail "U-3 a quoted SQL injection userRef was not rejected without printing the value (exit $user_ref_status)"
fi

run_user_ref_block set "${user_ref_uuid}'; DROP TABLE x; --" ''
if [[ "$user_ref_status" == 1 && "$user_ref_output" == *FAIL-CALLED* && "$user_ref_output" != *OK-REACHED* ]]; then
  pass 'U-4 a UUID followed by SQL fails before use'
else
  fail "U-4 a UUID followed by SQL was not rejected (exit $user_ref_status)"
fi

run_user_ref_block set "zz${user_ref_uuid}" ''
if [[ "$user_ref_status" == 1 && "$user_ref_output" == *FAIL-CALLED* && "$user_ref_output" != *OK-REACHED* ]]; then
  pass 'U-5 a prefixed UUID fails before use'
else
  fail "U-5 a prefixed UUID was not rejected (exit $user_ref_status)"
fi

run_user_ref_block unset '' ''
if [[ "$user_ref_status" == 1 && "$user_ref_output" == *'FAIL-CALLED: could not resolve desktop user id'* &&
      "$user_ref_output" != *OK-REACHED* ]]; then
  pass 'U-6 an unset userRef with no resolved user fails with the resolve message'
else
  fail "U-6 an unset userRef with no resolved user did not fail with the resolve message (exit $user_ref_status)"
fi

run_user_ref_block set '' "$user_ref_uuid"
if [[ "$user_ref_status" == 0 && "$user_ref_output" == *OK-REACHED* && "$user_ref_output" != *FAIL-CALLED* ]]; then
  pass 'U-7 an empty userRef falls back to the resolved UUID'
else
  fail "U-7 an empty userRef did not fall back to the resolved UUID (exit $user_ref_status)"
fi

exit "$FAIL"
