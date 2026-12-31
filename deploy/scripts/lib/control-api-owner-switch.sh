#!/usr/bin/env bash
# The switch of an installation from the old administrator accounts to unified accounts.
# Part of run-control-api-owner-command.sh, which sources this file.
#
# One step cannot be undone: the switch in the database. Everything before it only
# prepares, and everything after it is finished by the next run. So after every end
# the same command again is right: it looks at the database first and goes on from there.

SWITCH_STEPS=10
# The switch takes evidence that is at most as old as this.
SWITCH_EVIDENCE_MINUTES=15
SWITCH_ENTRIES=(--record-entry control-api:identity-canonical
  --record-entry gfs-controller:identity-canonical --record-entry workflow-recipes:identity-canonical)

step() { # <number> <what comes>
  note ""
  note "Step $1 of $SWITCH_STEPS: $2"
}

# here <what is true if it stops now> <what the next run does>: also shown at the end of
# a run that did not succeed.
# shellcheck disable=SC2034 # The end of the run reads them.
here() {
  WHERE_TRUE="$1"
  WHERE_NEXT="$2"
}

WHERE_BEFORE='This run has switched nothing. The services run as before.'
WHERE_BEFORE_NEXT='Run the same command again. It begins at step 1.'
where_stopped() {
  here 'This run has switched nothing. Services are stopped.' \
    "Run the same command again. It starts the services and begins at step 1. To give up the switch and only start them: $(again start)"
}
where_switched() {
  here 'The installation has unified accounts. ONLY A BACKUP LEADS BACK. The release floor may not say so yet, and while it does not, no administrator can sign in.' \
    'Run the same command again. It writes the release floor and starts the services. Do not start them by hand.'
}

# What each reason of the switch means and what to do. docs/deploy/unified-accounts.md
# has the same list.
switch_reason() { # <code>
  case "$1" in
    evidence_invalid) echo 'A field of the evidence is not in its form. Look at --approved-by and --handover-reference: plain text, no address, no credential.' ;;
    schema_not_current) echo 'The migrations in the database are not those of the control-api that is deployed. Finish the upgrade first.' ;;
    record_missing) echo 'The record of the accounts is gone from the database. Restore a backup.' ;;
    deployment_mismatch) echo 'This is the database of another installation. Stop, and find out which one.' ;;
    floor_says_canonical) echo 'The release floor says that unified accounts administer, and the database does not. It is probably an older backup. See "After a restore" in docs/deploy/control-database-daily-backup.md.' ;;
    floor_unreadable) echo 'The pod could not read the release floor. Look at the ConfigMap control-api-release-floor.' ;;
    already_activated) echo 'The installation was switched before, with other evidence.' ;;
    installed_unified) echo 'The installation has had unified accounts from the start. There is nothing to switch.' ;;
    unexpected_rules) echo 'The database already has rules of unified accounts, although old accounts administer. Restore a backup, or open an issue for Evenfire.' ;;
    evidence_stale) echo "The evidence is older than $SWITCH_EVIDENCE_MINUTES minutes. Run the same command again, and answer sooner." ;;
    connections_open) echo 'Somebody is connected to the database. Usual reasons: a backup that is running, or somebody with psql. Wait until it has ended, then run the same command again.' ;;
    password_work_abandoned) echo 'A check of a password has not ended. This is usual while people sign in: run the same command again after a minute. Only if it stays, do what docs/how-to/password-work-ownership-recovery.md says.' ;;
    CANONICAL_EMAIL_COLLISION) echo 'Members have the same address, apart from capitals and outer spaces. Correct the addresses first.' ;;
    administrator_address_unusable) echo 'An administrator could not sign in with their address. Correct it first.' ;;
    addresses_not_reviewed) echo 'Somebody has to look at the addresses of some members. Run the command with --dry-run in a terminal: it lists them.' ;;
    manifest_not_ready) echo 'The administrators are not settled. See "What the manifest says" in docs/deploy/identity-migration.md.' ;;
    manifest_changed) echo 'An account of an administrator has changed since the attestation. Do "Write and send it" in docs/deploy/identity-migration.md again.' ;;
    approved_list_differs) echo 'The approved administrators are no longer those of the database. Do "Write and send it" in docs/deploy/identity-migration.md again.' ;;
    registry_connected | registry_window_not_decided)
      echo 'This installation is connected to the plugin registry. Disconnect it before the switch; connect it again afterwards. See "The plugin registry" in docs/deploy/unified-accounts.md first.'
      ;;
    designated_set_differs) echo 'At the last moment the administrators were not the approved ones. Run the same command again. If it stays, open an issue for Evenfire.' ;;
    busy) echo 'Something held a table for too long. Usual reasons: a backup that is running, or, with nobody connected, the autovacuum of PostgreSQL. Run the same command again.' ;;
    timed_out) echo 'It took too long. Run the same command again.' ;;
    *) echo 'This script does not know this reason. Is it older than the control-api that is deployed?' ;;
  esac
}

