#!/bin/bash
# Runs the commands of control-api that need the database login of the owner. The
# services do not have that login, and the migration Job runs only the migration.
#
# The answer of a command names accounts by their id. So this script tells what the
# answer means, and does not print the answer itself.
#
# Not started through env: the one of Ubuntu 26.04 opens /dev/null in the place of a
# closed standard output, and a result that nobody can see would count as printed.
set -euo pipefail

# Copied to another number, because bash does not look at one that goes to itself.
if ! { : 5>&1; } 2>/dev/null; then
  printf '[owner-command] ERROR: the standard output is closed, and the result goes there. Nothing was done.\n' >&2 || true
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# With another language of the shell, or none, an older Ruby cannot read a name with an
# accent.
export RUBYOPT="-EUTF-8 ${RUBYOPT:-}"

usage() {
  cat >&2 <<'USAGE'
Usage:
  run-control-api-owner-command.sh --context <kube-context> --command <command> [options]

Commands:
  status    Say which administrator accounts this installation has, and whether the
            database and the release floor agree. It changes the database never, and
            the release floor in one case only: the database says unified accounts, and
            the release floor does not say it yet, or has no receipt yet.
  activate  Switch the installation from the old administrator accounts to unified
            accounts: docs/deploy/unified-accounts.md. Only a backup leads back. When it
            was interrupted, run it again: it goes on from where the installation is.
  recover   Make a member an administrator again when nobody can sign in:
            docs/deploy/production.md, "When no administrator can sign in".

Commands for a restore of the database, in this order, see
docs/deploy/control-database-backup.md:
  stop      Stop everything that uses the database, and remember how many replicas
            there were.
  prepare-reopen
            After the restore and the migration: end the workflow runs that are left in
            the cluster, and everything that the backup has brought back open.
  prepare-reactivation
            Only for a backup from before the switch or the first setup: take back what
            the release floor says about unified accounts.
  start     Start the services again as they were, when it is time. Also for somebody
            who gives up a switch that activate has begun. After the switch is made
            activate finishes it. It refuses while the database and the release floor
            do not agree.

Options for every command:
  --context     The kube-context of the installation. It is never taken from the
                current context.
  --deployment  The id of the installation. By default the one in the release floor, or
                a new one for a switch. With start --old-database it also goes back into
                a release floor that names none any more, if the database has the same.
  --external-database
                The database is not the control-postgres of the cluster. The login of
                its owner is in the Secret control-api-postgres-owner, see
                docs/deploy/production.md.

Options for recover:
  --email <address>  Of an active member. No account is created.
  --reset-password   Give them a new password too. It is asked for in a terminal, and is
                     otherwise the first line of the standard input.

Options for recover and prepare-reopen:
  --reason <text>    1 to 500 characters. It goes into the audit log, so no secret.

Options for a restore:
  --list             For prepare-reopen, in a terminal: also show the names and
                     addresses of all administrators and members.
  --replicas <service>=<count>
                     For stop, more than once: how many there were of a service that
                     somebody has stopped by hand before.
  --old-database     For start: the database is the one from before, nothing was
                     restored. It starts without waiting.

Options for activate:
  --login <name>        An administrator of now. The password is asked for in a
                        terminal, and is otherwise the first line of the standard input.
  --attestation <file>  attestation.json of docs/deploy/identity-migration.md.
  --approved-by <text>  Who decides about this switch. It stays in the database. No
                        address.
  --handover settled|not_applicable
  --handover-reference <text>
                        Whether somebody was about to get the installation handed over,
                        and where that is recorded.
  --reviewed-addresses <digest>
                        From the rehearsal, once somebody has looked at the addresses
                        that it lists.
  --label-source registry|docker
                        Where the labels of the images are read, as in
                        check-control-api-release-floor.sh. By default registry.
  --dry-run             A rehearsal: it stops and switches nothing.

Exit codes:
  0  Done, and the result was printed.
  1  It failed, or was refused, or its result could not be printed. The last lines say
     what is true now, and what to do next.
  2  The call is wrong. Nothing was done.
  5  The database does not fit together, or not with the release floor.
  129, 130, 131, 141, 143
     It was interrupted, with 141 because the program that its output goes to has ended.
     The last lines say what is true now.
USAGE
  exit 2
}

