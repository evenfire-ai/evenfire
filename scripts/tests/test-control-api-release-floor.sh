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
# For the stubs. $STATE/signal-at holds a signal and a part of a call. When that call
# comes, every process of the run gets the signal, as from a terminal, and the call
# does nothing.
signal_at() {
  local signal call
  [ -e "$FLOOR_STATE/signal-at" ] || return 0
  read -r signal call <"$FLOOR_STATE/signal-at"
  [[ "$1" == *"$call"* ]] || return 0
  rm "$FLOOR_STATE/signal-at"
  kill "-$signal" 0
}
export -f signal_at

cat >"$BIN/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="${FLOOR_STATE:?}"
if [[ "${1:-}" == --context=* ]]; then shift; fi
args="$*"
printf 'kubectl %s\n' "$args" >>"$S/calls.log"
signal_at "kubectl $args"
case "$args" in
  'get configmap control-api-release-floor '*)
    [ ! -e "$S/floor-error" ] || { echo 'Error from server (Forbidden): configmaps is forbidden' >&2; exit 1; }
    [ ! -e "$S/floor-error-once" ] || { rm "$S/floor-error-once"; echo 'Unable to connect to the server' >&2; exit 1; }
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
  *deployment/control-api\ * | *deployment/workflow-recipes\ *)
    # The two services that pre-gate-sync.sh stops: their replica count, and the
    # count that a refused run noted, are files, so that they outlive one run.
    service=control-api
    [[ "$args" != *workflow-recipes* ]] || service=workflow-recipes
    if [ -e "$S/no-services" ]; then
      [[ "$args" != *--ignore-not-found* ]] || exit 0
      echo 'Error from server (NotFound): deployments.apps not found' >&2
      exit 1
    fi
    case "$args" in
      *'{.spec.replicas}|'*)
        printf '%s|' "$(cat "$S/replicas-$service")"
        [ ! -e "$S/held-$service" ] || cat "$S/held-$service"
        ;;
      *'{.spec.replicas}'*) cat "$S/replicas-$service" ;;
      scale\ *) printf '%s\n' "${args##*--replicas=}" >"$S/replicas-$service" ;;
      annotate\ *held-replicas-*) rm -f "$S/held-$service" ;;
      annotate\ *held-replicas=*)
        [ ! -e "$S/annotate-error" ] || { echo 'Error from server (Forbidden): forbidden' >&2; exit 1; }
        value="${args#*held-replicas=}"
        printf '%s' "${value%% *}" >"$S/held-$service"
        ;;
    esac
    ;;
  'get deployment host-context-controller '*'-o json')
    printf '{"spec":{"template":{"spec":{"containers":[{"env":[{"name":"%s","value":"signed-assertion-v1"}]}]}}}}\n' \
      CONTEXT_MAPPER_HOST_RPC_PROXY_EDGE_PROTOCOL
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
      [ ! -e "$S/other-writer.json" ] || mv "$S/other-writer.json" "$S/floor.json"
      [ ! -e "$S/floor.json" ] || { echo 'Error from server (AlreadyExists): configmaps already exists' >&2; exit 1; }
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
    [ ! -e "$S/other-writer.json" ] || mv "$S/other-writer.json" "$S/floor.json"
    cat >"$S/replacement.json"
    version='print JSON.parse(File.read(ARGV[0])).dig("metadata", "resourceVersion").to_s'
    [ "$(ruby -rjson -e "$version" "$S/replacement.json")" = "$(ruby -rjson -e "$version" "$S/floor.json")" ] \
      || { echo 'Error from server (Conflict): the object has been modified' >&2; exit 1; }
    mv "$S/replacement.json" "$S/floor.json"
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
signal_at "docker $*"
ref="${!#}"
file="$S/daemon/$(printf '%s' "$ref" | tr '/:' '__')"
[ -e "$file" ] || { echo "Error: No such image: $ref" >&2; exit 1; }
printf '[{"Config":%s}]\n' "$(ruby -rjson -e 'puts JSON.generate(JSON.parse(File.read(ARGV[0]))["config"])' "$file")"
STUB

cat >"$BIN/minikube" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf 'minikube %s\n' "$*" >>"${FLOOR_STATE:?}/calls.log"
[ ! -e "$FLOOR_STATE/no-daemon" ] || { echo '# this profile has no daemon to offer'; exit 0; }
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
        elif [ "$record" = record ] && [ "$floor/$db" = none/partial ]; then
          expect floor_not_recorded 3 "$name"
          no_write "$name"
          grep -q 'the schema is incomplete, so there is nothing to record yet' "$TMP/stderr" \
            || fail "$name does not say why nothing was recorded"
          ! grep -q 'could not write' "$TMP/stderr" || fail "$name blames the ConfigMap"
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

# Every state between "none of it" and "all of it" has a part of the schema: the
# plans table, the journal table, and the row of the migration that made them.
for found in 't|f|f' 'f|t|f' 'f|f|t' 't|t|f' 't|f|t' 'f|t|t'; do
  reset_state; database present
  printf '%s|t\n' "${found%|*}" >"$STATE/tables"
  printf '%s\n' "${found##*|}" >"$STATE/row"
  guard_old
  expect release_below_floor 3 "an old release on a schema with $found"
  guard_new
  expect floor_missing 0 "a capable release on a schema with $found"
done
pass "a_part_of_the_schema_is_never_read_as_none"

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
# A capability counts by its whole name.
mkdir -p "$TMP/similar-tooling"
printf '{"capabilities": ["identity-foundation-draft"]}\n' \
  >"$TMP/similar-tooling/control-api-release-capabilities.json"
publish registry example/control-api:similar 'no-identity-foundation,identity-foundation-draft'
guard "$CAPABLE_TOOLING" --image control-api=example/control-api:similar
expect release_below_floor 3 "an image with a similar capability"
guard "$TMP/similar-tooling" --image control-api=example/control-api:new
expect release_below_floor 3 "tooling with a similar capability"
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
pass "a capability that no floor names changes no answer"

# The floor names the schema as well, so that it decides without the database.
BOTH_TOOLING="$TMP/both-tooling"
mkdir -p "$BOTH_TOOLING"
printf '{"capabilities": ["identity-foundation", "runtime-role-login"]}\n' \
  >"$BOTH_TOOLING/control-api-release-capabilities.json"
reset_state; database absent
write_floor control-api:identity-foundation,control-api:runtime-role-login
publish registry example/control-api:both identity-foundation,runtime-role-login
guard "$BOTH_TOOLING" --image control-api=example/control-api:both
expect eligible 0 "a floor that names runtime-role-login"
guard "$BOTH_TOOLING" --image control-api=example/control-api:new
expect release_below_floor 3 "a floor that names runtime-role-login, image without it"
guard "$CAPABLE_TOOLING" --image control-api=example/control-api:both
expect release_below_floor 3 "a floor that names runtime-role-login, tooling without it"
pass "a floor that names runtime-role-login refuses a release without it"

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

# Nothing was unreadable here, and the schema is complete: only the write failed.
# So it has a code of its own, next to target_unreadable and floor_not_recorded.
for existing in none unrelated; do
  reset_state; database present; : >"$STATE/floor-write-error"
  [ "$existing" = none ] \
    || printf '{"kind":"ConfigMap","data":{"deploymentId":"d-1"}}\n' >"$STATE/floor.json"
  guard_new --record-floor
  expect floor_write_failed 3 "a floor that cannot be written ($existing ConfigMap)"
  no_write "a floor that cannot be written ($existing ConfigMap)"
  grep -q 'could not write ConfigMap control-plane/control-api-release-floor' "$TMP/stderr" \
    || fail "the failed write does not name the ConfigMap"
  grep -q 'Error from server' "$TMP/stderr" || fail "the error of the API server is hidden"
done
# Without a write to do, the answers stay as they are.
guard_new
expect floor_missing 0 "a plain check when the floor cannot be written"
pass "a_floor_that_cannot_be_written_has_its_own_code"

# ---- recording given entries ----

# A release whose three images and tooling have both capabilities.
CANONICAL_TOOLING="$TMP/canonical-tooling"
mkdir -p "$CANONICAL_TOOLING"
printf '{"capabilities": ["identity-foundation", "identity-canonical"]}\n' \
  >"$CANONICAL_TOOLING/control-api-release-capabilities.json"
THREE_ENTRIES=(--record-entry control-api:identity-canonical
  --record-entry gfs-controller:identity-canonical --record-entry workflow-recipes:identity-canonical)
