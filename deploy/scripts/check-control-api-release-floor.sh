#!/usr/bin/env bash
# Decides whether a control-api release may be applied to a target that has
# already reached a given schema. A release states what it can do by name, in
# the image label ai.evenfire.capabilities and in the tooling file
# control-api-release-capabilities.json. The names every later release must
# have are kept in the ConfigMap control-api-release-floor.
#
# This file is self-contained on purpose: it is also copied, alone, to run from
# another repository. Do not source other repository files from it.
#
# Prints exactly one reason code on stdout; diagnostics go to stderr.
# Exit 0: the release may be applied. Exit 2: usage.
# Exit 3: do not go on. The code says why: the release is refused, or something
# could not be read, so nobody knows. With --record-floor the migration has run
# already, and the floor is not recorded: floor_write_failed when only the write
# failed, floor_not_recorded when the schema is incomplete. --record-entry can end
# with floor_write_failed too: the release is allowed, but the floor is not written.
# With --identity-keys, exit 0 says that the floor is now as asked for.
set -euo pipefail

CAPABILITY_LABEL='ai.evenfire.capabilities'
TOOLING_FILE_NAME='control-api-release-capabilities.json'
FLOOR_CONFIGMAP='control-api-release-floor'
SCHEMA_CAPABILITY='identity-foundation'
SCHEMA_FLOOR_ENTRY="control-api:${SCHEMA_CAPABILITY}"
# What a release needs to run with unified accounts, on every image that decides
# who an administrator is.
AUTHORITY_ENTRIES=(control-api:identity-canonical gfs-controller:identity-canonical
  workflow-recipes:identity-canonical)

usage() {
  cat >&2 <<'EOF'
Usage:
  check-control-api-release-floor.sh --context <ctx> --namespace <ns>
    --image <service>=<ref> [--image <service>=<ref> ...] --tooling-dir <dir>
    [--label-source registry|docker] [--authority-file <path>]
    [--record-floor |
     --record-entry <service>:<capability> ... [--record-deployment <id>] [--dry-run]]
  check-control-api-release-floor.sh --context <ctx> --namespace <ns>
    --identity-keys write --deployment <id> --receipt <id>
  check-control-api-release-floor.sh --context <ctx> --namespace <ns>
    --identity-keys remove|remove-receipt --deployment <id>
  check-control-api-release-floor.sh --context <ctx> --namespace <ns>
    --identity-keys check [--deployment <id> [--receipt <id>]]

  --label-source  registry (default) reads image labels with crane.
                  docker reads them from a minikube profile's image daemon;
                  --context is then the profile name.
  --authority-file
                  Also write there what the floor says about the accounts of
                  this deployment: none, canonical (unified accounts) or damaged.
  --record-floor  Record the floor when the database already has the schema.
                  Use only after the migration succeeded and was verified.
  --record-entry  Add this entry to the floor, whether a floor is recorded or
                  not. The release must have it, and everything the floor
                  requires already. Other keys and entries stay.
  --record-deployment
                  In the same write, record that this deployment has unified
                  accounts (identityAuthority) and its id (deploymentId).
                  Needs identity-canonical for control-api, gfs-controller and
                  workflow-recipes, given or recorded. Refused with
                  deployment_mismatch when the floor has another id, and with
                  target_unreadable when its identity keys are damaged.
  --dry-run       With --record-entry: check the release, and write nothing.
                  A database that cannot be read does not refuse the release
                  here; recording the entries then does.
  --identity-keys Work on the identity keys alone: identityAuthority, deploymentId
                  and identityReceiptId. Every other key stays. It looks at no
                  release, so it asks no registry, no image daemon and no
                  database. For the scripts that switch a deployment to unified
                  accounts or bring it back from a backup; do not call it by hand.
      write           The database says that the deployment has unified accounts.
                      All three keys in one write. Refused with entries_missing
                      when requiredCapabilities does not name identity-canonical
                      for control-api, gfs-controller and workflow-recipes.
      remove          The restored database is from before the switch.
      remove-receipt  The restored database is from before the first setup.
                      Refused with identity_keys_missing when there are none.
      check           Compare, and write nothing. Without --receipt the floor
                      must have none, and without --deployment no identity key:
                      identity_keys_match, or identity_keys_missing,
                      identity_keys_unexpected, deployment_mismatch or
                      receipt_mismatch. With these control-api lets no
                      administrator in. It does with receipt_missing, where only
                      the receipt is not in the floor yet.
                  Each refuses another id with deployment_mismatch or
                  receipt_mismatch, and damaged keys with target_unreadable.

Environment:
  CONTROL_API_FLOOR_DB_WAIT_SECONDS
                  Bound on the wait for control-postgres (default 120).
                  The database is not read when the recorded floor names the
                  new schema.
EOF
  exit 2
}

