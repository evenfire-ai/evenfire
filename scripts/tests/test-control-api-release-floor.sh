#!/usr/bin/env bash
# The release-floor guard: every outcome cell, its CLI contract, and the way
# run-control-api-db-migration.sh and its callers use it. Hermetic: kubectl,
# crane, docker and minikube are stubs over files in a temporary directory.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
GUARD="$ROOT/deploy/scripts/check-control-api-release-floor.sh"
[ -f "$GUARD" ] || { printf 'FAIL: guard script not found: %s\n' "$GUARD" >&2; exit 1; }

# The guard starts ruby several times per run and needs only its standard
# library; loading rubygems would double the time of this file.
export RUBYOPT=--disable-gems

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
STATE="$TMP/state"
BIN="$TMP/bin"
mkdir -p "$BIN" "$TMP/overlay"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  [ ! -s "$TMP/stderr" ] || { printf -- '--- stderr ---\n' >&2; cat "$TMP/stderr" >&2; }
  [ ! -s "$STATE/calls.log" ] || { printf -- '--- calls ---\n' >&2; cat "$STATE/calls.log" >&2; }
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

cat >"$BIN/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="${FLOOR_STATE:?}"
if [[ "${1:-}" == --context=* ]]; then shift; fi
args="$*"
printf 'kubectl %s\n' "$args" >>"$S/calls.log"
case "$args" in
  'get configmap control-api-release-floor '*)
    [ ! -e "$S/floor-error" ] || { echo 'Error from server (Forbidden): configmaps is forbidden' >&2; exit 1; }
    [ ! -e "$S/floor.json" ] || cat "$S/floor.json"
    ;;
  'get deployment control-postgres '*)
    [ ! -e "$S/deployment-error" ] || { echo 'Unable to connect to the server' >&2; exit 1; }
    [ ! -e "$S/deployed" ] || echo 'deployment.apps/control-postgres'
    ;;
  'rollout status deployment/control-postgres '*)
    [ ! -e "$S/rollout-error" ] || { echo 'error: timed out waiting for the condition' >&2; exit 1; }
    echo 'deployment "control-postgres" successfully rolled out'
    ;;
  'get nodes '*)
    cat "$S/nodes"
    ;;
  exec\ *)
    sql="$(cat)"
    # The guard's two queries. The access lists name the same tables.
    if [[ "$sql" == *public.identity_migration_* || "$sql" == *_identity_migration_foundation* ]]; then
      [ ! -e "$S/query-error" ] || { echo 'psql: error: connection refused' >&2; exit 2; }
      tables="$(cat "$S/tables")"
      if [[ "$sql" == *to_regclass* ]]; then
        printf '%s\n' "$tables"
      elif [[ "$tables" == *'|f' ]]; then
        echo 'ERROR: relation "public.schema_migrations" does not exist' >&2
        exit 1
      else
        cat "$S/row"
      fi
    elif [[ -e "$S/verify-fails" ]]; then
      echo f
    elif [[ "$sql" == *has_table_privilege* && "$sql" == *public.schema_migrations* ]]; then
      echo f
    elif [[ "$sql" == *'COUNT(*)'* ]]; then
      echo 0
    else
      echo t
    fi
    ;;
  kustomize\ *)
    cat "$S/render.yaml"
    ;;
  apply\ *)
    # Only `-f -` takes a manifest on stdin. Reading it for `-f <file>` would
    # wait on whatever stdin the caller of this test left open.
    [[ "$args" != *'-f -'* ]] || cat >/dev/null
    ;;
  'get job '*)
    [[ "$args" == *'-o json'* && -s "$S/job.json" ]] || exit 1
    cat "$S/job.json"
    ;;
  'create -f -'*)
    body="$(cat)"
    if [[ "$body" == *'"kind":"ConfigMap"'* ]]; then
      [ ! -e "$S/floor-write-error" ] || { echo 'Error from server (Forbidden): cannot create configmaps' >&2; exit 1; }
      printf '%s' "$body" >"$S/floor.json"
      printf 'floor-written create\n' >>"$S/calls.log"
    else
      printf '%s' "$body" >"$S/job.json"
      printf 'job-created\n' >>"$S/calls.log"
      echo '11111111-1111-1111-1111-111111111111'
    fi
    ;;
  'replace -f -'*)
    [ ! -e "$S/floor-write-error" ] || { echo 'Error from server (Conflict): the object has been modified' >&2; exit 1; }
    cat >"$S/floor.json"
    printf 'floor-written replace\n' >>"$S/calls.log"
    ;;
  'wait --for=condition=complete '*)
    [ ! -e "$S/job-fails" ] || exit 1
    # The migration commits when the Job completes.
    if [ -e "$S/schema-on-job" ]; then
      echo 't|t|t' >"$S/tables"
      echo t >"$S/row"
    fi
    [ ! -e "$S/query-error-after-job" ] || : >"$S/query-error"
    ;;
esac
STUB

cat >"$BIN/crane" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="${FLOOR_STATE:?}"
printf 'crane %s\n' "$*" >>"$S/calls.log"
ref="${!#}"
file="$S/registry/$(printf '%s' "$ref" | tr '/:' '__')"
[ -e "$file" ] || { echo "MANIFEST_UNKNOWN: $ref" >&2; exit 1; }
cat "$file"
STUB

cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="${FLOOR_STATE:?}"
printf 'docker[%s] %s\n' "${DOCKER_HOST:-host}" "$*" >>"$S/calls.log"
ref="${!#}"
file="$S/daemon/$(printf '%s' "$ref" | tr '/:' '__')"
[ -e "$file" ] || { echo "Error: No such image: $ref" >&2; exit 1; }
printf '[{"Config":%s}]\n' "$(ruby -rjson -e 'puts JSON.generate(JSON.parse(File.read(ARGV[0]))["config"])' "$file")"
STUB