THREE_ENTRIES_VALUE=control-api:identity-canonical,gfs-controller:identity-canonical,workflow-recipes:identity-canonical
publish_canonical() {
  publish registry example/control-api:canonical identity-foundation,identity-canonical
  publish registry example/gfs-controller:canonical identity-canonical
  publish registry example/workflow-recipes:canonical identity-canonical
}
guard_canonical() {
  guard "$CANONICAL_TOOLING" --image control-api=example/control-api:canonical \
    --image gfs-controller=example/gfs-controller:canonical \
    --image workflow-recipes=example/workflow-recipes:canonical "$@"
}
# floor_data_is <JSON object>: the whole data of the ConfigMap, nothing more.
floor_data_is() {
  ruby -rjson -e 'exit(JSON.parse(File.read(ARGV[0]))["data"] == JSON.parse(ARGV[1]))' \
    "$STATE/floor.json" "$1" || fail "$2: the floor holds $(cat "$STATE/floor.json")"
}

for db in not_deployed empty absent; do
  reset_state; database "$db"; publish_canonical
  guard_canonical "${THREE_ENTRIES[@]}"
  expect floor_recorded 0 "given entries, no floor, database=$db"
  grep -q '^floor-written create' "$STATE/calls.log" || fail "the first write is not a create ($db)"
  floor_data_is "{\"requiredCapabilities\":\"$THREE_ENTRIES_VALUE\"}" "given entries, database=$db"
done
pass "given_entries_are_recorded_into_an_absent_floor"

reset_state; database present; publish_canonical
printf '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"control-api-release-floor","namespace":"control-plane","resourceVersion":"41","labels":{"keep":"me"}},"data":{"other":"kept","identityReceiptId":"r-1","requiredCapabilities":"control-api:identity-foundation, control-api:identity-canonical"}}\n' \
  >"$STATE/floor.json"
guard_canonical "${THREE_ENTRIES[@]}"
expect floor_recorded 0 "given entries, existing floor"
grep -q '^floor-written replace' "$STATE/calls.log" || fail "an existing floor was not replaced"
no_database_read "given entries over a recorded floor"
floor_data_is '{"other":"kept","identityReceiptId":"r-1","requiredCapabilities":"control-api:identity-foundation,control-api:identity-canonical,gfs-controller:identity-canonical,workflow-recipes:identity-canonical"}' \
  "given entries, existing floor"
ruby -rjson -e '
  metadata = JSON.parse(File.read(ARGV[0]))["metadata"]
  exit(metadata["resourceVersion"] == "41" && metadata["labels"] == { "keep" => "me" })
' "$STATE/floor.json" || fail "the metadata of an existing floor was not kept"
: >"$STATE/calls.log"
guard_canonical "${THREE_ENTRIES[@]}"
expect eligible 0 "given entries that are all recorded"
no_write "a second run with the same entries"
pass "given_entries_are_merged_into_an_existing_floor"

for existing in none recorded; do
  reset_state; database absent; publish_canonical
  [ "$existing" = none ] || write_floor control-api:identity-foundation
  guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1 --dry-run
  expect eligible 0 "a dry run ($existing floor)"
  no_write "a dry run ($existing floor)"
done
pass "a_dry_run_checks_and_writes_nothing"

# The database may need the run that this check comes before.
reset_state; database unreadable; publish_canonical
guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1 --dry-run
expect eligible 0 "a dry run, database unreadable"
no_write "a dry run, database unreadable"
grep -q 'WARNING: the database could not be read' "$TMP/stderr" || fail "a dry run says nothing of the database"
guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1
expect target_unreadable 3 "entries for a database that cannot be read"
no_write "entries for a database that cannot be read"
publish registry example/control-api:canonical identity-canonical
guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1 --dry-run
expect release_below_floor 3 "a dry run, database unreadable, release without its schema"
pass "a_dry_run_does_not_need_the_database"

# lacks <description> <reason> <guard arguments>: refused, and nothing written.
lacks() {
  local name="$1" reason="$2" floor
  shift 2
  for floor in none recorded; do
    reset_state; database absent; publish_canonical
    publish registry example/gfs-controller:old other
    [ "$floor" = none ] || write_floor control-api:identity-foundation
    guard "$@" "${THREE_ENTRIES[@]}"
    expect "$reason" 3 "$name (floor=$floor)"
    no_write "$name (floor=$floor)"
    guard "$@" "${THREE_ENTRIES[@]}" --dry-run
    expect "$reason" 3 "$name (floor=$floor, dry run)"
  done
}
CONTROL_PIN=(--image control-api=example/control-api:canonical)
GFS_PIN=(--image gfs-controller=example/gfs-controller:canonical)
RECIPES_PIN=(--image workflow-recipes=example/workflow-recipes:canonical)
lacks "one image without a given entry" release_below_floor "$CANONICAL_TOOLING" \
  "${CONTROL_PIN[@]}" --image gfs-controller=example/gfs-controller:old "${RECIPES_PIN[@]}"
lacks "tooling without a given entry" release_below_floor "$CAPABLE_TOOLING" \
  "${CONTROL_PIN[@]}" "${GFS_PIN[@]}" "${RECIPES_PIN[@]}"
lacks "a given entry without its pin" pin_missing "$CANONICAL_TOOLING" \
  "${CONTROL_PIN[@]}" "${GFS_PIN[@]}"
lacks "a given entry with an unreadable pin" pin_unreadable "$CANONICAL_TOOLING" \
  "${CONTROL_PIN[@]}" "${GFS_PIN[@]}" --image workflow-recipes=example/workflow-recipes:gone
reset_state; database absent; publish_canonical; write_floor control-api:runtime-role-login
guard_canonical "${THREE_ENTRIES[@]}"
expect release_below_floor 3 "a release that lacks what the floor already requires"
no_write "a release that lacks what the floor already requires"
reset_state; database absent; publish_canonical; : >"$STATE/floor-error"
guard_canonical "${THREE_ENTRIES[@]}"
expect target_unreadable 3 "given entries, unreadable floor"
no_write "given entries, unreadable floor"
pass "a_release_that_lacks_a_given_entry_is_refused_and_nothing_is_written"

# Once the floor names the schema, the database is not asked any more, and until
# then it is. So a write adds the entry that its schema demands.
for db in present partial; do
  reset_state; database "$db"; publish_canonical; write_floor gfs-controller:identity-canonical
  guard_canonical "${THREE_ENTRIES[@]}"
  expect floor_recorded 0 "given entries, a schema that the floor does not name ($db)"
  floor_data_is '{"requiredCapabilities":"gfs-controller:identity-canonical,control-api:identity-foundation,control-api:identity-canonical,workflow-recipes:identity-canonical"}' \
    "given entries, a schema that the floor does not name ($db)"
  reset_state; database "$db"; publish_canonical
  guard_canonical "${THREE_ENTRIES[@]}"
  expect floor_recorded 0 "given entries over a schema without a floor ($db)"
  floor_data_is "{\"requiredCapabilities\":\"control-api:identity-foundation,$THREE_ENTRIES_VALUE\"}" \
    "given entries over a schema without a floor ($db)"
  reset_state; database "$db"; publish_canonical
  publish registry example/control-api:canonical identity-canonical
  guard_canonical "${THREE_ENTRIES[@]}"
  expect release_below_floor 3 "given entries, image without the schema ($db)"
  no_write "given entries, image without the schema ($db)"
done
reset_state; database unreadable; publish_canonical
guard_canonical "${THREE_ENTRIES[@]}"
expect target_unreadable 3 "given entries, no floor, unreadable database"
no_write "given entries, no floor, unreadable database"
write_floor gfs-controller:identity-canonical
guard_canonical "${THREE_ENTRIES[@]}"
expect target_unreadable 3 "given entries, a floor without the schema, unreadable database"
no_write "given entries, a floor without the schema, unreadable database"
pass "given_entries_never_hide_a_schema_that_has_no_floor_yet"

reset_state; database absent; publish_canonical
guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1
expect floor_recorded 0 "a deployment id, no floor"
[ "$(grep -c '^floor-written' "$STATE/calls.log")" = 1 ] || fail "entries and identity are not one write"
floor_data_is "{\"requiredCapabilities\":\"$THREE_ENTRIES_VALUE\",\"identityAuthority\":\"canonical\",\"deploymentId\":\"d-1\"}" \
  "a deployment id, no floor"
: >"$STATE/calls.log"
guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1
expect eligible 0 "the same deployment id again"
no_write "the same deployment id again"
guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-2
expect deployment_mismatch 3 "another deployment id"
no_write "another deployment id"
floor_data_is "{\"requiredCapabilities\":\"$THREE_ENTRIES_VALUE\",\"identityAuthority\":\"canonical\",\"deploymentId\":\"d-1\"}" \
  "another deployment id"
pass "a_deployment_id_is_written_once_and_with_its_entries"

