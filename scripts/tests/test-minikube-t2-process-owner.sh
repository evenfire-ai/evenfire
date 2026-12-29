#!/usr/bin/env bash
# T2 attributes only exact-context kubectl forwards and accepts exactly one
# structured ownership record bound to this profile and worktree.
set -euo pipefail
set +x

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
COMMON="$ROOT/scripts/minikube/t2-common.sh"
OWNER="$ROOT/scripts/minikube/port-forward-owner.sh"
TMP_ROOT="${TMPDIR:-/tmp}"
TEST_DIR="$(mktemp -d "$TMP_ROOT/evenfire-t2-process-owner.XXXXXX")"
trap 'rm -rf -- "$TEST_DIR"' EXIT

PROFILE=clerum-t2-pf-fixture
PID=4242
START='Sun Aug 23 10:11:12 2026'
PROFILE_ROOT="$TEST_DIR/profiles"
PID_DIR="$PROFILE_ROOT/$PROFILE/pids"
PS_DATA="$TEST_DIR/ps-data"
PS_BIN="$TEST_DIR/bin"
PS_EF="$PS_DATA/ef"
RECORD="$PID_DIR/control-ui.pid"
mkdir -p "$PID_DIR" "$PS_DATA" "$PS_BIN"
PORTS_ENV="$TEST_DIR/ports.env"
cat >"$PORTS_ENV" <<'EOF_PORTS'
CONTROL_UI_PORT=3000
PROFILE_UI_PORT=3001
MCP_HOST_PORT=3080
REGISTRY_API_PORT=3085
CONTROL_API_PORT=3090
EXTERNAL_REST_API_PORT=3091
MEMBER_REGISTRATION_SERVICE_PORT=3092
RPC_PROXY_PORT=3094
WORKFLOW_APPROVAL_READER_PORT=3098
EOF_PORTS

cat >"$PS_BIN/ps" <<'EOF_PS'
#!/usr/bin/env bash
pid=''
mode=''
if [ "${1:-}" = -ef ]; then
  [ ! -f "${T2_PS_DATA_DIR:?}/ef" ] || cat "${T2_PS_DATA_DIR}/ef"
  exit 0
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) mode="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$pid" ] || exit 1
case "$mode" in
  comm=) suffix=comm ;;
  command=) suffix=command ;;
  lstart=) suffix=start ;;
  pid=) suffix=pid ;;
  *) exit 1 ;;
esac
[ -f "${T2_PS_DATA_DIR:?}/${pid}.${suffix}" ] || exit 1
cat "${T2_PS_DATA_DIR}/${pid}.${suffix}"
EOF_PS
chmod +x "$PS_BIN/ps"

set_process_fixture() {
  local comm="$1" command="$2"
  printf '%s\n' "user $PID 1 0 10:00 ttys000 0:00 $command" >"$PS_EF"
  printf '%s\n' "$comm" >"$PS_DATA/$PID.comm"
  printf '%s\n' "$command" >"$PS_DATA/$PID.command"
  printf '%s\n' "$START" >"$PS_DATA/$PID.start"
  printf '%s\n' "$PID" >"$PS_DATA/$PID.pid"
}

run_process_check() {
  local output="$1" check="${2:-t2_process_check}"
  T2_PS_DATA_DIR="$PS_DATA" PATH="$PS_BIN:$PATH" \
    T2_PROFILE="$PROFILE" T2_CONTEXT="$PROFILE" MINIKUBE_PROFILE="$PROFILE" \
    T2_PROFILE_ROOT="$PROFILE_ROOT" T2_PORTS_ENV="$PORTS_ENV" T2_PROJECT_DIR="$ROOT" \
    bash -c 'source "$1"; "$2"' _ "$COMMON" "$check" >"$output" 2>&1
}

