#!/usr/bin/env bash
# Makes a member an administrator again when nobody can sign in to Control UI. Part of
# run-control-api-owner-command.sh, which sources this file.

recovery_reason() { # <code>
  case "$1" in
    legacy_accounts) echo 'This installation has no unified accounts, so members do not administer it.' ;;
    setup_pending) echo 'There was no first administrator yet. Do the first setup, see docs/deploy/production.md.' ;;
    authority_unverifiable) echo 'The record of the accounts in the database is missing or damaged. Restore the backup.' ;;
    deployment_mismatch) echo 'STOP: this is the database of another installation. Find out which one, and do not try another id.' ;;
    account_rules_not_in_force) echo 'The migrations in the database are not complete. Run them again.' ;;
    user_not_found) echo 'No member has this address. Check how it is written.' ;;
    user_retired) echo 'The member was removed. Take another one.' ;;
    *) echo 'This script does not know this reason. Is it older than the control-api that is deployed?' ;;
  esac
}

run_recover() {
  local id code=0 outcome refusal first='' call
  id="$(floor_deployment)" || die 1 "the release floor could not be read. Nothing was changed."
  # The id must not come from the database: the comparison of the two is what protects.
  if [ -n "$DEPLOYMENT" ] && [ -n "$id" ] && [ "$DEPLOYMENT" != "$id" ]; then
    die 5 "the release floor names the deployment $id, and not $DEPLOYMENT. Nothing was changed."
  fi
  id="${DEPLOYMENT:-$id}"
  [ -n "$id" ] || die 1 "the release floor names no deployment. Nothing was changed." \
    "The installation has no unified accounts, or a switch was interrupted. This says which:" "  $(again status)"
  services_read_note "$CONTEXT" || exit 1
  if [ "$NOTE_COMMAND" = restore ] && [ -z "$NOTE_REOPENED_AT" ]; then
    die 1 "a restore of the database is not finished. Nothing was changed." \
      "What was open at the backup would be open again. Do this first: $(again prepare-reopen) --reason <text>"
  fi
  call=(--deployment "$id")
  if [ -n "$RESET_PASSWORD" ]; then
    if [ -t 3 ]; then
      read_secret 'New password of the member, 8 to 256 characters: '
      first="$SECRET"
      read_secret 'The same once more: '
      [ "$SECRET" = "$first" ] || die 1 "the two passwords are not the same. Nothing was changed."
      first=''
    else
      read_secret ''
    fi
    [ -n "$SECRET" ] || die 1 "no password was given. Nothing was changed."
    call+=(--reset-password)
  fi
  owner_pod_start "$CONTEXT" "$DATABASE" || die 1 "the command did not run. Nothing was changed."
  # printf is part of bash, so the password is in no list of processes.
  ANSWER="$({ printf '%s\n' "$EMAIL" "$REASON" && { [ -z "$SECRET" ] || printf '%s\n' "$SECRET"; }; } |
    owner_pod_exec_personal "$CONTEXT" recoverAdministrator.js '--email --reason' "${call[@]}")" || code=$?
  SECRET=''
  outcome="$(value_of "$ANSWER" outcome 2>/dev/null)" || outcome=''
  case "$code/$outcome" in
    0/changed)
      tell 'The member is an administrator now. Their earlier sessions in Control UI have ended.' \
        ${RESET_PASSWORD:+'They can sign in at once with the new password.'}
      ;;
    0/already) tell 'The member was an administrator already. Nothing was changed.' ;;
    3/refused)
      refusal="$(value_of "$ANSWER" code)"
      die 1 "the member was not changed ($refusal)." "$(recovery_reason "$refusal")"
      ;;
    2/*) die 1 "the address, the reason or the password is not in its form, see above. Nothing was changed." ;;
    *)
      die 1 "nobody knows whether the member was changed (exit code $code), see above." \
        "Run the same command again. It is right in both cases, and brings the member to the state that you want."
      ;;
  esac
}
