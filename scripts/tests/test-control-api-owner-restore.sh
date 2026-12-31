#!/usr/bin/env bash
# Stopping for a restore of the database, making the restored database safe, and starting
# again. Hermetic, see lib/owner-command-cluster.sh.
set -euo pipefail

# shellcheck source=scripts/tests/lib/owner-command-cluster.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib/owner-command-cluster.sh"

SERVES='1 3 0 2 1 2'
STOPPED='0 0 0 0 0 0'
REOPEN=(--command prepare-reopen --reason 'restored after a fault')
note_value() { cluster "print c[\"maps\"].dig(\"control-api-owner-command-state\", \"data\", \"$1\")"; }
stopped_since() { # <minutes ago>
  MINUTES="$1" cluster 'c["maps"]["control-api-owner-command-state"]["data"]["stoppedAt"] =
    (Time.now.utc - 60 * Integer(ENV["MINUTES"])).strftime("%Y-%m-%dT%H:%M:%SZ")'
}
# The database that the backup brings.
unified() { # <setup state> <receipt, or empty>
  cluster 'c["db"].merge!("mode" => "canonical", "kind" => "'"${3:-activated}"'", "setup" => "'"$1"'", "id" => "d-1", "receipt" => ("'"$2"'".empty? ? nil : "'"$2"'"))'
}
floor_keys() { # <receipt, or empty>
  cluster 'data = c["maps"]["control-api-release-floor"]["data"]
    data.merge!("requiredCapabilities" => "'"$ENTRIES"'", "identityAuthority" => "canonical", "deploymentId" => "d-1")
    data["identityReceiptId"] = "'"$1"'" unless "'"$1"'".empty?'
}
stopped_cluster() {
  reset_cluster
  INPUT='' run --command stop
  expect 0 'stop'
}

usage_case() {
  RC=0
  "$BASH" "$SCRIPT" --context fixture-context "$@" >"$TMP/stdout" 2>"$TMP/stderr" </dev/null || RC=$?
  expect 2 "a wrong call ($*)" 'Usage:'
  [ ! -s "$STATE/calls.log" ] || fail "a wrong call reached the cluster: $*"
}

run_of() { # <namespace> <name> <phase> [label]: adds an object of the kind WorkflowRecipe
  cluster 'c["runs"] << { "metadata" => { "namespace" => "'"$1"'", "name" => "'"$2"'", "labels" => { "'"${4:-clerum.io/workflow-run-id}"'" => "1" } },
    "status" => { "workflowExecution" => { "phase" => "'"$3"'" } } }'
}

# What only a restored database may lose: sessions, invitations, and runs in the cluster.
still_open() { cluster 'print (c["db"]["open"].values + c["runs"].map { |run| run["metadata"].key?("deletionTimestamp") ? "deleted" : run["metadata"]["name"] }).join(" ")'; }

not_safe() { # <exit code> <what> [pattern] ...
  expect "$@" 'What is true now'
  [ -z "$(note_value reopenedAt)" ] || fail "$2: the database counts as safe"
}

nothing_started() { # <exit code> <what> [pattern] ...
  expect "$@"
  [ "$(counts)" = "$STOPPED" ] || fail "$2: something was started: $(counts)"
  [ "$(note_is)" = restore ] || fail "$2: the note is gone"
}

# Everything that start asks after a restore.
ALL_YES=$'yes\nyes\nyes\n'

# ---- stop ----

reset_cluster
usage_case --command prepare-reopen
usage_case --command stop --replicas control-api
usage_case --command start --replicas control-api=1
usage_case --command stop --old-database
usage_case --command prepare-reactivation --reason text

reset_cluster
cluster 'c["deployments"].each_value { |one| one["linger"] = 2 }'
INPUT='' run --command stop
expect 0 'stop' 'Everything that uses the database is stopped, since 20' 'control-api does not start before 20' '--command start --old-database$'
[ "$(counts)" = "$STOPPED" ] || fail "stop: the services run as $(counts)"
[ "$(note_is)" = restore ] || fail 'stop: there is no note'
[ "$(note_value services)" = 'control-plane/host-context-controller=1 control-plane/control-api=3 control-plane/trace-maintenance-worker=0 control-plane/workflow-recipes=2 files/gfsc-writer=1 files/gfsc-reader=2' ] \
  || fail "stop: the note has $(note_value services)"
[ "$(grep -E ' scale ' "$STATE/calls.log" | head -1 | sed 's/.*deployment\///')" = 'host-context-controller --replicas=0' ] || fail 'stop: another service was the first'
since="$(note_value stoppedAt)"
cluster 'c["maps"]["control-api-owner-command-state"]["data"].merge!("stoppedAt" => "2026-12-30T01:02:03Z", "reopenedAt" => "2026-12-30T02:02:03Z")'
INPUT='' run --command stop
expect 0 'stop a second time'
[ -n "$since" ] && [ "$(note_value stoppedAt)" = 2026-12-30T01:02:03Z ] || fail 'the time of the stop has changed although nothing ran'
[[ "$(note_value services)" == *control-api=3* ]] || fail 'the second stop has lost the replicas'
[ -z "$(note_value reopenedAt)" ] || fail 'a new restore counts as safe already'
# Somebody has started control-api in between, so access was given out again.
cluster 'c["deployments"]["control-plane/control-api"]["replicas"] = 1'
INPUT='' run --command stop
expect 0 'stop after a start by hand'
[ "$(note_value stoppedAt)" != 2026-12-30T01:02:03Z ] || fail 'the waiting time does not begin again'
pass 'stop remembers the replicas and the time, and begins the waiting time again when something ran'

