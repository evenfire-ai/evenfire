#!/usr/bin/env bash
# Rehearses the switch to unified accounts on a local cluster of its own.
# See --help.
#
# The arguments, the cluster and whose it is, the private folder, the log for a pull
# request, --from and "delete" are those of the rehearsal of the identity migration.
# This file sources it, and replaces its texts and its steps.
set -euo pipefail

# shellcheck source=scripts/e2e/identity-migration-rehearsal.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/identity-migration-rehearsal.sh"

STEP_COUNT=9
MARKER=unified-identity-cutover
TITLE='Rehearsal of the switch to unified accounts on a local cluster of its own'
# What tells the two releases apart.
WHAT_IS_NEW='the switch to unified accounts'
MIGRATION_FILE=deploy/scripts/run-control-api-owner-command.sh
OWNER_SCRIPT="$REPO_ROOT/$MIGRATION_FILE"
# What the owner command leaves in the cluster while it works.
OWNER_POD=control-api-owner-command
SERVICES_NOTE=control-api-owner-command-state
# What this script looks for in the output of the owner command, to know where it is and
# why it refused. The test of this script fails when the command says it in other words.
STEP_LINE='s/^\[owner-command\] Step \([0-9][0-9]*\) of .*/\1/p'
LAST_QUESTION='type the name of the context'
TOO_EARLY='it is too early.'
NO_ADMINISTRATOR='with these services no administrator could sign in.'
RECIPES_CAME_BACK='workflow-recipes has [1-9][0-9]* replicas'
# After a long stop the command shows this one with its context, to be run by a person.
DELETE_RECIPE_HOSTS='-n sandbox-recipes delete pod -l clerum.io/component=workflow-mcp-host'
WORKFLOW=unified-identity-cutover
BROWSERS="$REPO_ROOT/tests/e2e/playwright"

usage() {
  cat <<'HELP'
Usage:
  unified-identity-cutover.sh run    --profile <name> --work-dir <directory>
    [--old-release vX.Y.Z] [--from <step>] [--keep]
    [--saved-images <file>]
    [--min-free-disk-gib <n>] [--min-docker-memory-gib <n>]
  unified-identity-cutover.sh delete --profile <name> --work-dir <directory>

Shows on a local Minikube cluster of its own that an installation of the newest
release can be upgraded and switched to unified accounts as
docs/deploy/unified-accounts.md says, that everything works afterwards, that the
switch can be interrupted, and that backups from before and after it lead back.

Steps:
  1  Install the old release and use it
  2  Upgrade to the commit of this checkout and use it with the old accounts
  3  Settle the administrators and rehearse the switch
  4  Switch, and measure how long it takes
  5  Use it with unified accounts, and start every pod again
  6  Restore the backup from before the switch
  7  Switch again, with interruptions
  8  Restore a backup from after the switch
  9  Install with unified accounts in an empty database

Options:
  --profile <name>       The Minikube profile to create. It has to be the name
                         that belongs to this checkout and its branch
                         (make -f scripts/minikube-profiles/branch.mk
                         branch-profile-resolve prints it).
  --work-dir <directory> An absolute path outside of a git checkout. It must not
                         exist yet, except with --from and for "delete".
  --old-release <tag>    Default: the newest release tag of this checkout. Its
                         images have to be published.
  --saved-images <file>  Only with step 1, for a slow connection: an absolute path
                         of an archive of "docker save" with images of the old
                         release. The setup downloads what is not in it. The
                         images of ghcr.io/evenfire-ai are compared with the
                         published digests as always. Images of others in it, such
                         as postgres or node, are used without a check: take a
                         file that you made yourself.
  --from <step>          Go on from this step after it stopped. Step 1 cannot be
                         continued: delete the cluster and start again with
                         another --work-dir. The commit has to be the same, except
                         for changes in scripts/e2e and scripts/tests.
  --keep                 Do not delete the cluster after the last step.
  --min-free-disk-gib    Default 30. --min-docker-memory-gib: default 9.
                         These are guesses. Lower them if you know better.

The script creates the cluster, marks it, and touches no other one. It never uses
a profile that exists already. No other Minikube cluster may run at the same time.
Use a git worktree and a branch that you made for this run.

Install before the first run:
  (cd control-api && npm ci)
  (cd tests/e2e/playwright && npm ci && npx playwright install chromium)

"delete" deletes the cluster of the run and its private files. pull-request.log in
the work directory is the log to show to others. The folder private holds passwords
and the output of every command. Do not share it.

Exit codes:
  0  every check passed; the log names what this rehearsal cannot check
  1  a check failed, or something was refused
  2  wrong usage
HELP
}

require_packages() {
  require_password_hashing
  run_browser installed chromium </dev/null >/dev/null 2>&1 && return 0
  tell "To install it: (cd $BROWSERS && npm ci && npx playwright install chromium)"
  refuse 'Playwright with Chromium is not installed, and the rehearsal signs in with a browser.'
}

# ── A command that is answered and interrupted ──────────────────────────────

# It runs in a process group of its own, so that Ctrl-C can be sent like a terminal does
# it: to the command and to the kubectl that it has started. Its answers come through a
# pipe with a name. Python gives it the signals back that a parent can have ignored.
APART_PID=''
start_apart() { # <label> <command...>
  local label="$1"
  shift
  require_own_cluster
  APART_LOG="$PRIVATE/$(date -u +%Y%m%dT%H%M%SZ)-$label.txt"
  LAST_OUTPUT="$APART_LOG"
  STEP_TIMES=()
  rm -f -- "$PRIVATE/answers"
  mkfifo "$PRIVATE/answers" || return 1
  python3 -c '
import os, signal, sys
os.setpgid(0, 0)
for name in (signal.SIGINT, signal.SIGQUIT, signal.SIGPIPE):
    signal.signal(name, signal.SIG_DFL)
os.execvp(sys.argv[1], sys.argv[1:])' "$@" <"$PRIVATE/answers" >"$APART_LOG" 2>&1 &
  APART_PID=$!
  exec 8>"$PRIVATE/answers"
  # Without the group nothing would get a Ctrl-C that comes at once.
  until kill -0 -- "-$APART_PID" 2>/dev/null || ! apart_is_running; do sleep 0.1; done
}

