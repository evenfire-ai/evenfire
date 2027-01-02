#!/usr/bin/env bash
# The switch to unified accounts: its order, what is true after an end at any place, and
# that the same command goes on from there. Hermetic, see lib/owner-command-cluster.sh.
set -euo pipefail

# shellcheck source=scripts/tests/lib/owner-command-cluster.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib/owner-command-cluster.sh"

ATTESTATION="$TMP/attestation.json"
printf '{"observedDigest":"%s","registry":{"neverConnected":"it is not used"}}\n' "$DIGEST" >"$ATTESTATION"
WORD="fixture-$(ruby -rsecurerandom -e 'print SecureRandom.hex(6)')"
SWITCH=(--command activate --login old-admin --attestation "$ATTESTATION" --approved-by 'Fixture Owner'
  --handover not_applicable --handover-reference 'ticket 42')
# The questions come in this order: ways in, backup, password, name of the context.
ANSWERS=$'yes\nyes\n'"$WORD"$'\nfixture-context\n'
switch() { INPUT="${1-$ANSWERS}" run "${SWITCH[@]}" "${@:2}"; }

run_is_complete() { # <what>
  [ "$(database)" = canonical ] || fail "$1: nothing is switched"
  [ "$(counts)" = '1 3 0 2 1 2' ] || fail "$1: the services run as $(counts)"
  [ -z "$(note_is)" ] || fail "$1: the note is still there"
  [ "$(floor_data)" = "canonical $(cluster 'print c["db"]["id"]') receipt-1" ] || fail "$1: the release floor says $(floor_data)"
  [ "$(wc -l <"$STATE/switched" | tr -d ' ')" = 1 ] || fail "$1: the switch was made more than once"
}
nothing_switched() { # <what>
  [ "$(database)" = legacy ] || fail "$1: it is switched"
  [ -z "$(floor_data)" ] || fail "$1: the release floor has identity keys"
}
serves_as_before() { # <what>
  nothing_switched "$1"
  [ "$(counts)" = '1 3 0 2 1 2' ] || fail "$1: the services run as $(counts)"
  [ -z "$(note_is)" ] || fail "$1: the note is still there"
}

# line_of <pattern>: the number of the first call that matches.
line_of() { grep -En -- "$1" "$STATE/calls.log" | head -1 | cut -d: -f1; }
in_order() { # <what> <pattern> ...: each of them after the one before
  local what="$1" last=0 line pattern
  shift
  for pattern in "$@"; do
    line="$(tail -n "+$((last + 1))" "$STATE/calls.log" | grep -En -- "$pattern" | head -1 | cut -d: -f1 || true)"
    [ -n "$line" ] || fail "$what: no call '$pattern' at its place"
    last="$((last + line))"
  done
}

usage_case() {
  RC=0
  "$BASH" "$SCRIPT" --context fixture-context "$@" >"$TMP/stdout" 2>"$TMP/stderr" </dev/null || RC=$?
  expect 2 "a wrong call ($*)" 'Usage:'
  [ ! -s "$STATE/calls.log" ] || fail "a wrong call reached the cluster: $*"
}

never_stopped() { # <exit code> <what> [pattern] ...
  expect "$@" 'What is true now' 'What to do next'
  serves_as_before "$2"
  never_called "$2" 'scale'
}

starts_again() { # <exit code> <what> [pattern] ...
  expect "$@" 'What is true now: This run has switched nothing. The services run as before'
  serves_as_before "$2"
  called 'scale deployment/control-api --replicas=0' || fail "$2: the services were never stopped"
}

left_stopped() { # <what>
  [ "$(note_is)" = activate ] || fail "$1: the note is gone"
  [ "$(counts)" = '0 0 0 0 0 0' ] || fail "$1: services were started: $(counts)"
}

# after_an_end <what>: whatever happened, this is true, and the same command ends well.
after_an_end() {
  local what="$1"
  [ "$(database)" = canonical ] || [ -z "$(floor_data)" ] || fail "$what: the release floor says more than the database"
  [ "$(counts)" = '1 3 0 2 1 2' ] || [ "$(note_is)" = activate ] || fail "$what: services are stopped, and no note says so"
  rm -f "$STATE/fault"
  switch
  expect 0 "$what, and the next run"
  run_is_complete "$what, and the next run"
}

# image_is <deployment> <tag>: Ruby that deploys another image of it.
image_is() {
  printf 'c["deployments"]["control-plane/%s"]["object"]["spec"]["template"]["spec"]["containers"][0]["image"] = "example/%s:%s"' "$1" "$1" "$2"
}

# Runs a command in a terminal, and types a word when it is asked for the password.
cat >"$TMP/terminal.rb" <<'RUBY'
require "pty"
word, *command = ARGV
word = nil if word.empty?
shown = +""
trap("PIPE", "SYSTEM_DEFAULT") # See OWN_GROUP.
PTY.spawn(*command) do |output, input, pid|
  begin
    loop do
      shown << output.readpartial(4096)
      if word && shown.include?("Password of")
        sleep 0.3
        input.puts word
        word = nil
      end
    end
  rescue EOFError, Errno::EIO
  end
  Process.wait(pid)
end
puts shown
exit $?.exitstatus
RUBY
note_since() { # <minutes ago>
  MINUTES="$1" cluster 'c["deployments"].each_value { |one| one["replicas"] = 0 }
    c["maps"]["control-api-owner-command-state"] = { "metadata" => {}, "data" => { "command" => "activate",
      "services" => "control-plane/host-context-controller=1 control-plane/control-api=3 control-plane/trace-maintenance-worker=0 control-plane/workflow-recipes=2 files/gfsc-writer=1 files/gfsc-reader=2",
      "stoppedAt" => (Time.now.utc - 60 * Integer(ENV["MINUTES"])).strftime("%Y-%m-%dT%H:%M:%SZ") } }'
}

# ---- all of it ----

reset_cluster
cluster 'c["deployments"].each_value { |one| one["linger"] = 2 }'
switch
expect 0 'a switch' '-n control-plane port-forward --address 127.0.0.1 service/control-ui 13080:3000$' 'Step 1 of 10' 'Step 10 of 10' 'Only a backup leads back' 'open the ways in again' 'Make a new backup'
run_is_complete 'a switch'
in_no_argument 'a switch' 'Fixture Owner' 'ticket 42' old-admin "$WORD"
[ "$(floor_entries)" = "$ENTRIES" ] || fail "the release floor asks for $(floor_entries)"
in_order 'a switch' 'readOpenChannelAgentsCli' 'evidence - --dry-run$' 'get deployments --all-namespaces' 'scale deployment/host-context-controller --replicas=0' \
  'get pods -o json' 'scale deployment/control-api --replicas=0' 'patch configmap control-api-owner-command-state' \
  'evidence -$' 'scale deployment/control-api --replicas=3' 'rollout status deployment/control-api' 'exec control-api-3 ' \
  'scale deployment/workflow-recipes --replicas=2' 'scale deployment/host-context-controller --replicas=1' \
  'delete configmap control-api-owner-command-state'
