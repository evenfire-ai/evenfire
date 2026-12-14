#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════════
# Per-Host channel-reader RBAC isolation (fresh install)
# ═══════════════════════════════════════════════════════════════════════
#
# Proves on a real API server that host-context-controller (HCC) gives each
# Host's channel-reader its own identity, scoped to that Host's Secrets:
#
#   1. Host A's reader ServiceAccount may `get` the Secret of each of A's
#      CommunicationChannels that names its own one
#      (`cc-<channel>-credentials`), including a Secret that does not exist
#      yet, and may not `get` Host B's credentials Secret (and the reverse
#      for B).
#   2. Each reader pod runs as `channel-reader-<its host>`.
#   3. No reader Role (label clerum.io/component=channel-reader) has a
#      `secrets` rule without resourceNames.
#   4. The CommunicationChannel of Host A reports `SecretResolved`
#      True/SecretFound, False/SecretNotFound after its Secret is deleted,
#      and True/SecretFound again after the Secret is restored.
#   5. A CommunicationChannel of Host A that names Host B's credentials Secret
#      reports `SecretResolved` False/ReaderAccessNotGranted, and A's reader
#      still may not `get` that Secret.
#
# It covers a fresh install only: a fresh profile applies RBAC from
# deploy/base, so it holds no shared channel-reader ServiceAccount or Role.
#
# Run as the T2 health command: make minikube-t2-channel-reader-rbac
# Direct run: KUBECONTEXT=<branch-owned context> bash scripts/e2e/e2e-channel-reader-rbac-isolation.sh
#
# Env vars:
#   KUBECONTEXT  kubectl context (defaults to T2_CONTEXT, which T2 exports);
#                required, never the current context
#   TIMEOUT      per-wait timeout in seconds (default: 300)
#
# Fixtures it needs from the minikube overlay: Context `context1` in
# mcp-server and Secret `chatllm-api-keys` in mcp-host. Everything it creates
# carries a per-run suffix and is deleted on exit; the script ends only after
# HCC has deleted the Deployments of its two Hosts, or fails after TIMEOUT.
# ═══════════════════════════════════════════════════════════════════════

set -euo pipefail

KUBECONTEXT="${KUBECONTEXT:-${T2_CONTEXT:-}}"
TIMEOUT="${TIMEOUT:-300}"

if [ -z "$KUBECONTEXT" ]; then
  echo 'FAIL: set KUBECONTEXT (or run through make minikube-t2-channel-reader-rbac, which exports T2_CONTEXT)' >&2
  exit 2
fi
case "$TIMEOUT" in
  '' | *[!0-9]*)
    echo "FAIL: TIMEOUT must be plain digits, got '$TIMEOUT'" >&2
    exit 2
    ;;
esac

HOST_NS="mcp-host"
CHANNELS_NS="channels"
CONTEXT_REF="context1"
HOST_SECRET_REF="chatllm-api-keys"

RUN_ID="$(date +%s)-$$"
HOST_A="e2e-crrbac-a-${RUN_ID}"
HOST_B="e2e-crrbac-b-${RUN_ID}"
CC_A="e2e-crrbac-a-${RUN_ID}"
CC_A_MISSING="e2e-crrbac-a-${RUN_ID}-missing"
CC_A_FOREIGN="e2e-crrbac-a-${RUN_ID}-foreign"
CC_B="e2e-crrbac-b-${RUN_ID}"
# HCC grants a reader only the Secret named after its channel.
SECRET_A="cc-${CC_A}-credentials"
SECRET_A_MISSING="cc-${CC_A_MISSING}-credentials"
SECRET_B="cc-${CC_B}-credentials"
READER_A="channel-reader-${HOST_A}"
READER_B="channel-reader-${HOST_B}"

PASS=0
FAIL=0

kc() { kubectl --context "$KUBECONTEXT" "$@"; }
log() { echo "[channel-reader-rbac] $*"; }
ok() {
  PASS=$((PASS + 1))
  echo "  PASS - $*"
}
fail() {
  FAIL=$((FAIL + 1))
  echo "  FAIL - $*"
}
die() {
  echo "  FAIL - $*" >&2
  exit 1
}