# Without the trap this script would end when the command does not read any more.
answer() { (trap '' PIPE && printf '%s\n' "$1" >&8) 2>/dev/null; }
answer_password() { answer "$(cat "$SECRETS/password")"; }

apart_is_running() { [ -n "$APART_PID" ] && kill -0 "$APART_PID" 2>/dev/null; }

# Writes down when each step of the switch begins.
note_step_times() {
  local number
  for number in $(sed -n "$STEP_LINE" "$APART_LOG"); do
    [ -n "${STEP_TIMES[$number]:-}" ] || STEP_TIMES[$number]="$SECONDS"
  done
}

# Asks again until <condition> is true. Fails when the command has ended before that.
while_apart_runs() { # <seconds> <condition...>
  local deadline=$((SECONDS + $1)) is_running=yes
  shift
  while :; do
    # First this, so that the last output of a command that has ended counts.
    apart_is_running || is_running=no
    note_step_times
    # Once more, because a step can have begun since the line above.
    ! "$@" || { note_step_times; return 0; }
    [ "$is_running" = yes ] && [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.3
  done
}
apart_says() { grep -qF -- "$1" "$APART_LOG"; }
apart_is_in_step() { [ "$(sed -n "$STEP_LINE" "$APART_LOG" | tail -n 1)" = "$1" ]; }

apart_has_ended() { ! apart_is_running; }

press_ctrl_c() { kill -INT -- "-$APART_PID"; }

# Sets APART_STATUS. A command that takes too long is ended by on_exit.
apart_ends() { # <seconds>
  APART_STATUS=0
  while_apart_runs "$1" apart_has_ended || return 1
  wait "$APART_PID" || APART_STATUS=$?
  APART_PID=''
  exec 8>&-
}
apart_ends_with() { # <seconds> <exit code>
  apart_ends "$1" && [ "$APART_STATUS" = "$2" ]
}

# For a run that is stopped meanwhile. The switch itself cannot be interrupted, so the
# signal is sent until it counts, and only to the command: it ends what it has started.
end_interruption() {
  [ -n "$APART_PID" ] || return 0
  tell 'Waiting until the command that was started has ended. That is soon, except while the switch is written:'
  tell 'this is always finished, and can take up to 15 minutes. Ctrl-C does nothing until then.'
  while kill -TERM "$APART_PID" 2>/dev/null; do sleep 1; done
  wait "$APART_PID" 2>/dev/null || true
  APART_PID=''
}

# ── What is true now ────────────────────────────────────────────────────────

floor_key() { # <key>
  kc -n control-plane get configmap control-api-release-floor --ignore-not-found -o "jsonpath={.data.$1}"
}

# Which accounts administer: legacy or canonical.
database_says() { answers "$1" 'SELECT mode FROM identity_authority'; }
floor_says() { # <legacy|canonical>
  local floor
  floor="$(floor_key identityAuthority)" && [ "${floor:-legacy}" = "$1" ]
}
installation_has() { database_says "$1" && floor_says "$1"; } # <legacy|canonical>

command_left_nothing() {
  local found
  found="$(kc -n control-plane get pod "$OWNER_POD" --ignore-not-found -o name)" && [ -z "$found" ]
}
services_are_noted() {
  local found
  found="$(kc -n control-plane get configmap "$SERVICES_NOTE" --ignore-not-found -o name)" && [ -n "$found" ]
}
restore_is_noted() {
  local command
  command="$(kc -n control-plane get configmap "$SERVICES_NOTE" --ignore-not-found -o 'jsonpath={.data.command}')" &&
    [ "$command" = restore ]
}
replicas_are() { # <namespace> <deployment> <count>
  local found
  found="$(kc -n "$1" get deployment "$2" -o 'jsonpath={.spec.replicas}')" && [ "$found" = "$3" ]
}

services_run() {
  local found name
  found="$(kc -n control-plane get configmap "$SERVICES_NOTE" --ignore-not-found -o name)" && [ -z "$found" ] || return 1
  # The first rehearsal does not ask for these two. Without a replica they would count as ready.
  for name in workflow-recipes trace-maintenance-worker; do
    replicas_are control-plane "$name" 1 || return 1
    kc -n control-plane rollout status "deployment/$name" --timeout=300s >/dev/null || return 1
  done
  command_left_nothing && deployments_are_ready
}

# Every Deployment and StatefulSet that has all its pods.
ready_workloads() {
  kc get deployments,statefulsets -A -o json | jq -er '[.items[]
    | select((.spec.replicas // 1) > 0 and (.status.readyReplicas // 0) == (.spec.replicas // 1))
    | "\(.kind) \(.metadata.namespace)/\(.metadata.name)"] | sort | if length > 0 then .[] else empty end'
}

# What a rehearsal of the switch must not change.
services_and_floor() {
  floor_key requiredCapabilities && floor_key identityAuthority || return 1
  kc get deployments -A -o json |
    jq -r '.items[] | "\(.metadata.namespace)/\(.metadata.name) \(.metadata.generation) \(.spec.replicas)"' | sort
}

# ── The owner command ───────────────────────────────────────────────────────

# One question can come: whether the ways in are closed, or open runs may be deleted.
owner() { # <command> [<option>...]
  "$OWNER_SCRIPT" --context "$PROFILE" --command "$@" <<<yes
}
owner_ends_with() { # <exit code> <command> [<option>...]
  local expected="$1" status=0
  shift
  change "owner-$1" owner "$@" || status=$?
  [ "$status" = "$expected" ]
}

# A switch that was stopped before it was written leaves services stopped, and then nothing
# of a step works. The guide has this command for it.
give_up_unfinished_switch() {
  services_are_noted && database_says legacy || return 0
  note 'The step is repeated, and a switch that was not made has left services stopped.'
  check 'the command that gives the switch up starts them again' owner_ends_with 0 start
  check 'all services run again' wait_for 300 services_run
}

# Before anything counts as open: only the step of a restore can finish it.
require_step_fits() {
  local step=8
  [ "$(recall step_7)" = 'done' ] || step=6
  case "$FROM" in 6 | 8 | 9) return 0 ;; esac
  ! restore_is_noted || refuse "a restore is not finished, and the services are stopped for it. Go on with --from $step."
}

start_switch() { # [--dry-run]
  start_apart switch "$OWNER_SCRIPT" --context "$PROFILE" --command activate --login admin \
    --attestation "$PRIVATE/attestation.json" --approved-by 'Rehearsal on a local cluster' \
    --handover not_applicable --handover-reference 'Rehearsal on a local cluster' --label-source docker "$@"
}

# Answers everything that is asked before the services stop. The backup is made where
# the script asks for it, after the ways in are closed.
answer_first_questions() { # [<command that makes the backup>]
  local started
  answer yes || return 1
  while_apart_runs 900 apart_is_in_step 3 || return 1
  started="$SECONDS"
  "${@:-true}" || return 1
  BACKUP_SECONDS=$((SECONDS - started))
  answer yes && answer_password
}
go_to_last_question() { # [<command that makes the backup>]
  start_switch && answer_first_questions "$@" && while_apart_runs 1800 apart_says "$LAST_QUESTION"
}

# After it nothing can be taken back, and the questions before it took minutes.
give_last_answer() {
  require_own_cluster
  answer "$PROFILE"
}

switch() {
  go_to_last_question new_backup before-switch && give_last_answer && apart_ends_with 1500 0
}
finish_switch() { start_switch && apart_ends_with 1500 0; }

new_backup() { # <name>
  BACKUP="$PRIVATE/$1"
  rm -rf -- "${BACKUP:?}" || return 1
  change "backup-$1" take_backup && run_private "verify-$1" verify_backup
}

# Nobody can work from the moment that the ways in are closed until somebody can sign in.
say_times() {
  local step signed_in="$SECONDS"
  for step in 3 4 5 6 7 9 10; do [ -n "${STEP_TIMES[$step]:-}" ] || return 1; done
  say "  TIME         step 3, the backup and its check: $BACKUP_SECONDS s"
  say "  TIME         step 4, the evidence: $((STEP_TIMES[5] - STEP_TIMES[4])) s"
  say "  TIME         step 5, stop the services: $((STEP_TIMES[6] - STEP_TIMES[5])) s"
  say "  TIME         step 6, the trial, with the wait for the last answer: $((STEP_TIMES[7] - STEP_TIMES[6])) s"
  say "  TIME         steps 7 and 8, the switch and the release floor: $((STEP_TIMES[9] - STEP_TIMES[7])) s"
  say "  TIME         step 9, start the services: $((STEP_TIMES[10] - STEP_TIMES[9])) s"
  say "  TIME         after that, until the first good sign-in: $((signed_in - STEP_TIMES[10])) s"
  say "  TIME         without service, from step 3 to the first good sign-in: $((signed_in - STEP_TIMES[3])) s"
  [ "$LAST_PAUSE" = 0 ] ||
    note "Up to $LAST_PAUSE s of the last two are the pause of this rehearsal between two sign-ins, and not of the switch."
  note 'The answers came at once here. With a person every question takes longer.'
}

# ── Using the installation ──────────────────────────────────────────────────

is_signed_in() { # <session>
  case "$1" in
    *admin) ask control-api "$1" GET /api/v1/admin/users 200 ;;
    *) ask external-rest-api "$1" GET /api/v1/me 200 ;;
  esac
}
# Without a password, so nobody has to wait before the next try.
control_api_answers() { ask control-api nobody GET /api/v1/admin/users '401 403'; }
is_signed_out() {
  case "$1" in
    *admin) ask control-api "$1" GET /api/v1/admin/users '401 403' ;;
    *) ask external-rest-api "$1" GET /api/v1/me '401 403' ;;
  esac
}
cannot_administrate() { # <session of an administrator>: the old one, and a new one
  is_signed_out "$1" && ! sign_in_admin "$1" || return 1
  case "$ADMIN_LOGIN_STATUS" in 401 | 403) ;; *) return 1 ;; esac
}
cannot_sign_in() { # <session> <whose address>
  ! sign_in_member "$1" "$2" && jq -e '.status == 401 or .status == 403' "$ANSWER" >/dev/null
}