note() {
  printf '[owner-command] %s\n' "$*" >&2
}

die() { # <exit code> <line> ...
  local code="$1" line
  shift
  note "ERROR: $1"
  shift
  for line in "$@"; do note "$line"; done
  exit "$code"
}

# tell <line> ...: prints a result. One that nobody can see is no success, also when
# everything is done. Then it goes where the notes go, and the run ends.
tell() {
  local line shown=yes
  trap '' PIPE # Here a reader that is gone is an error, and not the end.
  printf '%s\n' "$@" 2>/dev/null || shown=''
  catch_signals
  [ -z "$shown" ] || return 0
  # bash 3.2 keeps the start of it for whatever is printed next.
  printf '\n' >/dev/null || true
  note "ERROR: the standard output did not take the result. It is:"
  for line in "$@"; do note "  $line"; done
  note "The same command can run again and prints it again. That does no harm."
  exit 1
}

CONTEXT=""
COMMAND=""
DEPLOYMENT=""
DATABASE=in-cluster
LOGIN=""
ATTESTATION=""
APPROVED_BY=""
HANDOVER=""
HANDOVER_REFERENCE=""
REVIEWED_ADDRESSES=""
LABEL_SOURCE=""
DRY_RUN=""
EMAIL=""
REASON=""
RESET_PASSWORD=""
LIST=""
OLD_DATABASE=""
REPLICAS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --context | --command | --deployment | --login | --attestation | --approved-by | --handover | \
      --handover-reference | --reviewed-addresses | --label-source | --email | --reason | --replicas)
      [ "$#" -ge 2 ] && [ -n "$2" ] || usage
      case "$1" in
        --context) CONTEXT="$2" ;;
        --command) COMMAND="$2" ;;
        --deployment)
          # control-api/src/deploymentId.ts has the same form.
          [[ "$2" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || usage
          DEPLOYMENT="$2"
          ;;
        --email) EMAIL="$2" ;;
        --reason) REASON="$2" ;;
        --replicas)
          [[ "$2" =~ ^[a-z-]+=[0-9]{1,3}$ ]] || usage
          REPLICAS+=("$2")
          ;;
        --login) LOGIN="$2" ;;
        --attestation) ATTESTATION="$2" ;;
        --approved-by) APPROVED_BY="$2" ;;
        --handover)
          case "$2" in settled | not_applicable) HANDOVER="$2" ;; *) usage ;; esac
          ;;
        --handover-reference) HANDOVER_REFERENCE="$2" ;;
        --reviewed-addresses)
          [[ "$2" =~ ^[0-9a-f]{64}$ ]] || usage
          REVIEWED_ADDRESSES="$2"
          ;;
        --label-source)
          case "$2" in registry | docker) LABEL_SOURCE="$2" ;; *) usage ;; esac
          ;;
      esac
      shift 2
      ;;
    --external-database)
      DATABASE=external
      shift
      ;;
    --dry-run | --reset-password | --list | --old-database)
      case "$1" in
        --dry-run) DRY_RUN=yes ;;
        --reset-password) RESET_PASSWORD=yes ;;
        --list) LIST=yes ;;
        --old-database) OLD_DATABASE=yes ;;
      esac
      shift
      ;;
    *) usage ;;
  esac
done
if [ -z "$CONTEXT" ]; then
  note "ERROR: --context is missing. Name the kube-context of the installation."
  usage
fi
needs() { # <option> <value> ...
  while [ "$#" -gt 0 ]; do
    [ -n "$2" ] || {
      note "ERROR: $1 is missing."
      usage
    }
    shift 2
  done
}

# The address and the reason go to the pod as one line each.
case "$EMAIL$REASON" in
  *$'\n'* | *$'\r'*)
    note "ERROR: --email and --reason take one line."
    usage
    ;;
esac

