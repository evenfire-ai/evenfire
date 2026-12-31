#!/usr/bin/env bash
# Runs a command of the control-api image with the database login of the owner, in a
# pod of its own. Source this file. It needs kubectl and ruby.
#
# The pod only waits, and the command comes by `kubectl exec`: what a command prints
# names accounts, and the output of a pod's own process would stay in the logs of the
# cluster. A password goes to the command on its standard input. It must not be in an
# argument, because those are in the process list and in the audit log of the cluster.
#
# Usage:
#   trap 'owner_pod_stop "$context"' EXIT
#   owner_pod_start "$context" in-cluster || exit 1
#   answer="$(owner_pod_exec "$context" activateUnifiedIdentity.js --status </dev/null)"
#   owner_pod_stop "$context"
#
# There is one name for the pod, so two people cannot run commands at the same time.

OWNER_POD_NAME=control-api-owner-command
OWNER_POD_NAMESPACE=control-plane
# After this time the cluster ends the pod by itself, also when this computer is gone.
OWNER_POD_SECONDS=900
# The Secret of an external database, see docs/deploy/production.md.
OWNER_POD_EXTERNAL_SECRET=control-api-postgres-owner
# Tells the pod of this run from one of somebody else, also when the answer to its
# creation was lost. So the pod that goes at the end is always our own.
OWNER_POD_RUN="$(ruby -rsecurerandom -e 'print SecureRandom.hex(8)')" || return 1
# From right before the creation until the pod is known to be gone.
OWNER_POD_MAY_EXIST=false

owner_pod_note() {
  printf '[owner-command] %s\n' "$*" >&2
}

# For a command that a person copies. The name of a context can have a space.
owner_pod_quoted() { printf '%q' "$1"; }

owner_pod_kubectl() { # <context> <arguments...>
  local context="$1"
  shift
  kubectl --context="$context" --namespace="$OWNER_POD_NAMESPACE" "$@"
}

# owner_pod_manifest <in-cluster|external>: reads the Deployment of control-api and
# prints the pod. The settings of the service decide what a command answers, so the pod
# has all of them, with the volumes. The release floor is one of those. The rest of the
# pod template stays away: probes, and other containers.
#
# It has the label of control-api for the network rules. The Service has the same
# selector, but sends to the port with the name `http`, and this pod names no port.
owner_pod_manifest() {
  ruby -rjson -e '
    name, namespace, seconds, run, database, secret = ARGV
    template = JSON.parse(STDIN.read).dig("spec", "template", "spec")
    service = template["containers"].find { |container| container["name"] == "control-api" } or
      abort("the Deployment control-api has no container control-api")
    floor = (template["volumes"] || []).find { |volume|
      volume.dig("configMap", "name") == "control-api-release-floor" }
    (floor && (service["volumeMounts"] || []).any? { |mount| mount["name"] == floor["name"] }) or
      abort("the control-api that is deployed does not read the release floor. Either it is older than this script, or " \
        "an overlay replaces its Deployment without the volume release-floor and its mount. Then take over both from " \
        "deploy/base/control-plane/control-api.yaml")

    from_secret = ->(name, secret, key) {
      { "name" => name, "valueFrom" => { "secretKeyRef" => { "name" => secret, "key" => key } } }
    }
    connection = "CONTROL_API_PG_CONNECTION_STRING"
    login = if database == "external"
      [from_secret.call(connection, secret, "connection-string")]
    else
      # The empty value hides one that comes with a ConfigMap or Secret of the service.
      [{ "name" => connection },
       { "name" => "CONTROL_API_MIGRATION_PG_HOST",
         "value" => "control-postgres.control-plane.svc.cluster.local" },
       { "name" => "CONTROL_API_MIGRATION_PG_PORT", "value" => "5432" },
       *%w[POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB].map { |key|
         from_secret.call(key, "control-postgres", key) }]
    end
    replaced = login.map { |entry| entry["name"] } + ["CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE"]
    settings = (service["env"] || []).reject { |entry| replaced.include?(entry["name"]) }

    container = service.slice("image", "imagePullPolicy", "envFrom", "resources", "securityContext",
      "volumeMounts", "workingDir").merge(
        "name" => "owner-command", "env" => settings + login,
        "command" => ["node", "-e", "setTimeout(() => {}, #{Integer(seconds) * 1000})"])
    spec = template.reject { |key, _| %w[containers initContainers ephemeralContainers restartPolicy
      terminationGracePeriodSeconds topologySpreadConstraints].include?(key) }
    print JSON.generate(
      "apiVersion" => "v1", "kind" => "Pod",
      "metadata" => { "name" => name, "namespace" => namespace, "labels" => {
        "app" => "control-api", "clerum.io/component" => name, "clerum.io/owner-command-run" => run } },
      "spec" => spec.merge("restartPolicy" => "Never",
        "activeDeadlineSeconds" => Integer(seconds), "containers" => [container]))
  ' "$OWNER_POD_NAME" "$OWNER_POD_NAMESPACE" "$OWNER_POD_SECONDS" "$OWNER_POD_RUN" "$1" \
    "$OWNER_POD_EXTERNAL_SECRET"
}

