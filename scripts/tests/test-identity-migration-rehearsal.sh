#!/usr/bin/env bash
# The rehearsal of the identity migration: which cluster it touches, what it
# writes into the log for a pull request, and when a check does not pass.
# Hermetic: every program that could reach a cluster, Docker, a registry or
# Control API is a fake that keeps its state in files.
# Runs in the bash that starts it, so run it once with /bin/bash of macOS too.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
# Another copy of the script can be named, to see that these cases notice a change.
SCRIPT="${REHEARSAL_UNDER_TEST:-$ROOT/scripts/e2e/identity-migration-rehearsal.sh}"
[ -x "$SCRIPT" ] || { printf 'FAIL: script not found or not executable: %s\n' "$SCRIPT" >&2; exit 1; }

TMP="$(cd -- "$(mktemp -d)" && pwd -P)"
trap 'rm -rf -- "${TMP:?}"' EXIT
S="$TMP/state"
REPO="$TMP/repo"
WORK="$TMP/work"
PROFILE=clerum-rehearsal-0123abcd
LOOPBACK=127.0.0.1
mkdir -p "$TMP/bin" "$REPO"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/out" "$TMP/err" "$S/calls"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; grep -v request-timeout "$file" | tail -n 40 >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

# ── The checkout ────────────────────────────────────────────────────────────

git_repo() { git -C "$REPO" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false "$@"; }
mkdir -p "$REPO/scripts/e2e" "$REPO/scripts/lib" "$REPO/scripts/minikube" "$REPO/deploy/scripts" "$REPO/deploy/minikube" \
  "$REPO/deploy/components/ghcr-images" "$REPO/control-api/src/migrations"
cp "$SCRIPT" "$REPO/scripts/e2e/identity-migration-rehearsal.sh"
cp "$ROOT/scripts/minikube/context-identity.sh" "$REPO/scripts/minikube/"
cp "$ROOT/scripts/lib/admin-login.sh" "$REPO/scripts/lib/"
# The real client, so that its exit codes and its messages are the real ones.
cp "$ROOT/deploy/scripts/identity-migration-client.sh" "$REPO/deploy/scripts/"
IMAGES='control-api external-rest-api gfs-controller host-context-controller workflow-recipes'
for name in $IMAGES; do printf '  - name: clerum/%s\n    newName: ghcr.io/evenfire-ai/%s\n' "$name" "$name"; done \
  >"$REPO/deploy/components/ghcr-images/kustomization.yaml"
printf 'deploy/minikube/\n.local-notes/\nnode_modules/\n' >"$REPO/.gitignore"
# The setup hashes a password with it.
mkdir -p "$REPO/control-api/node_modules/bcryptjs"
touch "$REPO/control-api/node_modules/bcryptjs/index.js"
RECOVERY="$REPO/.local-notes/infra/runs/writer-recovery"
KEYS="$REPO/deploy/minikube/secrets/jwt-signing-keys.yaml"

# The scripts that the rehearsal starts. All of them are this one program.
cat >"$TMP/bin/fake-script" <<'FAKE'
#!/bin/bash
S=@STATE@
name="${0##*/}"
printf 'script %s %s context=%s\n' "$name" "$*" "${CONTEXT:-}" >>"$S/calls"
case "$name" in
  # Like the real one it follows the record of the images, not IMAGE_SOURCE.
  image-mode.sh)
    if grep -q ghcr @REPO@/deploy/minikube/.image-manifest.json; then echo "$S/old-overlay"; else echo "$S/new-overlay"; fi
    ;;
  seed-e2e-data.sh)
    printf '%s' "$CONTROL_API_LOCAL_PORT" >"$S/seed-port"
    printf '%s' "$E2E_DEV_LOGIN_EMAIL" >"$S/member-email"
    printf '2 members' >"$S/db/accounts"
    ;;
  backup-control-postgres.sh)
    while [ "$1" != --output-dir ]; do shift; done
    mkdir -p "$2"
    echo roles >"$2/roles.sql"
    echo database >"$2/database.dump"
    cp "$S/db/accounts" "$S/backup-accounts"
    ;;
  run-control-api-db-migration.sh)
    case "$*" in
      *old-overlay*)
        echo 'refused: release_below_floor'
        [ ! -e "$S/migration-accepts-old" ] || exit 0
        exit 3
        ;;
    esac
    date +%s%N >>"$S/jobs"
    if [ -e "$S/lock" ]; then
      echo "$$" >"$S/migration-process"
      touch "$S/migration-pod"
      [ -e "$S/migration-never-waits" ] || touch "$S/migration-waiting"
      # Like Ctrl-C at the worst moment. It is started by the rehearsal itself.
      [ ! -e "$S/stop-while-waiting" ] || kill -TERM "$PPID"
      # Without a kill it fails at the lock after a while, like the real one.
      for ((i = 0; i < 100; i++)); do
        [ ! -e "$S/migration-killed" ] || break
        /bin/sleep 0.05
      done
      rm -f "$S/migration-waiting" "$S/migration-pod"
      [ ! -e "$S/interrupted-leaves-table" ] || printf '0 1 0 0' >"$S/db/migration"
      [ ! -e "$S/interrupted-migration-succeeds" ] || exit 0
      exit 1
    fi
    printf '1 2 2 1' >"$S/db/migration"
    cp "$S/floor-to-record" "$S/floor"
    ;;
esac
FAKE

cat >"$TMP/bin/make" <<'FAKE'
#!/bin/bash
S=@STATE@
RECORD=@REPO@/deploy/minikube/.image-manifest.json
printf 'make %s\n' "$*" >>"$S/calls"
for argument in "$@"; do
  case "$argument" in
    branch-profile-* | minikube-*) target="$argument" ;;
    MINIKUBE_PROFILE=* | IMAGE_SOURCE=* | MINIKUBE_IMAGE_TAG=* | MINIKUBE_MIGRATION_FROM_DEPLOY_TREE=* | ARGS=*) export "$argument" ;;
  esac
done
set_images() { # <prefix> <suffix> <revision>
  local name
  for name in control-api host-context-controller workflow-recipes; do
    printf '%s/%s:%s' "$1" "$name" "$2" >"$S/images/$name"
    printf '%s/%s:%s' "$1" "$name" "$2" >"$S/revisions/$name.$3"
  done
  printf '%s/gfs-controller:%s' "$1" "$2" >"$S/images/gfsc-writer"
  printf '%s/gfs-controller:%s' "$1" "$2" >"$S/images/gfsc-reader"
}
case "$target" in
  branch-profile-resolve) echo "PROFILE=$(cat "$S/derived-profile")" ;;
  branch-profile-start)
    [ "$KUBECONFIG" != "$HOME/.kube/config" ] || exit 1
    jq -n --arg p "$MINIKUBE_PROFILE" --arg server "https://$(cat "$S/server")" '
      {contexts: [{name: $p, context: {cluster: $p}}], clusters: [{name: $p, cluster: {$server}}], "current-context": $p}' >"$KUBECONFIG"
    printf '%s' "$MINIKUBE_PROFILE" >"$S/profile"
    [ ! -e "$S/start-fails-late" ] || exit 1
    ;;
  branch-profile-delete)
    [ ! -e "$S/delete-does-nothing" ] || exit 0
    rm -f "$S/profile"
    [ ! -e "$S/delete-is-stopped" ] || exit 1
    ;;
  minikube-setup)
    # The real one waits three minutes only.
    [ ! -e "$S/network-waits" ] || exit 1
    env >"$S/setup-environment"
    printf '%s' "$ADMIN_PASSWORD" >"$S/password"
    record() { printf '{"profile":"%s","imageSource":"%s","imageTag":"%s"}\n' "$MINIKUBE_PROFILE" "$IMAGE_SOURCE" "$MINIKUBE_IMAGE_TAG" >"$RECORD"; }
    if [ "$IMAGE_SOURCE" = ghcr ]; then
      if [ -s "$S/floor" ]; then
        # Names the reason, like a warning, and goes on.
        [ ! -e "$S/setup-accepts-old" ] || { cat "$S/refusal"; exit 0; }
        if [ -e "$S/refusal-changes" ]; then source "$S/refusal-changes"; fi
        cat "$S/refusal"
        exit 1
      fi
      # Without a floor it goes on, and cannot judge an API without replicas.
      if [ "$(cat "$S/replicas/control-api" 2>/dev/null)" = 0 ]; then
        echo 'Unable to determine control-api readiness'
        exit 1
      fi
      [ -e "$S/setup-records-nothing" ] || record
      [ ! -e "$S/setup-records-other" ] || MINIKUBE_IMAGE_TAG=v0.9.0 record
      # The migration script of the old release has to come from its own tree.
      [ "$MINIKUBE_MIGRATION_FROM_DEPLOY_TREE" = true ] && [ -d "$BRANCH_PROFILE_DEPLOY_DIR/components" ] || exit 1
      [ ! -e "$BRANCH_PROFILE_DEPLOY_DIR/new-release" ] || exit 1
      set_images ghcr.io/evenfire-ai "$MINIKUBE_IMAGE_TAG" 1
      printf '0 0 0 0' >"$S/db/migration"
      printf '1 members' >"$S/db/accounts"
      echo first >>"$S/jobs"
    else
      record
      set_images clerum test 2
      if [ -e "$S/setup-keeps-old-image" ]; then cp "$S/revisions/control-api.1" "$S/images/control-api"; fi
      printf '1 2 2 1' >"$S/db/migration"
      cp "$S/floor-to-record" "$S/floor"
      echo second >>"$S/jobs"
    fi
    ;;
  minikube-deploy-all)
    # Pulls nothing, so it deploys what the record names, whatever IMAGE_SOURCE is.
    grep -q ghcr "$RECORD" || exit 0
    [ ! -e "$S/deploy-all-is-killed" ] || { kill -KILL "$PPID"; exit 1; }
    cat "$S/refusal"
    exit 1
    ;;
  *)
    echo "make $*" >>"$S/../unknown"
    exit 1
    ;;
esac
FAKE

