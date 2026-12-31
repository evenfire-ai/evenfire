#!/usr/bin/env bash
# The E2E scripts that change data, started with the wrong cluster, address or registry:
# they have to stop before their first call. Hermetic: kubectl, curl and sleep are stand-ins
# that write down how they are called.
# scripts/tests/e2e-safe-target.test.mjs does the same for the TypeScript tests.
# Runs the scripts in the bash that starts it, so run it once with /bin/bash of macOS too.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(cd -- "$(mktemp -d)" && pwd -P)"
FINISHED=''
stop() {
  rm -rf -- "${TMP:?}"
  # The bash of macOS ends with 0 here after an unset variable stopped the test.
  [ -n "$FINISHED" ] || exit 1
}
trap stop EXIT

CALLS="$TMP/calls"
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$CALLS" "$TMP/out"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; tail -n 25 "$file" >&2; }
  done
  exit 1
}

mkdir -p "$TMP/bin"
cat >"$TMP/bin/kubectl" <<'STUB'
#!/bin/bash
printf 'kubectl %s\n' "$*" >>"$CALLS"
case "$*" in
  'config current-context')
    context="$(cat "$CURRENT_CONTEXT_FILE")"
    [ -n "$context" ] || exit 1
    echo "$context"
    # Somebody else selects another context right after the script has looked.
    echo selected-meanwhile >"$CURRENT_CONTEXT_FILE" ;;
  *CLERUM_REGISTRY_URL*) [ "$FIXTURE_REGISTRY" != unreadable ] && printf '%s\n' "$FIXTURE_REGISTRY" ;;
  *' -o name'*) echo fixture/e2e-old ;;
  *app=control-postgres*) echo postgres-fixture ;;
  *cluster-info* | *' get '*) exit 1 ;;
esac
STUB
cat >"$TMP/bin/curl" <<'STUB'
#!/bin/bash
printf 'curl %s\n' "$*" >>"$CALLS"
exit 7
STUB
printf '#!/bin/bash\n' >"$TMP/bin/sleep"
for program in make docker minikube gcloud; do
  printf '#!/bin/bash\nprintf "%%s\\n" "%s $*" >>"$CALLS"\nexit 97\n' "$program" >"$TMP/bin/$program"
done
chmod +x "$TMP/bin/"*

LOCAL='http://localhost'
REMOTE='https://control-api.example.com'
IN_CLUSTER='http://registry-api.registry.svc.cluster.local'
PUBLIC='https://registry.example.com'
FOREIGN='gke_example_zone_fixture'

SCRIPTS='
scripts/e2e/e2e-registry-lifecycle.sh
scripts/e2e/e2e-registry-install.sh
scripts/e2e/e2e-registry-publish-update-remove.sh
scripts/e2e/e2e-registry-decoupling.sh
scripts/e2e/e2e-workflow-triggers.sh
scripts/smoke-workflow-grants.sh
tests/e2e/benchmark/setup/configure-benchmark.sh'
if [ "${BASH_VERSINFO[0]}" -ge 4 ]; then
  SCRIPTS="$SCRIPTS
scripts/e2e/e2e-custom-coordinator-sdk.sh"
else
  echo 'SKIP: e2e-custom-coordinator-sdk.sh needs bash 4 (declare -A)'
fi

# run <script> <context> <control-api> <registry of control-api> [VARIABLE=value...]
run() {
  local script=$1 context=$2 address=$3 registry=$4 current=$2
  shift 4
  case "$script" in
    *-lifecycle.sh) ;; # its addresses are fixed
    *-benchmark.sh) ;; # it has no address
    *-install.sh) current=not-asked; set -- "KUBECTL_CONTEXT=$context" "CONTROL_API_BASE_URL=$address" "$@" ;;
    *-publish-update-remove.sh)
      set -- "CONTROL_API_BASE_URL=$address" CONTROL_API_ADMIN_PASSWORD=fixture "$@" ;;
    *-decoupling.sh) set -- "CONTROL_API=$address" "REGISTRY_API=$LOCAL" "$@" ;;
    *-triggers.sh)
      current=not-asked
      set -- "K8S_CONTEXT=$context" "E2E_CONTROL_API_URL=$address" "E2E_EXTERNAL_REST_API_URL=$LOCAL" \
        E2E_ADMIN_PASSWORD=fixture E2E_INTERNAL_CONTROL_JWT_WRC_HMAC_SECRET=fixture "$@" ;;
    */smoke-*) current=not-asked; set -- "CTX=$context" "CONTROL_API=$address" "$@" ;;
    *-coordinator-sdk.sh) set -- "E2E_CONTROL_API_URL=$address" "$@" ;;
  esac
  : >"$CALLS"
  printf '%s\n' "$current" >"$TMP/current"
  STATUS=0
  env -i PATH="$TMP/bin:$PATH" HOME="$TMP" TMPDIR="$TMP" KUBECONFIG=/dev/null CALLS="$CALLS" \
    CURRENT_CONTEXT_FILE="$TMP/current" FIXTURE_REGISTRY="$registry" "$@" \
    "$BASH" "$ROOT/$script" ${ARGUMENT:-} >"$TMP/out" 2>&1 </dev/null || STATUS=$?
}

# Looking at the selected context and at the registry address changes nothing.
other_calls() { grep -vE '^kubectl (config current-context$|.*CLERUM_REGISTRY_URL)' "$CALLS" || true; }

refused() { # <what> [text of the message]
  [ "$STATUS" -ne 0 ] || fail "$1: ended with 0"
  [ -z "$(other_calls)" ] || fail "$1: went on"
  grep -q "Refusing to run E2E.*${2:-}" "$TMP/out" || fail "$1: no message with '${2:-}'"
}
went_on() { # <what>
  [ -n "$(other_calls)" ] || fail "$1: did not go on"
  ! grep '^kubectl' "$CALLS" | grep -vE '^kubectl (config current-context$|.*--context[= ]clerum-test )' ||
    fail "$1: a kubectl call does not name the checked context"
}

