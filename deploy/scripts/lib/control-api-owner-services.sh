#!/usr/bin/env bash
# Stops everything that uses the control database, and starts it again as it was.
# Source this file after control-api-owner-pod.sh. It needs kubectl and ruby.
#
# How many replicas there were stands in one note in the cluster. So whoever goes on
# after an interruption finds it, also on another computer. The note is written before
# the first service stops, and goes when all of them are started again.

SERVICES_NOTE=control-api-owner-command-state
# The hosts of recipes hold access for one hour and get no new one while control-api is
# stopped. They still look healthy afterwards.
SERVICES_LONG_STOP_SECONDS=3000
# Looks, two seconds apart.
SERVICES_LOOKS=60

services_kubectl() { # <context> <namespace> <arguments...>
  local context="$1" namespace="$2"
  shift 2
  kubectl --context="$context" --namespace="$namespace" "$@"
}

services_time() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# services_patiently <function> <arguments...>: asks again when the cluster gives no
# answer. One call that fails must not start everything again.
services_patiently() {
  local try answer
  for ((try = 1; try <= 5; try++)); do
    if answer="$("$@")"; then
      [ -z "$answer" ] || printf '%s\n' "$answer"
      return 0
    fi
    sleep 2
  done
  return 1
}

# services_setting <container> <key>: reads a Deployment, prints a value of its settings.
services_setting() {
  ruby -rjson -e '
    containers = JSON.parse(STDIN.read).dig("spec", "template", "spec", "containers")
    container = containers.find { |one| one["name"] == ARGV[0] } || {}
    puts (container["env"] || []).find { |one| one["name"] == ARGV[1] }&.fetch("value", nil).to_s
  ' "$1" "$2"
}

# services_counts <context>: prints <namespace>/<deployment>=<replicas> for everything
# that is installed, in the order in which it stops. host-context-controller comes first,
# because it starts the controllers of the Global File System again. Those are looked for
# in all namespaces: an installation can have a namespace of its own for them.
services_counts() {
  local context="$1" service count all
  for service in host-context-controller control-api trace-maintenance-worker workflow-recipes; do
    count="$(services_kubectl "$context" control-plane get deployment "$service" --ignore-not-found \
      -o 'jsonpath={.spec.replicas}')" || return 1
    [ -z "$count" ] || printf 'control-plane/%s=%s\n' "$service" "$count"
  done
  all="$(kubectl --context="$context" get deployments --all-namespaces \
    -o 'jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}={.spec.replicas}{"\n"}{end}')" || return 1
  for service in gfsc-writer gfsc-reader; do
    grep "/$service=" <<<"$all" || true
  done
}

# services_to_stop <context>: prints the same before something stops. The database shows no
# service that has no connection at the moment. So one that this script does not stop would
# go on writing below a switch or a restore, and nobody would see it. When it is not certain
# which controllers of the Global File System belong to this installation, it is refused.
services_to_stop() {
  local context="$1" counts places setting
  counts="$(services_counts "$context")" || {
    owner_pod_note "ERROR: the services could not be read, see above. They are looked for in all namespaces."
    owner_pod_note "If you may not do that, somebody else has to run this. This has to answer yes:"
    owner_pod_note "  kubectl --context $(owner_pod_quoted "$context") auth can-i list deployments --all-namespaces"
    return 1
  }
  places="$(sed -n 's|/gfsc-.*||p' <<<"$counts" | sort -u)"
  case "$places" in
    '') ;;
    *$'\n'*)
      owner_pod_note "ERROR: there are Deployments gfsc-writer or gfsc-reader in more than one namespace: ${places//$'\n'/ }"
      owner_pod_note "An installation has one Global File System, so nobody knows which of them use this database."
      owner_pod_note "Find out what the others are. When nothing needs them, delete these Deployments, and run the same command again."
      return 1
      ;;
    *)
      setting="$(services_files_setting "$context")" || return 1
      if [ -n "$setting" ] && [ "$setting" != "$places" ]; then
        owner_pod_note "ERROR: the Deployments gfsc-writer and gfsc-reader are in the namespace $places, and host-context-controller uses $setting."
        owner_pod_note "Its setting is CONTEXT_MAPPER_GFS_NAMESPACE, and without it the namespace is gfs. Correct the setting, or"
        owner_pod_note "delete these Deployments when nothing needs them. Then run the same command again."
        return 1
      fi
      ;;
  esac
  printf '%s\n' "$counts"
}

