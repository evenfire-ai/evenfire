#!/usr/bin/env bash
# run-control-api-db-migration.sh --fresh-install: when it may start, what it
# records in the release floor, and what it leaves alone when it refuses.
# Hermetic: kubectl and crane are stubs over files in a temporary directory.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
export RUBYOPT=--disable-gems

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export STATE="$TMP/state"
BIN="$TMP/bin"
mkdir -p "$BIN" "$TMP/overlay"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  [ ! -s "$TMP/output" ] || { printf -- '--- output ---\n' >&2; cat "$TMP/output" >&2; }
  [ ! -s "$STATE/calls.log" ] || { printf -- '--- calls ---\n' >&2; cat "$STATE/calls.log" >&2; }
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

# `$STATE/database` is the database: `empty`, `history`, or the record as
# `<mode>|<setup state>|<deployment id>`. It is there once control-postgres is.
cat >"$BIN/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --context=* ]]; then shift; fi
args="$*"
printf 'kubectl %s\n' "$args" >>"$STATE/calls.log"
list() { if [ -e "$STATE/$1.json" ]; then cat "$STATE/$1.json"; else echo '{"items":[]}'; fi; }
case "$args" in
  'get configmap control-api-release-floor '*)
    [ ! -e "$STATE/floor-error" ] || { echo 'Error from server (Forbidden)' >&2; exit 1; }
    [ ! -e "$STATE/floor.json" ] || cat "$STATE/floor.json"
    ;;
  'get deployment control-postgres '*)
    [ ! -e "$STATE/deployed" ] || echo 'deployment.apps/control-postgres'
    ;;
  'get services '*) list services ;;
  'get ingresses.networking.k8s.io '*) list ingresses ;;
  'get httproutes.gateway.networking.k8s.io '*) list httproutes ;;
  'get pods --namespace=ingress '*)
    [ ! -e "$STATE/pods-error" ] || { echo 'Error from server (Forbidden)' >&2; exit 1; }
    list pods
    ;;
  exec\ *)
    sql="$(cat)"
    database="$(cat "$STATE/database")"
    [ "$database" != unreadable ] || { echo 'psql: error: connection refused' >&2; exit 2; }
    has_record=false has_history=true has_tables=true
    case "$database" in
      empty) has_history=false has_tables=false ;;
      history) ;;
      *) has_record=true ;;
    esac
    [[ "$sql" != *'/* fresh-install '* ]] || echo 'accounts-asked' >>"$STATE/calls.log"
    if [[ "$sql" == *'/* fresh-install tables */'* ]]; then
      echo "$has_record|$has_history|$has_tables"
    elif [[ "$sql" == *'/* fresh-install record */'* ]]; then
      echo "$database"
    elif [[ "$sql" == *'/* fresh-install history */'* ]]; then
      echo 1
    elif [[ "$sql" == *public.identity_migration_* && "$sql" == *to_regclass* ]]; then
      # The release-floor guard.
      if [ ! -e "$STATE/migrated" ]; then echo "f|f|${has_history:0:1}"
      elif [ -e "$STATE/schema-is-partial" ]; then echo 't|f|t'
      else echo 't|t|t'; fi
    elif [[ "$sql" == *_identity_migration_foundation* ]]; then
      if [ -e "$STATE/migrated" ]; then echo t; else echo f; fi
    elif [[ "$sql" == *has_table_privilege* && "$sql" == *public.schema_migrations* ]]; then
      echo f
    elif [[ "$sql" == *'COUNT(*)'* ]]; then
      echo 0
    else
      echo t
    fi
    ;;
  kustomize\ *) cat "$STATE/render.yaml" ;;
  apply\ *)
    cat >/dev/null
    : >"$STATE/deployed"
    [ ! -e "$STATE/recovers" ] || mv "$STATE/recovers" "$STATE/database"
    ;;
  'get job '*)
    [ -s "$STATE/job.json" ] || exit 1
    [[ "$args" != *'-o json'* ]] || cat "$STATE/job.json"
    ;;
  'create -f -'*)
    body="$(cat)"
    if [[ "$body" == *'"kind":"ConfigMap"'* ]]; then
      [ ! -e "$STATE/floor-write-error" ] || { echo 'Error from server (Forbidden)' >&2; exit 1; }
      [ ! -e "$STATE/floor.json" ] || { echo 'Error from server (AlreadyExists)' >&2; exit 1; }
      printf '%s' "$body" >"$STATE/floor.json"
      echo floor-written >>"$STATE/calls.log"
    else
      # What the floor says when the migration can start.
      cp "$STATE/floor.json" "$STATE/floor-at-job.json" 2>/dev/null || true
      printf '%s' "$body" >"$STATE/job.json"
      echo job-created >>"$STATE/calls.log"
      echo '11111111-1111-1111-1111-111111111111'
    fi
    ;;
  'replace -f -'*)
    cat >"$STATE/replacement.json"
    mv "$STATE/replacement.json" "$STATE/floor.json"
    echo floor-written >>"$STATE/calls.log"
    ;;
  'wait --for=condition=complete '*)
    [ ! -e "$STATE/job-fails" ] || exit 1
    : >"$STATE/migrated"
    [ "$(cat "$STATE/database")" != empty ] || echo 'canonical|setup_pending|fixture-1' >"$STATE/database"
    ;;
