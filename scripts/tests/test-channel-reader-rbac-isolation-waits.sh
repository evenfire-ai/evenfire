#!/usr/bin/env bash
# Runs scripts/e2e/e2e-channel-reader-rbac-isolation.sh under /bin/bash and
# under the first bash on PATH (when that is a different binary), with a
# stateful kubectl stub first on PATH, so no case can reach a cluster.
#
# The stub plays HCC converging late: a reader Role is first written with no
# secrets rule and its Deployment with replicas 0, as HCC does when its Host
# snapshot holds no CommunicationChannels yet. The Role advances only on
# `get role <reader> -o json` and the replica count only on
# `get deployment <reader> -o jsonpath={.spec.replicas}`, so the cases do not
# depend on how many existence reads the gate makes. `auth can-i`, `get pods`
# and `get roles -l` answer from the same simulated state without advancing it.
#
# Cases:
#   1. late convergence: exit 0, every verdict is read after the waits saw the
#      converged state, and reader A's second `auth can-i` on Host B's Secret
#      follows the condition of the channel of Host A that names it;
#   2. the Role never gets a secrets rule (TIMEOUT=1): exit 1 before any
#      `auth can-i`;
#   3. the Deployment stays at replicas 0 (TIMEOUT=1): exit 1 before any
#      `rollout status`;
#   4. reader A's Role grants one Secret too many (TIMEOUT=1): exit 1 before
#      any `auth can-i`;
#   5. the channel of Host A that names Host B's Secret reports
#      True/SecretFound (TIMEOUT=1): exit 1, naming that channel and the wanted
#      condition;
#   6. HCC never deletes the Deployments of the deleted Hosts (TIMEOUT=1): every
#      verdict passes and the gate still exits 1, naming the leftovers;
#   7. the Deployments cannot be read after the Hosts are deleted: exit 1 after
#      one read per namespace.
# Case 1 also checks that the cleanup polls both namespaces until the
# Deployments are gone.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
GATE="$ROOT/scripts/e2e/e2e-channel-reader-rbac-isolation.sh"
CONTEXT="crrbac-waits-stub-$$"
REAL_SLEEP="$(command -v sleep)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/crrbac-waits.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
STUB_BIN="$WORK/bin"
mkdir -p "$STUB_BIN"

cat >"$STUB_BIN/kubectl" <<'STUB'
#!/bin/bash
# kubectl stub: answers only the command lines the RBAC isolation gate sends.
set -u
state="$STUB_STATE"
printf '%s\n' "$*" >>"$state/calls.log"

unexpected() {
  printf '%s\n' "$*" >>"$state/unexpected.log"
  echo "kubectl-stub: unexpected invocation: $*" >&2
  exit 2
}

[ "${1:-}" = --context ] && [ "${2:-}" = "$STUB_CONTEXT" ] || unexpected "$@"
shift 2
ns=""
if [ "${1:-}" = -n ]; then
  ns="$2"
  shift 2
fi

counter() {
  if [ -f "$state/$1" ]; then cat "$state/$1"; else echo 0; fi
}
advance() {
  local n
  n=$(($(counter "$1") + 1))
  echo "$n" >"$state/$1"
  echo "$n"
}
remember_reader() {
  grep -qx "$1" "$state/readers" 2>/dev/null || echo "$1" >>"$state/readers"
}

# Secret names Role <reader> grants after <n> `get role <reader> -o json` reads.
granted_names() {
  local reader="$1" n="$2" host
  host="${reader#channel-reader-}"
  case "$STUB_MODE" in
    late) [ "$n" -gt 2 ] || return 0 ;;
    never) return 0 ;;
  esac
  case "$host" in
    e2e-crrbac-a-*)
      echo "cc-${host}-credentials"
      echo "cc-${host}-missing-credentials"
      [ "$STUB_MODE" != wrong ] || echo "cc-e2e-crrbac-b-${host#e2e-crrbac-a-}-credentials"
      ;;
    e2e-crrbac-b-*) echo "cc-${host}-credentials" ;;
  esac
}

