#!/usr/bin/env ruby
# The kubectl of the tests of run-control-api-owner-command.sh: a small cluster in one
# JSON file, with the commands of control-api that run in the pod of the owner. Whatever
# it does not know is written to $STATE/unexpected, and the test fails.
require "fileutils"
require "json"
require "time"

STATE = ENV.fetch("STATE")
FILE = "#{STATE}/cluster.json"
CALL = ARGV.dup
APPS = { "gfsc-writer" => "gfs-controller", "gfsc-reader" => "gfs-controller" }.freeze
OWNER = "control-api-owner-command"
# What else runs in the namespace of an installation, as deploy/base has it.
OTHERS = %w[control-postgres control-ui host-context-controller-api-gateway control-api-rpc-gateway].freeze

def unexpected(why)
  File.write("#{STATE}/unexpected", "#{why}: #{CALL.join(" ")}\n", mode: "a")
  warn "unexpected call: #{CALL.join(" ")}"
  exit 99
end

def lost
  warn "Unable to connect to the server"
  exit 1
end

# ---- the call ----

unexpected("another context") unless ARGV.shift == "--context=#{ENV.fetch("FIXTURE_CONTEXT", "fixture-context")}"
namespace = nil
args = []
until ARGV.empty?
  one = ARGV.shift
  case one
  when "--" then args.push(one, *ARGV.slice!(0..))
  when "-n" then namespace = ARGV.shift
  when /\A--namespace=(.+)/ then namespace = $1
  when "--all-namespaces", "-A" then namespace = :all
  when /\A(--field-selector)=(.+)/ then args.push($1, $2)
  else args << one
  end
end
option = ->(name) { (at = args.index(name)) && args[at + 1] }

number = File.open("#{STATE}/count", File::RDWR | File::CREAT) do |file|
  file.flock(File::LOCK_EX)
  count = file.read.to_i + 1
  file.rewind
  file.write(count)
  count
end
shown = CALL.map { |one| one.include?("\n") ? "<program>" : one }.join(" ")
File.write("#{STATE}/calls.log", "#{number} #{shown}\n", mode: "a")

# The real program can listen for Ctrl-C itself, also when it was ignored at its start.
%w[INT QUIT].each { |name| trap(name, "DEFAULT") }

# One fault for a run: at the call with this number, or at the first one with this text.
fault = File.exist?("#{STATE}/fault") ? JSON.parse(File.read("#{STATE}/fault")) : {}
struck = fault["at"] == number || (fault["text"] && shown.include?(fault["text"]))
if struck && !fault["always"]
  File.delete("#{STATE}/fault")
  File.write("#{STATE}/struck", "#{shown}\n")
end
interrupt = -> { Process.kill(fault["with"] || "INT", -File.read("#{STATE}/group").to_i) }
if struck
  lost if fault["kind"] == "fail"
  if fault["kind"] == "signal"
    # As a terminal does it: this program goes on only if the signal does not reach it.
    interrupt.call
    sleep 0.2
  end
end
at_exit do
  $stdout.flush
  interrupt.call if struck && fault["kind"] == "signal-after"
  exit! 1 if struck && fault["kind"] == "fail-after"
end

# ---- the cluster ----

$cluster = JSON.parse(File.read(FILE))
def save
  File.write("#{FILE}.#{$$}", JSON.generate($cluster))
  File.rename("#{FILE}.#{$$}", FILE)
end
maps = $cluster["maps"]
deployments = $cluster["deployments"]
db = $cluster["db"]
answer = ->(value) { puts(value.is_a?(String) ? value : JSON.generate(value)) }

# The pods of a service, also those that are still ending: for as many looks as "linger" says.
pods_of = lambda do |key|
  place, name = key.split("/")
  one = deployments[key]
  ending = one["ending"].to_i
  (1..[one["replicas"], ending].max).map do |count|
    { "metadata" => { "namespace" => place, "name" => "#{name}-#{count}", "labels" => { "app" => APPS[name] || name } },
      "status" => { "phase" => "Running" } }
  end
end
# As the API server lists them: every pod that is there, with the labels that it really
# has. The pod of the owner has the one of control-api, for the network rules.
all_pods = lambda do
  others = OTHERS.map do |name|
    { "metadata" => { "namespace" => "control-plane", "name" => "#{name}-1", "labels" => { "app" => name } }, "status" => { "phase" => "Running" } }
  end
  others + deployments.keys.flat_map(&pods_of) + $cluster["pods"] + [$cluster["owner"]].compact