# host-context-controller would start the controllers of the Global File System again.
stops="$(grep -E 'scale .*--replicas=0$' "$STATE/calls.log" | sed 's/.*deployment\///; s/ .*//' | tr '\n' ' ')"
[ "$stops" = 'host-context-controller control-api trace-maintenance-worker workflow-recipes gfsc-writer gfsc-reader trace-maintenance-worker ' ] \
  || fail "the services stop in this order: $stops"
# Between the switch and the release floor there is no other call, and nothing is printed.
after="$(sed -n '/evidence -$/,$p' "$STATE/calls.log" | sed -n '2,3p' | sed 's/^[0-9]* --context=fixture-context //' | tr '\n' ';')"
[ "$after" = 'get configmap control-api-release-floor -n control-plane -o json --ignore-not-found;replace -f -;' ] \
  || fail "after the switch comes: $after"
[ "$(sed -n '/Step 7 of 10/{n;p;}' "$TMP/stderr")" = '[owner-command] Done. The installation has unified accounts, and the release floor says so.' ] \
  || fail 'something is printed between the switch and the release floor'
! grep -q -- "$WORD" "$STATE/calls.log" "$STATE/client.log" "$TMP/stdout" "$TMP/stderr" || fail 'the password is in an argument or in the output'
[ "$(cat "$STATE/word")" = "$WORD" ] || fail 'the password did not reach the client'
[ "$(sed 's/.* //' "$STATE/client.log" | tr '\n' ' ')" = 'attest manifest ' ] || fail 'the attestation is not sent before the manifest is read'
ID="$(cluster 'print c["db"]["id"]')"
[[ "$ID" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || fail "the new id is '$ID'"
expect 0 'a new id is shown before the question' "The id of this installation will be $ID"
ruby -rjson -rdigest -e '
  text = File.read(ARGV[0])
  now = "2026-12-31T03:45:45.431Z"
  wanted = { "deploymentId" => ARGV[1],
    "manifest" => { "digest" => ARGV[2], "approved" => [{ "legacyAdminId" => "old-1", "userId" => "user-1", "branch" => "existing_user" }] },
    "openChannelAgents" => { "agents" => [{ "agentName" => "open-agent", "channelName" => "open-channel", "contextRef" => nil }], "readAt" => now },
    "registry" => { "status" => "not_applicable", "evidenceDigest" => Digest::SHA256.file(ARGV[3]).hexdigest, "approvedBy" => "Fixture Owner", "observedAt" => now },
    "handover" => { "status" => "not_applicable", "reference" => "ticket 42", "observedAt" => now } }
  JSON.parse(text) == wanted or abort("FAIL: the evidence is #{text}")
' "$STATE/stdin" "$ID" "$DIGEST" "$ATTESTATION"
switch
expect 0 'a switch that was made before' 'The switch was made before' 'Step 10 of 10'
run_is_complete 'a switch that was made before'
never_called 'a switch that was made before' 'scale|--evidence'
pass 'the switch goes through its steps in their order, and the second run changes nothing'

# ---- the rehearsal ----

reset_cluster
cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-ui" }, "spec" => { "type" => "NodePort", "selector" => { "app" => "control-ui" } } }]'
switch "$WORD"$'\n' --dry-run
expect 0 'a rehearsal' 'This is a rehearsal' 'Service control-plane/control-ui \(NodePort\)' 'Nothing is against the switch' 'only your attestation was recorded'
never_called 'a rehearsal' 'scale|replace|patch|evidence -$'
serves_as_before 'a rehearsal'
[ "$(floor_entries)" = "$FOUNDATION" ] || fail 'a rehearsal has raised the release floor'
cluster 'c["digest"] = "c" * 64'
switch "$WORD"$'\n' --dry-run
expect 1 'a rehearsal that finds something' 'manifest_changed' 'has changed since the attestation'
not_said 'a rehearsal that finds something' 'connections_open'
# The addresses are for a person: with the accounts in a terminal, and without elsewhere.
reset_cluster
cluster 'c["addresses"]["accounts"] = [{ "userId" => "user-with-capitals", "remarks" => ["not_trimmed_lower_case"] }]'
REVIEW="$(printf 'b%.0s' $(seq 64))"
switch "$WORD"$'\n' --dry-run
expect 1 'addresses that nobody has looked at' 'the addresses of 1 members' 'addresses_not_reviewed' 'Run it in a terminal'
not_said 'addresses that nobody has looked at' "user-with-capitals|$REVIEW"
RC=0
ruby "$TMP/terminal.rb" "$WORD" "$BASH" "$SCRIPT" --context fixture-context "${SWITCH[@]}" --dry-run >"$TMP/stdout" || RC=$?
expect 1 'addresses in a terminal' 'user-with-capitals: not_trimmed_lower_case' "reviewed-addresses $REVIEW"
[ "$(cat "$STATE/word")" = "$WORD" ] || fail 'the password of the terminal did not reach the client'
not_said 'a password in a terminal' "$WORD"
switch "$WORD"$'\n' --dry-run --reviewed-addresses "$REVIEW"
expect 0 'addresses that somebody has looked at'
# A shell without a language, and names with accents.
reset_cluster
cluster 'c["deployments"]["control-plane/control-api"]["object"]["metadata"] = { "annotations" => { "owner" => "Zo\u00eb" } }'
RUBYOPT=--disable-gems LC_ALL=C switch "$WORD"$'\n' --dry-run --approved-by 'Zoë Müller'
expect 0 'a name with an accent'
grep -q '"approvedBy":"Zoë Müller"' "$STATE/stdin" || fail 'a name with an accent did not get into the evidence'
pass 'a rehearsal finds what is against the switch, and stops and changes nothing'

# Before the disconnect: everything else that can be seen, and no attestation yet.
connected() { reset_cluster; cluster 'c["registry"] = true'; }
connected
cluster 'c["addresses"]["accounts"] = [{ "userId" => "user-with-capitals", "remarks" => ["not_trimmed_lower_case"] }]'
before_disconnecting() { # <exit code> <what> <pattern> ...
  switch '' --dry-run --attestation "$TMP/none-yet.json"
  expect "$@"
  not_said "$2" 'is the only thing|Disconnect it now'
}
before_disconnecting 1 'addresses before the disconnect' 'the addresses of 1 members' 'addresses_not_reviewed' 'Do not disconnect the plugin registry before that'
switch '' --dry-run --attestation "$TMP/none-yet.json" --reviewed-addresses "$REVIEW"
expect 1 'a rehearsal before the disconnect' 'registry_connected is the only thing against the switch that can be seen' \
  'Step 2 of 10' 'Not looked at yet: the administrators' 'Disconnect it now'
never_called 'a rehearsal before the disconnect' 'scale|replace|patch'
serves_as_before 'a rehearsal before the disconnect'
[ ! -e "$STATE/client.log" ] || fail 'a rehearsal before the disconnect has recorded an attestation'
# Nobody has to close a way in now, and no attestation is recorded here.
connected; cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-ui" }, "spec" => { "type" => "NodePort" } }]'
switch '' --dry-run --attestation "$TMP/none-yet.json"
expect 1 'an open way in before the disconnect' 'Service control-plane/control-ui \(NodePort\)' \
  'For the switch every way in has to be closed. For the rehearsal it does not.' 'Disconnect it now' 'At most it records your attestation'
not_said 'an open way in before the disconnect' 'It only records'
connected; printf 'identity-foundation' >"$STATE/labels"
before_disconnecting 1 'an older release before the disconnect' 'too old for unified accounts' 'Do not disconnect the plugin registry before that'
connected; : >"$STATE/no-crane"
before_disconnecting 1 'no answer about an image before the disconnect' 'labels of an image could not be read'
connected; cluster 'c["maps"]["control-api-release-floor"]["data"].merge!("identityAuthority" => "canonical", "deploymentId" => "d-1", "identityReceiptId" => "r-1")'
before_disconnecting 5 'a release floor that says another thing before the disconnect' 'the database has the old accounts'
connected; note_since 5
before_disconnecting 1 'stopped services before the disconnect' 'its services are still stopped' '--command start'
printf '3\n{"outcome":"refused","reasons":[{"code":"registry_connected"},{"code":"password_work_abandoned"}],"addresses":null}\n' >"$TMP/two-reasons"
connected; cp "$TMP/two-reasons" "$STATE/first-answer"
before_disconnecting 1 'two things before the disconnect' 'cannot be switched as it is' \
  'password_work_abandoned' 'usual while people sign in: run the same command again'
pass 'a rehearsal before the disconnect says whether anything else is against the switch'

# ---- what ends it before a service stops ----

reset_cluster
usage_case --command activate
usage_case "${SWITCH[@]:0:10}"
usage_case "${SWITCH[@]}" --handover perhaps
usage_case "${SWITCH[@]}" --reviewed-addresses short
usage_case "${SWITCH[@]}" --label-source other
usage_case --command status --dry-run
usage_case --command start --login old-admin

reset_cluster
printf '{"registry":{"transcript":{}}}' >"$TMP/connected.json"
switch "$ANSWERS" --attestation "$TMP/connected.json"
never_stopped 1 'an attestation with a connection' 'Disconnect it before the switch' 'make the attestation again'
# The database knows it in the first step, before anybody has to prepare or close anything.
reset_cluster; cluster 'c["registry"] = true'; switch
never_stopped 1 'a connection to the plugin registry' 'cannot be switched as it is' 'registry_connected' 'Disconnect it before the switch; connect it again afterwards'
not_said 'a connection to the plugin registry' 'evidence_stale|manifest_changed|connections_open|Step 2'
[ "$(floor_entries)" = "$FOUNDATION" ] || fail 'the first look comes after the release floor is raised'
[ ! -e "$STATE/client.log" ] || fail 'the first look comes after the attestation'
printf '{"registry":{"disconnected":"it was disconnected for the switch"}}' >"$TMP/disconnected.json"
reset_cluster; switch "$ANSWERS" --attestation "$TMP/disconnected.json"
expect 0 'an attestation after disconnecting' 'Step 10 of 10'
reset_cluster; printf '1\n' >"$STATE/first-answer"; switch
never_stopped 1 'a first look without an answer' 'nobody knows whether this installation can be switched'
reset_cluster
printf '[' >"$TMP/broken.json"
switch "$ANSWERS" --attestation "$TMP/broken.json"
never_stopped 2 'an attestation that is no JSON' 'not a file with one JSON object'
printf '{"administrators":[]}' >"$TMP/unfinished.json"
switch "$ANSWERS" --attestation "$TMP/unfinished.json"
never_stopped 2 'an attestation without the registry' 'says nothing about the plugin registry'
not_said 'an attestation without the registry' 'Disconnect it'
# The services of an earlier run do not wait for the file.
note_since 5; switch "$ANSWERS" --attestation "$TMP/broken.json"
expect 2 'stopped services and no attestation' 'Services are stopped' 'Start them first, so that people can work: .*--command start'

# A file system that nobody stops would go on writing below the switch. The database does
# not show it, because it has no connection at the moment.
for kind in $FILES_CERTAIN; do
  reset_cluster; files_are "$kind"; before="$(counts)"; switch
  expect 0 "a file system ($kind)" 'Step 10 of 10'
  [ "$(database)/$(counts)/$(note_is)" = "canonical/$before/" ] || fail "a file system ($kind): the services run as $(counts)"
  case "$kind" in none | only-other) wanted=0 ;; *) wanted=2 ;; esac
  [ "$(grep -Ec 'scale deployment/gfsc-(writer|reader) --replicas=0$' "$STATE/calls.log")" = "$wanted" ] ||
    fail "a file system ($kind): its controllers were not stopped"
  others_run "a file system ($kind)"
  # The script looks twice, and says it once.
  case "$kind" in other | other-map | only-other) wanted=1 ;; *) wanted=0 ;; esac
  [ "$(grep -c 'It is left alone' "$TMP/stderr")" = "$wanted" ] || fail "a file system ($kind): not said $wanted times that another one is left alone"