cat >"$TMP/bin/minikube" <<'FAKE'
#!/bin/bash
S=@STATE@
case "$*" in
  'profile list -o json')
    [ ! -e "$S/minikube-broken" ] || { echo '{"error":"broken"}'; exit 0; }
    jq -n --arg name "$(cat "$S/profile" 2>/dev/null)" \
      '{invalid: [], valid: ([{Name: "shared"}] + if $name == "" then [] else [{Name: $name}] end)}'
    ;;
  *' ip')
    [ ! -e "$S/stopped" ] || exit 83
    cat "$S/address"
    ;;
  *' ssh -- df -Pk /var') cat "$S/docker-disk" ;;
  *)
    echo "minikube $*" >>"$S/../unknown"
    exit 1
    ;;
esac
FAKE

cat >"$TMP/bin/docker" <<'FAKE'
#!/bin/bash
S=@STATE@
case "$*" in
  'context inspect'*) cat "$S/docker-endpoint" ;;
  info*) cat "$S/docker-memory" ;;
  # Without -a only what runs, here the nodes of Minikube.
  'ps --filter label=created_by.minikube.sigs.k8s.io=true --format {{.Names}}')
    [ ! -e "$S/docker-broken" ] || exit 1
    cat "$S/running-nodes" "$S/profile" 2>/dev/null || true
    ;;
  'ps -a --format {{.Names}}' | 'volume ls'* | 'network ls'*)
    [ ! -e "$S/docker-broken" ] || exit 1
    cat "$S/docker-names"
    ;;
  'exec -i @PROFILE@ docker load -q')
    echo "docker load $(cat)" >>"$S/calls"
    [ ! -e "$S/load-fails" ] || exit 1
    ;;
  *)
    echo "docker $*" >>"$S/../unknown"
    exit 1
    ;;
esac
FAKE

cat >"$TMP/bin/crane" <<'FAKE'
#!/bin/bash
S=@STATE@
name="${2##*/}"
[ "$1" = digest ] && cat "$S/digests/${name%%:*}"
FAKE

for program in helm ruby node; do printf '#!/bin/bash\nexit 0\n' >"$TMP/bin/$program"; done
# Waits a little only, so that the real limits stay and nobody waits for them.
printf '#!/bin/bash\nexec /bin/sleep 0.05\n' >"$TMP/bin/sleep"

# Control API as the client for the identity migration sees it.
cat >"$TMP/bin/curl" <<'FAKE'
#!/bin/bash
S=@STATE@
printf 'curl %s\n' "$*" >>"$S/calls"
asked="$(cat)"
# The client gives the body, with the password or the evidence, a descriptor of its own.
sent=''
case "$asked" in *'data-binary = "@/dev/fd/3"'*) sent="$(cat <&3)" ;; esac
url="$(printf '%s\n' "$asked" | sed -n 's/^url = "\(.*\)"$/\1/p')"
key="$(printf '%s\n' "$asked" | sed -n 's/^header = "Idempotency-Key: \(.*\)"$/\1/p')"
printf 'request %s\n' "${url##*/api/v1/admin/}" >>"$S/calls"
DIGEST="$(printf '%064d' 7)"
answer() { printf '%s\n200' "$1"; }
receipt() { # <action> <rows>
  local replayed=true operation
  if ! grep -qx "$1 $key .*" "$S/db/journal"; then
    replayed=false
    operation="operation-$(wc -l <"$S/db/journal" | tr -d ' ')"
    [ ! -e "$S/records-nothing" ] || set -- "$1" 0
    for ((i = 0; i < $2; i++)); do printf '%s %s %s\n' "$1" "$key" "$operation" >>"$S/db/journal"; done
  elif [ -e "$S/repetition-adds-row" ] && [ -e "$S/operation-was-read" ]; then
    # Only for the repetition of the rehearsal, which reads the operation first:
    # the client itself asks again too when an answer is lost.
    grep "^$1 $key " "$S/db/journal" | sed -n 1p >"$S/row"
    cat "$S/row" >>"$S/db/journal"
  fi
  [ ! -e "$S/forgets-keys" ] || replayed=false
  operation="$(grep "^$1 $key " "$S/db/journal" | sed -n '1s/.* //p')"
  answer "{\"operationId\":\"$operation\",\"status\":\"RECORDED\",\"revisions\":{},\"replayed\":$replayed}"
}
case "$url" in
  */auth/login)
    printf '%s' "$sent" | grep -qF "$(cat "$S/password")" || { printf 'HTTP/1.1 401\r\n\r\n\n401'; exit 0; }
    printf 'HTTP/1.1 200 OK\r\nSet-Cookie: control_ui_admin_session=fixture-client-session; Path=/\r\n\r\n\n200'
    ;;
  */auth/logout) answer '{}' ;;
  */classify) receipt classify 1 ;;
  */resolve) receipt resolve 1 ;;
  */attest)
    printf '%s' "$sent" >"$S/attested"
    receipt attest 1
    ;;
  */plans)
    answer '{"items":[{"legacyAdminId":"a0000000-0000-4000-8000-000000000001","revision":1,"fresh":{"digest":"'"$DIGEST"'"},"administrator":{"username":"admin"},"members":[{"userId":"b0000000-0000-4000-8000-000000000001","matchedBy":["email"]},{"userId":"b0000000-0000-4000-8000-000000000002","matchedBy":[]}]}],"withoutPlan":[]}'
    ;;
  */manifest)
    if grep -q '^attest ' "$S/db/journal"; then
      answer '{"status":"BLOCKED","digest":"'"$DIGEST"'","attestation":{"current":true},"blockers":[{"code":"ATTESTATION_INCOMPLETE"}]}'
    else
      answer '{"status":"BLOCKED","digest":"'"$DIGEST"'","attestation":null,"blockers":[{"code":"ATTESTATION_MISSING"}]}'
    fi
    ;;
esac
FAKE

cat >"$TMP/bin/kubectl" <<'FAKE'
#!/bin/bash
S=@STATE@
printf 'kubectl %s\n' "$*" >>"$S/calls"
rest=() namespace='' config=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --kubeconfig=*) config="${1#*=}" ;;
    --context=*) [ "${1#*=}" = "$(cat "$S/profile" 2>/dev/null)" ] || exit 1 ;;
    --request-timeout=*) ;;
    -n)
      namespace="$2"
      shift
      ;;
    *) rest[${#rest[@]}]="$1" ;;
  esac
  shift
done
what="${rest[*]}"

# A command that nobody expected must not look like one that worked.
unknown() {
  echo "kubectl $what" >>"$S/../unknown"
  exit 1
}
replicas() { cat "$S/replicas/$1" 2>/dev/null || echo 1; }
container_of() { case "$1" in gfsc-*) echo gfsc ;; *) echo "$1" ;; esac; }
pod() { # <deployment>: nothing without replicas
  local image name id
  [ "$(replicas "$1")" != 0 ] || return 0
  image="$(cat "$S/images/$1" 2>/dev/null || echo clerum/external-rest-api:test)"
  name="${image##*/}"
  name="${name%%:*}"
  case "$image" in ghcr*) id="${image%:*}@$(cat "$S/running/$name")" ;; *) id="docker://$(cat "$S/running/$name")" ;; esac
  [ "$1" != "$(cat "$S/no-image-id" 2>/dev/null)" ] || id=''
  jq -n --arg name "$1-pod" --arg container "$(container_of "$1")" --arg image "$image" --arg id "$id" '
    {metadata: {$name}, spec: {containers: [{name: $container, $image}]},
     status: {phase: "Running", containerStatuses: [{name: $container, ready: true, imageID: $id}]}}'
}
list() { jq -s '{items: .}'; }

sql() {
  local query
  query="$(cat)"
  case "$query" in
    *'FROM schema_migrations'*) cat "$S/db/migration" ;;
    *md5*) cat "$S/db/accounts" ;;
    *'is_administrator OR'*) [ -e "$S/makes-administrator" ] && echo 1 || echo 0 ;;
    *TRUNCATE*) : >"$S/db/journal" ;;
    *'|| '*'FROM identity_migration_plans'*) echo "$(wc -l <"$S/db/journal" | tr -d ' ') $(grep -c '^classify' "$S/db/journal")" ;;
    *pg_tables*) [ -e "$S/new-volume-has-tables" ] && echo 5 || echo 0 ;;
    *'count(DISTINCT operation_id)'*)
      action="${query##*action = \'}"
      echo "$(grep -c "^${action%%\'*} " "$S/db/journal") $(grep "^${action%%\'*} " "$S/db/journal" | sort -u | wc -l | tr -d ' ')"
      ;;
    *"FROM identity_migration_plans"*) grep '^classify' "$S/db/journal" | sort -u | wc -l | tr -d ' ' ;;
    *'SELECT operation_id'*)
      touch "$S/operation-was-read"
      grep '^classify' "$S/db/journal" | sed -n '$s/.* //p'
      ;;
    *"action = 'classify'"*) grep -c '^classify' "$S/db/journal" ;;
    *control_admin_users*) echo 1 ;;
    *pg_terminate_backend*) touch "$S/lock-released"; echo 1 ;;
    *PgSleep*) [ -e "$S/lock" ] && echo 1 || echo 0 ;;
    *wait_event_type*) [ -e "$S/migration-waiting" ] && echo 1 || echo 0 ;;
    *gfs_resources*) echo 0123456789abcdef0123456789abcdef ;;
    *'FROM users WHERE email'*) echo b0000000-0000-4000-8000-000000000002 ;;
    *to_char*"'1 day'"*) echo 2030-01-01T00:00:00.000Z ;;
    *to_char*) echo 2020-01-01T00:00:00.000Z ;;
    *'ALTER ROLE gfs_controller NOLOGIN'*) ;;
    *)
      echo "sql $query" >>"$S/../unknown"
      return 1
      ;;
  esac
  # A count of 0 is an answer too, although grep fails then.
  return 0
}