# reasons_of <JSON>: one line for each, the code and what else is known, with a tab
# between. Only in a terminal it has the ids of accounts: elsewhere the output is a log.
reasons_of() {
  local terminal=no
  [ ! -t 2 ] || terminal=yes
  printf '%s' "$1" | ruby -rjson -e '
    (JSON.parse(STDIN.read)["reasons"] || []).each do |reason|
      code = reason.delete("code").to_s
      known = case code
        when "manifest_not_ready" then (reason["blockers"] || []).map { |one| one["code"] }.uniq.join(", ")
        when "connections_open"
          (reason["connections"] || []).map { |one| "#{one["connections"]}x #{one["role"]} (#{one["applicationName"]})" }.join(", ")
        when *%w[CANONICAL_EMAIL_COLLISION administrator_address_unusable approved_list_differs
          designated_set_differs addresses_not_reviewed]
          "accounts are named only in a terminal"
        else reason.values.join(", ")
      end
      known = JSON.generate(reason) if ARGV[0] == "yes" && !reason.empty?
      puts [code, known.gsub(/[[:cntrl:]]/, " ")].join("\t")
    end
  ' "$terminal"
}

# Says why a dry run or the switch was refused.
tell_reasons() { # <JSON> [codes to leave out, with a space between]
  local code known
  while IFS=$'\t' read -r code known; do
    [ -n "$code" ] || continue
    case " ${2:-} " in *" $code "*) continue ;; esac
    note "- $code${known:+ [$known]}"
    note "    $(switch_reason "$code")"
  done < <(reasons_of "$1")
}

# The addresses that a person has to look at: by the id of the account, and only in a
# terminal, because the digest could confirm an address that somebody guesses.
tell_addresses() { # <JSON>
  local lines
  lines="$(printf '%s' "$1" | ruby -rjson -e '
    addresses = JSON.parse(STDIN.read)["addresses"] || {}
    accounts = addresses["accounts"] || []
    exit if accounts.empty? || addresses["digest"].to_s == ARGV[0]
    puts accounts.size, "  --reviewed-addresses #{addresses["digest"]}"
    accounts.each { |one| puts "  #{one["userId"]}: #{(one["remarks"] || []).join(", ")}" }
  ' "$REVIEWED_ADDRESSES")" || return 0
  [ -n "$lines" ] || return 0
  note "Somebody has to look at the addresses of ${lines%%$'\n'*} members, see docs/deploy/unified-accounts.md."
  if [ -t 2 ]; then
    note "The accounts, and what to give to this command when every address is right:"
    printf '%s\n' "${lines#*$'\n'}" >&2
  else
    note "This output may be a log, so the accounts are not in it. Run it in a terminal."
  fi
}

# ---- step 1 ----

# The attestation can be prepared hours before. What it says is checked by control-api.
check_attestation_file() {
  local found
  found="$(ruby -rjson -e '
    registry = JSON.parse(File.read(ARGV[0]))["registry"]
    puts !registry.is_a?(Hash) || registry.empty? ? "unfinished" :
      registry.values_at("neverConnected", "disconnected").grep(String).any? ? "none" : "connected"
  ' "$ATTESTATION" 2>/dev/null)" || die 2 "$ATTESTATION is not a file with one JSON object. Nothing was done." \
    'docs/deploy/identity-migration.md says under "Write and send it" how to make it.'
  [ "$found" != unfinished ] || die 2 "$ATTESTATION says nothing about the plugin registry, so it is not finished. Nothing was done." \
    'Make it again as docs/deploy/identity-migration.md says under "Write and send it".'
  [ "$found" = none ] || die 1 "the attestation is that of an installation with a connection to the plugin registry. Nothing was changed." \
    "Disconnect it before the switch; connect it again afterwards. See \"The plugin registry\" in docs/deploy/unified-accounts.md first." \
    "Then make the attestation again, without a connection."
}

# What depends on the evidence. The first look has none, and compares the floor later.
FIRST_LOOK_LEAVES_OUT='evidence_stale connections_open manifest_not_ready manifest_changed approved_list_differs addresses_not_reviewed floor_says_canonical'

# Asks for everything that no evidence can change, such as a connection to the plugin
# registry, before anybody has to close or prepare something. It is a dry run with evidence
# from the year 2000, so it is always refused, and the other reasons count. The pod has to run.
CONNECTED=''
first_look() { # <deployment id>
  local others
  EVIDENCE="$(ruby -rjson -e '
    past = "2000-01-01T00:00:00Z"
    print JSON.generate(deploymentId: ARGV[0], manifest: { digest: "0" * 64, approved: [] },
      openChannelAgents: { agents: [], readAt: past },
      registry: { status: "not_applicable", evidenceDigest: "0" * 64, approvedBy: "first look", observedAt: past },
      handover: { status: "not_applicable", reference: "first look", observedAt: past })
  ' "$1")"
  try_switch "$1"
  EVIDENCE=''
  [ "$TRIED" = refused ] || die 1 "nobody knows whether this installation can be switched."
  # shellcheck disable=SC2086 # One pattern for each code.
  others="$(reasons_of "$ANSWER" | cut -f1 | grep -vxF "$(printf '%s\n' $FIRST_LOOK_LEAVES_OUT)" || true)"
  [ -n "$others" ] || return 0
  # Disconnecting ends something for the people who work here. So the rehearsal looks
  # first whether anything else is against the switch.
  if [ -n "$DRY_RUN" ] && [ "$others" = registry_connected ]; then
    CONNECTED="$ANSWER"
    note "This installation is connected to the plugin registry (registry_connected). The rehearsal goes on, and looks for everything else that can be seen now."
    return 0
  fi
  note "ERROR: this installation cannot be switched as it is:"
  tell_reasons "$ANSWER" "$FIRST_LOOK_LEAVES_OUT"
  exit 1
}