# An option of another command is a mistake, and must not seem to count.
SWITCH_OPTIONS="$LOGIN$ATTESTATION$APPROVED_BY$HANDOVER$HANDOVER_REFERENCE$REVIEWED_ADDRESSES$LABEL_SOURCE$DRY_RUN"
[ "$COMMAND" = activate ] || [ -z "$SWITCH_OPTIONS" ] || usage
[ "$COMMAND" = recover ] || [ -z "$EMAIL$RESET_PASSWORD" ] || usage
[ "$COMMAND" = prepare-reopen ] || [ -z "$LIST" ] || usage
[ "$COMMAND" = stop ] || [ "${#REPLICAS[@]}" = 0 ] || usage
[ "$COMMAND" = start ] || [ -z "$OLD_DATABASE" ] || usage
case "$COMMAND" in
  status | stop | start | prepare-reactivation) [ -z "$REASON" ] || usage ;;
  prepare-reopen) needs --reason "$REASON" ;;
  recover) needs --email "$EMAIL" --reason "$REASON" ;;
  activate)
    [ -z "$REASON" ] || usage
    needs --login "$LOGIN" --attestation "$ATTESTATION" --approved-by "$APPROVED_BY" \
      --handover "$HANDOVER" --handover-reference "$HANDOVER_REFERENCE"
    ;;
  *) usage ;;
esac
LABEL_SOURCE="${LABEL_SOURCE:-registry}"

# shellcheck source=deploy/scripts/lib/control-api-owner-pod.sh
source "${SCRIPT_DIR}/lib/control-api-owner-pod.sh"
# shellcheck source=deploy/scripts/lib/control-api-owner-services.sh
source "${SCRIPT_DIR}/lib/control-api-owner-services.sh"
# shellcheck source=deploy/scripts/lib/control-plane-exposure.sh
source "${SCRIPT_DIR}/lib/control-plane-exposure.sh"
# shellcheck source=deploy/scripts/lib/control-api-owner-switch.sh
source "${SCRIPT_DIR}/lib/control-api-owner-switch.sh"
# shellcheck source=deploy/scripts/lib/control-api-owner-recovery.sh
source "${SCRIPT_DIR}/lib/control-api-owner-recovery.sh"
# shellcheck source=deploy/scripts/lib/control-api-owner-restore.sh
source "${SCRIPT_DIR}/lib/control-api-owner-restore.sh"

# What a person types comes from here. No program that this script starts may read it.
# A closed one is like one that has ended.
{ : 5<&0; } 2>/dev/null || exec </dev/null
exec 3<&0 </dev/null

IMAGES=()
SECRET=''
PRIVATE=''
FORWARD=''
# What is true and what to do when the run ends here. Empty for a command that changes
# nothing: its last lines say it.
WHERE_TRUE=''
WHERE_NEXT=''

# Ctrl-C ends a program such as `tee` first. Then the last lines go to the terminal itself.
last_note() {
  printf '[owner-command] %s\n' "$1" >&2 2>/dev/null && return 0
  printf '\n' >/dev/null
  { printf '[owner-command] %s\n' "$1" >/dev/tty; } 2>/dev/null
}

# The pod goes at every end. A second Ctrl-C must not stop that, nor a note that nobody
# can see.
finish_run() {
  local code=$?
  set +e
  trap '' INT TERM HUP QUIT PIPE
  trap - EXIT
  close_control_ui
  owner_pod_stop "$CONTEXT" || true # It has said what to do, and the result stays the result.
  [ -z "$PRIVATE" ] || rm -rf "$PRIVATE"
  if [ "$code" != 0 ] && [ -n "$WHERE_TRUE" ]; then
    last_note ""
    last_note "It has stopped here. What is true now: $WHERE_TRUE"
    last_note "What to do next: $WHERE_NEXT"
  fi
  exit "$code"
}

catch_signals() {
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 131' QUIT
  # Without it bash 5 would end at once, and leave the pod behind. It would do the same
  # when the signal came a second time, for the line that is not printed yet.
  trap 'trap "" PIPE; exit 141' PIPE
  trap 'exit 143' TERM
}

# again <command>: how to call this script for it.
again() {
  printf '%s --context %q --command %s%s' "deploy/scripts/run-control-api-owner-command.sh" "$CONTEXT" "$1" \
    "$([ "$DATABASE" = in-cluster ] || printf ' --external-database')"
}