reset_cluster; cluster 'c["deployments"]["control-plane/workflow-recipes"]["linger"] = 200'
INPUT='' run --command stop
expect 1 'a stop that does not end' 'these pods still run' 'did not all stop' 'Run the same command again'
[ -z "$(note_value stoppedAt)" ] || fail 'the time of the stop is written although a pod runs'
# Stopped by hand: only the person knows how many there were.
reset_cluster; cluster 'c["deployments"].each_value { |one| one["replicas"] = 0 }'
INPUT='' run --command stop
expect 1 'services that somebody has stopped' 'no note says how many replicas' 'Missing: '
[ -z "$(note_is)" ] || fail 'services that somebody has stopped: there is a note'
given=()
for one in host-context-controller=1 control-api=3 trace-maintenance-worker=0 workflow-recipes=2 gfsc-writer=1; do given+=(--replicas "$one"); done
INPUT='' run --command stop "${given[@]}"
expect 1 'one count that is missing' 'Missing: gfsc-reader=0|Missing: gfsc-reader'
INPUT='' run --command stop "${given[@]}" --replicas gfsc-reader=2
expect 0 'counts from a person'
[[ "$(note_value services)" == *'control-api=3 '*'gfsc-reader=2' ]] || fail "the counts of the person are not in the note: $(note_value services)"
reset_cluster; INPUT='' run --command stop --replicas control-api=5
expect 2 'a count for a service that runs' 'only for a service that somebody has stopped'
[ "$(counts)" = "$SERVES" ] || fail 'a count for a service that runs: something was stopped'
# A backup leads back from a switch, also from one that was interrupted.
reset_cluster
cluster 'c["deployments"].each_value { |one| one["replicas"] = 0 }
  c["maps"]["control-api-owner-command-state"] = { "metadata" => {}, "data" => { "command" => "activate", "services" => "control-plane/control-api=3" } }'
INPUT='' run --command stop
expect 1 'a restore in the middle of a switch' 'is not finished' 'run activate again' '--command start$' 'no restore was begun'
[ "$(note_is)" = activate ] || fail 'the note of the switch was taken over without a question'
INPUT=$'yes\n' run --command stop
expect 0 'a restore after an interrupted switch'
[ "$(note_is)/$(note_value services)" = 'restore/control-plane/control-api=3' ] || fail 'the note of the switch was not taken over'
# A file system that nobody stops would go on writing below the restore. The database does
# not show it, because it has no connection at the moment.
for kind in $FILES_CERTAIN; do
  reset_cluster; files_are "$kind"; INPUT='' run --command stop
  expect 0 "a file system ($kind)" 'Everything that uses the database is stopped'
  [ -z "$(counts | tr -d ' 0')" ] || fail "a file system ($kind): the services run as $(counts)"
  others_run "a file system ($kind)"
  case "$kind" in
    other | other-map | only-other)
      expect 0 "a file system ($kind)" 'in the namespace files-b belongs to another installation: .* of control-plane-b uses it. It is left alone'
      [[ "$(note_value services)" != *files-b* ]] || fail "a file system ($kind): the note names it"
      ;;
    *) not_said "a file system ($kind)" 'another installation' ;;
  esac
done
# The whole way of a restore beside another installation. Its file system runs all the time.
reset_cluster; files_are other; INPUT='' run --command stop
INPUT='' run "${REOPEN[@]}"
expect 0 'a restore beside another installation' 'All sessions have ended'
stopped_since 200; INPUT="$ALL_YES" run --command start
expect 0 'a start beside another installation' 'started again as they were'
[ "$(counts)/$(note_is)" = "$SERVES/" ] || fail "a start beside another installation: the services run as $(counts)"
others_run 'a start beside another installation'
for kind in $FILES_UNCERTAIN refused; do
  reset_cluster; files_are "$kind"; before="$(counts)"
  [ "$kind" != refused ] || fault fail 'get deployments --all-namespaces'
  INPUT='' run --command stop
  if [ "$kind" = refused ]; then
    expect 1 'a search that is refused' 'services could not be read' 'auth can-i list deployments --all-namespaces$'
  else
    expect 1 "a file system ($kind)" "$(files_refusal "$kind")"
    files_advice "a file system ($kind)" "$kind"
  fi
  expect 1 "a file system ($kind)" 'Nothing was stopped by this run'
  never_called "a file system ($kind)" 'scale|create'
  [ "$(counts)/$(note_is)" = "$before/" ] || fail "a file system ($kind): something was stopped"
done
# One that comes later is in no note.
stopped_cluster; cluster 'c["deployments"]["late/gfsc-reader"] = c["deployments"]["files/gfsc-reader"].merge("replicas" => 1)'
INPUT='' run "${REOPEN[@]}"
expect 1 'a file system that comes after the stop' 'these pods run again: late/gfsc-reader-1'
INPUT='' run --command stop
expect 1 'a second stop below a file system' 'these pods still run' 'late/gfsc-reader-1' 'did not all stop'
# A pod whose owner is not certain blocks, also one without a Deployment.
pod_in() { cluster 'c["pods"] << { "metadata" => { "namespace" => "'"$1"'", "name" => "left", "labels" => { "app" => "gfs-controller" } }, "status" => { "phase" => "Running" } }'; }
for kind in other other-unread; do
  for place in files old files-b; do
    [ "$kind/$place" != other/files-b ] || continue
    reset_cluster; files_are "$kind"; pod_in "$place"; INPUT='' run --command stop
    expect 1 "a pod without a Deployment ($kind, $place)" 'these pods still run' "$place/left\$" 'did not all stop'
    not_said "a pod without a Deployment ($kind, $place)" 'files-b/gfsc'
  done
