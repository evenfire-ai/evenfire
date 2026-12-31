#!/usr/bin/env bash
# The commands that need the database login of the owner: the pod they run in, and what
# the script says about their answers. Hermetic: every cluster tool is a stand-in over
# files in a temporary directory.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/deploy/scripts/run-control-api-owner-command.sh"
LIBRARY="$ROOT/deploy/scripts/lib/control-api-owner-pod.sh"
export RUBYOPT="--disable-gems -EUTF-8"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bin"
export STATE="$TMP/state"
mkdir -p "$BIN"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/stdout" "$TMP/stderr" "$STATE/calls.log"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; cat "$file" >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

cat >"$BIN/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="${STATE:?}"
unexpected() { printf '%s\n' "$*" >>"$S/unexpected"; echo "unexpected call: $*" >&2; exit 99; }
printf 'kubectl %s\n' "$*" >>"$S/calls.log"
[ "${1:-}" = --context=fixture-context ] || unexpected "$*"
shift
# The three ways in which the scripts name the namespace.
namespace=''
arguments=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --namespace=*) namespace="${1#*=}" ;;
    -n) namespace="$2"; shift ;;
    --) break ;;
    *) arguments+=("$1") ;;
  esac
  shift
done
[ "$namespace" = control-plane ] || [ "${arguments[0]}" = replace ] || unexpected "namespace '$namespace'"
args="${arguments[*]}"
pod() { ruby -rjson -e 'puts JSON.parse(File.read(ARGV[0])).dig(*ARGV[1..]).to_s' "$S/pod.json" "$@"; }
is_ours() { [ -e "$S/pod.json" ] && [ "$(pod metadata labels clerum.io/owner-command-run)" = "${1#clerum.io/owner-command-run=}" ]; }
broken() { [ ! -e "$S/broken-$1" ] || { echo 'Unable to connect to the server' >&2; exit 1; }; }
case "$args" in
  'get pod control-api-owner-command --ignore-not-found -o jsonpath='*)
    broken get-pod
    [ ! -e "$S/pod.json" ] || printf '%s 2026-12-31T01:02:03Z' "$(cat "$S/phase")"
    ;;
  'get pod control-api-owner-command -o json') broken problem; cat "$S/problem.json" ;;
  'get secret control-api-postgres-owner --ignore-not-found -o name')
    [ ! -e "$S/owner-secret" ] || echo secret/control-api-postgres-owner
    ;;
  'get deployment control-api -o json') broken get-deployment; cat "$S/deployment.json" ;;
  'create -f -')
    cat >"$S/created.json"
    broken create
    cp "$S/created.json" "$S/pod.json"
    echo Running >"$S/phase"
    broken create-answer
    echo 'pod/control-api-owner-command created'
    ;;
  'wait --for=condition=Ready --timeout=180s pod/control-api-owner-command')
    [ ! -e "$S/problem.json" ] || { echo 'error: timed out waiting for the condition' >&2; exit 1; }
    ;;
  'exec -i control-api-owner-command -c owner-command')
    [ -e "$S/pod.json" ] || unexpected 'exec without a pod'
    shift
    if [ "$1" = sh ]; then
      # The shell of the pod is real, and what it calls is written down.
      mkdir -p "$S/pod-bin"
      printf '#!/bin/sh\nprintf "%%s\\n" "$@" >"%s/program"\ncat >"%s/stdin"\n' "$S" "$S" >"$S/pod-bin/node"
      chmod 755 "$S/pod-bin/node"
      PATH="$S/pod-bin:/usr/bin:/bin" "$@"
    else
      cat >"$S/stdin"
    fi
    count="$(($(cat "$S/asked" 2>/dev/null || echo 0) + 1))"
    echo "$count" >"$S/asked"
    if [ -e "$S/exec-hangs" ]; then
      : >"$S/hanging"
      # Ends with the answer when the test says so, or with the signal of the group.
      for _ in $(seq 600); do [ ! -e "$S/go-on" ] || break; sleep 0.1; done
    fi
    cat "$S/answer-$count"
    exit "$(cat "$S/code-$count")"
    ;;
  'delete pods -l '*' --grace-period=1 --timeout=60s')
    [ ! -e "$S/signal-at-delete" ] || { rm "$S/signal-at-delete"; kill -INT 0; sleep 1; }
    broken delete
    if is_ours "${arguments[3]}"; then rm "$S/pod.json"; echo 'pod deleted'; else echo 'No resources found' >&2; fi
    ;;
  'delete pod control-api-owner-command --ignore-not-found --timeout=60s') rm -f "$S/pod.json" ;;
  'get pods -l '*' -o name')
    broken get-pods
    ! is_ours "${arguments[3]}" || echo pod/control-api-owner-command
    ;;
  'get configmap control-api-release-floor --ignore-not-found -o jsonpath={.data.deploymentId}')
    broken floor
    [ ! -e "$S/floor.json" ] || ruby -rjson -e 'print JSON.parse(File.read(ARGV[0])).dig("data", "deploymentId").to_s' "$S/floor.json"
    ;;
  'get configmap control-api-release-floor -o json --ignore-not-found')
    broken floor-for-the-guard
    [ ! -e "$S/floor.json" ] || cat "$S/floor.json"
    ;;
  'get configmap control-api-owner-command-state --ignore-not-found -o json')
    broken note
    [ ! -e "$S/note.json" ] || cat "$S/note.json"
    ;;
  'replace -f -') broken replace; cat >"$S/floor.json" ;;
  *) unexpected "$args" ;;
