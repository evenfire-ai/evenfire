#!/usr/bin/env bash
# T1 Real PostgreSQL lane for a verified branch-owned Minikube profile.
# shellcheck disable=SC2034
set -euo pipefail
set +x

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd -P)"
source "$PROJECT_DIR/scripts/minikube/t2-common.sh"
# shellcheck source=scripts/minikube/docker-cli-env.sh
source "$PROJECT_DIR/scripts/minikube/docker-cli-env.sh"
# shellcheck source=real-postgres-local-preflight.sh
source "$SCRIPT_DIR/real-postgres-local-preflight.sh"

PG_NAMESPACE="$T2_CONTROL_NAMESPACE"
PG_SERVICE=control-postgres
PG_SECRET=control-postgres
# Every control-api real-Postgres suite is isolated because any migration
# path may DROP/ALTER cluster-global roles (#412). They run against a
# throwaway PostgreSQL 16 that matches CI; the shared branch-profile database
# is reserved for the non-control-api lane.
T1_ISOLATED_PG_IMAGE="${T1_ISOLATED_PG_IMAGE:-postgres:16-alpine}"
T1_DOCKER_RUN_TIMEOUT_SECONDS="${T1_DOCKER_RUN_TIMEOUT_SECONDS:-$MINIKUBE_DOCKER_PULL_TIMEOUT_SECONDS}"
T1_DOCKER_EXEC_TIMEOUT_SECONDS="${T1_DOCKER_EXEC_TIMEOUT_SECONDS:-$MINIKUBE_DOCKER_START_PROBE_TIMEOUT_SECONDS}"
T1_DOCKER_REMOVE_TIMEOUT_SECONDS="${T1_DOCKER_REMOVE_TIMEOUT_SECONDS:-$MINIKUBE_DOCKER_INFO_TIMEOUT_SECONDS}"
T1_TIMEOUT="$T2_TIMEOUT_SECONDS"
T1_TMP_ROOT="$T2_TMP_ROOT"
if [ -z "$T1_TMP_ROOT" ]; then T1_TMP_ROOT=/tmp; fi
T1_TMP_DIR=""
PORT_FORWARD_PID=""
PORT_FORWARD_RECORD=""
LOCAL_PORT=""
ADMIN_DSN=""
ISOLATED_DSN=""
ISOLATED_CONTAINER=""
ISOLATED_PORT=""
T1_DOCKER_ENV_PREPARED=false
PG_USER=""
PG_PASSWORD=""
PG_DATABASE=""
T1_REDACT_PASSWORD=""
T1_STATUS=NOT_RUN
T1_NEXT_COMMAND='repair the first reported Real PostgreSQL precondition, then re-run T1'
T1_TOTAL_TESTS=0
T1_PASSED_TESTS=0
T1_PENDING_TESTS=0
T1_EXPECTED_FILES=0
T1_REPORTED_FILES=0
T1_STARTED_SECONDS="$SECONDS"
T1_DURATION_SECONDS=0
T1_PROGRESS_FD=1
T1_GFS_SELECTION=""
T1_PLANNED_FILES=0
# Armed just before the Real PostgreSQL suites run. The exit trap must not
# reconcile cluster credentials for a run that never reached the suites
# (e.g. a failed precondition, or this file being sourced by a harness test).
T1_GFS_RESTORE_REQUIRED=false
T1_CLEANUP_DONE=false
T1_SIGNAL_STATUS=0
T1_PORT_FORWARD_CLEANUP_OK=true

die_t1() {
  local code="$1"
  shift
  T1_STATUS=FAIL
  T2_ERROR_CODE="$code"
  t2_evidence_write failure FAIL "$code"
  printf '%s: %s\n' "$code" "$*" >&2
  printf 'next: %s\n' "$T1_NEXT_COMMAND" >&2
  return 1
}

stop_isolated_postgres() {
  [ -n "$ISOLATED_CONTAINER" ] || return 0
  [ "$T1_DOCKER_ENV_PREPARED" = true ] || return 1
  if docker_cli_run_public t1-postgres-remove "$T1_DOCKER_REMOVE_TIMEOUT_SECONDS" \
    docker rm -f "$ISOLATED_CONTAINER" >/dev/null 2>&1; then
    ISOLATED_CONTAINER=""
    return 0
  fi
  return 1
}

cleanup_t1_docker_env() {
  [ "$T1_DOCKER_ENV_PREPARED" = true ] || return 0
  if docker_cli_env_cleanup; then
    T1_DOCKER_ENV_PREPARED=false
    return 0
  fi
  return 1
}

prepare_t1_docker() {
  docker_cli_env_validate_seconds T1_DOCKER_RUN_TIMEOUT_SECONDS \
    "$T1_DOCKER_RUN_TIMEOUT_SECONDS" 3600 || return $?
  docker_cli_env_validate_seconds T1_DOCKER_EXEC_TIMEOUT_SECONDS \
    "$T1_DOCKER_EXEC_TIMEOUT_SECONDS" 300 || return $?
  docker_cli_env_validate_seconds T1_DOCKER_REMOVE_TIMEOUT_SECONDS \
    "$T1_DOCKER_REMOVE_TIMEOUT_SECONDS" 300 || return $?
  docker_cli_env_prepare false || return $?
  T1_DOCKER_ENV_PREPARED=true
}

