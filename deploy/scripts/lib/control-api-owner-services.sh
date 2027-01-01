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
# in all namespaces, without those of other installations.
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
    { grep "/$service=" <<<"$all" || true; } | services_without_others
  done
}

# FILES_OTHERS has the namespaces of the Global File Systems that certainly belong to other
# installations of this cluster. As long as nobody has looked, everything counts as ours.
unset FILES_OTHERS
services_is_of_others() { # <namespace>
  case " ${FILES_OTHERS:-} " in *" $1 "*) ;; *) return 1 ;; esac
}

# Leaves these out of what services_counts prints.
services_without_others() {
  local line
  while IFS= read -r line; do
    case "$line" in */gfsc-*) ! services_is_of_others "${line%%/*}" || continue ;; esac
    printf '%s\n' "$line"
  done
}

# services_files_users <context>: for every host-context-controller of the cluster the
# namespace that it uses for its Global File System, as services_values prints it. That is
# how the cluster says to whom one belongs.
services_files_users() {
  services_values "$1" --all-namespaces host-context-controller CONTEXT_MAPPER_GFS_NAMESPACE gfs
}

# services_runs_place <context>: the namespace in which this installation has its recipes
# and their runs, or a "?" and the reason why nobody knows it. workflow-recipes watches
# only this one, and may make runs only there.
services_runs_place() {
  services_values "$1" --namespace=control-plane workflow-recipes CLERUM_SANDBOX_NAMESPACE sandbox-recipes |
    sed 's/^control-plane //'
}

# services_values <context> <where> <deployment> <key> <default>: one line for every
# Deployment with this name, its namespace and the value of this setting in it. When that
# cannot be read there is a "?" and the reason. <where> is --all-namespaces or one of them.
services_values() {
  local context="$1" where="$2" found maps='' place name map
  shift 2
  found="$(kubectl --context="$context" get deployments "$where" \
    --field-selector="metadata.name=$1" -o json)" || return 1
  while read -r place name; do
    [ -n "$name" ] || continue
    map="$(services_patiently services_kubectl "$context" "$place" get configmap "$name" --ignore-not-found -o json </dev/null)" || map=false
    maps="$maps$(printf ',["%s/%s",%s]' "$place" "$name" "${map:-null}")"
  done <<<"$(printf '[%s]' "$found" | services_values_of maps "$@")"
  printf '[%s%s]' "$found" "$maps" | services_values_of values "$@"
}

# services_values_of maps|values <deployment> <key> <default>: reads [<the Deployments>,
# [<ConfigMap>, <what is in it, null, or false when it could not be read>], ...]. Prints the
# ConfigMaps that can decide, or the values as Kubernetes gives them to the container, which
# has the name of the Deployment: a later entry wins, `env` wins over `envFrom`, and what is
# optional can be missing. An empty one means the default.
services_values_of() {
  ruby -rjson -e '
    wanted, name_of_box, key, default = ARGV
    found, *maps = JSON.parse(STDIN.read)
    maps = maps.to_h
    places = found.fetch("items").map do |deployment|
      place = deployment.dig("metadata", "namespace")
      box = deployment.dig("spec", "template", "spec", "containers").find { |one| one["name"] == name_of_box } || {}
      # A plain value, or a ConfigMap, the name in it, and whether it has to be there.
      sources = (box["envFrom"] || []).select { |one| key.start_with?(one["prefix"].to_s) }
        .map { |one| [one["configMapRef"], key.delete_prefix(one["prefix"].to_s), false] }
      sources += (box["env"] || []).select { |one| one["name"] == key }.map do |one|
        from = one["valueFrom"] or next one["value"].to_s
        [from["configMapKeyRef"], from.dig("configMapKeyRef", "key"), true]
      end
      sources = sources.drop(sources.rindex { |one| one.is_a?(String) }.to_i)
      if wanted == "maps"
        sources.each { |map, _| puts "#{place} #{map["name"]}" if map.is_a?(Hash) }
        next
      end
      value, unknown = "", nil
      sources.each do |map, name, needed|
        (value, unknown = map, nil; next) if map.is_a?(String)
        (unknown = "it may come from a Secret or a place that this script does not read"; next) unless map
        what = "the ConfigMap #{map["name"]}"
        object = maps["#{place}/#{map["name"]}"]
        if object == false then unknown = "#{what} could not be read, see above"
        elsif object.nil? then unknown = "#{what} is missing" unless map["optional"]
        elsif (object["data"] || {}).key?(name) then value, unknown = object["data"][name], nil
        elsif needed && !map["optional"] then unknown = "#{what} has no #{name}"
        end
      end
      value = default if value.empty?
      unknown ||= "#{value.inspect} is not the name of a namespace" unless value.match?(/\A[a-z0-9]([a-z0-9-]*[a-z0-9])?\z/)
      puts "#{place} #{unknown ? "? #{unknown}" : value}"
      place
    end
    puts "control-plane ? there is no such Deployment" unless wanted == "maps" || places.include?("control-plane")
  ' "$@"
}

# services_know_others <what services_files_users has printed>: sets FILES_OTHERS. A
# namespace that our own controller uses too is not in it, and there is none in it when
# nobody knows which one that is.
services_know_others() {
  FILES_OTHERS="$(awk '
    $1 == "control-plane" { ours = $2; next }
    $2 != "?" { named[$2] = 1 }
    END { if (ours != "?") for (one in named) if (one != ours) printf "%s ", one }
  ' <<<"$1")"
  FILES_OTHERS="${FILES_OTHERS% }"
}