done
reset_cluster; files_are other; pod_in files-b; INPUT='' run --command stop
expect 0 'a pod of another installation without a Deployment'
# Nothing says whose it is as long as our own setting cannot be read.
reset_cluster; files_are only-other; cluster 'c["forbidden"] = ["x"]'; before="$(counts)"; INPUT='' run --command stop
expect 1 'only another file system, and our setting cannot be read' '  control-plane/host-context-controller: the ConfigMap x could not be read' 'Nothing was stopped'
[ "$(counts)/$(note_is)" = "$before/" ] || fail 'only another file system, and our setting cannot be read: something was stopped'
# One answer that is lost is asked for again, and does not make another one ours.
reset_cluster; files_are other-map; fault fail '=control-plane-b get configmap x'; INPUT='' run --command stop
expect 0 'an answer about a setting that is lost' 'It is left alone'
# A variable of the person's own shell says nothing about it.
stopped_cluster; cluster 'c["deployments"]["files/gfsc-reader"]["replicas"] = 1'
FILES_OTHERS=files INPUT='' run "${REOPEN[@]}"
expect 1 'a variable with the name of ours' 'these pods run again: files/gfsc-reader-1'
# Without a file system the setting does not matter.
reset_cluster; files_are none; cluster 'c["deployments"].delete("control-plane/host-context-controller")'; INPUT='' run --command stop
expect 0 'no file system and no host-context-controller'
reset_cluster; cluster 'c["deployments"].delete("control-plane/host-context-controller")'; INPUT='' run --command stop
expect 1 'a file system and no host-context-controller' '  control-plane/host-context-controller: there is no such Deployment' 'Nothing was stopped'

# The setting as Kubernetes gives it to the container: a later entry wins, and `env` wins
# over `envFrom`. Each line: the namespace, or the reason why nobody knows it, `env`,
# `envFrom`. The ConfigMap `yes` has the setting with the value files, and `no` with another.
KEY='"name" => "CONTEXT_MAPPER_GFS_NAMESPACE"'
map() { printf '{ "configMapRef" => { "name" => "%s" } }' "$1"; }
key_of() { printf '{ %s, "valueFrom" => { "configMapKeyRef" => { "name" => "%s", "key" => "%s"%s } } }' "$KEY" "$1" "$2" "${3:-}"; }
OPTIONAL=', "optional" => true'
while IFS='|' read -r wanted env from; do
  reset_cluster
  cluster 'box = c["deployments"]["control-plane/host-context-controller"]["object"]["spec"]["template"]["spec"]["containers"][0]
    key = "CONTEXT_MAPPER_GFS_NAMESPACE"
    c["maps"].merge!("yes" => { "data" => { key => "files" } }, "no" => { "data" => { key => "elsewhere" } }, "empty" => {},
      "part" => { "data" => { "GFS_NAMESPACE" => "files" } }, "line" => { "data" => { key => "files\n" } })
    box["env"] = box["env"].reject { |one| one["name"] == key } + ['"$env"']
    box["envFrom"] = ['"$from"']'
  INPUT='' run --command stop
  case "$wanted" in
    files) expect 0 "a setting: $env|$from" ;;
    *) expect 1 "a setting: $env|$from" "$wanted" 'Nothing was stopped' ;;
  esac
done <<LINES
files|{ $KEY, "value" => "elsewhere" }, { $KEY, "value" => "files" }|
files|{ $KEY, "value" => "files" }|$(map no)
files||$(map no), $(map yes)
uses elsewhere||$(map yes), $(map no)
files||{ "prefix" => "CONTEXT_MAPPER_", "configMapRef" => { "name" => "part" } }
files|{ $KEY, "value" => "files" }|{ "secretRef" => { "name" => "s" } }
files||{ "prefix" => "OTHER_", "secretRef" => { "name" => "s" } }, $(map yes)
files||$(map yes), { "configMapRef" => { "name" => "gone"$OPTIONAL } }, $(map empty)
files|$(key_of gone y "$OPTIONAL"), $(key_of empty y "$OPTIONAL")|$(map yes)
uses gfs|{ $KEY }|$(map yes)
uses gfs||$(map empty)
the ConfigMap gone is missing||$(map yes), $(map gone)
the ConfigMap gone is missing|$(key_of gone y)|
the ConfigMap empty has no y|$(key_of empty y)|
it may come from a Secret|| $(map yes), { "secretRef" => { "name" => "s" } }
it may come from a Secret|{ $KEY, "valueFrom" => { "secretKeyRef" => { "name" => "s", "key" => "k" } } }|
is not the name of a namespace|{ $KEY, "value" => "\$(PLACE)" }|
is not the name of a namespace||$(map line)
LINES
pass 'stop takes over what somebody else has stopped, and loses no count'

# ---- prepare-reopen ----

stopped_cluster
for phase in completed failed cancelled; do run_of sandbox-recipes "$phase-run" "$phase"; done
run_of sandbox-recipes recipe-itself running clerum.io/recipe
INPUT='' run "${REOPEN[@]}"
expect 0 'a restored database' 'All sessions have ended' 'invitations 2' 'Administrators: 1 active' 'Members: 2 active' \
  'Keep the line with database_restore' 'The release floor says the same' 'control-api may start at 20.* in 6[0-9] minutes' 'step 5 of the restore'
not_said 'a restored database' 'links 0|example.com|id-first'
never_called 'a restored database' 'delete workflowrecipes|delete pods -l clerum.io/recipe'
[ "$(tr '\n' ' ' <"$STATE/program")" = 'dist/prepareRestoredDatabase.js --reopen --deployment not-known-yet --reason restored after a fault ' ] \
  || fail "the command was called in another way: $(cat "$STATE/program")"
[ ! -s "$STATE/stdin" ] || fail 'the command got an input that nobody gave'
in_no_argument 'a restored database' 'restored after a fault'
[ -n "$(note_value reopenedAt)" ] || fail 'nobody knows that the database is safe'
[[ "$(still_open)" == '0 0 '* ]] || fail "sessions and invitations are still open: $(still_open)"
[ "$(counts)" = "$STOPPED" ] || fail 'prepare-reopen has started a service'
pass 'prepare-reopen ends what the backup has brought back open'