# Reads a pod and prints why it does not run, as far as the cluster says it.
owner_pod_problem() {
  ruby -rjson -e '
    status = JSON.parse(STDIN.read)["status"] || {}
    waiting = (status["containerStatuses"] || []).map { |one| one.dig("state", "waiting") }.compact
    refused = (status["conditions"] || []).select { |one| one["type"] == "PodScheduled" && one["status"] == "False" }
    said = (waiting + refused).map { |one| [one["reason"], one["message"]].compact.join(": ") }
    puts said.empty? ? "its phase is #{status["phase"] || "unknown"}" : said.join("; ")
  '
}

# Makes room for the pod. One that has ended is only a rest. One that runs may be doing
# something for somebody else, so it is never removed from here.
owner_pod_clear_name() {
  local context="$1" found phase started
  found="$(owner_pod_kubectl "$context" get pod "$OWNER_POD_NAME" --ignore-not-found \
    -o 'jsonpath={.status.phase} {.metadata.creationTimestamp}')" || {
    owner_pod_note "ERROR: the cluster did not answer. Nothing was started."
    return 1
  }
  [ -n "${found// /}" ] || return 0
  phase="${found%% *}"
  started="${found#* }"
  case "$phase" in
    Succeeded | Failed)
      owner_pod_kubectl "$context" delete pod "$OWNER_POD_NAME" --ignore-not-found --timeout=60s >&2 && return 0
      owner_pod_note "ERROR: the pod $OWNER_POD_NAME of an earlier run has ended, but it could not be removed. Nothing was started."
      return 1
      ;;
  esac
  owner_pod_note "ERROR: the pod $OWNER_POD_NAME is there already, since $started. Nothing was started."
  owner_pod_note "Is somebody else running an owner command? Then wait until they are done."
  owner_pod_note "If not, it is left from a run that was cut off. Remove it, then run this again:"
  owner_pod_note "  kubectl --context $(owner_pod_quoted "$context") -n $OWNER_POD_NAMESPACE delete pod $OWNER_POD_NAME --grace-period=1"
  return 1
}

# Starts the pod and waits until it can take a command. Says why when it cannot.
owner_pod_start() { # <context> <in-cluster|external>
  local context="$1" database="$2" deployment manifest pod
  owner_pod_clear_name "$context" || return 1
  if [ "$database" = external ]; then
    pod="$(owner_pod_kubectl "$context" get secret "$OWNER_POD_EXTERNAL_SECRET" --ignore-not-found -o name)" || {
      owner_pod_note "ERROR: the cluster did not answer. Nothing was started."
      return 1
    }
    [ -n "$pod" ] || {
      owner_pod_note "ERROR: the Secret $OWNER_POD_EXTERNAL_SECRET with the login of the database owner is missing. Nothing was started."
      owner_pod_note "Create it as docs/deploy/production.md says under \"Migrate an external database\", then run this again."
      return 1
    }
  fi
  deployment="$(owner_pod_kubectl "$context" get deployment control-api -o json)" || {
    owner_pod_note "ERROR: the Deployment control-api could not be read. Nothing was started."
    return 1
  }
  manifest="$(printf '%s' "$deployment" | owner_pod_manifest "$database")" || {
    owner_pod_note "ERROR: the pod for the command could not be made from the Deployment control-api, see above. Nothing was started."
    return 1
  }
  OWNER_POD_MAY_EXIST=true
  printf '%s' "$manifest" | owner_pod_kubectl "$context" create -f - >&2 || {
    owner_pod_note "ERROR: the cluster did not take the pod $OWNER_POD_NAME, see above. No command ran."
    return 1
  }
  owner_pod_kubectl "$context" wait --for=condition=Ready --timeout=180s "pod/$OWNER_POD_NAME" >&2 && return 0
  if pod="$(owner_pod_kubectl "$context" get pod "$OWNER_POD_NAME" -o json)"; then
    pod="$(printf '%s' "$pod" | owner_pod_problem)"
  else
    pod='the cluster did not say why'
  fi
  owner_pod_note "ERROR: the pod $OWNER_POD_NAME did not start: $pod. No command ran."
  return 1
}