request() {
  local asked method url
  asked="$(cat)"
  method="$(printf '%s' "$asked" | jq -r .method)"
  url="$(printf '%s' "$asked" | jq -r .url)"
  # The sign-in of scripts/lib/admin-login.sh writes the body as text, and wants the
  # status, the session and the text back.
  local sign_in
  sign_in="$(printf '%s' "$asked" | jq 'has("cookie")')"
  [ "$sign_in" = false ] || asked="$(printf '%s' "$asked" | jq -c '.body |= if . == "" then null else fromjson end')"
  printf 'request %s %s\n' "$method" "${url#*/api/}" >>"$S/calls"
  reply() {
    if [ "$sign_in" = true ]; then
      printf '%s %s\n%s' "$1" "${3:-}" "$2"
      return
    fi
    jq -n --argjson status "$1" --arg text "$2" '{$status, $text}'
  }
  has() { printf '%s' "$asked" | jq -e "$1" >/dev/null; }
  case "$url" in
    # The old release is from before this route.
    */admin/auth/capabilities)
      case "$(cat "$S/images/control-api")" in
        ghcr.io/*) reply 404 '{}' ;;
        *) reply 200 '{"identityMode":"legacy","setup":"done"}' ;;
      esac
      return
      ;;
    */auth/*)
      has "$(printf '.body.password == "%s"' "$(cat "$S/password")")" || { reply 401 '{}'; return; }
      case "$url" in
        */admin/auth/login) has '.body.username == "admin"' && reply 200 '{}' fixture-admin-session || reply 401 '{}' ;;
        *) [ "$(printf '%s' "$asked" | jq -r .body.email)" = "$(cat "$S/member-email")" ] &&
          reply 200 '{"token":"fixture-member-session"}' || reply 401 '{}' ;;
      esac
      return
      ;;
    */api/v1/me/*) has '.headers.Authorization == "Bearer fixture-member-session"' || { reply 401 '{}'; return; } ;;
    */gfs/seed) has .internal || { reply 401 '{}'; return; } ;;
    *) has '.headers.Cookie == "control_ui_admin_session=fixture-admin-session"' || { reply 401 '{}'; return; } ;;
  esac
  case "$method $url" in
    *'/gfs/watch?k='*)
      printf '{"type":"answer","status":200}\n'
      changed='{"type":"changed","keys":["file:gfs://main/fedcba9876543210fedcba9876543210"]}'
      [ ! -e "$S/early-watch" ] || echo "$changed"
      echo '{"type":"ready"}'
      while [ ! -e "$S/changed" ]; do /bin/sleep 0.05; done
      [ -e "$S/silent-watch" ] || [ -e "$S/early-watch" ] || echo "$changed"
      exec /bin/sleep 300
      ;;
    */entity-changes/stream)
      printf '{"type":"answer","status":200}\n'
      changed='{"type":"scope.invalidated","scopes":["gfs"]}'
      [ ! -e "$S/early-feed" ] || echo "$changed"
      echo '{"type":"cursor"}'
      while [ ! -e "$S/changed" ]; do /bin/sleep 0.05; done
      [ -e "$S/early-feed" ] || echo "$changed"
      exec /bin/sleep 300
      ;;
    'POST '*/gfs/seed) reply 201 '{}' ;;
    'PUT '*/gfs/grants) reply 200 '{}' ;;
    'POST '*/children*)
      printf '%s' "$asked" | jq -r .body.content >"$S/content"
      reply 201 '{"ok":true,"data":{"resourceId":"fedcba98-7654-3210-fedc-ba9876543210","version":3}}'
      ;;
    'GET '*/children*) reply 200 '{"data":{"children":[{"name":"first.txt"}]}}' ;;
    'PUT '*/content*)
      has '.body.ifMatch == 3' || { reply 412 '{}'; return; }
      printf '%s' "$asked" | jq -r .body.content >"$S/content"
      touch "$S/changed"
      reply 200 '{}'
      ;;
    'GET '*/proxy/*) reply 200 "$(cat "$S/content")" ;;
    'GET '*/tracing/events*)
      case "$url" in
        *'occurredFrom=2020-01-01T00:00:00.000Z&occurredTo=2030-01-01T00:00:00.000Z'*) ;;
        *) reply 400 '{"error":"invalid_query","detail":"occurredFrom and occurredTo are required for event exploration"}'; return ;;
      esac
      reply 200 '{"events":[{"eventFamily":"administrative","eventId":"event-2","occurredAt":"2026-01-02T00:00:00.000Z"},{"eventFamily":"administrative","eventId":"event-1","occurredAt":"2026-01-01T00:00:00.000Z"}]}'
      ;;
    'GET '*/tracing/administrative/event-1)
      [ -e "$S/no-event-of-the-grant" ] && action=login || action=permission_grant
      reply 200 "{\"eventId\":\"event-1\",\"action\":\"$action\"}"
      ;;
    'GET '*/tracing/administrative/event-2) reply 200 '{"eventId":"event-2","action":"login"}' ;;
    *) reply 404 '{}' ;;
  esac
}