# Nobody has seen what was ended, so the database does not count as safe yet.
for output in unread ignored; do
  reset_cluster; INPUT='' OUTPUT="$output" run --command stop
  expect 1 "a stop that is $output" 'did not take the result' 'Everything that uses the database is stopped, since 20'
  [ "$(counts)" = "$STOPPED" ] || fail "a stop that is $output: the services run as $(counts)"
  INPUT='' OUTPUT="$output" run "${REOPEN[@]}"
  not_safe 1 "a report that is $output" 'did not take the report' 'Run the same command again'
  INPUT='' run "${REOPEN[@]}"
  expect 0 "the run after a report that is $output" 'All sessions have ended'
  [ -n "$(note_value reopenedAt)" ] || fail "the run after a report that is $output: nobody knows that the database is safe"
  stopped_since 90
  INPUT="$ALL_YES" OUTPUT="$output" run --command start
  expect 1 "a start that is $output" 'did not take the result' 'The installation has the old administrator accounts'
  [ "$(counts)" = "$STOPPED" ] || fail "a start that is $output: something runs, and nobody saw with which accounts"
  INPUT="$ALL_YES" run --command start
  expect 0 "the run after a start that is $output" 'The services are started again'
done
pass 'a result that nobody sees is no success, and the same command goes on from there'

stopped_cluster
run_of sandbox-recipes first-run running; run_of sandbox-recipes waiting-run ''; run_of sandbox-recipes recipe-itself running clerum.io/recipe
INPUT=$'no\n' run "${REOPEN[@]}"
expect 1 'runs that nobody wants to delete' 'sandbox-recipes/first-run \(running\)' 'sandbox-recipes/waiting-run \(unknown\)' 'the runs were not deleted'
not_said 'runs that nobody wants to delete' 'recipe-itself'
never_called 'runs that nobody wants to delete' 'delete (workflowrecipes|pods -l clerum.io/recipe)|--reopen'
INPUT=$'yes\n' run "${REOPEN[@]}"
expect 0 'runs that are left in the cluster' 'All sessions have ended'
for call in 'namespace=sandbox-recipes delete workflowrecipes.clerum.io first-run .*--wait=false' 'namespace=sandbox-recipes delete workflowrecipes.clerum.io waiting-run' \
  'namespace=sandbox-recipes delete pods -l clerum.io/recipe=first-run,clerum.io/managed-by=wrc' 'clerum.io/recipe=waiting-run,'; do
  called "$call" || fail "there was no call '$call'"
done
never_called 'runs that are left in the cluster' 'recipe-itself'
[ "$(grep -En 'delete pods -l clerum.io/recipe=waiting' "$STATE/calls.log" | cut -d: -f1)" -lt "$(grep -n -- '--reopen' "$STATE/calls.log" | cut -d: -f1)" ] \
  || fail 'the database was made safe before the runs were gone'
# They stay in the list until workflow-recipes runs again. Nobody is asked twice.
INPUT='' run "${REOPEN[@]}"
expect 0 'runs that only wait for their end'
never_called 'runs that only wait for their end' 'delete workflowrecipes'
stopped_cluster; printf sandbox-recipes >"$STATE/run-comes"
INPUT='' run "${REOPEN[@]}"
expect 1 'a run that starts in between' 'there is a new workflow run'
[ -z "$(note_value reopenedAt)" ] || fail 'a run that starts in between: the database counts as safe'
pass 'only runs that have not ended are deleted, and only when a person says so'

# The runs of a second installation are not ours. Nobody is asked about them, they stay,
# and they do not stop the restore, also when one of them starts in between. Nor do the
# ways in to that installation.
beside_another() { # <what>: after `yes`, or without an answer when we have no run
  expect 0 "$1" 'All sessions have ended'
  not_said "$1" 'of-another|sandbox-recipes-b|control-plane-b'
  never_called "$1" 'sandbox-recipes-b|control-plane-b'
}
second_installation() {
  stopped_cluster
  run_of sandbox-recipes-b of-another running
  cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane-b", "name" => "control-ui" }, "spec" => { "type" => "NodePort" } }]
    c["deployments"]["control-plane-b/workflow-recipes"] = c["deployments"]["control-plane/workflow-recipes"].merge("other" => true, "replicas" => 2)'
}
second_installation; INPUT='' run "${REOPEN[@]}"
beside_another 'only the other installation has a run'
[ "$(still_open)" = '0 0 of-another' ] || fail "only the other installation has a run: $(still_open)"
second_installation; printf sandbox-recipes-b >"$STATE/run-comes"; INPUT='' run "${REOPEN[@]}"
beside_another 'a run of the other installation that starts in between'
second_installation; run_of sandbox-recipes first-run running
INPUT=$'no\n' run "${REOPEN[@]}"
expect 1 'a no beside another installation' 'sandbox-recipes/first-run' 'the runs were not deleted'
not_said 'a no beside another installation' 'of-another'
INPUT=$'yes\n' run "${REOPEN[@]}"
beside_another 'a yes beside another installation'
[ "$(still_open)" = '0 0 of-another deleted' ] || fail "a yes beside another installation: $(still_open)"

# workflow-recipes watches one namespace, and its setting says which. Each line: that
# namespace, or the reason why nobody knows it, and its container. `yes` is a ConfigMap
# that has the setting, and `no` one that nobody may read.
deployment_of workflow-recipes.yaml workflow-recipes >"$TMP/workflow-recipes.json"
RUNS_KEY='"name" => "CLERUM_SANDBOX_NAMESPACE"'
runs_setting() { # <changes of the container>
  cluster 'c["maps"]["yes"] = { "data" => { "CLERUM_SANDBOX_NAMESPACE" => "team" } }; c["forbidden"] = ["no"]
    one = c["deployments"]["control-plane/workflow-recipes"]
    box = one["object"]["spec"]["template"]["spec"]["containers"][0]
    '"$1"
}
while IFS='|' read -r wanted change; do
  what="the setting of workflow-recipes: $change"
  stopped_cluster; runs_setting "$change"; INPUT='' run "${REOPEN[@]}"
  expect 0 "$what, no runs" 'All sessions have ended'
  stopped_cluster; run_of team in-team running; run_of sandbox-recipes in-default running; runs_setting "$change"
  INPUT=$'yes\n' run "${REOPEN[@]}"
  case "$wanted" in
    team) expect 0 "$what" ' team/in-team'; [ "$(still_open)" = '0 0 deleted in-default' ] || fail "$what: $(still_open)" ;;
    sandbox-recipes) expect 0 "$what" ' sandbox-recipes/in-default'; [ "$(still_open)" = '0 0 in-team deleted' ] || fail "$what: $(still_open)" ;;
    *)
      not_safe 1 "$what" "uses for its runs: $wanted" 'Nothing was deleted' ' team/in-team' ' sandbox-recipes/in-default'
      not_said "$what" 'Type yes'
      never_called "$what" 'delete (workflowrecipes|pods -l clerum.io/recipe)|--reopen'
      ;;
  esac
