#!/usr/bin/env bash
# Back up the control database of one deployment into an empty directory:
# a custom-format dump, the roles without their passwords, and a manifest that
# verify-backup-control-postgres.sh checks a restore against.
# Guide: docs/deploy/control-database-backup.md
set -euo pipefail
set +x
umask 077
unset CDPATH

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/control-db-backup.sh
source "${SCRIPT_DIR}/lib/control-db-backup.sh"

log() { printf '[backup-control-postgres] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
usage() {
  echo 'Usage: backup-control-postgres.sh --context <kube-context> --namespace <namespace> --output-dir <dir>' >&2
  exit 2
}

CONTEXT=''
NAMESPACE=''
OUTPUT_DIR=''
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --context) CONTEXT="$2" ;;
    --namespace) NAMESPACE="$2" ;;
    --output-dir) OUTPUT_DIR="$2" ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$CONTEXT" ] && [ -n "$NAMESPACE" ] && [ -n "$OUTPUT_DIR" ] || usage
command -v kubectl >/dev/null 2>&1 || die 'kubectl is required'
# The one bound on a run: each command in the pod, the session that holds the
# snapshot and its idle transaction. An open transaction blocks migrations.
LIMIT_SECONDS="${CONTROL_DB_BACKUP_LIMIT_SECONDS:-1800}"
[[ "$LIMIT_SECONDS" =~ ^[1-9][0-9]*$ ]] || die 'CONTROL_DB_BACKUP_LIMIT_SECONDS must be a positive number'
# Names this run's database sessions, so that cleanup can end them.
SESSION_NAME="control-db-backup-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"

refuse_git_checkout() { # <existing directory>
  local dir
  dir="$(cd -P -- "$1" && pwd -P)"
  while :; do
    [ ! -e "$dir/.git" ] || die "$OUTPUT_DIR is inside a git checkout ($dir); a backup must never be committed"
    [ "$dir" != / ] || return 0
    dir="$(dirname -- "$dir")"
  done
}

# Checked before anything is created, and again on the created path, which may
# resolve elsewhere through `..`.
existing="$OUTPUT_DIR"
while [ ! -d "$existing" ]; do existing="$(dirname -- "$existing")"; done
refuse_git_checkout "$existing"
mkdir -p -- "$OUTPUT_DIR"
refuse_git_checkout "$OUTPUT_DIR"
OUTPUT_DIR="$(cd -P -- "$OUTPUT_DIR" && pwd -P)"
for name in "$DUMP_FILE" "$ROLES_FILE" "$MANIFEST_FILE"; do
  [ ! -e "$OUTPUT_DIR/$name" ] || die "$OUTPUT_DIR/$name already exists; use an empty directory"
done

# An array and not a function: the background session below must be kubectl
# itself, so that cleanup can stop it. No container is named: the pod has one,
# and its name differs between deployments.
IN_POD=(kubectl --context="$CONTEXT" -n "$NAMESPACE" exec -i deployment/control-postgres --)

# macOS has no `timeout`: a process that signals another one after a delay.
TIMER_PID=''
start_timer() { # <seconds> <signal> <pid>
  # One-second steps, so that it ends soon after the process it watches.
  (
    waited=0
    while [ "$waited" -lt "$1" ]; do
      sleep 1
      kill -0 "$3" || exit 0
      waited=$((waited + 1))
    done
    kill "-$2" "$3"
  ) </dev/null >/dev/null 2>&1 3>&- &
  TIMER_PID=$!
}
stop_timer() {
  [ -n "$TIMER_PID" ] || return 0
  kill "$TIMER_PID" 2>/dev/null || true # it has fired
  TIMER_PID=''
}

# Killing a local kubectl does not end what it started in the pod.
end_sessions() {
  local pid status=0
  # shellcheck disable=SC2016
  "${IN_POD[@]}" sh -c 'exec timeout 20 psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' sh \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '$SESSION_NAME'" \
    </dev/null >/dev/null &
  pid=$!
  start_timer 30 KILL "$pid"
  wait "$pid" || status=$?
  stop_timer
  [ "$status" = 0 ] ||
    log "WARNING: could not end the database sessions named $SESSION_NAME; while one is open it blocks migrations. They stop within ${LIMIT_SECONDS}s."
}