deployed() { # <deployment>
  services_kubectl "$CONTEXT" control-plane get deployment "$1" -o json
}

image_of() { # <container>: reads a Deployment
  ruby -rjson -e '
    containers = JSON.parse(STDIN.read).dig("spec", "template", "spec", "containers")
    puts containers.find { |one| one["name"] == ARGV[0] }&.fetch("image", nil).to_s
  ' "$1"
}

# Sets IMAGES to the arguments of the guard for the three images that decide who is an
# administrator. Before the switch control-api has to run too.
read_images() { # [stopped]
  local service control='' recipes='' files='' name
  IMAGES=()
  for service in control-api workflow-recipes host-context-controller; do
    name="$(services_patiently deployed "$service")" || {
      note "ERROR: the Deployment $service could not be read, see above."
      return 1
    }
    ruby -rjson -e 'exit JSON.parse(STDIN.read).dig("spec", "replicas") != 0' <<<"$name" ||
      [ "$service" != control-api ] || [ "${1:-}" = stopped ] || {
      note "ERROR: control-api has 0 replicas, and no note of this script says how many it had."
      note "It has to run for the evidence. Start it with the count that it had, then run this again."
      return 1
    }
    case "$service" in
      control-api) control="$(image_of control-api <<<"$name")" ;;
      workflow-recipes) recipes="$(image_of workflow-recipes <<<"$name")" ;;
      *) files="$(services_setting host-context-controller CONTEXT_MAPPER_GFSC_IMAGE <<<"$name")" ;;
    esac
  done
  for name in "control-api=$control" "workflow-recipes=$recipes" "gfs-controller=$files"; do
    [ -n "${name#*=}" ] || {
      note "ERROR: the installation names no image for ${name%%=*}. Nothing was changed."
      note "The image of gfs-controller is the setting CONTEXT_MAPPER_GFSC_IMAGE of host-context-controller, see docs/deploy/production.md."
      note "It is needed also without a Global File System, because the release floor asks for it from now on."
      return 1
    }
    IMAGES+=(--image "$name")
  done
}

tell_images() {
  local image
  note "The images that are deployed:"
  for image in "${IMAGES[@]}"; do
    [ "$image" = --image ] || note "  $image"
  done
}

# Asks the guard about these images, and lets it raise the release floor. Prints its code.
IMAGES_CHECKED=''
ask_guard() { # [--dry-run]
  bash "${SCRIPT_DIR}/check-control-api-release-floor.sh" --context "$CONTEXT" \
    --namespace control-plane --tooling-dir "$SCRIPT_DIR" --label-source "$LABEL_SOURCE" \
    "${IMAGES[@]}" "${SWITCH_ENTRIES[@]}" "$@"
}

raise_floor() { # [--dry-run]
  local reason
  reason="$(ask_guard "$@")" && {
    IMAGES_CHECKED="${IMAGES[*]}"
    return 0
  }
  tell_images
  case "$reason" in
    release_below_floor)
      die 1 "the release that is deployed is too old for unified accounts, see above ($reason)." \
        "Each of these images needs identity-canonical in its label ai.evenfire.capabilities, and so does this checkout." \
        "Upgrade first, in the ordinary way: docs/deploy/production.md, \"Upgrades\". Then use the checkout of that release." \
        "An image that you build or copy yourself has to keep the label."
      ;;
    pin_unreadable)
      die 1 "the labels of an image could not be read, see above ($reason)." \
        "This has to work on this computer for each of these images: crane config --platform linux/amd64 <image>" \
        "Install crane if it is missing. For an image registry of your own, sign in first: crane auth login <host>"
      ;;
    *) die 1 "the release floor could not be checked or written (${reason:-no answer}). Repair what the lines above name." ;;
  esac
}

# ---- step 3 ----

check_ways_in() { # <what to do when one is open>
  local open line
  open="$(control_plane_exposure "$CONTEXT")" ||
    die 1 "the cluster could not be read, so nobody knows whether a way in is open."
  [ -z "$open" ] && return 0
  note "Open to the outside:"
  while IFS= read -r line; do note "  $line"; done <<<"$open"
  [ "$1" = tell ] || die 1 "people can still reach the installation from outside. Close what is listed above."
}

# In a rehearsal people go on working.
tell_ways_in() {
  check_ways_in tell
  note "For the switch every way in has to be closed. For the rehearsal it does not."
}

confirm_members_out() {
  ask yes "The script cannot see every way in. Are profile-ui, external-rest-api, rpc-proxy and webhook-proxy closed for everybody outside the cluster too? Type yes:" ||
    die 1 "not confirmed that the ways in for members are closed."
}

confirm_backup() {
  note "Only a backup leads back after the switch. It has to be from after the closing: what people do later is not in it."
  if [ "$DATABASE" = external ]; then
    note "Your database is outside of the cluster, so this script cannot say how. Make the backup with your own"
    note "tools or those of its provider, and be sure that you can restore it."
  else
    note "In another terminal, from the root of this checkout, with a directory outside of it:"
    note "  deploy/scripts/backup-control-postgres.sh --context $(owner_pod_quoted "$CONTEXT") --namespace control-plane --output-dir <directory>"
    note "  deploy/scripts/verify-backup-control-postgres.sh --backup-dir <directory>"
  fi
  ask yes "Is there a verified backup from after the closing, and does no backup run any more? Type yes:" ||
    die 1 "not confirmed that there is a backup."
}