end
# Those that -l and --field-selector ask for.
chosen = lambda do |items|
  phase = option.call("--field-selector")
  unexpected("another field") unless phase.nil? || phase.start_with?("status.phase=")
  items.select do |item|
    labels = item["metadata"]["labels"] || {}
    option.call("-l").to_s.split(",").all? { |one|
      key, value = one.delete_prefix("!").split("=", 2)
      one.start_with?("!") ? !labels.key?(key) : value ? labels[key] == value : labels.key?(key)
    } && (phase.nil? || item.dig("status", "phase") == phase.split("=")[1])
  end
end
pods_here = -> { chosen.call(all_pods.call.select { |pod| namespace == :all || pod["metadata"]["namespace"] == namespace }) }
changed = ->(map) { map["metadata"]["resourceVersion"] = (map["metadata"]["resourceVersion"].to_i + 1).to_s }

# What a program in the pod of the owner answers. The rules are those of control-api as
# far as the script depends on them.
def finish(code, value = nil)
  puts JSON.generate(value) if value
  $stdout.flush
  exit code
end

def forced(name)
  file = "#{STATE}/#{name}"
  return unless File.exist?(file)
  code, text = File.read(file).split("\n", 2)
  File.delete(file)
  $stdout.write(text)
  $stdout.flush
  exit code.to_i
end

# What another program does to the cluster at this moment: Ruby that changes `c`.
somebody_else = lambda do |moment|
  file = "#{STATE}/#{moment}"
  next unless File.exist?(file)
  c = $cluster
  eval(File.read(file))
  File.delete(file)
  save
end