# Waits until HCC has deleted the named Deployments of <namespace>. A failed
# read or an expired TIMEOUT returns 1.
wait_deployments_gone() {
  local ns="$1" deadline=$((SECONDS + TIMEOUT)) left
  shift
  while :; do
    if ! left="$(kc -n "$ns" get deployment "$@" --ignore-not-found -o name)"; then
      echo "  FAIL - cannot read Deployments of run ${RUN_ID} in ${ns}" >&2
      return 1
    fi
    [ -n "$left" ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "  FAIL - HCC did not delete in ${ns} within ${TIMEOUT}s: $(printf '%s' "$left" | tr '\n' ' ')" >&2
      return 1
    fi
    sleep 3
  done
}

# Every created object is deleted on exit. A failed delete is reported and
# turns a green run red, so a leftover fixture never goes unnoticed.
# `delete host` returns before HCC deletes the Host's Deployments, and the T2
# readiness check that follows this gate fails on any Deployment that is not
# Ready, so the cleanup ends only when they are gone.
cleanup() {
  local status=$? cleanup_failed=0
  set +e
  log "cleanup: deleting run ${RUN_ID} fixtures"
  kc -n "$CHANNELS_NS" delete communicationchannel "$CC_A" "$CC_A_MISSING" "$CC_A_FOREIGN" "$CC_B" --ignore-not-found || cleanup_failed=1
  kc -n "$CHANNELS_NS" delete secret "$SECRET_A" "$SECRET_B" --ignore-not-found || cleanup_failed=1
  if kc -n "$HOST_NS" delete host "$HOST_A" "$HOST_B" --ignore-not-found; then
    wait_deployments_gone "$HOST_NS" "$HOST_A" "$HOST_B" || cleanup_failed=1
    wait_deployments_gone "$CHANNELS_NS" "$READER_A" "$READER_B" || cleanup_failed=1
  else
    cleanup_failed=1
  fi
  if [ "$cleanup_failed" -ne 0 ]; then
    echo "  FAIL - cleanup of run ${RUN_ID} fixtures failed; delete them by hand" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  exit "$status"
}

# ─── Preconditions ───────────────────────────────────────────────────
log "context: ${KUBECONTEXT}"
kc get namespace "$CHANNELS_NS" >/dev/null || die "namespace ${CHANNELS_NS} not readable in context ${KUBECONTEXT}"
kc get namespace "$HOST_NS" >/dev/null || die "namespace ${HOST_NS} not readable in context ${KUBECONTEXT}"
kc -n mcp-server get context "$CONTEXT_REF" >/dev/null || die "Context ${CONTEXT_REF} missing in mcp-server"
kc -n "$HOST_NS" get secret "$HOST_SECRET_REF" >/dev/null || die "Secret ${HOST_SECRET_REF} missing in ${HOST_NS}"
kc get crd communicationchannels.clerum.io \
  -o jsonpath='{.spec.versions[0].schema.openAPIV3Schema.properties.status.properties.conditions.type}' \
  | grep -qx array || die "CommunicationChannel CRD does not declare status.conditions; apply ./charts/clerum-crds/crds/"

trap cleanup EXIT

# ─── Fixtures ────────────────────────────────────────────────────────
host_yaml() {
  cat <<YAML
apiVersion: clerum.io/v1alpha1
kind: Host
metadata:
  name: $1
  namespace: ${HOST_NS}
  labels:
    e2e.clerum.io/suite: channel-reader-rbac
    e2e.clerum.io/run: "${RUN_ID}"
spec:
  host: $1
  contextRef: ${CONTEXT_REF}
  secretRef: ${HOST_SECRET_REF}
  model:
    provider: openai
    name: e2e-channel-reader-rbac
YAML
}

# Synthetic credentials: the reader never reaches a provider, because the
# CommunicationChannels below enable no medium.
secret_yaml() {
  cat <<YAML
apiVersion: v1
kind: Secret
metadata:
  name: $1
  namespace: ${CHANNELS_NS}
type: Opaque
stringData:
  telegram-bot-token: fixture-not-a-real-telegram-token
YAML
}

cc_yaml() {
  cat <<YAML
apiVersion: clerum.io/v1alpha1
kind: CommunicationChannel
metadata:
  name: $1
  namespace: ${CHANNELS_NS}
spec:
  hostRef: $2
  credentialsSecretRef:
    name: $3
YAML
}

log "creating Hosts ${HOST_A}, ${HOST_B} with their Secrets and CommunicationChannels"
secret_yaml "$SECRET_A" | kc apply -f - >/dev/null
secret_yaml "$SECRET_B" | kc apply -f - >/dev/null
host_yaml "$HOST_A" | kc apply -f - >/dev/null
host_yaml "$HOST_B" | kc apply -f - >/dev/null
cc_yaml "$CC_A" "$HOST_A" "$SECRET_A" | kc apply -f - >/dev/null
cc_yaml "$CC_A_MISSING" "$HOST_A" "$SECRET_A_MISSING" | kc apply -f - >/dev/null
cc_yaml "$CC_A_FOREIGN" "$HOST_A" "$SECRET_B" | kc apply -f - >/dev/null
cc_yaml "$CC_B" "$HOST_B" "$SECRET_B" | kc apply -f - >/dev/null

wait_for_object() {
  local kind="$1" name="$2" deadline=$((SECONDS + TIMEOUT))
  until kc -n "$CHANNELS_NS" get "$kind" "$name" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || die "${kind} ${CHANNELS_NS}/${name} not created within ${TIMEOUT}s"
    sleep 3
  done
}

# Prints the resourceNames of every rule of Role <reader> whose resources
# include secrets, sorted by Python, one per line.
role_secret_names() {
  kc -n "$CHANNELS_NS" get role "$1" -o json | python3 -I -c '
import json, sys
names = []
for rule in json.load(sys.stdin).get("rules") or []:
    if "secrets" in (rule.get("resources") or []):
        names.extend(rule.get("resourceNames") or [])
print("\n".join(sorted(names)))
'
}

# Waits until Role <reader> grants exactly the given Secret names. HCC can
# create the Role from a snapshot taken before the CommunicationChannels
# arrive (no secrets rule); the grant follows in a later reconcile.
wait_role_grants() {
  local reader="$1" deadline=$((SECONDS + TIMEOUT)) expected observed
  shift
  expected="$(python3 -I -c 'import sys; print("\n".join(sorted(sys.argv[1:])))' "$@")"
  while :; do
    observed="$(role_secret_names "$reader")"
    [ "$observed" != "$expected" ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "  FAIL - Role ${CHANNELS_NS}/${reader} secrets grant: want [$(printf '%s' "$expected" | tr '\n' ' ')], got [$(printf '%s' "$observed" | tr '\n' ' ')] after ${TIMEOUT}s" >&2
      kc -n "$CHANNELS_NS" get role "$reader" -o yaml >&2
      exit 1
    fi
    sleep 3
  done
}

# Waits until Deployment <reader> asks for one replica. A Deployment HCC wrote
# from a snapshot with no CommunicationChannels has replicas 0, and
# `rollout status` reports a 0-replica Deployment as rolled out.
wait_deployment_desired() {
  local reader="$1" deadline=$((SECONDS + TIMEOUT)) replicas
  while :; do
    replicas="$(kc -n "$CHANNELS_NS" get deployment "$reader" -o jsonpath='{.spec.replicas}')"
    [ "$replicas" != 1 ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "  FAIL - Deployment ${CHANNELS_NS}/${reader} spec.replicas: want 1, got '${replicas}' after ${TIMEOUT}s" >&2
      kc -n "$CHANNELS_NS" get deployment "$reader" -o wide >&2
      exit 1
    fi
    sleep 3
  done
}

for reader in "$READER_A" "$READER_B"; do
  wait_for_object serviceaccount "$reader"
  wait_for_object role "$reader"
  wait_for_object rolebinding "$reader"
  wait_for_object deployment "$reader"
done

# Existence is not enough: wait for the state HCC writes once it has seen the
# CommunicationChannels. Exact equality is also the liveness witness for the
# `no` verdicts on Host A's and Host B's own Secrets below: each Role was
# written for the channels that name their own Secret before a denial is read.
# It says nothing about CC_A_FOREIGN, because Host A's Role is the same before
# and after HCC sees that channel; its SecretResolved condition is the witness.
wait_role_grants "$READER_A" "$SECRET_A" "$SECRET_A_MISSING"
wait_role_grants "$READER_B" "$SECRET_B"
for reader in "$READER_A" "$READER_B"; do
  wait_deployment_desired "$reader"
done

# Liveness witness: both reader Deployments run before any verdict is read.
for reader in "$READER_A" "$READER_B"; do
  kc -n "$CHANNELS_NS" rollout status "deployment/${reader}" --timeout="${TIMEOUT}s" \
    || die "Deployment ${CHANNELS_NS}/${reader} not Ready within ${TIMEOUT}s"
done
ok "Deployments ${READER_A} and ${READER_B} are Ready"

# ─── Secret access per reader identity ───────────────────────────────
expect_can_i() {
  local reader="$1" secret="$2" want="$3" got
  got="$(kc auth can-i get "secret/${secret}" -n "$CHANNELS_NS" \
    --as="system:serviceaccount:${CHANNELS_NS}:${reader}" || true)"
  if [ "$got" = "$want" ]; then
    ok "${reader} get secret/${secret}: ${got}"
  else
    fail "${reader} get secret/${secret}: want ${want}, got '${got}'"
  fi
}

expect_can_i "$READER_A" "$SECRET_A" yes
expect_can_i "$READER_A" "$SECRET_A_MISSING" yes
expect_can_i "$READER_A" "$SECRET_B" no
expect_can_i "$READER_B" "$SECRET_B" yes
expect_can_i "$READER_B" "$SECRET_A" no

# ─── Pod identity ────────────────────────────────────────────────────
for host in "$HOST_A" "$HOST_B"; do
  pods="$(kc -n "$CHANNELS_NS" get pods -l "app=channel-reader,clerum.io/host=${host}" \
    -o jsonpath='{range .items[*]}{.metadata.name}={.spec.serviceAccountName}{"\n"}{end}')"
  if [ -z "$pods" ]; then
    fail "no channel-reader pod for Host ${host}"
    continue
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    if [ "${line#*=}" = "channel-reader-${host}" ]; then
      ok "pod ${line%%=*} runs as channel-reader-${host}"
    else
      fail "pod ${line%%=*} runs as '${line#*=}', want channel-reader-${host}"
    fi
  done <<EOF
$pods
EOF
done

# ─── No reader Role grants every Secret ──────────────────────────────
roles_json="$(kc -n "$CHANNELS_NS" get roles -l clerum.io/component=channel-reader -o json)"
role_report="$(printf '%s' "$roles_json" | python3 -I -c '
import json, sys
roles = json.load(sys.stdin)["items"]
print("roles=%d" % len(roles))
for role in roles:
    for rule in role.get("rules") or []:
        resources = rule.get("resources") or []
        if ("secrets" in resources or "*" in resources) and not rule.get("resourceNames"):
            print("unscoped=%s" % role["metadata"]["name"])
')"
role_count="$(printf '%s\n' "$role_report" | sed -n 's/^roles=//p')"
if [ "${role_count:-0}" -ge 2 ]; then
  ok "${role_count} reader Roles inspected"
else
  fail "expected at least 2 reader Roles, found '${role_count:-0}'"
fi
unscoped="$(printf '%s\n' "$role_report" | sed -n 's/^unscoped=//p')"
if [ -z "$unscoped" ]; then
  ok "no reader Role has a secrets rule without resourceNames"
else
  fail "reader Roles with an unscoped secrets rule: $(echo "$unscoped" | tr '\n' ' ')"
fi

# ─── SecretResolved condition on Host A's CommunicationChannel ───────
condition_of() {
  kc -n "$CHANNELS_NS" get communicationchannel "$1" \
    -o jsonpath='{range .status.conditions[?(@.type=="SecretResolved")]}{.status}/{.reason}{end}'
}

wait_condition() {
  local cc="$1" want="$2" deadline=$((SECONDS + TIMEOUT)) got=""
  while :; do
    got="$(condition_of "$cc")"
    [ "$got" != "$want" ] || break
    if [ "$SECONDS" -ge "$deadline" ]; then
      fail "${cc} SecretResolved: want ${want}, got '${got}' after ${TIMEOUT}s"
      return 0
    fi
    sleep 3
  done
  ok "${cc} SecretResolved ${got}"
}

wait_condition "$CC_A" True/SecretFound
wait_condition "$CC_A_MISSING" False/SecretNotFound

# The condition proves HCC processed the channel that names Host B's Secret, so
# the denial read after it is HCC's verdict on that reference.
wait_condition "$CC_A_FOREIGN" False/ReaderAccessNotGranted
expect_can_i "$READER_A" "$SECRET_B" no

log "deleting Secret ${SECRET_A}"
kc -n "$CHANNELS_NS" delete secret "$SECRET_A" >/dev/null
wait_condition "$CC_A" False/SecretNotFound

log "restoring Secret ${SECRET_A}"
secret_yaml "$SECRET_A" | kc apply -f - >/dev/null
wait_condition "$CC_A" True/SecretFound

# ─── Verdict ─────────────────────────────────────────────────────────
log "passed=${PASS} failed=${FAIL}"
if [ "$PASS" -eq 0 ]; then
  echo "FAIL: no check ran" >&2
  exit 1
fi
[ "$FAIL" -eq 0 ] || exit 1
log "channel-reader RBAC isolation: PASS"