# spec.replicas of Deployment <reader> after <m> replica reads.
replicas_of() {
  case "$STUB_MODE" in
    late) if [ "$2" -gt 2 ]; then echo 1; else echo 0; fi ;;
    replicas0) echo 0 ;;
    *) echo 1 ;;
  esac
}

# Answers `get deployment <a> <b> --ignore-not-found -o name`: HCC deletes the
# Deployments some time after `delete host` returned. Absent names print
# nothing with exit 0, as kubectl does.
leftover_deployments() {
  local n
  if [ ! -f "$state/hosts-deleted" ]; then
    unexpected "Deployments read before delete host"
  fi
  n="$(advance "gone-$1")"
  case "$STUB_MODE" in
    stuck) ;;
    unreadable)
      echo 'The connection to the server was refused' >&2
      exit 1
      ;;
    *) [ "$n" -le 2 ] || return 0 ;;
  esac
  printf 'deployment.apps/%s\n' "$2" "$3"
}

# A rbac.authorization.k8s.io/v1 Role as HCC writes it.
role_json() {
  local reader="$1" names joined rules
  names="$(granted_names "$reader" "$2")"
  rules='{"apiGroups":["clerum.io"],"resources":["communicationchannels"],"verbs":["list","watch"]}'
  if [ -n "$names" ]; then
    joined="$(printf '%s\n' "$names" | sed 's/.*/"&"/' | paste -sd, -)"
    rules="${rules},{\"apiGroups\":[\"\"],\"resources\":[\"secrets\"],\"verbs\":[\"get\"],\"resourceNames\":[${joined}]}"
  fi
  printf '{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"Role","metadata":{"name":"%s","namespace":"channels","labels":{"clerum.io/component":"channel-reader"}},"rules":[%s]}' \
    "$reader" "$rules"
}

case "$ns|${1:-}" in
  '|get')
    case "${2:-}|${3:-}" in
      namespace\|channels | namespace\|mcp-host) echo "namespace/$3" ;;
      crd\|communicationchannels.clerum.io) echo array ;;
      *) unexpected "$@" ;;
    esac
    ;;
  'mcp-server|get')
    [ "$*" = 'get context context1' ] || unexpected "$@"
    echo 'context1'
    ;;
  'mcp-host|get')
    case "$*" in
      'get secret chatllm-api-keys') echo 'chatllm-api-keys' ;;
      'get deployment e2e-crrbac-a-'*' e2e-crrbac-b-'*' --ignore-not-found -o name')
        leftover_deployments mcp-host "$3" "$4"
        ;;
      *) unexpected "$@" ;;
    esac
    ;;
  '|apply')
    [ "$*" = 'apply -f -' ] || unexpected "$@"
    manifest="$(cat)"
    if printf '%s\n' "$manifest" | grep -qx 'kind: Secret'; then
      name="$(printf '%s\n' "$manifest" | sed -n 's/^  name: //p')"
      case "$name" in cc-e2e-crrbac-a-*-credentials) : >"$state/secret-a" ;; esac
    fi
    ;;
  'channels|delete' | 'mcp-host|delete')
    for arg in "$@"; do
      case "$arg" in cc-e2e-crrbac-a-*-credentials) rm -f "$state/secret-a" ;; esac
    done
    [ "$ns|${2:-}" != 'mcp-host|host' ] || : >"$state/hosts-deleted"
    ;;
  'channels|get')
    kind="${2:-}"
    name="${3:-}"
    shift 3
    rest="$*"
    case "$kind|$rest" in
      serviceaccount\| | rolebinding\| | deployment\|) echo "$kind/$name" ;;
      role\|)
        remember_reader "$name"
        echo "role/$name"
        ;;
      role\|'-o json')
        remember_reader "$name"
        role_json "$name" "$(advance "role-$name")"
        ;;
      role\|'-o yaml') echo "role/$name: $(granted_names "$name" "$(counter "role-$name")" | tr '\n' ' ')" ;;
      deployment\|'-o jsonpath={.spec.replicas}') replicas_of "$name" "$(advance "deploy-$name")" ;;
      deployment\|channel-reader-e2e-crrbac-b-*' --ignore-not-found -o name')
        leftover_deployments channels "$name" "${rest%% *}"
        ;;
      deployment\|'-o wide') echo "$name replicas=$(replicas_of "$name" "$(counter "deploy-$name")")" ;;
      roles\|*)
        [ "$name" = -l ] && [ "$rest" = 'clerum.io/component=channel-reader -o json' ] || unexpected "$@"
        items=""
        while IFS= read -r reader; do
          [ -n "$reader" ] || continue
          items="${items:+$items,}$(role_json "$reader" "$(counter "role-$reader")")"
        done <"$state/readers"
        printf '{"items":[%s]}' "$items"
        ;;
      pods\|*)
        [ "$name" = -l ] || unexpected "$@"
        host="${rest%% *}"
        host="${host#app=channel-reader,clerum.io/host=}"
        reader="channel-reader-${host}"
        if [ "$(replicas_of "$reader" "$(counter "deploy-$reader")")" = 1 ]; then
          printf '%s-5d8f7c-x2k4p=%s\n' "$reader" "$reader"
        fi
        ;;
      communicationchannel\|*)
        case "$name" in
          *-missing) echo 'False/SecretNotFound' ;;
          *-foreign)
            if [ "$STUB_MODE" = foreign-found ]; then echo 'True/SecretFound'; else echo 'False/ReaderAccessNotGranted'; fi
            ;;
          *) if [ -f "$state/secret-a" ]; then echo 'True/SecretFound'; else echo 'False/SecretNotFound'; fi ;;
        esac
        ;;
      *) unexpected "$kind" "$name" "$rest" ;;
    esac
    ;;
  'channels|rollout')
    [ "${2:-}" = status ] || unexpected "$@"
    # kubectl reports a Deployment with 0 desired replicas as rolled out.
    echo "${3:-} successfully rolled out"
    ;;
  '|auth')
    [ "${2:-}" = can-i ] && [ "${3:-}" = get ] && [ "${5:-}" = -n ] && [ "${6:-}" = channels ] || unexpected "$@"
    secret="${4#secret/}"
    reader="${7#--as=system:serviceaccount:channels:}"
    if granted_names "$reader" "$(counter "role-$reader")" | grep -qx "$secret"; then
      echo yes
    else
      echo no
      exit 1
    fi
    ;;
  *) unexpected "$@" ;;