esac
STUB

# Prints the image configuration of `$STATE/label-<service>`.
cat >"$BIN/crane" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf 'crane %s\n' "$*" >>"$STATE/calls.log"
ref="${!#}"
service="${ref#example/}"
service="${service%%:*}"
printf '{"config":{"Labels":{"ai.evenfire.capabilities":"%s"}}}\n' "$(cat "$STATE/label-$service")"
STUB
chmod +x "$BIN/kubectl" "$BIN/crane"

# The release that has the capability. The one of this checkout does not.
CAPABLE="$TMP/capable"
cp -R "$ROOT/deploy/scripts" "$CAPABLE"
printf '{"capabilities": ["identity-foundation", "identity-canonical"]}\n' \
  >"$CAPABLE/control-api-release-capabilities.json"

reset_state() {
  rm -rf "$STATE"
  mkdir -p "$STATE"
  echo empty >"$STATE/database"
  echo identity-foundation,identity-canonical >"$STATE/label-control-api"
  echo identity-canonical >"$STATE/label-gfs-controller"
  echo identity-canonical >"$STATE/label-workflow-recipes"
  cat >"$STATE/render.yaml" <<'YAML'
apiVersion: v1
kind: List
items:
  - apiVersion: v1
    kind: PersistentVolumeClaim
    metadata: {name: control-postgres-data, namespace: control-plane}
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: control-api, namespace: control-plane}
    spec: {template: {spec: {containers: [{name: control-api, image: "example/control-api:new"}]}}}
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: workflow-recipes, namespace: control-plane}
    spec: {template: {spec: {containers: [{name: workflow-recipes, image: "example/workflow-recipes:new"}]}}}
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: host-context-controller, namespace: control-plane}
    spec:
      template:
        spec:
          containers:
            - name: host-context-controller
              image: example/host-context-controller:new
              env: [{name: CONTEXT_MAPPER_GFSC_IMAGE, value: "example/gfs-controller:new"}]
YAML
}
installed() { : >"$STATE/deployed"; printf '%s\n' "$1" >"$STATE/database"; }
floor() { # <data as JSON>
  printf '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"control-api-release-floor","namespace":"control-plane","resourceVersion":"7"},"data":%s}' \
    "$1" >"$STATE/floor.json"
}
ENTRIES=control-api:identity-canonical,gfs-controller:identity-canonical,workflow-recipes:identity-canonical
THIS_FLOOR='"identityAuthority":"canonical","deploymentId":"fixture-1"'