# An authority without what it needs closes the administration of a deployment
# whose release does not know it.
publish_new() {
  publish registry example/control-api:canonical identity-foundation
  publish registry example/gfs-controller:canonical other
  publish registry example/workflow-recipes:canonical other
}
for existing in none recorded; do
  reset_state; database present; publish_new
  [ "$existing" = none ] || write_floor control-api:identity-foundation
  guard_canonical --record-entry control-api:identity-foundation --record-deployment d-1
  [ "$RC" = 2 ] || fail "a deployment id without its entries ($existing floor): exit $RC"
  no_write "a deployment id without its entries ($existing floor)"
  guard_canonical "${THREE_ENTRIES[@]:0:4}" --record-deployment d-1
  [ "$RC" = 2 ] && grep -q 'needs the entry workflow-recipes:identity-canonical' "$TMP/stderr" \
    || fail "a deployment id with two of three entries ($existing floor)"
  no_write "a deployment id with two of three entries ($existing floor)"
done
reset_state; database absent; publish_canonical
write_floor control-api:identity-canonical,gfs-controller:identity-canonical
guard_canonical --record-entry workflow-recipes:identity-canonical --record-deployment d-1
expect floor_recorded 0 "a deployment id, two entries recorded and one given"
floor_data_is "{\"requiredCapabilities\":\"$THREE_ENTRIES_VALUE\",\"identityAuthority\":\"canonical\",\"deploymentId\":\"d-1\"}" \
  "a deployment id, two entries recorded and one given"
pass "a_deployment_id_needs_every_entry_of_its_authority"

# control-api reads such a floor as unreadable. Nobody repairs it by guessing.
for data in '"identityAuthority":"legacy"' '"identityAuthority":"later","deploymentId":"d-1"' \
  '"identityAuthority":""' '"deploymentId":"d-1"' '"identityReceiptId":"r-1"' \
  '"identityAuthority":"canonical","deploymentId":" "'; do
  reset_state; database absent; publish_canonical
  printf '{"kind":"ConfigMap","data":{%s}}\n' "$data" >"$STATE/floor.json"
  cp "$STATE/floor.json" "$TMP/damaged.json"
  guard_canonical "${THREE_ENTRIES[@]}" --record-deployment d-1
  expect target_unreadable 3 "a floor with $data"
  no_write "a floor with $data"
  cmp -s "$TMP/damaged.json" "$STATE/floor.json" || fail "a floor with $data was changed"
done
pass "a_damaged_or_unknown_authority_is_never_overwritten"

# The migration script learns this way, without a request of its own, whether the
# floor of an ordinary deploy names unified accounts.
authority_is() { # <expected> <data of the floor, or empty for none>
  local without
  reset_state; database absent; publish_canonical
  [ -z "$2" ] || printf '{"kind":"ConfigMap","data":{%s}}\n' "$2" >"$STATE/floor.json"
  guard_canonical
  cp "$STATE/calls.log" "$TMP/calls-without.log"
  without="$REASON/$RC"
  : >"$STATE/calls.log"
  guard_canonical --authority-file "$TMP/authority"
  [ "$(cat "$TMP/authority")" = "$1" ] || fail "a floor with '$2' says $(cat "$TMP/authority"), expected $1"
  [ "$REASON/$RC" = "$without" ] || fail "a floor with '$2': $REASON/$RC, without the option $without"
  cmp -s "$TMP/calls-without.log" "$STATE/calls.log" || fail "a floor with '$2': other requests"
}
authority_is none ''
authority_is none '"requiredCapabilities":"control-api:identity-foundation"'
authority_is canonical '"identityAuthority":"canonical","deploymentId":"d-1"'
authority_is canonical '"identityAuthority":"canonical","deploymentId":"d-1","identityReceiptId":"r-1"'
authority_is damaged '"identityAuthority":"later","deploymentId":"d-1"'
authority_is damaged '"identityAuthority":"","deploymentId":"d-1"'
authority_is damaged '"deploymentId":"d-1"'
pass "the_authority_of_the_floor_is_told_without_another_request"

# ---- the identity keys by themselves ----

# The switch to unified accounts writes them right after its COMMIT, so nothing but
# the floor may be asked: a registry or a database that does not answer must not keep
# them away.
keys() { # <write|remove|remove-receipt|check> [arguments]
  RC=0
  REASON="$(FLOOR_STATE="$STATE" PATH="$BIN:$PATH" "$BASH" "$GUARD" --context test-context \
    --namespace control-plane --identity-keys "$@" 2>"$TMP/stderr")" || RC=$?
  no_label_read "--identity-keys $1"
  no_database_read "--identity-keys $1"
}
# identity_floor <JSON members of data>: with a label and a key that have to stay.
identity_floor() {
  printf '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"control-api-release-floor","namespace":"control-plane","resourceVersion":"41","labels":{"keep":"me"}},"data":{"other":"kept"%s}}\n' \
    "${1:+,$1}" >"$STATE/floor.json"
}
ENTRIES_KEY="\"requiredCapabilities\":\"$THREE_ENTRIES_VALUE\""
CANONICAL_KEYS='"identityAuthority":"canonical","deploymentId":"d-1"'
SWITCHED_KEYS="$CANONICAL_KEYS,\"identityReceiptId\":\"r-1\""
# unchanged_by <description>: the floor is the one of before, and there was no write.
unchanged_by() {
  no_write "$1"
  cmp -s "$TMP/before.json" "$STATE/floor.json" || fail "$1 changed the floor"
}
no_registry_and_database() {
  reset_state; database unreadable
  rm -rf "$STATE/registry" "$STATE/daemon"
}

for before in '' "$CANONICAL_KEYS"; do
  no_registry_and_database
  identity_floor "$ENTRIES_KEY${before:+,$before}"
  keys write --deployment d-1 --receipt r-1
  expect identity_keys_written 0 "the three keys over '$before'"
  [ "$(grep -c '^floor-written' "$STATE/calls.log")" = 1 ] || fail "the three keys are not one write"
  floor_data_is "{\"other\":\"kept\",$ENTRIES_KEY,$SWITCHED_KEYS}" "the three keys over '$before'"
  ruby -rjson -e '
    metadata = JSON.parse(File.read(ARGV[0]))["metadata"]
    exit(metadata["resourceVersion"] == "41" && metadata["labels"] == { "keep" => "me" })
  ' "$STATE/floor.json" || fail "the metadata of the floor was not kept"
  : >"$STATE/calls.log"
  keys write --deployment d-1 --receipt r-1
  expect identity_keys_unchanged 0 "the same three keys again"
  no_write "the same three keys again"
done
pass "the_three_identity_keys_are_one_write_that_asks_only_the_floor"

# refused_keys <reason> <data of the floor> <arguments>
refused_keys() {
  local reason="$1" data="$2"
  shift 2
  no_registry_and_database
  identity_floor "$data"
  cp "$STATE/floor.json" "$TMP/before.json"
  keys "$@"
  expect "$reason" 3 "--identity-keys $* over '$data'"
  unchanged_by "--identity-keys $* over '$data'"
}
# control-api closes the old accounts by these keys, so the floor has to keep every
# release without unified accounts away first.
refused_keys entries_missing '' write --deployment d-1 --receipt r-1
refused_keys entries_missing '"requiredCapabilities":"control-api:identity-canonical,gfs-controller:identity-canonical"' \
  write --deployment d-1 --receipt r-1
refused_keys deployment_mismatch "$ENTRIES_KEY,$CANONICAL_KEYS" write --deployment d-2 --receipt r-1
refused_keys receipt_mismatch "$ENTRIES_KEY,$SWITCHED_KEYS" write --deployment d-1 --receipt r-2
reset_state; database absent
keys write --deployment d-1 --receipt r-1
expect entries_missing 3 "the three keys without a ConfigMap"
no_write "the three keys without a ConfigMap"
pass "the_identity_keys_of_something_else_are_never_replaced"

no_registry_and_database
identity_floor "$ENTRIES_KEY,$SWITCHED_KEYS"
keys remove --deployment d-1
expect identity_keys_removed 0 "all keys removed"
[ "$(grep -c '^floor-written' "$STATE/calls.log")" = 1 ] || fail "the removal is not one write"
floor_data_is "{\"other\":\"kept\",$ENTRIES_KEY}" "all keys removed"
: >"$STATE/calls.log"
keys remove --deployment d-1
expect identity_keys_unchanged 0 "all keys removed again"
no_write "all keys removed again"
identity_floor "$ENTRIES_KEY,$SWITCHED_KEYS"
keys remove-receipt --deployment d-1
expect identity_keys_removed 0 "the receipt removed"
floor_data_is "{\"other\":\"kept\",$ENTRIES_KEY,$CANONICAL_KEYS}" "the receipt removed"
: >"$STATE/calls.log"
keys remove-receipt --deployment d-1
expect identity_keys_unchanged 0 "the receipt removed again"
no_write "the receipt removed again"
for action in remove remove-receipt; do
  refused_keys deployment_mismatch "$ENTRIES_KEY,$SWITCHED_KEYS" "$action" --deployment d-2