note() {
  printf '[release-floor] %s\n' "$*" >&2
}

note_database_not_answering() {
  note "control-postgres is deployed but not answering in namespace ${NAMESPACE}. If this release is refused, bring it back first, then run this again"
}

finish() {
  printf '%s\n' "$1"
  case "$1" in
    floor_not_crossed | floor_missing | floor_recorded | eligible) exit 0 ;;
    identity_keys_written | identity_keys_removed | identity_keys_unchanged | identity_keys_match) exit 0 ;;
    *) exit 3 ;;
  esac
}

image_for() {
  local entry
  for entry in ${IMAGES[@]+"${IMAGES[@]}"}; do
    if [ "${entry%%=*}" = "$1" ]; then
      printf '%s' "${entry#*=}"
      return 0
    fi
  done
  return 1
}

CONTEXT=""
NAMESPACE=""
TOOLING_DIR=""
LABEL_SOURCE=registry
AUTHORITY_FILE=""
RECORD_FLOOR=false
RECORD_ENTRIES=()
RECORD_DEPLOYMENT=""
DRY_RUN=false
IDENTITY_KEYS=""
IDENTITY_DEPLOYMENT=""
IDENTITY_RECEIPT=""
IMAGES=()
ID_FORM='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
while [ "$#" -gt 0 ]; do
  case "$1" in
    --context | --namespace | --image | --tooling-dir | --label-source | --authority-file | --record-entry | --record-deployment | \
      --identity-keys | --deployment | --receipt)
      [ "$#" -ge 2 ] || usage
      case "$1" in
        --context) CONTEXT="$2" ;;
        --namespace) NAMESPACE="$2" ;;
        --image)
          [[ "$2" =~ ^[a-z0-9-]+=.+$ ]] || usage
          if image_for "${2%%=*}" >/dev/null; then
            note "${2%%=*} was given twice"
            usage
          fi
          IMAGES+=("$2")
          ;;
        --tooling-dir) TOOLING_DIR="$2" ;;
        --label-source) LABEL_SOURCE="$2" ;;
        --authority-file) AUTHORITY_FILE="$2" ;;
        --record-entry)
          [[ "$2" =~ ^[a-z0-9-]+:[a-z0-9-]+$ ]] || usage
          RECORD_ENTRIES+=("$2")
          ;;
        --record-deployment)
          [[ "$2" =~ $ID_FORM ]] || usage
          RECORD_DEPLOYMENT="$2"
          ;;
        --identity-keys)
          case "$2" in write | remove | remove-receipt | check) ;; *) usage ;; esac
          IDENTITY_KEYS="$2"
          ;;
        --deployment)
          [[ "$2" =~ $ID_FORM ]] || usage
          IDENTITY_DEPLOYMENT="$2"
          ;;
        --receipt)
          [[ "$2" =~ $ID_FORM ]] || usage
          IDENTITY_RECEIPT="$2"
          ;;
      esac
      shift 2
      ;;
    --record-floor)
      RECORD_FLOOR=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    *) usage ;;
  esac