# ask <answer> <question>: succeeds only when exactly this is typed.
ask() {
  local typed=''
  printf '[owner-command] %s ' "$2" >&2
  IFS= read -r typed <&3 || true
  [ -t 3 ] || printf '\n' >&2
  [ "$typed" = "$1" ]
}

# Sets SECRET, without showing it. In bash 3.2 `read -u 3` would show it.
read_secret() { # <question>
  SECRET=''
  if [ -t 3 ]; then
    printf '[owner-command] %s' "$1" >&2
    IFS= read -rs SECRET <&3 || true
    printf '\n' >&2
  else
    IFS= read -r SECRET <&3 || true
  fi
}

# value_of <JSON> <key>: prints the value, and nothing for null or a missing key. Fails
# when the text is not one JSON object.
value_of() {
  printf '%s' "$1" | ruby -rjson -e '
    object = JSON.parse(STDIN.read) rescue nil
    abort("[owner-command] The answer is not the JSON that was expected.") unless object.is_a?(Hash)
    value = object[ARGV.fetch(0)]
    puts value.is_a?(Array) ? value.join(", ") : value.to_s
  ' "$2"
}

floor_deployment() {
  kubectl --context="$CONTEXT" -n control-plane get configmap control-api-release-floor \
    --ignore-not-found -o 'jsonpath={.data.deploymentId}'
}

# compare_floor [--deployment <id> [--receipt <id>]]: prints the code of the guard.
compare_floor() {
  bash "${SCRIPT_DIR}/check-control-api-release-floor.sh" --context "$CONTEXT" \
    --namespace control-plane --identity-keys check "$@"
}

# ask_status <deployment id>: sets ANSWER. The pod has to run.
ask_status() {
  local code=0
  ANSWER="$(owner_pod_exec "$CONTEXT" activateUnifiedIdentity.js --deployment "$1" --status </dev/null)" || code=$?
  # 5 is an answer too: the database does not fit together.
  case "$code" in 0 | 5) [ -z "$(value_of "$ANSWER" status)" ] || return 0 ;; esac
  note "ERROR: the database gave no answer (exit code $code). The lines above say why."
  return 1
}

no_status() {
  die 1 "nobody knows where this installation stands. This question has changed nothing." \
    "Start and stop nothing. Run this again when the reason above is gone."
}

# look_at_database <deployment id, or empty>: starts the pod and leaves it running. Sets
# LOOK_STATUS (not_activated, activated or installed), LOOK_DEPLOYMENT and LOOK_RECEIPT.
# Ends the run when nobody knows, or when the database does not fit together.
look_at_database() {
  local id="$1"
  if [ -z "$id" ]; then
    id="$(floor_deployment)" || no_status
  fi
  owner_pod_start "$CONTEXT" "$DATABASE" || no_status
  # Old accounts have no id. The question needs one, and the answer has the real one.
  ask_status "${id:-not-known-yet}" || no_status
  LOOK_DEPLOYMENT="$(value_of "$ANSWER" deploymentId)"
  if [ -z "$id" ] && [ -n "$LOOK_DEPLOYMENT" ]; then
    note "The release floor names no deployment, but the database does: $LOOK_DEPLOYMENT. Asking again with that id."
    id="$LOOK_DEPLOYMENT"
    ask_status "$id" || no_status
  fi
  LOOK_STATUS="$(value_of "$ANSWER" status)"
  LOOK_RECEIPT="$(value_of "$ANSWER" receiptId)"
  case "$LOOK_STATUS" in not_activated | activated | installed) return 0 ;; esac
  # The last line repeats the options, but not an id that is wrong.
  [ "$LOOK_DEPLOYMENT" = "$id" ] || WHERE_NEXT="${WHERE_NEXT/ --deployment $id/ --deployment <id>}"
  die 5 "the database does not fit together ($LOOK_STATUS)." \
    "Missing: $(value_of "$ANSWER" missing)" "Unexpected: $(value_of "$ANSWER" unexpected)" \
    "Its deployment is ${LOOK_DEPLOYMENT:-not named}, and the question was about ${id:-no certain one}." \
    "If these differ, this may be the database of another installation." \
    "Start and stop nothing, and find out why first. This question has changed nothing."
}