# ---- step 4 ----

# Opens a way to Control UI on this computer only, and sets BASE_URL.
open_control_ui() {
  local look port
  : >"$PRIVATE/forward" # The first look can come before the program has begun.
  kubectl --context="$CONTEXT" --namespace=control-plane port-forward --address 127.0.0.1 \
    service/control-ui :3000 >"$PRIVATE/forward" 2>&1 &
  FORWARD=$!
  for ((look = 1; look <= 150; look++)); do
    port="$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9][0-9]*\) .*/\1/p' "$PRIVATE/forward")"
    if [ -n "$port" ]; then
      BASE_URL="http://127.0.0.1:$port/control-api"
      return 0
    fi
    kill -0 "$FORWARD" 2>/dev/null || break
    sleep 0.2
  done
  cat "$PRIVATE/forward" >&2
  die 1 "Control UI could not be reached through the cluster, see above."
}

close_control_ui() {
  [ -n "$FORWARD" ] || return 0
  kill "$FORWARD" 2>/dev/null || true
  wait "$FORWARD" 2>/dev/null || true
  FORWARD=''
}

client() { # <arguments of identity-migration-client.sh>
  printf '%s\n' "$SECRET" |
    bash "${SCRIPT_DIR}/identity-migration-client.sh" --base-url "$BASE_URL" --login "$LOGIN" "$@"
}

# Sets EVIDENCE. The time in it is that of the database, which decides about its age.
collect_evidence() { # <deployment id>
  local code=0 manifest channels
  read_secret "Password of $LOGIN, an administrator of now: "
  [ -n "$SECRET" ] || die 1 "no password was given."
  open_control_ui
  client --payload "$ATTESTATION" attest >/dev/null || code=$?
  # 4: nobody knows whether it was recorded. The manifest shows it.
  case "$code" in
    0 | 4) ;;
    *) die 1 "control-api did not take the attestation, see above." \
      'What to do for each code is in docs/deploy/identity-migration.md under "Exit codes and refusals".' \
      'After observation_stale do "Write and send it" there again: an account or a plan has changed since then.' ;;
  esac
  code=0
  manifest="$(client manifest)" || code=$?
  SECRET=''
  close_control_ui
  case "$code" in
    0) ;;
    3) die 1 "the administrators are not settled: $(printf '%s' "$manifest" | ruby -rjson -e '
        puts (JSON.parse(STDIN.read)["blockers"] || []).map { |one| one["code"] }.uniq.join(", ")')." \
      'What to do for each is in docs/deploy/identity-migration.md under "What the manifest says".' ;;
    *) die 1 "the manifest could not be read, see above." ;;
  esac
  channels="$(services_kubectl "$CONTEXT" control-plane exec deployment/control-api -c control-api -- \
    node dist/readOpenChannelAgentsCli.js </dev/null)" ||
    die 1 "the agents of the open channels could not be read, see above. Without them members would lose agents."
  EVIDENCE="$(printf '[%s,%s]' "$manifest" "$channels" | ruby -rjson -rdigest -e '
    deployment, attestation, approved_by, handover, reference, reviewed = ARGV
    manifest, channels = JSON.parse(STDIN.read)
    now = channels.fetch("readAt")
    evidence = {
      deploymentId: deployment,
      manifest: { digest: manifest.fetch("digest"),
        approved: manifest.fetch("approved").map { |one| one.slice("legacyAdminId", "userId", "branch") } },
      openChannelAgents: channels,
      registry: { status: "not_applicable", evidenceDigest: Digest::SHA256.file(attestation).hexdigest,
        approvedBy: approved_by, observedAt: now },
      handover: { status: handover, reference: reference, observedAt: now },
    }
    evidence[:reviewedAddresses] = reviewed unless reviewed.empty?
    print JSON.generate(evidence)
  ' "$1" "$ATTESTATION" "$APPROVED_BY" "$HANDOVER" "$HANDOVER_REFERENCE" "$REVIEWED_ADDRESSES")" ||
    die 1 "the evidence could not be put together from the answers of control-api."
}

# try_switch <deployment id>: the dry run in a pod that has to run. Sets ANSWER, and
# TRIED to ready, refused or failed.
try_switch() {
  local code=0
  TRIED=failed
  ANSWER="$(printf '%s' "$EVIDENCE" | owner_pod_exec "$CONTEXT" activateUnifiedIdentity.js \
    --deployment "$1" --evidence - --dry-run)" || code=$?
  case "$code/$(value_of "$ANSWER" outcome 2>/dev/null || true)" in
    0/ready) TRIED=ready ;;
    3/refused) TRIED=refused ;;
    *) note "The dry run gave no answer (exit code $code), see above. It writes nothing." ;;
  esac
}

# Everything that can be against the switch, found while the services still run. They are
# connected, so the trial in the database itself waits until they are stopped.
check_while_serving() { # <deployment id>
  local others
  owner_pod_start "$CONTEXT" "$DATABASE" || die 1 "the check could not run."
  try_switch "$1"
  owner_pod_stop "$CONTEXT" || die 1 "the pod of the check may still be there, so nothing is stopped."
  [ "$TRIED" != failed ] || die 1 "nobody knows whether the switch would work."
  tell_addresses "$ANSWER"
  others="$(reasons_of "$ANSWER" | cut -f1 | grep -vx connections_open || true)"
  [ -n "$others" ] || return 0
  note "ERROR: the switch would be refused:"
  tell_reasons "$ANSWER" connections_open
  exit 1
}

