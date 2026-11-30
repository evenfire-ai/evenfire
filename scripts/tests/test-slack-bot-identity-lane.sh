#!/usr/bin/env bash
# Runs the Slack bot identity lane's argument, environment and dry-run paths
# under /bin/bash and under the first bash on PATH, with a kubectl stub first
# on PATH that records each call and exits 99, so no case can reach a cluster.
# Also checks the Makefile target and the image the fake provider reuses.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
LANE="$ROOT/scripts/e2e/e2e-slack-bot-identity.sh"
MANIFESTS="$ROOT/scripts/e2e/fake-slack-provider/manifests.yaml"
TELEGRAM_DEPLOYMENT="$ROOT/deploy/overlays/minikube/fake-telegram/deployment.yaml"
MAKEFILE="$ROOT/Makefile"
CONTEXT='clerum-slack-lane-0123abcd'

passed=0
failed=0
pass() { passed=$((passed + 1)); echo "PASS: $*"; }
fail() { failed=$((failed + 1)); echo "FAIL: $*" >&2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/slack-lane-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/bin" "$WORK/evidence"
cat >"$WORK/bin/kubectl" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >>"$KUBECTL_STUB_LOG"
exit 99
STUB
chmod +x "$WORK/bin/kubectl"

shells='/bin/bash'
path_bash="$(command -v bash)"
if [ "$(cd "$(dirname "$path_bash")" && pwd -P)/$(basename "$path_bash")" != /bin/bash ]; then
  shells="$shells $path_bash"
fi

# run_case <shell> <expected exit> <expected output fragment> <stub calls> [env...] -- [args...]
run_case() {
  local shell="$1" want_rc="$2" want_text="$3" want_calls="$4" rc=0 calls
  shift 4
  local envs=()
  while [ "$1" != -- ]; do
    envs+=("$1")
    shift
  done
  shift
  : >"$WORK/kubectl.log"
  env -i HOME="$HOME" PATH="$WORK/bin:$PATH" KUBECTL_STUB_LOG="$WORK/kubectl.log" \
    ${envs[@]+"${envs[@]}"} "$shell" "$LANE" ${@+"$@"} >"$WORK/out.txt" 2>&1 || rc=$?
  calls="$(awk 'END { print NR }' "$WORK/kubectl.log")"
  local label="$shell $* (${envs[*]:-no env})"
  if [ "$rc" -ne "$want_rc" ]; then
    fail "$label: exit $rc, expected $want_rc"
    sed 's/^/    /' "$WORK/out.txt" >&2
  elif ! grep -Fq -- "$want_text" "$WORK/out.txt"; then
    fail "$label: output lacks '$want_text'"
    sed 's/^/    /' "$WORK/out.txt" >&2
  elif [ "$calls" -ne "$want_calls" ]; then
    fail "$label: kubectl called $calls time(s), expected $want_calls"
  else
    pass "$label"
  fi
}

GOOD_ENV="KUBECONTEXT=$CONTEXT MINIKUBE_PROFILE=$CONTEXT T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 SLACK_LANE_EVIDENCE_DIR=$WORK/evidence"
for shell in $shells; do
  # shellcheck disable=SC2086 # GOOD_ENV is a list of assignments.
  {
    run_case "$shell" 0 'usage: e2e-slack-bot-identity.sh' 0 -- --help
    run_case "$shell" 2 'unknown argument: --bogus' 0 $GOOD_ENV -- --bogus
    run_case "$shell" 2 'KUBECONTEXT is required' 0 -- --dry-run
    run_case "$shell" 2 'is not a generated branch-scoped context' 0 \
      KUBECONTEXT=minikube MINIKUBE_PROFILE=minikube -- --dry-run
    run_case "$shell" 2 'is not a generated branch-scoped context' 0 \
      KUBECONTEXT=clerum-prod-0123abcd MINIKUBE_PROFILE=clerum-prod-0123abcd -- --dry-run
    run_case "$shell" 2 'MINIKUBE_PROFILE must equal KUBECONTEXT' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE=clerum-other-0123abcd -- --dry-run
    run_case "$shell" 2 'T2_HEALTHCHECK_KILL_GRACE_SECONDS must be 300' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=30 \
      SLACK_LANE_EVIDENCE_DIR="$WORK/evidence" -- --dry-run
    run_case "$shell" 2 'SLACK_LANE_EVIDENCE_DIR must be an absolute path' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 \
      SLACK_LANE_EVIDENCE_DIR=evidence -- --dry-run
    run_case "$shell" 2 'SLACK_LANE_EVIDENCE_DIR does not exist' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 \
      SLACK_LANE_EVIDENCE_DIR="$WORK/missing" -- --dry-run
    run_case "$shell" 0 'replay 19 deliveries in 7 scenarios' 0 $GOOD_ENV -- --dry-run
    run_case "$shell" 0 'expect 7 Provider Event line(s) in channel-reader-chatllm' 0 $GOOD_ENV -- --dry-run
    run_case "$shell" 0 'dry run: no cluster call made' 0 $GOOD_ENV -- --dry-run
    # A real run stops at the first cluster read, which the stub refuses, and
    # the exit trap makes no call because the lane created nothing.
    run_case "$shell" 2 'cannot read deployment/control-api' 1 $GOOD_ENV --
  }
  if grep -Fq -- "--context $CONTEXT -n control-plane get deployment control-api" "$WORK/kubectl.log"; then
    pass "$shell: the first cluster call names the literal context"
  else
    fail "$shell: the first cluster call was '$(cat "$WORK/kubectl.log")'"
  fi
done

fake_image="$(awk '$1 == "image:" { print $2; exit }' "$MANIFESTS")"
telegram_image="$(awk '$1 == "image:" { print $2; exit }' "$TELEGRAM_DEPLOYMENT")"
if [ -n "$fake_image" ] && [ "$fake_image" = "$telegram_image" ]; then
  pass "the fake provider reuses the fake-telegram image $fake_image"
else
  fail "fake provider image '$fake_image' differs from fake-telegram image '$telegram_image'"
fi

target="$(awk '/^minikube-t2-slack-bot-identity:/ { on = 1 } on && /^$/ { exit } on' "$MAKEFILE")"
# shellcheck disable=SC2016 # Match literal Makefile source.
for fragment in \
  'bash scripts/tests/test-slack-bot-identity-lane.sh' \
  'node --test scripts/tests/slack-bot-identity-lane.test.mjs' \
  "T2_HEALTHCHECK_COMMAND='KUBECONTEXT=\"\$\$T2_CONTEXT\" MINIKUBE_PROFILE=\"\$\$T2_PROFILE\" bash scripts/e2e/e2e-slack-bot-identity.sh'" \
  'T2_HEALTHCHECK_TIMEOUT_SECONDS=900 T2_HEALTHCHECK_KILL_GRACE_SECONDS=300' \
  '$(MAKE) minikube-t2'; do
  if printf '%s\n' "$target" | grep -Fq -- "$fragment"; then
    pass "Makefile target has: $fragment"
  else
    fail "Makefile target lacks: $fragment"
  fi
done

total=$((passed + failed))
echo "slack bot identity lane static test: $passed passed, $failed failed, $total total"
[ "$total" -gt 0 ] || { echo 'FAIL: no case ran' >&2; exit 1; }
[ "$failed" -eq 0 ]