cat >"$BIN/minikube" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf 'minikube %s\n' "$*" >>"${FLOOR_STATE:?}/calls.log"
echo 'export DOCKER_HOST="minikube-daemon"'
STUB
chmod +x "$BIN"/*

# The tooling of two releases: this repository's scripts, each copy with its own
# capabilities. The file of the repository names what the current release can do,
# so it cannot stand for either of them.
CAPABLE_TOOLING="$TMP/capable-scripts"
cp -R "$ROOT/deploy/scripts" "$CAPABLE_TOOLING"
printf '{"capabilities": ["identity-foundation"]}\n' \
  >"$CAPABLE_TOOLING/control-api-release-capabilities.json"
OLD_TOOLING="$TMP/old-scripts"
cp -R "$ROOT/deploy/scripts" "$OLD_TOOLING"
printf '{"capabilities": ["runtime-role-login"]}\n' \
  >"$OLD_TOOLING/control-api-release-capabilities.json"

image_config() {
  if [ -n "$1" ]; then
    printf '{"config":{"Labels":{"ai.evenfire.capabilities":"%s"}}}\n' "$1"
  else
    printf '{"config":{}}\n'
  fi
}
# publish <registry|daemon> <ref> [capabilities]
publish() {
  image_config "${3:-}" >"$STATE/$1/$(printf '%s' "$2" | tr '/:' '__')"
}

reset_state() {
  rm -rf "$STATE"
  mkdir -p "$STATE/registry" "$STATE/daemon"
  : >"$STATE/calls.log"
  : >"$TMP/stderr"
  printf 'node/one\n' >"$STATE/nodes"
  publish registry example/control-api:old
  publish registry example/control-api:new identity-foundation
}

# database <not_deployed|empty|absent|present|partial|unreadable>
# absent is a deployment from before the new schema: schema_migrations without it.
database() {
  rm -f "$STATE/deployed" "$STATE/query-error"
  : >"$STATE/deployed"
  echo 'f|f|t' >"$STATE/tables"
  echo f >"$STATE/row"
  case "$1" in
    not_deployed) rm -f "$STATE/deployed" ;;
    empty) echo 'f|f|f' >"$STATE/tables" ;;
    absent) ;;
    present) echo 't|t|t' >"$STATE/tables"; echo t >"$STATE/row" ;;
    partial) echo 't|f|t' >"$STATE/tables"; echo f >"$STATE/row" ;;
    unreadable) : >"$STATE/query-error" ;;
  esac
}

FLOOR_KEY=requiredCapabilities
write_floor() {
  printf '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"control-api-release-floor","namespace":"control-plane","resourceVersion":"7"},"data":{"%s":"%s"}}\n' \
    "$FLOOR_KEY" "$1" >"$STATE/floor.json"
}

# damage_floor <empty|invalid|garbled|forbidden>: a floor the check cannot use.
# Sets DAMAGE to what the minikube paths must say about it.
damage_floor() {
  DAMAGE='requiredCapabilities in ConfigMap .* could not be read or used'
  case "$1" in
    empty) write_floor '' ;;
    invalid) write_floor 'identity foundation' ;;
    garbled)
      printf '{not json' >"$STATE/floor.json"
      DAMAGE='ConfigMap .* could not be parsed'
      ;;
    forbidden)
      : >"$STATE/floor-error"
      DAMAGE='ConfigMap .* could not be read'
      ;;
  esac
}

# guard <tooling-dir> [extra arguments]; sets REASON and RC.
guard() {
  local tooling="$1"
  shift
  RC=0
  REASON="$(FLOOR_STATE="$STATE" PATH="$BIN:$PATH" "$BASH" "$GUARD" \
    --context test-context --namespace control-plane --tooling-dir "$tooling" \
    "$@" 2>"$TMP/stderr")" || RC=$?
}
guard_old() { guard "$OLD_TOOLING" --image control-api=example/control-api:old "$@"; }
guard_new() { guard "$CAPABLE_TOOLING" --image control-api=example/control-api:new "$@"; }
expect() {
  [ "$REASON" = "$1" ] && [ "$RC" = "$2" ] \
    || fail "$3: expected $1/$2, got ${REASON:-<empty>}/$RC"
}
no_write() { ! grep -q '^floor-written' "$STATE/calls.log" || fail "$1 wrote the floor"; }
no_label_read() { ! grep -Eq '^(crane|docker|minikube)' "$STATE/calls.log" || fail "$1 read a label"; }
no_database_read() {
  ! grep -Eq '^kubectl (get deployment|rollout status|exec) ' "$STATE/calls.log" || fail "$1 read the database"
}

# cell <floor none|recorded|unreadable> <database> <capable reason> <code> <other reason> <code>
cell() {
  local floor="$1" db="$2" pins name record
  shift 2
  for pins in new old; do
    for record in plain record; do
      name="floor=$floor database=$db pins=$pins $record"
      reset_state
      database "$db"
      case "$floor" in
        recorded) write_floor control-api:identity-foundation ;;
        unreadable) : >"$STATE/floor-error" ;;
      esac
      if [ "$record" = record ]; then
        "guard_$pins" --record-floor
      else
        "guard_$pins"
      fi
      if [ "$pins" = new ]; then
        if [ "$record" = record ] && [ "$floor/$db" = none/present ]; then
          expect floor_recorded 0 "$name"
          grep -q '^floor-written create' "$STATE/calls.log" || fail "$name did not create the floor"
        elif [ "$record" = record ] && [ "$floor/$db" = none/unreadable ]; then
          # A verified migration must not end without its floor.
          expect target_unreadable 3 "$name"
          no_write "$name"
          no_label_read "$name"
        else
          expect "$1" "$2" "$name"
          no_write "$name"
        fi
      else
        expect "$3" "$4" "$name"
        no_write "$name"
      fi
      [ "$floor" = none ] || no_database_read "$name"
    done
  done
}

for db in not_deployed empty absent; do
  cell none "$db" floor_not_crossed 0 floor_not_crossed 0
  no_label_read "floor=none database=$db"
done
cell none present floor_missing 0 release_below_floor 3
cell none partial floor_missing 0 release_below_floor 3
cell none unreadable eligible 0 target_unreadable 3
for db in not_deployed empty absent present partial unreadable; do
  cell recorded "$db" eligible 0 release_below_floor 3
done
for db in not_deployed empty absent present partial unreadable; do
  cell unreadable "$db" target_unreadable 3 target_unreadable 3
done
pass "every floor, database and pin combination gives its reason and exit code"

reset_state; database present
guard_new
expect floor_missing 0 "warning"
grep -q 'WARNING' "$TMP/stderr" || fail "floor_missing does not warn"
reset_state; database present; : >"$STATE/rollout-error"
guard_old
expect target_unreadable 3 "a database that never becomes ready"
grep -q -- '--timeout=120s' "$STATE/calls.log" || fail "database wait is not bounded at 120s"
reset_state; database present
CONTROL_API_FLOOR_DB_WAIT_SECONDS=7 guard_new
grep -q -- '--timeout=7s' "$STATE/calls.log" || fail "database wait cannot be overridden"
reset_state; database present; : >"$STATE/deployment-error"
guard_old
expect target_unreadable 3 "a deployment lookup that fails is not not_deployed"
reset_state; database present; echo 'unexpected' >"$STATE/tables"
guard_old
expect target_unreadable 3 "an unexpected query answer is not absent"
reset_state; database absent; write_floor ''
guard_new
expect target_unreadable 3 "an empty requiredCapabilities value"
reset_state; database absent; printf '{not json' >"$STATE/floor.json"
guard_new
expect target_unreadable 3 "a floor that does not parse"
pass "the database wait is bounded and failed reads are never read as absent"

# Without a floor an unreadable database stops only a release that is not known
# to be new enough: the newer one may be what repairs it.
for broken in rollout-error query-error deployment-error; do
  reset_state; database present; : >"$STATE/$broken"
  guard_new
  expect eligible 0 "a capable release with $broken"
  grep -q 'WARNING: the database could not be read' "$TMP/stderr" || fail "no warning with $broken"
  guard_old
  expect target_unreadable 3 "an older release with $broken"
  ! grep -q 'WARNING' "$TMP/stderr" || fail "a refusal with $broken warns that it continues"
done
# The label only could have lifted this refusal, so it does not become the reason.
reset_state; database unreadable
guard "$CAPABLE_TOOLING" --image control-api=example/control-api:gone
expect target_unreadable 3 "an unreadable label and an unreadable database"
grep -q 'MANIFEST_UNKNOWN' "$TMP/stderr" || fail "the registry error is hidden"
pass "an_unreadable_database_does_not_stop_a_capable_release"

# Tooling and image are both required.
reset_state; database present
guard "$OLD_TOOLING" --image control-api=example/control-api:new
expect release_below_floor 3 "capable image with old tooling"
guard "$CAPABLE_TOOLING" --image control-api=example/control-api:old
expect release_below_floor 3 "capable tooling with old image"
mkdir -p "$TMP/no-tooling-file" "$TMP/broken-tooling"
printf 'not json' >"$TMP/broken-tooling/control-api-release-capabilities.json"
guard "$TMP/no-tooling-file" --image control-api=example/control-api:new
expect release_below_floor 3 "a missing tooling file has no capability"
guard "$TMP/broken-tooling" --image control-api=example/control-api:new
expect pin_unreadable 3 "a tooling file that does not parse"
pass "the pins are capable only when the image and the tooling are"

# Without a floor only the schema capability decides. Any other one, here the
# first that shipped, gets the answers of a release that has none.
OTHER_TOOLING="$TMP/other-tooling"
mkdir -p "$OTHER_TOOLING"
printf '{"capabilities": ["runtime-role-login"]}\n' >"$OTHER_TOOLING/control-api-release-capabilities.json"
for db in not_deployed empty absent present partial unreadable; do
  reset_state; database "$db"
  guard "$TMP/no-tooling-file" --image control-api=example/control-api:old
  without="$REASON" without_rc="$RC"
  publish registry example/control-api:other runtime-role-login
  guard "$OTHER_TOOLING" --image control-api=example/control-api:other
  expect "$without" "$without_rc" "database=$db with runtime-role-login only"
done
[ "$without" = target_unreadable ] || fail "the comparison ran without a refusal"
reset_state; database absent; write_floor control-api:runtime-role-login
publish registry example/control-api:other runtime-role-login
guard "$OTHER_TOOLING" --image control-api=example/control-api:other
expect eligible 0 "a floor that names runtime-role-login"
guard_old
expect release_below_floor 3 "a floor that names runtime-role-login, older image"
pass "a capability that no floor names changes no answer"

reset_state; database absent; write_floor control-api:identity-foundation
guard_old
expect release_below_floor 3 "restored_backup_refuses_old_release"
guard_new
expect eligible 0 "restored_backup_refuses_old_release, newer release"
pass "restored_backup_refuses_old_release"

reset_state; database present; write_floor control-api:identity-foundation
guard "$OLD_TOOLING" --image control-api=example/control-api:old
expect release_below_floor 3 "guard_release_without_the_schema_is_refused_after_the_floor"
pass "guard_release_without_the_schema_is_refused_after_the_floor"

reset_state; database present; write_floor control-api:identity-foundation
guard "$CAPABLE_TOOLING" --image control-api=example/control-api:gone
expect pin_unreadable 3 "unreadable_label_is_not_older (registry)"
grep -q 'MANIFEST_UNKNOWN' "$TMP/stderr" || fail "the registry error is hidden"
publish registry example/control-api:only-registry identity-foundation
guard "$CAPABLE_TOOLING" --label-source docker --image control-api=example/control-api:only-registry
expect pin_unreadable 3 "unreadable_label_is_not_older (docker)"
! grep -q '^crane config .*only-registry' "$STATE/calls.log" \
  || fail "docker label source fell back to the registry"
pass "unreadable_label_is_not_older"

reset_state; database present; write_floor control-api:identity-foundation
guard_new
grep -q '^crane config --platform linux/amd64 example/control-api:new$' "$STATE/calls.log" \
  || fail "registry labels are not read with the linux/amd64 config"
reset_state; database absent
write_floor 'control-api:identity-foundation,gfs-controller:identity-canonical'
guard_new
expect pin_missing 3 "a_named_service_without_a_pin_is_refused"
no_label_read "a refusal for a missing pin"
publish registry example/gfs:new 'other, identity-canonical'
guard_new --image gfs-controller=example/gfs:new
expect eligible 0 "a named service with its pin"
pass "a_named_service_without_a_pin_is_refused"

reset_state; database present
printf '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"control-api-release-floor","namespace":"control-plane","resourceVersion":"41","labels":{"keep":"me"}},"data":{"identityAuthority":"legacy","deploymentId":"d-1"}}\n' \
  >"$STATE/floor.json"
guard_new --record-floor
expect floor_recorded 0 "recording_keeps_unrelated_keys"
ruby -rjson -e '
  map = JSON.parse(File.read(ARGV[0]))
  abort("resourceVersion") unless map.dig("metadata", "resourceVersion") == "41"
  abort("metadata label") unless map.dig("metadata", "labels") == { "keep" => "me" }
  abort("data") unless map["data"] == { "identityAuthority" => "legacy", "deploymentId" => "d-1",
    "requiredCapabilities" => "control-api:identity-foundation" }
' "$STATE/floor.json" || fail "recording_keeps_unrelated_keys"
grep -q '^floor-written replace' "$STATE/calls.log" || fail "an existing ConfigMap was not replaced"
pass "recording_keeps_unrelated_keys"

# Nothing was unreadable here: the floor and the database were read, and the
# write is what failed. The release itself is not refused.
for existing in none unrelated; do
  reset_state; database present; : >"$STATE/floor-write-error"
  [ "$existing" = none ] \
    || printf '{"kind":"ConfigMap","data":{"deploymentId":"d-1"}}\n' >"$STATE/floor.json"
  guard_new --record-floor
  expect floor_not_recorded 3 "a floor that cannot be written ($existing ConfigMap)"
  no_write "a floor that cannot be written ($existing ConfigMap)"
  grep -q 'could not write ConfigMap control-plane/control-api-release-floor' "$TMP/stderr" \
    || fail "the failed write does not name the ConfigMap"
  grep -q 'Error from server' "$TMP/stderr" || fail "the error of the API server is hidden"
done
# Without a write to do, the answers stay as they are.
guard_new
expect floor_missing 0 "a plain check when the floor cannot be written"
pass "a_floor_that_cannot_be_written_has_its_own_code"

usage_case() {
  RC=0
  FLOOR_STATE="$STATE" PATH="$BIN:$PATH" "$BASH" "$GUARD" "$@" >"$TMP/usage" 2>&1 || RC=$?
  [ "$RC" = 2 ] || fail "usage error expected for: $* (got $RC)"
}
reset_state
A_PIN='--image control-api=example/control-api:old'
usage_case
# shellcheck disable=SC2086
{
  usage_case --context c --namespace n $A_PIN
  usage_case --context c --namespace n $A_PIN --tooling-dir "$TMP/does-not-exist"
  usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" $A_PIN --image gfs-controller
  usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" $A_PIN --label-source both
  usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" $A_PIN --unknown
}
usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING"
grep -q 'no --image was given' "$TMP/usage" || fail "a call without an image does not say what is wrong"
# The second value of a repeated service must not be dropped in silence.
usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
  --image control-api=example/control-api:new --image gfs-controller=example/gfs:new \
  --image control-api=example/control-api:old
grep -q 'control-api was given twice' "$TMP/usage" || fail "a repeated service does not say what is wrong"
[ ! -s "$STATE/calls.log" ] || fail "a usage error reached the cluster or a registry"
pass "usage errors exit 2"

reset_state; database present; write_floor control-api:identity-foundation
publish daemon clerum/control-api:test identity-foundation
guard "$CAPABLE_TOOLING" --label-source docker --image control-api=clerum/control-api:test
expect eligible 0 "minikube_local_image_uses_docker"
grep -q '^docker\[minikube-daemon\] image inspect clerum/control-api:test$' "$STATE/calls.log" \
  || fail "a one-node profile was not read from minikube's daemon"
grep -q '^minikube -p test-context docker-env' "$STATE/calls.log" || fail "docker-env not used"
! grep -q '^crane' "$STATE/calls.log" || fail "docker label source called the registry"
: >"$STATE/calls.log"
printf 'node/one\nnode/two\n' >"$STATE/nodes"
guard "$CAPABLE_TOOLING" --label-source docker --image control-api=clerum/control-api:test
expect eligible 0 "multi-node profile"
grep -q '^docker\[host\] image inspect' "$STATE/calls.log" || fail "multi-node did not use the host daemon"
! grep -q '^minikube' "$STATE/calls.log" || fail "multi-node used docker-env"
pass "minikube_local_image_uses_docker"

# ---- run-control-api-db-migration.sh ----

# render <control-api ref> [with-others]
render() {
  cat >"$STATE/render.yaml" <<YAML
apiVersion: v1
kind: List
items:
  - apiVersion: v1
    kind: PersistentVolumeClaim
    metadata: {name: control-postgres-data, namespace: control-plane}
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: control-api, namespace: control-plane}
    spec:
      template:
        spec:
          containers:
            - name: control-api
              image: $1
YAML
  [ "${2:-}" = with-others ] || return 0
  cat >>"$STATE/render.yaml" <<YAML
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: workflow-recipes, namespace: control-plane}
    spec:
      template:
        spec:
          containers:
            - name: workflow-recipes
              image: example/workflow-recipes:new
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: host-context-controller, namespace: control-plane}
    spec:
      template:
        spec:
          containers:
            - name: host-context-controller
              image: example/hcc:new
              env:
                - name: CONTEXT_MAPPER_GFSC_IMAGE
                  value: example/gfs-controller:new
YAML
}

# migrate <scripts dir> [label source]; sets RC.
migrate() {
  RC=0
  rm -f "$STATE/job.json"
  FLOOR_STATE="$STATE" PATH="$BIN:$PATH" CONTEXT=fake-context ALLOWED_CONTEXTS=fake-context \
    CONTROL_API_IMAGE_LABEL_SOURCE="${2:-registry}" \
    "$BASH" "$1/run-control-api-db-migration.sh" --overlay "$TMP/overlay" \
    >"$TMP/stderr" 2>&1 || RC=$?
}
# Prints nothing when no line matches, so that the assertion using it reports.
line_of() { { grep -n "$1" "$STATE/calls.log" || true; } | head -1 | cut -d: -f1; }

reset_state; database absent; : >"$STATE/schema-on-job"
render example/control-api:new
migrate "$CAPABLE_TOOLING"
[ "$RC" = 0 ] || fail "capable migration run failed"
grep -q 'Release floor: floor_not_crossed' "$TMP/stderr" || fail "no check before the migration"
grep -q 'Release floor: floor_recorded' "$TMP/stderr" || fail "no record after the migration"
job_line="$(line_of '^job-created')"
verify_line="$(line_of '^kubectl exec')"
last_verify_line="$(grep -n '^kubectl wait --for=condition=complete' "$STATE/calls.log" | cut -d: -f1)"
floor_line="$(line_of '^floor-written')"
[ -n "$job_line" ] && [ -n "$verify_line" ] && [ -n "$floor_line" ] \
  && [ "$job_line" -lt "$last_verify_line" ] && [ "$last_verify_line" -lt "$floor_line" ] \
  || fail "floor_is_recorded_only_after_the_verified_job: order"
reset_state; database absent; : >"$STATE/schema-on-job"; : >"$STATE/verify-fails"
render example/control-api:new
migrate "$CAPABLE_TOOLING"
[ "$RC" != 0 ] || fail "failed verification was reported as success"
grep -q '^job-created' "$STATE/calls.log" || fail "the Job did not run"
no_write "floor_is_recorded_only_after_the_verified_job: failed verification"
pass "floor_is_recorded_only_after_the_verified_job"

# unrecorded <code>: runs a migration whose Job succeeds and whose floor is then
# not recorded for that reason. The release is not what failed.
unrecorded() {
  migrate "$CAPABLE_TOOLING"
  grep -q '^job-created' "$STATE/calls.log" || fail "$1: the Job did not run"
  grep -q 'Release floor: floor_not_crossed' "$TMP/stderr" || fail "$1: the first check did not pass"
  [ "$RC" = 1 ] || fail "$1: a verified migration without its floor ended with $RC"
  grep -q "the migration is applied and verified, but its release floor is not recorded ($1)" "$TMP/stderr" \
    || fail "$1: the message does not say what is done and what is missing"
  grep -q 'run this script again' "$TMP/stderr" || fail "$1: the message does not say what to do"
  ! grep -q 'refused this release' "$TMP/stderr" || fail "$1: a missing floor is reported as a refused release"
  no_write "$1 after a verified migration"
}
# The database stops answering between the verification and the record.
reset_state; database absent; : >"$STATE/schema-on-job"; : >"$STATE/query-error-after-job"
render example/control-api:new
unrecorded target_unreadable
# The first check reads no label, so a registry that fails shows only here.
reset_state; database absent; : >"$STATE/schema-on-job"
render example/control-api:unpublished
unrecorded pin_unreadable
grep -q 'MANIFEST_UNKNOWN: example/control-api:unpublished' "$TMP/stderr" \
  || fail "the registry's own error is not shown"
reset_state; database absent; : >"$STATE/schema-on-job"; : >"$STATE/floor-write-error"
render example/control-api:new
unrecorded floor_not_recorded
rm "$STATE/floor-write-error"
migrate "$CAPABLE_TOOLING"
[ "$RC" = 0 ] && grep -q '^floor-written create' "$STATE/calls.log" \
  || fail "the next run did not record the floor"
pass "a_verified_migration_never_ends_quietly_without_its_floor"

reset_state; database absent; : >"$STATE/job-fails"
render example/control-api:new
migrate "$CAPABLE_TOOLING"
[ "$RC" != 0 ] || fail "failed migration was reported as success"
grep -q '^job-created' "$STATE/calls.log" || fail "the Job did not run"
no_write "a failed first migration"
guard_old
expect floor_not_crossed 0 "a_failed_first_migration_leaves_the_old_release_deployable"
pass "a_failed_first_migration_leaves_the_old_release_deployable"

reset_state; database present
guard_old
expect release_below_floor 3 "interrupted before the record, old release"
render example/control-api:new
migrate "$CAPABLE_TOOLING"
[ "$RC" = 0 ] || fail "capable run after an interruption failed"
grep -q 'Release floor: floor_missing' "$TMP/stderr" || fail "interrupted state not reported"
grep -q '^floor-written create' "$STATE/calls.log" || fail "the next capable run did not record"
pass "an_interruption_between_commit_and_record_refuses_the_old_release_and_repairs"

reset_state; database present; write_floor control-api:identity-foundation
render example/control-api:old
migrate "$OLD_TOOLING"
[ "$RC" != 0 ] || fail "a refused release ran the migration"
grep -q 'refused this release: release_below_floor' "$TMP/stderr" || fail "the refusal does not name its reason"
grep -q '^kubectl get configmap control-api-release-floor' "$STATE/calls.log" || fail "guard not run"
! grep -Eq '^(job-created|kubectl (apply|create|delete))' "$STATE/calls.log" \
  || fail "refused_run_applies_no_prerequisite_and_creates_no_job"
pass "refused_run_applies_no_prerequisite_and_creates_no_job"

reset_state; database present
write_floor 'control-api:identity-foundation,workflow-recipes:identity-canonical,gfs-controller:identity-canonical'
publish registry example/workflow-recipes:new identity-canonical
publish registry example/gfs-controller:new identity-canonical
render example/control-api:new with-others
migrate "$CAPABLE_TOOLING"
[ "$RC" = 0 ] || fail "three capable pins were refused"
for ref in example/control-api:new example/workflow-recipes:new example/gfs-controller:new; do
  grep -q "^crane config --platform linux/amd64 $ref\$" "$STATE/calls.log" || fail "pin not passed: $ref"
done
render example/control-api:new
migrate "$CAPABLE_TOOLING"
[ "$RC" != 0 ] || fail "a floor service without a rendered image was accepted"
grep -q 'pin_missing' "$TMP/stderr" || fail "missing pin reason"
grep -q 'names no workflow-recipes image' "$TMP/stderr" || fail "omitted pin is not logged"
grep -q 'names no gfs-controller image' "$TMP/stderr" || fail "omitted pin is not logged"
# Every repository path into the migration script says where labels come from.
grep -q 'CONTROL_API_IMAGE_LABEL_SOURCE="${CONTROL_API_IMAGE_LABEL_SOURCE:-registry}"' \
  "$ROOT/deploy/scripts/converge-control-db-after-reset.sh" || fail "converge does not pass the label source"
[ "$(grep -c 'CONTROL_API_IMAGE_LABEL_SOURCE="\$MIGRATION_LABEL_SOURCE"' "$ROOT/scripts/minikube/full-setup.sh")" = 2 ] \
  || fail "full-setup does not pass the label source on both paths"
[ "$(grep -c 'CONTROL_API_IMAGE_LABEL_SOURCE=docker' "$ROOT/scripts/minikube/pre-gate-sync.sh")" = 2 ] \
  || fail "pre-gate-sync does not use docker labels for its migration and its deploy-all"
grep -q 'CONTROL_API_IMAGE_LABEL_SOURCE=docker' "$ROOT/Makefile" \
  || fail "the local database reset target does not use docker labels"
pass "every_caller_passes_three_pins"

reset_state; database absent; : >"$STATE/schema-on-job"
publish daemon clerum/control-api:test identity-foundation
render clerum/control-api:test
migrate "$CAPABLE_TOOLING" docker
[ "$RC" = 0 ] || fail "first minikube run failed"
grep -q 'Release floor: floor_recorded' "$TMP/stderr" || fail "first run did not record"
migrate "$CAPABLE_TOOLING" docker
[ "$RC" = 0 ] || fail "second minikube run failed"
grep -q 'Release floor: eligible' "$TMP/stderr" || fail "second run is not eligible"
! grep -q '^crane' "$STATE/calls.log" || fail "a local build was read from a registry"
pass "first_minikube_run_then_second_run_both_pass"

# ---- check-only mode and the pre-apply check of the minikube paths ----

# check_only <scripts dir> [extra arguments]; sets RC and REASON.
check_only() {
  local scripts="$1"
  shift
  RC=0
  REASON="$(FLOOR_STATE="$STATE" PATH="$BIN:$PATH" CONTEXT=fake-context ALLOWED_CONTEXTS=fake-context \
    "$BASH" "$scripts/run-control-api-db-migration.sh" --check-release-floor --overlay "$TMP/overlay" \
    "$@" 2>"$TMP/stderr")" || RC=$?
}
applies_nothing() {
  ! grep -Eq '^(job-created|floor-written|kubectl (apply|create|replace|delete|scale))' "$STATE/calls.log" \
    || fail "$1 changed the cluster"
}

reset_state; database present; write_floor control-api:identity-foundation
render example/control-api:new
check_only "$CAPABLE_TOOLING"
expect eligible 0 "check-only pass"
applies_nothing "a passing check-only run"
render example/control-api:old
check_only "$OLD_TOOLING"
expect release_below_floor 3 "check-only refusal"
applies_nothing "a refused check-only run"
reset_state; database present; render example/control-api:new
check_only "$CAPABLE_TOOLING"
expect floor_missing 0 "check-only never records"
applies_nothing "check-only with the schema and no floor"
RC=0
FLOOR_STATE="$STATE" PATH="$BIN:$PATH" CONTEXT=other-context ALLOWED_CONTEXTS=fake-context \
  "$BASH" "$CAPABLE_TOOLING/run-control-api-db-migration.sh" --check-release-floor \
  --overlay "$TMP/overlay" >"$TMP/stderr" 2>&1 || RC=$?
[ "$RC" != 0 ] && grep -q 'is not in ALLOWED_CONTEXTS' "$TMP/stderr" \
  || fail "check-only ignores the context allowlist"
pass "check_only_applies_nothing_and_returns_the_guard_code"

reset_state; database present; : >"$STATE/rollout-error"
guard_old
expect target_unreadable 3 "unready database"
grep -q 'bring it back first' "$TMP/stderr" || fail "no hint for a database that is not answering"
reset_state; database unreadable
guard_old
grep -q 'bring it back first' "$TMP/stderr" || fail "no hint for a query that fails"
reset_state; database present; : >"$STATE/floor-error"
guard_new
expect target_unreadable 3 "unreadable floor"
! grep -q 'bring it back first' "$TMP/stderr" || fail "database hint printed for an unreadable floor"
reset_state; database present; : >"$STATE/deployment-error"
guard_new
! grep -q 'is deployed but not answering' "$TMP/stderr" \
  || fail "claimed a deployment it could not look up"
pass "an_unready_database_says_what_to_do"

# A copy of the repository whose other deploy steps do nothing, so that the two
# minikube apply paths can run for real against the stubs.
REPO="$TMP/repo"
mkdir -p "$REPO"
cp -R "$ROOT/deploy" "$ROOT/scripts" "$ROOT/Makefile" "$REPO/"
cp "$OLD_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
for stubbed in require-t2-mutation-lock.sh render-profile-ui-origin-patch.sh \
  sync-external-rest-api-cors-origin.sh sync-auth-key.sh assert-rpc-proxy-edge-apply-safe.rb; do
  : >"$REPO/scripts/minikube/$stubbed"
done
: >"$REPO/deploy/scripts/apply-inter-service-tokens.sh"
PINNED_TAG="$(sed -n 's/^[[:space:]]*newTag:[[:space:]]*//p' \
  "$ROOT/deploy/components/ghcr-images/kustomization.yaml" | head -1)"