done
[ -n "$CONTEXT" ] && [ -n "$NAMESPACE" ] || usage
if [ -n "$IDENTITY_KEYS" ]; then
  # What belongs to a release has no meaning here, and must not seem to be checked.
  [ "${#IMAGES[@]}${#RECORD_ENTRIES[@]}$TOOLING_DIR$AUTHORITY_FILE$RECORD_DEPLOYMENT" = 00 ] &&
    [ "$RECORD_FLOOR$DRY_RUN" = falsefalse ] || usage
  case "$IDENTITY_KEYS" in
    write) [ -n "$IDENTITY_DEPLOYMENT" ] && [ -n "$IDENTITY_RECEIPT" ] || usage ;;
    remove*) [ -n "$IDENTITY_DEPLOYMENT" ] && [ -z "$IDENTITY_RECEIPT" ] || usage ;;
    check) [ -n "$IDENTITY_DEPLOYMENT" ] || [ -z "$IDENTITY_RECEIPT" ] || usage ;;
  esac
else
  [ -d "$TOOLING_DIR" ] && [ -z "$IDENTITY_DEPLOYMENT$IDENTITY_RECEIPT" ] || usage
  if [ "${#IMAGES[@]}" = 0 ]; then
    note "no --image was given"
    usage
  fi
fi
case "$LABEL_SOURCE" in registry | docker) ;; *) usage ;; esac
if [ "${#RECORD_ENTRIES[@]}" = 0 ]; then
  [ -z "$RECORD_DEPLOYMENT" ] && [ "$DRY_RUN" = false ] || usage
else
  [ "$RECORD_FLOOR" = false ] || usage
fi
DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-120}"
[[ "$DB_WAIT_SECONDS" =~ ^[1-9][0-9]*$ ]] || usage

kctl() {
  kubectl --context="$CONTEXT" "$@"
}

# Empty output with status 0 means the ConfigMap does not exist.
read_floor_configmap() {
  kctl get configmap "$FLOOR_CONFIGMAP" -n "$NAMESPACE" -o json --ignore-not-found
}

# Prints the recorded entries, one per line. Prints nothing when
# requiredCapabilities is absent; fails when it is present and malformed.
floor_entries() {
  [ -n "$1" ] || return 0
  printf '%s' "$1" | ruby -rjson -e '
    data = JSON.parse(STDIN.read).fetch("data", nil) || {}
    exit 0 unless data.key?("requiredCapabilities")
    entries = data["requiredCapabilities"].to_s.split(",").map(&:strip)
    abort("malformed requiredCapabilities") if entries.empty? ||
      !entries.all? { |entry| entry.match?(/\A[a-z0-9-]+:[a-z0-9-]+\z/) }
    puts entries
  '
}

# Prints three lines: what the floor says about the accounts of this deployment
# (none, canonical or damaged), its deployment id and its receipt. An authority that
# is not known here is damaged too. The rule is that of readIdentityFloor
# (control-api/src/services/identity/authorityMode.ts).
floor_identity() {
  printf '%s' "$1" | ruby -rjson -e '
    text = STDIN.read
    data = (text.empty? ? {} : JSON.parse(text)).fetch("data", nil) || {}
    authority, deployment, receipt = %w[identityAuthority deploymentId identityReceiptId].map do |key|
      data[key].to_s.strip if data.key?(key)
    end
    damaged = authority.nil? ? (deployment || receipt) :
      (authority != "canonical" || deployment == "" || receipt == "")
    puts damaged ? "damaged" : (authority || "none"), deployment.to_s, receipt.to_s
  '
}