esac
STUB
chmod +x "$STUB_BIN/kubectl"

# The waits sleep 3 s between polls; the stub's state advances per read, not
# per second, so a short sleep keeps the cases fast without changing them.
cat >"$STUB_BIN/sleep" <<SLEEP
#!/bin/sh
exec "$REAL_SLEEP" 0.1
SLEEP
chmod +x "$STUB_BIN/sleep"

shells='/bin/bash'
path_bash="$(command -v bash)"
if [ "$(cd "$(dirname "$path_bash")" && pwd -P)/$(basename "$path_bash")" != /bin/bash ]; then
  shells="$shells $path_bash"
fi

passed=0
failed=0
cases=0
pass() {
  passed=$((passed + 1))
  echo "PASS: $*"
}
fail() {
  failed=$((failed + 1))
  echo "FAIL: $*" >&2
}

# Line number of the <nth> call-log line equal to <line>, or 0.
nth_line() {
  awk -v want="$2" -v nth="$3" '$0 == want { seen++; if (seen == nth) { print NR; found = 1; exit } } END { if (!found) print 0 }' "$1"
}
# Line number of the first call-log line containing <fragment>, or 0.
first_containing() {
  awk -v want="$2" 'index($0, want) { print NR; found = 1; exit } END { if (!found) print 0 }' "$1"
}
count_equal() {
  awk -v want="$2" '$0 == want { n++ } END { print n + 0 }' "$1"
}