done
# Then nobody knows which deployment is about to do its first setup.
refused_keys identity_keys_missing "$ENTRIES_KEY" remove-receipt --deployment d-1
pass "the_identity_keys_go_and_the_requirements_stay"

for data in '"identityAuthority":"legacy"' '"identityAuthority":""' '"deploymentId":"d-1"' \
  '"identityReceiptId":"r-1"' '"identityAuthority":"canonical","deploymentId":" "' \
  "$CANONICAL_KEYS,\"identityReceiptId\":\"\""; do
  refused_keys target_unreadable "$ENTRIES_KEY,$data" write --deployment d-1 --receipt r-1
  refused_keys target_unreadable "$ENTRIES_KEY,$data" remove --deployment d-1
  refused_keys target_unreadable "$ENTRIES_KEY,$data" remove-receipt --deployment d-1
  refused_keys target_unreadable "$ENTRIES_KEY,$data" check --deployment d-1 --receipt r-1
done
pass "damaged_identity_keys_are_never_written_or_removed"

# The last step of a switch and of a restore: the floor says what the database says.
# checked <reason> <code> <data of the floor> [arguments]
checked() {
  local reason="$1" code="$2" data="$3"
  shift 3
  no_registry_and_database
  identity_floor "$data"
  cp "$STATE/floor.json" "$TMP/before.json"
  keys check "$@"
  expect "$reason" "$code" "--identity-keys check $* over '$data'"
  unchanged_by "--identity-keys check $*"
}
checked identity_keys_match 0 "$ENTRIES_KEY,$SWITCHED_KEYS" --deployment d-1 --receipt r-1
checked identity_keys_match 0 "$ENTRIES_KEY,$CANONICAL_KEYS" --deployment d-1
checked identity_keys_match 0 "$ENTRIES_KEY"
checked identity_keys_missing 3 "$ENTRIES_KEY" --deployment d-1 --receipt r-1
checked identity_keys_unexpected 3 "$ENTRIES_KEY,$SWITCHED_KEYS"
checked deployment_mismatch 3 "$ENTRIES_KEY,$SWITCHED_KEYS" --deployment d-2 --receipt r-1
checked receipt_mismatch 3 "$ENTRIES_KEY,$SWITCHED_KEYS" --deployment d-1 --receipt r-2
# control-api serves with this one, as after a first setup, and with none of the others.
checked receipt_missing 3 "$ENTRIES_KEY,$CANONICAL_KEYS" --deployment d-1 --receipt r-1
checked receipt_mismatch 3 "$ENTRIES_KEY,$SWITCHED_KEYS" --deployment d-1
pass "the_floor_is_compared_with_what_the_database_says"

for action in write remove remove-receipt; do
  arguments=(--deployment d-1)
  [ "$action" != write ] || arguments+=(--receipt r-1)
  data="$ENTRIES_KEY,$SWITCHED_KEYS"
  [ "$action" != write ] || data="$ENTRIES_KEY"
  no_registry_and_database; identity_floor "$data"; : >"$STATE/floor-write-error"
  keys "$action" "${arguments[@]}"
  expect floor_write_failed 3 "$action, a floor that cannot be written"
  no_registry_and_database; identity_floor "$data"; : >"$STATE/floor-error"
  keys "$action" "${arguments[@]}"
  expect target_unreadable 3 "$action, a floor that cannot be read"
  no_registry_and_database; identity_floor "$data"
  printf '{"kind":"ConfigMap","metadata":{"resourceVersion":"42"},"data":{"other":"writer"}}\n' >"$STATE/other-writer.json"
  keys "$action" "${arguments[@]}"
  expect floor_write_failed 3 "$action, a second writer"
  floor_data_is '{"other":"writer"}' "$action, a second writer"
done
pass "a_failed_write_of_the_identity_keys_is_never_a_success"

# After a switch every path that deploys goes on as before, and none of them can take
# a key away or bring back a release that does not know unified accounts.
no_registry_and_database
mkdir -p "$STATE/registry"; publish_canonical
identity_floor "\"requiredCapabilities\":\"control-api:identity-foundation,$THREE_ENTRIES_VALUE\",$SWITCHED_KEYS"
cp "$STATE/floor.json" "$TMP/before.json"
for mode in '' --record-floor; do
  guard_canonical ${mode:+"$mode"}
  expect eligible 0 "the running release after a switch ${mode:-without a write}"
  unchanged_by "the running release after a switch ${mode:-without a write}"
done
for service in control-api gfs-controller workflow-recipes; do
  publish_canonical
  publish registry "example/$service:canonical" identity-foundation
  for mode in '' --record-floor; do
    guard_canonical ${mode:+"$mode"}
    expect release_below_floor 3 "$service without unified accounts after a switch ${mode:-}"
    unchanged_by "$service without unified accounts after a switch ${mode:-}"
  done
done
# The first record of the schema is the one write that --record-floor makes here.
reset_state; database present; publish_canonical
identity_floor "$ENTRIES_KEY,$SWITCHED_KEYS"
guard_canonical --record-floor
expect floor_recorded 0 "the first record of the schema after a switch"
floor_data_is "{\"other\":\"kept\",\"requiredCapabilities\":\"$THREE_ENTRIES_VALUE,control-api:identity-foundation\",$SWITCHED_KEYS}" \
  "the first record of the schema after a switch"
pass "a_later_deploy_keeps_the_identity_keys_and_refuses_older_images"

# Another writer records something between the read and the write.
for existing in none recorded; do
  reset_state; database absent; publish_canonical
  [ "$existing" = none ] || write_floor control-api:identity-foundation
  printf '{"kind":"ConfigMap","metadata":{"resourceVersion":"8"},"data":{"requiredCapabilities":"control-api:runtime-role-login"}}\n' \
    >"$STATE/other-writer.json"
  guard_canonical "${THREE_ENTRIES[@]}"
  expect floor_write_failed 3 "a second writer ($existing floor)"
  no_write "a second writer ($existing floor)"
  floor_data_is '{"requiredCapabilities":"control-api:runtime-role-login"}' "a second writer ($existing floor)"
done
reset_state; database present
printf '{"kind":"ConfigMap","metadata":{"resourceVersion":"8"},"data":{"requiredCapabilities":"control-api:runtime-role-login"}}\n' \
  >"$STATE/other-writer.json"
guard_new --record-floor
expect floor_write_failed 3 "a second writer (--record-floor)"
floor_data_is '{"requiredCapabilities":"control-api:runtime-role-login"}' "a second writer (--record-floor)"
pass "two_writers_never_overwrite_each_other"

# A floor that names other services only says nothing about control-api yet: the
# database decides, as before the first record. The other entries count as ever.
for others in gfs-controller:identity-canonical \
  'gfs-controller:identity-canonical,old-control-api:identity-foundation'; do
  name="a floor without control-api ($others)"
  other_pins=(--image gfs-controller=example/gfs:new --image old-control-api=example/control-api:new)
  reset_state; write_floor "$others"
  publish registry example/gfs:new identity-canonical
  publish registry example/gfs:old

  database present
  guard_old "${other_pins[@]}"
  expect release_below_floor 3 "$name, an old release on the new schema"
  guard_new "${other_pins[@]}"
  expect floor_missing 0 "$name, a capable release"
  no_write "$name"
  database partial
  guard_old "${other_pins[@]}"
  expect release_below_floor 3 "$name, an old release on a part of the schema"
  database unreadable
  guard_old "${other_pins[@]}"
  expect target_unreadable 3 "$name, an old release and an unreadable database"
  guard_new "${other_pins[@]}"
  expect eligible 0 "$name, a capable release and an unreadable database"
  database absent
  guard_old "${other_pins[@]}"
  expect floor_not_crossed 0 "$name, an old release without the schema"
  guard_old "${other_pins[@]/example\/gfs:new/example/gfs:old}"
  expect release_below_floor 3 "$name, another service that lacks its entry"
  guard_old
  expect pin_missing 3 "$name, another service without a pin"

  # The first record adds the entry and keeps the others.
  database present
  guard_new "${other_pins[@]}" --record-floor
  expect floor_recorded 0 "$name, the first record"
  [ "$(ruby -rjson -e 'puts JSON.parse(File.read(ARGV[0]))["data"]["requiredCapabilities"]' "$STATE/floor.json")" \
    = "$others,control-api:identity-foundation" ] || fail "$name: the first record lost an entry"
  database absent
  guard_old "${other_pins[@]}"
  expect release_below_floor 3 "$name, after the first record"
done
pass "a_floor_without_control_api_does_not_let_an_old_control_api_through"