# ---- steps 5 to 9 ----

stop_for_switch() {
  local service
  NOTE_SERVICES=''
  # Once more, because step 1 can be long ago.
  services_to_stop "$CONTEXT" || exit 1
  for service in $SERVICES_COUNTS; do NOTE_SERVICES="$NOTE_SERVICES $service"; done
  NOTE_SERVICES="${NOTE_SERVICES# }"
  # shellcheck disable=SC2086 # One service for each argument.
  services_write_note "$CONTEXT" activate $NOTE_SERVICES ||
    die 1 "the note about the services could not be written, see above. None was stopped."
  NOTE_COMMAND=activate
  where_stopped
  services_stop "$CONTEXT" || {
    tell_who_starts_services
    give_up "the services did not all stop, see above."
  }
}

tell_who_starts_services() {
  note "If something else starts them, pause it first: a GitOps controller, an autoscaler or a deploy pipeline."
}

# Prints which services came back, and succeeds when none did.
nothing_came_back() {
  local back line
  back="$(services_patiently services_came_back "$CONTEXT")" || {
    note "The services could not be read, see above."
    return 1
  }
  [ -n "$back" ] || return 0
  note "These came back, although this script has stopped them:"
  while IFS= read -r line; do note "  $line"; done <<<"$back"
  tell_who_starts_services
  return 1
}

# The last look before the switch. What somebody else has changed since the stop is easy
# to repair now. After the switch it could keep every administrator out.
still_as_prepared() {
  local floor entry checked="${IMAGES[*]}"
  # Not give_up: that would start the services below the database of somebody else.
  services_note_is_ours "$CONTEXT" || {
    here 'This run has switched nothing. Services are stopped.' \
      'Start nothing before you know who else is working here. Then run the same command again.'
    exit 1
  }
  read_images stopped || give_up "the images could not be read, see above."
  [ "${IMAGES[*]}" = "$checked" ] || {
    note "In step 2: ${checked//--image /}"
    note "Now:       $(printf '%s ' "${IMAGES[@]}" | sed 's/--image //g')"
    give_up "the images are not those of step 2 any more. Something has deployed: pause that first."
  }
  nothing_came_back || give_up "not everything is stopped any more, see above."
  floor="$(services_kubectl "$CONTEXT" control-plane get configmap control-api-release-floor \
    --ignore-not-found -o 'jsonpath={.data.requiredCapabilities}')" ||
    give_up "the release floor could not be read, see above."
  for entry in "${SWITCH_ENTRIES[@]}"; do
    case ",${floor// /}," in *",$entry,"*) continue ;; esac
    [ "$entry" = --record-entry ] ||
      give_up "the release floor does not have $entry any more. Something else has changed the ConfigMap control-api-release-floor: pause that first."
  done
}

# give_up <why>: for an end before the switch, with stopped services. Starts them again.
give_up() {
  note "ERROR: $1"
  note "Nothing was switched. Starting the services again."
  owner_pod_stop "$CONTEXT" || exit 1
  start_services || exit 1
  here "$WHERE_BEFORE" "$WHERE_BEFORE_NEXT When you stop here, open the ways in again."
  exit 1
}

# start_services [<deployment id> <receipt>]: starts what the note names, and removes the
# note. The id and the receipt are those of the release floor, if it has them.
start_services() {
  start_control_api "${1:-}" "${2:-}" && start_others
}

start_control_api() { # <deployment id> <receipt>
  services_note_is_ours "$CONTEXT" || return 1
  services_start_control_api "$CONTEXT" || {
    note "ERROR: control-api did not become ready, see above. The other services were not started."
    [ "$NOTE_COMMAND" != restore ] ||
      note "After a restore it usually has the wrong password for the database: do the first part of step 5 of the restore."
    return 1
  }
  services_reads_floor "$CONTEXT" "$1" "$2"
}

start_others() {
  services_note_is_ours "$CONTEXT" || return 1
  if ! services_start_rest "$CONTEXT"; then
    note "ERROR: not every service was started, see above."
    return 1
  fi
  tell_long_stop
  services_delete_note "$CONTEXT" || {
    note "ERROR: every service was started, but something is wrong with the note about them, see above."
    return 1
  }
}

tell_long_stop() {
  local place
  services_stopped_long || return 0
  place="$(services_patiently services_runs_place "$CONTEXT")" || place='?'
  case "$place" in '?'*) place='<CLERUM_SANDBOX_NAMESPACE of workflow-recipes>' ;; esac
  note "The services were stopped for more than 50 minutes. The hosts of recipes that ran all that time"
  note "have lost their access and still look healthy. Delete their pods, workflow-recipes makes new ones:"
  note "  kubectl --context $(owner_pod_quoted "$CONTEXT") -n $place delete pod -l clerum.io/component=workflow-mcp-host"
}

# Writes the three keys. Says nothing: it also runs where no output may fail. Sets
# FLOOR_REASON to the code of the guard.
write_floor() { # <deployment id> <receipt>
  local try
  for ((try = 1; try <= 5; try++)); do
    if FLOOR_REASON="$(owner_pod_apart bash "${SCRIPT_DIR}/check-control-api-release-floor.sh" \
      --context "$CONTEXT" --namespace control-plane --identity-keys write \
      --deployment "$1" --receipt "$2" 2>>"$PRIVATE/switch.log" </dev/null)"; then
      return 0
    fi
    case "$FLOOR_REASON" in floor_write_failed | target_unreadable | '') sleep 3 ;; *) return 1 ;; esac
  done
  return 1
}