# not_deployed | absent | present | partial | unreadable
database_state() {
  local deployment tables recorded=f
  if ! deployment="$(kctl get deployment control-postgres -n "$NAMESPACE" -o name --ignore-not-found)"; then
    echo unreadable
    return 0
  fi
  if [ -z "$deployment" ]; then
    echo not_deployed
    return 0
  fi
  # A database that is still starting is not unreadable yet.
  if ! kctl rollout status deployment/control-postgres -n "$NAMESPACE" \
    --timeout="${DB_WAIT_SECONDS}s" >&2; then
    note_database_not_answering
    echo unreadable
    return 0
  fi
  if ! tables="$(database_query "SELECT to_regclass('public.identity_migration_plans') IS NOT NULL,
      to_regclass('public.identity_migration_journal') IS NOT NULL,
      to_regclass('public.schema_migrations') IS NOT NULL;")" ||
    ! [[ "$tables" =~ ^[tf]\|[tf]\|[tf]$ ]]; then
    note_database_not_answering
    echo unreadable
    return 0
  fi
  # A query that names a missing table fails, so ask for the row only when
  # schema_migrations exists.
  if [[ "$tables" == *'|t' ]]; then
    if ! recorded="$(database_query "SELECT EXISTS (SELECT 1 FROM public.schema_migrations
        WHERE version ~ '_identity_migration_foundation\$');")" ||
      ! [[ "$recorded" =~ ^[tf]$ ]]; then
      note_database_not_answering
      echo unreadable
      return 0
    fi
  fi
  case "${tables%|*}|${recorded}" in
    'f|f|f') echo absent ;;
    't|t|t') echo present ;;
    *) echo partial ;;
  esac
}

database_query() {
  kctl exec -i deployment/control-postgres -n "$NAMESPACE" -- \
    sh -lc 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<<"$1"
}

# Points the Docker CLI at the daemon scripts/minikube/build-images.sh builds
# into for this profile: minikube's own for one node, the host for several.
use_profile_docker_daemon() {
  local nodes env_script
  nodes="$(kctl get nodes -o name)" || return 1
  [ -n "$nodes" ] || return 1
  [ "$(printf '%s\n' "$nodes" | wc -l | tr -d ' ')" = 1 ] || return 0
  env_script="$(minikube -p "$CONTEXT" docker-env --shell bash)" || return 1
  grep -q 'export DOCKER_HOST=' <<<"$env_script" || return 1
  eval "$env_script"
  unset DOCKER_API_VERSION
}

# Prints the capability names of an image config, one per line. A missing label
# means the image has none; input that is not an image config is an error.
label_capabilities() {
  ruby -rjson -e '
    document = JSON.parse(STDIN.read)
    document = document.fetch(0) if document.is_a?(Array)
    config = document["config"] || document.fetch("Config")
    labels = (config && config["Labels"]) || {}
    puts labels.fetch(ARGV.fetch(0), "").split(",").map(&:strip).reject(&:empty?)
  ' "$CAPABILITY_LABEL"
}

image_capabilities() {
  local document
  case "$LABEL_SOURCE" in
    registry) document="$(crane config --platform linux/amd64 "$1")" || return 1 ;;
    docker) document="$(docker image inspect "$1")" || return 1 ;;
  esac
  printf '%s' "$document" | label_capabilities
}

tooling_capabilities() {
  local file="${TOOLING_DIR}/${TOOLING_FILE_NAME}"
  # A release without the file has no capability.
  [ -e "$file" ] || return 0
  ruby -rjson -e '
    names = JSON.parse(File.read(ARGV.fetch(0))).fetch("capabilities", [])
    abort("capabilities must be a list of names") unless
      names.is_a?(Array) && names.all? { |name| name.is_a?(String) }
    puts names
  ' "$file"
}