SCRIPTS="$CAPABLE"
migrate() {
  RC=0
  : >"$STATE/calls.log"
  [ "${KEEP_JOB:-}" = true ] || rm -f "$STATE/job.json"
  env -u GITHUB_RUN_ID -u MIGRATION_JOB_SUFFIX PATH="$BIN:$PATH" \
    CONTEXT=fake-context ALLOWED_CONTEXTS=fake-context \
    "$BASH" "$SCRIPTS/run-control-api-db-migration.sh" --overlay "$TMP/overlay" "$@" \
    >"$TMP/output" 2>&1 || RC=$?
}
command_is() {
  ruby -rjson -e '
    containers = JSON.parse(File.read(ARGV[0])).dig("spec", "template", "spec", "containers")
    exit(containers.map { |container| container["command"] } == [JSON.parse(ARGV[1])])
  ' "$STATE/job.json" "$1" || fail "$2: the Job does not run $1"
}
data_is() { # <file> <data as JSON> <description>
  ruby -rjson -e 'exit(JSON.parse(File.read(ARGV[0]))["data"] == JSON.parse(ARGV[1]))' "$1" "$2" \
    || fail "$3: the floor holds $(cat "$1")"
}
started() { # <description>
  [ "$RC" = 0 ] || fail "$1: exit $RC"
  grep -q '^job-created' "$STATE/calls.log" || fail "$1: no Job"
  command_is '["node", "dist/migrate.js", "--fresh-install", "fixture-1"]' "$1"
}
refused() { # <code> <description>
  [ "$RC" != 0 ] || fail "$2: was not refused"
  grep -q "ERROR: fresh install refused: $1" "$TMP/output" || fail "$2: no $1"
  ! grep -Eq '^(job-created|floor-written)' "$STATE/calls.log" || fail "$2: changed the installation"
}
applied_nothing() {
  ! grep -Eq '^kubectl (apply|create|replace|delete)' "$STATE/calls.log" || fail "$1: applied something"
}

# ---- what starts ----

reset_state
migrate --fresh-install fixture-1
started "the migration script passes the option through"
# The floor says who administers this deployment before the first migration can.
data_is "$STATE/floor-at-job.json" "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR}" "before the first migration"
data_is "$STATE/floor.json" \
  "{\"requiredCapabilities\":\"$ENTRIES,control-api:identity-foundation\",$THIS_FLOOR}" "after the migration"
pass "the migration script passes the option through"

rm -f "$STATE/job.json"
migrate --fresh-install fixture-1
started "the same installation again"
! grep -q '^floor-written' "$STATE/calls.log" || fail "a second run wrote the floor again"
pass "a second run continues and has nothing to record"

# The floor names the accounts already, but it must not name a schema that the
# migration did not complete, and the run must not end as a success.
reset_state
: >"$STATE/schema-is-partial"
migrate --fresh-install fixture-1
grep -q '^job-created' "$STATE/calls.log" || fail "an incomplete schema: no Job"
[ "$RC" != 0 ] || fail "an incomplete schema ends as a success"
grep -q 'the migration Job completed, but the schema is incomplete' "$TMP/output" \
  || fail "an incomplete schema is not explained"
data_is "$STATE/floor.json" "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR}" "an incomplete schema"
rm "$STATE/schema-is-partial"
migrate --fresh-install fixture-1
started "a complete schema after an incomplete one"
data_is "$STATE/floor.json" \
  "{\"requiredCapabilities\":\"$ENTRIES,control-api:identity-foundation\",$THIS_FLOOR}" "a complete schema after an incomplete one"
pass "the floor of a fresh install names the schema only when it is complete"

# An installation that stopped after the floor was written, and one whose
# database is ahead of its floor.
reset_state
floor "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR}"
migrate --fresh-install fixture-1
started "a floor without a database"
reset_state
installed 'canonical|setup_pending|fixture-1'
migrate --fresh-install fixture-1
started "a record without a floor"
data_is "$STATE/floor-at-job.json" "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR}" "a record without a floor"
# Postgres is there and does not answer until this run applies it again.
reset_state
installed unreadable
echo empty >"$STATE/recovers"
migrate --fresh-install fixture-1
started "a database that answers again"
data_is "$STATE/floor-at-job.json" "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR}" "a database that answers again"
reset_state
installed unreadable
echo 'legacy|initialized|' >"$STATE/recovers"
migrate --fresh-install fixture-1
refused fresh_install_not_empty "a database that answers again and is not empty"
pass "an interrupted installation continues"

# ---- what is refused ----