# run_gate <shell> <mode> <timeout>: sets rc, out, err, log, reader_a, reader_b.
run_gate() {
  local shell="$1" mode="$2" timeout="$3" dir
  cases=$((cases + 1))
  dir="$WORK/$mode-$(basename "$shell")-$cases"
  mkdir -p "$dir/state"
  : >"$dir/state/calls.log"
  rc=0
  env PATH="$STUB_BIN:$PATH" STUB_STATE="$dir/state" STUB_MODE="$mode" STUB_CONTEXT="$CONTEXT" \
    KUBECONTEXT="$CONTEXT" TIMEOUT="$timeout" \
    "$shell" "$GATE" >"$dir/out" 2>"$dir/err" || rc=$?
  out="$dir/out"
  err="$dir/err"
  log="$dir/state/calls.log"
  reader_a="$(awk 'NF >= 2 && $(NF-1) == "serviceaccount" && index($NF, "channel-reader-e2e-crrbac-a-") == 1 { print $NF; exit }' "$log")"
  reader_b="$(awk 'NF >= 2 && $(NF-1) == "serviceaccount" && index($NF, "channel-reader-e2e-crrbac-b-") == 1 { print $NF; exit }' "$log")"
  if [ -s "$dir/state/unexpected.log" ]; then
    fail "[$shell $mode] the stub got calls it does not know: $(tr '\n' '|' <"$dir/state/unexpected.log")"
  fi
  if [ -z "$reader_a" ] || [ -z "$reader_b" ]; then
    fail "[$shell $mode] the gate never read both reader ServiceAccounts (rc=$rc): $(tail -n 5 "$err" | tr '\n' '|')"
    return 1
  fi
}

role_read() { printf -- '--context %s -n channels get role %s -o json' "$CONTEXT" "$1"; }
replicas_read() { printf -- '--context %s -n channels get deployment %s -o jsonpath={.spec.replicas}' "$CONTEXT" "$1"; }
# gone_read <namespace> <Deployment a> <Deployment b>
gone_read() { printf -- '--context %s -n %s get deployment %s %s --ignore-not-found -o name' "$CONTEXT" "$1" "$2" "$3"; }
# can_i_read <reader> <secret>
can_i_read() { printf -- '--context %s auth can-i get secret/%s -n channels --as=system:serviceaccount:channels:%s' "$CONTEXT" "$2" "$1"; }
# Fragment of every status read of CommunicationChannel <name>.
condition_read() { printf -- ' -n channels get communicationchannel %s -o ' "$1"; }

case_late_convergence() {
  local shell="$1" reader converged can_i rollout ready foreign secret_b denied
  run_gate "$shell" late 30 || return 0
  if [ "$rc" -eq 0 ] && grep -q 'channel-reader RBAC isolation: PASS' "$out"; then
    pass "[$shell late] the gate passes once HCC converges"
  else
    fail "[$shell late] want exit 0 and PASS, got rc=$rc: $(tail -n 8 "$out" "$err" | tr '\n' '|')"
  fi
  can_i="$(first_containing "$log" " auth can-i ")"
  rollout="$(first_containing "$log" " rollout status ")"
  for reader in "$reader_a" "$reader_b"; do
    if [ "$(count_equal "$log" "$(role_read "$reader")")" -gt 1 ]; then
      pass "[$shell late] the Role wait polled ${reader}"
    else
      fail "[$shell late] want more than one 'get role ${reader} -o json' read, got $(count_equal "$log" "$(role_read "$reader")")"
    fi
    converged="$(nth_line "$log" "$(role_read "$reader")" 3)"
    if [ "$converged" -gt 0 ] && [ "$can_i" -gt "$converged" ]; then
      pass "[$shell late] the first auth can-i (line $can_i) follows the first converged read of ${reader} (line $converged)"
    else
      fail "[$shell late] want the first auth can-i after the first converged read of ${reader}: can-i line $can_i, converged line $converged"
    fi
    ready="$(nth_line "$log" "$(replicas_read "$reader")" 3)"
    if [ "$ready" -gt 0 ] && [ "$rollout" -gt "$ready" ]; then
      pass "[$shell late] the first rollout status (line $rollout) follows replicas 1 on ${reader} (line $ready)"
    else
      fail "[$shell late] want the first rollout status after replicas 1 on ${reader}: rollout line $rollout, replicas-1 line $ready"
    fi
  done
  # The stub answers the converged condition on every read of this channel. The
  # first denial on Host B's Secret belongs to the block that follows the Role
  # waits, which prove nothing about this channel.
  foreign="${reader_a#channel-reader-}-foreign"
  secret_b="cc-${reader_b#channel-reader-}-credentials"
  converged="$(first_containing "$log" "$(condition_read "$foreign")")"
  denied="$(nth_line "$log" "$(can_i_read "$reader_a" "$secret_b")" 2)"
  if [ "$converged" -gt 0 ] && [ "$denied" -gt "$converged" ]; then
    pass "[$shell late] the second can-i of ${reader_a} on ${secret_b} (line $denied) follows the condition of ${foreign} (line $converged)"
  else
    fail "[$shell late] want a second can-i of ${reader_a} on ${secret_b} after the condition of ${foreign}: can-i line $denied, condition line $converged"
  fi
  expect_gone_reads "$shell" late 3
}