# Runs the real t2.sh main() until its first lane. The stubs replace only the
# steps that need git metadata, a cluster, a lock or the evidence directory;
# the registered-record scan runs for real. The T1 local preflight is the
# first lane, so its stub writes the marker and ends the run.
T2_SCRIPT="$ROOT/scripts/minikube/t2.sh"
LANE_MARKER="$TEST_DIR/lane-started"
run_main_until_first_lane() {
  local output="$1"
  rm -f -- "$LANE_MARKER"
  T2_PS_DATA_DIR="$PS_DATA" PATH="$PS_BIN:$PATH" LANE_MARKER="$LANE_MARKER" \
    T2_PROFILE="$PROFILE" T2_CONTEXT="$PROFILE" MINIKUBE_PROFILE="$PROFILE" \
    T2_PROFILE_ROOT="$PROFILE_ROOT" T2_PORTS_ENV="$PORTS_ENV" T2_PROJECT_DIR="$ROOT" \
    bash -c '
      source "$1"
      cleanup_plan() { :; }
      t2_require_commands() { :; }
      t2_repo_metadata() { :; }
      t2_profile_scope() { :; }
      t2_profile_status() { T2_BOOTSTRAP_REQUIRED=true; }
      t2_mutation_lock() { :; }
      t2_prior_targeted_health_pending() { printf "false\n"; }
      t2_evidence_init() { :; }
      run_t1_local_preflight() { : >"$LANE_MARKER"; exit 0; }
      main
    ' _ "$T2_SCRIPT" >"$output" 2>&1
}

exact_command="kubectl --context=$PROFILE -n control-plane port-forward --address=127.0.0.1 svc/control-ui 3000:3000"
set_process_fixture kubectl "$exact_command"
if run_process_check "$TEST_DIR/unowned.out"; then
  printf 'FAIL: exact-context forward without a record was accepted\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/unowned.out"

set_process_fixture bash "bash -c echo kubectl --context=$PROFILE port-forward"
run_process_check "$TEST_DIR/wrapper.out"

set_process_fixture kubectl 'kubectl -n control-plane port-forward svc/control-ui 3000:3000'
if run_process_check "$TEST_DIR/contextless.out"; then
  printf 'FAIL: contextless forward on a persisted profile port was accepted\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/contextless.out"

set_process_fixture kubectl 'kubectl --context=another-profile -n control-plane port-forward svc/control-ui 3000:3000'
if run_process_check "$TEST_DIR/other-context.out"; then
  printf 'FAIL: foreign-context forward on a persisted profile port was accepted\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/other-context.out"

set_process_fixture kubectl 'kubectl -n control-plane port-forward svc/control-ui 3999:3999'
run_process_check "$TEST_DIR/unrelated-port.out"

# shellcheck source=scripts/minikube/port-forward-owner.sh
source "$OWNER"
set_process_fixture kubectl "$exact_command"
pf_owner_write_record_atomic "$RECORD" "$PID" "$START" "$PROFILE" \
  "$PROFILE" "$ROOT" control-plane control-ui 3000 3000
run_process_check "$TEST_DIR/exact.out"

# A registered record must remain visible to the verdict even when the live
# process disappears from ps(1). This protects the fail-closed ownership scan
# from treating a stale/dead pidfile as "nothing to check" or deleting it.
rm -f "$PS_DATA/$PID.command" "$PS_DATA/$PID.pid"
if T2_PS_DATA_DIR="$PS_DATA" PATH="$PS_BIN:$PATH" ps -p "$PID" -o pid= >/dev/null 2>&1; then
  printf 'FAIL: dead-PID fixture did not make ps fail\n' >&2
  exit 1
fi
if run_process_check "$TEST_DIR/stale-record.out"; then
  printf 'FAIL: stale registered port-forward record was ignored\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/stale-record.out"
[ -f "$RECORD" ] || {
  printf 'FAIL: final process check removed the dead owner record\n' >&2
  exit 1
}
set_process_fixture kubectl "$exact_command"

printf '%s\n' 'different process start' >"$PS_DATA/$PID.start"
if run_process_check "$TEST_DIR/reused.out"; then
  printf 'FAIL: process-start mismatch was accepted\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/reused.out"