for script in $SCRIPTS; do
  name=${script##*/}
  run "$script" "$FOREIGN" "$LOCAL" "$IN_CLUSTER"
  refused "$name, foreign context" "context '$FOREIGN'"
  # No permission for an address opens a cluster. The publishing script needs none then.
  if [ "$name" != e2e-registry-publish-update-remove.sh ]; then
    run "$script" "$FOREIGN" "$LOCAL" "$IN_CLUSTER" E2E_ALLOW_REMOTE=1
    refused "$name, foreign context with E2E_ALLOW_REMOTE" "context '$FOREIGN'"
  fi
  run "$script" clerum-test "$LOCAL" "$IN_CLUSTER"
  went_on "$name, local"

  case "$name" in
    *-lifecycle.sh | *-publish-update-remove.sh | *-decoupling.sh | *-coordinator-sdk.sh | *-benchmark.sh)
      run "$script" '' "$LOCAL" "$IN_CLUSTER"
      refused "$name, no context" 'context is empty' ;;
  esac
  if [ "$name" != e2e-registry-lifecycle.sh ] && [ "$name" != configure-benchmark.sh ]; then
    run "$script" clerum-test "$REMOTE" "$IN_CLUSTER"
    refused "$name, address elsewhere" 'is control-api.example.com'
    run "$script" clerum-test "$REMOTE" "$IN_CLUSTER" E2E_ALLOW_REMOTE=1
    went_on "$name, address elsewhere, allowed"
  fi
  case "$name" in
    *-lifecycle.sh | *-install.sh | *-publish-update-remove.sh)
      run "$script" clerum-test "$LOCAL" "$PUBLIC"
      refused "$name, public registry" 'the registry of control-api is registry.example.com'
      run "$script" clerum-test "$LOCAL" unreadable
      refused "$name, registry not readable" 'could not read which registry'
      run "$script" clerum-test "$LOCAL" "$PUBLIC" E2E_ALLOW_REMOTE=1
      went_on "$name, public registry, allowed" ;;
  esac
  echo "PASS: $name"
done

# It has far more calls than the stand-ins reach.
! grep -nE '^[^#]*\bkubectl ' "$ROOT/scripts/e2e/e2e-registry-lifecycle.sh" >&2 ||
  fail 'e2e-registry-lifecycle.sh calls kubectl without kctl'
! grep -nE '^[^#]*\bkubectl ' "$ROOT/tests/e2e/benchmark/setup/configure-benchmark.sh" | grep -vE '^[0-9]+: *echo ' >&2 ||
  fail 'configure-benchmark.sh calls kubectl without kctl'
run scripts/e2e/e2e-registry-lifecycle.sh clerum-test "$LOCAL" "$IN_CLUSTER"
grep -q '^kubectl --context clerum-test delete ' "$CALLS" || fail 'the stand-in does not show a deletion'
run scripts/e2e/e2e-registry-decoupling.sh clerum-test "$LOCAL" "$IN_CLUSTER" "REGISTRY_API=$PUBLIC"
refused 'decoupling, public registry' 'REGISTRY_API is registry.example.com'
run scripts/e2e/e2e-workflow-triggers.sh clerum-test "$LOCAL" "$IN_CLUSTER" "E2E_EXTERNAL_REST_API_URL=$REMOTE"
refused 'triggers, external-rest-api elsewhere' 'E2E_EXTERNAL_REST_API_URL is control-api.example.com'
ARGUMENT=--setup run scripts/e2e/e2e-workflow-triggers.sh "$FOREIGN" "$LOCAL" "$IN_CLUSTER"
refused 'triggers, --setup' "context '$FOREIGN'"
if [ "${BASH_VERSINFO[0]}" -ge 4 ]; then
  ARGUMENT=--cleanup-only run scripts/e2e/e2e-custom-coordinator-sdk.sh "$FOREIGN" "$LOCAL" "$IN_CLUSTER"
  refused 'coordinator, --cleanup-only' "context '$FOREIGN'"
fi
echo 'PASS: deletion, second addresses, setup and cleanup only'

# Addresses that only look local, and what the message says about them.
# shellcheck source=scripts/e2e/e2e-lib.sh
source "$ROOT/scripts/e2e/e2e-lib.sh"
unset E2E_ALLOW_REMOTE
port=8090
for address in "http://localhost" "http://localhost:$port" "https://127.0.0.1:$port/" "http://[::1]:$port/path"; do
  require_local_address FIXTURE "$address" || fail "refuses $address"
done
for address in '' localhost "localhost:$port" "ftp://localhost" "http://localhost.example.com" \
  "http://localhost@example.com" "http://localhost:$port@example.com" "http://127.0.0.1.example.com" \
  "http://example.com/localhost" "http://example.com#http://localhost" "http://localhost:$port example.com"; do
  ! require_local_address FIXTURE "$address" 2>/dev/null || fail "accepts '$address'"
done
message="$(require_local_address FIXTURE "https://user:fixture-secret@example.com/path" 2>&1 || true)"
case "$message" in
  *fixture-secret*) fail 'the message shows the password of the address' ;;
  *'FIXTURE is example.com,'*) ;;
  *) fail "unexpected message: $message" ;;
esac
! E2E_ALLOW_REMOTE=yes require_local_address FIXTURE "$REMOTE" 2>/dev/null || fail 'E2E_ALLOW_REMOTE=yes allows'
echo 'PASS: addresses'
FINISHED=1