run_program = lambda do |program, arguments|
  value = ->(name) { (at = arguments.index(name)) && arguments[at + 1] }
  # Those of another installation use another database.
  serving = deployments.keys.select { |key| pods_of.call(key).any? && !deployments[key]["other"] }
  # The library of the services closes a connection that nobody uses, so a service can run
  # and have none. The database does not know that one, and only the script can stop it.
  connected = serving.reject { |key| deployments[key]["idle"] }
  id = value.call("--deployment")
  legacy = db["mode"] == "legacy"
  $stdin.read.then { |text| File.write("#{STATE}/stdin", text) } unless arguments.include?("--status")
  case program
  when "dist/activateUnifiedIdentity.js"
    if arguments.include?("--status")
      forced("status-later") if File.exist?("#{STATE}/switched")
      right = legacy || db["id"] == id
      state = { "mode" => db["mode"], "setupState" => db["setup"], "deploymentId" => db["id"], "receiptId" => db["receipt"],
        "unexpected" => [], "administrators" => [] }
      finish(5, { "status" => "inconsistent", "missing" => ["deployment_id"] }.merge(state)) unless right
      finish(0, { "status" => legacy ? "not_activated" : db["kind"], "missing" => [] }.merge(state))
    end
    dry = arguments.include?("--dry-run")
    evidence = JSON.parse(File.read("#{STATE}/stdin"))
    first = evidence["openChannelAgents"]["readAt"].start_with?("2000-")
    unexpected("a switch without evidence") if first && !dry
    forced(first ? "first-answer" : dry ? "trial-answer" : "switch-answer")
    forced("second-trial") if dry && connected.empty? && !first
    reasons = []
    reasons << { "code" => "evidence_stale", "fields" => ["openChannelAgents.readAt"] } if first
    reasons << { "code" => "registry_connected" } if $cluster["registry"]
    reasons << { "code" => "deployment_mismatch", "field" => "evidence" } unless evidence["deploymentId"] == id
    reasons << { "code" => "manifest_changed" } unless evidence["manifest"]["digest"] == $cluster["digest"]
    reasons << { "code" => "floor_says_canonical" } if maps.dig("control-api-release-floor", "data", "identityAuthority")
    addresses = $cluster["addresses"]
    reasons << { "code" => "addresses_not_reviewed", "digest" => addresses["digest"] } unless
      addresses["accounts"].empty? || evidence["reviewedAddresses"] == addresses["digest"]
    unless connected.empty?
      reasons << { "code" => "connections_open", "connections" => connected.map { |key|
        { "role" => "runtime", "applicationName" => key.split("/")[1], "connections" => 2 } } }
    end
    finish(3, { "outcome" => "refused", "reasons" => reasons, "addresses" => addresses, "trial" => "not_run", "deploymentId" => id }) if reasons.any?
    somebody_else.call("after-trial") if dry && connected.empty?
    finish(0, { "outcome" => "ready", "trial" => "passed", "deploymentId" => id, "addresses" => addresses }) if dry
    unexpected("a switch below #{serving.join(" ")}") if serving.any?
    File.write("#{STATE}/switched", "#{number}\n", mode: "a")
    db.merge!("mode" => "canonical", "kind" => "activated", "setup" => "initialized", "id" => id, "receipt" => "receipt-1")
    save
    # The database has it, and the answer is lost.
    exit File.read("#{STATE}/after-commit").to_i if File.exist?("#{STATE}/after-commit")
    finish(0, { "outcome" => "activated", "mode" => "canonical", "deploymentId" => id, "receiptId" => "receipt-1", "receipt" => {} })
  when "dist/prepareRestoredDatabase.js"
    check = arguments.include?("--check-reactivation")
    forced(check ? "check-answer" : "reopen-answer")
    reasons = []
    reasons << { "code" => "deployment_mismatch", "field" => "record" } if db["id"] && db["id"] != id
    reasons << { "code" => "connections_open", "connections" => [] } unless connected.empty?
    pending = db["setup"] == "setup_pending"
    reasons << { "code" => "unified_accounts", "receiptId" => db["receipt"] } if check && reasons.empty? && !legacy && !pending
    finish(3, { "requestedDeploymentId" => id, "outcome" => "refused", "reasons" => reasons }) if reasons.any?
    finish(0, { "outcome" => "ready", "state" => legacy ? "legacy" : "setup_pending", "deploymentId" => db["id"] }) if check
    unexpected("a restore below #{serving.join(" ")}") if serving.any?
    File.write("#{STATE}/reopened", "#{number}\n", mode: "a")
    was_open = db["open"].dup
    db["open"].transform_values! { 0 }
    save
    if File.exist?("#{STATE}/run-comes")
      $cluster["runs"] << { "metadata" => { "namespace" => File.read("#{STATE}/run-comes"), "name" => "late", "labels" => { "clerum.io/workflow-run-id" => "9" } } }
      save
    end
    warn '{"action":"database_restore"}'
    person = ->(name) { { "id" => "id-#{name}", "state" => "active" }.merge(arguments.include?("--list") ? { "name" => name, "email" => "#{name}@example.com" } : {}) }
    finish(0, { "requestedDeploymentId" => id, "outcome" => "reopened", "movedSchedules" => 1,
      "database" => { "mode" => db["mode"], "missing" => db["missing"].to_a, "unexpected" => [] },
      "ended" => { "invitations" => was_open["invitations"], "links" => 0 }, "administrators" => [person.("first")], "members" => [person.("second"), person.("third")] })
  else unexpected("another program")
  end
end

line = args.join(" ")
case line
# ---- the pod of the owner ----
when /\Aget pod #{OWNER} --ignore-not-found/
  $cluster["owner"] and print "#{$cluster["owner"]["status"]["phase"]} 2026-12-31T01:02:03Z"
when "create -f -", "replace -f -"
  object = JSON.parse($stdin.read)
  File.write("#{STATE}/sent.log", "#{JSON.generate(object)}\n", mode: "a")
  name = object["metadata"]["name"]
  if object["kind"] == "Pod"
    unexpected("two pods of the owner") if $cluster["owner"]
    $cluster["owner"] = object.slice("metadata").merge("status" => { "phase" => "Running" })
  else
    somebody_else.call("before-floor") if db["mode"] == "canonical" && name == "control-api-release-floor"
    unexpected("a map in another namespace") unless object["metadata"]["namespace"] == "control-plane"
    if args[0] == "create" && maps[name]
      warn "AlreadyExists"
      exit 1
    end
    if args[0] == "replace"
      maps[name] or (warn "NotFound"; exit 1)
      # A write over a change that the writer has not seen.
      object["metadata"]["resourceVersion"] == maps[name]["metadata"]["resourceVersion"] or
        (warn "Conflict: the object has been modified"; exit 1)
    end
    # The release floor cannot be written for some time after the switch.
    if db["mode"] == "canonical" && name == "control-api-release-floor" && File.exist?("#{STATE}/floor-fails")
      left = File.read("#{STATE}/floor-fails").to_i
      File.write("#{STATE}/floor-fails", left - 1)
      lost if left.positive?
    end
    changed.call(object)
    maps[name] = object
  end
  save