# expect_gone_reads <shell> <mode> <reads>: reads of the Deployments per
# namespace; an empty <reads> means at least one.
expect_gone_reads() {
  local shell="$1" mode="$2" want="$3" host_n reader_n
  host_n="$(count_equal "$log" "$(gone_read mcp-host "${reader_a#channel-reader-}" "${reader_b#channel-reader-}")")"
  reader_n="$(count_equal "$log" "$(gone_read channels "$reader_a" "$reader_b")")"
  if [ "$host_n" -ge 1 ] && [ "$reader_n" -ge 1 ] \
    && { [ -z "$want" ] || { [ "$host_n" -eq "$want" ] && [ "$reader_n" -eq "$want" ]; }; }; then
    pass "[$shell $mode] the cleanup read the Deployments: mcp-host ${host_n}, channels ${reader_n}"
  else
    fail "[$shell $mode] want ${want:-at least 1} Deployment reads per namespace in the cleanup, got mcp-host ${host_n}, channels ${reader_n}"
  fi
}

# expect_cleanup_failure <shell> <mode>: the verdicts pass, the gate exits 1.
expect_cleanup_failure() {
  local shell="$1" mode="$2"
  if [ "$rc" -eq 1 ] && grep -q 'channel-reader RBAC isolation: PASS' "$out"; then
    pass "[$shell $mode] every verdict passes and the gate exits 1"
  else
    fail "[$shell $mode] want PASS verdicts and exit 1, got rc=$rc: $(tail -n 8 "$out" "$err" | tr '\n' '|')"
  fi
  if grep -q 'FAIL - cleanup of run .* fixtures failed; delete them by hand' "$err"; then
    pass "[$shell $mode] stderr reports the failed cleanup"
  else
    fail "[$shell $mode] stderr lacks the cleanup verdict: $(tr '\n' '|' <"$err")"
  fi
}

case_deployments_never_deleted() {
  local shell="$1"
  run_gate "$shell" stuck 1 || return 0
  expect_cleanup_failure "$shell" stuck
  if grep -Fq "HCC did not delete in mcp-host within 1s: deployment.apps/${reader_a#channel-reader-} deployment.apps/${reader_b#channel-reader-}" "$err" \
    && grep -Fq "HCC did not delete in channels within 1s: deployment.apps/${reader_a} deployment.apps/${reader_b}" "$err"; then
    pass "[$shell stuck] stderr names the leftover Deployments of both namespaces"
  else
    fail "[$shell stuck] stderr lacks the leftover Deployments: $(tr '\n' '|' <"$err")"
  fi
  expect_gone_reads "$shell" stuck ''
}

case_deployments_unreadable() {
  local shell="$1"
  run_gate "$shell" unreadable 30 || return 0
  expect_cleanup_failure "$shell" unreadable
  expect_gone_reads "$shell" unreadable 1
}