# Returns 0 when the pins have every entry and 1 when one lacks. Ends the run
# when a pin is missing or cannot be read: that is never read as "older".
pins_are_capable() {
  local entry service capability ref names tooling=""
  for entry in "$@"; do
    service="${entry%%:*}"
    if ! image_for "$service" >/dev/null; then
      note "the floor names ${service}, but no ${service} image was given"
      finish pin_missing
    fi
  done
  if [ "$LABEL_SOURCE" = docker ] && ! use_profile_docker_daemon; then
    note "could not select the image daemon of minikube profile ${CONTEXT}"
    finish pin_unreadable
  fi
  tooling="$(tooling_capabilities)" || finish pin_unreadable
  local capable=0
  for entry in "$@"; do
    service="${entry%%:*}"
    capability="${entry#*:}"
    ref="$(image_for "$service")"
    names="$(image_capabilities "$ref")" || {
      note "the labels of the ${service} image could not be read: ${ref}"
      finish pin_unreadable
    }
    if ! grep -Fxq -- "$capability" <<<"$names"; then
      note "image ${ref} lacks ${capability}"
      capable=1
    fi
    if [ "$service" = control-api ] && ! grep -Fxq -- "$capability" <<<"$tooling"; then
      note "the deploy tooling in ${TOOLING_DIR} lacks ${capability}"
      capable=1
    fi
  done
  return "$capable"
}

# record_floor <ConfigMap as read> <deployment id or empty> <entry> ...
# Writes back the ConfigMap as read, plus the entries it lacks and the identity
# of the deployment. The resourceVersion it carries makes the API server refuse
# the write if the ConfigMap changed meanwhile, and a create is refused if
# another writer created it first. Returns 2 when there is nothing to add.
record_floor() {
  local current="$1" deployment="$2" verb=replace merged status=0
  shift 2
  [ -n "$current" ] || verb=create
  merged="$(printf '%s' "$current" | ruby -rjson -e '
    name, namespace, deployment, *entries = ARGV
    text = STDIN.read
    map = text.empty? ? {
      "apiVersion" => "v1", "kind" => "ConfigMap",
      "metadata" => { "name" => name, "namespace" => namespace },
    } : JSON.parse(text)
    data = map["data"] || {}
    recorded = data["requiredCapabilities"].to_s.split(",").map(&:strip)
    missing = entries.uniq - recorded
    wanted = missing.empty? ? {} : { "requiredCapabilities" => (recorded + missing).join(",") }
    wanted.merge!("identityAuthority" => "canonical", "deploymentId" => deployment) unless
      deployment.empty?
    map["data"] = data.merge(wanted)
    exit 2 if map["data"] == data
    print JSON.generate(map)
  ' "$FLOOR_CONFIGMAP" "$NAMESPACE" "$deployment" "$@")" || status=$?
  [ "$status" = 0 ] || return "$status"
  printf '%s' "$merged" | kctl "$verb" -f - >&2 || return 1
}

# change_identity_keys <ConfigMap as read> <key>[=<value>] ...
# Writes the ConfigMap back with these keys, or without a key that has no value. As in
# record_floor, the resourceVersion makes the API server refuse a write over a change
# that somebody else made meanwhile.
change_identity_keys() {
  local current="$1" changed
  shift
  changed="$(printf '%s' "$current" | ruby -rjson -e '
    map = JSON.parse(STDIN.read)
    ARGV.each do |change|
      key, value = change.split("=", 2)
      value ? map["data"][key] = value : map["data"].delete(key)
    end
    print JSON.generate(map)
  ' "$@")" || return 1
  printf '%s' "$changed" | kctl replace -f - >&2
}

