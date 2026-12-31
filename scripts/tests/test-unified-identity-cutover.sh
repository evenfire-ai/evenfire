#!/usr/bin/env bash
# The rehearsal of the switch to unified accounts: in which order it does things, that it
# touches no other cluster, what it writes into the log for a pull request, and that a
# check that fails is a failure.
#
# What it shares with the rehearsal of the identity migration is tested there. This one
# does not imitate a cluster: whatever asks the installation is a stand-in that says yes
# and writes down that it was called. Real are the steps, the owner of the cluster, the
# way that the switch is answered and interrupted, with a stand-in for the switch, and
# every sign-in, with a stand-in for control-api that keeps to its limits.
# Runs in the bash that starts it, so run it once with /bin/bash of macOS too.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
# Another copy of the script can be named, to see that these cases notice a change. The
# first rehearsal is taken from the same folder.
SCRIPT="${REHEARSAL_UNDER_TEST:-$ROOT/scripts/e2e/unified-identity-cutover.sh}"
[ -x "$SCRIPT" ] || { printf 'FAIL: script not found or not executable: %s\n' "$SCRIPT" >&2; exit 1; }

TMP="$(cd -- "$(mktemp -d)" && pwd -P)"
trap 'rm -rf -- "${TMP:?}"' EXIT
S="$TMP/state"
REPO="$TMP/repo"
WORK="$TMP/work"
LOG="$WORK/pull-request.log"
PROFILE=clerum-rehearsal-0123abcd
LOOPBACK=127.0.0.1
mkdir -p "$TMP/bin" "$REPO"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/out" "$TMP/err" "$S/calls"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; tail -n 25 "$file" >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

# ── The checkout ────────────────────────────────────────────────────────────

git_repo() { git -C "$REPO" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false "$@"; }
mkdir -p "$REPO/scripts/e2e" "$REPO/scripts/lib" "$REPO/scripts/minikube" "$REPO/deploy/scripts" \
  "$REPO/deploy/components/ghcr-images" "$REPO/control-api/node_modules/bcryptjs"
cp "$SCRIPT" "$REPO/scripts/e2e/unified-identity-cutover.sh"
cp "${SCRIPT%/*}/identity-migration-rehearsal.sh" "$ROOT/scripts/e2e/browser-sign-in.mjs" "$REPO/scripts/e2e/"
cp "$ROOT/scripts/minikube/context-identity.sh" "$REPO/scripts/minikube/"
cp "$ROOT/scripts/lib/admin-login.sh" "$REPO/scripts/lib/"
touch "$REPO/control-api/node_modules/bcryptjs/index.js"
echo node_modules/ >"$REPO/.gitignore"
for name in control-api gfs-controller host-context-controller workflow-recipes; do
  printf '  - name: clerum/%s\n    newName: ghcr.io/evenfire-ai/%s\n' "$name" "$name"
done >"$REPO/deploy/components/ghcr-images/kustomization.yaml"

# The switch and the commands for a restore, with their exit codes, their questions and
# their steps. What they change is in files. Like the real one it starts a program that a
# Ctrl-C has to reach, except while the switch is written.
cat >"$TMP/owner" <<'FAKE'
#!/bin/bash
S=@STATE@
command='' dry='' old='' context='' why=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --context) context="$2" ;;
    --command) command="$2" ;;
    --dry-run) dry=' --dry-run'; shift; continue ;;
    --old-database) old=' --old-database'; shift; continue ;;
  esac
  shift 2
done
echo "$context" >>"$S/contexts"
echo "owner $command$dry$old" >>"$S/calls"
note() { printf '[owner-command] %s\n' "$*" >&2; }
asks() { local typed=''; note "$2"; IFS= read -r typed; [ "$typed" = "$1" ]; }
finish() {
  code=$?
  trap '' INT TERM
  rm -f "$S/pod"
  echo "owner $command$dry$old: $code" >>"$S/calls"
  exit "$code"
}
trap finish EXIT
# The rehearsal sends its signal again and again. One that comes while this ends already
# must not end the clean-up.
signals() { trap 'trap "" INT TERM; exit 130' INT; trap 'trap "" INT TERM; exit 143' TERM; }
signals
# For the cases that stop the rehearsal itself, at a certain time. Somebody who does not
# want to wait presses Ctrl-C once more.
moment() {
  [ "$(cat "$S/stop-at" 2>/dev/null)" = "$1" ] || return 0
  kill -TERM "$PPID"
  for ((i = 0; i < 100; i++)); do ! grep -q 'Waiting until' "$S/../err" || break; /bin/sleep 0.05; done
  kill -INT "$PPID"
}
starts_services() { rm -f "$S/note" "$S/stopped-at" "$S/reopened" "$S"/replicas-*; }
floor_fits() { [ "$(cat "$S/floor")" = "$(sed 's/legacy//' "$S/mode")" ]; }
case "$command" in
  status) [ ! -e "$S/status-differs" ] && floor_fits || exit 5 ;;
  recover) [ "$(cat "$S/mode")" = canonical ] && : >"$S/shut-out" || exit 1 ;;
  stop)
    # The real one renews the time only when something still ran, or when there is none.
    if [ "$(cat "$S/note" 2>/dev/null)" != restore ] || grep -q 1 "$S"/replicas-* 2>/dev/null; then rm -f "$S/stopped-at"; fi
    echo restore >"$S/note"
    rm -f "$S/reopened" "$S"/replicas-*
    ;;
  prepare-reopen) [ -e "$S/note" ] || exit 1; touch "$S/reopened" ;;
  prepare-reactivation) : >"$S/floor" ;;
  start)
    if [ "$(cat "$S/note" 2>/dev/null)" = activate ] && [ "$(cat "$S/mode")" = legacy ]; then
      starts_services
      exit 0
    fi
    if [ -n "$old" ]; then
      [ "$(cat "$S/note" 2>/dev/null)" = restore ] || exit 2
      floor_fits || exit 5
      starts_services
      exit 0
    fi
    [ -e "$S/reopened" ] || exit 1
    if [ ! -e "$S/stopped-at" ] && [ ! -e "$S/does-not-wait" ]; then
      [ -e "$S/fails-otherwise" ] || note 'ERROR: it is too early. control-api may start later. Nothing was started.'
      exit 1
    fi
    asks yes 'Are the ways in closed?' || exit 1
    floor_fits || { note 'ERROR: nothing was started: with these services no administrator could sign in.'; exit 5; }
    echo 1 >"$S/replicas-gfsc-writer"
    asks yes 'Is step 6 done?' && asks yes 'Can you sign in?' || exit 1
    starts_services
    [ -e "$S/shows-no-hosts" ] ||
      note "  kubectl --context $context -n sandbox-recipes delete pod -l clerum.io/component=workflow-mcp-host"
    ;;
  activate)
    note 'Step 1 of 10: look at the installation.'
    if [ "$(cat "$S/mode")" = legacy ]; then
      [ -n "$dry" ] || starts_services
      note 'Step 3 of 10: close every way in.'
      [ -n "$dry" ] || { asks yes 'Closed?' && asks yes 'A backup?'; } || exit 1
      note 'Step 4 of 10: collect the evidence.'
      IFS= read -r typed
      [ "$typed" = "$(cat @WORK@/private/secrets/password)" ] || exit 1
      [ -z "$dry" ] || exit 0
      note 'Step 5 of 10: stop everything.'
      touch "$S/pod"
      moment stopping
      "$S/../bin/kubectl-that-runs" bash -c "echo activate >'$S/note'"
      note 'Step 6 of 10: try the switch.'
      asks @PROFILE@ 'To switch, type the name of the context.' && [ ! -e "$S/evidence-is-old" ] || why='The evidence is too old.'
      if [ "$(cat "$S/replicas-workflow-recipes" 2>/dev/null)" = 1 ] && [ ! -e "$S/evidence-is-old" ] &&
        [ ! -e "$S/does-not-look-again" ]; then
        why='control-plane/workflow-recipes has 1 replicas'
      fi
      if [ -n "$why" ]; then
        note "  $why"
        starts_services
        # The real one names the services here too.
        note 'deployment.apps/workflow-recipes scaled'
        exit 1
      fi
      note 'Step 7 of 10: the switch, and then step 8.'
      [ -e "$S/can-be-interrupted" ] || trap '' INT TERM
      moment switching
      "$S/../bin/kubectl-that-runs"
      echo canonical >"$S/mode"
      echo canonical >"$S/floor"
      echo switched >>"$S/calls"
      signals
    fi
    "$S/../bin/kubectl-that-runs" printf '[owner-command] Step 9 of 10: start the services again.\n' >&2
    starts_services
    note 'Step 10 of 10: compare.'
    ;;