when "get secret control-api-postgres-owner --ignore-not-found -o name" then puts "secret/control-api-postgres-owner"
when "get pod #{OWNER} -o json" then answer.call({ "status" => { "phase" => "Pending" } })
when /\Await --for=condition=Ready .* pod\/#{OWNER}\z/ then nil
when /\Adelete pods -l clerum.io\/owner-command-run=\S+ --grace-period=1/
  if pods_here.call.include?($cluster["owner"])
    $cluster["owner"] = nil
    save
  end
when /\Aget pods -l \S+ -o name\z/ then pods_here.call.each { |pod| puts "pod/#{pod["metadata"]["name"]}" }
when /\Aexec -i #{OWNER} -c owner-command -- node (\S+)/
  unexpected("no pod of the owner") unless $cluster["owner"]
  run_program.call($1, args.drop(args.index($1) + 1))
when /\Aexec -i #{OWNER} -c owner-command -- sh -c /m
  unexpected("no pod of the owner") unless $cluster["owner"]
  # The shell of the pod is real, and what it calls is written down.
  FileUtils.mkdir_p("#{STATE}/pod-bin")
  File.write("#{STATE}/pod-bin/node", "#!/bin/sh\nprintf '%s\\n' \"$@\" >'#{STATE}/program'\ncat >'#{STATE}/input'\n")
  File.chmod(0o755, "#{STATE}/pod-bin/node")
  system({ "PATH" => "#{STATE}/pod-bin:/usr/bin:/bin" }, *args.drop(args.index("--") + 1)) or exit $?.exitstatus
  program, *arguments = File.read("#{STATE}/program").split("\n")
  $stdin.reopen("#{STATE}/input")
  run_program.call(program, arguments)
# ---- maps ----
when /\Aget configmap control-api-release-floor --ignore-not-found -o jsonpath=\{\.data\.(deploymentId|requiredCapabilities)\}\z/
  print maps.dig("control-api-release-floor", "data", $1).to_s
when /\Aget configmap (\S+) (--ignore-not-found -o json|-o json --ignore-not-found)\z/
  name = namespace == "control-plane-b" ? "#{namespace}/#{$1}" : $1
  if $cluster["forbidden"].to_a.include?(name)
    warn "Error from server (Forbidden): configmaps \"#{$1}\" is forbidden"
    exit 1
  end
  answer.call(maps[name]) if maps[name]
when /\Apatch configmap (\S+) --type=merge -p (.*)\z/
  name = $1
  maps[name]["data"].merge!(JSON.parse($2)["data"])
  changed.call(maps[name])
  save
  somebody_else.call("after-stop") if name == "control-api-owner-command-state"
when /\Adelete configmap (\S+) --ignore-not-found\z/
  maps.delete($1)
  save
# ---- services ----
when /\Aget deployment (\S+) --ignore-not-found -o jsonpath=\{\.spec\.replicas\}\z/
  one = deployments["#{namespace}/#{$1}"]
  print one["replicas"] if one
when 'get deployments -o jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}={.spec.replicas}{"\n"}{end}'
  unexpected("a search in one namespace") unless namespace == :all
  lost if $cluster["noSearch"]
  puts "control-plane/control-ui=1", "rpc-proxy/rpc-proxy=1", deployments.map { |key, one| "#{key}=#{one["replicas"]}" }
when /\Aget deployments --field-selector metadata\.name=(host-context-controller|workflow-recipes) -o json\z/
  name = $1
  # A file system can be of any installation, and a run only of ours.
  unexpected("a search in another place") unless namespace == (name == "workflow-recipes" ? "control-plane" : :all)
  lost if $cluster["noSearch"]
  answer.call({ "items" => deployments.select { |key, _| key.end_with?("/#{name}") && [:all, key.split("/")[0]].include?(namespace) }.map { |key, one|
    { "metadata" => { "namespace" => key.split("/")[0], "name" => name } }.merge(one["object"]) } })
when /\Aget deployment (\S+) -o json\z/
  one = deployments["#{namespace}/#{$1}"] or exit 1
  one["object"]["spec"]["replicas"] = one["replicas"]
  answer.call(one["object"])