for database in 'legacy|initialized|' 'canonical|setup_pending|fixture-2' 'canonical|initialized|fixture-2' history; do
  reset_state
  installed "$database"
  migrate --fresh-install fixture-1
  refused fresh_install_not_empty "database $database"
  applied_nothing "database $database"
done
# The volume can be there without its Deployment. Then only the second look sees it.
reset_state
echo 'legacy|initialized|' >"$STATE/database"
migrate --fresh-install fixture-1
refused fresh_install_not_empty "an old volume without a Deployment"
reset_state
floor '{"identityAuthority":"canonical","deploymentId":"fixture-2"}'
migrate --fresh-install fixture-1
refused fresh_install_not_empty "the floor of another deployment"
applied_nothing "the floor of another deployment"
pass "an installation that is not empty is refused and not changed"

reset_state
floor "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR,\"identityReceiptId\":\"fixture-receipt\"}"
migrate --fresh-install fixture-1
refused authority_unverifiable "a deployment that lost its database"
pass "a deployment that was set up before is not set up again"

for keys in '"identityAuthority":"later"' '"identityAuthority":""' '"deploymentId":"fixture-1"' \
  "$THIS_FLOOR,\"identityReceiptId\":\" \""; do
  reset_state
  floor "{\"requiredCapabilities\":\"$ENTRIES\",$keys}"
  cp "$STATE/floor.json" "$TMP/damaged.json"
  migrate --fresh-install fixture-1
  refused authority_unverifiable "a damaged floor with $keys"
  applied_nothing "a damaged floor with $keys"
  cmp -s "$TMP/damaged.json" "$STATE/floor.json" || fail "a damaged floor with $keys was changed"
done
for unreadable in database floor; do
  reset_state
  if [ "$unreadable" = database ]; then echo unreadable >"$STATE/database"; else : >"$STATE/floor-error"; fi
  migrate --fresh-install fixture-1
  [ "$RC" != 0 ] || fail "unreadable $unreadable: was not refused"
  ! grep -Eq '^(job-created|floor-written)' "$STATE/calls.log" || fail "unreadable $unreadable: changed the installation"
done
pass "what cannot be read is refused"

for service in control-api gfs-controller workflow-recipes; do
  reset_state
  echo identity-foundation >"$STATE/label-$service"
  migrate --fresh-install fixture-1
  [ "$RC" != 0 ] && grep -q 'release_below_floor' "$TMP/output" || fail "$service without the capability"
  applied_nothing "$service without the capability"
done
# As long as the release of this checkout lacks the capability, nobody can
# start such an installation.
if ! grep -q identity-canonical "$ROOT/deploy/scripts/control-api-release-capabilities.json"; then
  reset_state
  SCRIPTS="$ROOT/deploy/scripts"
  migrate --fresh-install fixture-1
  SCRIPTS="$CAPABLE"
  [ "$RC" != 0 ] && grep -q 'release_below_floor' "$TMP/output" || fail "this checkout"
  applied_nothing "this checkout"
fi
pass "a release without unified accounts is refused before anything is applied"

reset_state
: >"$STATE/floor-write-error"
migrate --fresh-install fixture-1
[ "$RC" != 0 ] && ! grep -q '^job-created' "$STATE/calls.log" || fail "migrated without a floor"
grep -q 'Nothing was migrated' "$TMP/output" || fail "a floor that was not written is not explained"
pass "no migration starts before the floor is recorded"

# An ordinary installation is running on the empty database. Naming the new
# authority in the floor would close it for good.
reset_state
migrate
echo empty >"$STATE/database"
rm -f "$STATE/floor.json" "$STATE/migrated"
KEEP_JOB=true migrate --fresh-install fixture-1
[ "$RC" != 0 ] && grep -q 'identity does not match' "$TMP/output" || fail "attached to an ordinary migration"
! grep -Eq '^(job-created|floor-written)' "$STATE/calls.log" || fail "an ordinary migration got a floor"
# The same installation twice at once: the second caller waits for the first.
reset_state
migrate --fresh-install fixture-1
KEEP_JOB=true migrate --fresh-install fixture-1
[ "$RC" = 0 ] && ! grep -q '^job-created' "$STATE/calls.log" || fail "did not wait for the same migration"
pass "a migration that is already running is joined only if it is the same"