esac
FAKE

# The install into an empty database. The first try waits until its pod is killed.
cat >"$TMP/migration" <<'FAKE'
#!/bin/bash
S=@STATE@
# Read before the call is written down, because the pod is killed as soon as that is there.
killed=no
[ ! -e "$S/killed" ] || killed=yes
echo "$CONTEXT $ALLOWED_CONTEXTS" | tr ' ' '\n' >>"$S/contexts"
echo "migration ${*#--overlay }" | sed 's#--overlay [^ ]*#--overlay#; s#@REPO@[^ ]*##' >>"$S/calls"
if [ "$killed" = no ]; then
  while :; do /bin/sleep 0.05; done
fi
echo canonical >"$S/mode"
echo canonical >"$S/floor"
FAKE

cat >"$TMP/bin/kubectl-that-runs" <<'FAKE'
#!/bin/bash
trap 'echo interrupted >>"@STATE@/kubectl-that-runs"; exit 130' INT
# Says only now that it runs, because before the trap a signal leaves no trace.
"$@"
for ((i = 0; i < 20; i++)); do /bin/sleep 0.05; done
FAKE

# Nothing here waits as long as it should. What a wait would have taken is added to the
# time, one byte for each second.
cat >"$TMP/bin/date" <<'FAKE'
#!/bin/bash
[ "$*" = +%s ] || exec /bin/date "$@"
echo $(($(/bin/date +%s) + $(wc -c <"@STATE@/slept")))
FAKE
# control-api checks one password in 7.5 seconds and five in a minute, whoever asks. The
# next one gets a 429. See docs/operations/password-admission.md.
cat >"$TMP/bin/check-password" <<'FAKE'
#!/bin/bash
S=@STATE@
now="$(date +%s)"
status=200
if [ "$1" = admin ] && grep -q ghcr.io "$S/control-api-image" && [ ! -e "$S/old-administrators-work" ]; then status=401; fi
if grep -qxF "$*" "$S/shut-out" && [ ! -e "$S/demotion-does-nothing" ]; then status=401; fi
if awk -v now="$now" '$1 > now - 7.5 { early = 1 } $1 > now - 60 { count++ } END { exit !(early || count >= 5) }' "$S/checks"; then
  status=429
else
  echo "$now" >>"$S/checks"
fi
echo "sign-in $*: $status" >>"$S/calls"
echo "$status"
FAKE
# It signs in once, somewhere in the middle.
cat >"$TMP/seed" <<'FAKE'
#!/bin/bash
echo "seed ${E2E_DEV_LOGIN_EMAIL_2%%-*}" >>"@STATE@/calls"
printf '%30s' '' >>"@STATE@/slept"
[ "$(check-password admin admin)" = 200 ]
FAKE

cat >"$TMP/bin/kubectl" <<'FAKE'
#!/bin/bash
S=@STATE@
printf '%s\n' "$*" >>"$S/kubectl"
case "$*" in
  *' config view -o json')
    jq -n --arg name @PROFILE@ --arg server "https://$(cat "$S/server")" '{contexts: [{$name, context: {cluster: $name}}],
      clusters: [{$name, cluster: {$server}}], "current-context": $name}'
    ;;
  *' get nodes -o json')
    jq -n '{items: [{metadata: {labels: {"minikube.k8s.io/name": "@PROFILE@"}},
      status: {addresses: [{type: "InternalIP", address: "192.0.2.10"}]}}]}'
    ;;
  *' get namespace kube-system '*) cat "$S/cluster-id" ;;
  *' get configmap unified-identity-cutover '*) cat "$S/marker" ;;
  *' get configmap control-api-release-floor '*) cat "$S/floor" ;;
  *' get configmap control-api-owner-command-state '*'{.data.command}') cat "$S/note" 2>/dev/null || true ;;
  *' get configmap control-api-owner-command-state '*) [ ! -e "$S/note" ] || echo configmap/note ;;
  *' get pod control-api-owner-command '*) [ ! -e "$S/pod" ] || echo pod/command ;;
  *' get deployment '*'{.spec.replicas}')
    name="$*"
    name="${name#* get deployment }"
    name="${name%% *}"
    if [ -e "$S/replicas-$name" ]; then cat "$S/replicas-$name"; elif [ -e "$S/note" ]; then echo 0; else echo 1; fi
    ;;
  *' get deployment external-rest-api -o json')
    jq -n --arg value http://localhost:4000 '{spec: {template: {spec: {containers: [{env: [
      {name: "EXTERNAL_REST_API_CORS_ORIGIN", $value}]}]}}}}'
    ;;
  *' -n gfs get secret '*) cat "$S/file-login" 2>/dev/null || printf ready ;;
  *' rollout status '*)
    name="$*"
    name="${name#* rollout status deployment/}"
    [ ! -e "$S/not-ready-${name%% *}" ]
    ;;
  *' -n sandbox-recipes delete pod -l clerum.io/component=workflow-mcp-host') echo delete_recipe_hosts >>"$S/calls" ;;
  *' scale --replicas=1 deployment/workflow-recipes') echo 1 >"$S/replicas-workflow-recipes" ;;
  *' patch configmap control-api-owner-command-state '*'"stoppedAt":null'*) rm -f "$S/stopped-at" ;;
  *' patch configmap control-api-owner-command-state '*) touch "$S/stopped-at" ;;
  *' exec -i deployment/control-postgres '*)
    [ "$(cat)" = 'SELECT mode FROM identity_authority' ] && cat "$S/mode"
    ;;
  *) echo "kubectl $*" >>"$S/unknown"; exit 1 ;;