# The overlay-apply block of full-setup.sh, run as written.
FULL_SETUP_APPLY="$TMP/full-setup-apply.sh"
{
  echo 'set -euo pipefail'
  echo 'log() { :; }; ok() { :; }; check_profile_ui_origin_patch() { :; }; write_external_rest_api_origin() { :; }'
  sed -n '/^log "Applying kustomize overlay/,/^ok "Kustomize overlay applied or safely deferred"/p' \
    "$ROOT/scripts/minikube/full-setup.sh"
} >"$FULL_SETUP_APPLY"

# apply_path <full-setup|deploy-all> <local|ghcr>; sets RC.
apply_path() {
  RC=0
  : >"$STATE/calls.log"
  if [ "$1" = full-setup ]; then
    FLOOR_STATE="$STATE" PATH="$BIN:$PATH" PROFILE=test-context SCRIPT_DIR="$REPO/scripts/minikube" \
      IMAGE_SOURCE="$2" RESET_DB=false WRITER_RECOVERY=false \
      KC='kubectl --context=test-context' ACTIVE_MINIKUBE_RENDER_DIR="$TMP/overlay" \
      "$BASH" "$FULL_SETUP_APPLY" >"$TMP/stderr" 2>&1 || RC=$?
  else
    mkdir -p "$REPO/deploy/minikube"
    printf '{"generated":"g1","imageSource":"%s","imageTag":"%s","images":{}}\n' "$2" "$PINNED_TAG" \
      >"$REPO/deploy/minikube/.image-manifest.json"
    FLOOR_STATE="$STATE" PATH="$BIN:$PATH" \
      make -C "$REPO" MAKE=: MINIKUBE_PROFILE=test-context MINIKUBE_GFS_MUTATION=false \
      MINIKUBE_REAPPLY_INSTANCES=false minikube-deploy-all-body >"$TMP/stderr" 2>&1 || RC=$?
  fi
}
overlay_applied() { grep -q '^kubectl apply -f' "$STATE/calls.log"; }