stop_control_postgres_forward() {
  [ -n "$PORT_FORWARD_PID" ] || return 0
  [ -n "$PORT_FORWARD_RECORD" ] || {
    printf '[minikube-t1] ERROR: T1 port-forward has no structured ownership record; refusing ambiguous cleanup\n' >&2
    return 1
  }
  if [ ! -e "$PORT_FORWARD_RECORD" ] && [ ! -L "$PORT_FORWARD_RECORD" ]; then
    if [ "$(pf_owner_process_state "$PORT_FORWARD_PID")" = dead ]; then
      PORT_FORWARD_PID=""
      PORT_FORWARD_RECORD=""
      return 0
    fi
    printf '[minikube-t1] ERROR: T1 port-forward ownership record disappeared while its process may still be live\n' >&2
    return 1
  fi
  if ! pf_owner_cleanup_record "$PORT_FORWARD_RECORD" "$T2_PROFILE" \
    "$T2_CONTEXT" "$PROJECT_DIR" "$PG_NAMESPACE" "$PG_SERVICE" \
    "$LOCAL_PORT" 5432; then
    printf '[minikube-t1] ERROR: T1 port-forward ownership validation or cleanup failed\n' >&2
    return 1
  fi
  PORT_FORWARD_PID=""
  PORT_FORWARD_RECORD=""
  return 0
}

restore_gfs_runtime_credentials() {
  # The gfs-controller shared suites exercise the production role names, which
  # are cluster-global even when their fixture databases are temporary.
  # Restore the branch profile before T1 exits — success, failure, or
  # interruption — so a T1 run cannot leave GFSC NOLOGIN and poison the
  # following exact-head T2 preflight. Same canonical restore contract as
  # scripts/e2e/gfs-real-pg-minikube-gate.sh; DSNs stay inside the helper.
  if [ "$T1_GFS_RESTORE_REQUIRED" != true ] || [ -z "$T2_CONTEXT" ]; then
    return 0
  fi
  if ! t2_kc -n gfs get secret gfs-controller-db >/dev/null 2>&1; then
    printf '[minikube-t1] ERROR: required gfs-controller-db Secret is missing or unreadable; refusing to finish T1 with GFS credentials unreconciled\n' >&2
    return 1
  fi
  # Settle a Ready reader's leftover rollout claim first so restore does not
  # rollout restart it, and let any wait reconcile still needs judge
  # readiness via the gfs-rollout-shim instead of a leftover template
  # generation.
  if ! T2_SKIP_LOCK=true T2_LOCK_TOKEN="$T2_LOCK_TOKEN" \
    T2_PROJECT_DIR="$T2_PROJECT_DIR" MINIKUBE_PROFILE="$T2_PROFILE" \
    CONTROL_API_REAL_PG_CONTEXT="$T2_CONTEXT" T2_PROFILE_ROOT="$T2_PROFILE_ROOT" \
    T2_PROFILE_ENV="$T2_PROFILE_ENV" T2_PORTS_ENV="$T2_PORTS_ENV" \
    CONTEXT="$T2_CONTEXT" \
    bash "$PROJECT_DIR/scripts/minikube/settle-gfs-reader-rollout.sh"; then
    printf '[minikube-t1] ERROR: could not settle a leftover gfsc-reader rollout claim before restore; refusing to reconcile credentials\n' >&2
    return 1
  fi
  if ! PATH="$PROJECT_DIR/scripts/minikube/gfs-rollout-shim:$PATH" \
    T2_SKIP_LOCK=true T2_LOCK_TOKEN="$T2_LOCK_TOKEN" \
    T2_PROJECT_DIR="$T2_PROJECT_DIR" MINIKUBE_PROFILE="$T2_PROFILE" \
    CONTROL_API_REAL_PG_CONTEXT="$T2_CONTEXT" T2_PROFILE_ROOT="$T2_PROFILE_ROOT" \
    T2_PROFILE_ENV="$T2_PROFILE_ENV" T2_PORTS_ENV="$T2_PORTS_ENV" \
    GFS_RESTORE_ACTIVE_NOLOGIN=true GFS_RECOVER_ABANDONED_STATE=true \
    CONTEXT="$T2_CONTEXT" \
    bash "$PROJECT_DIR/deploy/scripts/reconcile-gfs-deploy-credentials.sh"; then
    printf '[minikube-t1] ERROR: failed to restore branch-profile GFS credentials\n' >&2
    return 1
  fi
}

handle_t1_signal() {
  local signal="$1" status
  case "$signal" in
    INT) status=130 ;;
    TERM) status=143 ;;
    *) status=1 ;;
  esac
  T1_SIGNAL_STATUS="$status"
  cleanup_t1 "$status"
}