esac
FAKE

cat >"$TMP/bin/minikube" <<'FAKE'
#!/bin/bash
case "$*" in
  'profile list -o json') echo '{"invalid": [], "valid": [{"Name": "shared"}, {"Name": "@PROFILE@"}]}' ;;
  *' ip') echo 192.0.2.10 ;;
  *) exit 1 ;;
esac
FAKE
cat >"$TMP/bin/docker" <<'FAKE'
#!/bin/bash
case "$*" in
  'context inspect'*) echo unix:///var/run/docker.sock ;;
  info*) echo 17179869184 ;;
  ps*) echo @PROFILE@ ;;
  *) exit 1 ;;
esac
FAKE
printf '#!/bin/bash\nprintf "sha256:%%064d\\n" 1\n' >"$TMP/bin/crane"
for program in make helm ruby node curl; do printf '#!/bin/bash\nexit 0\n' >"$TMP/bin/$program"; done
for program in "$TMP"/bin/* "$TMP/owner" "$TMP/migration" "$TMP/seed"; do
  sed -e "s#@STATE@#$S#g" -e "s#@REPO@#$REPO#g" -e "s#@WORK@#$WORK#g" -e "s#@PROFILE@#$PROFILE#g" "$program" >"$TMP/program"
  cat "$TMP/program" >"$program"
  chmod +x "$program"
done

# Everything that asks the installation or uses it. Each one says yes and writes down
# that it was called, unless its name is in the file `no`.
cat >"$REPO/scripts/e2e/with-stand-ins.sh" <<'WRAPPER'
#!/bin/bash
source "$(dirname "$0")/unified-identity-cutover.sh"
S="$(dirname "$REPO_ROOT")/state"
stand_in() {
  echo "$*" >>"$S/calls"
  ! grep -qxF -- "$1" "$S/no"
}
for name in make_second_administrator install_workflow check_file_system \
  member_runs_workflow administrator_reads_output start_run run_is run_has_succeeded \
  no_old_administrator install_new_release new_release_runs say_new_image_ids accounts_are_unchanged is_signed_in \
  is_signed_out old_file_is_there send_classification send_decision only_the_attestation_is_missing \
  write_attestation no_registry_to_disconnect restart_every_pod ready_workloads \
  workloads_are_ready_again is_refused replace_volume run_new_migration set_logins \
  give_file_logins_back member_reads \
  file_is_not_there start_after_restore setup_is_offered first_setup second_setup_is_refused receipt_is_recorded \
  setup_is_pending verify_backup; do
  eval "$name() { stand_in $name \"\$@\"; }"
done
make_installation() {
  stand_in make_installation || return 1
  make_credentials
  for name in admin member second-admin; do
    echo "fixture-session-$name" >"$SECRETS/$name-session"
    echo "$name@rehearsal.invalid" >"$SECRETS/$name-email"
  done
  remember cluster_id "$(cat "$S/cluster-id")"
  printf '%s' "$RUN_ID" >"$S/marker"
  CLUSTER_EXISTS=yes
}
remember_accounts() { :; }
services_and_floor() { cat "$S/floor"; }
write_file_in_new_folder() { FILE_ID="file-$RANDOM"; stand_in write_file_in_new_folder; }
check_file_system() { FILE_ID=file-1; stand_in check_file_system; }
take_backup() {
  [ "${BACKUP##*/}" != before-switch ] || command sleep 1.1
  stand_in "take_backup ${BACKUP##*/}" && mkdir "$BACKUP"
}
load_backup() {
  stand_in "load_backup ${BACKUP##*/}" || return 1
  if [ "${BACKUP##*/}" = before-switch ]; then echo legacy; else echo canonical; fi >"$S/mode"
}
empty_installation() { rm -f "$S/killed" && stand_in empty_installation; }
start_control_api_by_hand() { stand_in start_control_api_by_hand && echo 1 >"$S/replicas-control-api"; }
administration_is_closed() {
  stand_in administration_is_closed && [ "$(cat "$S/floor")" != "$(sed 's/legacy//' "$S/mode")" ]
}
# There is no pod before the script has begun.
kill_migration_pod() {
  grep -q '^migration ' "$S/calls" || return 1
  stand_in kill_migration_pod && touch "$S/killed"
}
change_person() {
  stand_in change_person "$@" || return 1
  case "$1" in
    demote) echo "admin $2" ;;
    retire) echo "member $2" ;;
  esac >>"$S/shut-out"
}
open_door() { DOOR_PORT=4000; stand_in open_door; }
find_person() { PERSON='{"isAdministrator": true}'; }
run_control_api_of() { stand_in run_control_api_of "$1" && echo "$1" >"$S/control-api-image"; }