case "$what" in
  'config view -o json') cat "$config" ;;
  'get nodes -o json')
    jq -n --arg name "$(cat "$S/node-profile")" --arg address "$(cat "$S/address")" '
      {items: [{metadata: {labels: {"minikube.k8s.io/name": $name}}, status: {addresses: [{type: "InternalIP", $address}]}}]}'
    ;;
  'get namespace kube-system'*) cat "$S/cluster-id" ;;
  'create configmap identity-migration-rehearsal'*)
    [ ! -e "$S/marker" ] || exit 1
    printf '%s' "${what##*run=}" >"$S/marker"
    ;;
  'get configmap identity-migration-rehearsal'*) cat "$S/marker" ;;
  'get configmap control-api-release-floor'*) cat "$S/floor" ;;
  'get pods -A -o json')
    for name in control-api host-context-controller workflow-recipes gfsc-writer gfsc-reader; do pod "$name"; done | list ;;
  'get pods -l app=gfs-controller,clerum.io/gfsc-role='*) pod "gfsc-$(printf '%s' "${what#*role=}" | cut -d' ' -f1)" | list ;;
  'get pods -l app='*) pod "$(printf '%s' "${what#*app=}" | cut -d' ' -f1)" | list ;;
  'get deployment '*)
    name="${rest[2]}"
    jq -n --arg name "$(container_of "$name")" --arg image "$(cat "$S/images/$name")" \
      '{spec: {template: {spec: {containers: [{$name, $image}]}}}}'
    ;;
  'get replicasets -o json')
    for file in "$S"/revisions/*; do
      name="${file##*/}"
      jq -n --arg name "${name%.*}" --arg revision "${name##*.}" --arg image "$(cat "$file")" '
        {metadata: {ownerReferences: [{kind: "Deployment", $name}], annotations: {"deployment.kubernetes.io/revision": $revision}},
         spec: {template: {spec: {containers: [{$name, $image}]}}}}'
    done | list
    ;;
  'rollout undo deployment/'*)
    name="${what#*deployment/}"
    name="${name%% *}"
    cp "$S/revisions/$name.${what##*=}" "$S/images/$name"
    # host-context-controller gives the GFS controllers the image of its own release.
    if [ "$name" = host-context-controller ]; then
      sed 's/host-context-controller/gfs-controller/' "$S/images/$name" >"$S/images/gfsc-writer"
      cp "$S/images/gfsc-writer" "$S/images/gfsc-reader"
    fi
    [ ! -e "$S/undo-starts-job" ] || echo another >>"$S/jobs"
    ;;
  'rollout status deployment/'*)
    name="${what#*deployment/}"
    [ "${name%% *}" != "$(cat "$S/not-ready" 2>/dev/null)" ]
    ;;
  'scale --replicas='*)
    for name in "${rest[@]}"; do
      case "$name" in
        --replicas=*) count="${name#*=}" ;;
        deployment/*) echo "$count" >"$S/replicas/${name#*/}" ;;
      esac
    done
    # A claim gets its volume by the time that a pod needs it.
    [ "$(replicas control-postgres)" = 0 ] || [ ! -e "$S/claim" ] || [ -e "$S/volume" ] || echo "volume-$RANDOM" >"$S/volume"
    ;;
  # The real one waits, and fails when its time is over.
  # Ready after so many questions.
  'wait pod -l k8s-app=calico-node --for=condition=Ready '*)
    [ -e "$S/network-waits" ] || exit 0
    left="$(cat "$S/network-waits")"
    if [ "$left" -gt 1 ]; then echo $((left - 1)) >"$S/network-waits"; else rm "$S/network-waits"; fi
    exit 1
    ;;
  'wait --for=delete pod -l app='*)
    name="${what#*app=}"
    name="${name%% *}"
    [ "$(replicas "${name%%,*}")" = 0 ]
    ;;
  'wait --for=delete pv/'*)
    name="${what#*pv/}"
    ! cat "$S/volume" "$S/volume-left" 2>/dev/null | grep -qx "${name%% *}"
    ;;
  'get jobs '*) jq -Rn '{items: [inputs | {metadata: {uid: .}}]}' <"$S/jobs" ;;
  'get pvc control-postgres-data -o jsonpath={.metadata.uid}') cat "$S/claim" ;;
  'get pvc control-postgres-data --ignore-not-found -o json')
    [ ! -e "$S/claim" ] || jq -n --arg volume "$(cat "$S/volume" 2>/dev/null)" '
      {metadata: {name: "control-postgres-data", namespace: "control-plane", uid: "x"},
       spec: ({accessModes: ["ReadWriteOnce"]} + if $volume == "" then {} else {volumeName: $volume} end)}'
    ;;
  'delete pvc '*)
    # Something still uses the claim, so it goes later.
    [ ! -e "$S/claim-stays" ] || exit 1
    [ ! -e "$S/volume-is-slow" ] || cp "$S/volume" "$S/volume-left"
    rm -f "$S/claim" "$S/volume" "$S"/db/*
    : >"$S/db/journal"
    # From here on the rehearsal sees the same as after Ctrl-C at this point.
    [ ! -e "$S/stops-after-delete" ] || { rm "$S/stops-after-delete"; exit 1; }
    ;;
  'create -f -')
    jq -e '.kind == "PersistentVolumeClaim" and .metadata.name == "control-postgres-data" and
      .spec.accessModes == ["ReadWriteOnce"] and (.spec | has("volumeName") | not)' >/dev/null || exit 1
    [ ! -e "$S/claim" ] || exit 1
    echo "claim-$RANDOM" >"$S/claim"
    [ ! -e "$S/stops-after-create" ] || { rm "$S/stops-after-create"; exit 1; }
    echo "volume-$RANDOM" >"$S/volume"
    ;;
  'get pods -l job-name=control-api-db-migrate -o json')
    phase=Running
    [ ! -e "$S/migration-pod-has-ended" ] || phase=Failed
    if [ -e "$S/migration-pod" ]; then
      jq -n --arg phase "$phase" '{metadata: {name: "migration-pod"}, status: {$phase}}'
    fi | list
    ;;
  'delete pod migration-pod '*)
    [ ! -e "$S/pod-delete-fails" ] || exit 1
    touch "$S/migration-killed"
    ;;
  'delete job control-api-db-migrate '*)
    # Without this kubectl does not wait for the pods, and one can go on.
    case "$what" in *' --cascade=foreground '*) rm -f "$S/migration-is-left" ;; esac
    # Every restore deletes the Job. What counts is one with a pod that runs.
    [ ! -e "$S/migration-pod" ] || touch "$S/migration-job-deleted"
    rm -f "$S/migration-pod" "$S/migration-waiting"
    ;;
  # With a label kubectl is content when there is nothing to delete.
  'delete pod -l '*) echo 'No resources found' ;;
  'port-forward '*)
    echo "Forwarding from @LOOPBACK@:50123 -> 8090"
    exec /bin/sleep 300
    ;;
  'exec -i deployment/control-postgres '*)
    [ "$(replicas control-postgres)" != 0 ] && [ -e "$S/claim" ] || exit 1
    case "$what" in
      *PGAPPNAME=*)
        rm -f "$S/lock-released"
        echo "$$" >"$S/lock-process"
        touch "$S/lock"
        while [ ! -e "$S/lock-released" ]; do /bin/sleep 0.05; done
        rm -f "$S/lock"
        exit 1
        ;;
      *pg_restore*)
        cat >/dev/null
        if [ -e "$S/restore-loses-accounts" ]; then echo '1 members' >"$S/db/accounts"; else cp "$S/backup-accounts" "$S/db/accounts"; fi
        printf '0 0 0 0' >"$S/db/migration"
        [ ! -e "$S/migration-is-left" ] || printf '1 2 2 1' >"$S/db/migration"
        ;;
      *dropdb*) ;;
      *'-f -')
        cat >/dev/null
        echo 'psql: ERROR:  role "control" already exists' >&2
        [ ! -e "$S/role-fails" ] || echo 'psql: ERROR:  must be superuser to create superusers' >&2
        ;;
      *'-At') sql ;;
      *'printf %s'*) printf control ;;
      *) unknown ;;
    esac
    ;;
  'exec -i '*' -- node -e '*) request ;;
  'exec gfsc-'*) echo 1 ;;
  *) unknown ;;
esac
exit "$?"
FAKE

for program in "$TMP"/bin/*; do
  sed -e "s#@STATE@#$S#" -e "s#@PROFILE@#$PROFILE#" -e "s#@REPO@#$REPO#" -e "s#@LOOPBACK@#$LOOPBACK#" "$program" >"$TMP/program"
  cat "$TMP/program" >"$program"
done
chmod +x "$TMP"/bin/*
mv "$TMP/bin/fake-script" "$TMP/fake-script"
for name in deploy/scripts/backup-control-postgres.sh deploy/scripts/verify-backup-control-postgres.sh \
  deploy/scripts/run-control-api-db-migration.sh deploy/scripts/provision-control-api-runtime-roles.sh \
  deploy/scripts/provision-gfs-db.sh scripts/e2e/seed-e2e-data.sh scripts/minikube/image-mode.sh; do
  cp "$TMP/fake-script" "$REPO/$name"
done

git init -q "$REPO"
git_repo add -A
git_repo commit -q -m old
git_repo tag v0.9.0
git_repo tag v0.10.0
git_repo tag v0.11.0-rc.1
echo new >"$REPO/deploy/new-release"
echo new >"$REPO/control-api/src/migrations/identityMigrationFoundation.ts"
git_repo add -A
git_repo commit -q -m new
git_repo update-ref refs/remotes/origin/dev HEAD~1
git_repo checkout -q -b feat/rehearsal

# ── Running it ──────────────────────────────────────────────────────────────

docker_disk() { # <free KiB>
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 99999999 1 %s 1%% /var\n' "$1" >"$S/docker-disk"
}
fresh_state() {
  local name number=1
  rm -rf -- "${S:?}" "${WORK:?}"
  rm -f -- "$REPO/deploy/minikube/.image-manifest.json" "$KEYS"
  rm -rf -- "${REPO:?}/.local-notes"
  mkdir -p "$S/digests" "$S/running" "$S/images" "$S/revisions" "$S/db" "$S/hooks" "$S/replicas"
  : >"$S/calls"
  : >"$S/jobs"
  : >"$S/db/journal"
  : >"$S/docker-names"
  for name in $IMAGES; do
    printf 'sha256:%064d' "$number" >"$S/digests/$name"
    cp "$S/digests/$name" "$S/running/$name"
    number=$((number + 1))
  done
  printf '%s' "$PROFILE" >"$S/derived-profile"
  printf '%s' "$PROFILE" >"$S/node-profile"
  printf '%s:55000' "$LOOPBACK" >"$S/server"
  echo 192.0.2.10 >"$S/address"
  echo unix:///var/run/docker.sock >"$S/docker-endpoint"
  echo $((16 * 1024 * 1024 * 1024)) >"$S/docker-memory"
  docker_disk $((50 * 1024 * 1024))
  echo c0000000-0000-4000-8000-000000000001 >"$S/cluster-id"
  echo claim-1 >"$S/claim"
  echo volume-1 >"$S/volume"
  echo 'refused: release_below_floor' >"$S/refusal"
  printf control-api:identity-foundation >"$S/floor-to-record"
}

# The caller has a cluster and passwords of their own, and variables with the names of
# those in the script. Nothing may use them.
start() { # <program> <arguments...>
  STATUS=0
  env PATH="$TMP/bin:$PATH" KUBECONFIG="$TMP/callers-kubeconfig" CONTEXT=callers-cluster \
    ADMIN_PASSWORD="fixture-callers-own" MINIKUBE_PROFILE=shared CONTROL_API_LOCAL_PORT=18090 \
    PROFILE=callers KEEP=callers MARKER=callers TITLE=callers FINISHED=yes \
    "$BASH" "$@" >"$TMP/out" 2>"$TMP/err" </dev/null || STATUS=$?
}
rehearse() { start "$REPO/scripts/e2e/identity-migration-rehearsal.sh" "$@"; }
run() { rehearse run --profile "$PROFILE" --work-dir "$WORK" --min-free-disk-gib 0 "$@"; }

# The same script with steps that do what a hook says. The first creates the
# cluster like the real one.
cat >"$TMP/short.sh" <<SHORT
source "$REPO/scripts/e2e/identity-migration-rehearsal.sh"
hook() { say "  ran \$1"; if [ -f "$S/hooks/\$1" ]; then source "$S/hooks/\$1"; fi; }
step_1() {
  CLUSTER_EXISTS=no
  check 'the name is free' name_is_free
  check 'the cluster was created' create_cluster
  make_credentials
  hook 1
}
for number in 2 3 4 5 6 7 8; do eval "step_\$number() { hook \$number; }"; done
main "\$@"
SHORT
short() { start "$TMP/short.sh" run --profile "$PROFILE" --work-dir "$WORK" --min-free-disk-gib 0 "$@"; }
hook() { cat >"$S/hooks/$1"; }

LOG="$WORK/pull-request.log"
expect_status() { [ "$STATUS" = "$1" ] || fail "$2: exit code $STATUS instead of $1"; }
expect_text() { grep -qF -- "$2" "$1" || fail "$3: \"$2\" is missing"; }
expect_no_text() { ! grep -qF -- "$2" "$1" || fail "$3: \"$2\" is there"; }
expect_no_change() { ! grep -Eq "$CHANGES" "$S/calls" || fail "$1: something was changed"; }
refused_without_change() { # <text> <what>
  expect_status 1 "$2"
  expect_text "$TMP/out" "$1" "$2"
  expect_no_change "$2"
}
# Refused before the first step, so the same command has to work the next time.
refused_at_start() { # <text> <what>
  refused_without_change "$1" "$2"
  [ ! -e "$WORK" ] || fail "$2: the work directory is still there"
  expect_text "$TMP/err" 'The same command can be repeated.' "$2"
}

CHANGES='branch-profile-(start|delete)|minikube-setup|minikube-deploy|kubectl .*(scale|delete|create|undo)|^script'

[ ! -e "$TMP/callers-kubeconfig" ] || fail 'the test is wrong'

# ── Arguments ───────────────────────────────────────────────────────────────

fresh_state
rehearse
expect_status 2 'no command'
for name in minikube clerum clerum-dev shared "clerum-$(printf 'a%.0s' $(seq 1 60))-0123abcd"; do
  rehearse run --profile "$name" --work-dir "$WORK"
  expect_status 2 "the profile name $name"
done
rehearse run --profile "$PROFILE" --work-dir relative
expect_status 2 'a relative work directory'
rehearse run --profile "$PROFILE" --work-dir "$WORK" --from 9
expect_status 2 'a step that does not exist'
rehearse run --profile "$PROFILE" --work-dir "$WORK" --old-release latest
expect_status 2 'an old release that is no release tag'
echo saved-images >"$TMP/images.tar"
for file in images.tar "$TMP/there-is-no-such-file" "$TMP"; do
  rehearse run --profile "$PROFILE" --work-dir "$WORK" --saved-images "$file"
  expect_status 2 "saved images in $file"
done
rehearse run --profile "$PROFILE" --work-dir "$WORK" --saved-images "$TMP/images.tar" --from 2
expect_status 2 'saved images after step 1'
[ ! -e "$WORK" ] || fail 'wrong usage made the work directory'
expect_no_change 'wrong usage'
pass 'wrong usage and the names of shared profiles are refused'

# ── What it refuses before the first step ───────────────────────────────────

fresh_state
mkdir "$WORK"
run
refused_without_change 'the work directory exists already' 'a work directory that exists'
[ -d "$WORK" ] || fail 'a folder of somebody else was removed'
rehearse run --profile "$PROFILE" --work-dir "$REPO/work"
refused_without_change 'outside of a git checkout' 'a work directory in a checkout'

fresh_state
echo changed >>"$REPO/.gitignore"
run
git_repo checkout -q -- .gitignore
refused_at_start 'changes that are not committed' 'a checkout with changes'

fresh_state
git_repo update-ref refs/remotes/origin/dev "$(git_repo commit-tree -m other 'HEAD^{tree}')"
run
git_repo update-ref refs/remotes/origin/dev HEAD~1
refused_at_start 'does not contain origin/dev' 'a commit without origin/dev'

fresh_state
git_repo tag v0.12.0
run
git_repo tag -d v0.12.0 >/dev/null
refused_at_start 'already has the identity migration' 'an old release with the migration'

fresh_state
echo tcp://192.0.2.1:2375 >"$S/docker-endpoint"
run
refused_at_start 'Docker does not run on this computer' 'Docker on another computer'

fresh_state
echo shared >"$S/running-nodes"
run
refused_at_start 'another Minikube cluster is running on this computer' 'another cluster that is running'
expect_text "$TMP/err" 'Running: shared' 'the name of another cluster that is running'
expect_no_text "$TMP/out" shared 'the name of another cluster in the log'
rm "$S/running-nodes"
short --keep
expect_status 0 'the same command after the other cluster has stopped'
fresh_state
touch "$S/docker-broken"
run
refused_at_start 'Docker does not say which clusters are running' 'a list of the running clusters that cannot be read'

# The setup would notice it after the cluster was made.
fresh_state
mv "$REPO/control-api/node_modules" "$TMP/node_modules"
run
mv "$TMP/node_modules" "$REPO/control-api/node_modules"
refused_at_start 'the package bcryptjs of control-api is not installed' 'a checkout without the package that hashes the password'
expect_text "$TMP/err" "(cd $REPO/control-api && npm ci)" 'how to install the package'

fresh_state
rehearse run --profile "$PROFILE" --work-dir "$WORK" --min-free-disk-gib 999999
refused_at_start 'the limit is 999999' 'too little disk space'
fresh_state
echo $((4 * 1024 * 1024 * 1024)) >"$S/docker-memory"
run
refused_at_start 'Docker has 4 GiB of memory, and the limit is 9' 'too little memory'

fresh_state
rm "$S/digests/gfs-controller"
run
refused_at_start 'ghcr.io/evenfire-ai/gfs-controller:v0.10.0 is not published' 'an image without a digest'

fresh_state
printf '#!/bin/bash\nexit 1\n' >"$TMP/bin/python3"
chmod +x "$TMP/bin/python3"
run
rm "$TMP/bin/python3"
refused_at_start 'no free local port was found' 'no free port for the seeds'

# Something that this script did not put there is not its to remove.
fresh_state
printf '#!/bin/bash\necho mine >"%s/notes"\nexit 1\n' "$WORK" >"$TMP/bin/python3"
chmod +x "$TMP/bin/python3"
run
rm "$TMP/bin/python3"
refused_without_change 'no free local port was found' 'a file of somebody else in the work directory'
[ "$(ls -A "$WORK")" = notes ] || fail 'a file of somebody else in the work directory: not only this file is left'
expect_text "$TMP/err" "Remove $WORK" 'a file of somebody else in the work directory'
pass 'an unsuitable checkout, computer or release is refused before anything starts'

not_free() { # <what>
  short
  expect_status 1 "$1"
  expect_text "$TMP/out" 'FAILED       the name is free' "$1"
  expect_text "$TMP/err" 'No cluster was started.' "$1"
  expect_text "$TMP/err" 'Then start again with another --work-dir.' "$1"
  expect_no_change "$1"
}
fresh_state
echo clerum-other-0123abcd >"$S/derived-profile"
not_free 'the profile of another branch'
rehearse delete --profile "$PROFILE" --work-dir "$WORK"
refused_without_change 'this run has no cluster with its marker' 'deleting a run that started no cluster'
expect_text "$LOG" 'FAILED       the name is free' 'the log of a run that started no cluster'
fresh_state
printf '%s' "$PROFILE" >"$S/profile"
not_free 'a profile that exists'
fresh_state
touch "$S/minikube-broken"
not_free 'an answer of Minikube that cannot be read'
fresh_state
printf 'other\n%s\n' "$PROFILE" >"$S/docker-names"
not_free 'a volume that exists'
for file in "$REPO/deploy/minikube/.image-manifest.json" "$KEYS" "$RECOVERY/$PROFILE.json"; do
  fresh_state
  mkdir -p "$RECOVERY" "${KEYS%/*}"
  echo '{}' >"$file"
  run
  expect_status 1 "a record of another cluster: ${file##*/}"
  expect_text "$TMP/out" 'FAILED       the checkout has no records of another cluster' "a record of another cluster: ${file##*/}"
  expect_text "$TMP/err" "$file" "a record of another cluster: ${file##*/}"
  expect_text "$TMP/err" 'No cluster was started.' "a record of another cluster: ${file##*/}"
  expect_no_text "$LOG" "$TMP" "a record of another cluster: ${file##*/}"
  expect_no_change "a record of another cluster: ${file##*/}"
  [ -e "$file" ] || fail "a record of another cluster was deleted: ${file##*/}"