everybody_can_sign_in() { sign_in_admin && sign_in_admin second-admin && sign_in_member; }

# An administrator without a member account. An invitation would need a mail server.
make_second_administrator() {
  printf 'second-admin-%s@rehearsal.invalid' "$RUN_ID" >"$SECRETS/second-admin-email" || return 1
  sql "INSERT INTO control_admin_users (username, email, password_hash)
    SELECT 'second-admin', '$(cat "$SECRETS/second-admin-email")', password_hash
      FROM control_admin_users WHERE username = 'admin'"
}

# It needs no model: its only step is a snippet. Without the line about the approval a
# member who starts it gets a request that waits for a yes, and no run.
install_workflow() {
  local member
  kc apply -f - <<YAML || return 1
apiVersion: clerum.io/v1alpha1
kind: WorkflowRecipe
metadata:
  name: $WORKFLOW
  namespace: sandbox-recipes
spec:
  triggers:
    onDemand:
      requiresApproval: false
  description: Rehearsal of the switch to unified accounts.
  output:
    destination: pvc
    format: json
  steps:
    - id: answer
      run:
        type: snippet
        language: typescript
        code: |
          const artifact = await sdk.artifacts.writeJson("answer.json", { works: true })
          return { artifact }
YAML
  member="$(sql "SELECT id FROM users WHERE email = '$(cat "$SECRETS/member-email")'")" || return 1
  [[ "$member" =~ ^[0-9a-f-]{36}$ ]] || return 1
  wait_for 60 ask control-api admin PUT "/api/v1/admin/workflows/sandbox-recipes/$WORKFLOW/grants" 200 \
    "{\"userIds\":[\"$member\"]}"
}