# Says what look_at_database has found, and compares it with the release floor. Sets
# FLOOR_SAYS to the code of the guard.
tell_status() {
  local expected=()
  if [ "$LOOK_STATUS" = not_activated ]; then
    tell 'The installation has the old administrator accounts. It was not switched to unified accounts.'
  else
    if [ "$LOOK_STATUS" = activated ]; then
      tell 'The installation was switched to unified accounts. Only a backup leads back.'
    else
      tell 'The installation began with unified accounts. There is nothing to switch.'
    fi
    tell "Deployment: $LOOK_DEPLOYMENT" "Receipt: ${LOOK_RECEIPT:-none yet, the first setup is not done}"
    expected=(--deployment "$LOOK_DEPLOYMENT")
    [ -z "$LOOK_RECEIPT" ] || expected+=(--receipt "$LOOK_RECEIPT")
  fi
  FLOOR_SAYS="$(compare_floor ${expected[@]+"${expected[@]}"})" || true # The code says it.
  case "$FLOOR_SAYS" in
    identity_keys_match) tell 'The release floor says the same.' ;;
    receipt_missing)
      tell 'The release floor names the same deployment, but no receipt yet. Administrators can sign in.'
      ;;
    identity_keys_missing | identity_keys_unexpected | deployment_mismatch | receipt_mismatch)
      note "The release floor does not say the same as the database ($FLOOR_SAYS), see above."
      note "While they differ, control-api lets no administrator in."
      ;;
    *)
      die 1 "the release floor could not be read or is damaged (${FLOOR_SAYS:-no answer}), see above." \
        "So nobody knows whether it says the same as the database. Nothing was changed."
      ;;
  esac
}

floors_differ() {
  case "$FLOOR_SAYS" in identity_keys_match | receipt_missing) return 1 ;; esac
}

administrators_may_sign_in() {
  ! floors_differ || die 5 "no administrator can sign in like this. Nothing was changed." "$(how_they_agree)"
}

# What brings the release floor and the database together, while services are stopped.
how_they_agree() {
  if [ "$NOTE_COMMAND" = activate ]; then
    echo "The switch was interrupted. Run activate again, it finishes it."
  elif [ -z "$OLD_DATABASE" ] && restore_is_not_safe; then
    echo "First make the restored database safe: $(again prepare-reopen) --reason <text>"
  elif [ "$FLOOR_SAYS" = identity_keys_missing ] && [ -z "$LOOK_RECEIPT" ]; then
    echo "This database had no first setup yet, and no command here writes a release floor for that. Put back the one that was kept next to a backup: \"What the backup does not cover\" in docs/deploy/control-database-backup.md."
  elif [ "$FLOOR_SAYS" = identity_keys_missing ]; then
    echo "This writes into the release floor what the database says: $(again status)"
  else
    echo "The backup is older than what the release floor says. This puts it back: $(again prepare-reactivation)"
  fi
}

# What to do when status could not write the release floor.
after_no_write() { # <code of the guard>
  if [ "$1/$LOOK_STATUS" = entries_missing/activated ]; then
    if [ "$NOTE_COMMAND" = restore ]; then
      echo "Something else has set the release floor back to before the switch. Pause it, and put back the release floor that was kept next to the backup."
    else
      echo "Something else has set the release floor back to before the switch. Pause it, then run activate again: it writes everything that is missing."
    fi
  else
    echo "Run this again when the reason above is gone."
  fi
}

# Sets FLOOR_SAYS to the good end, or ends the run.
write_what_is_missing() {
  local reason
  note "Writing what is missing into the release floor."
  reason="$(bash "${SCRIPT_DIR}/check-control-api-release-floor.sh" --context "$CONTEXT" \
    --namespace control-plane --identity-keys write \
    --deployment "$LOOK_DEPLOYMENT" --receipt "$LOOK_RECEIPT")" ||
    # The answer can be lost after the write.
    [ "$(compare_floor --deployment "$LOOK_DEPLOYMENT" --receipt "$LOOK_RECEIPT")" = identity_keys_match ] ||
    die "$([ "$FLOOR_SAYS" = receipt_missing ] && echo 1 || echo 5)" \
      "the release floor could not be written (${reason:-no answer}), see above." "$(after_no_write "$reason")"
  tell 'The release floor says the same now.'
  FLOOR_SAYS=identity_keys_match
}