# An entry for control-api with only another capability does not name the schema
# either.
EARLIER_TOOLING="$TMP/earlier-scripts"
cp -R "$OLD_TOOLING" "$EARLIER_TOOLING"
reset_state; database present; write_floor control-api:earlier
publish registry example/control-api:old earlier
publish registry example/control-api:new earlier,identity-foundation
printf '{"capabilities": ["earlier"]}\n' >"$EARLIER_TOOLING/control-api-release-capabilities.json"
guard "$EARLIER_TOOLING" --image control-api=example/control-api:old
expect release_below_floor 3 "a floor with another capability of control-api, an old release on the new schema"
printf '{"capabilities": ["earlier", "identity-foundation"]}\n' >"$EARLIER_TOOLING/control-api-release-capabilities.json"
guard "$EARLIER_TOOLING" --image control-api=example/control-api:new
expect floor_missing 0 "a floor with another capability of control-api, a capable release"
guard "$EARLIER_TOOLING" --image control-api=example/control-api:new --record-floor
expect floor_recorded 0 "a floor with another capability of control-api, the first record of the schema"
grep -q '"requiredCapabilities":"control-api:earlier,control-api:identity-foundation"' "$STATE/floor.json" \
  || fail "the first record of the schema did not add its entry"
pass "a_floor_that_does_not_name_the_schema_leaves_the_decision_to_the_database"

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
for entry in '' identity-canonical control-api: 'control-api:identity-canonical,x:y' 'control-api:Identity'; do
  usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
    --image control-api=example/control-api:old --record-entry "$entry"
done
for id in '' ' ' 'a b' '-d' 'a,b' "$(printf 'a\nb')"; do
  usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
    --image control-api=example/control-api:old --record-entry control-api:x --record-deployment "$id"
done
usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
  --image control-api=example/control-api:old --record-deployment d-1
usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
  --image control-api=example/control-api:old --record-entry control-api:x --record-floor
usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
  --image control-api=example/control-api:old --dry-run
KEYS_CALL=(--context c --namespace n --identity-keys)
usage_case "${KEYS_CALL[@]}"
usage_case "${KEYS_CALL[@]}" other --deployment d-1
usage_case "${KEYS_CALL[@]}" write --deployment d-1
usage_case "${KEYS_CALL[@]}" write --receipt r-1
usage_case "${KEYS_CALL[@]}" remove
usage_case "${KEYS_CALL[@]}" remove-receipt
usage_case "${KEYS_CALL[@]}" remove --deployment d-1 --receipt r-1
usage_case "${KEYS_CALL[@]}" check --receipt r-1
for id in '' ' ' 'a b' '-d' 'a,b' "$(printf 'a\nb')"; do
  usage_case "${KEYS_CALL[@]}" write --deployment "$id" --receipt r-1
  usage_case "${KEYS_CALL[@]}" write --deployment d-1 --receipt "$id"
done
# These belong to a release, and nothing of a release is looked at here.
usage_case "${KEYS_CALL[@]}" remove --deployment d-1 --image control-api=example/control-api:old
usage_case "${KEYS_CALL[@]}" remove --deployment d-1 --tooling-dir "$OLD_TOOLING"
usage_case "${KEYS_CALL[@]}" remove --deployment d-1 --record-floor
usage_case "${KEYS_CALL[@]}" remove --deployment d-1 --record-entry control-api:x
usage_case "${KEYS_CALL[@]}" remove --deployment d-1 --dry-run
usage_case --context c --namespace n --tooling-dir "$OLD_TOOLING" \
  --image control-api=example/control-api:old --deployment d-1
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
# An answer without a daemon would leave the host's one selected, whose image of
# the same name says nothing about the profile.
printf 'node/one\n' >"$STATE/nodes"
: >"$STATE/calls.log"
: >"$STATE/no-daemon"
guard "$CAPABLE_TOOLING" --label-source docker --image control-api=clerum/control-api:test
expect pin_unreadable 3 "a profile whose daemon is not known"
! grep -q '^docker' "$STATE/calls.log" || fail "the host daemon was read for a one-node profile"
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
unrecorded floor_write_failed
rm "$STATE/floor-write-error"
migrate "$CAPABLE_TOOLING"
[ "$RC" = 0 ] && grep -q '^floor-written create' "$STATE/calls.log" \
  || fail "the next run did not record the floor"

# The Job leaves only a part of the schema.
reset_state; database partial
render example/control-api:new
migrate "$CAPABLE_TOOLING"
grep -q '^job-created' "$STATE/calls.log" || fail "the Job did not run"
[ "$RC" != 0 ] || fail "a migration that left the schema incomplete ended as a success"
grep -q 'the migration Job completed, but the schema is incomplete' "$TMP/stderr" \
  || fail "the incomplete schema is not explained"
! grep -q 'refused this release' "$TMP/stderr" || fail "the release is blamed for an incomplete schema"
! grep -q 'the migration is applied and verified' "$TMP/stderr" \
  || fail "an incomplete schema is reported as an applied migration"
no_write "a migration that left the schema incomplete"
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

# A floor that is in order is not to be deleted: that would lose what it records.
keeps_a_good_floor() { # <name>
  [ "$RC" != 0 ] || fail "$1 continued"
  applies_nothing "$1"
  grep -q 'ERROR: the release floor is recorded and in order, but' "$TMP/stderr" || fail "$1 does not say what is wrong"
  ! grep -q 'delete configmap' "$TMP/stderr" || fail "$1 offers to delete a floor that is in order"
}
for path in full-setup deploy-all; do
  schema_without_floor; write_floor control-api:identity-foundation; : >"$STATE/floor-error-once"
  apply_path "$path" local
  keeps_a_good_floor "$path apply over a floor that could not be read at first"
done
# The database decides under a floor of another service, and cannot be read.
for path in full-setup deploy-all reset-full-setup reset-make; do
  schema_without_floor; : >"$STATE/rollout-error"
  write_floor workflow-recipes:identity-canonical
  publish daemon example/control-api:old
  publish daemon example/workflow-recipes:new identity-canonical
  render example/control-api:old with-others
  case "$path" in
    reset-*) reset_path "${path#reset-}" false ;;
    *) apply_path "$path" local ;;
  esac
  keeps_a_good_floor "$path under a floor of another service, with an unreadable database"
  ! storage_reset || fail "$path wiped the database"
done
pass "a_floor_that_is_in_order_is_never_offered_for_deletion"

# ---- full-setup.sh: the check before the CRDs ----

# From the identity checks of the cluster to the CRDs, run as written.
FULL_SETUP_CRDS="$TMP/full-setup-crds.sh"
{
  echo 'set -euo pipefail'
  echo 'log() { :; }; ok() { :; }; step_header() { :; }; err() { printf "%s\n" "$*" >&2; }'
  echo 't2_profile_status() { :; }; t2_context_check() { :; }; t2_profile_context_identity_check() { :; }'
  echo 'guard_interrupted_writer_recovery() { echo writer-recovery-fence >>"$FLOOR_STATE/calls.log"; }'
  sed -n '/^t2_profile_status$/,/^ok "All CRDs installed"/p' "$ROOT/scripts/minikube/full-setup.sh"
} >"$FULL_SETUP_CRDS"
grep -q 'clerum-crds/crds/' "$FULL_SETUP_CRDS" || fail "the CRD block of full-setup.sh was not found"

# setup_crds <local|ghcr> <reset true|false> <skip build true|false>; sets RC.
setup_crds() {
  RC=0
  : >"$STATE/calls.log"
  FLOOR_STATE="$STATE" PATH="$BIN:$PATH" PROFILE=test-context PROJECT_DIR="$REPO" \
    SCRIPT_DIR="$REPO/scripts/minikube" IMAGE_SOURCE="$1" RESET_DB="$2" SKIP_BUILD="$3" TOTAL_STEPS=9 \
    KC='kubectl --context=test-context' ACTIVE_MINIKUBE_RENDER_DIR="$TMP/overlay" \
    ACTIVE_MINIKUBE_KUSTOMIZE_DIR="$TMP/overlay" \
    "$BASH" "$FULL_SETUP_CRDS" >"$TMP/stderr" 2>&1 || RC=$?
}
crds_applied() { grep -q '^kubectl apply -f .*/crds/' "$STATE/calls.log"; }
capable_tooling_in_repo() { cp "$CAPABLE_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"; }
old_tooling_in_repo() { cp "$OLD_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"; }

# The profile runs the newer image; the checkout is older.
for mode in 'local false' 'ghcr false' 'ghcr true'; do
  name="full-setup ($mode) of an older checkout"
  reset_state; database present; write_floor control-api:identity-foundation
  publish daemon example/control-api:new identity-foundation
  render example/control-api:new
  [ "$mode" = 'local false' ] || render example/control-api:old
  # shellcheck disable=SC2086
  for reset in false true; do
    setup_crds ${mode% *} "$reset" "${mode#* }"
    [ "$RC" != 0 ] || fail "$name, reset=$reset, was accepted"
    grep -q 'release_below_floor' "$TMP/stderr" || fail "$name, reset=$reset, does not name the refusal"
    ! grep -q '^writer-recovery-fence' "$STATE/calls.log" || fail "$name, reset=$reset, fenced the writers"
    applies_nothing "$name, reset=$reset,"
  done