# The sign-ins themselves are real, down to the request.
ready_pod() { echo pod; }
name_in() { jq -r .email | sed -e 's/@.*//' -e 's/-[0-9a-f]*$//'; }
admin_login() { # <names of the variables with the username, the address and the password>
  ADMIN_LOGIN_PROBLEM='refused' ADMIN_LOGIN_SESSION=fixture-session ADMIN_LOGIN_STATUS=000
  control_api_is_there || return 1
  ADMIN_LOGIN_STATUS="$(check-password admin "${!1}")"
  [ "$ADMIN_LOGIN_STATUS" = 200 ]
}
# "slow-start" has one line for every request that control-api does not answer yet.
control_api_is_there() {
  [ -s "$S/slow-start" ] || return 0
  sed 1d "$S/slow-start" >"$S/slow-start.new" && mv "$S/slow-start.new" "$S/slow-start"
  return 1
}
ask() {
  ANSWER="$PRIVATE/answer.json"
  if [ "$1 $2 $3 $4 $5" = 'control-api nobody GET /api/v1/admin/users 401 403' ]; then
    control_api_is_there
    return
  fi
  [ "$1 $2 $3 $4" = 'external-rest-api nobody POST /api/v1/auth/password-login' ] || { echo "ask $*" >>"$S/unknown"; return 1; }
  jq -nc --argjson status "$(check-password member "$(name_in <<<"$6")")" '{$status, text: "{\"token\": \"fixture-session\"}"}' >"$ANSWER"
  jq -e '.status == 200' "$ANSWER" >/dev/null
}
run_browser() { # <what> <browser>
  local kind=member
  [ "$1" != installed ] || return 0
  [ "$1" != control-ui ] || kind=admin
  [ "$(check-password "$kind" "$(name_in)")" = 200 ]
}
# Asked before every change. The cases about other clusters use the real one.
[ -e "$S/real-owner-check" ] || require_own_cluster() { :; }
sleep() {
  case "$1" in *.*) ;; *) printf "%${1}s" '' >>"$S/slept" ;; esac
  # One second is the time between two signals to a command that has to end.
  if [ "$1" = 1 ]; then command sleep 0.3; else command sleep 0.05; fi
}
# Nothing here takes long, so a wait that does not end is a failure soon.
limit() { # <function> <seconds>
  eval "$(declare -f "$1" | sed "1s/$1/unlimited_$1/")"
  eval "$1() { shift; unlimited_$1 $2 \"\$@\"; }"
}
limit wait_for 3
limit while_apart_runs 20
[ ! -f "$S/hook" ] || source "$S/hook"
[ "${1:-}" = only-define ] || main "$@"
WRAPPER

git init -q "$REPO"
git_repo add -A
git_repo commit -q -m old
git_repo tag v0.13.0
git_repo tag v0.14.0
cp "$TMP/owner" "$REPO/deploy/scripts/run-control-api-owner-command.sh"
cp "$TMP/migration" "$REPO/deploy/scripts/run-control-api-db-migration.sh"
cp "$TMP/seed" "$REPO/scripts/e2e/seed-e2e-data.sh"
git_repo add -A
git_repo commit -q -m new
git_repo update-ref refs/remotes/origin/dev HEAD~1

# ── Running it ──────────────────────────────────────────────────────────────

fresh_state() {
  rm -rf -- "${S:?}" "${WORK:?}"
  mkdir -p "$S"
  : >"$S/no"
  : >"$S/calls"
  : >"$S/kubectl"
  : >"$S/contexts"
  : >"$S/floor"
  : >"$S/slept"
  : >"$S/checks"
  : >"$S/shut-out"
  : >"$S/control-api-image"
  echo legacy >"$S/mode"
  printf '%s:55000' "$LOOPBACK" >"$S/server"
  printf c0000000-0000-4000-8000-000000000001 >"$S/cluster-id"
}
rehearse() {
  STATUS=0
  # The caller has a cluster and passwords of their own, and variables with the names of
  # those in the script. Nothing may use them.
  env PATH="$TMP/bin:$PATH" KUBECONFIG="$TMP/callers-kubeconfig" CONTEXT=callers-cluster \
    PROFILE=callers KEEP=callers MARKER=callers TITLE=callers WORKFLOW=callers FINISHED=yes \
    ADMIN_PASSWORD=fixture-callers-own "$BASH" "$REPO/scripts/e2e/with-stand-ins.sh" "$@" \
    >"$TMP/out" 2>"$TMP/err" </dev/null || STATUS=$?
}
run() { rehearse run --profile "$PROFILE" --work-dir "$WORK" --min-free-disk-gib 0 --keep "$@"; }
# For the cases about one step: a work directory in which the steps before it are done.
after_step() { # <step> [<legacy|canonical>]
  local step
  fresh_state
  mkdir -p "$WORK/private/secrets" "$WORK/tmp"
  : >"$LOG"
  : >"$WORK/not-covered"
  touch "$WORK/kubeconfig"
  printf 'fixture-password-of-the-run' >"$WORK/private/secrets/password"
  for name in admin member second-admin; do
    echo "fixture-session-$name" >"$WORK/private/secrets/$name-session"
    echo "$name@rehearsal.invalid" >"$WORK/private/secrets/$name-email"
  done
  {
    printf 'run_id=0123456789abcdef\nprofile=%s\ncluster_id=%s\nfile=file-1\n' "$PROFILE" "$(cat "$S/cluster-id")"
    printf 'head=%s\nold_release=v0.14.0\nold_commit=%s\n' "$(git_repo rev-parse HEAD)" "$(git_repo rev-parse HEAD~1)"
    for ((step = 1; step <= $1; step++)); do echo "step_$step=done"; done
  } >"$WORK/state"
  printf 0123456789abcdef >"$S/marker"
  echo "${2:-legacy}" >"$S/mode"
  [ "${2:-legacy}" = legacy ] || echo canonical >"$S/floor"
}
expect_status() { [ "$STATUS" = "$1" ] || fail "$2: exit code $STATUS instead of $1"; }
expect_text() { grep -qF -- "$2" "$1" || fail "$3: \"$2\" is missing"; }
expect_no_text() { ! grep -qF -- "$2" "$1" || fail "$3: \"$2\" is there"; }
no_program_is_left() { ! pgrep -f "$TMP/(repo|bin)" >/dev/null || fail "$1: a program of the run still runs"; }

# ── The whole run ───────────────────────────────────────────────────────────

fresh_state
run
expect_status 0 'the whole run'
expect_text "$LOG" 'RESULT: every check of the 9 steps passed.' 'the whole run'
expect_no_text "$LOG" FAILED 'the whole run'
[ "$(grep -c '^Step [1-9] of 9: [A-Z]' "$LOG")" = 9 ] || fail 'the whole run: not every step is in the log'
[ ! -e "$S/unknown" ] || fail "the whole run: $(head -n 1 "$S/unknown")"
no_program_is_left 'the whole run'