cleanup_t1() {
  local status="${1:-$?}"
  if [ "$T1_CLEANUP_DONE" = true ]; then
    return 0
  fi
  T1_CLEANUP_DONE=true
  # Finish the safety restore once it has started. A second signal must not
  # interrupt the lock release and leave a half-restored profile behind.
  trap - EXIT
  trap '' INT TERM
  if ! stop_control_postgres_forward; then
    status=1
    T1_PORT_FORWARD_CLEANUP_OK=false
  fi
  if ! stop_isolated_postgres; then
    status=1
  fi
  if ! cleanup_t1_docker_env; then
    status=1
  fi
  if ! restore_gfs_runtime_credentials; then
    status=1
  fi
  T1_DURATION_SECONDS=$((SECONDS - T1_STARTED_SECONDS))
  if [ "$T1_PORT_FORWARD_CLEANUP_OK" = true ] &&
    [ -n "$T1_TMP_DIR" ] && [ -d "$T1_TMP_DIR" ]; then
    rm -rf "$T1_TMP_DIR"
  elif [ -n "$T1_TMP_DIR" ] && [ -d "$T1_TMP_DIR" ]; then
    printf '[minikube-t1] preserving T1 temp directory because port-forward ownership cleanup was not proven: %s\n' "$T1_TMP_DIR" >&2
  fi
  if [ "$status" -eq 0 ] && [ "$T1_STATUS" = PASS ]; then
    t2_evidence_write T1 PASS "Real PostgreSQL suites passed; files=$T1_REPORTED_FILES/$T1_EXPECTED_FILES tests=$T1_TOTAL_TESTS passed=$T1_PASSED_TESTS pending=$T1_PENDING_TESTS duration=${T1_DURATION_SECONDS}s; cleanup=PASS"
    t2_evidence_write complete PASS "T1=PASS files=$T1_REPORTED_FILES/$T1_EXPECTED_FILES tests=$T1_TOTAL_TESTS passed=$T1_PASSED_TESTS pending=$T1_PENDING_TESTS duration=${T1_DURATION_SECONDS}s cleanup=PASS"
  elif [ "$T1_STATUS" = PASS ]; then
    t2_evidence_write T1 FAIL "Real PostgreSQL suites passed but cleanup failed; cleanup=FAIL"
  fi
  t2_lock_release "$status" || status=$?
  if [ "$status" -eq 0 ] && [ "$T1_STATUS" = PASS ]; then
    print_t1_result
  fi
  exit "$status"
}
trap cleanup_t1 EXIT
trap 'handle_t1_signal INT' INT
trap 'handle_t1_signal TERM' TERM

require_t1_commands() {
  if ! real_pg_local_preflight "$PROJECT_DIR" true; then
    T1_NEXT_COMMAND='repair the reported local prerequisite, then re-run the standalone Real PostgreSQL lane'
    die_t1 "$REAL_PG_PREFLIGHT_ERROR_CODE" "$REAL_PG_PREFLIGHT_ERROR_MESSAGE"
  fi
  if ! node "$SCRIPT_DIR/../ci/certification-inputs.mjs" check --root "$PROJECT_DIR" --scope t1; then
    T1_NEXT_COMMAND='prepare the reported local inputs explicitly (pinned producers: docs/testing/minikube-t2-runbook.md "Pinned producer inputs"), then re-run the standalone Real PostgreSQL lane'
    die_t1 LOCAL_DEPENDENCY_MISSING 'certification input preflight failed before T1'
  fi
}

secret_field() {
  local key="$1" encoded
  encoded="$(t2_kc -n "$PG_NAMESPACE" get secret "$PG_SECRET" -o "jsonpath={.data.$key}" 2>/dev/null || true)"
  if [ -z "$encoded" ]; then
    T1_NEXT_COMMAND="MINIKUBE_PROFILE=$T2_PROFILE make minikube-setup-local"
    die_t1 SECRET_MISSING "required Secret key is missing: $PG_NAMESPACE/$PG_SECRET.$key"
  fi
  printf '%s' "$encoded" | python3 -c 'import base64,sys; print(base64.b64decode(sys.stdin.buffer.read(), validate=True).decode(), end="")'
}