WORK="$(mktemp -d "$OUTPUT_DIR/.partial.XXXXXX")"
HOLDER_PID=''
STREAM_PID=''
SESSIONS_OPENED=false
cleanup() {
  local status=$? pid
  # A second signal must not cut the cleanup short. Ignored, and not only
  # caught: a caught signal also ends the `wait` below.
  trap '' INT TERM HUP USR1
  stop_timer
  exec 3>&-
  for pid in $STREAM_PID $HOLDER_PID; do
    kill -KILL "$pid" 2>/dev/null || true # it may already have exited
    wait "$pid" 2>/dev/null || true       # its failure is what brought us here
  done
  [ "$status" = 0 ] || [ "$SESSIONS_OPENED" = false ] || end_sessions
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
# Long-running commands run in the background and are waited for, so that a
# signal is handled at once.
trap 'die "the backup did not finish within ${LIMIT_SECONDS}s"' USR1

# Runs in the pod. It sends the output of a command to stdout and the SHA-256 of
# what it sent to stderr, without writing the output to the pod's disk.
# shellcheck disable=SC2016
POD_STREAM='set -eu
set -o pipefail
command=$1
export PGAPPNAME="$2"
limit=$3
shift 3
dir=$(mktemp -d)
trap "rm -rf \"$dir\"" EXIT
mkfifo "$dir/stream"
sha256sum <"$dir/stream" >"$dir/sum" &
timeout "$limit" sh -c "$command" sh "$@" | tee "$dir/stream"
wait $!
read -r sum rest <"$dir/sum"
echo "stream-sha256 $sum" >&2'

stream_from_pod() { # <local file> <pod command> [command args...]
  local file="$1" sent status=0
  shift
  # `kubectl exec -i` forwards its input, which here would be the caller's: a
  # loop over several deployments would stop after the first.
  "${IN_POD[@]}" sh -c "$POD_STREAM" sh "$1" "$SESSION_NAME" "$LIMIT_SECONDS" "${@:2}" \
    </dev/null >"$file" 2>"$WORK/stream.err" 3>&- &
  STREAM_PID=$!
  wait "$STREAM_PID" || status=$?
  STREAM_PID=''
  sed '/^stream-sha256 /d' "$WORK/stream.err" >&2
  [ "$status" = 0 ] ||
    die "$(basename -- "$file") could not be read from the pod (exit $status; a command there is stopped after ${LIMIT_SECONDS}s)"
  sent="$(sed -n 's/^stream-sha256 //p' "$WORK/stream.err")"
  [ -n "$sent" ] && [ "$sent" = "$(sha256_of "$file")" ] ||
    die "$(basename -- "$file") was cut off on the way from the pod"
}

# One transaction stays open until the dump is done. The facts are read in it
# and the dump imports its snapshot, so both describe the same moment.
mkfifo "$WORK/session"
: >"$WORK/facts"
# The pod stops itself at the limit; this covers a kubectl that does not return.
start_timer "$((LIMIT_SECONDS + 5))" USR1 "$$"
SESSIONS_OPENED=true
# shellcheck disable=SC2016
"${IN_POD[@]}" sh -c 'PGAPPNAME="$1" exec timeout "$2" psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
  sh "$SESSION_NAME" "$LIMIT_SECONDS" <"$WORK/session" >"$WORK/facts" &
HOLDER_PID=$!
exec 3>"$WORK/session"
# A session that has already ended breaks this pipe; the loop below reports it.
cat >&3 <<SQL || true
SET idle_in_transaction_session_timeout = '${LIMIT_SECONDS}s';
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'snapshot=' || pg_export_snapshot();
SELECT 'database=' || current_database();
SELECT 'superuser=' || rolname FROM pg_roles WHERE oid = 10;
SELECT 'server_version=' || current_setting('server_version');
$FACTS_SQL
SELECT 'not_backed_up=' || datname FROM pg_database
  WHERE NOT datistemplate AND datname NOT IN (current_database(), 'postgres') ORDER BY datname;
SELECT 'ready=yes';
SQL
waited=0
until grep -qx 'ready=yes' "$WORK/facts"; do
  if ! kill -0 "$HOLDER_PID" 2>/dev/null; then
    # It ended by itself without one answer, so it leaves no session to end.
    [ -s "$WORK/facts" ] || SESSIONS_OPENED=false
    die 'the database could not be read'
  fi
  [ "$waited" -lt 600 ] || die 'timed out reading the database'
  sleep 0.2
  waited=$((waited + 1))
done
fact() { sed -n "s/^$1=//p" "$WORK/facts"; }

# shellcheck disable=SC2016
stream_from_pod "$WORK/$DUMP_FILE" \
  'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --snapshot="$1"' "$(fact snapshot)"
# shellcheck disable=SC2016
stream_from_pod "$WORK/$ROLES_FILE" \
  'exec pg_dumpall -U "$POSTGRES_USER" -l "$POSTGRES_DB" --globals-only --no-role-passwords'

kill -0 "$HOLDER_PID" 2>/dev/null || die 'the database session that held the snapshot ended early'
echo 'COMMIT;' >&3
exec 3>&-
wait "$HOLDER_PID" || die 'the database session that held the snapshot failed'
HOLDER_PID=''
stop_timer

not_backed_up="$(fact not_backed_up | tr '\n' ',')"
not_backed_up="${not_backed_up%,}"
{
  printf 'taken_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'context=%s\nnamespace=%s\n' "$CONTEXT" "$NAMESPACE"
  for key in database superuser server_version $FACT_KEYS; do
    printf '%s=%s\n' "$key" "$(fact "$key")"
  done
  printf 'dump_sha256=%s\n' "$(sha256_of "$WORK/$DUMP_FILE")"
  printf 'roles_sha256=%s\n' "$(sha256_of "$WORK/$ROLES_FILE")"
  printf 'databases_not_backed_up=%s\n' "$not_backed_up"
} >"$WORK/$MANIFEST_FILE"

# The manifest moves last: a directory without it holds no finished backup.
for name in "$DUMP_FILE" "$ROLES_FILE" "$MANIFEST_FILE"; do
  chmod 600 "$WORK/$name"
  mv "$WORK/$name" "$OUTPUT_DIR/$name"
done

[ -z "$not_backed_up" ] || log "WARNING: these databases are NOT in this backup: $not_backed_up"
log "Backup written to $OUTPUT_DIR. It is not verified until verify-backup-control-postgres.sh passes."
