#!/usr/bin/env bash
# Stops the services for a restore of the control database, makes the restored database
# safe, and starts them again. Part of run-control-api-owner-command.sh, which sources
# this file. docs/deploy/control-database-backup.md has the whole order.

# How long what the services gave out stays valid, unless a setting says more. No command
# can end it, and control-api exchanges it for new access as soon as it runs.
RESTORE_LONGEST_ACCESS_SECONDS=3600
RESTORE_MARGIN_SECONDS=300

restore_reason() { # <code>
  case "$1" in
    connections_open) echo 'Somebody is connected to the database. Stop it, and wait until its pods are gone: without a connection it can open one later.' ;;
    schema_not_current) echo 'The migrations are not those of the control-api that is deployed. Run the migration, step 4 of the restore.' ;;
    deployment_mismatch) echo 'STOP: this is the database of another installation. Do not try another id. Restore the right backup.' ;;
    record_missing) echo 'The record of the accounts is gone. Restore another backup.' ;;
    record_inconsistent) echo 'The record of the accounts does not fit together. The release floor keeps its keys. Restore another backup.' ;;
    *) switch_reason "$1" ;;
  esac
}

tell_restore_reasons() { # <JSON>
  local code known
  while IFS=$'\t' read -r code known; do
    [ -n "$code" ] || continue
    note "- $code${known:+ [$known]}"
    note "    $(restore_reason "$code")"
  done < <(reasons_of "$1")
}