# Every way to a migration goes through the last look at the database.
finish_job() {
  ruby -rjson -e '
    job = JSON.parse(File.read(ARGV[0]))
    job["metadata"]["uid"] = "22222222-2222-2222-2222-222222222222"
    job["status"] = { "conditions" => [{ "type" => ARGV[1], "status" => "True" }] }
    File.write(ARGV[0], JSON.generate(job))
  ' "$STATE/job.json" "$1"
}
for job in active Complete Failed; do
  reset_state
  migrate --fresh-install fixture-1
  [ "$job" = active ] || finish_job "$job"
  cp "$STATE/job.json" "$TMP/job.json"
  rm -f "$STATE/floor.json" "$STATE/migrated"
  echo empty >"$STATE/database"
  KEEP_JOB=true migrate --fresh-install fixture-1
  [ "$RC" = 0 ] || fail "$job Job: exit $RC"
  data_is "$STATE/floor.json" \
    "{\"requiredCapabilities\":\"$ENTRIES,control-api:identity-foundation\",$THIS_FLOOR}" "$job Job"
  # The Deployment is gone, so that only the last look sees the database.
  cp "$TMP/job.json" "$STATE/job.json"
  rm -f "$STATE/floor.json" "$STATE/deployed"
  echo 'legacy|initialized|' >"$STATE/database"
  KEEP_JOB=true migrate --fresh-install fixture-1
  refused fresh_install_not_empty "$job Job, a database that is not empty"
done
pass "an active and a finished Job do not skip the last look"

# ---- a closed setup window ----

open_service() { echo '{"items":[{"metadata":{"namespace":"control-plane","name":"control-ui"},"spec":{"type":"LoadBalancer","selector":{"app":"control-ui"}}}]}' >"$STATE/services.json"; }
open_ingress() { echo '{"items":[{"metadata":{"namespace":"control-plane","name":"web"},"spec":{"defaultBackend":{"service":{"name":"control-ui"}}}}]}' >"$STATE/ingresses.json"; }
open_httproute() { echo '{"items":[{"metadata":{"namespace":"control-plane","name":"web"},"spec":{"rules":[{"backendRefs":[{"name":"control-api"}]}]}}]}' >"$STATE/httproutes.json"; }
open_tunnel() { echo '{"items":[{"metadata":{"namespace":"ingress","name":"cloudflared-1","labels":{"app":"cloudflared"}},"status":{"phase":"Running"}}]}' >"$STATE/pods.json"; }
for kind in service ingress httproute tunnel; do
  for database in empty 'canonical|setup_pending|fixture-1'; do
    reset_state
    installed "$database"
    "open_$kind"
    migrate --fresh-install fixture-1
    refused ingress_open "$kind, database $database"
    grep -q 'apply the ingress after setup' "$TMP/output" || fail "$kind, database $database: no way out is named"
    applied_nothing "$kind, database $database"
  done
  # fresh install, setup, pod restart: still open
  reset_state
  installed 'canonical|initialized|fixture-1'
  floor "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR,\"identityReceiptId\":\"fixture-receipt\"}"
  "open_$kind"
  migrate --fresh-install fixture-1
  started "$kind after setup"
  # A deployment that never had the option does not care either.
  reset_state
  installed 'legacy|initialized|'
  "open_$kind"
  migrate
  [ "$RC" = 0 ] || fail "$kind closes an ordinary deploy"
  command_is '["node", "dist/migrate.js"]' "$kind without the option"
done
reset_state
: >"$STATE/pods-error"
migrate --fresh-install fixture-1
refused ingress_open "exposure that cannot be read"
pass "--fresh-install refuses while ingress is open"

# ---- without the option, and wrong options ----

reset_state
migrate
[ "$RC" = 0 ] || fail "an ordinary installation: exit $RC"
command_is '["node", "dist/migrate.js"]' "an ordinary installation"
data_is "$STATE/floor.json" '{"requiredCapabilities":"control-api:identity-foundation"}' "an ordinary installation"
! grep -Eq 'get (services|ingresses|httproutes|pods --namespace=ingress)' "$STATE/calls.log" \
  || fail "an ordinary installation looks for openings"