# What changes the accounts, the database or the services, in its order.
cat >"$TMP/expected" <<'ORDER'
make_installation
install_new_release
take_backup before-rehearsal
owner activate --dry-run
owner activate --dry-run: 0
owner activate
take_backup before-switch
verify_backup
switched
owner activate: 0
owner status: 0
change_person demote second-admin
sign-in admin second-admin: 401
run_has_succeeded admin
change_person retire leaver
sign-in member leaver: 401
run_new_migration
restart_every_pod
no_old_administrator
sign-in admin second-admin: 401
owner recover: 0
sign-in admin second-admin: 200
is_refused migration release_below_floor with_old_image_record offer_migration_script
is_refused deploy-all release_below_floor with_old_image_record offer_deploy_all
run_control_api_of OLD
sign-in admin admin: 401
run_control_api_of NEW
no_old_administrator
owner stop: 0
owner start --old-database: 0
owner stop: 0
replace_volume
load_backup before-switch
run_new_migration
start_control_api_by_hand
administration_is_closed
owner stop: 0
owner prepare-reopen: 0
owner start: 1
owner start: 5
owner prepare-reactivation: 0
set_logins
give_file_logins_back
owner start: 0
delete_recipe_hosts
owner activate: 130
owner start: 0
owner activate: 130
owner activate: 1
switched
owner activate: 130
owner activate: 0
owner status: 0
take_backup after-switch
owner stop: 0
replace_volume
load_backup after-switch
run_new_migration
owner prepare-reopen: 0
owner start: 1
set_logins
give_file_logins_back
owner start: 0
delete_recipe_hosts
empty_installation
migration --overlay --fresh-install rehearsal-RUN
kill_migration_pod
migration --overlay --fresh-install rehearsal-RUN
start_after_restore
first_setup
owner status: 0
ORDER
# The start of a command is of interest only where something happens inside of it.
awk 'NR == FNR { wanted[$0]; next }
  { sub(/rehearsal-[0-9a-f]+$/, "rehearsal-RUN") }
  { sub(/of ghcr.io.*$/, "of OLD"); sub(/of clerum.*$/, "of NEW") }
  $0 == "run_control_api_of NEW" && ++returned == 1 { next }
  $0 == "owner activate" && ++started > 1 { next }
  $0 == "verify_backup" && ++verified != 2 { next }
  $0 == "sign-in admin second-admin: 200" && recovered-- != 1 { next }
  $0 == "owner recover: 0" { recovered = 1 }
  $0 in wanted' "$TMP/expected" "$S/calls" >"$TMP/order"
diff "$TMP/expected" "$TMP/order" >"$TMP/err" || fail 'the whole run: something is done in another order'
pass 'the whole run does everything in the order of the guides'

[ "$(grep -c 'interrupted' "$S/kubectl-that-runs")" = 3 ] ||
  fail 'Ctrl-C did not reach the program that the switch had started, or it reached the one that writes the switch'
# Nobody can work from the moment that the ways in are closed until the first sign-in, so
# all the parts are in that time, also the backup.
times_fit() {
  sed -n 's/^  TIME  .*: \([0-9]*\) s$/\1/p' "$LOG" >"$TMP/times"
  [ "$(wc -l <"$TMP/times" | tr -d ' ')" = 8 ] || fail 'the times of the switch are not in the log'
  awk 'NR == 1 { backup = $1 } NR < 8 { sum += $1 } NR == 8 { whole = $1 } END { exit !(backup >= 1 && sum <= whole) }' \
    "$TMP/times"
}
times_fit || fail 'the time without service leaves out the backup or the first sign-in'
expect_text "$LOG" 'step 3, the backup and its check: ' 'the times'
expect_text "$LOG" 'without service, from step 3 to the first good sign-in: ' 'the times'
for text in 'a connection to a real plugin registry' 'an image registry that wants a sign-in' 'the wait of 65 minutes' \
  'the rights that were taken away after the backup' 'the schedules of recipes that are gone' \
  'the window of the Desktop app' 'a real identity provider' 'hosted for a customer' \
  'closing the ways in from outside' 'an install into a cluster that never had one'; do
  [ "$(grep -cF -- "$text" "$LOG")" -ge 2 ] || fail "the log does not name at its end what was not checked: $text"
done
pass 'Ctrl-C is the one of a terminal, times are measured, and the log names what was not checked'

# The line of a step can come right after the times were noted. Here step 3 always does, and
# the backup, which begins with it, still counts.
after_step 3 legacy
cat >"$S/hook" <<'HOOK'
eval "$(declare -f note_step_times | sed '1s/note_step_times/note_times/')"
note_step_times() {
  note_times
  for ((tries = 0; tries < 100; tries++)); do ! grep -q 'Step 3 of' "$APART_LOG" || return 0; command sleep 0.05; done
}
step_5() { :; }; step_6() { :; }; step_7() { :; }; step_8() { :; }; step_9() { :; }
HOOK
run --from 4
expect_status 0 'a step that begins right after a look'
times_fit || fail 'a step that begins right after a look: the time without service leaves out the backup'
# A sign-in that fails costs a pause before the next one, and that is not of the switch. So
# the first one comes when control-api answers, and a pause that is still there is named.
for lines in 2 '2 and a refused sign-in'; do
  after_step 3 legacy
  cat >"$S/hook" <<'HOOK'
eval "$(declare -f switch | sed '1s/switch/make_the_switch/')"
switch() { make_the_switch && printf 'no\nno\n' >"$S/slow-start"; }
step_5() { :; }; step_6() { :; }; step_7() { :; }; step_8() { :; }; step_9() { :; }
HOOK
  [ "$lines" = 2 ] || cat >>"$S/hook" <<'HOOK'
eval "$(declare -f control_api_answers | sed '1s/control_api_answers/it_answers/')"
control_api_answers() { it_answers && echo no >"$S/slow-start"; }
HOOK
  run --from 4
  expect_status 0 "a slow start, $lines"
  if [ "$lines" = 2 ]; then
    expect_no_text "$LOG" 'the pause of this rehearsal' "a slow start, $lines"
  else
    grep -qE 'Up to ([1-9]|1[0-3]) s of the last two are the pause of this rehearsal' "$LOG" ||
      fail "a slow start, $lines: the log does not name the pause in the time without service"
  fi
done
pass 'the time without service has the whole backup in it, and names a pause of the rehearsal'