wait_for_tcp() {
  local port="$1" deadline
  deadline=$((SECONDS + T1_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if python3 - "$port" <<'PY' >/dev/null 2>&1
import socket
import sys
with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=1):
    pass
PY
    then return 0; fi
    sleep 1
  done
  return 1
}

choose_local_port() {
  python3 - <<'PY'
import socket
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
print(sock.getsockname()[1])
sock.close()
PY
}

sanitize_file() {
  local file="$1"
  local -x T1_REPORT_PACKAGE_ROOT="${2:-}"
  [ -f "$file" ] || return 0
  T1_REDACT_PASSWORD="${T1_REDACT_PASSWORD:-${PG_PASSWORD:-}}" python3 - "$file" <<'PY'
from pathlib import Path
from urllib.parse import quote
import json
import os
import re
import sys
path = Path(sys.argv[1])
text = path.read_text(errors="replace")
if os.environ.get("T1_REPORT_PACKAGE_ROOT") and text:
    # Vitest reports absolute paths. Drop only the exact package prefix before
    # redaction, which could otherwise change the checkout directory. Keep
    # subdirectories and foreign paths for the physical file check below.
    root = Path(os.environ["T1_REPORT_PACKAGE_ROOT"]).resolve()
    report = json.loads(text)
    for item in report.get("testResults") or []:
        name = item.get("name") if isinstance(item, dict) else None
        if not isinstance(name, str) or not Path(name).is_absolute():
            continue
        # The root is resolved, so the name must be too: a checkout reached
        # through a symlink would otherwise keep its path and lose its match.
        file = Path(name).resolve()
        if file.is_relative_to(root):
            item["name"] = file.relative_to(root).as_posix()
    text = json.dumps(report, ensure_ascii=False)
password = os.environ.get("T1_REDACT_PASSWORD", "")
if password:
    # Every spelling the password can take in a log or in the Vitest JSON
    # reporter: verbatim, JSON-escaped once (a reporter message) and twice (a
    # JSON document quoted inside a message) in both ensure_ascii spellings
    # (JavaScript's JSON.stringify keeps non-ASCII literal; Python's default
    # writes \uXXXX), percent-encoded by Python's quote() and by JavaScript's
    # encodeURIComponent, which keeps !~*'() literal.
    escaped = []
    for ensure_ascii in (True, False):
        once = json.dumps(password, ensure_ascii=ensure_ascii)[1:-1]
        escaped += [once, json.dumps(once, ensure_ascii=ensure_ascii)[1:-1]]
    spellings = (
        password,
        *escaped,
        quote(password, safe=""),
        quote(password, safe="-_.!~*'()"),
    )
    # Longest first so a spelling that contains another is replaced whole.
    for spelling in sorted(set(spellings), key=len, reverse=True):
        text = text.replace(spelling, "<password-redacted>")
# A DSN loses its scheme-to-host span, credentials included, whatever the
# password is. The scheme is case-insensitive and the userinfo runs to the first
# "@", including the JSON escapes (\" and \\) a reporter message adds inside a
# password. The host part stops at a backslash: inside the JSON reporter a DSN
# is followed by the escape that closes its string (\"), and consuming it leaves
# invalid JSON.
text = re.sub(
    r"(?i)postgres(?:ql)?://(?:(?:[^\s\"\\@]|\\[\"\\])*@)?[^\s\"'<>\\]+",
    "<minikube-postgres-dsn-redacted>",
    text,
)
# libpq conninfo (password=...), quoted or bare. A bare value stops at a quote
# or a backslash so it cannot swallow the end of a JSON string.
text = re.sub(
    r"(?i)(password\s*=\s*)(?:'(?:\\.|[^'\\])*'|[^\s\"'\\]+)",
    r"\1<password-redacted>",
    text,
)
text = re.sub(r"(?i)(authorization:\s*bearer\s+)[^\s\"'\\]+", r"\1<token-redacted>", text)
path.write_text(text)
PY
}

list_real_pg_files() {
  local package="$1" file
  if [ "$package" = control-api ]; then
    # Reuse CI's validated census. Private producer suites require a separate
    # authorized service/database lane, documented in the private PG runbook.
    node "$PROJECT_DIR/scripts/ci/password-recovery-suite-contract.mjs" public |
      while IFS= read -r file; do
        printf '%s/%s\n' "$PROJECT_DIR" "$file"
      done
    return
  fi
  find "$PROJECT_DIR/$package" -type f -name '*realPostgres*.test.ts' \
    ! -name 'realPostgres.requirement.ts' -print | sort
}

# Discover GFS once, so the first progress line includes both packages.
select_gfs_suites() {
  if ! T1_GFS_SELECTION="$(list_real_pg_files gfs-controller)"; then
    die_t1 REAL_PG_REPORT_INCOMPLETE 'could not select GFS Controller suites'
    return 1
  fi
  if [ -z "$T1_GFS_SELECTION" ]; then
    T1_NEXT_COMMAND='restore the Real PostgreSQL suite files, then re-run T1'
    die_t1 ZERO_TESTS_EXECUTED 'no Real PostgreSQL suites were found under gfs-controller (shared)'
  fi
}

is_isolated_control_api_file() {
  local path="$1"
  case "$path" in
    "$PROJECT_DIR"/control-api/*realPostgres*.test.ts)
      # Every control-api real-Postgres suite calls initDb. That migration
      # path can reconcile cluster-global GFS roles, so keeping any of these
      # suites on the branch profile database can poison the runtime even when
      # the fixture database itself is temporary.
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

require_isolated_control_api_files() {
  local path
  for path in \
    "$PROJECT_DIR/control-api/test/db.realPostgresMigration.integration.test.ts" \
    "$PROJECT_DIR/control-api/test/gfsReaderRole.realPostgres.integration.test.ts" \
    "$PROJECT_DIR/control-api/test/services.llmProviderAttemptAuthorization.realPostgres.integration.test.ts" \
    "$PROJECT_DIR/control-api/test/llmProviderAttemptAuthorizer.cancellation.realPostgres.integration.test.ts"; do
    [ -f "$path" ] || {
      T1_NEXT_COMMAND='restore the required isolated Real PostgreSQL suite files, then re-run T1'
      die_t1 ZERO_TESTS_EXECUTED "required isolated control-api suite is missing: $path"
    }
  done
}

start_isolated_postgres() {
  if ! prepare_t1_docker; then
    T1_NEXT_COMMAND='repair the isolated Docker runtime configuration, then re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE \
      'isolated T1 Docker runtime could not be prepared safely'
  fi
  ISOLATED_PORT="$(choose_local_port)"
  ISOLATED_CONTAINER="evenfire-t1-isolated-pg-$$"
  if ! docker_cli_run_public t1-postgres-run "$T1_DOCKER_RUN_TIMEOUT_SECONDS" \
    docker run -d --rm --name "$ISOLATED_CONTAINER" \
    -e POSTGRES_USER=postgres \
    -e POSTGRES_DB=postgres \
    -e POSTGRES_HOST_AUTH_METHOD=trust \
    -p "127.0.0.1:${ISOLATED_PORT}:5432" \
    "$T1_ISOLATED_PG_IMAGE" >/dev/null; then
    ISOLATED_CONTAINER=""
    T1_NEXT_COMMAND='confirm Docker Desktop can run postgres:16-alpine, then re-run make minikube-t2 or make minikube-t2-real-postgres on the owned profile; do not docker run probes or docker desktop restart'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'isolated T1 PostgreSQL container failed to start'
  fi
  if ! wait_for_tcp "$ISOLATED_PORT"; then
    T1_NEXT_COMMAND='re-run make minikube-t2 or make minikube-t2-real-postgres on the owned profile; do not docker run probes, docker desktop restart, or experiment with published ports'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'isolated T1 PostgreSQL did not become reachable'
  fi
  local deadline ready=false
  deadline=$((SECONDS + T1_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if docker_cli_run_public t1-postgres-ready-probe "$T1_DOCKER_EXEC_TIMEOUT_SECONDS" \
      docker exec "$ISOLATED_CONTAINER" pg_isready -U postgres >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 1
  done
  if [ "$ready" != true ]; then
    T1_NEXT_COMMAND='re-run make minikube-t2 or make minikube-t2-real-postgres on the owned profile; do not docker run probes, docker desktop restart, or experiment with published ports'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'isolated T1 PostgreSQL did not become ready'
  fi
  ISOLATED_DSN="$(printf '%s' "$ISOLATED_PORT" | python3 -c '
from urllib.parse import quote
import sys
port = sys.stdin.read().strip()
print("postgresql://postgres@127.0.0.1:" + port + "/postgres", end="")
')"
}

# Print the reporter counters and every non-passing file and test. The file must
# already have gone through sanitize_file. A suite that fails before any test
# runs (beforeAll, import error) has no assertionResults: its only diagnosis is
# the file-level `message`, so it is printed right after the FAILED FILE line.
print_reporter_failure_details() {
  python3 - "$1" <<'PY'
import json
import sys
from pathlib import Path

result = json.loads(Path(sys.argv[1]).read_text())
print(
    "T1 reporter counters:",
    {
        key: result.get(key)
        for key in (
            "success",
            "numTotalTestSuites",
            "numPassedTestSuites",
            "numFailedTestSuites",
            "numPendingTestSuites",
            "numTotalTests",
            "numPassedTests",
            "numFailedTests",
            "numPendingTests",
        )
    },
)
for test_result in result.get("testResults", []):
    if test_result.get("status") == "passed":
        continue
    print(f"FAILED FILE: {test_result.get('name')}")
    if test_result.get("message"):
        print(test_result["message"])
    for assertion in test_result.get("assertionResults", []):
        if assertion.get("status") == "passed":
            continue
        print(f"FAILED TEST: {assertion.get('fullName') or assertion.get('title')}")
        for message in assertion.get("failureMessages", []):
            print(message)
PY
}

# Never stream npm output or assertion text before redaction. Only relay
# fixed fields for a selected file. Preserve everything else for diagnostics.
stream_t1_progress() {
  python3 -u -c '
from collections import deque
import re
from statistics import median
import sys
from time import monotonic

offset, before, total = map(int, sys.argv[1:4])
log_file, package, lane, *files = sys.argv[4:]
selected = set(files)
finished = set()
recent = deque(maxlen=20)
started = last = monotonic()
event = re.compile(rb"T1-PROGRESS (start|running|passed|failed|skipped) ([1-9][0-9]{0,5}) ([0-9]{1,9}) ([A-Za-z0-9_./-]+)(?: cached=([0-9]{1,9}))?\n")

def duration(seconds):
    mins, secs = divmod(int(seconds), 60)
    return f"{mins}m{secs:02d}s"

with open(log_file, "wb") as log:
    for line in sys.stdin.buffer:
        match = event.fullmatch(line)
        if not match or match[4].decode() not in selected or int(match[2]) > len(files):
            log.write(line)
            continue
        state, index, seconds, file = (field.decode() for field in match.groups()[:4])
        now = monotonic()
        if file not in finished and state in ("passed", "failed", "skipped"):
            finished.add(file)
            recent.append(now - last)
            last = now
        done = before + len(finished)
        left = len(files) - len(finished)
        eta = "estimating"
        if not left:
            eta = "0s"
        elif match[5] and int(match[5]) > 0:
            eta = "~" + duration(int(match[5])) + "(cache)"
        elif len(recent) == recent.maxlen:
            # A single slow migration can dominate the mean for many minutes.
            eta = "~" + duration(max(1, round(median(recent) * left))) + "(recent)"
        print(f"[minikube-t1] {package} {lane} file={index}/{len(files)} {state} {file} elapsed={seconds}s "
              f"done={done}/{total} ({100 * done // total}%) left={total - done} "
              f"t1_elapsed={duration(offset + now - started)} package_eta={eta}")
' "$((SECONDS - T1_STARTED_SECONDS))" "$T1_REPORTED_FILES" "$T1_PLANNED_FILES" "$@"
}

run_suite() {
  local package="$1" lane="$2" admin_url="$3"
  local expected_files=0 reported_files=0 file log_file json_file stats selection
  local suite_started_seconds="$SECONDS" suite_duration_seconds=0
  local -a files=() vitest_filters=()

  if [ "$package" = gfs-controller ]; then
    selection="$T1_GFS_SELECTION"
  elif ! selection="$(list_real_pg_files "$package")"; then
    T1_NEXT_COMMAND='restore the exact PostgreSQL suite manifest and its files, then re-run T1'
    die_t1 REAL_PG_REPORT_INCOMPLETE "PostgreSQL suite inventory could not be validated for $package"
    return 1
  fi
  while IFS= read -r file; do
    [ -z "$file" ] && continue
    if [ "$package" = control-api ]; then
      if [ "$lane" = isolated ]; then
        is_isolated_control_api_file "$file" || continue
      else
        is_isolated_control_api_file "$file" && continue
      fi
    else
      [ "$lane" = shared ] || continue
    fi
    files+=("$file")
    vitest_filters+=("${file#"$PROJECT_DIR/$package/"}")
  done <<< "$selection"

  expected_files="${#files[@]}"
  if ! [[ "$expected_files" =~ ^[1-9][0-9]*$ ]]; then
    T1_NEXT_COMMAND='restore the Real PostgreSQL suite files, then re-run T1'
    die_t1 ZERO_TESTS_EXECUTED "no Real PostgreSQL suites were found under $package ($lane)"
  fi
  if [ -z "$admin_url" ]; then
    T1_NEXT_COMMAND='repair the T1 PostgreSQL DSN route, then re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE "Real PostgreSQL $lane DSN is empty for $package"
  fi

  if [ "$package" = control-api ]; then
    T1_PLANNED_FILES=$((expected_files + $(awk 'NF { n++ } END { print n+0 }' <<<"$T1_GFS_SELECTION")))
    printf '[minikube-t1] private producer PostgreSQL lanes: NOT_RUN; see docs/testing/password-recovery-private-postgres.md\n' >&"$T1_PROGRESS_FD"
    t2_evidence_write private-producer NOT_RUN 'Member Registration producer suites require the separate private PostgreSQL lane'
  fi
  log_file="$T1_TMP_DIR/$(printf '%s' "$package-$lane" | tr / _).log"
  json_file="$T1_TMP_DIR/$(printf '%s' "$package-$lane" | tr / _).json"
  printf '[minikube-t1] running %s %s Real PostgreSQL suites (%s files)\n' \
    "$package" "$lane" "$expected_files" >&"$T1_PROGRESS_FD"
  # T1 requires both a complete green JSON reporter and a successful process
  # exit. A reporter can be written before Vitest/npm fails during teardown,
  # worker shutdown, OOM handling, or signal cleanup; accepting that partial
  # observation would certify a broken lane.
  suite_status=0
  (
    cd "$PROJECT_DIR/$package"
    CONTROL_API_REAL_PG_ADMIN_URL="$admin_url" \
    CONTROL_API_REAL_PG_REQUIRED=1 FORCE_COLOR=0 NO_COLOR=1 VITEST_MAX_WORKERS=1 \
      npm test -- --run --no-file-parallelism --maxWorkers=1 \
        "${vitest_filters[@]}" --reporter=json --reporter="$SCRIPT_DIR/t1-progress-reporter.mjs" --outputFile="$json_file"
  ) 3>&- 2>&1 | stream_t1_progress "$log_file" "$package" "$lane" "${vitest_filters[@]}" \
    >&"$T1_PROGRESS_FD" || suite_status=$?
  sanitize_file "$log_file" || return 1
  if ! sanitize_file "$json_file" "$PROJECT_DIR/$package"; then
    T1_NEXT_COMMAND='inspect the Vitest reporter output, then re-run T1'
    die_t1 REAL_PG_REPORT_INCOMPLETE "could not sanitize the Vitest report for $package ($lane)"
    return 1
  fi
  [ -s "$json_file" ] || {
    cat "$log_file" >&2 || true
    T1_NEXT_COMMAND='inspect the Vitest reporter output, then re-run T1'
    die_t1 ZERO_TESTS_EXECUTED "Real PostgreSQL reporter produced no result for $package ($lane)"
  }
  # Vitest's suite counters include nested describe blocks, so compare the
  # physical selection with testResults[].name instead of suite counters.
  # This proves that every discovered file, and no unexpected file, ran.
  if ! stats="$(python3 - "$json_file" "$PROJECT_DIR/$package" "${vitest_filters[@]}" <<'PY'
import json
import sys
from pathlib import Path

result = json.loads(Path(sys.argv[1]).read_text())
package_root = Path(sys.argv[2]).resolve()
expected = [(package_root / value).resolve() for value in sys.argv[3:]]
test_results = result.get("testResults")
if not isinstance(test_results, list) or not test_results:
    print("reporter testResults is missing or empty", file=sys.stderr)
    sys.exit(2)
reported = []
for item in test_results:
    name = item.get("name") if isinstance(item, dict) else None
    if not isinstance(name, str) or not name:
        print("reporter contains a test result without a physical file name", file=sys.stderr)
        sys.exit(2)
    path = Path(name)
    reported.append((path if path.is_absolute() else package_root / path).resolve())
if len(reported) != len(set(reported)):
    print("reporter contains duplicate physical file names", file=sys.stderr)
    sys.exit(2)
if set(reported) != set(expected):
    missing = len(set(expected) - set(reported))
    unexpected = len(set(reported) - set(expected))
    print(f"reporter physical file mismatch missing={missing} unexpected={unexpected}", file=sys.stderr)
    sys.exit(2)
total_suites = int(result.get("numTotalTestSuites") or 0)
passed_suites = int(result.get("numPassedTestSuites") or 0)
failed_suites = int(result.get("numFailedTestSuites") or 0)
passed_tests = int(result.get("numPassedTests") or 0)
failed_tests = int(result.get("numFailedTests") or 0)
pending_files = int(result.get("numPendingTestSuites") or 0)
pending_tests = int(result.get("numPendingTests") or 0)
total_tests = int(result.get("numTotalTests") or 0)
success = bool(result.get("success"))
print(total_suites, passed_suites, failed_suites, passed_tests, failed_tests,
      pending_files, pending_tests, total_tests, int(success), len(expected),
      len(reported))
PY
  )"; then
    cat "$log_file" >&2 || true
    T1_NEXT_COMMAND='inspect the Vitest reporter output, then re-run T1'
    die_t1 REAL_PG_REPORT_INCOMPLETE "Real PostgreSQL reporter did not prove the exact file set for $package ($lane)"
    return 1
  fi
  read -r total_suites passed_suites failed_suites passed_tests failed_tests \
    pending_files pending_tests total_tests success expected_files reported_files <<< "$stats"
  # Durable evidence: the structure and results of this reporter, without its
  # free-text messages. Written before the verdict so a failing lane keeps it
  # too; a lane whose evidence cannot be kept does not pass.
  if [ -z "${T2_EVIDENCE_DIR:-}" ] || ! python3 "$SCRIPT_DIR/t1-reporter-projection.py" \
    "$json_file" "$PROJECT_DIR/$package" "$package" "$lane" \
    "$T2_EVIDENCE_DIR/logs/t1-$(printf '%s' "$package-$lane" | tr / _).results.json"; then
    T1_NEXT_COMMAND='restore a writable evidence directory, then re-run T1'
    die_t1 REAL_PG_REPORT_INCOMPLETE "T1 reporter evidence could not be persisted for $package ($lane)"
  fi
  T1_EXPECTED_FILES=$((T1_EXPECTED_FILES + expected_files))
  T1_REPORTED_FILES=$((T1_REPORTED_FILES + reported_files))
  T1_TOTAL_TESTS=$((T1_TOTAL_TESTS + total_tests))
  T1_PASSED_TESTS=$((T1_PASSED_TESTS + passed_tests))
  T1_PENDING_TESTS=$((T1_PENDING_TESTS + pending_tests))
  if [ "$success" -ne 1 ] || [ "$total_suites" -le 0 ] || \
     [ "$passed_suites" -ne "$total_suites" ] || [ "$failed_suites" -ne 0 ] || \
     [ "$failed_tests" -ne 0 ]; then
    cat "$log_file" >&2 || true
    print_reporter_failure_details "$json_file" >&2 || true
    T1_NEXT_COMMAND='repair the failed or incomplete Real PostgreSQL lane, then re-run T1'
    die_t1 REAL_PG_SUITE_FAILED "Real PostgreSQL reporter did not pass every suite in $package ($lane)"
  fi
  if [ "$total_tests" -le 0 ] || [ "$passed_tests" -le 0 ] || [ "$pending_files" -ne 0 ] || [ "$pending_tests" -ne 0 ]; then
    cat "$log_file" >&2 || true
    cat "$json_file" >&2 || true
    T1_NEXT_COMMAND='repair the test selection or database route; a T1 run cannot silently skip suites'
    die_t1 ZERO_TESTS_EXECUTED "Real PostgreSQL lane reported zero tests or skips in $package ($lane)"
  fi
  if [ "$suite_status" -ne 0 ]; then
    cat "$log_file" >&2 || true
    cat "$json_file" >&2 || true
    T1_NEXT_COMMAND='repair the failed or incomplete Real PostgreSQL lane, then re-run T1'
    die_t1 REAL_PG_SUITE_FAILED "Vitest process exited $suite_status for $package ($lane)"
  fi
  suite_duration_seconds=$((SECONDS - suite_started_seconds))
  printf '[minikube-t1] PASS %s %s files=%s/%s tests=%s skipped=0 duration=%ss\n' \
    "$package" "$lane" "$reported_files" "$expected_files" "$passed_tests" "$suite_duration_seconds" >&"$T1_PROGRESS_FD"
}

main() {
  if [ "${1:-}" = --progress-fd3 ]; then T1_PROGRESS_FD=3; fi
  printf '[minikube-t1] phase=preflight checking local inputs and profile\n' >&"$T1_PROGRESS_FD"
  require_t1_commands
  t2_require_commands
  t2_repo_metadata
  t2_profile_scope
  t2_context_check
  t2_mutation_lock
  if [ -z "$T2_CONTEXT" ]; then
    T1_NEXT_COMMAND='set CONTROL_API_REAL_PG_CONTEXT to the verified Kubernetes context'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'local Real PostgreSQL requires an explicit Minikube context'
  fi
  t2_profile_status
  t2_profile_context_identity_check
  if [ "$T2_BOOTSTRAP_REQUIRED" = true ]; then
    T1_NEXT_COMMAND="MINIKUBE_PROFILE=$T2_PROFILE make minikube-setup-local"
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'the selected profile is not bootstrapped'
  fi
  T2_NEXT_COMMAND="MINIKUBE_PROFILE=$T2_PROFILE make minikube-t2-preflight"
  t2_marker_check
  if [ "$T2_BOOTSTRAP_REQUIRED" = true ]; then
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'the selected profile has no validated exact-head marker'
  fi
  t2_process_check
  t2_evidence_init
  if ! t2_kc -n "$PG_NAMESPACE" rollout status deployment/control-postgres --timeout="${T1_TIMEOUT}s" >/dev/null 2>&1; then
    T1_NEXT_COMMAND="MINIKUBE_PROFILE=$T2_PROFILE make minikube-setup-local"
    die_t1 POSTGRES_NOT_READY 'control-postgres did not become Ready'
  fi
  # Close the phase t2_evidence_init opened before the suites start.
  t2_evidence_write preflight PASS 'marker, process and control-postgres readiness checks passed'

  T1_TMP_DIR="$(mktemp -d "$T1_TMP_ROOT/evenfire-t1.XXXXXX")"
  PG_USER="$(secret_field POSTGRES_USER)"
  PG_PASSWORD="$(secret_field POSTGRES_PASSWORD)"
  PG_DATABASE="$(secret_field POSTGRES_DB)"
  if [ -z "$PG_USER" ] || [ -z "$PG_PASSWORD" ] || [ -z "$PG_DATABASE" ]; then
    T1_NEXT_COMMAND="MINIKUBE_PROFILE=$T2_PROFILE make minikube-setup-local"
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'control-postgres Secret is incomplete'
  fi
  T1_REDACT_PASSWORD="$PG_PASSWORD"

  LOCAL_PORT="$(choose_local_port)"
  # Launch kubectl directly, not through the t2_kc function: backgrounding a
  # function forks a subshell whose argv is this script, so $! would record
  # the subshell, the cleanup guard (*port-forward*svc/control-postgres*)
  # would never match, and the orphaned real kubectl port-forward would fail
  # the final exact-head preflight with PORT_FORWARD_CONFLICT.
  kubectl --context="$T2_CONTEXT" -n "$PG_NAMESPACE" port-forward \
    --address=127.0.0.1 svc/"$PG_SERVICE" "$LOCAL_PORT:5432" \
    >"$T1_TMP_DIR/port-forward.log" 2>&1 &
  PORT_FORWARD_PID=$!
  PORT_FORWARD_RECORD="$T1_TMP_DIR/control-postgres-forward.pid"
  # Give the direct child a 0.2 s head start before ownership recording. The
  # record call (pf_owner_record_process) waits through
  # pf_owner_await_kubectl_exec, which polls up to PF_OWNER_EXEC_ATTEMPTS
  # times (default 100) every PF_OWNER_EXEC_DELAY seconds (default 0.05) for
  # the PID to exec kubectl, then proves its exact argv/process-start
  # identity. If that identity cannot be proven, signal only the still-owned
  # shell child and fail the lane.
  pf_owner_pause 0.2
  if ! pf_owner_record_process "$PORT_FORWARD_RECORD" "$PORT_FORWARD_PID" \
    "$T2_PROFILE" "$T2_CONTEXT" "$PROJECT_DIR" "$PG_NAMESPACE" \
    "$PG_SERVICE" "$LOCAL_PORT" 5432; then
    pf_owner_abort_child "$PORT_FORWARD_PID" "$T2_CONTEXT" "$PG_NAMESPACE" \
      "$PG_SERVICE" "$LOCAL_PORT" 5432 || true
    # kubectl may have started and exited (for example the port was taken):
    # its own error is in the log.
    sanitize_file "$T1_TMP_DIR/port-forward.log"
    cat "$T1_TMP_DIR/port-forward.log" >&2 || true
    T1_NEXT_COMMAND='repair the profile-owned port-forward and re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'control-postgres port-forward ownership could not be proven'
  fi
  if ! wait_for_tcp "$LOCAL_PORT"; then
    sanitize_file "$T1_TMP_DIR/port-forward.log"
    cat "$T1_TMP_DIR/port-forward.log" >&2 || true
    T1_NEXT_COMMAND='repair the profile-owned port-forward and re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'control-postgres port-forward did not become reachable'
  fi
  if [ "$(pf_owner_process_state "$PORT_FORWARD_PID")" != live ]; then
    sanitize_file "$T1_TMP_DIR/port-forward.log"
    cat "$T1_TMP_DIR/port-forward.log" >&2 || true
    T1_NEXT_COMMAND='repair the profile-owned port-forward and re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE 'control-postgres port-forward exited before the T1 lane started'
  fi
  if t2_kc -n gfs get secret gfs-controller-db >/dev/null 2>&1; then
    # Real role-contract suites intentionally leave their cluster-global GFS
    # roles NOLOGIN during teardown. Restore the branch profile before T1
    # exits so the following T2 gate observes the production-like runtime.
    T1_GFS_RESTORE_REQUIRED=true
  fi

  ADMIN_DSN="$(printf '%s\0%s\0%s' "$PG_USER" "$PG_PASSWORD" "$LOCAL_PORT" | python3 -c '
from urllib.parse import quote
import sys
user, password, port = sys.stdin.buffer.read().split(b"\0")[:3]
print("postgresql://" + quote(user.decode(), safe="") + ":" + quote(password.decode(), safe="") + "@127.0.0.1:" + port.decode() + "/postgres", end="")
')"
  require_isolated_control_api_files
  select_gfs_suites
  printf '[minikube-t1] phase=setup starting isolated PostgreSQL t1_elapsed=%ss\n' "$((SECONDS - T1_STARTED_SECONDS))" >&"$T1_PROGRESS_FD"
  start_isolated_postgres
  T1_GFS_RESTORE_REQUIRED=true
  run_suite control-api isolated "$ISOLATED_DSN"
  run_suite gfs-controller shared "$ADMIN_DSN"
  printf '[minikube-t1] phase=cleanup done=%s/%s t1_elapsed=%ss\n' \
    "$T1_REPORTED_FILES" "$T1_PLANNED_FILES" "$((SECONDS - T1_STARTED_SECONDS))" >&"$T1_PROGRESS_FD"
  unset PG_USER PG_PASSWORD PG_DATABASE T1_REDACT_PASSWORD
  unset ADMIN_DSN ISOLATED_DSN
  if ! stop_isolated_postgres; then
    T1_NEXT_COMMAND='remove the isolated T1 PostgreSQL container, then re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE \
      'isolated T1 PostgreSQL cleanup failed or exceeded its deadline'
  fi
  if ! cleanup_t1_docker_env; then
    T1_NEXT_COMMAND='repair the task-local Docker configuration cleanup, then re-run T1'
    die_t1 REAL_PG_REQUIRED_BUT_UNAVAILABLE \
      'isolated T1 Docker runtime cleanup failed'
  fi
  T1_STATUS=PASS
}

# Live output must not announce T1 success before profile restore and lock release.
print_t1_result() {
  printf 'T1_STATUS=%s\n' "$T1_STATUS"
  printf 'T1_TESTS=%s\n' "$T1_TOTAL_TESTS"
  printf 'T1_PASSED_TESTS=%s\n' "$T1_PASSED_TESTS"
  printf 'T1_PENDING_TESTS=%s\n' "$T1_PENDING_TESTS"
  printf 'T1_EXPECTED_FILES=%s\n' "$T1_EXPECTED_FILES"
  printf 'T1_REPORTED_FILES=%s\n' "$T1_REPORTED_FILES"
  printf 'T1_DURATION_SECONDS=%s\n' "$T1_DURATION_SECONDS"
  printf 'T1_EVIDENCE=%s\n' "$T2_EVIDENCE_FILE"
  printf '[minikube-t1] T1 PASS: Real PostgreSQL executed against the verified local profile\n'
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