# Runs a program of the image and returns its exit code. Prints what it prints. It
# always reads the standard input, so give it </dev/null when there is nothing to say.
#
# kubectl ends with 1 too when the connection to the cluster breaks, and the program can
# go on then. So only 0 is certain. After everything else call owner_pod_stop, and look
# at the database only when that has succeeded.
owner_pod_exec() { # <context> <file in dist/> <arguments...>
  local context="$1" program="$2"
  shift 2
  owner_pod_kubectl "$context" exec -i "$OWNER_POD_NAME" -c owner-command -- node "dist/$program" "$@"
}

# The same for a call with something about a person in it, such as an address. The
# arguments of kubectl exec can get into the audit log of the cluster. So the values of
# these options are the first lines of the standard input, one line each, and a shell in
# the pod gives them to the program. The program reads what comes after them.
owner_pod_exec_personal() { # <context> <file in dist/> <options, separated by spaces> <arguments...>
  local context="$1" program="$2" options="$3"
  shift 3
  # shellcheck disable=SC2016 # The shell in the pod puts the values in.
  owner_pod_kubectl "$context" exec -i "$OWNER_POD_NAME" -c owner-command -- sh -c \
    'options=$1; program=$2; shift 2; for option in $options; do IFS= read -r value || exit 2; set -- "$@" "$option" "$value"; done; exec node "dist/$program" "$@"' \
    sh "$options" "$program" "$@"
}

# The same in a session of its own. Ctrl-C reaches every process of the terminal, and
# kubectl can take a signal back that its caller has told it to ignore.
owner_pod_exec_apart() { # <context> <file in dist/> <arguments...>
  local context="$1" program="$2"
  shift 2
  owner_pod_apart kubectl --context="$context" --namespace="$OWNER_POD_NAMESPACE" \
    exec -i "$OWNER_POD_NAME" -c owner-command -- node "dist/$program" "$@"
}

owner_pod_apart() { # <program> <arguments...>
  ruby -e 'Process.setsid; exec(*ARGV)' "$@"
}

# Removes the pod of this run, and with it a command that still runs. Success says that
# no process of it is left, or that this run has started none. It never uses --force,
# because that takes the pod out of the list without knowing whether its processes have
# ended.
owner_pod_stop() { # <context>
  local context="$1" left
  local selector="clerum.io/owner-command-run=$OWNER_POD_RUN"
  [ "$OWNER_POD_MAY_EXIST" = true ] || return 0
  owner_pod_kubectl "$context" delete pods -l "$selector" --grace-period=1 --timeout=60s >&2 || true
  if left="$(owner_pod_kubectl "$context" get pods -l "$selector" -o name)" && [ -z "$left" ]; then
    OWNER_POD_MAY_EXIST=false
    return 0
  fi
  owner_pod_note "ERROR: nobody knows whether the pod $OWNER_POD_NAME is gone, so its command may still run."
  owner_pod_note "The cluster ends it by itself after $((OWNER_POD_SECONDS / 60)) minutes. To look and to remove it:"
  owner_pod_note "  kubectl --context $(owner_pod_quoted "$context") -n $OWNER_POD_NAMESPACE get pod $OWNER_POD_NAME"
  owner_pod_note "  kubectl --context $(owner_pod_quoted "$context") -n $OWNER_POD_NAMESPACE delete pod $OWNER_POD_NAME --grace-period=1"
  return 1
}