for secret in "$WORK"/private/secrets/*; do
  for file in "$LOG" "$TMP/out" "$S/calls" "$S/kubectl"; do
    ! grep -qFf "$secret" "$file" || fail "${secret##*/} is in ${file##*/}"
  done
done
expect_no_text "$LOG" "$TMP" 'a path of this computer in the log'
expect_no_text "$LOG" '@rehearsal' 'an address in the log'
! grep -v -- "^--kubeconfig=$WORK/kubeconfig " "$S/kubectl" >"$TMP/err" || fail 'kubectl ran without the kubeconfig of the run'
! grep -v -e " --context=$PROFILE " -e ' config view ' "$S/kubectl" >"$TMP/err" || fail 'kubectl ran without the context of the run'
[ "$(sort -u "$S/contexts")" = "$PROFILE" ] || fail 'a script got another context'
[ ! -e "$TMP/callers-kubeconfig" ] || fail 'the kubeconfig of the caller was written'
pass 'no password, session, address or path gets into the log, and every command names the cluster of the run'

# ── Another cluster ─────────────────────────────────────────────────────────

for name in minikube clerum-dev; do
  fresh_state
  rehearse run --profile "$name" --work-dir "$WORK"
  expect_status 2 "the profile $name"
  [ ! -e "$WORK" ] && [ ! -s "$S/kubectl" ] || fail "the profile $name: something was done"
done
not_ours() { # <what>
  run --from 4
  expect_status 1 "$1"
  expect_text "$TMP/out" 'Nothing more was done.' "$1"
  [ ! -s "$S/calls" ] || fail "$1: something was done"
}
after_step 3
touch "$S/real-owner-check"
echo another-run >"$S/marker"
not_ours 'a cluster of another run'
after_step 3
touch "$S/real-owner-check"
echo c0000000-0000-4000-8000-000000000002 >"$S/cluster-id"
not_ours 'another cluster under the same name'
after_step 3
touch "$S/real-owner-check"
echo cluster.example.invalid:443 >"$S/server"
not_ours 'an API server on another computer'
# It is replaced while the switch asks for the backup. The rest must not go on.
after_step 3
touch "$S/real-owner-check"
echo 'verify_backup() { echo another-run >"$S/marker"; stand_in verify_backup; }' >"$S/hook"
run --from 4
expect_status 1 'a cluster that is replaced during the switch'
expect_no_text "$S/calls" switched 'a cluster that is replaced during the switch'
no_program_is_left 'a cluster that is replaced during the switch'
pass 'another cluster is never touched, also when it takes the place of the right one'

# ── Checks that fail ────────────────────────────────────────────────────────

fails() { # <step> <accounts before it> <what does not work> <text of the check>
  after_step "$(($1 - 1))" "$2"
  case "$3" in +*) touch "$S/${3#+}" ;; *) echo "$3" >"$S/no" ;; esac
  run --from "$1"
  expect_status 1 "$3 in step $1"
  expect_text "$LOG" "FAILED       $4" "$3 in step $1"
  expect_text "$LOG" "STOPPED in step $1 of 9" "$3 in step $1"
  expect_no_text "$LOG" RESULT "$3 in step $1"
  no_program_is_left "$3 in step $1"
}
fails 3 legacy send_decision 'the administrators are looked at'
fails 4 legacy verify_backup 'the switch goes through'
[ "$(cat "$S/mode")" = legacy ] || fail 'the switch was made without a verified backup'
expect_no_text "$S/calls" 'owner activate: 0' 'a switch without a verified backup'
fails 4 legacy +not-ready-workflow-recipes 'all services run again'
fails 4 legacy +not-ready-trace-maintenance-worker 'all services run again'
fails 4 legacy +status-differs 'the command that only looks finds everything in order'
fails 5 canonical +demotion-does-nothing 'they lose the access to the administration'
fails 5 canonical is_refused 'the migration script refuses the old release'
fails 5 canonical +old-administrators-work 'it lets no old administrator in'
fails 6 canonical administration_is_closed 'it lets no administrator in'
fails 6 canonical +does-not-wait 'the services do not start while access from before the restore'
fails 6 canonical +fails-otherwise 'the services do not start while access from before the restore'
fails 6 canonical give_file_logins_back 'the services start again'
fails 7 legacy +does-not-look-again 'the same command goes on, and refuses to switch'
fails 7 legacy +evidence-is-old 'the same command goes on, and refuses to switch'
fails 7 legacy +can-be-interrupted 'a Ctrl-C while the switch is written does not count'
fails 8 canonical file_is_not_there 'the file from after the backup is not there'
fails 8 canonical +shows-no-hosts 'the pods of recipes that have lost their access are deleted'
fails 9 canonical second_setup_is_refused 'nobody can do the setup a second time'
pass 'a check that fails ends the run, and what was started ends with it'

# The same command goes on from the step that has stopped, and does not repeat the others.
: >"$S/no"
run --from 9
expect_status 0 'going on from step 9'
expect_no_text "$S/calls" 'owner activate' 'going on from step 9'
after_step 4 canonical
run --from 6
expect_status 1 'a step whose steps before are not done'
[ ! -s "$S/calls" ] || fail 'a step whose steps before are not done: something was done'
after_step 3 canonical
run --from 4
expect_status 0 'step 4 again after the switch was made'
expect_no_text "$S/calls" 'take_backup before-switch' 'step 4 again after the switch was made'
[ "$(grep -cx switched "$S/calls")" = 1 ] || fail 'step 4 again after the switch was made: not only step 7 has switched'
expect_text "$LOG" 'So no time is measured.' 'step 4 again after the switch was made'
# A switch that was stopped before it was written has left services stopped.
for step in 3 4 7; do
  after_step $((step - 1)) legacy
  echo activate >"$S/note"
  # What the step does next ends the case.
  printf '%s\n' 'take_backup before-rehearsal' 'take_backup before-switch' send_classification >"$S/no"
  run --from "$step"
  expect_status 1 "step $step again after a switch that was not made"
  [ ! -e "$S/note" ] || fail "step $step again after a switch that was not made: services are still stopped"
  expect_text "$LOG" 'PASSED       all services run again' "step $step again after a switch that was not made"
  expect_text "$LOG" 'a switch that was not made has left services stopped' "step $step again after a switch that was not made"
  [ "$(sed -n '/^owner /{p;q;}' "$S/calls")" = 'owner start' ] ||
    fail "step $step again after a switch that was not made: the services were not started first"
done
# After a restore only that restore can be finished, and the state of the steps stays.
for step in 3 7; do
  after_step 7 legacy
  echo restore >"$S/note"
  cp "$WORK/state" "$TMP/state-before"
  run --from "$step"
  expect_status 1 "step $step again after a restore that was not finished"
  expect_text "$TMP/out" 'a restore is not finished' "step $step again after a restore that was not finished"
  expect_text "$TMP/out" '--from 8' "step $step again after a restore that was not finished"
  [ ! -s "$S/calls" ] || fail "step $step again after a restore that was not finished: something was done"
  cmp -s "$WORK/state" "$TMP/state-before" || fail "step $step again after a restore that was not finished: a step counts as open"