done
refused_before_a_stop() { # <what> <pattern> ...
  expect 1 "$@" 'What is true now: This run has switched nothing. The services run as before'
  never_called "$1" 'scale|evidence -$'
  nothing_switched "$1"
  [ "$(counts)/$(note_is)" = "$before/" ] || fail "$1: something was stopped"
}
for kind in $FILES_UNCERTAIN; do
  reset_cluster; files_are "$kind"; before="$(counts)"; switch
  refused_before_a_stop "a file system ($kind)" "$(files_refusal "$kind")"
  not_said "a file system ($kind)" 'Step 2 of'
  files_advice "a file system ($kind)" "$kind"
  switch "$WORD"$'\n' --dry-run
  expect 1 "a rehearsal with a file system ($kind)" "$(files_refusal "$kind")"
done
reset_cluster; before="$(counts)"; fault fail 'get deployments --all-namespaces'; switch
refused_before_a_stop 'a search that is refused' 'services could not be read' 'auth can-i list deployments --all-namespaces$'
# Somebody makes a second one while the person answers, and later while everything is stopped.
SECOND='c["deployments"]["late/gfsc-reader"] = c["deployments"]["files/gfsc-reader"].merge("replicas" => 1)'
reset_cluster; before="$(counts) 1"; printf '%s' "$SECOND" >"$STATE/after-channels"; switch
refused_before_a_stop 'a second file system before the stop' 'in the namespace late, and host-context-controller uses files\. No other one uses late' 'Step 5 of'
reset_cluster; printf '%s' "$SECOND" >"$STATE/after-trial"; switch
expect 1 'a second file system before the switch' 'late/gfsc-reader has 1 replicas' 'not everything is stopped any more'
never_called 'a second file system before the switch' 'evidence -$'
[ "$(database)/$(counts)/$(note_is)" = 'legacy/1 3 0 2 1 2 1/' ] || fail "a second file system before the switch: the services run as $(counts)"