# The whole of --identity-keys. It ends the run.
finish_identity_keys() {
  local configmap="$1" authority="$2" deployment="$3" receipt="$4"
  local where="ConfigMap ${NAMESPACE}/${FLOOR_CONFIGMAP}" entry
  local changes=()
  if [ "$authority" = damaged ]; then
    note "the identity keys of ${where} are damaged or unknown; repair them by hand"
    finish target_unreadable
  fi
  if [ "$IDENTITY_KEYS" = check ] && [ -z "$IDENTITY_DEPLOYMENT" ]; then
    [ "$authority" = canonical ] || finish identity_keys_match
    note "${where} says that deployment ${deployment} has unified accounts"
    finish identity_keys_unexpected
  fi
  if [ -n "$deployment" ] && [ "$deployment" != "$IDENTITY_DEPLOYMENT" ]; then
    note "${where} belongs to deployment ${deployment}, not ${IDENTITY_DEPLOYMENT}"
    finish deployment_mismatch
  fi
  case "$IDENTITY_KEYS" in
    write)
      for entry in "${AUTHORITY_ENTRIES[@]}"; do
        if ! grep -Fxq -- "$entry" <<<"$recorded_entries"; then
          note "${where} does not require ${entry}. Record the entries first, with --record-entry"
          finish entries_missing
        fi
      done
      if [ -n "$receipt" ] && [ "$receipt" != "$IDENTITY_RECEIPT" ]; then
        note "${where} has receipt ${receipt}, not ${IDENTITY_RECEIPT}"
        finish receipt_mismatch
      fi
      # A new installation has everything but the receipt until its first setup.
      [ "$deployment/$receipt" != "$IDENTITY_DEPLOYMENT/$IDENTITY_RECEIPT" ] || finish identity_keys_unchanged
      changes=(identityAuthority=canonical "deploymentId=${IDENTITY_DEPLOYMENT}"
        "identityReceiptId=${IDENTITY_RECEIPT}")
      ;;
    remove)
      [ "$authority" = canonical ] || finish identity_keys_unchanged
      changes=(identityAuthority deploymentId identityReceiptId)
      ;;
    remove-receipt | check)
      if [ "$authority" = none ] || [ -z "$deployment" ]; then
        note "${where} does not say that deployment ${IDENTITY_DEPLOYMENT} has unified accounts"
        finish identity_keys_missing
      fi
      if [ "$IDENTITY_KEYS" = check ]; then
        [ "$receipt" != "$IDENTITY_RECEIPT" ] || finish identity_keys_match
        note "${where} has receipt ${receipt:-(none)}, and not ${IDENTITY_RECEIPT:-(none)}"
        [ -n "$receipt" ] || finish receipt_missing
        finish receipt_mismatch
      fi
      [ -n "$receipt" ] || finish identity_keys_unchanged
      changes=(identityReceiptId)
      ;;
  esac
  change_identity_keys "$configmap" "${changes[@]}" || finish_floor_write_failed
  [ "$IDENTITY_KEYS" = write ] || finish identity_keys_removed
  finish identity_keys_written
}

finish_floor_write_failed() {
  note "could not write ConfigMap ${NAMESPACE}/${FLOOR_CONFIGMAP}"
  finish floor_write_failed
}

# An unreadable floor is refused whatever the pins are.
floor_configmap="$(read_floor_configmap)" || finish target_unreadable
recorded_entries="$(floor_entries "$floor_configmap")" || finish target_unreadable
if [ -n "$AUTHORITY_FILE$RECORD_DEPLOYMENT$IDENTITY_KEYS" ]; then
  identity="$(floor_identity "$floor_configmap")" || finish target_unreadable
  {
    IFS= read -r recorded_authority
    IFS= read -r recorded_deployment
    IFS= read -r recorded_receipt
  } <<<"$identity"$'\n\n'
  [ -z "$AUTHORITY_FILE" ] || printf '%s\n' "$recorded_authority" >"$AUTHORITY_FILE"
fi

if [ -n "$IDENTITY_KEYS" ]; then
  finish_identity_keys "$floor_configmap" "$recorded_authority" "$recorded_deployment" "$recorded_receipt"
fi