when "get deployment rpc-proxy --ignore-not-found -o json"
  unexpected("another namespace") unless namespace == "rpc-proxy"
  answer.call($cluster["proxy"]) if $cluster["proxy"]
when "get deployment control-api --ignore-not-found -o json"
  answer.call(deployments["control-plane/control-api"]["object"])
when /\Ascale deployment\/(\S+) --replicas=(\d+)\z/
  one = deployments["#{namespace}/#{$1}"] or exit 1
  one["ending"] = one["linger"].to_i.positive? ? one["replicas"] : 0 if $2 == "0"
  one["replicas"] = $2.to_i
  save
  somebody_else.call("after-start") if $1 == "host-context-controller" && $2 != "0"
when /\Arollout status deployment\/(\S+)/
  somebody_else.call("after-rollout")
  if File.exist?("#{STATE}/never-ready")
    warn "error: timed out waiting for the condition"
    exit 1
  end
when /\Aget pods( -l \S+)? -o json\z/
  answer.call({ "items" => pods_here.call })
  deployments.each_value do |one|
    next unless one["ending"].to_i.positive?
    one["linger"] -= 1
    one["ending"] = 0 if one["linger"].zero?
  end
  save
when /\Aget pods -l \S+ (--field-selector \S+ )?-o jsonpath=\{range \.items\[\*\]\}\{\.metadata\.name\}\{" "\}\{end\}\z/
  print pods_here.call.map { |pod| "#{pod["metadata"]["name"]} " }.join unless File.exist?("#{STATE}/no-pods")
when /\Aexec (\S+) -c control-api -- node -e /m
  pod = all_pods.call.find { |one| one["metadata"].values_at("namespace", "name") == [namespace, $1] }
  unless pod && pod["status"]["phase"] == "Running"
    warn "error: cannot exec into a container in a completed pod"
    exit 1
  end
  # A new pod can see the floor of a minute ago.
  if $cluster["floorDelay"].to_i.positive?
    $cluster["floorDelay"] -= 1
    save
    exit 1
  end
  data = maps.dig("control-api-release-floor", "data") || {}
  puts "floor:#{data["deploymentId"]}:#{data["identityReceiptId"]}"
when "exec deployment/control-api -c control-api -- node dist/readOpenChannelAgentsCli.js"
  exit 1 if deployments["control-plane/control-api"]["replicas"].zero? || File.exist?("#{STATE}/no-channels")
  somebody_else.call("after-channels")
  answer.call({ "agents" => [{ "agentName" => "open-agent", "channelName" => "open-channel", "contextRef" => nil }],
    "readAt" => "2026-12-31T03:45:45.431Z" })
when "port-forward --address 127.0.0.1 service/control-ui :3000"
  exit 1 if File.exist?("#{STATE}/no-forward")
  $stdout.sync = true
  File.write("#{STATE}/forward", $$)
  trap("TERM") { File.delete("#{STATE}/forward"); exit! 143 }
  puts "Forwarding from 127.0.0.1:#{40_000 + 999} -> 3000"
  sleep
# ---- workflow runs ----
when "get workflowrecipes.clerum.io -l clerum.io/workflow-run-id -o json"
  answer.call({ "items" => chosen.call($cluster["runs"].select { |run| [:all, run["metadata"]["namespace"]].include?(namespace) }) })
when /\Adelete workflowrecipes.clerum.io (\S+) --ignore-not-found --wait=false\z/
  $cluster["runs"].each do |run|
    # Only workflow-recipes takes the finalizer away, and it is stopped.
    run["metadata"]["deletionTimestamp"] = "2026-12-31T01:02:03Z" if run["metadata"].values_at("namespace", "name") == [namespace, $1]
  end
  save
when /\Adelete pods -l clerum.io\/recipe=(\S+),clerum.io\/managed-by=wrc --timeout=120s\z/
  # workflow-recipes makes the pods of a run next to it.
  unexpected("pods in another namespace") unless $cluster["runs"].any? { |run| run["metadata"].values_at("namespace", "name") == [namespace, $1] }
# ---- ways in ----
when "get services -o json" then answer.call({ "items" => $cluster["services"] })
when "get ingresses.networking.k8s.io -o json", "get httproutes.gateway.networking.k8s.io -o json"
  answer.call({ "items" => [] })
else unexpected("a call that nobody knows")
end