# Administrators use control-api, and members external-rest-api.
ask_workflow() { # <session> <method> <path after the name> <status codes> [<body>]
  local session="$1" method="$2" path="$3" service=external-rest-api area=''
  shift 3
  case "$session" in *admin) service=control-api area=admin/ ;; esac
  ask "$service" "$session" "$method" "/api/v1/${area}workflows/sandbox-recipes/$WORKFLOW/$path" "$@"
}
start_run() { # <session>: sets WORKFLOW_RUN
  REQUEST_KEY="$(random_hex 16)" ask_workflow "$1" POST trigger '200 201' '{}' || return 1
  WORKFLOW_RUN="$(answer_text | jq -er '.id | strings')"
}
run_is() { # <session> <condition of jq about the phase>
  ask_workflow "$1" GET runs 200 || return 1
  answer_text | jq -e --arg id "$WORKFLOW_RUN" "any(.items[]; .id == \$id and (.phase | $2))" >/dev/null
}
run_has_succeeded() { run_is "$1" '. == "Succeeded"'; } # <session>
member_runs_workflow() { start_run member && wait_for 300 run_has_succeeded member; }

# control-api gets it from workflow-recipes. With unified accounts workflow-recipes asks
# control-api first whether this is still an administrator, and without an answer it
# gives nothing.
administrator_reads_output() {
  ask_workflow admin GET "runs/$WORKFLOW_RUN/artifacts/answer.json/download" 200 || return 1
  answer_text | jq -e .works >/dev/null
}

# Every run gets pods of its own, so it takes longer than these requests.
start_run_and_demote() { # <name of an administrator>
  start_run "$1" && change_person demote "$1" || return 1
  run_is admin 'IN("Succeeded", "Failed", "Canceled") | not'
}

old_file_is_there() {
  FILE_ID="$(recall file)"
  [ -n "$FILE_ID" ] && member_reads 'second text'
}
# A member gets no file that is there and not for them either. So the database is asked too.
file_is_not_there() {
  ask external-rest-api member GET "/api/v1/me/gfs/proxy/$1?drive=main" '403 404' &&
    answers 0 "SELECT count(*) FROM gfs_resources WHERE resource_id::text = '$1' AND deleted_at IS NULL"
}

use_installation() {
  check_file_system
  stop_streams
  check 'the member can run the workflow, and it succeeds' member_runs_workflow
  check 'an administrator can read what the workflow wrote' wait_for 120 administrator_reads_output
}

# Everything that says who an administrator is, for the requests below.
find_person() { # <name of the file with the address>
  local email
  email="$(cat "$SECRETS/$1-email")" || return 1
  ask control-api admin GET "/api/v1/admin/users?q=$(jq -rn --arg email "$email" '$email | @uri')" 200 || return 1
  PERSON="$(answer_text | jq -ce --arg email "$email" '
    [.items[] | select(.email == $email)] | if length == 1 then .[0] else empty end')"
}
change_person() { # <promote|demote|retire> <name of the file with the address>
  local action="$1" id body method=POST path
  find_person "$2" || return 1
  id="$(jq -er '.id | strings' <<<"$PERSON")" || return 1
  body="$(jq -c --arg action "$action" '{observedGeneration: .adminGeneration}
    + if $action == "promote" then {} else {confirm: {$action, userId: .id}} end
    + if $action == "retire" then {reason: "Rehearsal on a local cluster"} else {} end' <<<"$PERSON")" || return 1
  path="/api/v1/admin/users/$id"
  if [ "$action" = retire ]; then method=DELETE; else path="$path/$action"; fi
  REQUEST_KEY="$(random_hex 16)" ask control-api admin "$method" "$path" 200 "$body"
}

# A step that is repeated finds the second administrator demoted.
second_administrates() {
  find_person second-admin || return 1
  jq -e .isAdministrator <<<"$PERSON" >/dev/null || change_person promote second-admin || return 1
  second_can_administrate
}

make_leaver() {
  printf 'leaver-%s@rehearsal.invalid' "$(random_hex 4)" >"$SECRETS/leaver-email" || return 1
  make_member "$(cat "$SECRETS/leaver-email")"
}

run_browser() { # <what> <browser>
  node "$REPO_ROOT/scripts/e2e/browser-sign-in.mjs" "$@"
}

# The port of the profile page is fixed: external-rest-api takes a sign-in only from the
# address that it is configured with.
browser_signs_in() { # <control-ui|profile-ui> <browser>
  local status=0 url
  if [ "$1" = control-ui ]; then
    open_door control-plane service/control-ui :3000 || return 1
    url="http://127.0.0.1:$DOOR_PORT/"
  else
    url="$(kc -n profiles get deployment external-rest-api -o json | jq -er '
      [.spec.template.spec.containers[].env[]? | select(.name == "EXTERNAL_REST_API_CORS_ORIGIN") | .value
        | split(",")[0] | select(test("^http://(localhost|127\\.0\\.0\\.1):[0-9]+$"))] | first // empty')" || return 1
    open_door profiles service/profile-ui "${url##*:}:3001" || return 1
  fi
  jq -Rsc --arg url "$url" --rawfile email "$SECRETS/admin-email" '{$url, $email, password: .}' \
    <"$SECRETS/password" >"$SECRETS/browser-request" || return 1
  browser_with_request() { run_browser "$@" <"$SECRETS/browser-request"; }
  after_a_pause run_private "$2-$1" browser_with_request "$1" "$2" || status=$?
  close_door
  return "$status"
}

use_one_account_everywhere() {
  check 'an administrator signs in to Control UI with the address of the member account' sign_in_admin
  check 'the same account signs in as the Desktop app does it' sign_in_member own-member admin
  check 'the same account signs in on the page of Control UI in Chromium, and stays signed in' \
    browser_signs_in control-ui chromium
  check 'the same account signs in on the profile page in Chromium, and stays signed in' \
    browser_signs_in profile-ui chromium
}

restart_every_pod() {
  local namespaces namespace
  namespaces="$(kc get pods -A -o json | jq -er '[.items[].metadata.namespace] | unique[] | select(. != "kube-system")')" || return 1
  for namespace in $namespaces; do
    kc -n "$namespace" delete pods --all --timeout=600s || return 1
  done
}
workloads_are_ready_again() {
  ready_workloads >"$PRIVATE/ready-after" || return 1
  [ -s "$PRIVATE/ready-before" ] && ! grep -Fxvf "$PRIVATE/ready-after" "$PRIVATE/ready-before" >/dev/null
}