done <<LINES
sandbox-recipes|
sandbox-recipes|one["object"] = JSON.parse(File.read("$TMP/workflow-recipes.json"))
team|box["env"] = [{ $RUNS_KEY, "value" => "team" }]
team|box["envFrom"] = [{ "configMapRef" => { "name" => "yes" } }]
team|box["env"] = [{ $RUNS_KEY, "valueFrom" => { "configMapKeyRef" => { "name" => "yes", "key" => "CLERUM_SANDBOX_NAMESPACE" } } }]
the ConfigMap no could not be read|box["envFrom"] = [{ "configMapRef" => { "name" => "no" } }]
it may come from a Secret|box["env"] = [{ $RUNS_KEY, "valueFrom" => { "secretKeyRef" => { "name" => "yes", "key" => "x" } } }]
"Team" is not the name of a namespace|box["env"] = [{ $RUNS_KEY, "value" => "Team" }]
there is no such Deployment|c["deployments"].delete("control-plane/workflow-recipes")
LINES
# One answer that is lost is asked for again.
stopped_cluster; run_of team in-team running; fault fail '=metadata.name=workflow-recipes'; INPUT='' run "${REOPEN[@]}"
expect 0 'an answer about the runs that is lost' 'All sessions have ended'
[ -e "$STATE/struck" ] || fail 'an answer about the runs that is lost: nobody asked'
pass 'only the runs of this installation are looked at and deleted'

reset_cluster; INPUT='' run "${REOPEN[@]}"
expect 1 'prepare-reopen while everything serves' 'not stopped for a restore' '--command stop$'
never_called 'prepare-reopen while everything serves' 'exec|scale'
stopped_cluster; cluster 'c["deployments"]["control-plane/control-api"]["replicas"] = 1'; INPUT='' run "${REOPEN[@]}"
not_safe 1 'a service that runs again' 'these pods run again: control-plane/control-api-1' '--command stop$'
never_called 'a service that runs again' '--reopen'
stopped_cluster; cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-ui" }, "spec" => { "type" => "NodePort" } }]'
INPUT='' run "${REOPEN[@]}"
not_safe 1 'an open way in' 'Service control-plane/control-ui \(NodePort\)'
stopped_cluster; floor_keys receipt-1; unified initialized receipt-1; cluster 'c["db"]["id"] = "d-2"'; INPUT='' run "${REOPEN[@]}"
not_safe 1 'the database of another installation' 'deployment_mismatch' 'STOP: this is the database of another installation'
stopped_cluster; printf '3\n{"outcome":"refused","reasons":[{"code":"busy","waitedFor":"users"},{"code":"schema_not_current"}]}\n' >"$STATE/reopen-answer"; INPUT='' run "${REOPEN[@]}"
not_safe 1 'a database that is not migrated' 'schema_not_current' 'step 4 of the restore' 'busy \[users\]'
for code in 0 1 2 4 137; do
  stopped_cluster; printf '%s\n{"outcome":"unknown"}\n' "$code" >"$STATE/reopen-answer"; INPUT='' run "${REOPEN[@]}"
  not_safe 1 "no certain end ($code)" "nobody knows whether the database was made safe \(exit code $code\)" 'It can run as often as you like'
done
stopped_cluster; cluster 'c["db"]["missing"] = ["receipt"]'; INPUT='' run "${REOPEN[@]}"
not_safe 5 'a record that does not fit together' 'does not fit together: receipt' 'Restore another backup'
stopped_cluster; INPUT='' run "${REOPEN[@]}" --list
not_safe 2 'names in a log' 'works only in a terminal'
RC=0
ruby -rpty -e '
  PTY.spawn(*ARGV) { |output, _, pid| begin; loop { print output.readpartial(4096) }; rescue EOFError, Errno::EIO; end; Process.wait(pid) }
  exit $?.exitstatus
' "$BASH" "$SCRIPT" --context fixture-context "${REOPEN[@]}" --list >"$TMP/stdout" || RC=$?
expect 0 'names in a terminal' 'active  first  first@example.com' 'active  third  third@example.com'
pass 'without a certain good end the database never counts as safe'

# Only the comparison with the release floor shows a database of another installation. So
# its id must not get into the floor by a command that seems to do no harm.
stopped_cluster; unified initialized r-9
cluster 'c["db"]["id"] = "of-another"; c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"] = "'"$ENTRIES"'"'
INPUT='' run "${REOPEN[@]}"
not_safe 1 'a floor without an id' 'names no deployment' 'What the backup does not cover' 'prepare-reopen --reason <text> --deployment <id>'
INPUT='' run --command status
expect 5 'status before the database is safe' 'names no deployment' 'What the backup does not cover' 'Nothing was changed'
[ -z "$(floor_data)" ] || fail "status has written the id of a restored database: $(floor_data)"
INPUT='' run --command prepare-reactivation
expect 0 'prepare-reactivation before the database is safe' 'NEXT: First make the restored database safe'
INPUT='' run "${REOPEN[@]}"
not_safe 1 'a floor without an id, after status' 'names no deployment'
INPUT='' run "${REOPEN[@]}" --deployment of-another
expect 0 'an id that a person names' 'All sessions have ended' 'NEXT: This writes into the release floor'
INPUT='' run --command status
expect 0 'status after the database is safe' 'Writing what is missing'
[ "$(floor_data)" = 'canonical of-another r-9' ] || fail "status has not written the release floor: $(floor_data)"
pass 'the id of a restored database gets into the release floor only when a person names it'