for path in full-setup deploy-all; do
  for mode in local ghcr; do
    name="$path in $mode mode"
    reset_state; database present; write_floor control-api:identity-foundation
    publish daemon example/control-api:old
    render example/control-api:old
    apply_path "$path" "$mode"
    [ "$RC" != 0 ] || fail "$name accepted an older release"
    grep -q 'release_below_floor' "$TMP/stderr" || fail "$name does not name the refusal"
    ! grep -Eq '^(job-created|floor-written|kubectl (apply|create|replace|delete|scale))' \
      "$STATE/calls.log" || fail "$name applied something before refusing"
    if [ "$mode" = local ]; then
      grep -q '^docker\[minikube-daemon\] image inspect' "$STATE/calls.log" \
        && ! grep -q '^crane' "$STATE/calls.log" || fail "$name did not read docker labels"
    else
      grep -q '^crane config' "$STATE/calls.log" \
        && ! grep -q '^docker' "$STATE/calls.log" || fail "$name did not read registry labels"
    fi

    reset_state; database absent; render example/control-api:old
    apply_path "$path" "$mode"
    overlay_applied || fail "$name did not apply a release that passes"
    check_line="$(line_of '^kubectl get configmap control-api-release-floor')"
    apply_line="$(line_of '^kubectl apply -f')"
    [ -n "$check_line" ] && [ "$check_line" -lt "$apply_line" ] || fail "$name checks after the apply"

    reset_state; database present; : >"$STATE/rollout-error"; render example/control-api:old
    apply_path "$path" "$mode"
    overlay_applied || fail "$name did not continue over an unready database"
    grep -q 'WARNING.*target_unreadable' "$TMP/stderr" || fail "$name continues without a warning"
    grep -q -- '--timeout=30s' "$STATE/calls.log" || fail "$name does not use the short database wait"

    reset_state; database present; write_floor control-api:identity-foundation
    render example/control-api:unpublished
    apply_path "$path" "$mode"
    [ "$RC" != 0 ] && ! overlay_applied || fail "$name continued past pin_unreadable"
    grep -q 'pin_unreadable' "$TMP/stderr" || fail "$name: expected pin_unreadable"
  done