# expect_role_timeout <shell> <mode> <observed set>
expect_role_timeout() {
  local shell="$1" mode="$2" observed="$3" host_a
  host_a="${reader_a#channel-reader-}"
  if [ "$rc" -eq 1 ]; then
    pass "[$shell $mode] the gate exits 1"
  else
    fail "[$shell $mode] want exit 1, got $rc"
  fi
  if grep -Fq "Role channels/${reader_a} secrets grant: want [cc-${host_a}-credentials cc-${host_a}-missing-credentials], got [${observed}]" "$err"; then
    pass "[$shell $mode] stderr names ${reader_a}, the expected and the observed set"
  else
    fail "[$shell $mode] stderr lacks the Role wait verdict: $(tr '\n' '|' <"$err")"
  fi
  if [ "$(count_equal "$log" "$(role_read "$reader_a")")" -ge 1 ]; then
    pass "[$shell $mode] witness: the Role wait read ${reader_a}"
  else
    fail "[$shell $mode] no 'get role ${reader_a} -o json' read: the Role wait did not run"
  fi
  if [ "$(first_containing "$log" " auth can-i ")" -eq 0 ]; then
    pass "[$shell $mode] no auth can-i was sent"
  else
    fail "[$shell $mode] auth can-i was sent before the Role converged"
  fi
}

case_role_never_converges() {
  run_gate "$1" never 1 || return 0
  expect_role_timeout "$1" never ''
}

case_wrong_grant() {
  local host_a
  run_gate "$1" wrong 1 || return 0
  host_a="${reader_a#channel-reader-}"
  expect_role_timeout "$1" wrong "cc-${host_a}-credentials cc-${host_a}-missing-credentials cc-${reader_b#channel-reader-}-credentials"
}

case_deployment_stays_at_zero() {
  local shell="$1"
  run_gate "$shell" replicas0 1 || return 0
  if [ "$rc" -eq 1 ]; then
    pass "[$shell replicas0] the gate exits 1"
  else
    fail "[$shell replicas0] want exit 1, got $rc"
  fi
  if grep -Fq "Deployment channels/${reader_a} spec.replicas: want 1, got '0'" "$err"; then
    pass "[$shell replicas0] stderr names ${reader_a} and the observed 0"
  else
    fail "[$shell replicas0] stderr lacks the replica wait verdict: $(tr '\n' '|' <"$err")"
  fi
  if [ "$(count_equal "$log" "$(replicas_read "$reader_a")")" -ge 1 ]; then
    pass "[$shell replicas0] witness: the replica wait read ${reader_a}"
  else
    fail "[$shell replicas0] no replica read of ${reader_a}: the replica wait did not run"
  fi
  if [ "$(first_containing "$log" " rollout status ")" -eq 0 ]; then
    pass "[$shell replicas0] no rollout status was sent"
  else
    fail "[$shell replicas0] rollout status was sent while replicas was 0"
  fi
}

case_foreign_ref_reported_found() {
  local shell="$1" foreign
  run_gate "$shell" foreign-found 1 || return 0
  foreign="${reader_a#channel-reader-}-foreign"
  if [ "$rc" -eq 1 ]; then
    pass "[$shell foreign-found] the gate exits 1"
  else
    fail "[$shell foreign-found] want exit 1, got $rc"
  fi
  if grep -Fq "FAIL - ${foreign} SecretResolved: want False/ReaderAccessNotGranted, got 'True/SecretFound'" "$out"; then
    pass "[$shell foreign-found] the output names ${foreign} and the wanted condition"
  else
    fail "[$shell foreign-found] the output lacks the condition verdict of ${foreign}: $(tail -n 8 "$out" "$err" | tr '\n' '|')"
  fi
  if [ "$(first_containing "$log" "$(condition_read "$foreign")")" -gt 0 ]; then
    pass "[$shell foreign-found] witness: the gate read the condition of ${foreign}"
  else
    fail "[$shell foreign-found] no condition read of ${foreign}: the wait did not run"
  fi
}

for shell in $shells; do
  case_late_convergence "$shell"
  case_role_never_converges "$shell"
  case_deployment_stays_at_zero "$shell"
  case_wrong_grant "$shell"
  case_foreign_ref_reported_found "$shell"
  case_deployments_never_deleted "$shell"
  case_deployments_unreadable "$shell"
done

expected_cases=0
for shell in $shells; do
  expected_cases=$((expected_cases + 7))
done
echo "cases=${cases} passed=${passed} failed=${failed} shells: ${shells}"
if [ "$cases" -ne "$expected_cases" ] || [ "$passed" -eq 0 ]; then
  echo "FAIL: ran ${cases} of ${expected_cases} cases" >&2
  exit 1
fi
[ "$failed" -eq 0 ]