# The step that cannot be undone, and the release floor right after it. Between the two
# nothing is printed and no signal counts: whatever fails there would leave an
# installation in which no administrator can sign in. Sets SWITCH_CODE and RECEIPT.
switch_and_write_floor() { # <deployment id>
  local floor=0
  : >"$PRIVATE/switch.log"
  SWITCH_CODE=0 RECEIPT='' FLOOR_REASON=''
  trap '' INT TERM HUP QUIT
  ANSWER="$(printf '%s' "$EVIDENCE" | owner_pod_exec_apart "$CONTEXT" activateUnifiedIdentity.js \
    --deployment "$1" --evidence - 2>>"$PRIVATE/switch.log")" || SWITCH_CODE=$?
  if [ "$SWITCH_CODE" = 0 ]; then
    RECEIPT="$(value_of "$ANSWER" receiptId 2>/dev/null)" || RECEIPT=''
    # A 0 without a receipt is no answer that anybody can trust.
    [ -n "$RECEIPT" ] || SWITCH_CODE=none
  fi
  if [ "$SWITCH_CODE" = 0 ]; then
    where_switched
    write_floor "$1" "$RECEIPT" || floor=1
  fi
  catch_signals
  return "$floor"
}

floor_not_written() {
  where_switched
  cat "$PRIVATE/switch.log" >&2
  die 1 "the installation IS SWITCHED, but the release floor could not be written (${FLOOR_REASON:-no answer}), see above."
}

# After the switch only images with this capability may run. Those of step 2 were asked
# then. All others are asked now: somebody can have deployed in between, and a run that
# goes on after an interruption has asked none.
images_may_start() {
  local reason
  read_images stopped || return 1
  [ "${IMAGES[*]}" != "$IMAGES_CHECKED" ] || return 0
  reason="$(ask_guard --dry-run)" && return 0
  tell_images
  case "$reason" in
    release_below_floor)
      note "ERROR: one of these images cannot work with unified accounts, see above ($reason). Nothing was started."
      note "Something has deployed it. Pause that, and set the image of this release again, but start nothing."
      ;;
    *)
      note "ERROR: nobody knows whether these images can work with unified accounts, see above (${reason:-no answer}). Nothing was started."
      note "This has to work on this computer for each of them: crane config --platform linux/amd64 <image>"
      ;;
  esac
  return 1
}

# Without a note nobody knows what to start. So nobody may read that all is done either.
control_api_runs() {
  local control
  control="$(services_patiently deployed control-api)" || {
    note "ERROR: the Deployment control-api could not be read, see above."
    return 1
  }
  ruby -rjson -e 'exit JSON.parse(STDIN.read).dig("spec", "replicas") != 0' <<<"$control" && return 0
  here 'The installation has unified accounts, and the release floor says so. ONLY A BACKUP LEADS BACK. control-api is stopped.' \
    'Start every service that has 0 replicas, with the count that it had and the image of this release. Then run the same command again.'
  note "ERROR: control-api has 0 replicas, and no note of this script says how many it had. Nothing was started."
  note "Somebody has deleted the note, or has stopped the service without this script."
  note "To look: kubectl --context $(owner_pod_quoted "$CONTEXT") get deployments --all-namespaces"
  return 1
}

# Sets NOT_RUNNING to the lines about services with 0 replicas. Without a note nobody knows
# whether somebody wants that, so the person has to look.
read_not_running() {
  local counts
  NOT_RUNNING=()
  if ! services_look_for_others "$CONTEXT" || ! counts="$(services_patiently services_counts "$CONTEXT")"; then
    NOT_RUNNING=('The services could not be read. Look whether one has 0 replicas that ran before the switch:'
      "  kubectl --context $(owner_pod_quoted "$CONTEXT") get deployments --all-namespaces")
    return 0
  fi
  counts="$(sed -n 's/=0$//p' <<<"$counts" | tr '\n' ' ')"
  [ -z "$counts" ] || NOT_RUNNING=("These have 0 replicas: ${counts% }"
    'If one of them ran before the switch, start it, with the count that it had and the image of this release.')
}

# finish_switch <deployment id> <receipt>: the floor says it. Starts what is stopped.
finish_switch() {
  here 'The installation has unified accounts, and the release floor says so. ONLY A BACKUP LEADS BACK. Services may still be stopped.' \
    'Run the same command again. It starts the services that are still stopped, or says which it does not know.'
  if [ "$NOTE_COMMAND" = activate ]; then
    step 9 'start the services again. Up to 10 minutes.'
    images_may_start || exit 1
    start_services "$1" "$2" || exit 1
  else
    control_api_runs || exit 1
  fi
  step 10 'compare the release floor with the database once more.'
  local reason
  reason="$(compare_floor --deployment "$1" --receipt "$2")" ||
    die 5 "the release floor does not say the same as the database (${reason:-no answer}), see above." \
      "This script has written it. So something else has changed the ConfigMap control-api-release-floor since: pause that first."
  read_not_running
  here '' ''
  tell 'The installation has unified accounts. Only a backup leads back.' "Deployment: $1" "Receipt: $2" \
    ${NOT_RUNNING[@]+"${NOT_RUNNING[@]}"} \
    'Now do this:' \
    '1. Sign in to Control UI as an administrator, with the e-mail address of the member account.' \
    '   While the ways in are closed, open one for this computer only, in another terminal:' \
    "   kubectl --context $(owner_pod_quoted "$CONTEXT") -n control-plane port-forward --address 127.0.0.1 service/control-ui 13080:3000" \
    '   Go on only after it prints "Forwarding from". Then open http, 127.0.0.1 and the port 13080 in a browser here.' \
    '2. Only when that works, open the ways in again, and turn automatic deploys on again.' \
    '3. Make a new backup. One from before the switch brings the old accounts back.'
}