done
# Without a build the image that is there runs, so its label counts too.
reset_state; database present; write_floor control-api:identity-foundation
publish daemon example/control-api:old
render example/control-api:old
capable_tooling_in_repo
setup_crds local false true
old_tooling_in_repo
[ "$RC" != 0 ] && ! crds_applied || fail "full-setup --skip-build does not look at the image it is going to run"
pass "full_setup_refuses_an_older_release_before_the_crds"

# Everything else goes on: no database yet, a newer checkout, a database that is
# wiped anyway, and a cluster that this setup may be about to repair.
for db in not_deployed absent; do
  reset_state; database "$db"; render example/control-api:old
  setup_crds local true false
  [ "$RC" = 0 ] && crds_applied || fail "full-setup stops on a profile whose database is $db"
  setup_crds local false false
  [ "$RC" = 0 ] && crds_applied || fail "full-setup, keeping the database, stops when it is $db"
  no_label_read "full-setup on a profile whose database is $db"
done
reset_state; database present; write_floor control-api:identity-foundation
render example/control-api:unbuilt
capable_tooling_in_repo
setup_crds local false false
old_tooling_in_repo
[ "$RC" = 0 ] && crds_applied || fail "full-setup refuses a capable checkout before its first build"
check_line="$(line_of '^kubectl get configmap control-api-release-floor')"
detect_line="$(line_of '^detect-api-ip')"
apply_line="$(line_of '^kubectl apply -f')"
[ -n "$detect_line" ] && [ "$detect_line" -lt "$check_line" ] && [ "$check_line" -lt "$apply_line" ] \
  || fail "full-setup does not check between its generated patches and its first apply"
schema_without_floor
setup_crds local true false
[ "$RC" = 0 ] && crds_applied || fail "full-setup counts the schema that its reset removes"
schema_without_floor; : >"$STATE/rollout-error"
setup_crds local false false
[ "$RC" = 0 ] && crds_applied || fail "full-setup is blocked by an unready database"
grep -q 'WARNING.*target_unreadable' "$TMP/stderr" || fail "full-setup goes on unchecked without a warning"
pass "full_setup_goes_on_without_a_database_and_with_a_newer_checkout"

# ---- pre-gate-sync: a check before it changes anything, one after its build ----

# The cluster part of pre-gate-sync.sh, run as written in the copy of the
# repository, with its real fences and its real EXIT trap. What has nothing to do
# with the release floor is replaced by recorders. A build puts what $STATE/built
# says into the profile's daemon, under the tag the services already use.
PRE_GATE="$REPO/scripts/minikube/pre-gate-sync.sh"
: >"$REPO/deploy/scripts/provision-control-api-runtime-roles.sh"
: >"$REPO/scripts/minikube/rpc-proxy-edge-rollout-gate.sh"
PRE_GATE_RUN="$TMP/pre-gate-run.sh"
{
  cat <<'DRIVER'
set -- --gate manual --skip-port-forwards
export PRE_GATE_SYNC_CONFIG_ONLY=true MINIKUBE_PROFILE=test-context IMAGE_SOURCE=local
source "$PRE_GATE" >/dev/null
record() { printf '%s\n' "$*" >>"$FLOOR_STATE/calls.log"; }
for replaced in preflight_host_lifecycle_probe run_if_changed ensure_artifact \
  assert_no_legacy_prompt_bridge_grants ensure_evenfire_registry incremental_restart_targets \
  assert_workflow_gateway_prompt_bridge_finalization_route assert_hcc_gateway_np08_routes \
  rollout_namespace_deployments incremental_verify_gfs_if_required rollout_restart_with_retry \
  persist_state has_changed; do
  eval "$replaced() { :; }"
done
has_changed() { return 1; }
cluster_marker_matches() { [ -e "$FLOOR_STATE/marker-matches" ]; }
persist_cluster_marker() { record marker-stamped; }
pre_gate_marker_cluster_fingerprint() { echo fingerprint; }
pre_gate_marker_infra_fingerprint() { echo fingerprint; }
incremental_plan() {
  record "plan forced=$FORCE_CLUSTER_SYNC"
  INCREMENTAL_TARGETS=('control-api|control-plane|control-api')
  INCREMENTAL_FULL_DEPLOYMENT=true
}
incremental_build_images() {
  record build
  [ ! -e "$FLOOR_STATE/build-fails" ] || return 1
  cp "$FLOOR_STATE/built" "$FLOOR_STATE/daemon/clerum_control-api_test"
  [ ! -e "$FLOOR_STATE/build-breaks-overlay" ] || rm "$FLOOR_STATE/render.yaml"
}
# The GFS step runs its probe inside control-api.
provision_gfs_serving() {
  record "gfs-provisioning control-api=$(cat "$FLOOR_STATE/replicas-control-api")"
  [ "$(cat "$FLOOR_STATE/replicas-control-api")" != 0 ]
}
make() { record "make $*"; }
PRE_GATE_RENDER_DIR="$OVERLAY"
DRIVER
  sed -n '/^log "Evaluating sync requirements/,$p' "$ROOT/scripts/minikube/pre-gate-sync.sh"
} >"$PRE_GATE_RUN"

# pre_gate <old|capable>: a run of a checkout with that tooling; sets RC. It has
# a process group of its own, so that an interruption ends the run and not the test.
OWN_GROUP='trap("INT", "DEFAULT"); Process.setpgid(0, 0); exec(*ARGV)'
pre_gate() {
  RC=0
  : >"$STATE/calls.log"
  rm -f "$STATE/job.json"
  local tooling="$OLD_TOOLING"
  [ "$1" = old ] || tooling="$CAPABLE_TOOLING"
  cp "$tooling/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
  FLOOR_STATE="$STATE" PATH="$BIN:$PATH" TMPDIR="$TMP" PRE_GATE="$PRE_GATE" OVERLAY="$TMP/overlay" \
    ruby -e "$OWN_GROUP" "$BASH" "$PRE_GATE_RUN" >"$TMP/stderr" 2>&1 </dev/null || RC=$?
  cp "$OLD_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
}
# running <control-api> <workflow-recipes>: the replica counts now.
running() {
  [ "$(cat "$STATE/replicas-control-api") $(cat "$STATE/replicas-workflow-recipes")" = "$1 $2" ]
}
# profile <built capabilities>: a profile with both services running, and what
# the next build makes of control-api.
profile() {
  reset_state; database present
  render clerum/control-api:test
  publish daemon clerum/control-api:test identity-foundation
  image_config "${1:-}" >"$STATE/built"
  echo 1 >"$STATE/replicas-control-api"
  echo 2 >"$STATE/replicas-workflow-recipes"
}

# An older checkout is refused by its deploy tooling. The image on the profile
# still is the newer one, so its label must neither be asked nor believed.
for floor in recorded none; do
  name="pre-gate-sync of an older checkout, floor $floor"
  profile
  [ "$floor" = none ] || write_floor 'control-api:identity-foundation,workflow-recipes:identity-canonical'
  render clerum/control-api:test with-others
  pre_gate old
  [ "$RC" != 0 ] || fail "$name was accepted"
  grep -q 'release_below_floor' "$TMP/stderr" || fail "$name does not name the refusal"
  grep -q 'the deploy tooling in .* lacks identity-foundation' "$TMP/stderr" || fail "$name does not say what lacks"
  ! grep -Eq 'image .* lacks' "$TMP/stderr" || fail "$name judges an image that is not built yet"
  no_label_read "$name"
  ! grep -Eq '^(make|build|kubectl scale)' "$STATE/calls.log" || fail "$name changed something before refusing"
  applies_nothing "$name"
  running 1 2 || fail "$name stopped a service"
  ! grep -q 'STOPPED' "$TMP/stderr" || fail "$name says that something is stopped"
done
pass "pre_gate_sync_refuses_an_older_checkout_before_it_changes_anything"

# A capable checkout, or a profile without the schema, goes on.
profile identity-foundation; write_floor control-api:identity-foundation
pre_gate capable
[ "$RC" = 0 ] && running 1 2 || fail "pre-gate-sync refused a capable checkout"
check_line="$(line_of '^kubectl get configmap control-api-release-floor')"
crds_line="$(line_of '^make minikube-deploy-crds')"
[ -n "$check_line" ] && [ -n "$crds_line" ] && [ "$check_line" -lt "$crds_line" ] \
  || fail "pre-gate-sync applies the CRDs before the check"
for db in absent not_deployed; do
  profile; database "$db"
  pre_gate old
  [ "$RC" = 0 ] && running 1 2 || fail "pre-gate-sync refused a profile whose database is $db"