# ---- prepare-reactivation ----

stopped_cluster; floor_keys receipt-1
INPUT='' run "${REOPEN[@]}"
expect 0 'a backup from before the switch' 'identity_keys_unexpected' 'NEXT: The backup is older' '--command prepare-reactivation$'
INPUT='' run --command prepare-reactivation
expect 0 'the way back from before the switch' 'The backup is from before the switch' 'The release floor says the same'
[ -z "$(floor_data)" ] && [ "$(floor_entries)" = "$ENTRIES" ] || fail "the release floor has '$(floor_data)' and asks for $(floor_entries)"
INPUT='' run --command prepare-reactivation
expect 0 'the way back a second time' 'there is nothing to put back'
stopped_cluster; floor_keys receipt-1; unified setup_pending '' installed
INPUT='' run --command prepare-reactivation
expect 0 'a backup from before the first setup' 'from before the first setup' 'Whoever comes first can do the setup' 'The release floor says the same'
[ "$(floor_data)" = 'canonical d-1' ] || fail "the release floor has '$(floor_data)'"
stopped_cluster; floor_keys receipt-1; unified initialized receipt-1
INPUT='' run --command prepare-reactivation
expect 0 'a backup from after the switch' 'The release floor keeps its keys' 'The release floor says the same'
[ "$(floor_data)" = 'canonical d-1 receipt-1' ] || fail 'a backup from after the switch has cost the release floor its keys'
for answer in $'3\n{"outcome":"refused","reasons":[{"code":"record_inconsistent","missing":["receipt"],"unexpected":[]}]}' $'0\n{"outcome":"ready"}' $'1\n' \
  $'4\n{"outcome":"ready","state":"legacy"}'; do
  stopped_cluster; floor_keys receipt-1; printf '%s\n' "$answer" >"$STATE/check-answer"
  INPUT='' run --command prepare-reactivation
  expect 1 "an answer that allows nothing (${answer//$'\n'/ })" 'release floor was not changed'
  [ "$(floor_data)" = 'canonical d-1 receipt-1' ] || fail 'the release floor has lost its keys without a reason'
done
stopped_cluster; floor_keys receipt-1; INPUT='' run --command prepare-reactivation --deployment d-2
expect 5 'another deployment' 'names the deployment d-1, and not d-2'
reset_cluster; floor_keys receipt-1; INPUT='' run --command prepare-reactivation
expect 1 'prepare-reactivation while everything serves' 'not stopped for a restore'
[ "$(floor_data)" = 'canonical d-1 receipt-1' ] || fail 'the release floor has lost its keys while everything serves'
pass 'the release floor loses its keys only when the restored database is from before'

# ---- start ----

stopped_cluster; INPUT="$ALL_YES" run --command start
nothing_started 1 'a start before the database is safe' 'was not made safe yet' '--command prepare-reopen'
INPUT='' run "${REOPEN[@]}"; stopped_since 64
INPUT="$ALL_YES" run --command start
nothing_started 1 'a start that is too early' 'it is too early' 'in [12] minutes'
stopped_since 66
INPUT='' run --command start
nothing_started 1 'the ways in for members' 'profile-ui, external-rest-api, rpc-proxy and webhook-proxy'
cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-ui" }, "spec" => { "type" => "NodePort" } }]'
INPUT="$ALL_YES" run --command start
nothing_started 1 'a start with an open way in' 'Close what is listed above'
cluster 'c["services"] = []'
# The lists of the cluster are temporary files. The function `run` looks for them.
for key in INT QUIT; do
  fault signal 'get services --all-namespaces' "$key"; INPUT="$ALL_YES" run --command start
  nothing_started "$([ "$key" = INT ] && echo 130 || echo 131)" "a key while it looks at the ways in ($key)" 'What is true now: Services are stopped'
  not_said "a key while it looks at the ways in ($key)" 'the cluster could not be read'
done
INPUT=$'yes\n' run --command start
expect 1 'logins that nobody has confirmed' 'Do step 6 of the restore' 'the logins of the Global File System are not confirmed'
[ "$(counts)" = '0 3 0 0 1 2' ] || fail "after the first question the services run as $(counts)"
INPUT=$'yes\nyes\n' run --command start
expect 1 'rights that nobody has confirmed' 'every right that was taken away after the backup'
[ "$(counts)" = '0 3 0 0 1 2' ] || fail "workflow-recipes runs before the rights are taken away again: $(counts)"
INPUT="$ALL_YES" run --command start
expect 0 'a start after a restore' 'started again as they were' 'n sandbox-recipes delete pod -l clerum.io/component=workflow-mcp-host'
[ "$(counts)/$(note_is)" = "$SERVES/" ] || fail "after a restore the services run as $(counts), and the note is '$(note_is)'"
# The advice about the hosts of recipes names the namespace of this installation too.
stopped_cluster; runs_setting 'box["envFrom"] = [{ "configMapRef" => { "name" => "yes" } }]'; stopped_since 90; INPUT='' run --command start --old-database
expect 0 'the hosts of recipes in another namespace' '-n team delete pod -l clerum.io/component=workflow-mcp-host'
stopped_cluster; runs_setting 'box["envFrom"] = [{ "configMapRef" => { "name" => "no" } }]'; stopped_since 90; INPUT='' run --command start --old-database
expect 0 'the hosts of recipes, and nobody knows where' '-n <CLERUM_SANDBOX_NAMESPACE of workflow-recipes> delete pod -l' 'started again as they were'
pass 'start waits, asks and starts in the right order after a restore'