printf '%s\n' "$START" >"$PS_DATA/$PID.start"

SECOND_RECORD="$PID_DIR/control-ui-duplicate.pid"
pf_owner_write_record_atomic "$SECOND_RECORD" "$PID" "$START" "$PROFILE" \
  "$PROFILE" "$ROOT" control-plane control-ui 3000 3000
if run_process_check "$TEST_DIR/duplicate.out"; then
  printf 'FAIL: duplicate exact ownership records were accepted\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/duplicate.out"
rm -f -- "$SECOND_RECORD"

# A record whose first line is not a PID is an ownership failure and must stay
# on disk. The baseline run proves the fixture alone is accepted, so the refusal
# below can only come from the malformed record.
run_process_check "$TEST_DIR/malformed-baseline.out" || {
  printf 'FAIL: exact ownership fixture was rejected before the malformed record existed\n' >&2
  exit 1
}
MALFORMED_RECORD="$PID_DIR/control-ui-malformed.pid"
printf '%s\n' 'not-a-pid' 'trailing line' >"$MALFORMED_RECORD"
malformed_before="$(cat "$MALFORMED_RECORD")"
if run_process_check "$TEST_DIR/malformed.out"; then
  printf 'FAIL: a port-forward record whose first line is not a PID was accepted\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/malformed.out"
grep -Fq "$MALFORMED_RECORD" "$TEST_DIR/malformed.out" || {
  printf 'FAIL: the conflict did not name the malformed record\n' >&2
  exit 1
}
[ -f "$MALFORMED_RECORD" ] && [ "$(cat "$MALFORMED_RECORD")" = "$malformed_before" ] || {
  printf 'FAIL: the process check removed or rewrote the malformed record\n' >&2
  exit 1
}
[ -f "$RECORD" ] || {
  printf 'FAIL: the process check removed the valid owner record\n' >&2
  exit 1
}
rm -f -- "$MALFORMED_RECORD"

# The orchestrator scans the registered records before its first lane, so a
# stale record is refused in seconds instead of after T0. The valid-record run
# is the liveness witness: main() reached the first lane with the scan in place.
run_process_check "$TEST_DIR/records-valid.out" t2_registered_forward_records_check || {
  printf 'FAIL: the record scan rejected the exact ownership record\n' >&2
  exit 1
}
run_main_until_first_lane "$TEST_DIR/main-valid.out" || {
  printf 'FAIL: main() failed before its first lane with a valid record\n' >&2
  sed -n '1,20p' "$TEST_DIR/main-valid.out" >&2
  exit 1
}
[ -f "$LANE_MARKER" ] || {
  printf 'FAIL: main() did not reach its first lane with a valid record\n' >&2
  exit 1
}

rm -f "$PS_DATA/$PID.command" "$PS_DATA/$PID.pid"
if run_process_check "$TEST_DIR/records-stale.out" t2_registered_forward_records_check; then
  printf 'FAIL: the record scan accepted a dead registered record\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/records-stale.out"
if run_main_until_first_lane "$TEST_DIR/main-stale.out"; then
  printf 'FAIL: main() accepted a dead registered record before its first lane\n' >&2
  exit 1
fi
grep -Fq PORT_FORWARD_CONFLICT "$TEST_DIR/main-stale.out"
grep -Fq "$RECORD" "$TEST_DIR/main-stale.out" || {
  printf 'FAIL: the early refusal did not name the dead record\n' >&2
  exit 1
}
[ ! -f "$LANE_MARKER" ] || {
  printf 'FAIL: main() started a lane with a dead registered record\n' >&2
  exit 1
}
[ -f "$RECORD" ] || {
  printf 'FAIL: the early record scan removed the dead owner record\n' >&2
  exit 1
}
set_process_fixture kubectl "$exact_command"

printf 'PASS: T2 process inventory requires one exact structured port-forward owner\n'