done
# The restore was stopped after the release floor said the old accounts again.
after_step 5 legacy
echo restore >"$S/note"
touch "$S/stopped-at"
run --from 6
expect_status 0 'step 6 again after the release floor was changed'
expect_text "$LOG" 'the release floor says the old accounts already' 'step 6 again after the release floor was changed'
expect_no_text "$S/calls" start_control_api_by_hand 'step 6 again after the release floor was changed'
expect_no_text "$S/calls" --old-database 'step 6 again after the release floor was changed'
expect_text "$S/calls" 'load_backup before-switch' 'step 6 again after the release floor was changed'
# Nothing runs any more when a restore is repeated, and then the stop keeps its time. That
# is from the first try, or set back, and the wait would be over.
after_step 7 canonical
echo restore >"$S/note"
touch "$S/stopped-at"
printf 'lost_file=file-2\nkept_file=file-1\n' >>"$WORK/state"
run --from 8
expect_status 0 'step 8 again after a restore that was not finished'
expect_text "$LOG" 'goes on with the backup of the first try' 'step 8 again after a restore that was not finished'
# The script that gives the file system its logins was stopped in the middle.
for step in 6 8; do
  after_step $((step - 1)) canonical
  echo rollout-running >"$S/file-login"
  run --from "$step"
  expect_status 1 "step $step without the logins of the file system"
  expect_text "$TMP/out" 'the Secrets of the file system do not say that its logins are ready' "step $step without the logins of the file system"
  expect_text "$TMP/err" 'stage-reader is completed' "step $step without the logins of the file system"
  [ ! -s "$S/calls" ] || fail "step $step without the logins of the file system: something was done"
done
after_step 8 canonical
echo 'run_browser() { return 1; }' >"$S/hook"
run --from 9
expect_status 1 'going on without the browser'
expect_text "$TMP/out" 'Playwright with Chromium is not installed' 'going on without the browser'
[ ! -s "$S/calls" ] || fail 'going on without the browser: something was done'
# A repair of the rehearsal itself does not cost the steps before it.
after_step 8 canonical
before="$(git_repo rev-parse HEAD)"
echo '# repaired' >>"$REPO/scripts/e2e/seed-e2e-data.sh"
git_repo commit -q -a -m repaired
run --from 9
expect_status 0 'going on with a repaired rehearsal'
expect_text "$LOG" "$(git_repo rev-parse HEAD)" 'going on with a repaired rehearsal'
expect_text "$LOG" "$before" 'going on with a repaired rehearsal'
echo '# changed' >>"$REPO/deploy/scripts/run-control-api-db-migration.sh"
git_repo commit -q -a -m changed
after_step 8 canonical
sed "s/^head=.*/head=$before/" "$WORK/state" >"$TMP/state-before"
cat "$TMP/state-before" >"$WORK/state"
run --from 9
expect_status 1 'going on with another product'
expect_text "$TMP/out" 'ran with another commit' 'going on with another product'
[ ! -s "$S/calls" ] || fail 'going on with another product: something was done'
git_repo reset -q --hard "$before"
pass 'a run goes on from the step that stopped, also with a repaired rehearsal'

# ── What a check takes for a yes ────────────────────────────────────────────

# Real checks with answers that are made up. The right answer is a yes, and one that only
# looks like it is not.
cat >"$TMP/answers.sh" <<'CASES'
source "$REPO/scripts/e2e/unified-identity-cutover.sh"
set +e
PRIVATE="$1" SECRETS="$1"
for name in password admin-email; do echo x >"$1/$name"; done
after_a_pause() { "$@"; }
sleep() { :; }
# "answers" has lines like "GET 200 {...}", and "rows" what the database says.
ask() {
  local status
  ANSWER="$PRIVATE/answer.json"
  status="$(sed -n "s/^$3 \([0-9]*\) .*/\1/p" "$PRIVATE/answers")"
  [ -n "$status" ] || return 1
  jq -nc --arg text "$(sed -n "s/^$3 [0-9]* //p" "$PRIVATE/answers")" --argjson status "$status" '{$status, $text}' >"$ANSWER"
  case " $5 " in *" $status "*) ;; *) return 1 ;; esac
}
sql() { cat "$PRIVATE/rows"; }
CLOSED='GET 200 {"identityMode":"unavailable"}'
is() { # <yes|no> <what the case is> <question>
  local answer=no
  ! $3 >/dev/null 2>&1 || answer=yes
  [ "$answer" = "$1" ] || echo "$2: $answer"
}
printf '%s\nPOST 503 {"error":"authority_unverifiable"}\n' "$CLOSED" >"$1/answers"
is yes 'administration is closed' administration_is_closed
printf '%s\n' "$CLOSED" >"$1/answers"
is no 'a sign-in without an answer, while administration is closed' administration_is_closed
printf '%s\nPOST 503 {"error":"upstream"}\n' "$CLOSED" >"$1/answers"
is no 'a sign-in with another failure, while administration is closed' administration_is_closed
printf '%s\nPOST 200 {}\n' "$CLOSED" >"$1/answers"
is no 'a sign-in that works, while administration is closed' administration_is_closed
echo 'GET 404 {}' >"$1/answers"
echo 0 >"$1/rows"
is yes 'a file that is gone' 'file_is_not_there file-1'
echo 'GET 403 {}' >"$1/answers"
echo 1 >"$1/rows"
is no 'a file that is there and refused' 'file_is_not_there file-1'
CASES
mkdir "$TMP/answered"
wrong="$(REPO="$REPO" "$BASH" "$TMP/answers.sh" "$TMP/answered" </dev/null 2>"$TMP/err")" || fail 'the answers could not be asked'
[ -z "$wrong" ] || fail "a check takes the wrong answer: $wrong"
# What the rehearsal looks for in the output of the owner command is what that says.
owner_text() { # <variable of the rehearsal>
  (source "$REPO/scripts/e2e/unified-identity-cutover.sh" && printf '%s' "${!1}")
}
for name in LAST_QUESTION TOO_EARLY NO_ADMINISTRATOR; do
  text="$(owner_text "$name")" && [ -n "$text" ] || fail "the rehearsal has no $name"
  grep -qF -- "$text" "$ROOT"/deploy/scripts/lib/control-api-owner-*.sh "$ROOT/deploy/scripts/run-control-api-owner-command.sh" ||
    fail "the owner command does not say $name any more: $text"