# services_look_for_others <context>: the same for whoever has not called services_to_stop.
services_look_for_others() {
  local users unknown
  [ -z "${FILES_OTHERS+known}" ] || return 0
  users="$(services_patiently services_files_users "$1")" || return 1
  services_know_others "$users"
  unknown="$(services_files_unknown "$users")"
  [ -z "$unknown" ] || {
    owner_pod_note "WARNING: this script cannot read which namespace these use for their Global File System."
    owner_pod_note "So one that belongs to another installation can count as one of this installation:"
    services_note_lines "$unknown"
  }
}

services_files_unknown() { sed -n 's|^\([^ ]*\) ? |\1/host-context-controller: |p' <<<"$1"; }
services_note_lines() {
  local line
  while IFS= read -r line; do owner_pod_note "  $line"; done <<<"$1"
}

# services_to_stop <context>: sets SERVICES_COUNTS to the same as services_counts, before
# something stops. The database shows no service that has no connection at the moment. So
# one that this script does not stop would go on writing below a switch or a restore, and
# nobody would see it. When it is not certain to whom a Global File System belongs, it is
# refused.
services_to_stop() {
  local context="$1" users all place wrong=''
  FILES_OTHERS=''
  users="$(services_files_users "$context")" && all="$(services_counts "$context")" || {
    owner_pod_note "ERROR: the services could not be read, see above. They are looked for in all namespaces."
    owner_pod_note "If you may not do that, somebody else has to run this. This has to answer yes:"
    owner_pod_note "  kubectl --context $(owner_pod_quoted "$context") auth can-i list deployments --all-namespaces"
    return 1
  }
  services_know_others "$users"
  for place in $(sed -n 's|/gfsc-.*||p' <<<"$all" | sort -u); do
    services_files_are_clear "$place" "$users" || wrong=yes
  done
  [ -z "$wrong" ] || return 1
  # shellcheck disable=SC2034 # The commands read it.
  SERVICES_COUNTS="$(services_without_others <<<"$all")"
}

# services_files_are_clear <namespace of a Global File System> <what services_files_users
# has printed>: says what is not clear, and what to do. FILES_SAID has what this run has
# said already about those of other installations: `activate` looks more than once.
unset FILES_SAID
services_files_are_clear() {
  local place="$1" users="$2" ours others unknown said
  ours="$(sed -n 's/^control-plane //p' <<<"$users")"
  others="$(awk -v place="$place" '$1 != "control-plane" && $2 == place { printf "%s%s", separator, $1; separator = " and " }' <<<"$users")"
  unknown="$(services_files_unknown "$users")"
  if services_is_of_others "$place"; then
    said="The Global File System in the namespace $place belongs to another installation: the host-context-controller of $others uses it. It is left alone."
    case "${FILES_SAID:-}" in *"$said"*) return 0 ;; esac
    owner_pod_note "$said"
    FILES_SAID="${FILES_SAID:-}$said"
    return 0
  fi
  if [ "$ours" = "$place" ]; then
    [ -n "$others" ] || return 0
    owner_pod_note "ERROR: gfsc-writer or gfsc-reader is in the namespace $place, and more than one host-context-controller uses it: in control-plane and $others."
    owner_pod_note "So nobody knows whose it is. Every installation needs a namespace of its own for this. Correct"
    owner_pod_note "CONTEXT_MAPPER_GFS_NAMESPACE where $place is wrong, and run the same command again."
  elif [ -n "$unknown" ]; then
    owner_pod_note "ERROR: gfsc-writer or gfsc-reader is in the namespace $place, and nobody knows whose it is. This script cannot read which namespace these use:"
    services_note_lines "$unknown"
    owner_pod_note "Such a Deployment needs CONTEXT_MAPPER_GFS_NAMESPACE as a plain value, or somebody has to run this who"
    owner_pod_note "may read it. Then run the same command again."
  else
    owner_pod_note "ERROR: gfsc-writer or gfsc-reader is in the namespace $place, and host-context-controller uses $ours. No other one uses $place."
    owner_pod_note "The setting is CONTEXT_MAPPER_GFS_NAMESPACE, and without it the namespace is gfs. Correct it, or"
    owner_pod_note "delete these Deployments when nothing needs them. Then run the same command again."
  fi
  return 1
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
# another run does. Those of the Global File System count in every namespace, but not those
# that certainly belong to another installation.
services_running() {
  local context="$1" pods controllers
  shift
  pods="$(services_kubectl "$context" control-plane get pods -o json)" || return 1
  controllers="$(kubectl --context="$context" get pods --all-namespaces -l app=gfs-controller -o json)" || return 1
  printf '[%s,%s]' "$pods" "$controllers" | ruby -rjson -e '
    own, others, *apps = ARGV
    pods = JSON.parse(STDIN.read).flat_map { |list| list.fetch("items") }
    puts pods.select { |pod| apps.include?(pod.dig("metadata", "labels", "app")) }
      .reject { |pod| pod.dig("metadata", "labels", "app") == "gfs-controller" && others.split.include?(pod.dig("metadata", "namespace")) }
      .reject { |pod| pod.dig("metadata", "labels", "clerum.io/owner-command-run") == own }
      .reject { |pod| %w[Succeeded Failed].include?(pod.dig("status", "phase")) }
      .map { |pod| pod["metadata"].values_at("namespace", "name").join("/") }
  ' "$OWNER_POD_RUN" "${FILES_OTHERS:-}" "$@"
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