# The longest access decides, wherever its setting is.
longer() { # <what> <Ruby that sets 7200 seconds>
  stopped_cluster; INPUT='' run "${REOPEN[@]}"; cluster "$2"; stopped_since 120
  INPUT="$ALL_YES" run --command start
  nothing_started 1 "$1" 'it is too early' 'in [45] minutes'
  stopped_since 126; INPUT="$ALL_YES" run --command start
  expect 0 "$1, later"
}
longer 'a longer refresh token' 'c["maps"]["control-api-config"]["data"]["WORKFLOW_APPROVAL_REFRESH_TTL_SEC"] = "7200"'
longer 'a longer file token' 'c["deployments"]["control-plane/control-api"]["object"]["spec"]["template"]["spec"]["containers"][0]["env"] << { "name" => "CONTROL_API_GFS_TOKEN_TTL_SECONDS", "value" => "7200" }'
longer 'a longer remote desktop' 'c["proxy"]["spec"]["template"]["spec"]["containers"][0]["env"] << { "name" => "RPC_PROXY_DESKTOP_COOKIE_MAX_AGE_MS", "value" => "7200000" }'
stopped_cluster; INPUT='' run "${REOPEN[@]}"
cluster 'c["maps"]["control-api-config"]["data"]["WORKFLOW_APPROVAL_REFRESH_TTL_SEC"] = "60"; c["proxy"]["spec"]["template"]["spec"]["containers"][0]["env"] << { "name" => "RPC_PROXY_DESKTOP_COOKIE_MAX_AGE_MS", "valueFrom" => {} }'
stopped_since 64; INPUT="$ALL_YES" run --command start
nothing_started 1 'a shorter token' 'it is too early' 'cannot read the value of RPC_PROXY_DESKTOP_COOKIE_MAX_AGE_MS'
pass 'the waiting time follows the settings, and is never shorter than the usual one'

stopped_cluster; floor_keys receipt-1; INPUT='' run "${REOPEN[@]}"; stopped_since 66
INPUT="$ALL_YES" run --command start
nothing_started 5 'a floor that differs' 'identity_keys_unexpected' '--command prepare-reactivation'
# A new cluster has no release floor, or the way back came after prepare-reactivation.
stopped_cluster; cluster 'c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"] = "'"$ENTRIES"'"'; unified initialized receipt-1
INPUT='' run "${REOPEN[@]}"
not_safe 1 'a floor that names no deployment' 'names no deployment, and this database does' 'put back the release floor' '--deployment <id>'
not_said 'a floor that names no deployment' 'another installation'
INPUT='' run "${REOPEN[@]}" --deployment d-1
expect 0 'a floor that has lost its keys' 'identity_keys_missing' 'NEXT: This writes into the release floor .*--command status$'
not_said 'a floor that has lost its keys' 'prepare-reactivation'
INPUT='' run --command start --old-database
nothing_started 5 'the old database and a floor without its keys' 'names no deployment' '--command start --old-database --deployment <id>$'
INPUT='' run --command status
expect 0 'status before the start' 'The release floor says the same now' 'This is for a restore'
INPUT='' run --command start --old-database
expect 0 'the old database and a floor with its keys'
[ "$(counts)" = "$SERVES" ] || fail "the old database: the services run as $(counts)"
stopped_cluster; floor_keys receipt-1; unified initialized receipt-1; INPUT='' run "${REOPEN[@]}"; stopped_since 66
INPUT="$ALL_YES" run --command start
expect 0 'a start with unified accounts'
[ "$(counts)" = "$SERVES" ] || fail "with unified accounts the services run as $(counts)"
stopped_cluster; floor_keys ''; unified setup_pending '' installed; INPUT='' run "${REOPEN[@]}"; stopped_since 66
INPUT="$ALL_YES" run --command start
expect 0 'a start before the first setup' 'has no administrator yet. Do the first setup now' 'After it, in another terminal: .*--command status$'
stopped_cluster; : >"$STATE/never-ready"; INPUT='' run "${REOPEN[@]}"; stopped_since 66
INPUT="$ALL_YES" run --command start
expect 1 'a control-api without its password' 'did not become ready' 'the first part of step 5 of the restore'
[ "$(counts)" = '0 3 0 0 0 0' ] || fail "other services were started: $(counts)"
pass 'start needs a release floor that fits, and a control-api that is ready'

# Back to the old volume, after the way for an older backup has taken the keys out of the
# release floor, and somebody has started and stopped a service since.
back_on_the_old_volume() {
  stopped_cluster; floor_keys receipt-1
  INPUT='' run "${REOPEN[@]}"
  INPUT='' run --command prepare-reactivation
  expect 0 'the way for an older backup' 'It named the deployment d-1' 'If you go back to the old database'
  unified initialized receipt-1; run_of sandbox-recipes first-run running
  cluster 'c["db"]["open"] = { "sessions" => 5, "invitations" => 2 }; c["deployments"]["control-plane/control-api"]["replicas"] = 1'
  INPUT='' run --command stop
  expect 0 'the second stop'
}
changed_nothing() { # <what>
  [ -z "$(floor_data)" ] || fail "$1: the release floor has '$(floor_data)'"
  [ "$(still_open)" = '5 2 first-run' ] || fail "$1: still open is only '$(still_open)'"
}
OLD=(--command start --old-database)
back_on_the_old_volume
INPUT='' run "${OLD[@]}"
nothing_started 5 'the old volume without an id' 'the release floor names no deployment' 'ends no session' '--command start --old-database --deployment <id>$' \
  'release-floor.json next to a backup from after the switch has it' 'Run this again when the reason above is gone: .*--command start --old-database$'
not_said 'the old volume without an id' 'prepare-reopen'
changed_nothing 'the old volume without an id'
INPUT='' run "${OLD[@]}" --deployment d-2
nothing_started 5 'the old volume with a wrong id' 'Its deployment is d-1, and the question was about d-2' \
  'Run this again when the reason above is gone: .*--command start --old-database --deployment <id>$'