done
pass "pre_gate_sync_goes_on_with_a_capable_checkout_and_without_the_schema"

# The image that was built decides. If it is refused, neither service may start
# with it, and the output says so last.
refused_after_the_build() { # <name>
  [ "$RC" != 0 ] || fail "$1 was accepted"
  grep -q '^build$' "$STATE/calls.log" || fail "$1 stopped before its build"
  running 0 0 || fail "$1 started a service again"
  ! grep -Eq '^(job-created|marker-stamped|gfs-provisioning)' "$STATE/calls.log" || fail "$1 went on after the refusal"
  tail -8 "$TMP/stderr" >"$TMP/last-lines"
  grep -q 'control-api and workflow-recipes are STOPPED' "$TMP/last-lines" || fail "$1 does not say last what is stopped"
  grep -q 'release floor check did not accept' "$TMP/last-lines" || fail "$1 does not say why"
  grep -q 'make minikube-pre-gate-sync' "$TMP/last-lines" || fail "$1 does not say what to do"
}
profile; write_floor control-api:identity-foundation
pre_gate capable
refused_after_the_build "a build without the capability"
grep -q 'image clerum/control-api:test lacks identity-foundation' "$TMP/stderr" \
  || fail "the second check does not read the image that was built"

# The next run may be of the commit that the marker describes, which alone would
# mean that there is nothing to do.
: >"$STATE/marker-matches"
image_config identity-foundation >"$STATE/built"
: >"$STATE/build-fails"
pre_gate capable
[ "$RC" != 0 ] && running 0 0 || fail "a run that failed before its check started the refused image"
echo 1 >"$STATE/replicas-control-api" # started by hand
pre_gate capable
[ "$RC" != 0 ] && running 0 0 || fail "a run that failed before its check started the refused workflow-recipes"
rm "$STATE/build-fails"
pre_gate capable
[ "$RC" = 0 ] || fail "a good run after a refused one failed"
grep -q '^plan forced=true' "$STATE/calls.log" || fail "a good run after a refused one builds nothing"
running 1 2 || fail "a good run after a refused one does not start both services again"
[ ! -e "$STATE/held-control-api" ] && [ ! -e "$STATE/held-workflow-recipes" ] \
  || fail "a good run leaves the note of the refused one"
pre_gate capable
! grep -q '^plan' "$STATE/calls.log" || fail "a run after the good one is forced again"

# A service that was at 0 before the refused run stays there.
profile; write_floor control-api:identity-foundation
echo 0 >"$STATE/replicas-workflow-recipes"
pre_gate capable
[ "$RC" != 0 ] && running 0 0 || fail "expected a refusal"
image_config identity-foundation >"$STATE/built"
pre_gate capable
[ "$RC" = 0 ] && running 1 0 || fail "a good run started a service that somebody had stopped"

# When the counts cannot be noted, the output says how to do it by hand.
profile; write_floor control-api:identity-foundation
: >"$STATE/annotate-error"
pre_gate capable
refused_after_the_build "a refusal that cannot be noted"
grep -q 'kubectl --context=test-context -n control-plane annotate deployment/workflow-recipes clerum.io/pre-gate-held-replicas=2' \
  "$TMP/stderr" || fail "no command to note a count that could not be noted"

# Any other failure starts both again.
profile identity-foundation; write_floor control-api:identity-foundation; : >"$STATE/job-fails"
pre_gate capable
[ "$RC" != 0 ] && running 1 2 || fail "a failed migration left a service stopped"
! grep -q 'STOPPED' "$TMP/stderr" || fail "a failed migration says that something is stopped"
pass "a_build_that_is_refused_is_not_started_and_a_later_good_run_starts_both"

# Before the build an unready database may be the one this run repairs. After
# it, with the services already stopped, nobody knows whether the build may run.
profile; : >"$STATE/query-error"
pre_gate old
grep -q 'WARNING.*target_unreadable' "$TMP/stderr" && grep -q '^build$' "$STATE/calls.log" \
  || fail "an unready database stops pre-gate-sync before the build"
refused_after_the_build "a build for a database that cannot be read"
grep -q 'ERROR.*the control database could not be read' "$TMP/stderr" \
  || fail "the second check does not say that the database could not be read"
# The same with a floor that cannot be read: a warning before the build, a stop after it.
profile identity-foundation; : >"$STATE/floor-error"
pre_gate capable
grep -q 'WARNING.*target_unreadable' "$TMP/stderr" || fail "a floor that cannot be read stops pre-gate-sync before the build"
refused_after_the_build "a build under a floor that cannot be read"
pass "pre_gate_sync_starts_nothing_while_the_database_is_unreadable"

# A run can also end between its build and the answer of the check. Nobody has
# judged the images then, so nothing may start with them either, and the output
# must not call it a refusal.
unchecked_after_the_build() { # <name>
  [ "$RC" != 0 ] || fail "$1 ended as a success"
  grep -q '^build$' "$STATE/calls.log" || fail "$1 stopped before its build"
  running 0 0 || fail "$1 started images that no check has accepted"
  ! grep -Eq '^(job-created|marker-stamped|gfs-provisioning)' "$STATE/calls.log" || fail "$1 went on"
  tail -4 "$TMP/stderr" >"$TMP/last-lines"
  grep -q 'control-api and workflow-recipes are STOPPED' "$TMP/last-lines" || fail "$1 does not say last what is stopped"
  grep -q 'ended before the release floor check had judged the images' "$TMP/last-lines" || fail "$1 does not say why"
  ! grep -q 'did not accept' "$TMP/stderr" || fail "$1 calls it a refusal"
  grep -q 'make minikube-pre-gate-sync' "$TMP/last-lines" || fail "$1 does not say what to do"
}
profile; : >"$STATE/rollout-error"
pre_gate old
grep -q 'WARNING.*target_unreadable' "$TMP/stderr" || fail "an unready control-postgres stops pre-gate-sync before the build"
unchecked_after_the_build "a build before control-postgres is ready"
# The database comes back, and this older checkout is not started on it.
rm "$STATE/rollout-error"
pre_gate old
[ "$RC" != 0 ] && running 0 0 || fail "an older checkout was started once the database was back"
image_config identity-foundation >"$STATE/built"
pre_gate capable
[ "$RC" = 0 ] && running 1 2 || fail "a good run does not start what an unchecked run stopped"

profile; write_floor control-api:identity-foundation; echo INT docker >"$STATE/signal-at"
pre_gate capable
[ ! -e "$STATE/signal-at" ] || fail "the second check was not interrupted"
unchecked_after_the_build "an interruption during the second check"
image_config identity-foundation >"$STATE/built"
pre_gate capable
[ "$RC" = 0 ] && running 1 2 || fail "a good run does not start what an interrupted run stopped"

# A check that fails before it has an answer has not refused anything.
profile identity-foundation; : >"$STATE/build-breaks-overlay"
pre_gate capable
unchecked_after_the_build "an overlay that cannot be rendered for the second check"

# On a new profile there is no service that could be stopped.
profile; : >"$STATE/rollout-error"; : >"$STATE/no-services"
pre_gate old
[ "$RC" != 0 ] && ! grep -q 'STOPPED' "$TMP/stderr" || fail "a service that does not exist is reported as stopped"
pass "a_build_that_no_check_has_judged_is_not_started"

# The counts are noted before anything is stopped, so a run that is killed leaves
# them, and the next good run starts both.
no_notes() { [ ! -e "$STATE/held-control-api" ] && [ ! -e "$STATE/held-workflow-recipes" ]; }
profile identity-foundation; write_floor control-api:identity-foundation; echo KILL docker >"$STATE/signal-at"
pre_gate capable
[ "$RC" = 137 ] && running 0 0 || fail "expected a run that is killed with both services stopped"
pre_gate capable
[ "$RC" = 0 ] && running 1 2 && no_notes || fail "a good run does not start what a killed run stopped"
first_scale="$(line_of '^kubectl scale ')"
for service in control-api workflow-recipes; do
  noted="$(line_of "^kubectl annotate deployment/$service .*held-replicas=")"
  [ -n "$noted" ] && [ "$noted" -lt "$first_scale" ] || fail "the count of $service is noted after the first scale-down"
done

# An interruption before a service is stopped leaves it running and leaves no note,
# which could start it later against somebody's will.
for call in annotate\ deployment/{control-api,workflow-recipes} scale\ deployment/{control-api,workflow-recipes}; do
  profile identity-foundation; echo "INT $call" >"$STATE/signal-at"
  pre_gate capable
  [ "$RC" != 0 ] && [ ! -e "$STATE/signal-at" ] || fail "an interruption at '$call' did not end the run"
  ! grep -q '^build$' "$STATE/calls.log" || fail "an interruption at '$call' came after the build"
  running 1 2 && no_notes || fail "an interruption at '$call' leaves a stopped service or a note"