reset_cluster
printf 'identity-foundation' >"$STATE/labels"
switch
never_stopped 1 'a release without unified accounts' 'lacks identity-canonical' 'too old for unified accounts' 'Upgrade first' 'gfs-controller=example/gfs-controller:1'
reset_cluster; : >"$STATE/no-crane"; switch
never_stopped 1 'an image registry that wants a sign-in' 'the labels of the control-api image could not be read: ' 'crane auth login' 'workflow-recipes=example/workflow-recipes:1'
# Images of a registry of their own, by digest: each one is asked for as it is.
reset_cluster
cluster 'c["deployments"].each_value { |one| box = one["object"]["spec"]["template"]["spec"]["containers"][0]
  box["image"] = "images.example.com/own/#{box["name"]}@sha256:#{"d" * 64}"
  (box["env"] || []).each { |env| env["value"] = "images.example.com/own/files@sha256:#{"d" * 64}" if env["name"] == "CONTEXT_MAPPER_GFSC_IMAGE" } }'
switch "$WORD"$'\n' --dry-run
expect 0 'images of another registry, by digest'
for name in control-api workflow-recipes files; do
  grep -Eq " images\.example\.com/own/$name@sha256:d{64}$" "$STATE/crane.log" || fail "nobody asked for the labels of $name by its digest"
done
reset_cluster; cluster 'c["deployments"]["control-plane/host-context-controller"]["object"]["spec"]["template"]["spec"]["containers"][0]["env"].shift'
switch
never_stopped 1 'no image for gfs-controller' 'names no image for gfs-controller' 'CONTEXT_MAPPER_GFSC_IMAGE'
reset_cluster; cluster 'c["services"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-ui" }, "spec" => { "type" => "LoadBalancer" } }]'
switch
never_stopped 1 'an open way in' 'Service control-plane/control-ui \(LoadBalancer\)' 'Close what is listed above'
for answers in '' $'no\nyes\n' $'yes\n' $'yes\nYES\n'; do
  reset_cluster; switch "$answers"
  never_stopped 1 "without a confirmation ('$answers')" 'not confirmed' 'open the ways in again'
  [ ! -e "$STATE/client.log" ] || fail "without a confirmation ('$answers') evidence was collected"
done
reset_cluster; switch ''
expect 1 'the ways in for members' 'profile-ui, external-rest-api, rpc-proxy and webhook-proxy'
reset_cluster; switch $'yes\n'
expect 1 'the backup' 'backup-control-postgres.sh --context fixture-context' 'verify-backup-control-postgres.sh' 'does no backup run any more'
reset_cluster; switch $'yes\n' --external-database
never_stopped 1 'the backup of a database outside of the cluster' 'Your database is outside of the cluster' 'be sure that you can restore it'
not_said 'the backup of a database outside of the cluster' 'backup-control-postgres'
reset_cluster; switch $'yes\nyes\n'
never_stopped 1 'no password' 'no password was given'
reset_cluster; : >"$STATE/no-forward"; switch
never_stopped 1 'no way to Control UI' 'Control UI could not be reached'
reset_cluster; echo 1 >"$STATE/attest-code"; switch
never_stopped 1 'an attestation that is refused' 'did not take the attestation' 'After observation_stale'
reset_cluster; printf '{"status":"BLOCKED","digest":"x","approved":[],"blockers":[{"code":"EMAIL_MISSING"},{"code":"EMAIL_MISSING"}]}' >"$STATE/manifest"; switch
never_stopped 1 'a manifest that is not ready' 'the administrators are not settled: EMAIL_MISSING\.' 'What the manifest says'
reset_cluster; : >"$STATE/no-channels"; switch
never_stopped 1 'open channels that cannot be read' 'the agents of the open channels could not be read'
reset_cluster; cluster 'c["digest"] = "c" * 64'; switch
never_stopped 1 'a reason that shows while the services run' 'would be refused' 'manifest_changed'
reset_cluster; printf '3\n{"outcome":"refused","reasons":[{"code":"already_activated","receiptId":"receipt-9"}],"addresses":null}\n' >"$STATE/trial-answer"; switch
never_stopped 1 'a switch that somebody else has made meanwhile' 'already_activated'
not_said 'a switch that somebody else has made meanwhile' 'Nothing is switched|old accounts'
reset_cluster; printf '1\n' >"$STATE/trial-answer"; switch
never_stopped 1 'a check without an answer' 'gave no answer \(exit code 1\)' 'nobody knows whether the switch would work'
reset_cluster; cluster 'c["deployments"]["control-plane/control-api"]["replicas"] = 0'; switch
expect 1 'a control-api that is stopped already' 'control-api has 0 replicas, and no note'
never_called 'a control-api that is stopped already' 'scale'
# The manifest shows whether it was recorded.
reset_cluster; echo 4 >"$STATE/attest-code"; switch
expect 0 'an attestation of which nobody knows' 'Step 10 of 10'
pass 'nothing stops as long as something is against the switch'

# The database is from before the switch, and the release floor is not.
reset_cluster; cluster 'c["maps"]["control-api-release-floor"]["data"].merge!("identityAuthority" => "canonical", "deploymentId" => "d-1", "identityReceiptId" => "receipt-1")'
switch
expect 5 'a restored backup' 'the release floor says that unified accounts administer' 'After a restore'
never_called 'a restored backup' 'scale|replace'
reset_cluster; cluster 'c["db"].merge!("mode" => "canonical", "kind" => "installed", "id" => "d-1", "receipt" => "r-1"); c["maps"]["control-api-release-floor"]["data"].merge!("identityAuthority" => "canonical", "deploymentId" => "d-1", "identityReceiptId" => "r-1")'
switch
expect 0 'an installation that began with unified accounts' 'There is nothing to switch' 'The release floor says the same'
never_called 'an installation that began with unified accounts' 'scale|replace|--evidence'
# Nobody can sign in while the release floor does not say it, so this is no good end.
for kind in installed activated; do
  reset_cluster; cluster 'c["db"].merge!("mode" => "canonical", "kind" => "'"$kind"'", "id" => "d-1", "receipt" => "r-1")'
  switch "$ANSWERS" --dry-run
  expect 5 "a release floor without the keys ($kind)" 'no administrator can sign in' 'what the database says: .*--command status$'
  never_called "a release floor without the keys ($kind)" 'scale|replace|--evidence'
done
pass 'an installation that has nothing to switch, or an older database, is left alone'

# ---- what ends it with stopped services ----