done
pass 'a profile that is not of this branch, or that exists already, is not used'

by_hand="branch-profile-delete MINIKUBE_PROFILE=$PROFILE CACHE_ROOT=$WORK/profiles CONFIRM_DELETE=$PROFILE"
fresh_state
touch "$S/start-fails-late"
short
expect_status 1 'a start that fails late'
expect_text "$LOG" 'FAILED       the cluster was created' 'a start that fails late'
expect_text "$TMP/err" "$by_hand" 'how to delete a cluster without a marker'
: >"$S/calls"
rehearse delete --profile "$PROFILE" --work-dir "$WORK"
refused_without_change 'this run has no cluster with its marker' 'deleting a cluster without a marker'
expect_text "$TMP/err" "$by_hand" 'how to delete a cluster without a marker, once more'
pass 'a start that fails late says how to delete what it left, and deletes nothing by itself'

# ── The whole run ───────────────────────────────────────────────────────────

fresh_state
# The images of the network plugin arrive late.
echo 3 >"$S/network-waits"
run --keep
expect_status 0 'the whole run'
expect_text "$TMP/out" 'RESULT: every check of the 8 steps passed.' 'the whole run'
[ "$(grep -c '^Step [1-8] of 8: ' "$LOG")" = 8 ] || fail 'the whole run: not every step is in the log'
expect_no_text "$LOG" FAILED 'the whole run'
expect_no_text "$LOG" 'The step is repeated' 'the whole run'
expect_text "$LOG" 'old release: v0.10.0, commit' 'the newest release, and no release candidate'
expect_text "$LOG" "new release: commit $(git_repo rev-parse HEAD)" 'the start of the log'
expect_text "$LOG" "origin/dev as this checkout knows it: $(git_repo rev-parse HEAD~1)" 'the start of the log'
for name in $IMAGES; do
  expect_text "$LOG" "ghcr.io/evenfire-ai/$name $(cat "$S/digests/$name")" 'the digests at the start of the log'
done
expect_text "$LOG" 'free disk space: ' 'the start of the log'
expect_text "$LOG" 'NOT CHECKED, because this rehearsal cannot show it:' 'the end of the log'
expect_text "$LOG" '  make minikube-db-reset, make minikube-deploy-service and the sync before a gate with the old release' 'the end of the log'
expect_text "$LOG" 'free disk space where Docker keeps its data: 50 GiB' 'the disk of Docker'
expect_text "$S/calls" 'MINIKUBE_MEMORY=10240' 'the memory of the cluster'
[ ! -e "$WORK/running" ] || fail 'a run that has ended keeps its lock'
[ -e "$S/profile" ] || fail '--keep did not keep the cluster'
expect_text "$TMP/err" "delete --profile $PROFILE" 'how to delete a cluster that was kept'
pass 'the whole run passes, names both releases with their digests and what it cannot check'