no_old_administrator() { answers 0 "SELECT count(*) FROM control_admin_users WHERE status <> 'disabled'"; }

# Goes back like somebody who does it by hand, with kubectl, which knows no release floor.
run_control_api_of() { # <image>
  point_deployment_at control-api "$1" || return 1
  kc -n control-plane rollout status deployment/control-api --timeout=300s >/dev/null
}

# ── Restoring ───────────────────────────────────────────────────────────────

# provision-gfs-db.sh gives a login back only while its Secret says `ready`. If it was
# stopped in the middle, the Secret says something else, and no restore brings that back.
file_logins_are_ready() {
  local secret state
  for secret in gfs-controller-db gfs-controller-reader-db; do
    state="$(kc -n gfs get secret "$secret" -o 'jsonpath={.metadata.annotations.clerum\.io/gfs-dsn-state}')" || return 1
    [ "$state" = ready ] || return 1
  done
}
# Before anything is stopped or restored, because the way out needs the controllers.
require_file_logins() {
  ! file_logins_are_ready || return 0
  tell 'Step 6 of "Restore for real" in docs/deploy/control-database-backup.md was stopped in the middle.'
  tell 'Run its block again until it says that stage-reader is completed, with:'
  tell "  KUBECONFIG=$OWN_KUBECONFIG KCTX=$PROFILE"
  tell 'If that fails, step 5 has a block for a Secret that is not ready. Then repeat this command.'
  refuse 'the Secrets of the file system do not say that its logins are ready, or could not be read.'
}

# A restore that is repeated has stopped everything already, and then the command keeps the
# time of the stop. That is from the first try, or set back below, and nothing would wait.
forget_stop_time() {
  services_are_noted || return 0
  kc -n control-plane patch configmap "$SERVICES_NOTE" --type merge -p '{"data":{"stoppedAt":null}}'
}

# The steps 1 to 4 of "Restore for real" in docs/deploy/control-database-backup.md.
restore() { # <name of the backup>
  BACKUP="$PRIVATE/$1"
  change forget-stop-time forget_stop_time || refuse 'the time of an earlier stop cannot be removed.'
  check 'the script stops everything that uses the database' owner_ends_with 0 stop
  check 'the database gets an empty volume' change replace-volume replace_volume
  check 'the backup is loaded into it' change load-backup load_backup
  check 'the migration script runs on the restored database' change migrate-restored run_new_migration
}

# Step 5: the logins of control-api, and those of the file system for step 6.
set_logins() {
  CONTEXT="$PROFILE" ALLOWED_CONTEXTS="$PROFILE" \
    bash "$REPO_ROOT/deploy/scripts/provision-control-api-runtime-roles.sh" || return 1
  sql 'ALTER ROLE gfs_controller NOLOGIN; ALTER ROLE gfs_controller_reader NOLOGIN;'
}
give_file_logins_back() {
  local mode
  for mode in stage-writer stage-reader; do
    GFS_RESTORE_ACTIVE_NOLOGIN=true GFS_RECOVER_ABANDONED_STATE=true CONTEXT="$PROFILE" \
      bash "$REPO_ROOT/deploy/scripts/provision-gfs-db.sh" "$mode" || return 1
  done
}