reset_cluster; cluster 'c["deployments"]["control-plane/workflow-recipes"]["linger"] = 200'; switch
starts_again 1 'a pod that does not go' 'these pods still run' 'control-plane/workflow-recipes-1' 'If something else starts them, pause it first' 'did not all stop'
never_called 'a pod that does not go' 'evidence -$'
reset_cluster; cluster 'c["deployments"]["files/gfsc-writer"]["linger"] = 200'; switch
starts_again 1 'a controller of the file system that does not go' 'these pods still run' 'files/gfsc-writer-1'
never_called 'a controller of the file system that does not go' 'evidence -$'
# A migration, or somebody's own pod, can write as well.
reset_cluster; cluster 'c["pods"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-api-db-migrate", "labels" => { "app" => "control-api" } }, "status" => { "phase" => "Running" } }, { "metadata" => { "namespace" => "control-plane", "name" => "ended", "labels" => { "app" => "control-api" } }, "status" => { "phase" => "Succeeded" } }]'; switch
starts_again 1 'another pod of control-api' 'control-plane/control-api-db-migrate'
not_said 'another pod of control-api' 'control-plane/ended'
for answers in $'yes\nyes\n'"$WORD"$'\n' $'yes\nyes\n'"$WORD"$'\nyes\n' $'yes\nyes\n'"$WORD"$'\nfixture-contex\n'; do
  reset_cluster; switch "$answers"
  starts_again 1 'the last question' 'THE NEXT STEP CANNOT BE UNDONE' 'the switch was not confirmed'
  never_called 'the last question' 'evidence -$'
done
reset_cluster
printf '3\n{"outcome":"refused","reasons":[{"code":"busy","waitedFor":"users"},{"code":"connections_open","connections":[{"role":"postgres","applicationName":"pg_dump","connections":1}]}],"addresses":null}\n' >"$STATE/second-trial"
switch
starts_again 1 'a trial that is refused' 'busy \[users\]' 'a backup that is running, or, with nobody connected, the autovacuum' \
  'connections_open \[1x postgres \(pg_dump\)\]' 'Usual reasons: a backup that is running' 'the switch would not work'
never_called 'a trial that is refused' 'evidence -$'
# The pod of this run is in the list of the cluster, with the label of control-api.
not_said 'a trial that is refused' 'These came back'
# Something else starts a service again, or changes the release floor.
for moment in after-stop after-trial; do
  reset_cluster; printf '%s' 'c["deployments"]["control-plane/workflow-recipes"]["replicas"] = 2' >"$STATE/$moment"; switch
  starts_again 1 "a service that comes back ($moment)" 'control-plane/workflow-recipes has 2 replicas' 'control-plane/workflow-recipes-1' 'a GitOps controller, an autoscaler or a deploy pipeline'
  never_called "a service that comes back ($moment)" 'evidence -$'
done
reset_cluster
printf '%s' 'c["pods"] << { "metadata" => { "namespace" => "control-plane", "name" => "somebody", "labels" => { "app" => "control-api" } }, "status" => { "phase" => "Running" } }' >"$STATE/after-trial"; switch
starts_again 1 'a pod that somebody starts' 'These came back' 'control-plane/somebody' 'not everything is stopped any more'
never_called 'a pod that somebody starts' 'evidence -$'
reset_cluster
printf '%s' 'c["pods"] << { "metadata" => { "namespace" => "control-plane", "name" => "of-another-run", "labels" => { "app" => "control-api",
  "clerum.io/component" => "control-api-owner-command", "clerum.io/owner-command-run" => "another" } }, "status" => { "phase" => "Running" } }' >"$STATE/after-trial"; switch
starts_again 1 'the pod of another run' 'These came back' 'control-plane/of-another-run'
not_said 'the pod of another run' 'control-plane/control-api-owner-command'
never_called 'the pod of another run' 'evidence -$'
reset_cluster; printf 'c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"] = "%s"' "$FOUNDATION,control-api:identity-canonical" >"$STATE/after-trial"; switch
starts_again 1 'a release floor that somebody has set back' 'does not have gfs-controller:identity-canonical any more' 'pause that first'
never_called 'a release floor that somebody has set back' 'evidence -$'
# Somebody else begins a restore. Their database must not get running services.
RESTORE_BEGINS='c["maps"]["control-api-owner-command-state"]["data"]["command"] = "restore"'
of_somebody_else() { # <what> <replicas> [pattern] ...
  expect 1 "$1" 'somebody else has changed the note' 'It is for: restore' "${@:3}"
  [ "$(note_is)" = restore ] || fail "$1: the note of somebody else is gone"
  [ "$(counts)" = "$2" ] || fail "$1: the services run as $(counts)"
}
reset_cluster; printf '%s' "$RESTORE_BEGINS" >"$STATE/after-stop"; switch
of_somebody_else 'a restore that begins before the switch' '0 0 0 0 0 0' 'This run has switched nothing. Services are stopped'
nothing_switched 'a restore that begins before the switch'
never_called 'a restore that begins before the switch' 'evidence -$'
reset_cluster; printf '%s' "$RESTORE_BEGINS" >"$STATE/before-floor"; switch
of_somebody_else 'a restore that begins right after the switch' '0 0 0 0 0 0' 'ONLY A BACKUP LEADS BACK'
[ -n "$(floor_data)" ] || fail 'a restore that begins right after the switch: the release floor does not say it'
# Without a note there is nobody to name, and its counts are only here.
for moment in after-trial before-floor after-rollout after-start; do
  reset_cluster; printf 'c["maps"].delete("control-api-owner-command-state")' >"$STATE/$moment"; switch
  what="a note that somebody deletes ($moment)"
  expect 1 "$what" 'somebody else has deleted the note about the stopped services' 'Nothing more was started' \
    'These were the counts: control-plane/host-context-controller=1 control-plane/control-api=3 .*files/gfsc-reader=2$'
  not_said "$what" 'It is for: |their note stays|note about them is still there'
done
reset_cluster; note_since 5; printf '%s' "$RESTORE_BEGINS" >"$STATE/after-rollout"; INPUT='' run --command start
of_somebody_else 'a restore that begins during start' '0 3 0 0 0 0'
reset_cluster; note_since 5; printf '%s' "$RESTORE_BEGINS" >"$STATE/after-start"; INPUT='' run --command start
of_somebody_else 'a restore that begins at the end of start' '1 3 0 2 1 2' 'something is wrong with the note about them'

# The cluster does not answer once. That is no reason to start everything again.
looks="$(reset_cluster; switch >/dev/null; grep -n 'get pods -o json' "$STATE/calls.log" | cut -d: -f1)"
[ "$(wc -l <<<"$looks")" -ge 4 ] || fail "a switch looks at the pods only at $looks"
for call in $looks; do
  reset_cluster; fault fail "$call"; switch
  expect 0 "a look at the pods without an answer (call $call)"
  run_is_complete "a look at the pods without an answer (call $call)"
done