# Prints the namespace that host-context-controller uses for the Global File System, or
# nothing when that is not a plain value in its Deployment.
services_files_setting() { # <context>
  local controller
  controller="$(owner_pod_kubectl "$1" get deployment host-context-controller -o json)" || {
    owner_pod_note "ERROR: the Deployment host-context-controller could not be read, see above."
    return 1
  }
  printf '%s' "$controller" | ruby -rjson -e '
    containers = JSON.parse(STDIN.read).dig("spec", "template", "spec", "containers")
    container = containers.find { |one| one["name"] == "host-context-controller" } || {}
    setting = (container["env"] || []).find { |one| one["name"] == "CONTEXT_MAPPER_GFS_NAMESPACE" }
    exit if setting ? setting["valueFrom"] : (container["envFrom"] || []).any?
    print setting.to_h["value"].to_s.empty? ? "gfs" : setting["value"]
  '
}

# Sets NOTE_COMMAND (activate, restore, or empty when there is no note), NOTE_SERVICES,
# NOTE_STOPPED_AT and NOTE_REOPENED_AT.
# shellcheck disable=SC2034 # The commands read these.
services_read_note() { # <context>
  local text
  NOTE_COMMAND='' NOTE_SERVICES='' NOTE_STOPPED_AT='' NOTE_REOPENED_AT=''
  text="$(owner_pod_kubectl "$1" get configmap "$SERVICES_NOTE" --ignore-not-found -o json)" || {
    owner_pod_note "ERROR: the cluster did not answer, so nobody knows whether services are stopped."
    return 1
  }
  [ -n "$text" ] || return 0
  text="$(printf '%s' "$text" | ruby -rjson -e '
    data = JSON.parse(STDIN.read)["data"] || {}
    command, services, *times = %w[command services stoppedAt reopenedAt].map { |key| data[key].to_s }
    right = %w[activate restore].include?(command) &&
      services.split.any? && services.split.all? { |one| one.match?(%r{\A[a-z0-9-]+/[a-z0-9-]+=\d+\z}) } &&
      times.all? { |one| one.empty? || one.match?(/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\z/) }
    right or exit 1
    puts command, services.split.join(" "), times
  ')" || {
    owner_pod_note "ERROR: the ConfigMap $OWNER_POD_NAMESPACE/$SERVICES_NOTE is damaged. It says how many replicas to start again."
    owner_pod_note "Repair it by hand. Until then nothing is started or stopped."
    return 1
  }
  {
    read -r NOTE_COMMAND
    read -r NOTE_SERVICES
    read -r NOTE_STOPPED_AT || true
    read -r NOTE_REOPENED_AT || true
  } <<<"$text"
}

# services_write_note <context> <activate|restore> <namespace/deployment=replicas> ...
# Refused by the cluster when there is a note already, so nobody loses the first counts.
services_write_note() {
  local context="$1"
  shift
  ruby -rjson -e '
    name, namespace, command, *services = ARGV
    print JSON.generate("apiVersion" => "v1", "kind" => "ConfigMap",
      "metadata" => { "name" => name, "namespace" => namespace },
      "data" => { "command" => command, "services" => services.join(" ") })
  ' "$SERVICES_NOTE" "$OWNER_POD_NAMESPACE" "$@" | owner_pod_kubectl "$context" create -f - >&2
}

