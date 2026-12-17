#!/usr/bin/env bash
set -u

FAIL=0

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

assert_generate_keys_creates_output_dir() {
  local tmp project stubbin
  tmp="$(mktemp -d)"
  project="$tmp/project"
  stubbin="$tmp/bin"

  mkdir -p "$project/scripts/minikube" "$stubbin"
  cp scripts/minikube/generate-keys.sh "$project/scripts/minikube/generate-keys.sh"
  chmod +x "$project/scripts/minikube/generate-keys.sh"

  cat > "$stubbin/kubectl" <<'STUB'
#!/usr/bin/env bash
if [[ "${1:-}" == "--context=clerum-test" ]]; then
  shift
fi
if [[ "${1:-}" == "get" && "${2:-}" == "secret" ]]; then
  # No Secret exists yet: real kubectl prints nothing and exits 0 under
  # --ignore-not-found, and fails with NotFound otherwise.
  [[ "$*" == *"--ignore-not-found"* ]] && exit 0
  echo "Error from server (NotFound): secrets \"${3:-}\" not found" >&2
  exit 1
fi
if [[ "${1:-}" == "apply" ]]; then
  exit 0
fi
exit 0
STUB
  chmod +x "$stubbin/kubectl"

  if PATH="$stubbin:$PATH" \
     "$project/scripts/minikube/generate-keys.sh" >/dev/null 2>&1; then
    if [[ ! -f "$project/deploy/minikube/secrets/jwt-signing-keys.yaml" ]]; then
      fail "generate-keys did not create jwt-signing-keys.yaml"
    elif ! grep -q "CONTROL_API_OAUTH_STATE_HMAC_SECRET" "$project/deploy/minikube/secrets/jwt-signing-keys.yaml"; then
      fail "generate-keys output missing CONTROL_API_OAUTH_STATE_HMAC_SECRET"
    elif ! grep -q "CONTROL_API_OAUTH_ENCRYPTION_KEY" "$project/deploy/minikube/secrets/jwt-signing-keys.yaml"; then
      fail "generate-keys output missing CONTROL_API_OAUTH_ENCRYPTION_KEY"
    elif ! grep -q "TRACING_APPROVAL_PROMPT_HISTORY_ENCRYPTION_KEY" "$project/deploy/minikube/secrets/jwt-signing-keys.yaml"; then
      fail "generate-keys output missing prompt-history encryption key"
    elif ! grep -q "SESSION_CATALOG_TITLE_ENCRYPTION_KEY" "$project/deploy/minikube/secrets/jwt-signing-keys.yaml"; then
      fail "generate-keys output missing session catalog title encryption key"
    elif ! grep -q "name: control-ui-secrets" "$project/deploy/minikube/secrets/jwt-signing-keys.yaml"; then
      fail "generate-keys output missing control-ui-secrets"
    elif ! grep -q "CONTROL_UI_PUBLIC_TOKEN_CSRF_SECRET" "$project/deploy/minikube/secrets/jwt-signing-keys.yaml"; then
      fail "generate-keys output missing CONTROL_UI_PUBLIC_TOKEN_CSRF_SECRET"
    else
      pass "generate-keys creates deploy/minikube/secrets in clean worktrees"
    fi
  else
    fail "generate-keys failed in clean-worktree test"
  fi

  rm -rf "$tmp"
}

assert_existing_secret_is_patched_once() {
  local tmp project stubbin state log
  tmp="$(mktemp -d)"
  project="$tmp/project"
  stubbin="$tmp/bin"
  state="$tmp/present-keys"
  log="$tmp/kubectl.log"
  mkdir -p "$state"

  mkdir -p "$project/scripts/minikube" "$stubbin"
  cp scripts/minikube/generate-keys.sh "$project/scripts/minikube/generate-keys.sh"
  chmod +x "$project/scripts/minikube/generate-keys.sh"

  cat > "$stubbin/kubectl" <<'STUB'
#!/usr/bin/env bash
if [[ "${1:-}" == "--context=clerum-test" ]]; then
  shift
fi
if [[ "${1:-}" == "get" && "${2:-}" == "secret" && "$*" == *"-o name"* ]]; then
  echo "secret/control-api-secrets"
  exit 0
fi
if [[ "${1:-}" == "get" && "${2:-}" == "secret" && "$*" == *"go-template"* ]]; then
  for arg in "$@"; do
    case "$arg" in
      *'index .data "'*)
        key="${arg#*index .data \"}"
        key="${key%%\"*}"
        [[ -f "$STUB_STATE/$key" ]] && printf 'present'
        ;;
    esac
  done
  exit 0
fi
if [[ "${1:-}" == "get" && "${2:-}" == "secret" && "${3:-}" == "control-ui-secrets" ]]; then
  exit 0
fi
if [[ "${1:-}" == "patch" && "${2:-}" == "secret" && "${3:-}" == "control-api-secrets" ]]; then
  for arg in "$@"; do
    case "$arg" in
      --patch-file=*)
        file="${arg#--patch-file=}"
        key="$(sed -e 's/^{"data":{"//' -e 's/".*//' "$file")"
        printf '%s %s\n' "$key" "$*" >> "$STUB_LOG"
        touch "$STUB_STATE/$key"
        ;;
    esac
  done
  exit 0