# Somebody deploys after the images were looked at.
for service in workflow-recipes control-api; do
  reset_cluster; image_is "$service" older >"$STATE/after-trial"; switch
  starts_again 1 "another image of $service before the switch" 'are not those of step 2 any more' "Now: .*$service=example/$service:older"
  never_called "another image of $service before the switch" 'evidence -$'
done
pass 'without the switch the services start again as they were'

# ---- the switch and its answer ----

for code in 1 2 3 4 137 143; do
  reset_cluster; echo "$code" >"$STATE/after-commit"; switch
  expect 0 "a switch that is written, with code $code" "The switch ended with code $code" 'the switch IS WRITTEN'
  run_is_complete "a switch that is written, with code $code"
  reset_cluster; printf '%s\n{"outcome":"refused","reasons":[{"code":"evidence_stale","fields":["x"]}]}\n' "$code" >"$STATE/switch-answer"; switch
  starts_again 1 "a switch that is not written, with code $code" "The switch ended with code $code" 'nothing was switched'
done
expect 1 'only a refusal has reasons' 'the switch was not made'
not_said 'only a refusal has reasons' 'evidence_stale'
reset_cluster; printf '3\n{"outcome":"refused","reasons":[{"code":"evidence_stale","fields":["handover.observedAt"]}]}\n' >"$STATE/switch-answer"; switch
starts_again 1 'evidence that is too old' 'evidence_stale \[handover.observedAt\]' 'answer sooner'
# A 0 without a receipt, or with nothing: the database decides here too.
reset_cluster; printf '0\n' >"$STATE/switch-answer"; switch
starts_again 1 'a good end without an answer' 'nothing was switched'
in_order 'the question comes when the switch has ended' 'evidence -$' 'delete configmap'
sed -n '/evidence -$/,/--status/p' "$STATE/calls.log" | grep -q 'get pods -l clerum.io/owner-command-run' || fail 'the database was asked while the switch could still run'

reset_cluster; echo 1 >"$STATE/after-commit"; printf '1\n' >"$STATE/status-later"; switch
expect 1 'a database that does not answer' 'nobody knows where this installation stands' 'Nobody knows yet whether the switch is written' 'Start no service'
left_stopped 'a database that does not answer'
switch
expect 0 'the next run after it' 'The switch was made before'
run_is_complete 'the next run after it'
pass 'after every end of the switch the database decides, and only when the command has ended'

# ---- the release floor ----

# Broken for a while: tried again. Broken for longer: said, and the next run writes it.
reset_cluster; echo 3 >"$STATE/floor-fails"; switch
expect 0 'a release floor that fails for a while'
run_is_complete 'a release floor that fails for a while'
# Somebody writes to the ConfigMap at the same moment: the cluster refuses the older write.
reset_cluster
printf '%s' 'map = c["maps"]["control-api-release-floor"]; map["data"]["ofSomebody"] = "kept"; map["metadata"]["resourceVersion"] = "99"' >"$STATE/before-floor"
switch
expect 0 'a release floor that somebody else writes too'
[ "$(cluster 'print c["maps"]["control-api-release-floor"]["data"].delete("ofSomebody")')" = kept ] || fail 'the write of somebody else is lost'
run_is_complete 'a release floor that somebody else writes too'
reset_cluster; echo 50 >"$STATE/floor-fails"; switch
expect 1 'a release floor that cannot be written' 'the installation IS SWITCHED, but the release floor could not be written' \
  'floor_write_failed' 'ONLY A BACKUP LEADS BACK' 'Do not start them by hand'
left_stopped 'a release floor that cannot be written'
[ "$(database)" = canonical ] || fail 'the switch is gone'
INPUT='' run --command start
expect 5 'a start before the release floor is written' 'nothing was started' 'Run activate again, it finishes it'
left_stopped 'a start before the release floor is written'
rm "$STATE/floor-fails"
INPUT='' run --command status
expect 0 'status writes what is missing' 'Writing what is missing' 'The release floor says the same now' 'Run activate again, it finishes the switch'
left_stopped 'status writes what is missing'
switch ''
expect 0 'the run after it' 'The switch was made before' 'Step 9 of 10' 'Step 10 of 10'
run_is_complete 'the run after it'

# The answer to the write of status is lost.
reset_cluster; cluster 'c["db"].merge!("mode" => "canonical", "kind" => "activated", "id" => "d-1", "receipt" => "receipt-1")
  c["maps"]["control-api-release-floor"]["data"]["requiredCapabilities"] = "'"$ENTRIES"'"'
fault fail-after 'replace -f -'; INPUT='' run --command status
expect 0 'a write of status whose answer is lost' 'The release floor says the same now'
[ "$(floor_data)" = 'canonical d-1 receipt-1' ] || fail 'a write of status whose answer is lost: the release floor does not have it'

reset_cluster; cluster 'c["floorDelay"] = 5'; switch
expect 0 'pods that see the new release floor late'
run_is_complete 'pods that see the new release floor late'
[ "$(grep -c 'exec control-api-1 ' "$STATE/calls.log")" -gt 1 ] || fail 'nobody waited for the new release floor'
reset_cluster; cluster 'c["floorDelay"] = 100000'; switch
expect 1 'pods that never see it' 'does not see the new release floor yet' 'the release floor says so'
[ "$(counts)" = '0 3 0 0 0 0' ] || fail "services started behind a control-api that lets nobody in: $(counts)"
[ "$(note_is)" = activate ] || fail 'pods that never see it: the note is gone'
cluster 'c["floorDelay"] = 0'; switch ''
expect 0 'the run after pods that never see it'
run_is_complete 'the run after pods that never see it'
# A pod that was evicted stays in the list, and nobody can ask it.
reset_cluster; cluster 'c["pods"] = [{ "metadata" => { "namespace" => "control-plane", "name" => "control-api-evicted", "labels" => { "app" => "control-api" } }, "status" => { "phase" => "Failed" } }]'; switch
expect 0 'a control-api with an evicted pod'
run_is_complete 'a control-api with an evicted pod'
reset_cluster; : >"$STATE/no-pods"; switch
expect 1 'a control-api without a pod' 'no pod of control-api was found' 'the release floor says so'
left='0 3 0 0 0 0'
[ "$(counts)" = "$left" ] || fail "services started behind a control-api without a pod: $(counts)"
reset_cluster; : >"$STATE/never-ready"; switch
expect 1 'a control-api that does not become ready' 'control-api did not become ready' 'ONLY A BACKUP LEADS BACK'
rm -f "$STATE/never-ready"; switch ''
expect 0 'the run after it is repaired'
run_is_complete 'the run after it is repaired'
# Something sets the release floor back afterwards: only the last comparison sees it.
reset_cluster; printf 'c["maps"]["control-api-release-floor"]["data"] = { "requiredCapabilities" => "%s" }' "$FOUNDATION" >"$STATE/after-start"; switch
expect 5 'a release floor that is set back after the switch' 'the release floor does not say the same as the database' 'something else has changed the ConfigMap'
switch ''
expect 0 'the run after it is paused' 'The switch was made before' 'Writing the entries of this release again'
[ "$(floor_entries)" = "$ENTRIES" ] || fail "the next run leaves the entries $(floor_entries)"
[ "$(floor_data)" = "canonical $(cluster 'print c["db"]["id"]') receipt-1" ] || fail 'the next run does not write the release floor again'
# After the switch nothing needs the attestation. It was in a temporary directory.
for file in "$TMP/gone.json" "$TMP/connected.json"; do
  printf '{"registry":{"transcript":{}}}' >"$TMP/connected.json"
  reset_cluster; fault fail 'scale deployment/control-api --replicas=3'; switch
  left_stopped 'a start that fails'
  switch '' --attestation "$file"
  expect 0 "the rest without the attestation (${file##*/})" 'The switch was made before' 'Step 10 of 10'
  run_is_complete "the rest without the attestation (${file##*/})"