# services_note_is_ours <context>: whether the note still says what this run has read or
# written. Somebody else can take it over, as `stop` does for a restore, and then their
# database must not get running services, nor may their note go.
services_note_is_ours() {
  local now
  now="$(services_patiently services_note_now "$1")" || return 1
  [ "$now" != "$NOTE_COMMAND/$NOTE_SERVICES/$NOTE_STOPPED_AT/$NOTE_REOPENED_AT" ] || return 0
  if [ -z "${now%%/*}" ]; then
    owner_pod_note "ERROR: somebody else has deleted the note about the stopped services meanwhile."
    owner_pod_note "Talk to them before you go on. Nothing more was started. These were the counts: $NOTE_SERVICES"
    return 1
  fi
  owner_pod_note "ERROR: somebody else has changed the note about the stopped services meanwhile. It is for: ${now%%/*}"
  owner_pod_note "Talk to them before you go on. Nothing more was started, and their note stays."
  return 1
}

services_note_now() { # <context>
  services_read_note "$1" && printf '%s\n' "$NOTE_COMMAND/$NOTE_SERVICES/$NOTE_STOPPED_AT/$NOTE_REOPENED_AT"
}

services_add_to_note() { # <context> <key> <value without quotes>
  owner_pod_kubectl "$1" patch configmap "$SERVICES_NOTE" --type=merge \
    -p "{\"data\":{\"$2\":\"$3\"}}" >&2
}

# shellcheck disable=SC2034 # The commands read these.
services_delete_note() { # <context>
  services_note_is_ours "$1" || return 1
  owner_pod_kubectl "$1" delete configmap "$SERVICES_NOTE" --ignore-not-found >&2 || return 1
  NOTE_COMMAND='' NOTE_SERVICES='' NOTE_STOPPED_AT='' NOTE_REOPENED_AT=''
}

# services_running <context> <app> ...: prints the pods of these services that have not
# ended. A pod that is being deleted still counts: its process can write until the end.
# The pod of this run has the label of control-api too. It does not count, but one of
# another run does. Those of the Global File System count in every namespace.
services_running() {
  local context="$1" pods controllers
  shift
  pods="$(services_kubectl "$context" control-plane get pods -o json)" || return 1
  controllers="$(kubectl --context="$context" get pods --all-namespaces -l app=gfs-controller -o json)" || return 1
  printf '[%s,%s]' "$pods" "$controllers" | ruby -rjson -e '
    own, *apps = ARGV
    pods = JSON.parse(STDIN.read).flat_map { |list| list.fetch("items") }
    puts pods.select { |pod| apps.include?(pod.dig("metadata", "labels", "app")) }
      .reject { |pod| pod.dig("metadata", "labels", "clerum.io/owner-command-run") == own }
      .reject { |pod| %w[Succeeded Failed].include?(pod.dig("status", "phase")) }
      .map { |pod| pod["metadata"].values_at("namespace", "name").join("/") }
  ' "$OWNER_POD_RUN" "$@"
}

SERVICES_APPS=(control-api trace-maintenance-worker workflow-recipes gfs-controller host-context-controller)

services_wait_gone() { # <context> <app> ...
  local context="$1" look left
  shift
  for ((look = 1; look <= SERVICES_LOOKS; look++)); do
    left="$(services_patiently services_running "$context" "$@")" || return 1
    [ -n "$left" ] || return 0
    sleep 2
  done
  owner_pod_note "ERROR: these pods still run, so not everything is stopped:"
  # shellcheck disable=SC2086 # One name for each argument.
  printf '[owner-command]   %s\n' $left >&2
  return 1
}

# services_scale <context> stop|start <deployment> ...: to nothing, or to the count of the
# note. One that the note does not name is not installed.
services_scale() {
  local context="$1" direction="$2" name service count
  shift 2
  for name in "$@"; do
    for service in $NOTE_SERVICES; do
      [ "${service%=*}" = "${service%%/*}/$name" ] || continue
      count=0
      [ "$direction" = stop ] || count="${service#*=}"
      services_kubectl "$context" "${service%%/*}" scale "deployment/$name" "--replicas=$count" >&2 || return 1
    done
  done
}