done
pass "full_setup_and_deploy_all_check_before_their_overlay_apply"

# pre-gate-sync on a ghcr profile: the control-api it built stands under the
# published ref in the profile's daemon, and its migration recorded the floor.
# The registry still has the older published image under that ref.
shadow_built() {
  reset_state; database present; write_floor control-api:identity-foundation
  publish daemon example/control-api:old identity-foundation
  render example/control-api:old
}
cp "$CAPABLE_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
shadow_built
CONTROL_API_IMAGE_LABEL_SOURCE=docker apply_path deploy-all ghcr
overlay_applied || fail "deploy-all refuses the shadow build that pre-gate-sync just migrated with"
! grep -q '^crane' "$STATE/calls.log" || fail "deploy-all read the published image instead of the shadow build"
shadow_built
apply_path deploy-all ghcr
[ "$RC" != 0 ] && ! overlay_applied && grep -q 'release_below_floor' "$TMP/stderr" \
  || fail "deploy-all on its own does not judge the published image"
cp "$OLD_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
pass "pre_gate_sync_deploys_the_shadow_build_it_migrated_with"

reset_state; database present; : >"$STATE/rollout-error"; render example/control-api:old
migrate "$OLD_TOOLING"
[ "$RC" != 0 ] && grep -q 'target_unreadable' "$TMP/stderr" \
  || fail "the migration run continued over an unreadable database"