done
# And before the first answer nobody knows whose accounts serve.
for call in 1 2 3 4; do
  fault fail "$call"; switch ''
  not_said "a switched installation that does not answer (call $call)" 'switched nothing|Nothing is switched|old accounts|as before'
done

# Somebody deletes the note, and nobody knows any more what to start.
reset_cluster; fault fail 'scale deployment/control-api --replicas=3'; switch
cluster 'c["maps"].delete("control-api-owner-command-state")'
switch ''
expect 1 'a note that is gone' 'control-api has 0 replicas, and no note' 'Start every service that has 0 replicas'
not_said 'a note that is gone' 'Now do this'
never_called 'a note that is gone' 'scale'
# The person has started control-api alone, as this advice begins. The rest is named.
cluster 'c["deployments"]["control-plane/control-api"]["replicas"] = 3'; switch ''
expect 0 'only control-api runs' 'Now do this' 'If one of them ran before the switch, start it' \
  '^These have 0 replicas: control-plane/host-context-controller control-plane/trace-maintenance-worker control-plane/workflow-recipes files/gfsc-writer files/gfsc-reader$'
never_called 'only control-api runs' 'scale'
# Whether somebody wants it so is for the person to say. The switch has ended well.
reset_cluster; switch
expect 0 'a service that did not run before' '^These have 0 replicas: control-plane/trace-maintenance-worker$'
files_are other # One of the other installation has 0 replicas, and that is not for this person.
cluster 'c["deployments"]["control-plane/trace-maintenance-worker"]["replicas"] = 1; c["deployments"]["files-b/gfsc-reader"]["replicas"] = 0'; switch ''
expect 0 'every service runs' 'Now do this'
not_said 'every service runs' 'have 0 replicas'
reset_cluster; printf 'c["noSearch"] = true' >"$STATE/after-start"; switch
expect 0 'services that cannot be read at the end' 'Now do this' 'The services could not be read' 'get deployments --all-namespaces$'
run_is_complete 'services that cannot be read at the end'
pass 'the release floor follows the switch, and no service starts before it'

# The database is switched, and an older image must not run on it.
for service in workflow-recipes control-api; do
  reset_cluster; fault fail 'scale deployment/control-api --replicas=3'; switch
  cluster "$(image_is "$service" older)"; switch ''
  expect 1 "an older image of $service after the switch" 'cannot work with unified accounts' "$service=example/$service:older" \
    'set the image of this release again' 'ONLY A BACKUP LEADS BACK'
  left_stopped "an older image of $service after the switch"
  cluster "$(image_is "$service" 1)"; switch ''
  expect 0 "the image of this release again ($service)"
  run_is_complete "the image of this release again ($service)"
done
reset_cluster; image_is workflow-recipes older >"$STATE/before-floor"; switch
expect 1 'an older image right after the switch' 'cannot work with unified accounts'
left_stopped 'an older image right after the switch'
: >"$STATE/no-crane"; cluster "$(image_is workflow-recipes 2)"; switch ''
expect 1 'an image that nobody can ask' 'nobody knows whether these images can work' 'crane config'
left_stopped 'an image that nobody can ask'
INPUT='' run --command start
expect 1 'start after the switch' 'the switch is made, and activate finishes it'
left_stopped 'start after the switch'
rm "$STATE/no-crane"; switch ''
expect 0 'a newer image that can do it'
run_is_complete 'a newer image that can do it'
pass 'no image without the capability starts after the switch'

# ---- Ctrl-C ----

# The terminal sends it to every process. Between the switch and the floor it has no effect.
switch_calls="$(reset_cluster; switch >/dev/null; line_of 'evidence -$')"
for call in "$switch_calls" "$((switch_calls + 1))" "$((switch_calls + 2))"; do
  for kind in 'signal INT' 'signal-after INT' 'signal QUIT' 'signal-after QUIT'; do
    reset_cluster; fault "${kind% *}" "$call" "${kind#* }"; switch
    [ -e "$STATE/struck" ] || fail "call $call never came"
    expect 0 "a key between the switch and the release floor ($kind, call $call)"
    run_is_complete "a key between the switch and the release floor ($kind, call $call)"
  done
done
pass 'Ctrl-C does not come between the switch and the release floor'
# Ctrl-\ ends the run in the ordinary way before that, and the pod goes.
reset_cluster; fault signal 'scale deployment/gfsc-reader --replicas=0' QUIT; switch
expect 131 'Ctrl-\ with stopped services' 'What is true now: This run has switched nothing. Services are stopped'
after_an_end 'Ctrl-\ with stopped services'

calls="$(reset_cluster; switch >/dev/null; wc -l <"$STATE/calls.log" | tr -d ' ')"
[ "$calls" -gt 60 ] || fail "a switch has only $calls calls"
# One end in every part of the run. With EVERY_CALL=1 it ends at each call, in each way.
if [ "${EVERY_CALL:-}" = 1 ]; then
  cases="$(for call in $(seq "$calls"); do for kind in signal signal-after fail fail-after; do echo "$kind:$call"; done; done)"
else
  cases="fail:9 signal-after:15 fail-after:36 signal:40 signal-after:42 fail:46 fail-after:49 signal:54 fail-after:$((switch_calls)) signal:61 fail-after:66 signal-after:70 fail:71 fail:72"
fi
for one in $cases; do
  reset_cluster; fault "${one%%:*}" "${one#*:}"; switch
  [ -e "$STATE/struck" ] || fail "call ${one#*:} never came"
  after_an_end "an end at call ${one#*:} ($(cut -c1-120 "$STATE/struck"), ${one%%:*})"
done
pass 'after an end at any place the same command goes on and ends well'

# ---- a result that nobody sees ----

for output in closed closed-directly; do
  reset_cluster; OUTPUT="$output" switch
  expect 2 "a switch with $output" 'the standard output is closed' 'Nothing was done'
  [ ! -s "$STATE/calls.log" ] || fail "a switch with $output reached the cluster"