# After an end of the switch that says nothing certain only the database decides, and
# only when the command cannot write any more.
decide_by_status() { # <deployment id>
  here 'Nobody knows yet whether the switch is written. The services are stopped.' \
    'Start no service. Run the same command again: it asks the database and goes on from there.'
  cat "$PRIVATE/switch.log" >&2
  note "The switch ended with code $SWITCH_CODE. That does not say whether it is written, so the database is asked."
  owner_pod_stop "$CONTEXT" || die 1 "the switch may still run. Wait until its pod is gone, see above."
  local refused="$ANSWER"
  look_at_database "$1"
  owner_pod_stop "$CONTEXT" || die 1 "the pod of the question may still be there, see above."
  case "$LOOK_STATUS" in
    activated)
      note "The database says that the switch IS WRITTEN. Going on."
      where_switched
      RECEIPT="$LOOK_RECEIPT"
      write_floor "$LOOK_DEPLOYMENT" "$LOOK_RECEIPT" || floor_not_written
      ;;
    not_activated)
      where_stopped
      note "The database says that nothing was switched."
      [ "$SWITCH_CODE" != 3 ] || tell_reasons "$refused"
      give_up "the switch was not made."
      ;;
    *) die 5 "the database gives an answer that does not fit here ($LOOK_STATUS)." ;;
  esac
}