# Prints two lines: the longest time in seconds for which access from before the stop is
# valid, and the settings that decide about it and cannot be read here. It reads those in
# a Deployment, and in a ConfigMap that the Deployment takes as a whole.
longest_access() {
  local place deployment map all=''
  for place in control-plane/control-api rpc-proxy/rpc-proxy; do
    deployment="$(services_kubectl "$CONTEXT" "${place%/*}" get deployment "${place#*/}" --ignore-not-found -o json)" || return 1
    [ -n "$deployment" ] || continue
    for map in $(printf '%s' "$deployment" | ruby -rjson -e '
      JSON.parse(STDIN.read).dig("spec", "template", "spec", "containers").each { |one|
        (one["envFrom"] || []).each { |from| puts from.dig("configMapRef", "name") } }
    '); do
      map="$(services_kubectl "$CONTEXT" "${place%/*}" get configmap "$map" --ignore-not-found -o json)" || return 1
      all="$all${map:+$map,}"
    done
    all="$all$deployment,"
  done
  printf '[%s]' "${all%,}" | ruby -rjson -e '
    seconds = { "WORKFLOW_APPROVAL_REFRESH_TTL_SEC" => 1, "CONTROL_API_GFS_TOKEN_TTL_SECONDS" => 1,
      "RPC_PROXY_DESKTOP_COOKIE_MAX_AGE_MS" => 1000 }
    longest, unknown = Integer(ARGV[0]), []
    JSON.parse(STDIN.read).each do |object|
      settings = object["data"] || object.dig("spec", "template", "spec", "containers")
        .flat_map { |one| one["env"] || [] }.to_h { |one| [one["name"], one["value"]] }
      settings.each do |name, value|
        next unless seconds.key?(name)
        value.to_s.match?(/\A\d+\z/) ? longest = [longest, value.to_i / seconds[name]].max : unknown << name
      end
    end
    puts longest, unknown.uniq.join(" ")
  ' "$RESTORE_LONGEST_ACCESS_SECONDS"
}

# Sets START_AT to the time from which control-api may start, and START_MINUTES to the
# minutes until then: 0 when it is over.
read_start_time() {
  local found unknown
  found="$(longest_access)" || die 1 "the settings of the services could not be read, see above."
  unknown="$(sed -n 2p <<<"$found")"
  [ -z "$unknown" ] || note "WARNING: this script cannot read the value of $unknown. If it is more than an hour, wait longer than it says."
  found="$(ruby -rtime -e '
    at = Time.iso8601(ARGV[0]) + Integer(ARGV[1]) + Integer(ARGV[2])
    puts at.utc.strftime("%Y-%m-%dT%H:%M:%SZ"), [((at - Time.now) / 60).ceil, 0].max
  ' "$NOTE_STOPPED_AT" "$(sed -n 1p <<<"$found")" "$RESTORE_MARGIN_SECONDS")"
  START_AT="$(sed -n 1p <<<"$found")"
  START_MINUTES="$(sed -n 2p <<<"$found")"
}

# ---- stop ----

# counts_before <counts that are now>: replaces what is 0 by what the person says. When
# control-api is stopped already, somebody has done it by hand, and only they know.
counts_before() {
  local service given count found stopped=''
  case "$1" in *control-plane/control-api=0*) stopped=yes ;; esac
  for given in ${REPLICAS[@]+"${REPLICAS[@]}"}; do
    found=''
    for service in $1; do [ "${service#*/}" != "${given%%=*}=0" ] || found=yes; done
    [ -n "$stopped" ] && [ -n "$found" ] ||
      die 2 "--replicas ${given%%=*} is only for a service that somebody has stopped before this script. Nothing was stopped."
  done
  for service in $1; do
    count="${service#*=}"
    if [ -n "$stopped" ] && [ "$count" = 0 ]; then
      count=''
      for given in ${REPLICAS[@]+"${REPLICAS[@]}"}; do
        [ "${service#*/}" != "${given%%=*}=0" ] || count="${given#*=}"
      done
      [ -n "$count" ] || die 1 "control-api is stopped already, and no note says how many replicas there were." \
        "Say it for every service that has 0 replicas now, and 0 for one that never ran. Missing: ${service#*/}" \
        "For example: --replicas control-api=2 --replicas workflow-recipes=1"
    fi
    printf '%s=%s\n' "${service%=*}" "$count"
  done
}

run_stop() {
  local counts
  here 'Nothing was stopped by this run.' 'Run the same command again when the reason above is gone.'
  owner_pod_clear_name "$CONTEXT" || exit 1
  services_read_note "$CONTEXT" || exit 1
  if [ -z "$NOTE_COMMAND" ]; then
    services_to_stop "$CONTEXT" || exit 1
    counts="$(counts_before "$SERVICES_COUNTS")" || exit $?
    # shellcheck disable=SC2086 # One service for each argument.
    services_write_note "$CONTEXT" restore $counts || die 1 "the note about the services could not be written, see above."
    services_read_note "$CONTEXT" || exit 1
  else
    services_look_for_others "$CONTEXT" || die 1 "the services could not be read, see above."
  fi
  if [ "$NOTE_COMMAND" = activate ]; then
    # Only the backup leads back from a switch, so there has to be a way from here.
    note "A switch to unified accounts has stopped services and is not finished."
    note "To finish it, run activate again. To give it up before the switch is written: $(again start)"
    ask yes "To restore a backup instead, type yes:" ||
      die 1 "the switch is not finished, so no restore was begun."
    services_add_to_note "$CONTEXT" command restore || die 1 "the note about the services could not be written, see above."
  fi
  # This begins a restore, so what an earlier one has made safe does not count any more.
  if [ -n "$NOTE_REOPENED_AT" ]; then
    services_add_to_note "$CONTEXT" reopenedAt '' || die 1 "the note about the services could not be written, see above."
  fi
  here 'Services are stopped, or some of them. The database is as it was.' \
    "Run the same command again. To give up and only start them: $(again start) --old-database"
  note "Stopping everything that uses the database. Up to 5 minutes."
  services_stop "$CONTEXT" || die 1 "the services did not all stop, see above."
  read_start_time
  tell "Everything that uses the database is stopped, since $NOTE_STOPPED_AT." \
    "After a restore control-api does not start before $START_AT." \
    'Go on with step 2 of the restore: docs/deploy/control-database-backup.md' \
    "To start the services with the old database instead: $(again start) --old-database"
}

# ---- what both preparations need ----

restore_is_stopped() {
  local left
  services_read_note "$CONTEXT" || exit 1
  [ "$NOTE_COMMAND" = restore ] && [ -n "$NOTE_STOPPED_AT" ] ||
    die 1 "the services are not stopped for a restore." "Do that first: $(again stop)"
  services_look_for_others "$CONTEXT" || die 1 "the services could not be read, see above."
  left="$(services_patiently services_running "$CONTEXT" "${SERVICES_APPS[@]}")" || die 1 "the pods could not be read, see above."
  [ -z "$left" ] || die 1 "these pods run again: $(printf '%s' "$left" | tr '\n' ' ')" \
    "They can write into the restored database, and give out new access. Stop them again: $(again stop)"
}

# open_runs: one line for each run of this installation that has not ended, with its
# namespace, its name, its phase, and "deleted" when it is only waiting for its end. Never
# a recipe: only a run has this label. RUNS_PLACE says where the runs are. When nobody
# knows it, these are the runs of the whole cluster: without any, there is none of ours.
open_runs() {
  local where="--namespace=$RUNS_PLACE"
  case "$RUNS_PLACE" in '?'*) where=--all-namespaces ;; esac
  kubectl --context="$CONTEXT" get workflowrecipes.clerum.io "$where" \
    -l clerum.io/workflow-run-id -o json | ruby -rjson -e '
    JSON.parse(STDIN.read).fetch("items").each do |run|
      about = run["metadata"]
      next unless (about["labels"] || {})["clerum.io/workflow-run-id"]
      phase = run.dig("status", "workflowExecution", "phase").to_s
      next if %w[completed failed cancelled].include?(phase)
      puts [about["namespace"], about["name"], phase.empty? ? "unknown" : phase,
        about["deletionTimestamp"] ? "deleted" : "open"].join(" ")
    end
  '
}