done
reset_cluster; OUTPUT=closed-notes switch
[ "$RC" != 0 ] || fail 'a switch without its notes ends well'
serves_as_before 'a switch without its notes'
never_called 'a switch without its notes' 'scale'
# The switch is made, and the receipt was not shown. The next run shows it again.
for output in unread ignored; do
  reset_cluster; OUTPUT="$output" switch "$ANSWERS" --dry-run
  expect 1 "a rehearsal that is $output" 'did not take the result' 'Nothing is against the switch'
  OUTPUT="$output" switch
  expect 1 "a switch that is $output" 'did not take the result' 'The installation has unified accounts. Only a backup leads back' \
    "Deployment: $(cluster 'print c["db"]["id"]')$" 'Receipt: receipt-1$' 'The same command can run again'
  run_is_complete "a switch that is $output"
  OUTPUT="$output" switch
  expect 1 "a second run that is $output" 'The switch was made before' 'Receipt: receipt-1$'
  switch
  expect 0 "the run after one that is $output" '^Receipt: receipt-1$'
  run_is_complete "the run after one that is $output"
done
pass 'a result that nobody sees is no success, and a closed output begins nothing'

# The program that shows the output ends. Without the clean-up the pod would stay, with
# the login of the owner. The function `run` looks for it. The signal ends the run with 141.
# Where it is ignored, as under some CI runners and service managers, the next line cannot
# be printed, and that is an ordinary error. Both end at the same place.
for output in until:141 ignored-until:1; do
  code="${output#*:}" output="${output%:*}"
  for step in 2 4 6 7 9; do
    reset_cluster; OUTPUT="$output:Step $step of" switch
    what="a reader that ends at step $step ($output)"
    expect "$code" "$what" "Step $step of"
    case "$step" in
      2 | 4) serves_as_before "$what" ;;
      6) nothing_switched "$what"; left_stopped "$what" ;;
      7)
        [ "$(database)" = canonical ] || fail "$what: nothing is switched"
        [ "$(floor_data)" = "canonical $(cluster 'print c["db"]["id"]') receipt-1" ] || fail "$what: the switch is made, and the release floor does not say it"
        left_stopped "$what"
        ;;
      9) run_is_complete "$what" ;;
    esac
    after_an_end "$what"
  done
done
# As with `2>&1 | tee log`: the person at the terminal still reads what is true.
printf '%s' "$ANSWERS" >"$TMP/answers"
for quiet in '' "trap '' PIPE"; do
  what="a reader that ends in a terminal${quiet:+, with the signal ignored}"
  reset_cluster
  printf '%s\n"$@" <"%s" 2>&1 | sed "/Step 6 of/q"\necho "It ended with ${PIPESTATUS[0]}."\n' "$quiet" "$TMP/answers" >"$TMP/line.sh"
  ruby "$TMP/terminal.rb" '' "$BASH" "$TMP/line.sh" "$BASH" "$SCRIPT" --context fixture-context "${SWITCH[@]}" >"$TMP/stdout" || true
  : >"$TMP/stderr"
  RC="$(sed -n 's/^It ended with \([0-9]*\)\..*/\1/p' "$TMP/stdout")"
  expect "$([ -n "$quiet" ] && echo 1 || echo 141)" "$what" 'What is true now: This run has switched nothing. Services are stopped' \
    'What to do next: Run the same command again'
  [ -z "$(cluster 'print c["owner"]')" ] || fail "$what: the pod stays"
  nothing_switched "$what"; left_stopped "$what"
  after_an_end "$what"
done
pass 'when nobody reads the output any more the run ends, and the next one goes on'

# ---- start ----

reset_cluster; fault signal-after 'scale deployment/gfsc-reader --replicas=0'; switch
expect 130 'Ctrl-C with stopped services' 'What is true now: This run has switched nothing. Services are stopped' '--command start'
left_stopped 'Ctrl-C with stopped services'
reset_cluster; fault signal-after 'scale deployment/gfsc-reader --replicas=0'
FIXTURE_CONTEXT='my cluster' switch $'yes\nyes\n'"$WORD"$'\nmy cluster\n'
expect 130 'a context with a space' '--context my\\ cluster --command start' 'backup-control-postgres.sh --context my\\ cluster '
reset_cluster; fault signal-after 'scale deployment/gfsc-reader --replicas=0'; switch
INPUT='' run --command status
expect 0 'status with stopped services' 'A run was interrupted before all services were stopped' 'To give it up'
switch "$ANSWERS" --dry-run
expect 1 'a rehearsal with stopped services' 'its services are still stopped'
left_stopped 'a rehearsal with stopped services'
INPUT='' run --command start
expect 0 'start' 'are started again as they were' 'open the ways in'
not_said 'start after a short time' 'more than 50 minutes'
serves_as_before 'start'
INPUT='' run --command start
expect 1 'start without a note' 'there is no note about stopped services' 'nothing was started'
never_called 'start without a note' 'scale'
reset_cluster; note_since 51
INPUT='' run --command start
expect 0 'start after a long time' 'more than 50 minutes' 'delete pod -l clerum.io/component=workflow-mcp-host'
serves_as_before 'start after a long time'
reset_cluster; note_since 51; switch
expect 0 'activate after a long time' 'more than 50 minutes'
run_is_complete 'activate after a long time'
# Somebody finishes a restore first.
reset_cluster; note_since 1; cluster 'c["maps"]["control-api-owner-command-state"]["data"]["command"] = "restore"'; switch
expect 1 'a switch in the middle of a restore' 'stopped for a restore, and that is not finished' '--command start'
never_called 'a switch in the middle of a restore' 'scale|create|exec'
reset_cluster; note_since 1; cluster 'c["maps"]["control-api-owner-command-state"]["data"]["services"] = "control-api"'; switch
expect 1 'a damaged note' 'is damaged' 'Until then nothing is started or stopped'
never_called 'a damaged note' 'scale|create|exec'
pass 'start leads back to the old accounts, and a note of something else is respected'

# ---- the reasons ----

codes="$(sed -n '/^export type ActivationReason/,/^export type AuthorityRecordState/p' \
  "$ROOT/control-api/src/services/identity/activationChecks.ts" | grep -o "code: '[A-Za-z_]*'" | cut -d"'" -f2 | sort -u)"
[ "$(wc -l <<<"$codes")" -gt 20 ] || fail 'the reasons of the switch were not found'
for code in $codes; do
  text="$("$BASH" -c 'source "$1/control-api-owner-switch.sh"; switch_reason "$2"' _ "$SCRIPTS/lib" "$code")"
  [[ "$text" != *'does not know this reason'* ]] || fail "nothing is said about the reason $code"
  grep -q "^| \`$code\` " "$ROOT/docs/deploy/unified-accounts.md" || fail "the guide says nothing about the reason $code"
done
pass 'every reason of the switch says what to do, and the guide has it too'

pass 'control-api owner switch'