if [ "${#RECORD_ENTRIES[@]}" -gt 0 ]; then
  if [ -n "$RECORD_DEPLOYMENT" ]; then
    if [ "$recorded_authority" = damaged ]; then
      note "the identity keys of ConfigMap ${NAMESPACE}/${FLOOR_CONFIGMAP} are damaged or unknown; repair them by hand"
      finish target_unreadable
    fi
    if [ -n "$recorded_deployment" ] && [ "$recorded_deployment" != "$RECORD_DEPLOYMENT" ]; then
      note "ConfigMap ${NAMESPACE}/${FLOOR_CONFIGMAP} belongs to deployment ${recorded_deployment}, not ${RECORD_DEPLOYMENT}"
      finish deployment_mismatch
    fi
    # The authority closes the old administrator accounts, so it is never
    # recorded for a release that has nothing in their place.
    known_entries="$(printf '%s\n' "$recorded_entries" "${RECORD_ENTRIES[@]}")"
    for entry in "${AUTHORITY_ENTRIES[@]}"; do
      if ! grep -Fxq -- "$entry" <<<"$known_entries"; then
        note "--record-deployment needs the entry ${entry}, given or recorded"
        exit 2
      fi
    done
  fi
  # Once the floor names the schema, the database is not asked again. Until then
  # a write also records what the schema in it demands.
  if ! grep -Fxq -- "$SCHEMA_FLOOR_ENTRY" <<<"$recorded_entries"; then
    database="$(database_state)"
    if [ "$database" = unreadable ] && [ "$DRY_RUN" = true ]; then
      # Bringing it back may take the very run that this check comes before.
      # The write asks again and needs an answer.
      note "WARNING: the database could not be read; this check assumes that it has the schema that needs ${SCHEMA_CAPABILITY}"
      database=partial
    fi
    case "$database" in
      not_deployed | absent) ;;
      present | partial) RECORD_ENTRIES=("$SCHEMA_FLOOR_ENTRY" "${RECORD_ENTRIES[@]}") ;;
      *) finish target_unreadable ;;
    esac
  fi
  # shellcheck disable=SC2086
  pins_are_capable $recorded_entries "${RECORD_ENTRIES[@]}" || finish release_below_floor
  [ "$DRY_RUN" = false ] || finish eligible
  record_status=0
  record_floor "$floor_configmap" "$RECORD_DEPLOYMENT" "${RECORD_ENTRIES[@]}" || record_status=$?
  case "$record_status" in
    0) finish floor_recorded ;;
    2) finish eligible ;;
    *) finish_floor_write_failed ;;
  esac
fi

# A recorded floor that names the schema decides without the database, so that a
# broken one cannot block the release that repairs it.
if [ -n "$recorded_entries" ]; then
  # Entries match [a-z0-9:-], so word splitting yields exactly one per line.
  # shellcheck disable=SC2086
  pins_are_capable $recorded_entries || finish release_below_floor
  if grep -Fxq -- "$SCHEMA_FLOOR_ENTRY" <<<"$recorded_entries"; then
    finish eligible
  fi
  # The floor says nothing about the schema yet, so the database decides, as it
  # does before the first record. That record adds the entry.
  note "the recorded floor does not name ${SCHEMA_FLOOR_ENTRY}, so the database decides"
fi

database="$(database_state)"
case "$database" in
  # Both outcomes are the same here, so nothing is asked of a registry.
  not_deployed | absent) finish floor_not_crossed ;;
  unreadable)
    # A verified migration must not end quietly without its floor.
    [ "$RECORD_FLOOR" = false ] || finish target_unreadable
    # In a subshell: when a label cannot be read either, the database stays the
    # reason, as it is the one to repair.
    (pins_are_capable "$SCHEMA_FLOOR_ENTRY") >/dev/null || finish target_unreadable
    note "WARNING: the database could not be read; this release has ${SCHEMA_CAPABILITY}, so it may be applied whatever the database holds"
    finish eligible
    ;;
esac
pins_are_capable "$SCHEMA_FLOOR_ENTRY" || finish release_below_floor
if [ "$database" = present ] && [ "$RECORD_FLOOR" = true ]; then
  record_floor "$floor_configmap" "" "$SCHEMA_FLOOR_ENTRY" || finish_floor_write_failed
  finish floor_recorded
fi
if [ "$RECORD_FLOOR" = true ]; then
  # A migration must not end quietly without its floor here either.
  note "the database has only a part of the ${SCHEMA_CAPABILITY} schema: the schema is incomplete, so there is nothing to record yet. Look at the migration: its Job log says what it did"
  finish floor_not_recorded
fi
note "WARNING: the database has the ${SCHEMA_CAPABILITY} schema (${database}) but no floor is recorded for it"
finish floor_missing