# An ordinary deploy of an old deployment asks the cluster nothing more than
# before: the guard reads the floor once before and once after the migration.
for database in empty 'legacy|initialized|'; do
  reset_state
  installed "$database"
  [ "$database" = empty ] || floor '{"requiredCapabilities":"control-api:identity-foundation"}'
  migrate
  [ "$RC" = 0 ] || fail "an ordinary deploy, database $database: exit $RC"
  ! grep -q '^accounts-asked' "$STATE/calls.log" || fail "an ordinary deploy asks who administers ($database)"
  [ "$(grep -c '^kubectl get configmap control-api-release-floor ' "$STATE/calls.log")" = 2 ] \
    || fail "an ordinary deploy reads the floor more often ($database)"
done
pass "without the option nothing is different"

# ---- a deployment with unified accounts that lost its database ----

# Without the option a new database would get the bootstrap administrator of the
# old accounts, whom the floor then keeps out.
for keys in "$THIS_FLOOR" "$THIS_FLOOR,\"identityReceiptId\":\"fixture-receipt\"" \
  '"identityAuthority":"later"' '"identityAuthority":""' '"deploymentId":"fixture-1"'; do
  reset_state
  installed empty
  floor "{\"requiredCapabilities\":\"$ENTRIES\",$keys}"
  migrate
  [ "$RC" != 0 ] && grep -q 'ERROR: authority_unverifiable: ' "$TMP/output" || fail "a lost database, floor with $keys"
  applied_nothing "a lost database, floor with $keys"
  # A new volume has no Deployment yet. Then only the second look sees it.
  reset_state
  floor "{\"requiredCapabilities\":\"$ENTRIES\",$keys}"
  migrate
  [ "$RC" != 0 ] && grep -q 'ERROR: authority_unverifiable: ' "$TMP/output" || fail "a lost volume, floor with $keys"
  ! grep -q '^job-created' "$STATE/calls.log" || fail "a lost volume, floor with $keys: started a migration"
  # Every other database is migrated, so that a damaged floor stops no upgrade.
  for database in 'canonical|initialized|fixture-1' 'legacy|initialized|' history; do
    reset_state
    installed "$database"
    floor "{\"requiredCapabilities\":\"$ENTRIES\",$keys}"
    migrate
    [ "$RC" = 0 ] || fail "an upgrade, database $database, floor with $keys: exit $RC"
    command_is '["node", "dist/migrate.js"]' "an upgrade, database $database, floor with $keys"
    # It leaves administration closed, which a successful deploy has to say.
    warnings="$(grep -c 'WARNING: the identity keys of the release floor' "$TMP/output" || true)"
    case "$keys" in
      "$THIS_FLOOR"*) [ "$warnings" = 0 ] || fail "an upgrade, database $database: warns of a sound floor" ;;
      *) [ "$warnings" = 1 ] || fail "an upgrade, database $database, floor with $keys: $warnings warnings" ;;
    esac
  done
done
reset_state
installed unreadable
floor "{\"requiredCapabilities\":\"$ENTRIES\",$THIS_FLOOR}"
migrate
[ "$RC" != 0 ] && ! grep -q '^job-created' "$STATE/calls.log" || fail "a database that cannot be read, unified accounts"
grep -q 'Nothing was migrated' "$TMP/output" || fail "a database that cannot be read is not explained"
pass "a deployment that lost its database is not installed again without the option"

for id in '' 'a b' '-x' "$(printf 'a\nb')" 'a"b'; do
  reset_state
  migrate --fresh-install "$id"
  [ "$RC" != 0 ] || fail "deployment id '$id' was accepted"
  [ ! -s "$STATE/calls.log" ] || fail "deployment id '$id' reached the cluster"
done
reset_state
migrate --fresh-install fixture-1 --check-release-floor
[ "$RC" != 0 ] && [ ! -s "$STATE/calls.log" ] || fail "--fresh-install with --check-release-floor"
reset_state
migrate --fresh-install
[ "$RC" != 0 ] && [ ! -s "$STATE/calls.log" ] || fail "--fresh-install without an id"
pass "wrong options are refused before the cluster is asked"