applies_nothing "a migration run over an unreadable database"
check_only "$OLD_TOOLING"
expect target_unreadable 3 "check-only keeps the refusal"
pass "only_the_pre_apply_check_continues_over_target_unreadable"

# ---- the check before a database reset ----

# The reset itself only records that it was reached.
printf 'printf "storage-reset %%s\\n" "$*" >>"$FLOOR_STATE/calls.log"\n' \
  >"$REPO/deploy/scripts/reset-control-db-storage.sh"
: >"$REPO/deploy/scripts/converge-control-db-after-reset.sh"
printf 'echo detect-api-ip >>"$FLOOR_STATE/calls.log"\n' \
  >"$REPO/deploy/scripts/minikube-detect-k8s-api-ip.sh"

# The --reset-db block of full-setup.sh up to the storage reset, run as written.
FULL_SETUP_RESET="$TMP/full-setup-reset.sh"
{
  echo 'set -euo pipefail'
  echo 'log() { :; }; ok() { :; }; err() { printf "%s\n" "$*" >&2; }'
  sed -n '/^# 6a\. Optional DB reset/,/reset-control-db-storage\.sh/p' \
    "$ROOT/scripts/minikube/full-setup.sh"
  echo 'fi'
} >"$FULL_SETUP_RESET"

# reset_path <full-setup|make> <resume true|false> [local|ghcr]; sets RC.
reset_path() {
  RC=0
  : >"$STATE/calls.log"
  if [ "$1" = full-setup ]; then
    FLOOR_STATE="$STATE" PATH="$BIN:$PATH" PROFILE=test-context PROJECT_DIR="$REPO" \
      SCRIPT_DIR="$REPO/scripts/minikube" IMAGE_SOURCE="${3:-local}" RESET_DB=true \
      CONTROL_DB_RESET_PVC_UID=claim-uid CONTROL_DB_RESET_RESUME="$2" \
      KC='kubectl --context=test-context' ACTIVE_MINIKUBE_RENDER_DIR="$TMP/overlay" \
      ACTIVE_MINIKUBE_KUSTOMIZE_DIR="$TMP/overlay" \
      "$BASH" "$FULL_SETUP_RESET" >"$TMP/stderr" 2>&1 || RC=$?
  else
    FLOOR_STATE="$STATE" PATH="$BIN:$PATH" \
      make -C "$REPO" MAKE=: MINIKUBE_PROFILE=test-context CONTROL_DB_RESET_PVC_UID=claim-uid \
      CONTROL_DB_RESET_RESUME="$2" minikube-db-reset-body >"$TMP/stderr" 2>&1 || RC=$?
  fi
}
storage_reset() { grep -q '^storage-reset ' "$STATE/calls.log"; }