fi
exit 0
STUB
  chmod +x "$stubbin/kubectl"

  if PATH="$stubbin:$PATH" STUB_STATE="$state" STUB_LOG="$log" \
    "$project/scripts/minikube/generate-keys.sh" >/dev/null 2>&1 && \
    PATH="$stubbin:$PATH" STUB_STATE="$state" STUB_LOG="$log" \
    "$project/scripts/minikube/generate-keys.sh" >/dev/null 2>&1; then
    if [[ "$(wc -l < "$log" | tr -d ' ')" != "2" ]]; then
      fail "existing control-api secret was not patched exactly once per missing key"
    elif [[ "$(grep -c '^TRACING_APPROVAL_PROMPT_HISTORY_ENCRYPTION_KEY ' "$log")" != "1" ]]; then
      fail "prompt-history key was not repaired exactly once"
    elif [[ "$(grep -c '^SESSION_CATALOG_TITLE_ENCRYPTION_KEY ' "$log")" != "1" ]]; then
      fail "session catalog title key was not repaired exactly once"
    elif [[ "$(grep -c -- '--type=merge' "$log")" != "2" ]] || [[ "$(grep -c -- '--patch-file=' "$log")" != "2" ]]; then
      fail "encryption key repair did not use a merge patch file"
    else
      pass "existing control-api secret receives one idempotent repair per missing encryption key"
    fi
  else
    fail "generate-keys failed while repairing an existing control-api secret"
  fi

  rm -rf "$tmp"
}

# A fake kubectl that answers like the real one for a reachable cluster where
# control-api-secrets and control-ui-secrets exist, except that the reads named
# in $STUB_FAIL_READS ("existence", "control-api-data", "control-ui") fail the
# way an unreachable API server or a denied RBAC verb does. Every mutating verb
# is logged so the test can prove nothing was written.
write_read_failure_stub() {
  cat > "$1/kubectl" <<'STUB'
#!/usr/bin/env bash
if [[ "${1:-}" == "--context=clerum-test" ]]; then
  shift
fi
fails() { [[ " ${STUB_FAIL_READS:-} " == *" $1 "* ]]; }
unreachable() {
  echo 'The connection to the server 127.0.0.1:8443 was refused' >&2
  exit 1
}
case "${1:-}" in
  get)
    if [[ "${2:-}" == "secret" && "${3:-}" == "control-api-secrets" ]]; then
      if [[ "$*" == *"go-template"* ]]; then
        fails control-api-data && unreachable
        printf 'present'
        exit 0
      fi
      fails existence && unreachable
      echo "secret/control-api-secrets"
      exit 0
    fi
    if [[ "${2:-}" == "secret" && "${3:-}" == "control-ui-secrets" ]]; then
      fails control-ui && unreachable
      echo "secret/control-ui-secrets"
      exit 0
    fi
    exit 0
    ;;
  patch|apply|create|replace|delete)
    printf '%s\n' "$*" >> "$STUB_LOG"
    exit 0
    ;;
esac
exit 0
STUB
  chmod +x "$1/kubectl"
}

assert_read_failure_never_writes() {
  local failing_read="$1" description="$2" tmp project stubbin log status
  tmp="$(mktemp -d)"
  project="$tmp/project"
  stubbin="$tmp/bin"
  log="$tmp/kubectl-writes.log"
  : > "$log"

  mkdir -p "$project/scripts/minikube" "$stubbin"
  cp scripts/minikube/generate-keys.sh "$project/scripts/minikube/generate-keys.sh"
  chmod +x "$project/scripts/minikube/generate-keys.sh"
  write_read_failure_stub "$stubbin"

  PATH="$stubbin:$PATH" STUB_FAIL_READS="$failing_read" STUB_LOG="$log" \
    "$project/scripts/minikube/generate-keys.sh" --apply >/dev/null 2>&1
  status=$?

  if [[ "$status" == "0" ]]; then
    fail "${description}: generate-keys exited 0 after a failed Secret read"
  elif [[ -s "$log" ]]; then
    fail "${description}: generate-keys wrote to the cluster after a failed Secret read: $(tr '\n' ';' < "$log")"
  else
    pass "${description}: a failed Secret read aborts with zero cluster writes"
  fi

  rm -rf "$tmp"
}

assert_generic_cluster_generator_includes_session_catalog_key() {
  if grep -q 'SESSION_CATALOG_TITLE_ENCRYPTION_KEY=$(openssl rand -hex 32)' deploy/scripts/gen-jwt-keys.sh && \
     grep -q -- '--from-literal="SESSION_CATALOG_TITLE_ENCRYPTION_KEY=$SESSION_CATALOG_TITLE_ENCRYPTION_KEY"' deploy/scripts/gen-jwt-keys.sh; then
    pass "generic cluster key generator provisions session catalog title encryption"
  else
    fail "generic cluster key generator is missing session catalog title encryption provisioning"
  fi
}

assert_generic_cluster_generator_includes_prompt_key() {
  if grep -q 'TRACING_APPROVAL_PROMPT_HISTORY_ENCRYPTION_KEY=$(openssl rand -hex 32)' deploy/scripts/gen-jwt-keys.sh && \
     grep -q -- '--from-literal="TRACING_APPROVAL_PROMPT_HISTORY_ENCRYPTION_KEY=$TRACING_APPROVAL_PROMPT_HISTORY_ENCRYPTION_KEY"' deploy/scripts/gen-jwt-keys.sh; then
    pass "generic cluster key generator provisions prompt-history encryption"
  else
    fail "generic cluster key generator is missing prompt-history encryption provisioning"
  fi
}

assert_generate_keys_creates_output_dir
assert_existing_secret_is_patched_once
assert_generic_cluster_generator_includes_prompt_key
assert_generic_cluster_generator_includes_session_catalog_key
assert_read_failure_never_writes control-api-data "encryption key presence read"
assert_read_failure_never_writes existence "control-api-secrets existence read"
assert_read_failure_never_writes control-ui "control-ui-secrets existence read"

exit $FAIL
