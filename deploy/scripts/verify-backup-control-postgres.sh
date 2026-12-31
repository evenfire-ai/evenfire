#!/usr/bin/env bash
# Prove that a backup taken by backup-control-postgres.sh can be restored: roles
# first, then the database, into a throwaway local Postgres with no network,
# and compare it with the manifest. The container and its volume are removed.
# Guide: docs/deploy/control-database-backup.md
set -euo pipefail
set +x
umask 077
unset CDPATH

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/control-db-backup.sh
source "${SCRIPT_DIR}/lib/control-db-backup.sh"
IMAGE=postgres:16-alpine

log() { printf '[verify-backup-control-postgres] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

[ $# -eq 2 ] && [ "$1" = --backup-dir ] && [ -n "$2" ] || {
  echo 'Usage: verify-backup-control-postgres.sh --backup-dir <dir>' >&2
  exit 2
}
BACKUP_DIR="$(cd -P -- "$2" && pwd -P)" || die "cannot open the backup directory $2"
for name in "$MANIFEST_FILE" "$DUMP_FILE" "$ROLES_FILE"; do
  [ -f "$BACKUP_DIR/$name" ] || die "$name is missing from $BACKUP_DIR"
done

manifest() { # <key>
  local line
  line="$(grep "^$1=" "$BACKUP_DIR/$MANIFEST_FILE")" || die "the manifest has no $1"
  printf '%s' "${line#*=}"
}
for pair in "$DUMP_FILE:dump_sha256" "$ROLES_FILE:roles_sha256"; do
  expected="$(manifest "${pair#*:}")"
  [ "$(sha256_of "$BACKUP_DIR/${pair%:*}")" = "$expected" ] || die "${pair%:*} does not match the manifest"
done
database="$(manifest database)"
superuser="$(manifest superuser)"
server_version="$(manifest server_version)"
command -v docker >/dev/null 2>&1 || die 'docker is required'
# The restored copy holds account data, so it stays on this machine. The client
# answers for DOCKER_HOST, DOCKER_CONTEXT and the selected context alike.
daemon="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" ||
  die 'cannot tell whether the docker daemon is on this machine; nothing was restored'
case "$daemon" in
  unix://* | npipe://*) ;;
  *) die "the docker daemon is not on this machine ($daemon); nothing was restored. Unset DOCKER_HOST and DOCKER_CONTEXT, or select a local context with: docker context use default" ;;
esac

WORK="$(mktemp -d)"
NAME="control-db-verify-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
cleanup() {
  local status=$? found
  if ! found="$(docker ps -aq --filter "name=^${NAME}\$")"; then
    log "ERROR: cannot tell whether container $NAME is left; remove it with: docker rm -f -v $NAME"
    status=1
  elif [ -n "$found" ] && ! docker rm -f -v "$NAME" >/dev/null; then
    log "ERROR: container $NAME holds account data and was not removed; run: docker rm -f -v $NAME"
    status=1
  fi
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# Trust authentication is safe here: the container has no network. Its
# bootstrap superuser has the source's name, so ownership restores unchanged.
docker run -d --name "$NAME" --network none -e POSTGRES_USER="$superuser" -e POSTGRES_DB=postgres \
  -e POSTGRES_HOST_AUTH_METHOD=trust "$IMAGE" >/dev/null

# The server that initializes the volume listens on the socket only, so a TCP
# answer means the final server is up.
waited=0
until docker exec "$NAME" pg_isready -q -h localhost -U "$superuser" -d postgres; do
  [ "$waited" -lt 240 ] || die 'the throwaway Postgres did not become ready'
  sleep 0.25
  waited=$((waited + 1))
done

query() { # <database>, SQL on stdin
  docker exec -i "$NAME" psql -XAtq -v ON_ERROR_STOP=1 -U "$superuser" -d "$1" -f -
}
local_version="$(echo 'SHOW server_version;' | query postgres)"
[ "${server_version%%.*}" = "${local_version%%.*}" ] ||
  die "the backup is from Postgres major version ${server_version%%.*} and $IMAGE is major version ${local_version%%.*}; they must match"
# The tools of an older minor release can fail on what the newer ones wrote. That
# says nothing about the backup, so a failed restore names it.
older_image=''
local_minor="${local_version#*.}" server_minor="${server_version#*.}"
if [[ "${local_minor%% *}:${server_minor%% *}" =~ ^[0-9]+:[0-9]+$ ]] &&
  [ "${local_minor%% *}" -lt "${server_minor%% *}" ]; then
  older_image=". The backup is not necessarily bad: the backup is from Postgres ${server_version%% *} and the local $IMAGE is ${local_version%% *}. Run 'docker pull $IMAGE', then verify again"
fi

# The roles file creates the superuser the container already has. That one error
# is expected; any other stops the verification.
docker exec -i "$NAME" psql -XAtq -v VERBOSITY=terse -U "$superuser" -d postgres -f - \
  <"$BACKUP_DIR/$ROLES_FILE" >/dev/null 2>"$WORK/roles.err" || die 'restore of the roles failed to run'
unexpected="$(sed 's/^psql:<stdin>:[0-9]*: //' "$WORK/roles.err" |
  awk -v expected="ERROR:  role \"$superuser\" already exists" '$0 != expected && !/^(NOTICE|WARNING):/')"
[ -z "$unexpected" ] || die "restore of the roles failed: $unexpected$older_image"

# A restore error can quote rows, so it goes to a file beside the backup, which
# already holds them, and not to the terminal.
restore_log="$BACKUP_DIR/restore-error.log"
rm -f "$restore_log"
if ! docker exec -i "$NAME" pg_restore --create --exit-on-error -U "$superuser" -d postgres \
  <"$BACKUP_DIR/$DUMP_FILE" >"$restore_log" 2>&1; then
  die "restore of the database failed; the error is in $restore_log, which may quote account data$older_image"
fi
rm -f "$restore_log"

printf '%s\n' "$FACTS_SQL" | query "$database" >"$WORK/facts"
mismatches=0
for key in $FACT_KEYS; do
  expected="$(manifest "$key")"
  actual="$(sed -n "s/^$key=//p" "$WORK/facts")"
  if [ "$actual" != "$expected" ]; then
    log "ERROR: $key differs: manifest $expected, restored $actual"
    mismatches=$((mismatches + 1))
  fi
done
[ "$mismatches" = 0 ] || die 'the restored database does not match the manifest'

left_out="$(manifest databases_not_backed_up)"
[ -z "$left_out" ] || log "WARNING: these databases are NOT in this backup: $left_out"
log "Verified: the backup taken at $(manifest taken_at) restores and matches its manifest."