for path in full-setup make; do
  name="$path database reset"
  reset_state; database present; write_floor control-api:identity-foundation
  publish daemon example/control-api:old
  render example/control-api:old
  reset_path "$path" false
  [ "$RC" != 0 ] || fail "$name accepted an older release"
  grep -q 'release_below_floor' "$TMP/stderr" || fail "$name does not name the refusal"
  ! storage_reset || fail "$name wiped the database before refusing"
  applies_nothing "a refused $name"
  grep -q '^docker\[minikube-daemon\] image inspect' "$STATE/calls.log" \
    || fail "$name did not read docker labels"

  # A resumed reset is refused for an older release too, and leaves the data.
  reset_path "$path" true
  [ "$RC" != 0 ] && ! storage_reset || fail "resumed $name accepted an older release"

  reset_state; database absent; render example/control-api:old
  reset_path "$path" false
  storage_reset || fail "$name did not reset for a release that passes"
  check_line="$(line_of '^kubectl get configmap control-api-release-floor')"
  reset_line="$(line_of '^storage-reset ')"
  [ -n "$check_line" ] && [ "$check_line" -lt "$reset_line" ] || fail "$name checks after the reset"
  if [ "$path" = full-setup ]; then
    detect_line="$(line_of '^detect-api-ip')"
    [ -n "$detect_line" ] && [ "$detect_line" -lt "$check_line" ] \
      || fail "$name renders the overlay before its generated API server patch exists"
  fi

  # The recorded floor decides without the database, so an unready one neither
  # lets an older release wipe the data nor stops a newer one.
  reset_state; database present; : >"$STATE/rollout-error"
  write_floor control-api:identity-foundation
  publish daemon example/control-api:old
  render example/control-api:old
  reset_path "$path" false
  [ "$RC" != 0 ] && ! storage_reset && grep -q 'release_below_floor' "$TMP/stderr" \
    || fail "$name accepted an older release over an unready database"
  publish daemon example/control-api:new identity-foundation
  render example/control-api:new
  cp "$CAPABLE_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
  reset_path "$path" false
  cp "$OLD_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
  storage_reset || fail "$name of a capable release is blocked by an unready database"

  # Nothing is wiped while the floor is unknown: the migration after the wipe
  # would refuse the release with the data already gone.
  for resume in false true; do
    for damage in empty invalid garbled forbidden; do
      reset_state; database present
      damage_floor "$damage"
      render example/control-api:old
      reset_path "$path" "$resume"
      [ "$RC" != 0 ] && ! storage_reset \
        || fail "$name (resume=$resume) wiped the database over a floor that is $damage"
      applies_nothing "$name (resume=$resume) over a floor that is $damage"
      grep -q "ERROR.*$DAMAGE" "$TMP/stderr" \
        || fail "$name (resume=$resume) does not say that the floor is $damage"
      grep -q 'kubectl --context=test-context -n control-plane delete configmap control-api-release-floor' \
        "$TMP/stderr" || fail "$name (resume=$resume) gives no way out of a floor that is $damage"
    done
    rm "$STATE/floor-error" # and no ConfigMap: what the message says to do
    reset_path "$path" "$resume"
    storage_reset || fail "$name (resume=$resume) is still refused after the floor ConfigMap is deleted"
    if [ "$resume" = true ]; then
      grep -q '^storage-reset .*--resume' "$STATE/calls.log" || fail "$name lost --resume"
    fi
  done