changed_nothing 'the old volume with a wrong id'
INPUT='' run --command status
expect 5 'status on the old volume' 'Nothing was changed' 'nothing was restored: .*--command start --old-database --deployment <id>$'
changed_nothing 'status on the old volume'
fault fail 'replace -f -'; INPUT='' run "${OLD[@]}" --deployment d-1
nothing_started 5 'a release floor that cannot be written for the old volume' 'the release floor could not be written' \
  'Run this again when the reason above is gone: .*--command start --old-database --deployment d-1$'
changed_nothing 'a release floor that cannot be written for the old volume'
INPUT='' run "${OLD[@]}" --deployment d-1
expect 0 'the old volume with its id' 'Writing what is missing' 'The release floor says the same now' 'started again as they were'
[ "$(floor_data)" = 'canonical d-1 receipt-1' ] || fail "the old volume with its id: the release floor has '$(floor_data)'"
[ "$(still_open)" = '5 2 first-run' ] || fail "the old volume with its id has lost something: $(still_open)"
[ "$(counts)/$(note_is)" = "$SERVES/" ] || fail "the old volume with its id: the services run as $(counts)"
never_called 'the old volume with its id' 'prepareRestoredDatabase|delete workflowrecipes|recipe='
# Something else has taken the entries of the release too. activate refuses during a restore.
back_on_the_old_volume; cluster 'c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"] = "'"$FOUNDATION"'"'
INPUT='' run "${OLD[@]}" --deployment d-1
nothing_started 5 'a release floor without its entries' 'entries_missing' 'put back the release floor that was kept next to the backup'
not_said 'a release floor without its entries' 'run activate again'
# Without a first setup there is no receipt, and nothing here can write such a release floor.
stopped_cluster; cluster 'c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"] = "'"$ENTRIES"'"'; unified setup_pending '' installed
INPUT='' run --command status
expect 5 'status on an old volume without a first setup' '--command start --old-database --deployment <id>$'
INPUT='' run "${OLD[@]}" --deployment d-1
nothing_started 5 'an old volume without a first setup' 'had no first setup yet' 'Put back the one that was kept next to a backup'
not_said 'an old volume without a first setup' '--command status'
# Old accounts, and a release floor that says something else. That way ends nothing either.
stopped_cluster; floor_keys receipt-1; INPUT='' run "${OLD[@]}"
nothing_started 5 'old accounts and a floor with keys' '--command prepare-reactivation$'
not_said 'old accounts and a floor with keys' 'prepare-reopen'
pass 'the old volume gets its release floor back with its id, and loses nothing'

# Nothing was restored, so there is nothing to wait for.
stopped_cluster; INPUT='' run --command start --old-database
expect 0 'the old database' 'no waiting' 'started again as they were'
[ "$(counts)/$(note_is)" = "$SERVES/" ] || fail "with the old database the services run as $(counts)"
INPUT='' run --command start --old-database
expect 1 'a start without a note' 'there is no note'
reset_cluster; cluster 'c["maps"]["control-api-owner-command-state"] = { "metadata" => {}, "data" => { "command" => "activate", "services" => "control-plane/control-api=3" } }'
INPUT='' run --command start --old-database
expect 2 'the old database of a switch' 'only for a restore'
# The second start finds control-api running, and must not say that all is stopped.
stopped_cluster; INPUT='' run "${REOPEN[@]}"; stopped_since 90
INPUT=$'yes\nno\n' run --command start
expect 1 'a start that nobody confirms' 'not confirmed. The other services were not started'
cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-ui" }, "spec" => { "type" => "NodePort" } }]'
INPUT="$ALL_YES" run --command start
expect 1 'the start after it, with an open way in' 'Service control-plane/control-ui' 'What is true now: Services are stopped, or some of them'

# Somebody begins another restore while this one starts.
stopped_cluster; INPUT='' run "${REOPEN[@]}"; stopped_since 90
printf 'c["maps"]["control-api-owner-command-state"]["data"]["reopenedAt"] = ""' >"$STATE/after-rollout"
INPUT="$ALL_YES" run --command start
expect 1 'another restore that begins during start' 'somebody else has changed the note'
[ "$(note_is)" = restore ] || fail 'another restore that begins during start: its note is gone'
[ "$(cluster 'print c["deployments"]["control-plane/workflow-recipes"]["replicas"]')" = 0 ] || fail 'another restore that begins during start: workflow-recipes runs'
pass 'without a restore everything starts at once'

codes="$( (sed -n '/^export type ActivationReason/,/^export type AuthorityRecordState/p' "$ROOT/control-api/src/services/identity/activationChecks.ts"
  sed -n '/^export type RestoredDatabaseReason/,/^type Refusal/p' "$ROOT/control-api/src/services/identity/restoredDatabase.ts") | grep -o "code: '[A-Za-z_]*'" | cut -d"'" -f2 | sort -u)"
[ "$(wc -l <<<"$codes")" -gt 22 ] || fail 'the reasons of the restore were not found'
for code in $codes; do
  text="$("$BASH" -c 'source "$1/control-api-owner-switch.sh"; source "$1/control-api-owner-restore.sh"; restore_reason "$2"' _ "$SCRIPTS/lib" "$code")"
  [[ "$text" != *'does not know this reason'* ]] || [ "$code" = unified_accounts ] || fail "nothing is said about the reason $code"
done
# Those that a restored database can give are in the guide of the restore too.
for code in connections_open schema_not_current deployment_mismatch record_missing record_inconsistent busy timed_out; do
  grep -Eq "^ *\| .*\`$code\`.* \| " "$ROOT/docs/deploy/control-database-daily-backup.md" || fail "the guide says nothing about the reason $code"
done
pass 'every reason of a restore says what to do'

pass 'control-api owner restore'