for secret in "$WORK"/private/secrets/*; do
  for file in "$LOG" "$TMP/out" "$TMP/err" "$S/calls"; do
    ! grep -qFf "$secret" "$file" || fail "${secret##*/} is in ${file##*/}"
  done
done
expect_no_text "$LOG" "$TMP" 'a path of this computer in the log'
expect_no_text "$LOG" '@rehearsal' 'an address in the log'
expect_no_text "$S/setup-environment" fixture-callers-own 'the password of the caller'
expect_no_text "$S/setup-environment" callers- 'the cluster of the caller'
[ ! -e "$TMP/callers-kubeconfig" ] || fail 'the kubeconfig of the caller was written'
! grep '^kubectl' "$S/calls" | grep -v -- "--kubeconfig=$WORK/kubeconfig" >"$TMP/others" ||
  fail "kubectl ran without the kubeconfig of the run: $(sed -n 1p "$TMP/others")"
! grep '^kubectl' "$S/calls" | grep -v -e "--context=$PROFILE" -e 'config view' >"$TMP/others" ||
  fail "kubectl ran without a context: $(sed -n 1p "$TMP/others")"
port="$(cat "$S/seed-port")"
[[ "$port" =~ ^2[0-9]{4}$ ]] || fail 'the seed did not get a port of its own'
expect_text "$S/setup-environment" "CONTROL_API_LOCAL_PORT=$port" 'the port of the seed that the setup starts'
expect_text "$S/setup-environment" MINIKUBE_DOCKER_PULL_TIMEOUT_SECONDS=3600 'the time for a large image on a slow connection'
expect_text "$S/attested" 'not run yet' 'the attestation says what was not checked'
pass 'no secret, address or path gets into the log or a process list, and nothing of the caller is used'

RECORD="$REPO/deploy/minikube/.image-manifest.json"
expect_text "$RECORD" '"imageSource":"local"' 'the record of the images after the offers'
pass 'the offers leave the record of the images as it was'

# Later cases start from here instead of running everything again.
mkdir "$TMP/saved"
cp "$RECORD" "$TMP/saved/record"
cp -R "$S" "$TMP/saved/state"
cp -R "$WORK" "$TMP/saved/work"
after_step_3() {
  rm -rf -- "${S:?}" "${WORK:?}"
  cp -R "$TMP/saved/state" "$S"
  cp -R "$TMP/saved/work" "$WORK"
  grep -v '^offers=' "$TMP/saved/work/state" >"$WORK/state"
  cp "$TMP/saved/record" "$RECORD"
  printf '1 2 2 1' >"$S/db/migration"
  rm -f "$S/changed" "$S/lock-released" "$S/migration-killed" "$S/operation-was-read" "$S"/replicas/*
  : >"$S/calls"
}
after_step_1() {
  after_step_3
  rm -f "$S/floor"
  : >"$S/db/journal"
  printf '0 0 0 0' >"$S/db/migration"
}
after_step_4() {
  after_step_3
  cp "$S/revisions/control-api.1" "$S/images/control-api"
  cp "$S/revisions/host-context-controller.1" "$S/images/host-context-controller"
  sed 's/host-context-controller/gfs-controller/' "$S/images/host-context-controller" >"$S/images/gfsc-writer"
  cp "$S/images/gfsc-writer" "$S/images/gfsc-reader"
}
# The real steps, but without the long limits for things that never happen. The
# client can be made to end with a code that it does not have by itself.
cat >"$TMP/patient.sh" <<PATIENT
source "$REPO/scripts/e2e/identity-migration-rehearsal.sh"
wait_for() { local tries=40; shift; until "\$@"; do tries=\$((tries - 1)); [ "\$tries" -gt 0 ] || return 1; sleep 1; done; }
eval "real_\$(declare -f client_to)"
client_to() {
  local status=0
  real_client_to "\$@" || status=\$?
  [ ! -e "$S/client-code" ] || status="\$(cat "$S/client-code")"
  return "\$status"
}
main "\$@"
PATIENT
real_from() { start "$TMP/patient.sh" run --profile "$PROFILE" --work-dir "$WORK" --keep --from "$1"; }
fails() { # <step> <check> <what>
  real_from "$1"
  expect_status 1 "$3"
  expect_text "$LOG" "FAILED       $2" "$3"
  expect_text "$LOG" "STOPPED in step $1 of 8. The steps after it did not run." "$3"
}

whole() { start "$TMP/patient.sh" run --profile "$PROFILE" --work-dir "$WORK" --keep --min-free-disk-gib 0 "$@"; }
fresh_state
docker_disk unknown
# Docker set to 10 GiB has a little less.
echo 10300000000 >"$S/docker-memory"
whole
expect_status 1 'a disk of Docker that cannot be read'
expect_text "$LOG" 'FAILED       Docker has enough free disk space for the run' 'a disk of Docker that cannot be read'
expect_text "$S/calls" 'MINIKUBE_MEMORY=9822' 'a cluster with the memory that Docker has'
expect_no_text "$S/calls" minikube-setup 'a disk of Docker that cannot be read'
# The limits for the disk of the computer that runs this test do not matter here.
for free in 24 25; do
  fresh_state
  docker_disk $((free * 1024 * 1024))
  hook 2 <<<'MIN_DISK_GIB=30; check "there is space" docker_has_space'
  short --keep
  expect_status $((25 - free)) "$free GiB where Docker keeps its data"
  expect_text "$LOG" "free disk space where Docker keeps its data: $free GiB (limit 25)" "$free GiB where Docker keeps its data"
done
fresh_state
echo 999999 >"$S/network-waits"
whole
expect_status 1 'a network that does not get ready'
expect_text "$LOG" 'FAILED       the network plugin of the cluster has its images and is ready' 'a network that does not get ready'
expect_no_text "$S/calls" minikube-setup 'a network that does not get ready'
pass 'the disk and the memory that Docker really has are what counts, and the setup waits for the network'

# After the cluster has its marker, and before anything is downloaded.
fresh_state
touch "$S/load-fails"
whole --saved-images "$TMP/images.tar"
expect_status 1 'saved images that cannot be loaded'
expect_text "$LOG" 'FAILED       the saved images are in the cluster' 'saved images that cannot be loaded'
expect_text "$S/calls" 'docker load saved-images' 'saved images that cannot be loaded'
expect_no_text "$S/calls" minikube-setup 'saved images that cannot be loaded'
expect_no_text "$LOG" "$TMP" 'saved images that cannot be loaded'
fresh_state
touch "$S/setup-keeps-old-image"
whole --saved-images "$TMP/images.tar"
[ "$(grep -nE 'docker load|minikube-setup' "$S/calls" | sed -n 1p | grep -c 'docker load')" = 1 ] ||
  fail 'the saved images are not loaded before the setup'
expect_text "$LOG" 'PASSED       every published image that runs has the digest from the start of this log' 'saved images'
pass 'saved images are loaded into the cluster of the run before the setup, and are checked like downloaded ones'

after_step_1
real_from 2
expect_status 0 'the steps 2 to 8 once more'
after_step_1
echo workflow-recipes >"$S/no-image-id"
fails 2 'the ids of these images are known' 'an image without an id'
after_step_1
touch "$S/setup-keeps-old-image"
fails 2 'control-api, host-context-controller, workflow-recipes and the GFS controllers run' 'a service that kept its old image'
expect_no_text "$LOG" 'The step is repeated' 'step 2 on a database that was not migrated'
after_step_3
touch "$S/setup-keeps-old-image"
fails 2 'control-api, host-context-controller, workflow-recipes and the GFS controllers run' 'step 2 on a database that was migrated'
[ "$(grep -A1 'NOTE         The step is repeated, and the database had the migration already' "$LOG" | sed -n '2s/^  PASSED .* installs this commit$/found/p')" = found ] ||
  fail 'step 2 does not say that the migration was there before'
for name in control-api host-context-controller gfsc-writer gfsc-reader; do
  after_step_1
  echo "$name" >"$S/not-ready"
  fails 2 'control-api, host-context-controller, workflow-recipes and the GFS controllers run' "$name that does not get ready"
done
after_step_1
printf 'control-api:something-else' >"$S/floor-to-record"
fails 2 'the release floor is recorded' 'a floor without the entry of the migration'
after_step_1
touch "$S/makes-administrator"
fails 2 'the migration made nobody an administrator' 'a migration that makes an administrator'
pass 'an image, a rollout, a floor or an administrator that is wrong fails its own check in step 2'

after_step_3
real_from 4
expect_status 0 'the steps 4 to 8 once more'
after_step_3
printf 'sha256:%064d' 99 >"$S/running/gfs-controller"
fails 4 'they run the digests from the start of this log' 'an old image with another digest'
after_step_3
touch "$S/undo-starts-job"
fails 4 'no migration Job was started for it' 'a Job in step 4'
after_step_3
printf '0 0 0 0' >"$S/db/migration"
fails 4 'the database has the new schema' 'the old schema in step 4'
after_step_4
real_from 5
expect_status 0 'the steps 5 to 8 once more'
for name in silent-watch early-watch; do
  after_step_4
  touch "$S/$name"
  fails 5 'the open watch reports this change' "a watch without a report about this change: $name"
done
after_step_4
touch "$S/early-feed"
fails 5 'the open feed of the administrator reports a change' 'a feed without a report after the change'
after_step_4
touch "$S/no-event-of-the-grant"
fails 5 'the detail of the event about the folder can be read' 'no event about the folder'
after_step_3
echo 1 >"$S/client-code"
fails 6 'the client says that the result is not known, and names the key' 'a client that ends with another code'
after_step_3
touch "$S/records-nothing"
fails 6 'the classification was recorded all the same' 'a request that was lost before it was recorded'
for name in forgets-keys repetition-adds-row; do
  after_step_3
  touch "$S/$name"
  fails 6 'the same key gives the same operation and adds no row' "a repetition that is none: $name"
done
for name in new-volume-has-tables role-fails restore-loses-accounts; do
  after_step_3
  touch "$S/$name"
  fails 7 'the backup from before the migration is restored, with the same accounts' "a restore that is wrong: $name"
done
after_step_3
echo control-postgres >"$S/not-ready"
fails 7 'the backup from before the migration is restored, with the same accounts' 'a database that does not get ready'
for name in migration-pod-has-ended pod-delete-fails migration-never-waits interrupted-migration-succeeds; do
  after_step_3
  touch "$S/$name"
  fails 7 'the migration is interrupted while it waits' "a migration that was not interrupted: $name"
done
after_step_3
echo gfsc-writer >"$S/not-ready"
fails 7 'the services of this commit start on the restored database' 'a service that does not get ready after the restore'
after_step_3
touch "$S/stop-while-waiting"
real_from 7
expect_status 143 'a run that is stopped while the migration waits'
expect_text "$LOG" 'STOPPED in step 7 of 8.' 'a run that is stopped while the migration waits'
[ -e "$S/migration-job-deleted" ] && [ -e "$S/lock-released" ] || fail 'a run that is stopped leaves the Job or the lock in the cluster'
for name in migration-process lock-process; do
  ! kill -0 "$(cat "$S/$name")" 2>/dev/null || fail "a run that is stopped leaves a process: $name"
done
[ ! -e "$WORK/running" ] || fail 'a run that is stopped keeps its lock'
rm -f "$S/stop-while-waiting" "$S/lock"
real_from 7
expect_status 0 'going on after a run that was stopped while the migration waits'
pass 'a run that is stopped in the middle of the interruption leaves nothing running'
after_step_3
touch "$S/migration-is-left"
real_from 7
expect_status 0 'a restore while a migration of the run before is still in the cluster'
[ ! -e "$S/migration-is-left" ] || fail 'the migration of the run before is still in the cluster'
pass 'a migration that a run before left behind does not reach the restored database'

# The restore of the steps 7 and 8 alone.
restore() {
  hook 7 <<<'check "the backup is restored" restore_backup'
  : >"$S/calls"
  short --from 7 --keep
}
restore_stops() { # <what>
  restore
  expect_status 1 "$1"
  expect_text "$TMP/out" 'FAILED       the backup is restored' "$1"
}
after_step_3
touch "$S/stops-after-delete"
restore_stops 'a restore that stops when the claim is deleted'
[ ! -e "$S/claim" ] || fail 'the test is wrong: the claim is still there'
restore
expect_status 0 'a restore once more, without a claim'
after_step_3
volume="$(cat "$S/volume")"
touch "$S/volume-is-slow"
restore_stops 'a restore that stops while the old volume is there'
restore_stops 'a restore once more while the old volume is there'
expect_text "$S/calls" "wait --for=delete pv/$volume " 'a restore once more while the old volume is there'
[ ! -e "$S/claim" ] || fail 'a new claim was made while the old volume was there'
rm "$S/volume-is-slow" "$S/volume-left"
restore
expect_status 0 'a restore once more when the old volume is gone'
after_step_3
touch "$S/stops-after-create"
restore_stops 'a restore that stops when the new claim is made'
[ ! -e "$S/volume" ] || fail 'the test is wrong: the new claim has a volume'
cp "$S/claim" "$TMP/claim"
restore
expect_status 0 'a restore once more with a new claim without a volume'
cmp -s "$S/claim" "$TMP/claim" || fail 'a new claim without a volume was replaced'
# The claim goes only after the first try, and the second stops while it writes down what it was.
after_step_3
touch "$S/claim-stays"
restore_stops 'a claim that is still in use'
printf '#!/bin/bash\ncase "$*" in *PersistentVolumeClaim*) printf "{"; exit 1 ;; esac\nexec "%s" "$@"\n' "$(command -v jq)" >"$TMP/bin/jq"
chmod +x "$TMP/bin/jq"
restore_stops 'a restore that stops while it writes down the claim'
rm "$TMP/bin/jq" "$S/claim-stays" "$S/claim" "$S/volume"
restore
expect_status 0 'a restore once more after half of the claim was written down'
after_step_3
rm "$S/claim" "$S/volume" "$WORK/private/control-postgres-claim.json"
restore_stops 'a claim that is missing without a file of this run'
expect_no_text "$S/calls" 'create -f' 'a claim that is missing without a file of this run'
pass 'a restore that stopped anywhere while it replaced the volume can be repeated'

after_step_3
touch "$S/interrupted-leaves-table"
fails 7 'nothing of the interrupted migration is left' 'a table of the interrupted migration'
pass 'a digest, a Job, a schema, a report, a key, a restore or an interruption that is wrong fails its own check'

after_step_3
touch "$S/setup-accepts-old"
fails 8 'make minikube-setup refuses the old release' 'a setup that accepts the old release'
after_step_3
echo 'some other problem' >"$S/refusal"
fails 8 'make minikube-setup refuses the old release' 'a setup that fails for another reason'
# What a refused setup may not have done. This runs in the fake `make`.
# shellcheck disable=SC2016
for change in 'echo other >"$S/images/control-api"' 'record' 'echo another >>"$S/jobs"' \
  'echo "3 members" >"$S/db/accounts"' 'printf "0 1 0 0" >"$S/db/migration"' 'echo claim-other >"$S/claim"'; do
  after_step_3
  echo "$change" >"$S/refusal-changes"
  fails 8 'make minikube-setup refuses the old release' "a refusal after a change: $change"
done
after_step_3
touch "$S/deploy-all-is-killed"
fails 8 'make minikube-deploy-all refuses it' 'an offer that was killed'
expect_text "$RECORD" '"imageSource":"local"' 'the record of the images after an offer that was killed'
after_step_3
touch "$S/migration-accepts-old"
fails 8 'the check of the migration script refuses it' 'a migration script that accepts the old release'
: >"$S/calls"
real_from 7
refused_without_change 'Only step 8 can be repeated' 'going back after the old release was offered'
for name in setup-records-nothing setup-records-other; do
  fresh_state
  touch "$S/$name"
  whole
  expect_status 1 "an old release without a record of its images: $name"
  expect_text "$LOG" 'FAILED       the checkout records that the cluster has the published images' "an old release without a record of its images: $name"
done
pass 'an offer counts as refused only with the right reason and without a change'

# ── Going on ────────────────────────────────────────────────────────────────

fresh_state
hook 3 <<<'check "this works" true; check "this does not" false; say "after the failure"'
short
expect_status 1 'a check that fails'
expect_text "$LOG" 'PASSED       this works' 'a check that fails'
expect_text "$LOG" 'FAILED       this does not' 'a check that fails'
expect_no_text "$LOG" 'after the failure' 'a check that fails'
expect_no_text "$LOG" 'ran 4' 'a check that fails'
expect_no_text "$LOG" RESULT 'a check that fails'
expect_text "$TMP/err" '--from 3' 'how to go on'
[ -e "$S/profile" ] || fail 'the cluster was deleted after a failure'
short --from 5
expect_status 1 'a step that was left out'
expect_text "$TMP/out" 'step 3 is not done, so step 5 cannot follow' 'a step that was left out'
short --from 3 --old-release v0.9.0
expect_status 1 'another old release'
expect_text "$TMP/out" 'another old release' 'another old release'
echo '# newer' >>"$REPO/scripts/minikube/context-identity.sh"
git_repo commit -q -a -m newer
short --from 3
git_repo reset -q --hard HEAD~1
expect_status 1 'another commit'
expect_text "$TMP/out" 'ran with another commit' 'another commit'
hook 3 <<<'check "this works now" true'
short --from 3 --keep
expect_status 0 'going on'
expect_text "$LOG" 'Going on from step 3' 'going on'
[ "$(grep -c 'ran 2' "$LOG")" = 1 ] || fail 'going on: step 2 ran twice'
expect_text "$LOG" 'RESULT: every check' 'going on'
pass 'the first failure stops the run, and --from goes on with the same releases only'

fresh_state
hook 2 <<<'cannot_tell() { return 77; }; check "nobody can tell" cannot_tell'
short
expect_status 1 'a check that cannot tell'
expect_text "$LOG" 'FAILED       nobody can tell' 'a check that cannot tell'
fresh_state
hook 2 <<<'not_covered "nobody can show this"'
hook 3 <<<'check "stops here" false'
short
hook 3 <<<':'
short --from 2
expect_status 0 'something that a rehearsal cannot show'
expect_text "$LOG" 'NOT CHECKED  nobody can show this' 'something that a rehearsal cannot show'
[ "$(grep -c '^  nobody can show this' "$LOG")" = 1 ] || fail 'the end of the log does not name once what was not checked'
! grep -q 'PASSED.*nobody can show' "$LOG" || fail 'something that was not checked is called passed'
pass 'a check that cannot tell fails, and what a rehearsal cannot show is NOT CHECKED, also after going on'

# ── Whose cluster it is ─────────────────────────────────────────────────────

not_own() { # <reason> <what>; the hook of step 2 comes on the standard input
  fresh_state
  { cat; printf '\n: >"%s"\n%s\n' "$S/calls" 'change touch kc -n control-plane scale --replicas=0 deployment/control-api'; } >"$S/hooks/2"
  short
  expect_status 1 "$2"
  expect_text "$LOG" "REFUSED: $1. Nothing more was done." "$2"
  expect_no_change "$2"
  expect_no_text "$LOG" 'ran 3' "$2"
}
# shellcheck disable=SC2016
edit_config='edit() { jq "$1" "$KUBECONFIG" >"$WORK/new" && cat "$WORK/new" >"$KUBECONFIG"; }'
not_own 'KUBECONFIG is not the file of this run' 'another KUBECONFIG' <<<"export KUBECONFIG='$TMP/callers-kubeconfig'"
not_own 'the kubeconfig of this run names another cluster or context' 'another current context' \
  <<<"$edit_config; edit '.\"current-context\" = \"shared\"'"
not_own 'the kubeconfig of this run names another cluster or context' 'a second context' \
  <<<"$edit_config; edit '.contexts += [{name: \"shared\"}]'"
not_own 'the API server is not on this computer' 'an API server elsewhere' \
  <<<"$edit_config; edit '.clusters[0].cluster.server = \"https://cluster.example\"'"
not_own 'Minikube does not list the profile' 'a profile that Minikube does not list' <<<"echo '[]' >'$S/profile'; kc() { return 0; }"
not_own 'the node is not the one of the profile' 'a node of another profile' <<<"echo shared >'$S/node-profile'"
not_own 'it is not the cluster that this run created' 'another cluster under the same name' \
  <<<"echo c0000000-0000-4000-8000-000000000002 >'$S/cluster-id'"
not_own 'the marker of this run is not in the cluster' 'the marker of another run' <<<"echo 0123456789abcdef >'$S/marker'"
not_own 'the marker of this run is not in the cluster' 'no marker' <<<"rm '$S/marker'"
pass 'a cluster that is not provably the one of the run is not touched'

# ── The log ─────────────────────────────────────────────────────────────────

withheld() { # <what>; the hook of step 5 comes on the standard input
  fresh_state
  cat >"$S/hooks/5"
  short --keep
  expect_status 1 "$1"
  [ ! -e "$LOG" ] && [ -s "$WORK/private/withheld-pull-request.log" ] || fail "$1: the log was not withheld"
}
# shellcheck disable=SC2016
withheld 'a password in the log' <<<'say "x $(cat "$SECRETS/password") x"'
withheld 'a password in the log of a run that failed' <<<'say "x $(cat "$SECRETS/password") x"; check "stops here" false'
withheld 'an address in the log' <<<'say "somebody@example.com"'
withheld 'a connection string in the log' <<<'say "at postgres""://server"'
# shellcheck disable=SC2016
withheld 'a path of this computer in the log' <<<'say "in $WORK"'
pass 'a log with a secret, an address, a connection string or a path is withheld'

# ── Deleting ────────────────────────────────────────────────────────────────

fresh_state
short
expect_status 0 'a run without --keep'
expect_text "$LOG" 'This will be deleted:' 'what will be deleted'
expect_text "$LOG" "the Minikube profile $PROFILE with" 'what will be deleted'
[ ! -e "$S/profile" ] || fail 'the cluster was not deleted'
[ ! -e "$WORK/private" ] && [ ! -e "$WORK/kubeconfig" ] && [ -s "$LOG" ] || fail 'the private files stay, or the log is gone'
[ "$(grep -c 'branch-profile-delete' "$S/calls")" = 1 ] || fail 'not exactly one profile was deleted'
expect_text "$S/calls" "CONFIRM_DELETE=$PROFILE" 'the profile that was deleted'

delete() { rehearse delete --profile "$PROFILE" --work-dir "$WORK"; }
fresh_state
short --keep
cp "$S/marker" "$TMP/marker"
echo 0123456789abcdef >"$S/marker"
delete
expect_status 1 'deleting a cluster without the marker'
[ -e "$S/profile" ] && [ -d "$WORK/private" ] || fail 'a cluster without the marker was deleted'
expect_no_text "$LOG" 'This will be deleted:' 'a cluster without the marker'
cp "$TMP/marker" "$S/marker"
# While another run has the lock nothing happens, not even a line in its log.
cp "$LOG" "$TMP/log-before"
mkdir "$WORK/running"
: >"$S/calls"
delete
refused_without_change 'another run uses this work directory' 'deleting during another run'
short --from 3
refused_without_change 'another run uses this work directory' 'going on during another run'
cmp -s "$LOG" "$TMP/log-before" || fail 'the log of the other run was changed'
[ -d "$WORK/running" ] || fail 'the lock of the other run was taken away'
rmdir "$WORK/running"
echo tcp://192.0.2.1:2375 >"$S/docker-endpoint"
delete
refused_without_change 'Docker does not run on this computer' 'deleting with Docker on another computer'
short --from 3
refused_without_change 'Docker does not run on this computer' 'going on with Docker on another computer'
echo unix:///var/run/docker.sock >"$S/docker-endpoint"
pass 'a second run at the same time and Docker on another computer are refused, also for --from and delete'
echo shared >"$S/running-nodes"
short --from 3
refused_without_change 'another Minikube cluster is running on this computer' 'going on while another cluster is running'
expect_text "$TMP/err" 'Running: shared' 'going on while another cluster is running'
expect_no_text "$LOG" shared 'the name of another cluster in the log'
# The other cluster keeps running, so "delete" has to work from here on.
touch "$S/delete-does-nothing"
delete
expect_status 1 'a cluster that is still there'
expect_no_text "$LOG" 'Deleted.' 'a cluster that is still there'
rm "$S/delete-does-nothing"
mkdir -p "$RECOVERY" "${KEYS%/*}"
echo keys >"$KEYS"
echo '{}' >"$RECOVERY/$PROFILE.json"
echo '{}' >"$RECOVERY/shared.json"
delete
expect_status 0 'deleting a cluster that was kept'
[ ! -e "$S/profile" ] && [ ! -e "$WORK/private" ] || fail 'the cluster that was kept is still there'
[ ! -e "$RECOVERY/$PROFILE.json" ] || fail 'the state of a recovery of a deleted cluster is still there'
[ ! -e "$KEYS" ] || fail 'the signing keys of a deleted cluster are still there'
[ -e "$RECOVERY/shared.json" ] || fail 'the state of a recovery of another cluster was deleted'
# A run that was killed during an offer, and a log that has to be withheld.
fresh_state
short --keep
echo '{}' >"$WORK/private/own-image-record"
echo somebody@example.com >>"$LOG"
delete
expect_status 1 'deleting when the log has to be withheld'
[ ! -e "$S/profile" ] || fail 'the cluster was not deleted when the log had to be withheld'
[ ! -e "$RECORD" ] || fail 'a deleted cluster still has a record of its images'
# The log is out of the way now, so what is left can go.
delete
expect_status 0 'deleting once more after the log had to be withheld'
[ ! -e "$WORK/private" ] || fail 'the private files stay after deleting once more'

# A cluster that stopped, for example with the computer.
fresh_state
short --keep
touch "$S/stopped"
echo "$PROFILE" >"$S/docker-names"
does_not_answer() { # <what>
  refused_without_change 'REFUSED: the cluster of the profile does not answer. Nothing more was done.' "$1"
  expect_text "$TMP/err" "KUBECONFIG=$WORK/kubeconfig make -C $REPO -f scripts/minikube-profiles/branch.mk $2" "$1"
}
by_start="branch-profile-start MINIKUBE_PROFILE=$PROFILE CACHE_ROOT=$WORK/profiles MINIKUBE_MEMORY=10240"
: >"$S/calls"
delete
does_not_answer 'deleting a cluster that has stopped' "$by_start"
short --from 8 --keep
does_not_answer 'going on with a cluster that has stopped' "$by_start"
touch "$S/docker-broken"
delete
does_not_answer 'deleting while Docker does not answer' "$by_start"
rm "$S/docker-broken"
# Without its container a start would make another cluster.
: >"$S/docker-names"
delete
does_not_answer 'deleting a cluster without its container' "$by_hand"
expect_no_text "$TMP/err" branch-profile-start 'deleting a cluster without its container'
[ -d "$WORK/private" ] || fail 'the private files of a cluster that does not answer were deleted'
pass 'a cluster that does not answer is not touched, and the way out is named'

# The cluster went, and the "delete" that did it was stopped.
gone() {
  fresh_state
  short --keep
  mkdir -p "$RECOVERY" "${KEYS%/*}"
  echo keys >"$KEYS"
  echo '{}' >"$RECOVERY/$PROFILE.json"
  echo '{}' >"$RECOVERY/shared.json"
  printf '{"profile":"%s"}\n' "${1:-$PROFILE}" >"$RECORD"
  touch "$S/delete-is-stopped"
  delete
  expect_status 1 'a "delete" that was stopped'
  [ ! -e "$S/profile" ] && [ -d "$WORK/private" ] || fail 'the test is wrong: this is not a "delete" that was stopped'
  : >"$S/calls"
}
unclear() { # <what>
  delete
  expect_status 1 "$1"
  expect_text "$TMP/out" 'Nothing more was done.' "$1"
  expect_no_change "$1"
  [ -d "$WORK/private" ] && [ -e "$RECORD" ] && [ -e "$KEYS" ] && [ -e "$RECOVERY/$PROFILE.json" ] || fail "$1: something was deleted"
}
gone
touch "$S/minikube-broken"
unclear 'a cluster that is gone, and an answer of Minikube that cannot be read'
rm "$S/minikube-broken"
touch "$S/docker-broken"
unclear 'a cluster that is gone, and no answer of Docker'
rm "$S/docker-broken"
printf 'other\n%s\n' "$PROFILE" >"$S/docker-names"
unclear 'a cluster that is gone, and a volume of its name'
expect_text "$TMP/err" 'docker volume ls' 'where to look for what is left of a cluster'
: >"$S/docker-names"
cp "$WORK/state" "$TMP/state-before"
grep -v '^cluster_id=' "$TMP/state-before" >"$WORK/state"
delete
refused_without_change 'this run has no cluster with its marker' 'a cluster that is gone, without its id'
cp "$TMP/state-before" "$WORK/state"
delete
expect_status 0 'deleting what is left of a cluster that is gone'
expect_no_change 'deleting what is left of a cluster that is gone'
expect_text "$LOG" 'There is no cluster of this run any more.' 'deleting what is left of a cluster that is gone'
for file in "$WORK/private" "$WORK/kubeconfig" "$RECORD" "$KEYS" "$RECOVERY/$PROFILE.json"; do
  [ ! -e "$file" ] || fail "this is left of a cluster that is gone: ${file##*/}"
done
[ -e "$RECOVERY/shared.json" ] || fail 'the state of a recovery of another cluster was deleted'
delete
refused_without_change 'are deleted already' 'deleting once more'
# Meanwhile this checkout had another cluster. An offer that was killed left a copy of the record.
gone clerum-other-0123abcd
cp "$RECORD" "$TMP/record"
echo '{}' >"$WORK/private/own-image-record"
echo somebody@example.com >>"$LOG"
delete
expect_status 1 'deleting what is left, with a log that has to be withheld'
delete
expect_status 0 'deleting what is left, with a record of another cluster'
cmp -s "$RECORD" "$TMP/record" || fail 'the image record of another cluster was changed'
[ -e "$KEYS" ] || fail 'the signing keys of another cluster were deleted'
expect_text "$TMP/err" "so they stay. Delete them if it is gone: $KEYS" 'the signing keys of another cluster'
rm "$RECORD"
pass 'what a stopped "delete" left behind goes only when the cluster is provably gone'
mkdir "$TMP/not-a-work-directory"
rehearse delete --profile "$PROFILE" --work-dir "$TMP/not-a-work-directory"
expect_status 1 'deleting without a run'
expect_text "$TMP/out" 'the work directory is not one of this script' 'deleting without a run'
[ -d "$TMP/not-a-work-directory" ] || fail 'a folder of somebody else was deleted'
pass 'it shows what it deletes, and deletes only the cluster and the files that it made'

[ ! -e "$TMP/unknown" ] || fail "a command that the fakes do not know: $(sort -u "$TMP/unknown" | head -n 5)"
pass 'the fakes knew every command'
[ -z "$(git_repo status --porcelain)" ] || fail 'the checkout was changed'
pass 'the checkout is as it was'
