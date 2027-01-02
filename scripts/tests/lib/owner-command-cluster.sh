#!/usr/bin/env bash
# For the tests of run-control-api-owner-command.sh. Source this file: it makes a copy of
# the scripts, puts stand-ins for every cluster tool in front of PATH, and has the
# helpers. The cluster itself is owner-command-cluster.rb.

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
export RUBYOPT="--disable-gems -EUTF-8"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bin"
export STATE="$TMP/state"
mkdir -p "$BIN" "$TMP/tmp"
export TMPDIR="$TMP/tmp"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/stdout" "$TMP/stderr" "$STATE/calls.log"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; tail -60 "$file" >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

# Not by `env`: that of Ubuntu can start a process of its own, and a signal for kubectl
# would reach only that one.
{
  printf '#!%s\n' "$(command -v ruby)"
  tail -n +2 "$ROOT/scripts/tests/lib/owner-command-cluster.rb"
} >"$BIN/kubectl"
chmod 755 "$BIN/kubectl"
for tool in gcloud helm minikube docker curl; do
  printf '#!/usr/bin/env bash\nprintf "%s %%s\\n" "$*" >>"$STATE/unexpected"\nexit 99\n' "$tool" >"$BIN/$tool"
done
# The waiting loops only need the other program to get on.
printf '#!/usr/bin/env bash\nexec /bin/sleep 0.02\n' >"$BIN/sleep"
cat >"$BIN/crane" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STATE/crane.log"
[ ! -e "$STATE/no-crane" ] || { echo 'Error: UNAUTHORIZED: authentication required' >&2; exit 1; }
labels="$(cat "$STATE/labels")"
case "$*" in *:older) labels=identity-foundation ;; esac
printf '{"config":{"Labels":{"ai.evenfire.capabilities":"%s"}}}\n' "$labels"
STUB
chmod +x "$BIN"/*
export PATH="$BIN:$PATH"
for tool in kubectl gcloud helm minikube docker crane curl; do
  [ "$(command -v "$tool")" = "$BIN/$tool" ] || fail "the real $tool could be reached"
done

# The scripts as they are, with two exceptions: the client, which has a test of its own,
# and what this release can do.
SCRIPTS="$TMP/checkout/deploy/scripts"
mkdir -p "$TMP/checkout/deploy"
cp -R "$ROOT/deploy/scripts" "$SCRIPTS"
SCRIPT="$SCRIPTS/run-control-api-owner-command.sh"
printf '{"capabilities":["identity-foundation","identity-canonical"]}\n' >"$SCRIPTS/control-api-release-capabilities.json"
cat >"$SCRIPTS/identity-migration-client.sh" <<'STUB'
#!/usr/bin/env bash
IFS= read -r word
printf '%s\n' "$*" >>"$STATE/client.log"
printf '%s' "$word" >"$STATE/word"
[ -e "$STATE/forward" ] || { echo 'refused: no_connection' >&2; exit 1; }
case "${*: -1}" in
  attest)
    code="$(cat "$STATE/attest-code" 2>/dev/null || echo 0)"
    [ "$code" = 0 ] || echo 'refused: observation_stale (HTTP 409)' >&2
    exit "$code"
    ;;
  manifest)
    cat "$STATE/manifest"
    ! grep -q BLOCKED "$STATE/manifest" || exit 3
    ;;
esac
STUB

deployment_of() { # <file> <name>
  ruby -ryaml -rjson -e '
    documents = File.read(ARGV[0]).split(/^---$/).map { |text| YAML.load(text) }.compact
    puts JSON.generate(documents.find { |one| one["kind"] == "Deployment" && one.dig("metadata", "name") == ARGV[1] })
  ' "$ROOT/deploy/base/control-plane/$1" "$2"
}
deployment_of control-api.yaml control-api >"$TMP/control-api.json"
[ -s "$TMP/control-api.json" ] || fail 'the Deployment of the repository was not found'

DIGEST="$(printf 'a%.0s' $(seq 64))"
FOUNDATION='control-api:identity-foundation'
ENTRIES="$FOUNDATION,control-api:identity-canonical,gfs-controller:identity-canonical,workflow-recipes:identity-canonical"

# A cluster that serves with old accounts, in which nothing is against the switch.
reset_cluster() {
  rm -rf "$STATE"
  mkdir -p "$STATE"
  printf 'identity-foundation,identity-canonical' >"$STATE/labels"
  printf '{"status":"READY_FOR_REVALIDATION","digest":"%s","approved":[{"legacyAdminId":"old-1","userId":"user-1","branch":"existing_user","email":"somebody"}],"blockers":[]}\n' \
    "$DIGEST" >"$STATE/manifest"
  : >"$TMP/stdout"
  : >"$TMP/stderr"
  ruby -rjson -e '
    base = JSON.parse(File.read(ARGV[0]))
    plain = ->(name, env = []) { { "spec" => { "template" => { "spec" => { "containers" => [{ "name" => name, "image" => "example/#{name}:1", "env" => env }] } } } } }
    one = ->(count, object) { { "replicas" => count, "object" => object } }
    files = [{ "name" => "CONTEXT_MAPPER_GFSC_IMAGE", "value" => "example/gfs-controller:1" },
      { "name" => "CONTEXT_MAPPER_GFS_NAMESPACE", "value" => "files" }]
    puts JSON.generate(
      "db" => { "mode" => "legacy", "setup" => "initialized", "id" => nil, "receipt" => nil, "open" => { "sessions" => 5, "invitations" => 2 } },
      "digest" => ARGV[1], "addresses" => { "digest" => "b" * 64, "accounts" => [] }, "services" => [], "pods" => [],
      "runs" => [], "proxy" => plain.("rpc-proxy"),
      "maps" => { "control-api-config" => { "data" => { "WORKFLOW_APPROVAL_REFRESH_TTL_SEC" => "3600" } }, "control-api-release-floor" => { "kind" => "ConfigMap",
        "metadata" => { "name" => "control-api-release-floor", "namespace" => "control-plane", "resourceVersion" => "7" },
        "data" => { "requiredCapabilities" => ARGV[2] } } },
      "deployments" => {
        "control-plane/host-context-controller" => one.(1, plain.("host-context-controller", files)),
        "control-plane/control-api" => one.(3, base),
        "control-plane/trace-maintenance-worker" => one.(0, plain.("trace-maintenance-worker")),
        "control-plane/workflow-recipes" => one.(2, plain.("workflow-recipes")),
        "files/gfsc-writer" => one.(1, plain.("gfsc")).merge("idle" => true), "files/gfsc-reader" => one.(2, plain.("gfsc")).merge("idle" => true) })
  ' "$TMP/control-api.json" "$DIGEST" "$FOUNDATION" >"$STATE/cluster.json"
  cp "$STATE/cluster.json" "$STATE/first.json"
}
# cluster <Ruby>: changes `c`, the cluster, or prints something about it.
cluster() {
  ruby -rjson -e '
    file = "#{ENV.fetch("STATE")}/cluster.json"
    c = JSON.parse(File.read(file))
    eval(ARGV[0])
    File.write(file, JSON.generate(c))
  ' "$1"
}
# Where the controllers of the file system are, and what host-context-controller says about
# it. With the first ones it is certain what has to stop, and with the others it is not.
# From `other` on there is a second installation, whose file system is in files-b.
FILES_CERTAIN='plain valueFrom envFrom default none other other-map only-other other-unread'
FILES_UNCERTAIN='two elsewhere not-default unread both theirs-unread unread-both'
files_are() { # <one of these>
  cluster 'one = c["deployments"]
    key = "CONTEXT_MAPPER_GFS_NAMESPACE"
    second = lambda do |from|
      other = JSON.parse(JSON.generate(one["control-plane/host-context-controller"])).merge("other" => true)
      other["object"]["spec"]["template"]["spec"]["containers"][0].merge!({ "env" => [] }.merge(from))
      one["control-plane-b/host-context-controller"] = other
    end
    files_b = -> { %w[writer reader].each { |name| one["files-b/gfsc-#{name}"] = one["files/gfsc-#{name}"].merge("other" => true) } }
    named = ->(place) { { "env" => [{ "name" => key, "value" => place }] } }
    from_map = { "envFrom" => [{ "configMapRef" => { "name" => "x" } }] }
    box = one["control-plane/host-context-controller"]["object"]["spec"]["template"]["spec"]["containers"][0]
    setting = box["env"].find { |env| env["name"] == "CONTEXT_MAPPER_GFS_NAMESPACE" }
    case "'"$1"'"
    when "valueFrom" then setting.delete("value"); setting["valueFrom"] = { "configMapKeyRef" => { "name" => "x", "key" => "y" } }; c["maps"]["x"] = { "data" => { "y" => "files" } }
    when "envFrom" then box["env"].delete(setting); box.merge!(from_map); c["maps"]["x"] = { "data" => { key => "files" } }
    when "default" then box["env"].delete(setting); %w[writer reader].each { |name| one["gfs/gfsc-#{name}"] = one.delete("files/gfsc-#{name}") }
    when "none" then %w[writer reader].each { |name| one.delete("files/gfsc-#{name}") }
    when "two" then one["old/gfsc-reader"] = one["files/gfsc-reader"]
    when "elsewhere" then setting["value"] = "elsewhere"
    when "not-default" then box["env"].delete(setting)
    when "unread" then box["env"].delete(setting); box.merge!(from_map); c["forbidden"] = ["x"]
    when "other" then second.(named.("files-b")); files_b.()
    when "other-map" then second.(from_map); files_b.(); c["maps"]["control-plane-b/x"] = { "data" => { key => "files-b" } }
    when "only-other"
      second.(named.("files-b")); files_b.(); %w[writer reader].each { |name| one.delete("files/gfsc-#{name}") }
      box["env"].delete(setting); box.merge!(from_map); c["maps"]["x"] = { "data" => { key => "files" } }
    when "other-unread" then second.(from_map); c["forbidden"] = ["control-plane-b/x"]
    when "both" then second.(named.("files"))
    when "theirs-unread" then second.(from_map); files_b.(); c["forbidden"] = ["control-plane-b/x"]
    when "unread-both" then second.(named.("files")); box["env"].delete(setting); box.merge!(from_map); c["forbidden"] = ["x"]
    end'
}
files_refusal() { # <one of these>: what the script says
  case "$1" in
    two) echo 'in the namespace old, and host-context-controller uses files\. No other one uses old' ;;
    elsewhere) echo 'in the namespace files, and host-context-controller uses elsewhere' ;;
    not-default) echo 'in the namespace files, and host-context-controller uses gfs' ;;
    both) echo 'in the namespace files, and more than one host-context-controller uses it: in control-plane and control-plane-b\.' ;;
    theirs-unread) echo '  control-plane-b/host-context-controller: the ConfigMap x could not be read' ;;
    *) echo '  control-plane/host-context-controller: the ConfigMap x could not be read' ;;
  esac
}
# Only what nobody needs may go, and the file system of somebody else is not that.
files_advice() { # <what> <one of these>
  case "$2" in
    two | elsewhere | not-default) expect 1 "$1" 'delete these Deployments' ;;
    *) not_said "$1" 'delete these' ;;
  esac
}
# What the second installation has, where there is one, runs as before.
others_run() { # <what>
  never_called "$1" 'namespace=(files-b|control-plane-b) (scale|patch|delete|create)'
  [ -z "$(cluster 'print c["deployments"].select { |_, one| one["other"] && one["replicas"].zero? }.keys.join(" ")')" ] ||
    fail "$1: the other installation was stopped"
}
fault() { # <kind> <number of the call, or its text> [signal]
  case "$2" in
    *[!0-9]*) printf '{"kind":"%s","text":"%s","with":"%s"}' "$1" "$2" "${3:-INT}" ;;
    *) printf '{"kind":"%s","at":%s,"with":"%s"}' "$1" "$2" "${3:-INT}" ;;
  esac >"$STATE/fault"
}

# In a process group of its own, because Ctrl-C reaches every process of the terminal.
# SIGPIPE is restored too: bash cannot trap it when the caller ignored it, and a closed
# reader must still end the owner command with 141.
OWN_GROUP='trap("INT", "DEFAULT"); trap("QUIT", "DEFAULT"); trap("PIPE", "DEFAULT"); Process.setpgid(0, 0); File.write("#{ENV.fetch("STATE")}/group", $$); exec(*ARGV)'
INPUT=''
# begin <shell code> <arguments>: the code gets the call of the script as its arguments. It
# closes descriptors, because Ruby and the env of Ubuntu 26.04 open closed ones again.
begin() {
  local code=0
  printf '%s' "$INPUT" | ruby -e "$OWN_GROUP" "$BASH" -c "$1" "$BASH" "$SCRIPT" --context "${FIXTURE_CONTEXT:-fixture-context}" "${@:2}" || code=$?
  printf '%s' "$code" >"$TMP/code"
}
# INPUT is what somebody types, and OUTPUT says who sees what is printed. By default files:
#   closed             there is no standard output
#   closed-directly    the same for a script that its first line starts
#   closed-notes       there is no standard error
#   unread, ignored    the reader of the results is gone, with the signal and without it
#   until:<pattern>    results and notes go to a reader that ends with this line
#   ignored-until:...  the same without the signal
run() { # <arguments>
  local call='exec "$0" "$@"' quiet="trap '' PIPE; "
  rm -f "$STATE/count" "$STATE/struck"
  : >"$STATE/calls.log"
  : >"$TMP/stdout"
  : >"$TMP/stderr"
  case "${OUTPUT:-}" in
    '') begin "$call" "$@" >"$TMP/stdout" 2>"$TMP/stderr" ;;
    closed) begin "$call >&-" "$@" >"$TMP/stdout" 2>"$TMP/stderr" ;;
    closed-directly) begin 'exec "$@" >&-' "$@" >"$TMP/stdout" 2>"$TMP/stderr" ;;
    closed-notes) begin "$call 2>&-" "$@" >"$TMP/stdout" 2>"$TMP/stderr" ;;
    unread) begin "$call" "$@" 2>"$TMP/stderr" | true ;;
    ignored) begin "$quiet$call" "$@" 2>"$TMP/stderr" | true ;;
    until:*) begin "$call" "$@" 2>&1 | sed "/${OUTPUT#*:}/q" >"$TMP/stdout" ;;
    ignored-until:*) begin "$quiet$call" "$@" 2>&1 | sed "/${OUTPUT#*:}/q" >"$TMP/stdout" ;;
    *) fail "OUTPUT=$OUTPUT is unknown" ;;
  esac
  RC="$(cat "$TMP/code")"
  [ ! -e "$STATE/unexpected" ] || fail "a call that nobody expected: $(cat "$STATE/unexpected")"
  [ -z "$(cluster 'print c["owner"]')" ] || fail 'the pod of the owner is still there'
  [ ! -e "$STATE/forward" ] || fail 'the way to Control UI is still open'
  [ -z "$(ls -A "$TMPDIR")" ] || fail "a temporary file is left: $(ls "$TMPDIR")"
}
# expect <exit code> <what> [pattern in the output] ...
expect() {
  local code="$1" what="$2" pattern
  shift 2
  [ "$RC" = "$code" ] || fail "$what: exit $RC, expected $code"
  for pattern in "$@"; do
    grep -Eq -- "$pattern" "$TMP/stdout" "$TMP/stderr" || fail "$what: nothing says '$pattern'"
  done
}
not_said() { # <what> <pattern>
  ! grep -Eq -- "$2" "$TMP/stdout" "$TMP/stderr" || fail "$1: something says '$2'"
}
# What the cluster keeps or writes down has nothing about a person.
in_no_argument() { # <what> <text> ...
  local text
  for text in "${@:2}"; do
    ! grep -qF -- "$text" "$STATE/calls.log" "$STATE/sent.log" || fail "$1: '$text' is in an argument, in a pod or in a note"
  done
}
called() { grep -Eq -- "$1" "$STATE/calls.log"; }
never_called() { # <what> <pattern>
  ! called "$2" || fail "$1: there was a call '$2'"
}
floor_data() { cluster 'print c["maps"]["control-api-release-floor"]["data"].reject { |k, _| k == "requiredCapabilities" }.values.join(" ")'; }
floor_entries() { cluster 'print c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"]'; }
note_is() { cluster 'print c["maps"].dig("control-api-owner-command-state", "data", "command")'; }
counts() { cluster 'print c["deployments"].values.reject { |one| one["other"] }.map { |one| one["replicas"] }.join(" ")'; }
database() { cluster 'print c["db"]["mode"]'; }