end_open_runs() {
  local runs open namespace name phase state
  RUNS_PLACE="$(services_patiently services_runs_place "$CONTEXT")" ||
    die 1 "the Deployment workflow-recipes could not be read, see above."
  runs="$(open_runs)" || die 1 "the workflow runs could not be read, see above."
  [ -n "$runs" ] || return 0
  case "$RUNS_PLACE" in
    '?'*)
      note "These workflow runs have not ended, and nobody knows whether they are of this installation:"
      while read -r namespace name phase state; do note "  $namespace/$name ($phase)"; done <<<"$runs"
      die 1 "this script cannot read which namespace workflow-recipes uses for its runs: ${RUNS_PLACE#\? }. Nothing was deleted." \
        "The Deployment control-plane/workflow-recipes needs CLERUM_SANDBOX_NAMESPACE as a plain value, and stays at" \
        "0 replicas. Or somebody has to run this who may read it."
      ;;
  esac
  open="$(grep ' open$' <<<"$runs" || true)"
  if [ -n "$open" ]; then
    note "These workflow runs have not ended. They would go on with the rights from before the restore:"
    while read -r namespace name phase state; do note "  $namespace/$name ($phase)"; done <<<"$open"
    ask yes "Delete these runs and their pods? Their recipes stay. Type yes:" ||
      die 1 "the runs were not deleted, so the database was not made safe either."
  fi
  while read -r namespace name phase state; do
    if [ "$state" = open ]; then
      kubectl --context="$CONTEXT" --namespace="$namespace" delete workflowrecipes.clerum.io "$name" \
        --ignore-not-found --wait=false >&2 </dev/null || die 1 "the run $namespace/$name could not be deleted, see above."
    fi
    kubectl --context="$CONTEXT" --namespace="$namespace" delete pods \
      -l "clerum.io/recipe=$name,clerum.io/managed-by=wrc" --timeout=120s >&2 </dev/null ||
      die 1 "the pods of the run $namespace/$name could not be deleted, see above."
  done <<<"$runs"
}

# ---- prepare-reopen ----

# What the command has ended, and who is there. Names and addresses only in a terminal, so
# this does not go through `tell`. Ruby would end well without the flush, also when
# nobody can see the text.
tell_reopened() { # <JSON>
  printf '%s' "$1" | ruby -rjson -e '
    answer = JSON.parse(STDIN.read)
    ended = (answer["ended"] || {}).reject { |_, count| count.to_i.zero? }
    puts "All sessions have ended. Everybody signs in again."
    puts "Was open and has ended: #{ended.map { |what, count| "#{what} #{count}" }.join(", ")}" unless ended.empty?
    puts "Schedules that go on with their next time: #{answer["movedSchedules"]}" if answer["movedSchedules"].to_i.positive?
    %w[administrators members].each do |group|
      people = answer[group] || []
      states = people.group_by { |one| one["state"] }.map { |state, list| "#{list.size} #{state}" }
      puts "#{group.capitalize}: #{states.empty? ? "none" : states.join(", ")}"
      next unless ARGV[0] == "yes"
      people.each { |one| puts "  #{one["state"]}  #{one["name"]}  #{one["email"]}".gsub(/[[:cntrl:]]/, " ") }
    end
    STDOUT.flush
  ' "$LIST"
}

# Nobody has made the restored database safe yet.
restore_is_not_safe() { [ "$NOTE_COMMAND" = restore ] && [ -z "$NOTE_REOPENED_AT" ]; }

floor_names_no_deployment() { # <exit code> <what is true>
  die "$1" "the release floor names no deployment, and this database does. $2" \
    "Is it certainly the right backup? Then put back the release floor that was kept next to it:" \
    "\"What the backup does not cover\" in docs/deploy/control-database-backup.md." \
    "If there is none, name the id of the installation: $(again prepare-reopen) --reason <text> --deployment <id>" \
    "If this is the old database, and nothing was restored: $(again start) --old-database --deployment <id>"
}