done

# A service at 0 on purpose does not make the run one that follows a stopped one: a
# failed build still starts the other service again.
profile identity-foundation; echo 0 >"$STATE/replicas-workflow-recipes"; : >"$STATE/build-fails"
pre_gate capable
[ "$RC" != 0 ] && running 1 0 && no_notes || fail "a failed build leaves control-api stopped beside a service at 0"
pass "the_counts_are_noted_before_a_service_is_stopped"

# ---- make minikube-deploy-service SVC=control-api ----

# The recipe as written, with a build that puts what $STATE/built says into the
# profile's daemon, under the tag the Deployment uses.
cat >"$REPO/scripts/minikube/build-images.sh" <<'STUB'
#!/usr/bin/env bash
printf 'build %s\n' "$*" >>"$FLOOR_STATE/calls.log"
cp "$FLOOR_STATE/built" "$FLOOR_STATE/daemon/clerum_control-api_test"
STUB
chmod 755 "$REPO/scripts/minikube/build-images.sh"
# deploy_service <old|capable tooling> [service] [make option]; sets RC.
deploy_service() {
  RC=0
  : >"$STATE/calls.log"
  local tooling="$OLD_TOOLING"
  [ "$1" = old ] || tooling="$CAPABLE_TOOLING"
  cp "$tooling/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
  FLOOR_STATE="$STATE" PATH="$BIN:$PATH" make ${3:+"$3"} -C "$REPO" MAKE=: MINIKUBE_PROFILE=test-context \
    SVC="${2:-control-api}" NS=control-plane minikube-deploy-service-body >"$TMP/stderr" 2>&1 || RC=$?
  cp "$OLD_TOOLING/control-api-release-capabilities.json" "$REPO/deploy/scripts/"
}
restarted() { grep -q '^kubectl .*rollout restart deployment/control-api' "$STATE/calls.log"; }

for floor in recorded none; do
  profile
  [ "$floor" = none ] || write_floor control-api:identity-foundation
  deploy_service old
  [ "$RC" != 0 ] && grep -q 'release_below_floor' "$TMP/stderr" \
    || fail "deploy-service accepted an older checkout, floor $floor"
  ! grep -q '^build' "$STATE/calls.log" && ! restarted \
    || fail "deploy-service of an older checkout changed something, floor $floor"
done

profile; write_floor control-api:identity-foundation
deploy_service capable
[ "$RC" != 0 ] && grep -q 'image clerum/control-api:test lacks identity-foundation' "$TMP/stderr" \
  || fail "deploy-service does not judge the image that it built"
! restarted || fail "deploy-service started an image that was refused"
grep -q 'a new control-api pod would start the image that was just built and not accepted' "$TMP/stderr" \
  || fail "deploy-service does not say that the refused image is on the profile"

for unusable in query-error floor-error; do
  profile; : >"$STATE/$unusable"
  deploy_service old
  [ "$RC" != 0 ] && ! grep -q '^build' "$STATE/calls.log" && ! restarted \
    || fail "deploy-service went on without an answer ($unusable)"
  grep -q 'ERROR.*could not be read.* Stopping before the restart' "$TMP/stderr" \
    || fail "deploy-service does not say why it stopped ($unusable)"
done

profile identity-foundation; write_floor control-api:identity-foundation
deploy_service capable
[ "$RC" = 0 ] && restarted || fail "deploy-service refused a capable checkout"
profile; database absent
deploy_service old
[ "$RC" = 0 ] && restarted || fail "deploy-service refused a profile without the schema"
profile; write_floor control-api:identity-foundation
deploy_service old control-ui
[ "$RC" = 0 ] && ! grep -q 'control-api-release-floor' "$STATE/calls.log" \
  || fail "deploy-service asks the control-api floor for another service"
pass "deploy_service_checks_control_api_before_its_build_and_before_its_restart"

# make -n runs a recipe line all the same when the line names $(MAKE), so the
# check must not share a line with one.
profile; write_floor control-api:identity-foundation
deploy_service old control-api -n
[ "$RC" = 0 ] && [ ! -s "$STATE/calls.log" ] \
  || fail "a dry run of deploy-service ran something: $(cat "$STATE/calls.log")"
grep -q 'preflight-release-floor.sh' "$TMP/stderr" || fail "a dry run of deploy-service does not show the check"
pass "a_dry_run_of_deploy_service_runs_nothing"

# ---- what docs/deploy/production.md says to apply without the check ----

# A database that does not start is repaired with an apply of its own. The label
# in the guide has to select all of control-postgres and nothing else.
label="$(sed -n 's/^ *kubectl .* apply -k <your-overlay> -l \([^ ]*\)$/\1/p' "$ROOT/docs/deploy/production.md")"
[ -n "$label" ] || fail "the guide no longer applies control-postgres alone"
selected="$(ruby -ryaml -e '
  key, value = ARGV.shift.split("=")
  ARGV.sort.each do |file|
    YAML.load_stream(File.read(file)) do |doc|
      labels = doc.is_a?(Hash) ? doc.dig("metadata", "labels") : nil
      next unless labels.is_a?(Hash) && labels[key] == value
      puts "#{doc["kind"]}/#{doc.dig("metadata", "name")}"
    end
  end
' "$label" $(find "$ROOT/deploy/base" -name '*.yaml'))"
[ "$selected" = "PersistentVolumeClaim/control-postgres-data
Deployment/control-postgres
Service/control-postgres" ] || fail "'-l $label' in the guide selects: $selected"
pass "the_guide_repairs_control_postgres_without_the_rest_of_the_release"

# The Job for an external database is made from the overlay with two blocks of the
# guide. It has to see the release floor where control-api does. Without it the
# migration installs the old accounts in an empty database of a deployment that has
# unified accounts. The blocks run as written, with the base as the overlay.
mkdir "$TMP/guide-bin"
cat >"$TMP/guide-bin/kubectl" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  'kustomize <your-overlay>') cat "$BASE_MANIFEST" ;;
  '--context fixture-context create -f -') cat >"$JOB_FILE" ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 64 ;;
esac
STUB
chmod +x "$TMP/guide-bin/kubectl"
ruby -e '
  text = File.read(ARGV[0], encoding: "UTF-8")
  blocks = text.scan(/^( *)```bash\n(.*?)^\1```$/m).select { |_, body| body.include?("JOB_API") }
  abort "#{blocks.size} blocks of the guide make the Job" unless blocks.size == 2
  # The bash of macOS loses the rest of a longer paste.
  blocks.each { |_, body| abort "a block has #{body.bytesize} bytes" if body.bytesize >= 1024 }
  blocks.each { |indent, body| puts body.gsub(/^#{indent}/, "") }
' "$ROOT/docs/deploy/production.md" >"$TMP/job-blocks.sh" || fail "the guide does not make the Job as expected"
export JOB_FILE="$TMP/external-job.json" BASE_MANIFEST="$ROOT/deploy/base/control-plane/control-api.yaml"
PATH="$TMP/guide-bin:$PATH" KCTX=fixture-context "$BASH" -eu "$TMP/job-blocks.sh" >"$TMP/stderr" 2>&1 \
  || fail "the blocks of the guide make no Job"
ruby -ryaml -rjson -e '
  floor = lambda do |name, pod|
    container = pod["containers"].find { |one| one["name"] == name }
    volume = (pod["volumes"] || []).find { |one| one.dig("configMap", "name") == "control-api-release-floor" }
    abort "#{name} has no volume with the release floor" unless volume
    mount = (container["volumeMounts"] || []).find { |one| one["name"] == volume["name"] }
    [mount && mount["mountPath"], volume.dig("configMap", "optional")]
  end
  base = YAML.load_stream(File.read(ARGV[0])).find { |doc| doc["kind"] == "Deployment" }
  expected = floor.call("control-api", base.dig("spec", "template", "spec"))
  job = JSON.parse(File.read(ARGV[1]))
  found = floor.call("migrate", job.dig("spec", "template", "spec"))
  abort "the Job has #{found}, and control-api has #{expected}" unless found == expected && expected == [
    "/etc/evenfire/control-api-release-floor", true]
' "$BASE_MANIFEST" "$JOB_FILE" 2>"$TMP/stderr" || fail "the Job of the guide does not see the release floor: $(cat "$TMP/stderr")"
pass "the_job_of_the_guide_for_an_external_database_sees_the_release_floor"

# Whoever has no unified accounts looks for the message of the recovery in the guide.
message='the release floor names no deployment'
grep -qF "$message" "$ROOT/deploy/scripts/lib/control-api-owner-recovery.sh" \
  || fail "the recovery does not say '$message' any more, and the guide does"
grep -qF "| \`$message\` " "$ROOT/docs/deploy/production.md" || fail "the table of the guide has no '$message'"
pass "the_guide_names_what_the_recovery_says_without_unified_accounts"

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