done
(
  source "$ROOT/deploy/scripts/lib/control-api-owner-services.sh"
  services_counts() { printf 'control-plane/control-api=0\ncontrol-plane/workflow-recipes=1\n'; }
  services_running() { :; }
  services_came_back any
) >"$TMP/came-back" || fail 'the owner command cannot say what came back'
grep -qE -- "$(owner_text RECIPES_CAME_BACK)" "$TMP/came-back" ||
  fail 'the owner command names a service that came back in other words'
# It puts the namespace of the recipes into the advice after a long stop. That is a setting
# of workflow-recipes, and this is its value in the cluster of the rehearsal.
(
  source "$ROOT/deploy/scripts/lib/control-api-owner-pod.sh"
  source "$ROOT/deploy/scripts/lib/control-api-owner-services.sh"
  source "$ROOT/deploy/scripts/lib/control-api-owner-switch.sh"
  CONTEXT=any
  note() { printf '%s\n' "$*"; }
  services_stopped_long() { :; }
  services_runs_place() { echo sandbox-recipes; }
  tell_long_stop
) >"$TMP/long-stop" || fail 'the owner command cannot say what to do after a long stop'
grep -qF -- "$(owner_text DELETE_RECIPE_HOSTS)" "$TMP/long-stop" ||
  fail 'the owner command says in other words how the pods of recipes are deleted'
pass 'a check says yes to its own reason only, and knows the words of the owner command'

# The member starts the workflow and gets a run. When the recipe wants an approval, the
# answer is the approval instead, and what the recipe does not say comes from the CRD.
(
  source "$REPO/scripts/e2e/unified-identity-cutover.sh"
  SECRETS="$TMP"
  kc() { cat >"$TMP/recipe.yaml"; }
  sql() { echo 11111111-1111-4111-8111-111111111111; }
  ask() { :; }
  echo member@rehearsal.invalid >"$TMP/member-email"
  install_workflow
) >/dev/null || fail 'the recipe of the rehearsal could not be written'
ruby -ryaml -e '
  crd, recipe = ARGV.map { |file| YAML.safe_load(File.read(file), aliases: true) }
  schemas = crd["spec"]["versions"].map { |one| one.dig("schema", "openAPIV3Schema", "properties", "spec") }
  trigger = schemas.map { |one| one.dig("properties", "triggers", "properties", "onDemand", "properties", "requiresApproval") }.first
  abort "the CRD does not say whether a start needs an approval" unless trigger
  abort "a start needs an approval" if recipe["spec"]["triggers"]["onDemand"].fetch("requiresApproval", trigger["default"])
' "$ROOT/charts/clerum-crds/crds/workflowrecipe.yaml" "$TMP/recipe.yaml" ||
  fail 'the member would get no run from the recipe of the rehearsal'
pass 'the workflow of the rehearsal starts without an approval'

# ── Stopping the rehearsal ──────────────────────────────────────────────────

# The signal comes from the stand-in, so that it comes at a certain time.
for moment in stopping switching; do
  after_step 3
  echo "$moment" >"$S/stop-at"
  run --from 4
  expect_status 143 "stopped while $moment"
  expect_text "$LOG" 'STOPPED in step 4 of 9' "stopped while $moment"
  no_program_is_left "stopped while $moment"
  [ ! -e "$S/pod" ] || fail "stopped while $moment: the pod of the switch is still there"
  [ ! -e "$WORK/running" ] || fail "stopped while $moment: the lock is still there"
  if [ "$moment" = stopping ]; then
    [ "$(cat "$S/mode")" = legacy ] || fail 'stopped while the services stop: the switch was made'
  else
    # It cannot be taken back in the middle, so it has to be there as a whole.
    [ "$(cat "$S/mode") $(cat "$S/floor")" = 'canonical canonical' ] || fail 'half of a switch was left'
  fi
done
pass 'a rehearsal that is stopped ends the switch where it may be ended, and leaves nothing running'

# ── No answer is no yes ─────────────────────────────────────────────────────

# The real functions, and a cluster that does not answer.
cat >"$TMP/no-answer.sh" <<'CASES'
source "$REPO/scripts/e2e/unified-identity-cutover.sh"
set +e
PRIVATE="$1" SECRETS="$1" PROFILE=clerum-rehearsal-0123abcd OWN_KUBECONFIG="$1/kubeconfig" RUN_ID=0123456789abcdef
STATE="$1/state" LAST_OUTPUT="$1/none" WORKFLOW_RUN=run-1
for name in password admin-email admin-session second-admin-email second-admin-session member-email member-session; do echo x >"$1/$name"; done
echo 'file=file-1' >"$STATE"
echo Deployment >"$1/ready-before"
require_own_cluster() { :; }
sleep() { :; }
while read -r question; do
  ! $question >/dev/null 2>&1 || echo "$question"
done <<'QUESTIONS'
installation_has legacy
installation_has canonical
floor_says legacy
floor_says canonical
database_says legacy
nothing_is_switched
is_switched
command_left_nothing
services_are_noted
restore_is_noted
file_logins_are_ready
services_run
replicas_are control-plane control-api 0
nothing_was_started
ready_workloads
workloads_are_ready_again
services_and_floor
is_signed_in admin
control_api_answers
is_signed_out admin
is_signed_out member
cannot_sign_in member member
cannot_administrate second-admin
old_file_is_there
file_is_not_there file-1
run_has_succeeded member
member_runs_workflow
find_person second-admin
change_person demote second-admin
second_administrates
only_the_attestation_is_missing
no_registry_to_disconnect
write_attestation
settle_administrators
browser_signs_in control-ui chromium
browser_signs_in profile-ui chromium
restart_every_pod
administration_is_closed
start_is_refused 1 early
start_control_api_by_hand
run_control_api_of clerum/control-api:test
no_old_administrator
old_administrators_stay_out
second_can_administrate
stopped_services_wait
administrator_reads_output
start_run member
start_run_and_demote second-admin
set_logins
empty_installation
setup_is_pending
setup_is_offered
second_setup_is_refused
receipt_is_recorded
QUESTIONS
CASES
mkdir "$TMP/unanswered" "$TMP/unanswered-bin"
for program in kubectl node minikube; do printf '#!/bin/bash\necho no answer >&2\nexit 1\n' >"$TMP/unanswered-bin/$program"; done
chmod +x "$TMP"/unanswered-bin/*
yes="$(env PATH="$TMP/unanswered-bin:$PATH" REPO="$REPO" "$BASH" "$TMP/no-answer.sh" "$TMP/unanswered" </dev/null 2>"$TMP/err")" ||
  fail 'the questions could not be asked'
[ -z "$yes" ] || fail "without an answer of the cluster this counts as a yes: $yes"
pass 'a cluster that does not answer is never taken for a yes'