run_prepare_reopen() {
  local id code=0 outcome damaged
  here 'The services are stopped. What had ended after the backup may be open again in the restored database.' \
    'Run the same command again. It can run as often as you like. Start no service before it is done.'
  if [ -n "$LIST" ] && [ ! -t 1 ]; then
    die 2 "--list shows names and addresses, so it works only in a terminal. Nothing was done."
  fi
  restore_is_stopped
  check_ways_in close
  end_open_runs
  id="$DEPLOYMENT"
  [ -n "$id" ] || id="$(floor_deployment)" || die 1 "the release floor could not be read, see above."
  owner_pod_start "$CONTEXT" "$DATABASE" || die 1 "the command did not run."
  # Old accounts have no id, and then any name is right.
  ANSWER="$(printf '%s\n' "$REASON" | owner_pod_exec_personal "$CONTEXT" prepareRestoredDatabase.js '--reason' \
    --reopen --deployment "${id:-not-known-yet}" ${LIST:+--list})" || code=$?
  owner_pod_stop "$CONTEXT" || die 1 "the command may still run. Wait until its pod is gone, see above."
  outcome="$(value_of "$ANSWER" outcome 2>/dev/null)" || outcome=''
  case "$code/$outcome" in
    0/reopened) ;;
    3/refused)
      # The id must not come from the database: the comparison of the two is what protects.
      [ -n "$id" ] || [ "$(reasons_of "$ANSWER" | cut -f1)" != deployment_mismatch ] ||
        floor_names_no_deployment 1 "The database was not made safe."
      note "The database was not made safe:"
      tell_restore_reasons "$ANSWER"
      exit 1
      ;;
    *) die 1 "nobody knows whether the database was made safe (exit code $code), see above." ;;
  esac
  damaged="$(printf '%s' "$ANSWER" | ruby -rjson -e '
    database = JSON.parse(STDIN.read)["database"]
    print %w[missing unexpected].flat_map { |key| database[key] }.join(", ")
  ')" || die 1 "the answer could not be read."
  if [ -n "$damaged" ]; then
    here 'The services are stopped. The restored database cannot be used.' \
      'Start no service. Restore another backup, from step 2 of the restore, or go back to the old volume.'
    die 5 "the record of the accounts in this backup does not fit together: $damaged."
  fi
  # A run can have started while the command ran, and the database does not know it.
  damaged="$(open_runs)" || die 1 "the workflow runs could not be read a second time, see above."
  ! grep -q ' open$' <<<"$damaged" || die 1 "there is a new workflow run. Is workflow-recipes running somewhere?"
  tell_reopened "$ANSWER" || die 1 "the standard output did not take the report, so the database does not count as safe."
  note "Keep the line with database_restore above where you keep the logs of control-api. It says what was done and why."
  NOTE_REOPENED_AT="$(services_time)"
  services_add_to_note "$CONTEXT" reopenedAt "$NOTE_REOPENED_AT" ||
    die 1 "the database is safe, but the note about it could not be written, see above."
  here 'The restored database is safe. The services are stopped.' "Run this again when the reason above is gone. It does no harm."
  compare_restored
}

# The release floor outlives a restore, and says what the database says no more when the
# backup is older than the switch or the first setup.
compare_restored() {
  look_at_database "$DEPLOYMENT"
  owner_pod_stop "$CONTEXT" || die 1 "the pod of the question may still be there, see above."
  tell_status
  if floors_differ; then
    note "NEXT: $(how_they_agree)"
    return 0
  fi
  read_start_time
  if [ "$START_MINUTES" = 0 ]; then
    tell 'control-api may start now.'
  else
    tell "control-api may start at $START_AT, in $START_MINUTES minutes. Until then access from before the restore is still valid."
  fi
  tell 'Go on with step 5 of the restore: docs/deploy/control-database-backup.md'
}

# ---- prepare-reactivation ----