pretend_that_time_has_passed() {
  kc -n control-plane patch configmap "$SERVICES_NOTE" --type merge \
    -p "{\"data\":{\"stoppedAt\":\"$(python3 -c '
import datetime
now = datetime.datetime.now(datetime.timezone.utc)
print((now - datetime.timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"))')\"}}"
}

nothing_was_started() { replicas_are control-plane control-api 0 && replicas_are gfs gfsc-writer 0; }
start_is_refused() { # <exit code> <reason>
  owner_ends_with "$1" start && grep -F -- "$2" "$LAST_OUTPUT" >/dev/null && nothing_was_started
}

wait_time_is_kept() {
  check 'the services do not start while access from before the restore can still be valid' start_is_refused 1 "$TOO_EARLY"
  change pretend-time pretend_that_time_has_passed || refuse 'the time of the stop cannot be changed.'
}

# Steps 6 and 7. The questions are: are the ways in closed, does the file system have its
# logins, can you sign in.
start_restored() {
  start_apart start "$OWNER_SCRIPT" --context "$PROFILE" --command start || return 1
  answer yes || return 1
  while_apart_runs 900 replicas_are gfs gfsc-writer 1 || return 1
  run_private file-logins give_file_logins_back || return 1
  answer yes || return 1
  wait_for 300 both_can_sign_in || return 1
  answer yes && apart_ends_with 900 0
}

# Without the services these pods have lost their access, and they still look healthy.
delete_recipe_hosts() {
  apart_says "$DELETE_RECIPE_HOSTS" || return 1
  # shellcheck disable=SC2086 # The words of a command.
  change delete-recipe-hosts kc $DELETE_RECIPE_HOSTS
}

# control-api is started by hand, as somebody could do it who does not know the guide.
start_control_api_by_hand() {
  set_logins || return 1
  kc -n control-plane scale --replicas=1 deployment/control-api || return 1
  kc -n control-plane rollout status deployment/control-api --timeout=300s
}
administration_is_closed() {
  local body
  ask control-api nobody GET /api/v1/admin/auth/capabilities 200 || return 1
  answer_text | jq -e '.identityMode == "unavailable"' >/dev/null || return 1
  # admin_login asks the same first, and then sends no password. Only a request of its own
  # shows that the sign-in itself refuses. It has what both kinds of accounts sign in with.
  body="$(jq -Rsc --rawfile email "$SECRETS/admin-email" '{email: $email, username: $email, password: .}' \
    <"$SECRETS/password")" || return 1
  after_a_pause ask control-api nobody POST /api/v1/admin/auth/login 503 "$body" || return 1
  answer_text | jq -e '.error == "authority_unverifiable"' >/dev/null
}

# ── The steps ───────────────────────────────────────────────────────────────

step_1() {
  make_installation
  check 'a second administrator is there, who has no member account' change second-administrator make_second_administrator
  check 'both administrators and the member can sign in' everybody_can_sign_in
  check 'a workflow is there, and the member may run it' change install-workflow install_workflow
  use_installation
  remember file "$FILE_ID"
  remember_accounts
}

step_2() {
  check 'the setup upgrades to this commit' change install-new-release install_new_release
  check 'control-api, host-context-controller, workflow-recipes and the GFS controllers run the images of this commit' new_release_runs
  check 'the ids of these images are known' wait_for 300 say_new_image_ids
  check 'the upgrade switched nothing: the old accounts administer' installation_has legacy
  check 'the accounts are the same, with the same ids and addresses' accounts_are_unchanged
  check 'the administrator who was signed in before the upgrade still is' wait_for 60 is_signed_in admin
  check 'the member who was signed in before the upgrade still is' wait_for 60 is_signed_in member
  check 'both administrators and the member can sign in' everybody_can_sign_in
  check 'the file from before the upgrade can be read' old_file_is_there
  use_installation
}

settle_administrators() { send_classification && send_decision; }
only_the_attestation_is_missing() {
  local status=0
  run_private manifest client_to "$PRIVATE/manifest.json" manifest || status=$?
  [ "$status" = 0 ] || [ "$status" = 3 ] || return 1
  jq -e 'all(.blockers[].code; IN("NO_CURRENT_ATTESTATION", "ATTESTATION_INCOMPLETE", "REGISTRY_EVIDENCE_UNVERIFIED"))' \
    "$PRIVATE/manifest.json" >/dev/null
}
write_attestation() {
  build_attestation "$PRIVATE/attestation.json" '{
    "oldReaderSmoke": {"notApplicable": "This rehearsal does not run the earlier release on the new schema"},
    "watchAndFeed": {"result": "passed", "reference": "Step 2 of the rehearsal"},
    "restoreCheck": {"result": "passed", "reference": "The backup of the rehearsal was restored into an empty server"}}'
}
settle() {
  check 'control-api can be reached from this computer' open_door
  check 'the administrators are looked at, and it is decided whose the member account is' settle_administrators
  check 'nothing is left to settle but the attestation' only_the_attestation_is_missing
  check 'the attestation is written, and not sent' write_attestation
  close_door
}

no_registry_to_disconnect() {
  run_private registry-disconnect client_to "$PRIVATE/registry.json" registry-disconnect || return 1
  jq -e '.status == "NOT_CONNECTED"' "$PRIVATE/registry.json" >/dev/null
}

rehearse_switch() { start_switch --dry-run && answer_password && apart_ends_with 900 0; }

step_3() {
  local before after
  give_up_unfinished_switch
  check 'a backup is taken, and restores into an empty server' new_backup before-rehearsal
  settle
  check 'control-api can be reached from this computer' open_door
  check 'the command that ends a connection to a plugin registry says that there is none' no_registry_to_disconnect
  close_door
  before="$(services_and_floor)" || refuse 'the services cannot be read.'
  check 'the rehearsal of the switch finds nothing against it' rehearse_switch
  after="$(services_and_floor)" || refuse 'the services cannot be read.'
  check 'it stopped no service and changed no release floor' [ "$after" = "$before" ]
  check 'it switched nothing, and left no pod' nothing_is_switched
  not_covered 'an installation with a connection to a real plugin registry: the rehearsal with it, disconnecting, connecting again, and the new key for the images'
  not_covered 'an image registry that wants a sign-in, and images with a digest in place of a tag'
  not_covered 'a database outside of the cluster'
}
nothing_is_switched() { database_says legacy && command_left_nothing; }
is_switched() { database_says canonical && command_left_nothing; }

step_4() {
  if database_says canonical; then
    note 'The step is repeated, and the switch was made already. So no time is measured.'
    check 'the same command finishes what was left' finish_switch
  else
    give_up_unfinished_switch
    check 'both administrators and the member can sign in' everybody_can_sign_in
    # Under another name, because the next sign-in replaces it.
    cp -- "$SECRETS/admin-session" "$SECRETS/earlier-admin-session"
    check 'the switch goes through, with a verified backup from after the ways in were closed' switch
    check 'control-api answers again' wait_for 300 control_api_answers
    check 'an administrator can sign in' wait_for 300 sign_in_admin
    check 'the times of its steps are known' say_times
  fi
  check 'the database and the release floor say unified accounts' installation_has canonical
  check 'all services run again, and the command left nothing in the cluster' wait_for 300 services_run
  check 'the command that only looks finds everything in order' owner_ends_with 0 status
}

step_5() {
  # A step that is repeated can have left the old one there.
  check 'control-api runs the image of this commit' run_control_api_of "$(new_image control-api)"
  check 'an administrator who was signed in before the switch is not any more' is_signed_out earlier-admin
  use_one_account_everywhere
  check 'the administrator who had no member account signs in to Control UI too' second_administrates
  check 'and as a member, with the same password' sign_in_member second-member second-admin
  check 'they start the workflow, and an administrator takes the administration away from them while it runs' \
    start_run_and_demote second-admin
  check 'they lose the access to the administration at once, and cannot sign in there again' cannot_administrate second-admin
  check 'they are still a member' is_signed_in second-member
  check 'the workflow that they had started goes on, and succeeds' wait_for 300 run_has_succeeded admin
  check 'a member was made who leaves' change make-leaver make_leaver
  check 'the member who leaves can sign in' sign_in_member leaver-member leaver
  check 'an administrator removes them' change_person retire leaver
  check 'they lose their access' wait_for 60 is_signed_out leaver-member
  check 'they cannot sign in any more' cannot_sign_in leaver-member leaver
  check 'the other member can sign in' sign_in_member
  check 'the file from before the switch can be read' old_file_is_there
  use_installation
  check 'the migration Job runs once more' change migrate-again run_new_migration
  check 'the workloads are known that are ready' ready_workloads_are_noted
  check 'every pod is started again, but those of Kubernetes itself' change restart-pods restart_every_pod
  check 'every workload is ready again' wait_for 1200 workloads_are_ready_again
  check 'the database and the release floor still say unified accounts' installation_has canonical
  check 'the administrator and the member can sign in' wait_for 300 both_can_sign_in
  check 'no old administrator has come back' no_old_administrator
  check 'the demoted administrator still has no access' cannot_administrate second-admin
  check 'the file from before the switch can be read' old_file_is_there
  use_installation
  check 'the command for this makes the demoted administrator one again' \
    owner_ends_with 0 recover --email "$(cat "$SECRETS/second-admin-email")" --reason 'Rehearsal on a local cluster'
  check 'they can administrate again' second_can_administrate
  check 'the migration script refuses the old release, and starts no Job' \
    is_refused migration release_below_floor with_old_image_record offer_migration_script
  check 'make minikube-deploy-all refuses it, and applies nothing' \
    is_refused deploy-all release_below_floor with_old_image_record offer_deploy_all
  check 'control-api of the old release starts beside the switched database, by hand' \
    run_control_api_of "$(old_image control-api)"
  check 'it lets no old administrator in, with a new session or an earlier one' old_administrators_stay_out
  check 'control-api of this commit runs again' run_control_api_of "$(new_image control-api)"
  check 'the old release brought no old administrator back' no_old_administrator
  check 'the administrator and the member can sign in' wait_for 300 both_can_sign_in
  not_covered 'the window of the Desktop app: only the requests are checked that it signs in with'
  not_covered 'signing in with another browser than Chromium'
  not_covered 'signing in with a real identity provider, which needs a public address with https'
  not_covered 'the handover of an installation that is hosted for a customer'
  not_covered 'the file system and workflow-recipes of the old release beside the switched database: only its control-api was started'
}
second_can_administrate() { sign_in_admin second-admin && is_signed_in second-admin; }
old_administrators_stay_out() { cannot_administrate admin && is_signed_out earlier-admin; }
ready_workloads_are_noted() { ready_workloads >"$PRIVATE/ready-before"; }

reopen() {
  check 'the restored database is made safe' owner_ends_with 0 prepare-reopen --reason 'Rehearsal on a local cluster'
  wait_time_is_kept
}

step_6() {
  require_file_logins
  if ! services_are_noted; then
    check 'the script stops everything that uses the database' owner_ends_with 0 stop
    check 'who gives the restore up starts the services with the old database, without a wait' \
      owner_ends_with 0 start --old-database
    check 'all services run again' wait_for 300 services_run
  fi
  restore before-switch
  check 'the old accounts are back in the database' database_says legacy
  if floor_says legacy; then
    note 'The step is repeated, and the release floor says the old accounts already. So it is not tried again what it refuses.'
    reopen
  else
    check 'control-api starts by hand on this database' change start-by-hand start_control_api_by_hand
    check 'it lets no administrator in, because the release floor says unified accounts' wait_for 300 administration_is_closed
    check 'the script stops it again' owner_ends_with 0 stop
    reopen
    check 'the services do not start while the release floor and the database differ' start_is_refused 5 "$NO_ADMINISTRATOR"
  fi
  check 'the script takes back what the release floor says' owner_ends_with 0 prepare-reactivation
  check 'the database and the release floor say the old accounts' installation_has legacy
  check 'the services have their logins' change set-logins set_logins
  check 'the services start again, and the file system gets its logins' start_restored
  check 'the pods of recipes that have lost their access are deleted, as the command says' delete_recipe_hosts
  check 'all services run again, and the command left nothing in the cluster' wait_for 300 services_run
  check 'the accounts are those of the backup' accounts_are_unchanged
  check 'both administrators and the member can sign in' everybody_can_sign_in
  check 'the file from before the switch can be read' old_file_is_there
  use_installation
  not_covered 'the wait of 65 minutes after a restore: the rehearsal sets the time of the stop back'
  not_covered 'keeping the old volume during a restore, as the guide asks for, and going back to it: the rehearsal deletes it. So the release floor does not get its deployment back that way either'
}

# The first Ctrl-C: some services are stopped, and nothing is switched.
stop_while_services_stop() {
  # It is the first one that stops.
  start_switch && answer_first_questions &&
    while_apart_runs 1200 replicas_are control-plane host-context-controller 0 || return 1
  press_ctrl_c && apart_ends_with 300 130
}
# Somebody starts a service while the last question is open.
start_service_before_last_answer() {
  go_to_last_question || return 1
  change disturb kc -n control-plane scale --replicas=1 deployment/workflow-recipes || return 1
  give_last_answer && apart_ends_with 1500 1 || return 1
  # Every reason to give up has this exit code. So this looks for the one that is named.
  sed -n "/$LAST_QUESTION/,\$p" "$APART_LOG" | grep -E "$RECIPES_CAME_BACK" >/dev/null
}
# The second one while the switch is written, where it must not count, and once more
# when the services start.
stop_after_switch() {
  go_to_last_question && give_last_answer && while_apart_runs 300 apart_is_in_step 7 || return 1
  press_ctrl_c || return 1
  # Otherwise the signal came too late to show anything.
  apart_is_in_step 7 || return 1
  while_apart_runs 600 apart_is_in_step 9 || return 1
  press_ctrl_c && apart_ends_with 300 130
}

stopped_services_wait() { services_are_noted && replicas_are control-plane host-context-controller 0; }

step_7() {
  if database_says canonical; then
    note 'The step is repeated, and the switch was made already. So the interruptions before it are not tried again.'
  else
    give_up_unfinished_switch
    settle
    check 'a Ctrl-C while the services stop ends the command' stop_while_services_stop
    check 'nothing is switched, and no pod is left' nothing_is_switched
    check 'what was stopped stays stopped, and the script knows what it was' stopped_services_wait
    check 'the command that gives the switch up starts the services again' owner_ends_with 0 start
    check 'all services run again' wait_for 300 services_run
    check 'nothing is switched, and no pod is left' nothing_is_switched
    check 'another Ctrl-C at the same place ends the command too' stop_while_services_stop
    check 'services are stopped again' stopped_services_wait
    check 'the same command goes on, and refuses to switch when a service came back before the last answer' \
      start_service_before_last_answer
    check 'nothing is switched, and no pod is left' nothing_is_switched
    check 'all services run again' wait_for 300 services_run
    check 'both administrators and the member can sign in with the old accounts' everybody_can_sign_in
    check 'a Ctrl-C while the switch is written does not count, and one after it ends the command' stop_after_switch
    check 'the installation is switched, and no pod is left' is_switched
  fi
  check 'the database and the release floor say unified accounts' installation_has canonical
  check 'the same command finishes the switch' finish_switch
  check 'all services run again, and the command left nothing in the cluster' wait_for 300 services_run
  check 'the command that only looks finds everything in order' owner_ends_with 0 status
  check 'the administrator and the member can sign in' both_can_sign_in
  check 'the file from before the switch can be read' old_file_is_there
  not_covered 'closing the ways in from outside, and that they stay closed: this cluster has no Ingress and no tunnel'
}

step_8() {
  local lost
  require_file_logins
  # A step that is repeated can find the services stopped, and the backup from before that.
  if services_are_noted; then
    lost="$(recall lost_file)"
    [ -n "$lost" ] || refuse 'the services are stopped, and there is no backup of this step.'
    note 'The step is repeated, and goes on with the backup of the first try.'
  else
    remember lost_file ''
    check 'the administrator and the member can sign in' both_can_sign_in
    check 'the member writes a file before the backup' write_file_in_new_folder
    remember kept_file "$FILE_ID"
    check 'a backup from after the switch is taken, and restores into an empty server' new_backup after-switch
    check 'the member writes a file after the backup' write_file_in_new_folder
    lost="$FILE_ID"
    remember lost_file "$lost"
    cp -- "$SECRETS/member-session" "$SECRETS/earlier-member-session"
    cp -- "$SECRETS/admin-session" "$SECRETS/earlier-admin-session"
  fi
  restore after-switch
  check 'the database and the release floor say unified accounts' installation_has canonical
  reopen
  check 'the services have their logins' change set-logins set_logins
  check 'the services start again, and the file system gets its logins' start_restored
  check 'the pods of recipes that have lost their access are deleted, as the command says' delete_recipe_hosts
  check 'all services run again, and the command left nothing in the cluster' wait_for 300 services_run
  check 'an administrator who was signed in before the restore is not any more' is_signed_out earlier-admin
  check 'a member who was signed in before the restore is not any more' is_signed_out earlier-member
  FILE_ID="$(recall kept_file)"
  check 'the file from before the backup can be read' member_reads 'first text'
  check 'the file from after the backup is not there' file_is_not_there "$lost"
  use_installation
  not_covered 'the rights that were taken away after the backup, which somebody has to find in the logs and take away again'
  not_covered 'the schedules of recipes that are gone, which somebody has to delete after a restore'
  not_covered 'new pods in place of the deleted ones of recipes: no recipe of this rehearsal has such a pod'
}
write_file_in_new_folder() { give_folder && member_writes_file; }

fresh_install() {
  FRESH=(env "CONTEXT=$PROFILE" "ALLOWED_CONTEXTS=$PROFILE" CONTROL_API_IMAGE_LABEL_SOURCE=docker
    bash "$REPO_ROOT/deploy/scripts/run-control-api-db-migration.sh" --overlay "$REPO_ROOT/deploy/overlays/minikube"
    --fresh-install "rehearsal-$RUN_ID")
}
# The database and what the cluster remembers about the accounts.
empty_installation() {
  stop_database_users && replace_volume || return 1
  kc -n control-plane delete configmap control-api-release-floor "$SERVICES_NOTE" --ignore-not-found
}
interrupt_fresh_install() {
  start_apart fresh-install "${FRESH[@]}" || return 1
  while_apart_runs 900 kill_migration_pod_quietly || return 1
  press_ctrl_c && apart_ends 300 && [ "$APART_STATUS" != 0 ]
}
kill_migration_pod_quietly() { kill_migration_pod >/dev/null 2>&1; }
setup_is_pending() {
  answers "canonical setup_pending rehearsal-$RUN_ID" \
    "SELECT concat_ws(' ', mode, setup_state, deployment_id) FROM identity_authority"
}
setup_is_offered() {
  ask control-api nobody GET /api/v1/admin/auth/capabilities 200 || return 1
  answer_text | jq -e '.identityMode == "canonical" and .setup == "pending"' >/dev/null
}
# shellcheck disable=SC2034 # admin_setup gets the names of the variables.
first_setup() {
  local pod FIRST_EMAIL FIRST_NAME='Rehearsal' FIRST_PASSWORD
  FIRST_PASSWORD="$(cat "$SECRETS/password")" && FIRST_EMAIL="$(cat "$SECRETS/admin-email")" || return 1
  pod="$(ready_pod control-plane app=control-api control-api)" || return 1
  admin_login_use_exec http://localhost:8090 kc -n control-plane exec -i "$pod" -c control-api --
  admin_setup FIRST_NAME FIRST_EMAIL FIRST_NAME FIRST_PASSWORD 2>"$PRIVATE/answer.error"
}
second_setup_is_refused() { ! first_setup && [ "$ADMIN_LOGIN_STATUS" = 409 ]; }
receipt_is_recorded() {
  local receipt
  receipt="$(floor_key identityReceiptId)" && [ -n "$receipt" ]
}

step_9() {
  fresh_install
  check 'the installation is emptied: a new volume, and no release floor' change empty-installation empty_installation
  check 'an install with unified accounts is interrupted while the pod of its migration runs' interrupt_fresh_install
  check 'the same command completes it' change fresh-install "${FRESH[@]}"
  check 'the database has unified accounts, and waits for the first setup' setup_is_pending
  check 'the services start on it' change start-fresh start_after_restore
  check 'control-api offers the first setup' wait_for 180 setup_is_offered
  check 'the first administrator is made' first_setup
  check 'nobody can do the setup a second time' second_setup_is_refused
  check 'the command that looks writes the receipt into the release floor' owner_ends_with 0 status
  check 'the receipt is there' receipt_is_recorded
  use_one_account_everywhere
  check 'a member was made' change make-member make_member
  check 'the member can sign in' sign_in_member
  check 'the member may run the workflow' change install-workflow install_workflow
  use_installation
  not_covered 'an install into a cluster that never had one: the namespaces, the Secrets and the volumes of the file system are those of the installation before'
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