done
reset_state; database present; write_floor control-api:identity-foundation
render example/control-api:old
reset_path full-setup false ghcr
[ "$RC" != 0 ] && ! storage_reset && grep -q '^crane config' "$STATE/calls.log" \
  || fail "full-setup reset in ghcr mode did not refuse from registry labels"
pass "a_database_reset_is_refused_before_the_data_is_wiped"

# Before a reset only the recorded floor counts: the reset removes the schema.
schema_without_floor() { reset_state; database present; render example/control-api:old; }
for path in full-setup make; do
  name="$path database reset"
  schema_without_floor
  reset_path "$path" false
  storage_reset || fail "$name without a recorded floor is refused for the schema it removes"
  grep -q 'the reset removes the schema' "$TMP/stderr" || fail "$name does not say why it continues"
  no_label_read "$name without a recorded floor"

  schema_without_floor
  write_floor control-api:identity-foundation
  reset_path "$path" false
  [ "$RC" != 0 ] && ! storage_reset || fail "$name accepted a release below the recorded floor"
  rm "$STATE/floor.json" # what the minikube guide says to do
  reset_path "$path" false
  storage_reset || fail "$name is still refused after the floor ConfigMap is deleted"

  schema_without_floor
  printf '{"apiVersion":"v1","kind":"ConfigMap","data":{}}\n' >"$STATE/floor.json"
  reset_path "$path" false
  storage_reset || fail "$name counts a ConfigMap without requiredCapabilities as a floor"
done
pass "before_a_database_reset_only_the_recorded_floor_counts"

for path in full-setup deploy-all; do
  schema_without_floor
  apply_path "$path" local
  [ "$RC" != 0 ] || fail "$path apply with the schema and no floor accepted an older release"
  applies_nothing "a refused $path apply without a recorded floor"
done
pass "before_an_apply_the_database_schema_still_counts"

# Only a floor that is not there, or that the cluster does not show, may be left
# unchecked before an apply. An unready database does not change that.
for path in full-setup deploy-all; do
  for db in ready unready; do
    for damage in empty invalid garbled; do
      name="$path apply over a floor that is $damage, database $db"
      schema_without_floor
      [ "$db" = ready ] || : >"$STATE/rollout-error"
      damage_floor "$damage"
      apply_path "$path" local
      [ "$RC" != 0 ] && ! overlay_applied || fail "$name continued"
      applies_nothing "$name"
      grep -q "ERROR.*$DAMAGE" "$TMP/stderr" || fail "$name does not say what is wrong"
      grep -q 'kubectl --context=test-context -n control-plane delete configmap control-api-release-floor' \
        "$TMP/stderr" || fail "$name gives no way out"
    done
  done

  schema_without_floor
  damage_floor forbidden
  apply_path "$path" local
  overlay_applied || fail "$path apply is blocked by a cluster that does not show the floor"
  grep -q 'WARNING.*target_unreadable' "$TMP/stderr" \
    || fail "$path apply continues past an unread floor without a warning"

  schema_without_floor
  printf '{"apiVersion":"v1","kind":"ConfigMap","data":{}}\n' >"$STATE/floor.json"
  : >"$STATE/rollout-error"
  apply_path "$path" local
  overlay_applied || fail "$path apply counts a ConfigMap without requiredCapabilities as a floor"
  grep -q 'WARNING.*target_unreadable' "$TMP/stderr" \
    || fail "$path apply continues over an unready database without a warning"
done
pass "a_damaged_floor_stops_an_apply_and_an_unready_target_does_not"

# ---- how long the migration script lets the guard wait for the database ----

guard_wait() { sed -n 's/^kubectl rollout status deployment\/control-postgres .*--timeout=//p' \
  "$STATE/calls.log" | head -1; }

# A recorded floor is judged without the database, so none is recorded here.
reset_state; database present
render example/control-api:new
check_only "$CAPABLE_TOOLING"
[ "$(guard_wait)" = 360s ] || fail "the guard does not wait as long as the migration: $(guard_wait)"
: >"$STATE/calls.log"
check_only "$CAPABLE_TOOLING" --timeout 10m
[ "$(guard_wait)" = 600s ] || fail "--timeout does not reach the guard: $(guard_wait)"
: >"$STATE/calls.log"
CONTROL_API_FLOOR_DB_WAIT_SECONDS=7 check_only "$CAPABLE_TOOLING"
[ "$(guard_wait)" = 7s ] || fail "an explicit database wait is overridden: $(guard_wait)"
: >"$STATE/calls.log"
migrate "$CAPABLE_TOOLING"
[ "$RC" = 0 ] && [ "$(guard_wait)" = 360s ] \
  || fail "the check before the migration does not wait as long as the migration: $(guard_wait)"
pass "the_migration_script_waits_as_long_for_the_guard_as_for_the_database"

printf 'PASS: control-api release floor guard\n'