# Stops everything in the note, and succeeds only when no pod of it is left: a service
# without a connection can open one again as long as its process runs. Then it writes
# down the time, because what the services gave out last is valid from then on.
services_stop() { # <context>
  local context="$1" left now
  left="$(services_patiently services_running "$context" "${SERVICES_APPS[@]}")" || return 1
  services_scale "$context" stop host-context-controller || return 1
  services_wait_gone "$context" host-context-controller || return 1
  services_scale "$context" stop control-api trace-maintenance-worker workflow-recipes gfsc-writer gfsc-reader || return 1
  services_wait_gone "$context" "${SERVICES_APPS[@]}" || return 1
  if [ -z "$NOTE_STOPPED_AT" ] || [ -n "$left" ]; then
    now="$(services_time)"
    services_add_to_note "$context" stoppedAt "$now" || {
      # The time may be there, although its answer was lost.
      now="$(services_read_note "$context" && printf '%s' "$NOTE_STOPPED_AT")" && NOTE_STOPPED_AT="$now"
      return 1
    }
    NOTE_STOPPED_AT="$now"
  fi
}

# services_came_back <context>: prints what runs, or is told to run, after the stop. No
# output means that everything is as this script has left it.
services_came_back() {
  local context="$1" counts service
  counts="$(services_counts "$context")" || return 1
  for service in $counts; do
    [ "${service#*=}" = 0 ] || printf '%s has %s replicas\n' "${service%=*}" "${service#*=}"
  done
  services_running "$context" "${SERVICES_APPS[@]}"
}

services_start_control_api() { # <context>
  services_scale "$1" start control-api || return 1
  services_kubectl "$1" control-plane rollout status deployment/control-api --timeout=300s >&2
}

# services_reads_floor <context> <deployment> <receipt>: waits until every pod of
# control-api sees these in its release floor, or none when they are empty. The cluster
# can give a new pod the floor of a minute ago, and with that one control-api lets no
# administrator in. A pod that has ended, as after an eviction, stays in the list for
# days and answers nothing.
services_reads_floor() {
  local context="$1" look pods pod seen behind=''
  for ((look = 1; look <= SERVICES_LOOKS; look++)); do
    pods="$(services_kubectl "$context" control-plane get pods -l 'app=control-api,!clerum.io/component' \
      --field-selector=status.phase=Running -o 'jsonpath={range .items[*]}{.metadata.name}{" "}{end}')" || return 1
    behind=''
    for pod in $pods; do
      # shellcheck disable=SC2016 # The program is JavaScript.
      seen="$(services_kubectl "$context" control-plane exec "$pod" -c control-api -- node -e '
        const { existsSync, readFileSync } = require("node:fs")
        const folder = process.env.CONTROL_API_RELEASE_FLOOR_DIR || "/etc/evenfire/control-api-release-floor"
        const read = file => (existsSync(file) ? readFileSync(file, "utf8").trim() : "")
        console.log("floor:" + ["deploymentId", "identityReceiptId"].map(key => read(`${folder}/${key}`)).join(":"))
      ' </dev/null 2>/dev/null)" || seen=''
      [ "$seen" = "floor:$2:$3" ] || behind="$pod"
    done
    [ -n "$pods" ] && [ -z "$behind" ] && return 0
    sleep 2
  done
  if [ -n "$behind" ]; then
    owner_pod_note "ERROR: $behind does not see the new release floor yet."
  else
    owner_pod_note "ERROR: no pod of control-api was found, so nobody knows whether it sees the new release floor."
  fi
  return 1
}

services_start_rest() { # <context>
  services_scale "$1" start gfsc-writer gfsc-reader workflow-recipes trace-maintenance-worker host-context-controller
}

services_stopped_long() {
  [ -n "$NOTE_STOPPED_AT" ] && ruby -rtime -e '
    exit Time.now - Time.iso8601(ARGV[0]) > Integer(ARGV[1])
  ' "$NOTE_STOPPED_AT" "$SERVICES_LONG_STOP_SECONDS"
}