esac
STUB
for tool in gcloud helm minikube docker crane; do
  printf '#!/usr/bin/env bash\nprintf "%s %%s\\n" "$*" >>"$STATE/unexpected"\nexit 99\n' "$tool" >"$BIN/$tool"
done
chmod +x "$BIN"/*
export PATH="$BIN:$PATH"
[ "$(command -v kubectl)" = "$BIN/kubectl" ] || fail 'the real kubectl could be reached'

# The Deployment of the repository, as the cluster would give it.
deployment_of_base() {
  ruby -ryaml -rjson -e '
    documents = File.read(ARGV[0]).split(/^---$/).map { |text| YAML.load(text) }.compact
    puts JSON.generate(documents.find { |one| one["kind"] == "Deployment" && one.dig("metadata", "name") == "control-api" })
  ' "$ROOT/deploy/base/control-plane/control-api.yaml"
}
deployment_of_base >"$TMP/base.json"
[ -s "$TMP/base.json" ] || fail 'the Deployment of the repository was not found'

reset_state() {
  rm -rf "$STATE"
  mkdir -p "$STATE"
  : >"$STATE/calls.log"
  : >"$TMP/stdout"
  : >"$TMP/stderr"
  cp "$TMP/base.json" "$STATE/deployment.json"
}
floor() { # <members of data>
  printf '{"kind":"ConfigMap","metadata":{"resourceVersion":"7"},"data":{%s}}\n' "$1" >"$STATE/floor.json"
}
# answer <number of the question> <exit code> <JSON>
answer() {
  printf '%s\n' "$2" >"$STATE/code-$1"
  printf '%s\n' "$3" >"$STATE/answer-$1"
}
# status_answer <status> <mode> <setup state> <id> <receipt> [missing] [unexpected]: as
# control-api/src/services/identity/activationStatus.ts gives it. An empty id is null.
ADMINISTRATOR=0b9f3c52-1111-4222-8333-444455556666
status_answer() {
  ruby -rjson -e '
    status, mode, setup, id, receipt, missing, unexpected = ARGV.map { |one| one.empty? ? nil : one }
    puts JSON.generate(status: status, mode: mode, setupState: setup, deploymentId: id, receiptId: receipt,
      missing: missing.to_s.split(","), unexpected: unexpected.to_s.split(","),
      administrators: [{ id: "'"$ADMINISTRATOR"'", generation: "3" }])
  ' "$1" "$2" "$3" "$4" "$5" "${6:-}" "${7:-}"
}
run() {
  RC=0
  "$BASH" "$SCRIPT" --context fixture-context "$@" >"$TMP/stdout" 2>"$TMP/stderr" || RC=$?
  [ ! -e "$STATE/unexpected" ] || fail "a call that nobody expected: $(cat "$STATE/unexpected")"
}
# expect <exit code> <what> [pattern in the output] ...
expect() {
  local code="$1" what="$2"
  shift 2
  [ "$RC" = "$code" ] || fail "$what: exit $RC, expected $code"
  for pattern in "$@"; do
    grep -Eq -- "$pattern" "$TMP/stdout" "$TMP/stderr" || fail "$what: nothing says '$pattern'"
  done
}
pod_is_gone() { [ ! -e "$STATE/pod.json" ] || fail "$1: the pod is still there"; }
nothing_created() { [ ! -e "$STATE/created.json" ] || fail "$1: a pod was created"; }

# ---- the call ----

usage_case() {
  RC=0
  "$BASH" "$SCRIPT" "$@" >"$TMP/stdout" 2>"$TMP/stderr" || RC=$?
  expect 2 "a wrong call ($*)" 'Usage:'
  [ ! -s "$STATE/calls.log" ] || fail "a wrong call reached the cluster: $*"
}
reset_state
usage_case
usage_case --command status
grep -q 'context is missing' "$TMP/stderr" || fail 'a call without a context does not say what is wrong'
usage_case --context '' --command status
usage_case --context fixture-context
usage_case --context fixture-context --command other
usage_case --context fixture-context --command status --unknown
usage_case --context fixture-context --command status --email person@example.com
usage_case --context fixture-context --command status --reset-password
usage_case --context fixture-context --command
for id in '' 'a b' '-d' 'a,b'; do
  usage_case --context fixture-context --command status --deployment "$id"
done
pass 'a call without a named context, or with something unknown, does nothing'

# ---- the pod ----

NOT_SWITCHED="$(status_answer not_activated legacy initialized '' '')"
reset_state; answer 1 0 "$NOT_SWITCHED"
run --command status
expect 0 'status of old accounts' 'has the old administrator accounts' 'The release floor says the same'
pod_is_gone 'status of old accounts'
cat >"$TMP/pod-check.rb" <<'RUBY'
require "json"
pod, deployment = ARGV.first(2).map { |path| JSON.parse(File.read(path)) }
template = deployment.dig("spec", "template", "spec")
service = template["containers"].find { |one| one["name"] == "control-api" }
spec, container = pod["spec"], pod["spec"]["containers"][0]
check = ->(what, right) { right or abort("FAIL: #{what}") }
check.("one container only", spec["containers"].size == 1 && !spec.key?("initContainers"))
%w[image imagePullPolicy envFrom resources securityContext volumeMounts].each do |key|
  check.("#{key} is not the one of the service", container[key] == service[key])
end
%w[volumes serviceAccountName nodeSelector affinity tolerations securityContext hostAliases].each do |key|
  check.("#{key} is not the one of the service", spec[key] == template[key])
end
floor = spec["volumes"].find { |one| one.dig("configMap", "name") == "control-api-release-floor" }
check.("the release floor is not mounted", floor &&
  container["volumeMounts"].any? { |one| one["name"] == floor["name"] &&
    one["mountPath"] == "/etc/evenfire/control-api-release-floor" })
# The Service selects this pod too, and finds its port by the name.
%w[ports livenessProbe readinessProbe startupProbe lifecycle].each do |key|
  check.("the pod has #{key}", !container.key?(key))
end
check.("it does not end by itself", spec["restartPolicy"] == "Never" && spec["activeDeadlineSeconds"] == 900)
check.("it does more than wait", container["command"] == ["node", "-e", "setTimeout(() => {}, 900000)"] && !container.key?("args"))
check.("the network rules do not know it", pod.dig("metadata", "labels", "app") == "control-api")
names = container["env"].map { |one| one["name"] }
check.("a setting twice", names.uniq == names)
check.("the restricted role is still required", !names.include?("CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE"))
login = %w[CONTROL_API_PG_CONNECTION_STRING CONTROL_API_MIGRATION_PG_HOST CONTROL_API_MIGRATION_PG_PORT
  POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB]
others = service["env"].reject { |one| (login + ["CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE"]).include?(one["name"]) }
check.("there are no other settings to compare", others.size > 5)
check.("a setting of the service is missing", (others - container["env"]).empty?)
value = container["env"].to_h { |one| [one["name"], one] }
secret = ->(name, from, key) { { "name" => name, "valueFrom" => { "secretKeyRef" => { "name" => from, "key" => key } } } }
if ARGV[2] == "external"
  check.("the login is not the one of the owner", value[login[0]] == secret.(login[0], "control-api-postgres-owner", "connection-string"))
  check.("a login of the cluster is left", (names & login[1..]).empty?)
else
  check.("the login of the service is not hidden", value[login[0]] == { "name" => login[0] })
  check.("the database is another one", value[login[1]]["value"] == "control-postgres.control-plane.svc.cluster.local" && value[login[2]]["value"] == "5432")
  login[3..].each { |name| check.("#{name} is not from the Secret", value[name] == secret.(name, "control-postgres", name)) }
end
RUBY
check_pod() { ruby "$TMP/pod-check.rb" "$STATE/created.json" "$STATE/deployment.json" "$1" 2>&1 || fail "the pod ($1)"; }
check_pod in-cluster

# What an overlay adds comes along: a file, a setting and an address.
reset_state; answer 1 0 "$NOT_SWITCHED"; : >"$STATE/owner-secret"
ruby -rjson -e '
  map = JSON.parse(File.read(ARGV[0]))
  spec = map.dig("spec", "template", "spec")
  spec["volumes"] << { "name" => "authority", "configMap" => { "name" => "fixture-ca" } }
  spec["hostAliases"] = [{ "ip" => "192.0.2.1", "hostnames" => ["registry.example"] }]
  spec["initContainers"] = [{ "name" => "first", "image" => "example/first" }]
  spec["containers"].unshift({ "name" => "beside", "image" => "example/beside" })
  service = spec["containers"].find { |one| one["name"] == "control-api" }
  service["volumeMounts"] << { "name" => "authority", "mountPath" => "/etc/ca" }
  service["env"] << { "name" => "NODE_EXTRA_CA_CERTS", "value" => "/etc/ca/ca.crt" }
  service["env"] << { "name" => "CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE", "value" => "true" }
  File.write(ARGV[0], JSON.generate(map))
' "$STATE/deployment.json"
run --command status --external-database
expect 0 'status with an external database'
check_pod external
pass 'the pod has the settings of the deployed control-api, the release floor and the login of the owner'

reset_state; answer 1 0 "$NOT_SWITCHED"
run --command status --external-database
expect 1 'an external database without its Secret' 'Secret control-api-postgres-owner .* is missing' '(has changed nothing|Nothing was changed)'
nothing_created 'an external database without its Secret'
# An older release has neither of the two. An overlay can have lost one of them.
for part in volumes volumeMounts; do
  reset_state
  PART="$part" ruby -rjson -e '
    map = JSON.parse(File.read(ARGV[0]))
    spec = map.dig("spec", "template", "spec")
    lists = [spec, *spec["containers"]].map { |one| one[ENV["PART"]] }.compact
    lists.any? { |list| list.reject! { |one| one["name"] == "release-floor" } } or abort("no release-floor in #{ENV["PART"]}")
    File.write(ARGV[0], JSON.generate(map))
  ' "$STATE/deployment.json"
  run --command status
  expect 1 "a control-api that does not read the floor ($part)" 'Either it is older than this script' \
    'an overlay replaces its Deployment without the volume release-floor and its mount' 'deploy/base/control-plane/control-api.yaml'
  nothing_created "a control-api that does not read the floor ($part)"
done
for part in get-pod get-deployment floor; do
  reset_state; : >"$STATE/broken-$part"; : >"$STATE/broken-delete"; : >"$STATE/broken-get-pods"
  run --command status
  expect 1 "a cluster that does not answer ($part)" 'Unable to connect' '(has changed nothing|Nothing was changed)'
  nothing_created "a cluster that does not answer ($part)"
  ! grep -q 'may still run' "$TMP/stderr" || fail "a pod that never was may still run ($part)"
done
pass 'without what the command needs no pod is started'

# Somebody else may be in the middle of a switch.
foreign_pod() { # <phase>
  printf '{"metadata":{"labels":{"clerum.io/owner-command-run":"another"}}}' >"$STATE/pod.json"
  printf '%s\n' "$1" >"$STATE/phase"
}
for phase in Running Pending; do
  reset_state; answer 1 0 "$NOT_SWITCHED"; foreign_pod "$phase"
  run --command status
  expect 1 "a pod of somebody else ($phase)" 'is there already, since 2026-12-31T01:02:03Z' \
    'Is somebody else running an owner command' 'delete pod control-api-owner-command --grace-period=1'
  nothing_created "a pod of somebody else ($phase)"
  [ -e "$STATE/pod.json" ] || fail "the pod of somebody else was removed ($phase)"
done
for phase in Succeeded Failed; do
  reset_state; answer 1 0 "$NOT_SWITCHED"; foreign_pod "$phase"
  run --command status
  expect 0 "a pod that has ended ($phase)"
  pod_is_gone "a pod that has ended ($phase)"
done
pass 'a pod that runs for somebody else is left alone'

reset_state
echo '{"status":{"phase":"Pending","containerStatuses":[{"state":{"waiting":{"reason":"ImagePullBackOff","message":"no such image"}}}]}}' >"$STATE/problem.json"
run --command status
expect 1 'a pod that cannot start' 'did not start: ImagePullBackOff: no such image' 'No command ran'
pod_is_gone 'a pod that cannot start'
reset_state
echo '{"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"Unschedulable","message":"no node has room"}]}}' >"$STATE/problem.json"
run --command status
expect 1 'a pod without a node' 'Unschedulable: no node has room'
pod_is_gone 'a pod without a node'
# Then the cluster does not even say what is wrong. A stack trace helps nobody.
reset_state; echo '{"status":{}}' >"$STATE/problem.json"; : >"$STATE/broken-problem"
run --command status
expect 1 'a pod that nobody can look at' 'did not start: the cluster did not say why'
! grep -q 'ParserError' "$TMP/stderr" || fail 'a pod that nobody can look at: there is a stack trace'
pod_is_gone 'a pod that nobody can look at'
reset_state; : >"$STATE/broken-create"
run --command status
expect 1 'a pod that the cluster refuses' 'did not take the pod'
# The cluster has made it, but the answer was lost.
reset_state; : >"$STATE/broken-create-answer"
run --command status
expect 1 'a lost answer' 'No command ran'
[ -e "$STATE/created.json" ] || fail 'the pod of the lost answer was never there'
pod_is_gone 'a lost answer'
pass 'a pod that does not start is removed and says why'

for part in delete get-pods; do
  reset_state; answer 1 0 "$NOT_SWITCHED"; : >"$STATE/broken-$part"
  run --command status
  expect 0 "a pod that may be left ($part)" 'has the old administrator accounts' \
    'nobody knows whether the pod control-api-owner-command is gone' 'ends it by itself after 15 minutes' \
    'kubectl --context fixture-context -n control-plane delete pod'
done
# The caller asks the database about a switch only after this has succeeded.
stopped() { # <exit code> <what>
  RC=0
  "$BASH" -c 'source "$1"; owner_pod_start fixture-context in-cluster || exit 90; owner_pod_stop fixture-context' \
    _ "$LIBRARY" 2>"$TMP/stderr" || RC=$?
  expect "$1" "$2"
}
reset_state
stopped 0 'a removal that the cluster confirms'
pod_is_gone 'a removal that the cluster confirms'
for part in delete get-pods; do
  reset_state; : >"$STATE/broken-$part"
  stopped 1 "a removal that nobody can confirm ($part)"
done
pass 'a removal counts only when the cluster shows that the pod is gone'

# Ctrl-C reaches every process of the terminal, so the run gets a group of its own.
OWN_GROUP='trap("INT", "DEFAULT"); Process.setpgid(0, 0); exec(*ARGV)'
for signal in INT TERM HUP; do
  case "$signal" in HUP) code=129 ;; INT) code=130 ;; TERM) code=143 ;; esac
  for again in once twice; do
    reset_state; : >"$STATE/exec-hangs"
    [ "$again" = once ] || : >"$STATE/signal-at-delete"
    ruby -e "$OWN_GROUP" "$BASH" "$SCRIPT" --context fixture-context --command status \
      >"$TMP/stdout" 2>"$TMP/stderr" &
    group=$!
    for _ in $(seq 100); do [ ! -e "$STATE/hanging" ] || break; sleep 0.1; done
    [ -e "$STATE/hanging" ] || fail "the command did not start ($signal)"
    [ -e "$STATE/pod.json" ] || fail "there was no pod to remove ($signal)"
    kill "-$signal" "-$group"
    RC=0
    wait "$group" || RC=$?
    expect "$code" "an interruption ($signal, $again)"
    pod_is_gone "an interruption ($signal, $again)"
  done
done
# A signal for the script alone: the command ends well, and the run still did not.
for signal in INT TERM HUP; do
  case "$signal" in HUP) code=129 ;; INT) code=130 ;; TERM) code=143 ;; esac
  reset_state; : >"$STATE/exec-hangs"; answer 1 0 "$NOT_SWITCHED"
  ruby -e "$OWN_GROUP" "$BASH" "$SCRIPT" --context fixture-context --command status \
    >"$TMP/stdout" 2>"$TMP/stderr" &
  group=$!
  for _ in $(seq 100); do [ ! -e "$STATE/hanging" ] || break; sleep 0.1; done
  [ -e "$STATE/hanging" ] || fail "the command did not start ($signal for the script)"
  kill "-$signal" "$group"
  sleep 0.3
  : >"$STATE/go-on"
  RC=0
  wait "$group" || RC=$?
  expect "$code" "a signal for the script alone ($signal)"
  pod_is_gone "a signal for the script alone ($signal)"
done
pass 'the pod goes after Ctrl-C and after a signal, also when somebody is impatient'

# ---- the standard input ----

reset_state; answer 1 3 '{"outcome":"refused"}'
WORD="fixture-$(ruby -rsecurerandom -e 'print SecureRandom.hex(6)')"
RC=0
WORD="$WORD" "$BASH" -c '
  source "$1"
  owner_pod_start fixture-context in-cluster || exit 90
  code=0
  printf "%s\n" "$WORD" | owner_pod_exec fixture-context recoverAdministrator.js --reset-password || code=$?
  owner_pod_stop fixture-context || exit 91
  exit "$code"
' _ "$LIBRARY" >"$TMP/stdout" 2>"$TMP/stderr" || RC=$?
[ "$RC" = 3 ] || fail "the exit code of the command is lost: $RC"
[ "$(cat "$TMP/stdout")" = '{"outcome":"refused"}' ] || fail 'the answer of the command is lost'
[ "$(cat "$STATE/stdin")" = "$WORD" ] || fail 'the password did not reach the command'
grep -q -- 'exec -i control-api-owner-command .* node dist/recoverAdministrator.js --reset-password$' "$STATE/calls.log" \
  || fail 'another command ran'
! grep -q "$WORD" "$STATE/calls.log" "$STATE/created.json" "$TMP/stderr" || fail 'the password is in an argument, in the pod or in the log'
pod_is_gone 'a command that refuses'
pass 'a password reaches the command on its standard input only'

# ---- status ----

ENTRIES='"requiredCapabilities":"control-api:identity-canonical,gfs-controller:identity-canonical,workflow-recipes:identity-canonical"'
CANONICAL='"identityAuthority":"canonical","deploymentId":"d-1"'
SWITCHED="$(status_answer activated canonical initialized d-1 r-1)"

# status_case <exit code> <what> <data of the floor, or - for none> <answer> <pattern> ...
status_case() {
  local code="$1" what="$2" data="$3" answer="$4" answer_code=0
  shift 4
  reset_state
  [ "$data" = - ] || floor "$data"
  [[ "$answer" != *'"inconsistent"'* ]] || answer_code=5
  answer 1 "$answer_code" "$answer"
  run --command status
  expect "$code" "$what" "$@"
  pod_is_gone "$what"
  ! grep -q "$ADMINISTRATOR" "$TMP/stdout" "$TMP/stderr" || fail "$what: an account is named"
}
status_case 0 'a switched installation' "$ENTRIES,$CANONICAL,\"identityReceiptId\":\"r-1\"" "$SWITCHED" \
  'was switched to unified accounts. Only a backup leads back' '^Deployment: d-1$' '^Receipt: r-1$' 'The release floor says the same'
grep -q -- '--deployment d-1 --status$' "$STATE/calls.log" || fail 'the question was not about the deployment of the floor'
status_case 0 'an installation that began with unified accounts' "$CANONICAL,\"identityReceiptId\":\"r-1\"" \
  "$(status_answer installed canonical initialized d-1 r-1)" 'began with unified accounts' 'The release floor says the same'
status_case 0 'an installation before its first setup' "$CANONICAL" \
  "$(status_answer installed canonical setup_pending d-1 '')" 'the first setup is not done' 'The release floor says the same'
# control-api serves with this one: it compares a receipt only when the floor names one.
FIRST_SETUP="$(status_answer installed canonical initialized d-1 r-1)"
status_case 0 'a first setup whose receipt is not in the floor' "$ENTRIES,$CANONICAL" "$FIRST_SETUP" \
  'no receipt yet. Administrators can sign in' 'Writing what is missing' 'The release floor says the same now'
floor_is() { # <what> <values of the identity keys>
  [ "$(ruby -rjson -e 'print JSON.parse(File.read(ARGV[0]))["data"].values_at("identityAuthority", "deploymentId", "identityReceiptId").join(" ")' "$STATE/floor.json")" = "$2" ] \
    || fail "$1: the release floor is $(cat "$STATE/floor.json")"
}
floor_is 'a first setup whose receipt is not in the floor' 'canonical d-1 r-1'
status_case 1 'a first setup without the entries' "$CANONICAL" "$FIRST_SETUP" 'could not be written \(entries_missing\)'
status_case 5 'a restored backup from before the switch' "$ENTRIES,$CANONICAL,\"identityReceiptId\":\"r-1\"" \
  "$NOT_SWITCHED" 'has the old administrator accounts' 'does not say the same as the database \(identity_keys_unexpected\)' \
  'lets no administrator in' '(has changed nothing|Nothing was changed)'
status_case 5 'another receipt' "$CANONICAL,\"identityReceiptId\":\"r-0\"" "$SWITCHED" '\(receipt_mismatch\)'
status_case 5 'the database of another installation' "$CANONICAL" \
  "$(status_answer inconsistent canonical initialized d-2 r-1 deployment_id)" 'does not fit together' \
  'Missing: deployment_id' 'Its deployment is d-2, and the question was about d-1' 'another installation' 'Start and stop nothing'
[ "$(cat "$STATE/asked")" = 1 ] || fail 'the id of the floor was replaced by the one of another database'
status_case 1 'damaged keys in the floor' '"identityAuthority":"canonical","deploymentId":"d-1","identityReceiptId":""' \
  "$SWITCHED" 'could not be read or is damaged \(target_unreadable\)'
pass 'status says what the database and the release floor say, and names no account'

# The switch was cut off after its COMMIT: the id is in the database only.
reset_state; floor "$ENTRIES"
answer 1 5 "$(status_answer inconsistent canonical initialized d-1 r-1 deployment_id)"
answer 2 0 "$SWITCHED"
run --command status
expect 0 'a switch without its floor' 'The release floor names no deployment, but the database does: d-1' \
  'was switched to unified accounts' '\(identity_keys_missing\)' 'lets no administrator in' 'The release floor says the same now'
floor_is 'a switch without its floor' 'canonical d-1 r-1'
grep -q -- '--deployment d-1 --status$' "$STATE/calls.log" || fail 'the second question has another id'
[ "$(grep -c ' create -f -$' "$STATE/calls.log")" = 1 ] || fail 'two questions took two pods'
# Something else has set the whole floor back, so the entries of the release are gone too.
reset_state; floor '"requiredCapabilities":"control-api:identity-foundation"'
answer 1 5 "$(status_answer inconsistent canonical initialized d-1 r-1 deployment_id)"
answer 2 0 "$SWITCHED"
run --command status
expect 5 'a switch whose release floor was set back' 'entries_missing' 'Something else has set the release floor back' 'run activate again'
reset_state; floor "$ENTRIES"; answer 1 0 "$SWITCHED"
run --command status --deployment d-1
grep -q -- '--deployment d-1 --status$' "$STATE/calls.log" || fail 'the id of the call was not used'
[ "$(cat "$STATE/asked")" = 1 ] || fail 'the question came twice with an id that was given'
reset_state; floor "$ENTRIES"; answer 1 0 "$SWITCHED"; : >"$STATE/broken-replace"
run --command status --deployment d-1
expect 5 'a floor that cannot be written' 'could not be written \(floor_write_failed\)' 'Run this again'
pass 'an id that only the database knows is found again, and the floor gets it'

note_of() { printf '{"data":{"command":"%s","services":"control-plane/control-api=2","stoppedAt":"2026-12-31T01:02:03Z"}}' "$1" >"$STATE/note.json"; }
reset_state; answer 1 0 "$NOT_SWITCHED"; note_of activate
run --command status
expect 0 'services that a switch has stopped' 'Services are stopped, since 2026-12-31T01:02:03Z' 'run activate again' '--context fixture-context --command start$'
reset_state; answer 1 0 "$SWITCHED"; floor "$ENTRIES,$CANONICAL,\"identityReceiptId\":\"r-1\""; note_of activate
run --command status
expect 0 'services that wait behind a switch' 'Run activate again, it finishes the switch'
reset_state; answer 1 0 "$NOT_SWITCHED"; note_of restore
run --command status
expect 0 'services that a restore has stopped' 'This is for a restore' '--command start$'
reset_state; answer 1 0 "$NOT_SWITCHED"; : >"$STATE/broken-note"
run --command status
expect 1 'a note that cannot be read' 'nobody knows whether services are stopped'
pass 'status says when services are still stopped'

for code in 1 2 3 4 137 143; do
  reset_state; answer 1 "$code" "$NOT_SWITCHED"
  run --command status
  expect 1 "a question without an answer ($code)" "gave no answer \(exit code $code\)" \
    'nobody knows where this installation stands' 'Start and stop nothing'
  pod_is_gone "a question without an answer ($code)"
  [ ! -s "$TMP/stdout" ] || fail "a question without an answer ($code) printed a result"
done
for text in '' 'not JSON' '[]' '{}'; do
  reset_state; answer 1 0 "$text"
  run --command status
  expect 1 "an answer that nobody can read ('$text')" 'nobody knows where this installation stands'
done
reset_state; floor "$CANONICAL"; : >"$STATE/broken-floor-for-the-guard"; answer 1 0 "$SWITCHED"
run --command status
expect 1 'a floor that cannot be read any more' 'nobody knows whether it says the same'
pass 'no answer is never read as an answer'

# ---- recover ----

ADDRESS='somebody@example.com'
RECOVER=(--command recover --email "$ADDRESS" --reason 'nobody can sign in')
recover() { # <standard input> [option] ...
  RC=0
  printf '%s' "$1" | "$BASH" "$SCRIPT" --context fixture-context "${RECOVER[@]}" "${@:2}" >"$TMP/stdout" 2>"$TMP/stderr" || RC=$?
  [ ! -e "$STATE/unexpected" ] || fail "a call that nobody expected: $(cat "$STATE/unexpected")"
  pod_is_gone "recover ${*:2}"
}
reset_state
for arguments in '--email a@b.example' '--reason text' '--email a@b.example --reason text --list' '--email a@b.example --reason text --login x'; do
  # shellcheck disable=SC2086 # These are several arguments.
  usage_case --context fixture-context --command recover $arguments
done
usage_case --context fixture-context --command recover --email a@b.example --reason $'one\ntwo'
SERVES="$ENTRIES,$CANONICAL,\"identityReceiptId\":\"r-1\""
CHANGED='{"outcome":"changed","userId":"'"$ADMINISTRATOR"'","generation":"4"}'
reset_state; floor "$SERVES"; answer 1 0 "$CHANGED"
recover "$WORD"$'\n' --reset-password
expect 0 'a recovery' 'The member is an administrator now' 'sign in at once with the new password'
[ "$(tr '\n' ' ' <"$STATE/program")" = "dist/recoverAdministrator.js --deployment d-1 --reset-password --email $ADDRESS --reason nobody can sign in " ] \
  || fail "the recovery was called in another way: $(cat "$STATE/program")"
! grep -q -- "$ADDRESS\|nobody can sign in" "$STATE/calls.log" "$STATE/created.json" || fail 'the address or the reason is in an argument of kubectl'
[ "$(cat "$STATE/stdin")" = "$WORD" ] || fail 'the new password did not reach the command'
! grep -q -- "$WORD" "$STATE/calls.log" "$STATE/created.json" "$TMP/stdout" "$TMP/stderr" || fail 'the new password is in an argument or in the output'
! grep -q "$ADMINISTRATOR" "$TMP/stdout" "$TMP/stderr" || fail 'a recovery names the account'
reset_state; floor "$SERVES"; answer 1 0 '{"outcome":"already","userId":"x","generation":"4"}'
recover ''
expect 0 'a recovery without a new password' 'was an administrator already'
[ ! -s "$STATE/stdin" ] || fail 'the command got an input that nobody gave'
! grep -q -- '--reset-password' "$STATE/program" || fail 'the password would be set again'
pass 'recover makes a member an administrator, and shows neither the password nor the account'

# The id protects only when it does not come from the database.
reset_state; floor "$ENTRIES"; recover ''
expect 1 'a recovery without unified accounts' 'names no deployment' 'Nothing was changed' '--command status$'
nothing_created 'a recovery without unified accounts'
reset_state; floor "$SERVES"; recover '' --deployment d-2
expect 5 'a recovery for another deployment' 'names the deployment d-1, and not d-2'
nothing_created 'a recovery for another deployment'
reset_state; floor "$SERVES"; : >"$STATE/broken-floor"; recover ''
expect 1 'a recovery without an answer of the floor' 'the release floor could not be read'
nothing_created 'a recovery without an answer of the floor'
reset_state; floor "$SERVES"; note_of restore; recover ''
expect 1 'a recovery in the middle of a restore' 'a restore of the database is not finished' '--command prepare-reopen'
nothing_created 'a recovery in the middle of a restore'
reset_state; floor "$SERVES"; recover '' --reset-password
expect 1 'a recovery without the password' 'no password was given'
nothing_created 'a recovery without the password'
pass 'recover takes the id from the release floor, and does nothing without it'

codes="$(sed -n '/^export type RecoveryRefusal/,/^$/p' "$ROOT/control-api/src/services/identity/administratorRecovery.ts" | grep -o "'[a-z_]*'" | tr -d "'")"
[ "$(wc -l <<<"$codes")" -ge 7 ] || fail 'the refusals of the recovery were not found'
for code in $codes; do
  reset_state; floor "$SERVES"; answer 1 3 "{\"outcome\":\"refused\",\"code\":\"$code\"}"; recover ''
  expect 1 "a recovery that is refused ($code)" "the member was not changed \($code\)"
  ! grep -q 'does not know this reason' "$TMP/stderr" || fail "nothing is said about the refusal $code"
  grep -q "^| \`$code\` " "$ROOT/docs/deploy/production.md" || fail "the guide says nothing about the refusal $code"
done
reset_state; floor "$SERVES"; answer 1 2 ''; recover ''
expect 1 'a recovery that is called in a wrong way' 'not in its form' 'Nothing was changed'
for code in 0 1 4 137; do
  reset_state; floor "$SERVES"; answer 1 "$code" '{"outcome":"unknown"}'; recover ''
  expect 1 "a recovery without an answer ($code)" 'nobody knows whether the member was changed' 'Run the same command again'
done
pass 'every end of a recovery says what to do'

# In a terminal the password is asked for twice, and is not shown.
cat >"$TMP/terminal.rb" <<'RUBY'
require "pty"
words, command = ARGV[0].split(","), ARGV[1..-1]
shown = +""
PTY.spawn(*command) do |output, input, pid|
  begin
    asked = 0
    loop do
      shown << output.readpartial(4096)
      next unless shown.scan(/characters: |once more: /).size > asked
      sleep 0.3
      input.puts words[asked]
      asked += 1
    end
  rescue EOFError, Errno::EIO
  end
  Process.wait(pid)
end
puts shown
exit $?.exitstatus
RUBY
for second in "$WORD" "$WORD-other"; do
  reset_state; floor "$SERVES"; answer 1 0 "$CHANGED"
  RC=0
  ruby "$TMP/terminal.rb" "$WORD,$second" "$BASH" "$SCRIPT" --context fixture-context "${RECOVER[@]}" --reset-password >"$TMP/stdout" || RC=$?
  ! grep -q -- "$WORD" "$TMP/stdout" || fail 'the terminal shows the password'
  if [ "$second" = "$WORD" ]; then
    expect 0 'a password that is typed twice' 'is an administrator now'
    [ "$(cat "$STATE/stdin")" = "$WORD" ] || fail 'the typed password did not reach the command'
  else
    expect 1 'two passwords that differ' 'the two passwords are not the same'
    nothing_created 'two passwords that differ'
  fi
done
pass 'a terminal asks for the password twice and does not show it'

# ---- a result that nobody sees ----

# unseen <shell code> [option] ...: the code gets the call of the script as its arguments.
unseen() {
  RC=0
  { "$BASH" -c "$1" "$BASH" "$SCRIPT" --context fixture-context "${@:2}" 2>"$TMP/stderr" </dev/null || RC=$?
    printf '%s' "$RC" >"$TMP/code"; } | true
  RC="$(cat "$TMP/code")"
  pod_is_gone "${*:2}"
}
for call in 'exec "$0" "$@" >&-' 'exec "$@" >&-'; do
  reset_state; floor "$SERVES"; answer 1 0 "$CHANGED"
  unseen "$call" "${RECOVER[@]}"
  expect 2 'a closed standard output' 'the standard output is closed' 'Nothing was done'
  [ ! -s "$STATE/calls.log" ] || fail 'a call with a closed standard output reached the cluster'
done
for call in 'exec "$0" "$@"' 'trap "" PIPE; exec "$0" "$@"'; do
  reset_state; floor "$SERVES"; answer 1 0 "$CHANGED"
  unseen "$call" "${RECOVER[@]}"
  expect 1 'a recovery that nobody sees' 'did not take the result' 'The member is an administrator now' 'The same command can run again'
  reset_state; floor "$SERVES"; answer 1 0 "$SWITCHED"
  unseen "$call" --command status
  expect 1 'a status that nobody sees' 'did not take the result' 'was switched to unified accounts'
  # What bash could not print must not come once more in front of the next line.
  [ "$(grep -c 'was switched to unified accounts' "$TMP/stderr")" = 1 ] || fail 'a status that nobody sees: a line is there twice'
done
# A question needs no input, and a closed one is like one that has ended.
reset_state; floor "$SERVES"; answer 1 0 "$SWITCHED"
run --command status <&-
expect 0 'a status with a closed standard input' 'The release floor says the same'
reset_state; floor "$SERVES"
run "${RECOVER[@]}" --reset-password <&-
expect 1 'a new password from a closed standard input' 'no password was given. Nothing was changed'
nothing_created 'a new password from a closed standard input'
pass 'a result that nobody sees is no success'

# ---- the guides ----

# Every call in a guide, as it is written there, is one that the script takes. The cluster
# does not answer, so each of them ends early, but never with the usage.
mkdir -p "$TMP/guide-bin" "$TMP/guide/deploy"
printf '#!/bin/sh\necho "Unable to connect to the server" >&2\nexit 1\n' >"$TMP/guide-bin/kubectl"
chmod 755 "$TMP/guide-bin/kubectl"
ln -s "$ROOT/deploy/scripts" "$TMP/guide/deploy/scripts"
echo '{"registry":{"neverConnected":"fixture"}}' >"$TMP/guide/attestation.json"
ruby -e '
  folder = ARGV.shift
  blocks = Dir[ARGV[0] + "/**/*.md"].sort.flat_map { |file| File.read(file, encoding: "UTF-8").scan(/^( *)```bash\n(.*?)^\1```$/m) }
    .map { |indent, body| body.gsub(/^#{indent}/, "") }.select { |body| body.include?("run-control-api-owner-command.sh") }
  blocks.each_with_index { |body, index| File.write(format("%s/block-%02d", folder, index), body) }
' "$TMP/guide" "$ROOT/docs"
commands=''
for block in "$TMP/guide"/block-*; do
  RC=0
  (
    cd "$TMP/guide"
    export PATH="$TMP/guide-bin:$PATH" KCTX=fixture-context REASON='a reason' ADDRESS="$ADDRESS" DEPLOYMENT=d-1 LOGIN=old-admin \
      ATTESTATION=attestation.json APPROVED_BY='Fixture Owner' HANDOVER=not_applicable HANDOVER_REFERENCE='ticket 42'
    "$BASH" "$block" </dev/null
  ) >"$TMP/stdout" 2>"$TMP/stderr" || RC=$?
  ! grep -q '^Usage:' "$TMP/stderr" || fail "the script does not take this call of a guide: $(cat "$block")"
  # Names and addresses are only for a terminal, and here is none.
  [ "$RC" = 1 ] || { [ "$RC" = 2 ] && grep -q 'works only in a terminal' "$TMP/stderr"; } || fail "a call of a guide ends with $RC: $(cat "$block")"
  commands="$commands $(sed -n 's/.*--command \([a-z-]*\).*/\1/p' "$block")"
done
for command in status activate recover stop prepare-reopen prepare-reactivation start; do
  [[ " $commands " == *" $command "* ]] || fail "no guide has the command $command"
done
pass 'the script takes every call in the guides, and the guides have every command'

pass 'control-api owner command'