# The rehearsal of an installation that is still connected to the plugin registry. The
# attestation comes after the disconnect, so there is none yet.
rehearse_connected() {
  local floor
  floor="$(compare_floor)" || floor_is_against_it "$floor"
  [ -z "$NOTE_COMMAND" ] || die 1 "an earlier switch was interrupted, and its services are still stopped." \
    "Start them first: $(again start)"
  here "$WHERE_BEFORE" 'Repair what the lines above name, and run this rehearsal again. Do not disconnect the plugin registry before that.'
  services_to_stop "$CONTEXT" || exit 1
  read_images || exit 1
  step 2 'ask the release floor whether it takes this release.'
  raise_floor --dry-run
  step 3 'look at the ways in.'
  tell_ways_in
  tell_addresses "$CONNECTED"
  # Correcting an address can take as long as it wants while the connection is there.
  [ "$(ruby -rjson -e '
    addresses = JSON.parse(STDIN.read)["addresses"] || {}
    print (addresses["accounts"] || []).empty? || addresses["digest"].to_s == ARGV[0] ? "seen" : "new"
  ' "$REVIEWED_ADDRESSES" <<<"$CONNECTED")" = seen ] ||
    die 1 "somebody has to look at these addresses first (addresses_not_reviewed). Nothing was changed."
  here "$WHERE_BEFORE The installation is still connected to the plugin registry." \
    'Disconnect it now, and connect it again after the switch: see "The plugin registry" in docs/deploy/unified-accounts.md. Then make the attestation, and run this rehearsal again.'
  die 1 "registry_connected is the only thing against the switch that can be seen so far. Nothing was changed." \
    "Not looked at yet: the administrators, the attestation, and everything from step 4 on."
}

floor_is_against_it() { # <what the comparison says>
  [ "$1" = identity_keys_unexpected ] || die 1 "the release floor could not be read or is damaged (${1:-no answer}), see above."
  die 5 "the release floor says that unified accounts administer, but the database has the old accounts." \
    "It is probably an older backup. See \"After a restore\" in docs/deploy/control-database-daily-backup.md."
}

run_activate() {
  local id until
  PRIVATE="$(mktemp -d "${TMPDIR:-/tmp}/owner-command.XXXXXXXX")" || die 1 "no temporary directory could be made. Nothing was done."
  [ -z "$DRY_RUN" ] || note "This is a rehearsal. It stops no service, writes no release floor and switches nothing. At most it records your attestation."
  # Until the note and the database have answered nobody knows more than this.
  here 'This run has changed nothing.' 'Run the same command again when the reason above is gone.'
  step 1 'look at the installation.'
  services_read_note "$CONTEXT" || exit 1
  [ "$NOTE_COMMAND" != restore ] || die 1 "the services are stopped for a restore, and that is not finished." \
    "Finish it first, see docs/deploy/control-database-backup.md. Its last command is: $(again start)"
  look_at_database "$DEPLOYMENT"
  if [ "$LOOK_STATUS" = not_activated ]; then
    [ -z "$NOTE_COMMAND" ] || where_stopped
    first_look "${DEPLOYMENT:-not-known-yet}"
  fi
  owner_pod_stop "$CONTEXT" || die 1 "the pod of the question may still be there, see above."
  if [ "$LOOK_STATUS" != not_activated ]; then
    go_on_after_switch
    return
  fi
  if [ -n "$CONNECTED" ]; then
    rehearse_connected
    return
  fi
  # Only the switch needs the file. What is left after it must not wait for a file that
  # was in a temporary directory.
  if [ -n "$NOTE_COMMAND" ]; then
    here 'This run has switched nothing. Services are stopped.' \
      "Start them first, so that people can work: $(again start). Then repair the file and run the same command again."
  else
    here "$WHERE_BEFORE" "$WHERE_BEFORE_NEXT"
  fi
  check_attestation_file
  id="$(compare_floor)" || floor_is_against_it "$id"
  if [ -n "$NOTE_COMMAND" ]; then
    where_stopped
    [ -z "$DRY_RUN" ] || die 1 "an earlier switch was interrupted, and its services are still stopped."
    note "An earlier run was interrupted before the switch. Starting its services first: control-api has to run for the evidence."
    start_services || exit 1
  fi
  here "$WHERE_BEFORE" "$WHERE_BEFORE_NEXT"
  services_to_stop "$CONTEXT" || exit 1
  read_images || exit 1

  step 2 'ask the release floor whether it takes this release.'
  raise_floor ${DRY_RUN:+--dry-run}
  if [ -z "$DRY_RUN" ]; then
    here "$WHERE_BEFORE The release floor now asks for releases with unified accounts, and the one that runs is such a release." "$WHERE_BEFORE_NEXT"
    note "Done. $WHERE_TRUE An older release can no longer be deployed."
  fi

  step 3 'close every way in. From now on nobody can work, and no deploy may run.'
  if [ -n "$DRY_RUN" ]; then
    tell_ways_in
  else
    here "$WHERE_TRUE" "$WHERE_BEFORE_NEXT When you stop here, open the ways in again."
    check_ways_in close
    confirm_members_out
    confirm_backup
  fi

  step 4 'collect the evidence, and check everything that can be checked while the services run.'
  id="$DEPLOYMENT"
  [ -n "$id" ] || id="$(ruby -rsecurerandom -e 'print SecureRandom.uuid')"
  collect_evidence "$id"
  until="$(ruby -e 'print((Time.now + 60 * Integer(ARGV[0])).strftime("%H:%M"))' "$((SWITCH_EVIDENCE_MINUTES - 1))")"
  check_while_serving "$id"
  if [ -n "$DRY_RUN" ]; then
    here '' ''
    tell 'Nothing is against the switch, as far as this can be known while the services run.' \
      'Nothing was changed, only your attestation was recorded. The trial in the database itself comes in the switch, before the last question.'
    return
  fi
  note "Done. The evidence is good until $until. After that the switch refuses, and nothing is lost."
  note "The id of this installation will be $id. It stays for ever, and it is written only with the switch."

  step 5 'stop everything that uses the database. Up to 5 minutes.'
  stop_for_switch
  note "Done. $WHERE_TRUE"

  step 6 'try the switch in the database, and take it back.'
  owner_pod_start "$CONTEXT" "$DATABASE" || give_up "the pod for the switch did not start."
  try_switch "$id"
  if [ "$TRIED" != ready ]; then
    [ "$TRIED" != refused ] || tell_reasons "$ANSWER"
    nothing_came_back || true # It ends here anyway. This only names what is connected.
    give_up "the switch would not work."
  fi
  note "Done. The trial went well, and it is taken back. $WHERE_TRUE"
  note ""
  note "THE NEXT STEP CANNOT BE UNDONE. Only the backup leads back to the old accounts."
  note "Answer before $until. Then Ctrl-C does nothing for some minutes, until the release floor is written."
  ask "$CONTEXT" "To switch, type the name of the context. Anything else starts the services again:" ||
    give_up "the switch was not confirmed."
  still_as_prepared

  step 7 'the switch, and then step 8: write it into the release floor.'
  here 'Nobody knows yet whether the switch is written. The services are stopped.' \
    'Start no service. Run the same command again: it asks the database and goes on from there.'
  if switch_and_write_floor "$id"; then
    if [ "$SWITCH_CODE" = 0 ]; then
      owner_pod_stop "$CONTEXT" || true # The switch has ended, so this pod does nothing any more.
    else
      decide_by_status "$id"
      id="$LOOK_DEPLOYMENT"
    fi
  else
    floor_not_written
  fi
  note "Done. The installation has unified accounts, and the release floor says so."
  finish_switch "$id" "$RECEIPT"
}

# The database was switched before this run, or never had old accounts.
go_on_after_switch() {
  if [ "$LOOK_STATUS" = installed ]; then
    here '' ''
    tell_status
    administrators_may_sign_in
    return
  fi
  if [ -n "$DRY_RUN" ]; then
    here '' ''
    note "The switch was made before, so there is nothing to rehearse. If services are still stopped, run the command without --dry-run."
    tell_status
    administrators_may_sign_in
    return
  fi
  note "The switch was made before. Finishing what is left."
  where_switched
  if ! write_floor "$LOOK_DEPLOYMENT" "$LOOK_RECEIPT"; then
    [ "$FLOOR_REASON" = entries_missing ] || floor_not_written
    note "Something else has set the release floor back to before the switch: a GitOps controller, or a deploy. Pause it."
    note "Writing the entries of this release again."
    read_images stopped || exit 1
    raise_floor
    write_floor "$LOOK_DEPLOYMENT" "$LOOK_RECEIPT" || floor_not_written
  fi
  finish_switch "$LOOK_DEPLOYMENT" "$LOOK_RECEIPT"
}