run_status() {
  local since
  look_at_database "$DEPLOYMENT"
  services_read_note "$CONTEXT" || exit 1
  tell_status
  case "$FLOOR_SAYS" in
    # prepare-reopen refuses such a database, and must not find its id in the floor later.
    identity_keys_missing) ! restore_is_not_safe || floor_names_no_deployment 5 "Nothing was changed." ;;
  esac
  case "$FLOOR_SAYS" in
    # After a switch that was cut off, or after a first setup.
    identity_keys_missing | receipt_missing)
      [ -z "$LOOK_RECEIPT" ] || restore_is_not_safe || write_what_is_missing
      ;;
  esac
  ! floors_differ || die 5 "the release floor and the database do not agree. Nothing was changed." \
    "After a restore see \"After a restore\" in docs/deploy/control-database-daily-backup.md."
  # Without the time a run has ended while it stopped them, or before.
  since="Services are stopped, since $NOTE_STOPPED_AT."
  [ -n "$NOTE_STOPPED_AT" ] || since="A run was interrupted before all services were stopped. Some of them may run."
  case "$NOTE_COMMAND/$LOOK_STATUS" in
    activate/not_activated)
      tell "$since To go on with the switch, run activate again. To give it up:" \
        "  $(again start)"
      ;;
    activate/*) tell "$since Run activate again, it finishes the switch and starts them." ;;
    restore/*) tell "This is for a restore. $since The last command of the restore is:" "  $(again start)" ;;
  esac
}

run_start() {
  services_read_note "$CONTEXT" || exit 1
  [ -n "$NOTE_COMMAND" ] ||
    die 1 "there is no note about stopped services, so nothing was started." \
      "This script has nothing left to start. If a service has 0 replicas, somebody else has stopped it." \
      "To look: kubectl --context $(owner_pod_quoted "$CONTEXT") get deployments --all-namespaces"
  if [ "$NOTE_COMMAND" = restore ]; then
    here 'Services are stopped, or some of them.' \
      "Run this again when the reason above is gone: $(again start)${OLD_DATABASE:+ --old-database}${DEPLOYMENT:+ --deployment $DEPLOYMENT}"
    check_restore_is_finished
  elif [ -n "$OLD_DATABASE" ]; then
    die 2 "--old-database is only for a restore, and none has begun. Nothing was started."
  fi
  look_at_database "$DEPLOYMENT"
  owner_pod_stop "$CONTEXT" || die 1 "the pod of the question may still be there, see above. Nothing was started."
  tell_status
  if [ -n "$OLD_DATABASE" ] && [ -n "$LOOK_RECEIPT" ] && [ "$FLOOR_SAYS" = identity_keys_missing ]; then
    write_floor_of_old_database
  fi
  ! floors_differ || die 5 "nothing was started: with these services no administrator could sign in." "$(how_they_agree)"
  [ "$NOTE_COMMAND/$LOOK_STATUS" != activate/activated ] ||
    die 1 "nothing was started: the switch is made, and activate finishes it." \
      "Run activate again. It looks at the images that are deployed first, and then starts the services."
  here 'Services may still be stopped.' "Run the same command again when the reason above is gone. It goes on from there."
  local floor=()
  [ "$LOOK_STATUS" = not_activated ] || floor=("$LOOK_DEPLOYMENT" "$LOOK_RECEIPT")
  [ "$FLOOR_SAYS" != receipt_missing ] || floor=("$LOOK_DEPLOYMENT" "")
  if [ "$NOTE_COMMAND" = restore ] && [ -z "$OLD_DATABASE" ]; then
    start_after_restore "${floor[0]:-}" "${floor[1]:-}"
  else
    start_services "${floor[0]:-}" "${floor[1]:-}" || exit 1
  fi
  here '' ''
  tell 'The services are started again as they were before they were stopped.' \
    'Look whether you can sign in. Then open the ways in, and turn automatic deploys on again.'
}

trap finish_run EXIT
catch_signals
"run_${COMMAND//-/_}"