run_prepare_reactivation() {
  local id code=0 outcome state floor
  here 'The services are stopped. The release floor may not say the same as the restored database, and then no administrator can sign in.' \
    'Run the same command again when the reason above is gone. Do not change the release floor by hand.'
  restore_is_stopped
  id="$(floor_deployment)" || die 1 "the release floor could not be read, see above."
  if [ -z "$id" ]; then
    tell 'The release floor names no deployment, so there is nothing to put back.'
    compare_restored
    return
  fi
  if [ -n "$DEPLOYMENT" ] && [ "$DEPLOYMENT" != "$id" ]; then
    die 5 "the release floor names the deployment $id, and not $DEPLOYMENT. Nothing was changed."
  fi
  owner_pod_start "$CONTEXT" "$DATABASE" || die 1 "the command did not run."
  ANSWER="$(owner_pod_exec "$CONTEXT" prepareRestoredDatabase.js --check-reactivation --deployment "$id" </dev/null)" || code=$?
  owner_pod_stop "$CONTEXT" || die 1 "the command may still run. Wait until its pod is gone, see above."
  outcome="$(value_of "$ANSWER" outcome 2>/dev/null)" || outcome=''
  state="$(value_of "$ANSWER" state 2>/dev/null)" || state=''
  case "$code/$outcome/$state" in
    0/ready/legacy) state=remove ;;
    0/ready/setup_pending) state=remove-receipt ;;
    3/refused/*)
      if [ "$(reasons_of "$ANSWER" | cut -f1)" = unified_accounts ]; then
        tell 'Unified accounts administer in the restored database too. The release floor keeps its keys.'
        compare_restored
        return
      fi
      note "The release floor was not changed:"
      tell_restore_reasons "$ANSWER"
      exit 1
      ;;
    *) die 1 "the database gave no answer (exit code $code), see above. The release floor was not changed." ;;
  esac
  floor="$(bash "${SCRIPT_DIR}/check-control-api-release-floor.sh" --context "$CONTEXT" \
    --namespace control-plane --identity-keys "$state" --deployment "$id")" ||
    die 1 "the release floor could not be changed (${floor:-no answer}), see above."
  if [ "$state" = remove ]; then
    tell 'The backup is from before the switch. The release floor does not say any more that unified accounts administer.' \
      "It named the deployment $id. If you go back to the old database, the script asks for this id."
  else
    tell 'The backup is from before the first setup. The release floor names no receipt any more.' \
      'Whoever comes first can do the setup now. Do it before you open the ways in.'
  fi
  compare_restored
}

# ---- start ----

# prepare-reactivation takes the keys out of the release floor for an older backup. Whoever
# then goes back to the old database needs them again. No other command may do this for
# them: prepare-reopen ends every session, and nothing was restored. The id has to come from
# the person, because only this comparison shows the database of another installation.
write_floor_of_old_database() {
  [ "$DEPLOYMENT" = "$LOOK_DEPLOYMENT" ] ||
    die 5 "the release floor names no deployment, and this database does. Nothing was started." \
      "Name the id of the installation, and it is written there again. This ends no session:" \
      "  $(again start) --old-database --deployment <id>" \
      "prepare-reactivation has shown it, and release-floor.json next to a backup from after the switch has it." \
      "Do not take it from the lines above: that is the id of this database, and it may be that of another installation."
  write_what_is_missing
}

# Everything between the start of control-api and of the rest is up to a person.
start_after_restore() { # <deployment id> <receipt>, empty when the release floor has none
  local files=''
  start_control_api "$1" "$2" || exit 1
  case " $NOTE_SERVICES " in *'/gfsc-writer='[1-9]*) files=yes ;; esac
  if [ -n "$files" ]; then
    services_scale "$CONTEXT" start gfsc-writer gfsc-reader || die 1 "the controllers of the Global File System were not started, see above."
    note "The controllers of the Global File System are started. They become ready when their logins work again."
    ask yes "Do step 6 of the restore in another terminal. Is it done? Type yes:" ||
      die 1 "the logins of the Global File System are not confirmed. The other services were not started."
  fi
  if [ "$LOOK_STATUS" = installed ] && [ -z "$LOOK_RECEIPT" ]; then
    note "This database has no administrator yet. Do the first setup now, see docs/deploy/production.md."
    note "After it, in another terminal: $(again status)"
  fi
  note "Workflow runs start with workflow-recipes. They must not have rights that were taken away after the backup."
  ask yes "Can you sign in, and is every right that was taken away after the backup taken away again? Type yes:" ||
    die 1 "not confirmed. The other services were not started."
  start_others || exit 1
}

check_restore_is_finished() {
  if [ -n "$OLD_DATABASE" ]; then
    note "Starting with the old database, as you say: no waiting, and nothing is ended."
    return 0
  fi
  [ -n "$NOTE_STOPPED_AT" ] || die 1 "the services were not stopped to the end." "Do that first: $(again stop)"
  [ -n "$NOTE_REOPENED_AT" ] || die 1 "the restored database was not made safe yet. Nothing was started." \
    "Do this first: $(again prepare-reopen) --reason <text>" \
    "If you have not restored the database, or went back to the old one: $(again start) --old-database"
  read_start_time
  [ "$START_MINUTES" = 0 ] || die 1 "it is too early. control-api may start at $START_AT, in $START_MINUTES minutes. Nothing was started." \
    "Until then hosts, recipes and runs could exchange access from before the restore for new access."
  check_ways_in close
  confirm_members_out
}
