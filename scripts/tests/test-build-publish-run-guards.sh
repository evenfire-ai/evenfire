#!/usr/bin/env bash
# Pins the guards that keep Build & Publish (build-publish.yml) from stalling dev's builds or
# moving :latest and the dev pins back:
#   1. Every job sets timeout-minutes. Runs wait for each other (one per branch), so one hung job
#      under GitHub's 6-hour default would hold every later dev build. notify-failure is the one
#      exception: a job that calls a reusable workflow cannot set the key, and
#      test-notify-push-failure.sh pins the 5-minute limit of the job it calls.
#   2. The workflow-level concurrency block runs one run per workflow and ref and never cancels
#      a run in progress, so two runs cannot finish out of order.
#   3. "Resolve build mode" starts with the superseded-run check
#      (scripts/ci/check-superseded-publish.mjs): a run whose commit a newer green push run on dev
#      already published builds nothing when this step finds it, and a check that cannot decide
#      warns and goes on.
#      The step body is also run against stub node and gh commands.
#   4. notify-infra needs detect and is skipped when detect found the run superseded. It cannot
#      rely on finding no built-image marker: download-artifact lists every attempt of the run,
#      so a re-run of all jobs still finds the markers an earlier attempt uploaded.
#   5. merge and notify-infra run the check again before they publish. "Re-run failed jobs" and
#      a single-job re-run do not run detect again unless it is the job re-run (they reuse its
#      first outputs), but merge and
#      notify-infra run in every re-run. A superseded merge pushes sha-<7> without :latest, and
#      notify-infra skips the dispatch. Both step bodies are run against a stub node command.
#   6. Those superseded outputs gate the publishing steps. Resolve build mode's outputs for a
#      superseded run make merge's "Select this image" pick build=false, which skips "Create the
#      manifest list". That step's body, run against a stub docker command, pushes :latest only
#      when the check did not answer superseded. It is the only step that runs imagetools, and
#      the gated dispatch step is the only one that calls the dispatches API.
#   7. notify-failure needs every other job and calls notify-push-failure.yml, which posts one
#      Telegram message, only for a push run on dev or main with a failed or cancelled job (a job
#      that reached its timeout reports cancelled). It never runs on workflow_dispatch, gets a
#      read-only token and the two Telegram secrets by name, and every key and value is pinned.
#   8. The required Repo hygiene job runs this test and the check's unit tests, so a red pin
#      blocks the merge.
#
# Usage: test-build-publish-run-guards.sh [build-publish.yml ci-public.yml check-superseded-publish.mjs]
# With paths it checks only those files. Without them it checks the repository's files, then
# applies mutations to copies and requires the check to fail on each one.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WORK="$(mktemp -d)"
# "Create the manifest list" reads its per-arch digests from /tmp/digests by image name. The
# behaviour check uses an image name of its own there and removes its two files on exit.
DIGESTS=/tmp/digests
TAG_IMAGE="run-guards-test-$$-${RANDOM}"
DIGESTS_CREATED=0
cleanup() {
  rm -f "$DIGESTS/$TAG_IMAGE-amd64" "$DIGESTS/$TAG_IMAGE-arm64"
  # rmdir fails when something else has put a file there since; that directory stays.
  if [ "$DIGESTS_CREATED" -eq 1 ]; then rmdir "$DIGESTS" 2>/dev/null || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

if [ "$#" -ne 0 ] && [ "$#" -ne 3 ]; then
  echo "usage: $0 [build-publish.yml ci-public.yml check-superseded-publish.mjs]" >&2
  exit 2
fi
WORKFLOW="${1:-$REPO_ROOT/.github/workflows/build-publish.yml}"
CI_PUBLIC="${2:-$REPO_ROOT/.github/workflows/ci-public.yml}"
SCRIPT="${3:-$REPO_ROOT/scripts/ci/check-superseded-publish.mjs}"
for f in "$WORKFLOW" "$CI_PUBLIC" "$SCRIPT"; do
  [ -f "$f" ] || { echo "FAIL - file not found: $f" >&2; exit 1; }
done

# The static check. Prints `ok   - <group>` per passing group and `FAIL - <group>: <message>`
# per violation.
cat >"$WORK/check.rb" <<'RUBY'
require "yaml"

TIMEOUTS = { "detect" => 10, "build-push" => 45, "merge" => 15, "notify-infra" => 10 }.freeze
MAX_TIMEOUT = 60
GROUP = "${{ github.workflow }}-${{ github.ref }}".freeze
GUARD = [
  'verdict="$(node scripts/ci/check-superseded-publish.mjs --repo "$REPO" --ref "$GITHUB_REF" --sha "$GITHUB_SHA")" || verdict="error"',
  'case "$verdict" in',
  'superseded)',
  'echo "force_all=false" >> "$GITHUB_OUTPUT"',
  'echo "superseded=true" >> "$GITHUB_OUTPUT"',
  'exit 0',
  ';;',
  'publish) ;;',
  '*) echo "::warning::The superseded-run check did not answer; going on as if this run were not superseded." ;;',
  'esac'
].freeze
FILTER_IF = "steps.base.outputs.force_all != 'true' && steps.base.outputs.superseded != 'true'".freeze
SUPERSEDED_OUTPUT = "${{ steps.base.outputs.superseded }}".freeze
NOTIFY_NEEDS = %w[detect merge].freeze
NOTIFY_IF = "${{ !inputs.hotfix_images && (github.event_name != 'workflow_dispatch' || inputs.build_all) " \
  "&& needs.detect.outputs.superseded != 'true' }}".freeze
SCRIPT_REF = "export const CHECKED_REF = 'refs/heads/dev'".freeze
SELECT_GATE = "${{ steps.select.outputs.build == 'true' }}".freeze
CHECKOUT_STEP = "Check out the superseded-run check".freeze
CHECKOUT_WITH = {
  "sparse-checkout" => "scripts/ci/check-superseded-publish.mjs",
  "sparse-checkout-cone-mode" => false,
  "persist-credentials" => false
}.freeze
RECHECK_STEP = "Check for a newer published run".freeze
RECHECK_ENV = { "GH_TOKEN" => "${{ github.token }}", "REPO" => "${{ github.repository }}" }.freeze
RECHECK_BODY = [
  "set -euo pipefail",
  'verdict="$(node scripts/ci/check-superseded-publish.mjs --repo "$REPO" --ref "$GITHUB_REF" --sha "$GITHUB_SHA")" || verdict="error"',
  'case "$verdict" in',
  'superseded) echo "superseded=true" >> "$GITHUB_OUTPUT" ;;',
  'publish) echo "superseded=false" >> "$GITHUB_OUTPUT" ;;',
  '*)',
  'echo "::warning::The superseded-run check did not answer; going on as if this run were not superseded."',
  'echo "superseded=false" >> "$GITHUB_OUTPUT"',
  ';;',
  'esac'
].freeze
# job => [permissions, the if of the checkout and check steps, the step that publishes]
RECHECK_JOBS = {
  "merge" => [{ "contents" => "read", "packages" => "write", "actions" => "read" }, SELECT_GATE, "Create the manifest list"],
  "notify-infra" => [{ "contents" => "read", "actions" => "read" }, nil, "Fire repository_dispatch to the infra repo"]
}.freeze
TAG_SUPERSEDED_ENV = "${{ steps.newer.outputs.superseded }}".freeze
LATEST_IF = 'if [ -z "$HOTFIX_IMAGES" ] && [ "$SUPERSEDED" != "true" ]; then'.freeze
LATEST_TAG = 'tags+=(-t "$IMG:latest")'.freeze
DISPATCH_IF = "${{ steps.newer.outputs.superseded != 'true' && env.DISPATCH_REPO != '' && env.DISPATCH_TOKEN != '' }}".freeze
TAG_STEP = "Create the manifest list".freeze
# [pattern, the one job/step whose run commands may match it]
PUBLISHERS = [
  [/imagetools/, "merge/#{TAG_STEP}"],
  [%r{/dispatches}, "notify-infra/Fire repository_dispatch to the infra repo"]
].freeze
CI_RUNS = [
  "node scripts/tests/run-node-test-files.mjs scripts/ci/check-superseded-publish.test.mjs",
  "bash scripts/tests/test-build-publish-run-guards.sh"
].freeze
# The last job: one Telegram message for a push run on dev or main with a failed or cancelled job.
# always() keeps GitHub from adding success(); a job that reached its timeout-minutes reports
# cancelled, so failure() alone would miss it. Its needs are every other job, computed below.
# The side workflows' notify-failure jobs (test-ci-side-workflows.sh) are the same call.
NOTIFY_FAILURE = "notify-failure".freeze
NOTIFY_FAILURE_JOB = {
  "name" => "Notify push failure",
  "if" => "${{ always() && github.event_name == 'push' && (github.ref == 'refs/heads/dev' || github.ref == 'refs/heads/main') " \
    "&& (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}",
  "permissions" => { "actions" => "read" },
  "uses" => "./.github/workflows/notify-push-failure.yml",
  "secrets" => {
    "TELEGRAM_DEPLOY_BOT_TOKEN" => "${{ secrets.TELEGRAM_DEPLOY_BOT_TOKEN }}",
    "TELEGRAM_DEPLOY_CHAT_ID" => "${{ secrets.TELEGRAM_DEPLOY_CHAT_ID }}"
  }
}.freeze

$failed = false
def group(label)
  errors = []
  yield errors
  if errors.empty?
    puts "ok   - #{label}"
  else
    $failed = true
    errors.each { |e| puts "FAIL - #{label}: #{e}" }
  end
end

workflow_path, ci_path, script_path = ARGV
doc = YAML.load_file(workflow_path)
jobs = doc.fetch("jobs")

group("every job has a timeout") do |errors|
  jobs.each do |id, job|
    # It calls a reusable workflow, where GitHub allows no timeout-minutes; the group below pins
    # its keys, and test-notify-push-failure.sh the called job's limit.
    next if id == NOTIFY_FAILURE
    limit = job["timeout-minutes"]
    if limit.nil?
      errors << "job #{id} has no timeout-minutes"
      next
    end
    unless limit.is_a?(Integer) && limit.between?(1, MAX_TIMEOUT)
      errors << "job #{id} timeout-minutes is #{limit.inspect}, want an integer from 1 to #{MAX_TIMEOUT}"
    end
    if TIMEOUTS.key?(id) && limit != TIMEOUTS[id]
      errors << "job #{id} timeout-minutes is #{limit.inspect}, want #{TIMEOUTS[id]}"
    end
    # A job that may fail lets the run go on after its timeout as if it had passed.
    errors << "job #{id} has continue-on-error" if job.key?("continue-on-error")
  end
  (TIMEOUTS.keys - jobs.keys).each { |id| errors << "no job #{id}" }
end

group("one run per branch, never cancelled") do |errors|
  block = doc["concurrency"]
  if block.nil?
    errors << "no workflow-level concurrency block"
  elsif !block.is_a?(Hash)
    errors << "concurrency is #{block.inspect}, want a group and cancel-in-progress"
  else
    errors << "concurrency group is #{block["group"].inspect}, want #{GROUP.inspect}" unless block["group"] == GROUP
    unless block.key?("cancel-in-progress") && block["cancel-in-progress"] == false
      errors << "concurrency cancel-in-progress is #{block["cancel-in-progress"].inspect}, want false"
    end
    extra = block.keys - %w[group cancel-in-progress]
    errors << "concurrency has other keys: #{extra}" unless extra.empty?
  end
  jobs.each { |id, job| errors << "job #{id} sets its own concurrency" if job.key?("concurrency") }
end

group("Resolve build mode starts with the superseded-run check") do |errors|
  detect = jobs["detect"] || {}
  steps = detect.fetch("steps", [])
  perms = detect["permissions"] || {}
  # The check lists this workflow's runs; without actions: read every call fails and the check
  # only ever warns.
  errors << "detect permissions.actions is #{perms["actions"].inspect}, want \"read\"" unless perms["actions"] == "read"
  resolve = steps.select { |s| s["name"] == "Resolve build mode" }
  if resolve.length != 1
    errors << "want one detect step 'Resolve build mode', found #{resolve.length}"
  else
    step = resolve.first
    errors << "Resolve build mode id is #{step["id"].inspect}, want \"base\"" unless step["id"] == "base"
    errors << "Resolve build mode has an if: #{step["if"].inspect}" if step.key?("if")
    errors << "Resolve build mode has continue-on-error" if step.key?("continue-on-error")
    env = step["env"] || {}
    errors << "Resolve build mode env REPO is #{env["REPO"].inspect}" unless env["REPO"] == "${{ github.repository }}"
    errors << "Resolve build mode env GH_TOKEN is #{env["GH_TOKEN"].inspect}" unless env["GH_TOKEN"] == "${{ github.token }}"
    commands = step["run"].to_s.lines.map(&:strip).reject { |l| l.empty? || l.start_with?("#") }
    want = ["set -euo pipefail"] + GUARD
    unless commands.first(want.length) == want
      errors << "Resolve build mode does not start with set -euo pipefail and then the superseded-run check; " \
        "its first commands are #{commands.first(want.length).inspect}"
    end
  end
  filter = steps.select { |s| s["name"] == "Detect changed paths" }
  if filter.length != 1
    errors << "want one detect step 'Detect changed paths', found #{filter.length}"
  elsif filter.first["if"] != FILTER_IF
    errors << "Detect changed paths if is #{filter.first["if"].inspect}, want #{FILTER_IF.inspect}"
  end
  errors << "detect has continue-on-error" if detect.key?("continue-on-error")
  script = File.read(script_path)
  errors << "#{script_path} does not contain #{SCRIPT_REF.inspect}" unless script.lines.map(&:strip).include?(SCRIPT_REF)
end

group("notify-infra is skipped when detect found the run superseded") do |errors|
  outputs = (jobs["detect"] || {})["outputs"] || {}
  unless outputs["superseded"] == SUPERSEDED_OUTPUT
    errors << "detect outputs.superseded is #{outputs["superseded"].inspect}, want #{SUPERSEDED_OUTPUT.inspect}"
  end
  notify = jobs["notify-infra"] || {}
  errors << "notify-infra needs is #{notify["needs"].inspect}, want #{NOTIFY_NEEDS.inspect}" unless notify["needs"] == NOTIFY_NEEDS
  errors << "notify-infra if is #{notify["if"].inspect}, want #{NOTIFY_IF.inspect}" unless notify["if"] == NOTIFY_IF
end

group("merge and notify-infra check again before they publish") do |errors|
  RECHECK_JOBS.each do |id, (permissions, gate, publish_name)|
    job = jobs[id] || {}
    errors << "#{id} permissions are #{job["permissions"].inspect}, want #{permissions.inspect}" unless job["permissions"] == permissions
    steps = job.fetch("steps", [])
    index = lambda do |name|
      found = steps.each_index.select { |i| steps[i]["name"] == name }
      errors << "want one #{id} step #{name.inspect}, found #{found.length}" unless found.length == 1
      found.first
    end
    checkout_at = index.call(CHECKOUT_STEP)
    check_at = index.call(RECHECK_STEP)
    publish_at = index.call(publish_name)
    next unless checkout_at && check_at && publish_at
    unless checkout_at < check_at && check_at < publish_at
      errors << "#{id} must run #{CHECKOUT_STEP.inspect}, then #{RECHECK_STEP.inspect}, then #{publish_name.inspect}"
    end
    checkout = steps[checkout_at]
    errors << "#{id} #{CHECKOUT_STEP.inspect} uses #{checkout["uses"].inspect}" unless checkout["uses"].to_s.start_with?("actions/checkout@")
    errors << "#{id} #{CHECKOUT_STEP.inspect} with is #{checkout["with"].inspect}, want #{CHECKOUT_WITH.inspect}" unless checkout["with"] == CHECKOUT_WITH
    check = steps[check_at]
    errors << "#{id} #{RECHECK_STEP.inspect} id is #{check["id"].inspect}, want \"newer\"" unless check["id"] == "newer"
    errors << "#{id} #{RECHECK_STEP.inspect} env is #{check["env"].inspect}, want #{RECHECK_ENV.inspect}" unless check["env"] == RECHECK_ENV
    [checkout, check].each do |step|
      errors << "#{id} #{step["name"].inspect} if is #{step["if"].inspect}, want #{gate.inspect}" unless step["if"] == gate
      errors << "#{id} #{step["name"].inspect} has continue-on-error" if step.key?("continue-on-error")
    end
    commands = check["run"].to_s.lines.map(&:strip).reject { |l| l.empty? || l.start_with?("#") }
    errors << "#{id} #{RECHECK_STEP.inspect} runs #{commands.inspect}, want #{RECHECK_BODY.inspect}" unless commands == RECHECK_BODY
    publish = steps[publish_at]
    if id == "merge"
      env = publish["env"] || {}
      errors << "merge #{publish_name.inspect} SUPERSEDED env is #{env["SUPERSEDED"].inspect}, want #{TAG_SUPERSEDED_ENV.inspect}" unless env["SUPERSEDED"] == TAG_SUPERSEDED_ENV
      lines = publish["run"].to_s.lines.map(&:strip)
      at = lines.index(LATEST_IF)
      unless at && lines[at + 1] == LATEST_TAG && lines.count(LATEST_TAG) == 1
        errors << "merge #{publish_name.inspect} does not hold #{LATEST_TAG.inspect} only under #{LATEST_IF.inspect}"
      end
    elsif publish["if"] != DISPATCH_IF
      errors << "notify-infra dispatch if is #{publish["if"].inspect}, want #{DISPATCH_IF.inspect}"
    end
  end
end

group("only the gated steps run imagetools or call the dispatches API") do |errors|
  # A run detect finds superseded tags nothing because this step waits for "Select this image"
  # (the behaviour check runs select on detect's superseded outputs).
  tag = (jobs.dig("merge", "steps") || []).find { |s| s["name"] == TAG_STEP }
  unless tag && tag["if"] == SELECT_GATE
    errors << "merge #{TAG_STEP.inspect} if is #{tag && tag["if"].inspect}, want #{SELECT_GATE.inspect}"
  end
  # Another step that tags or dispatches would bypass both gates.
  PUBLISHERS.each do |pattern, want|
    holders = jobs.flat_map do |id, job|
      (job["steps"] || []).select do |s|
        s["run"].to_s.lines.map(&:strip).any? { |l| !l.start_with?("#") && l.match?(pattern) }
      end.map { |s| "#{id}/#{s["name"]}" }
    end
    errors << "the steps whose commands match #{pattern.inspect} are #{holders.inspect}, want [#{want.inspect}]" unless holders == [want]
  end
end

group("notify-failure reports a failed push run on dev or main") do |errors|
  notify = jobs[NOTIFY_FAILURE]
  unless notify.is_a?(Hash)
    errors << "no job #{NOTIFY_FAILURE}"
    next
  end
  others = (jobs.keys - [NOTIFY_FAILURE]).sort
  want_keys = (NOTIFY_FAILURE_JOB.keys + ["needs"]).sort
  keys = notify.keys.map(&:to_s).sort
  errors << "#{NOTIFY_FAILURE} has the keys #{keys}, want #{want_keys}" unless keys == want_keys
  needs = notify["needs"]
  unless needs.is_a?(Array) && needs.sort == others
    errors << "#{NOTIFY_FAILURE} needs is #{needs.inspect}, want every other job #{others.inspect}"
  end
  NOTIFY_FAILURE_JOB.each do |k, v|
    next unless notify.key?(k)
    errors << "#{NOTIFY_FAILURE} #{k} is #{notify[k].inspect}, want #{v.inspect}" unless notify[k] == v
  end
end

group("Repo hygiene runs this test and the check's unit tests") do |errors|
  ci_jobs = YAML.load_file(ci_path).fetch("jobs")
  hygiene = ci_jobs["repo-hygiene"] || {}
  CI_RUNS.each do |command|
    holders = ci_jobs.select { |_, job| job.fetch("steps", []).any? { |s| s["run"] == command } }.keys
    errors << "#{command.inspect} runs in #{holders}, want only [\"repo-hygiene\"]" unless holders == ["repo-hygiene"]
    mine = hygiene.fetch("steps", []).select { |s| s["run"] == command }
    errors << "repo-hygiene runs #{command.inspect} in #{mine.length} steps, want 1" unless mine.length == 1
    mine.each do |s|
      errors << "the repo-hygiene step #{s["name"].inspect} has the keys #{s.keys.sort}, want [\"name\", \"run\"]" unless s.keys.sort == %w[name run]
    end
  end
end

exit($failed ? 1 : 0)
RUBY

# The behaviour check: run the "Resolve build mode" body the way the runner does, with stub
# node and gh commands on PATH and only the env the body reads.
FAKE_SHA=0123456789abcdef0123456789abcdef01234567
mkdir -p "$WORK/stubs"
cat >"$WORK/stubs/node" <<'SH'
#!/bin/sh
printf 'node %s\n' "$*" >>"$STUB_LOG"
case "$STUB_NODE_MODE" in
  superseded) echo superseded ;;
  publish) echo publish ;;
  unknown) echo maybe ;;
  crash) echo 'TypeError: stub crash' >&2; exit 1 ;;
esac
SH
# An empty run list: a push with no green run before it builds everything.
cat >"$WORK/stubs/gh" <<'SH'
#!/bin/sh
printf 'gh %s\n' "$*" >>"$STUB_LOG"
SH
# One `call` line per run, then one `arg <value>` line per argument.
cat >"$WORK/stubs/docker" <<'SH'
#!/bin/sh
echo call >>"$STUB_LOG"
for arg in "$@"; do printf 'arg %s\n' "$arg" >>"$STUB_LOG"; done
SH
chmod +x "$WORK/stubs/node" "$WORK/stubs/gh" "$WORK/stubs/docker"

TAG_STEP_NAME="Create the manifest list"
# mkdir fails when the directory is already there; a write below fails on any other cause.
if mkdir "$DIGESTS" 2>/dev/null; then DIGESTS_CREATED=1; fi
printf 'sha256:%064d' 1 >"$DIGESTS/$TAG_IMAGE-amd64"
printf 'sha256:%064d' 2 >"$DIGESTS/$TAG_IMAGE-arm64"

extract_run() { # <build-publish.yml> <job> <step name> <out file>
  RUBYOPT=--disable=gems ruby -ryaml -e '
    steps = ((YAML.load_file(ARGV[0])["jobs"] || {})[ARGV[1]] || {})["steps"] || []
    step = steps.find { |s| s["name"] == ARGV[2] }
    abort("no #{ARGV[1]} #{ARGV[2]} run body") unless step && step["run"].is_a?(String)
    File.write(ARGV[3], step["run"])
  ' "$1" "$2" "$3" "$4" 2>"$WORK/extract.err"
}

run_resolve() { # <body file> <stub node mode> <event>; leaves out, outputs and stub.log in $WORK
  : >"$WORK/outputs"
  : >"$WORK/stub.log"
  env -i PATH="$WORK/stubs:/usr/bin:/bin" HOME="$WORK" \
    GITHUB_OUTPUT="$WORK/outputs" GITHUB_SHA="$FAKE_SHA" GITHUB_REF=refs/heads/dev \
    EVENT="$3" BUILD_ALL=false REPO=evenfire-ai/evenfire BRANCH=dev \
    STUB_NODE_MODE="$2" STUB_LOG="$WORK/stub.log" \
    bash --noprofile --norc -eo pipefail "$1" >"$WORK/out" 2>&1
}

check_behaviour() { # <build-publish.yml>
  local body="$WORK/resolve.sh" failed=0 rc want_argv
  if ! extract_run "$1" detect "Resolve build mode" "$body"; then
    echo "FAIL - behaviour: $(cat "$WORK/extract.err")"
    return 1
  fi
  bfail() { echo "FAIL - behaviour: $*"; failed=1; }

  # A push run, and a manual run (a re-run of an old build_all on dev): both must stop.
  local event
  want_argv="node scripts/ci/check-superseded-publish.mjs --repo evenfire-ai/evenfire --ref refs/heads/dev --sha $FAKE_SHA"
  for event in push workflow_dispatch; do
    rc=0; run_resolve "$body" superseded "$event" || rc=$?
    [ "$rc" -eq 0 ] || bfail "a superseded $event run must end the step green, it exited $rc: $(head -3 "$WORK/out")"
    [ "$(cat "$WORK/outputs")" = "$(printf 'force_all=false\nsuperseded=true')" ] ||
      bfail "a superseded $event run must write force_all=false and superseded=true only, wrote: $(tr '\n' ' ' <"$WORK/outputs")"
    ! grep -q '^gh ' "$WORK/stub.log" || bfail "a superseded $event run must stop before the base lookup, but it called gh"
    [ "$(head -1 "$WORK/stub.log")" = "$want_argv" ] ||
      bfail "the check must run first as '$want_argv', the first call was '$(head -1 "$WORK/stub.log")'"
  done

  rc=0; run_resolve "$body" publish push || rc=$?
  [ "$rc" -eq 0 ] || bfail "a publishing push run exited $rc: $(head -3 "$WORK/out")"
  grep -q '^gh run list' "$WORK/stub.log" || bfail "a publishing push run must go on to the base lookup"
  [ "$(cat "$WORK/outputs")" = "force_all=true" ] ||
    bfail "a publishing push run with no green run before it must write force_all=true, wrote: $(tr '\n' ' ' <"$WORK/outputs")"

  rc=0; run_resolve "$body" publish workflow_dispatch || rc=$?
  [ "$rc" -eq 0 ] || bfail "a publishing manual run exited $rc: $(head -3 "$WORK/out")"
  [ "$(cat "$WORK/outputs")" = "force_all=true" ] ||
    bfail "a publishing manual run must write force_all=true, wrote: $(tr '\n' ' ' <"$WORK/outputs")"
  ! grep -q '::warning::' "$WORK/out" || bfail "a publishing run printed a warning: $(grep '::warning::' "$WORK/out")"

  local mode label
  for mode in crash unknown; do
    case "$mode" in
      crash) label="a check that crashes" ;;
      *) label="a check with an unknown answer" ;;
    esac
    rc=0; run_resolve "$body" "$mode" workflow_dispatch || rc=$?
    [ "$rc" -eq 0 ] || bfail "$label must warn and publish, the step exited $rc: $(head -3 "$WORK/out")"
    grep -q '::warning::' "$WORK/out" || bfail "$label must print a ::warning::"
    [ "$(cat "$WORK/outputs")" = "force_all=true" ] ||
      bfail "$label must publish as before (force_all=true), wrote: $(tr '\n' ' ' <"$WORK/outputs")"
  done

  [ "$failed" -eq 0 ] && echo "ok   - behaviour: Resolve build mode stops a superseded run and fails open"
  return "$failed"
}

# merge and notify-infra: the check step writes superseded=true only on a `superseded` answer.
check_recheck_behaviour() { # <build-publish.yml>
  local failed=0 rc job mode want body want_argv
  want_argv="node scripts/ci/check-superseded-publish.mjs --repo evenfire-ai/evenfire --ref refs/heads/dev --sha $FAKE_SHA"
  rfail() { echo "FAIL - behaviour: $*"; failed=1; }
  for job in merge notify-infra; do
    body="$WORK/recheck-$job.sh"
    if ! extract_run "$1" "$job" "Check for a newer published run" "$body"; then
      rfail "$(cat "$WORK/extract.err")"
      continue
    fi
    for mode in superseded publish crash unknown; do
      case "$mode" in
        superseded) want=superseded=true ;;
        *) want=superseded=false ;;
      esac
      rc=0; run_resolve "$body" "$mode" push || rc=$?
      [ "$rc" -eq 0 ] || rfail "$job: a check answering $mode must end the step green, it exited $rc: $(head -3 "$WORK/out")"
      [ "$(cat "$WORK/outputs")" = "$want" ] ||
        rfail "$job: a check answering $mode must write $want only, wrote: $(tr '\n' ' ' <"$WORK/outputs")"
      [ "$(cat "$WORK/stub.log")" = "$want_argv" ] ||
        rfail "$job: the check must run once as '$want_argv', the calls were '$(tr '\n' ' ' <"$WORK/stub.log")'"
      case "$mode" in
        crash | unknown) grep -q '::warning::' "$WORK/out" || rfail "$job: a check answering $mode must print a ::warning::" ;;
        *) ! grep -q '::warning::' "$WORK/out" || rfail "$job: a check answering $mode printed a warning" ;;
      esac
    done
  done
  [ "$failed" -eq 0 ] && echo "ok   - behaviour: merge and notify-infra check again and fail open"
  return "$failed"
}

run_select() { # <body file> <FORCE_ALL> <CHANGED>; leaves out and outputs in $WORK
  : >"$WORK/outputs"
  env -i PATH="$WORK/stubs:/usr/bin:/bin" HOME="$WORK" GITHUB_OUTPUT="$WORK/outputs" \
    HOTFIX_IMAGES= IMAGE=control-api FORCE_ALL="$2" CHANGED="$3" \
    bash --noprofile --norc -eo pipefail "$1" >"$WORK/out" 2>&1
}

run_tag() { # <body file> <SUPERSEDED>; leaves out and stub.log in $WORK
  : >"$WORK/stub.log"
  env -i PATH="$WORK/stubs:/usr/bin:/bin" HOME="$WORK" GITHUB_SHA="$FAKE_SHA" \
    IMG_REF="ghcr.io/evenfire-ai/$TAG_IMAGE" SHORT_SHA=0123456 HOTFIX_IMAGES= SUPERSEDED="$2" \
    STUB_LOG="$WORK/stub.log" \
    bash --noprofile --norc -eo pipefail "$1" >"$WORK/out" 2>&1
}

# The superseded outputs gate what is published: detect's leave every merge leg unselected, and
# the merge check's keep :latest where it is.
check_publish_gates() { # <build-publish.yml>
  local failed=0 rc force_all build superseded want_tags got_tags calls
  local resolve="$WORK/gates-resolve.sh" select="$WORK/gates-select.sh" tag="$WORK/gates-tag.sh"
  gfail() { echo "FAIL - behaviour: $*"; failed=1; }
  if ! extract_run "$1" detect "Resolve build mode" "$resolve" ||
    ! extract_run "$1" merge "Select this image" "$select" ||
    ! extract_run "$1" merge "$TAG_STEP_NAME" "$tag"; then
    echo "FAIL - behaviour: $(cat "$WORK/extract.err")"
    return 1
  fi

  # Resolve build mode's force_all for a superseded run, with no changed paths (Detect changed
  # paths is skipped), must leave the leg unselected. The control: a publishing manual run's
  # force_all selects it, so select does read force_all.
  for superseded in true false; do
    rc=0
    if [ "$superseded" = true ]; then
      run_resolve "$resolve" superseded push || rc=$?
    else
      run_resolve "$resolve" publish workflow_dispatch || rc=$?
    fi
    if [ "$rc" -ne 0 ]; then
      gfail "Resolve build mode exited $rc: $(head -3 "$WORK/out")"
      continue
    fi
    force_all="$(sed -n 's/^force_all=//p' "$WORK/outputs")"
    rc=0; run_select "$select" "$force_all" "" || rc=$?
    build="$(sed -n 's/^build=//p' "$WORK/outputs")"
    if [ "$superseded" = true ]; then
      [ "$rc" -eq 0 ] && [ "$build" = false ] ||
        gfail "with a superseded run's outputs (force_all=$force_all, no changed paths), merge's Select this image must pick build=false, it exited $rc and wrote build=$build"
    else
      [ "$rc" -eq 0 ] && [ "$build" = true ] ||
        gfail "with a publishing manual run's outputs (force_all=$force_all), merge's Select this image must pick build=true, it exited $rc and wrote build=$build"
    fi
  done

  # The merge check's answer: true keeps :latest where it is; false, or no answer, tags it.
  for superseded in true false ""; do
    want_tags="-t ghcr.io/evenfire-ai/$TAG_IMAGE:sha-0123456"
    [ "$superseded" = true ] || want_tags="$want_tags -t ghcr.io/evenfire-ai/$TAG_IMAGE:latest"
    rc=0; run_tag "$tag" "$superseded" || rc=$?
    if [ "$rc" -ne 0 ]; then
      gfail "$TAG_STEP_NAME with SUPERSEDED='$superseded' exited $rc: $(head -3 "$WORK/out")"
      continue
    fi
    calls="$(awk '$0 == "call" { n++ } END { print n + 0 }' "$WORK/stub.log")"
    [ "$calls" -eq 1 ] || gfail "$TAG_STEP_NAME with SUPERSEDED='$superseded' must call docker once, it called it $calls times"
    # Every -t value, in order, as "-t <tag> -t <tag>".
    got_tags="$(awk 'substr($0, 1, 4) == "arg " { a = substr($0, 5); if (prev == "-t") { printf "%s-t %s", (n++ ? " " : ""), a }; prev = a }' "$WORK/stub.log")"
    [ "$got_tags" = "$want_tags" ] ||
      gfail "$TAG_STEP_NAME with SUPERSEDED='$superseded' must tag '$want_tags', it tagged '$got_tags'"
    if [ "$superseded" = true ] && grep -q ':latest$' "$WORK/stub.log"; then
      gfail "$TAG_STEP_NAME with SUPERSEDED=true must not name :latest in any argument: $(grep ':latest$' "$WORK/stub.log" | tr '\n' ' ')"
    fi
  done

  [ "$failed" -eq 0 ] && echo "ok   - behaviour: a superseded run selects no image, and a superseded merge keeps :latest"
  return "$failed"
}

run_check() { # <build-publish.yml> <ci-public.yml> <check-superseded-publish.mjs>
  local rc=0
  RUBYOPT=--disable=gems ruby -ryaml "$WORK/check.rb" "$1" "$2" "$3" || rc=1
  check_behaviour "$1" || rc=1
  check_recheck_behaviour "$1" || rc=1
  check_publish_gates "$1" || rc=1
  return "$rc"
}

if ! run_check "$WORKFLOW" "$CI_PUBLIC" "$SCRIPT"; then
  echo "FAIL - the files above break the Build & Publish run guards" >&2
  exit 1
fi

if [ "$#" -eq 3 ]; then
  echo "ok   - explicit paths: mutation cases skipped"
  exit 0
fi

# Mutations: each is applied to a copy of one file and the check must fail on it. A mutation
# whose old text is not in the named job is itself a failure, so the cases cannot silently stop
# applying when the files change.
cat >"$WORK/mutate.rb" <<'RUBY'
src, dst, job, old, new = ARGV
text = File.read(src)
# job "-" targets the whole file (workflow-level keys, or the script).
segment = job == "-" ? text : text[/^  #{Regexp.escape(job)}:\n.*?(?=^  \S|\z)/m]
abort("job #{job} not found") unless segment
abort("old text not found in #{job}: #{old.inspect}") unless segment.include?(old)
# Block forms: a String replacement would read the backslashes in shell text as back-references.
File.write(dst, text.sub(segment) { segment.sub(old) { new } })
RUBY

MUTATIONS_FAILED=0
mutation() { # <name> <expected violation substring> <workflow|ci|script> <job or -> <old> <new>
  local name="$1" want="$2" target="$3" job="$4" old="$5" new="$6" src out
  local wf="$WORKFLOW" ci="$CI_PUBLIC" sc="$SCRIPT"
  case "$target" in
    workflow) src="$WORKFLOW"; wf="$WORK/mutated-build-publish.yml" ;;
    ci) src="$CI_PUBLIC"; ci="$WORK/mutated-ci-public.yml" ;;
    script) src="$SCRIPT"; sc="$WORK/mutated-check-superseded-publish.mjs" ;;
    *) echo "FAIL - mutation '$name' names an unknown target $target" >&2; MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1)); return ;;
  esac
  local dst
  case "$target" in workflow) dst="$wf" ;; ci) dst="$ci" ;; script) dst="$sc" ;; esac
  if ! out="$(RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$src" "$dst" "$job" "$old" "$new" 2>&1)"; then
    echo "FAIL - mutation '$name' did not apply: $out" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
    return
  fi
  if run_check "$wf" "$ci" "$sc" >"$WORK/mutated.out" 2>&1; then
    echo "FAIL - mutation '$name' passed the check" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  elif ! grep -qF -- "$want" "$WORK/mutated.out"; then
    echo "FAIL - mutation '$name' was rejected for another reason, want '$want': $(grep '^FAIL' "$WORK/mutated.out" | head -3)" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  else
    echo "ok   - mutation '$name' is rejected with '$want'"
  fi
}

# 1. Job timeouts.
mutation 'detect without a timeout' 'job detect has no timeout-minutes' workflow detect $'    timeout-minutes: 10\n' ''
mutation 'build-push without a timeout' 'job build-push has no timeout-minutes' workflow build-push $'    timeout-minutes: 45\n' ''
mutation 'merge back at the 6-hour default' 'job merge timeout-minutes is 360, want an integer from 1 to 60' workflow merge 'timeout-minutes: 15' 'timeout-minutes: 360'
mutation 'notify-infra without a timeout' 'job notify-infra has no timeout-minutes' workflow notify-infra $'    timeout-minutes: 10\n' ''
mutation 'build-push timeout raised' 'job build-push timeout-minutes is 60, want 45' workflow build-push 'timeout-minutes: 45' 'timeout-minutes: 60'
mutation 'a new job without a timeout' 'job extra has no timeout-minutes' workflow notify-infra $'          echo "dispatched images-published for: $IMAGES"\n' $'          echo "dispatched images-published for: $IMAGES"\n\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
mutation 'a timed-out job may fail' 'job merge has continue-on-error' workflow merge $'    timeout-minutes: 15\n' $'    timeout-minutes: 15\n    continue-on-error: true\n'

# 2. One run per branch.
mutation 'concurrency cancels in progress' 'concurrency cancel-in-progress is true, want false' workflow - $'  cancel-in-progress: false\n' $'  cancel-in-progress: true\n'
mutation 'concurrency without cancel-in-progress' 'concurrency cancel-in-progress is nil, want false' workflow - $'  cancel-in-progress: false\n' ''
# shellcheck disable=SC2016 # literal ${{ }} and shell text from the workflow.
mutation 'concurrency group per run' 'concurrency group is "${{ github.workflow }}-${{ github.run_id }}"' workflow - $'  group: ${{ github.workflow }}-${{ github.ref }}\n' $'  group: ${{ github.workflow }}-${{ github.run_id }}\n'
# shellcheck disable=SC2016 # literal ${{ }} and shell text from the workflow.
mutation 'concurrency group without the ref' 'concurrency group is "${{ github.workflow }}"' workflow - $'  group: ${{ github.workflow }}-${{ github.ref }}\n' $'  group: ${{ github.workflow }}\n'
mutation 'concurrency block removed' 'no workflow-level concurrency block' workflow - $'concurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: false\n' ''
mutation 'a job-level concurrency' 'job merge sets its own concurrency' workflow merge $'    timeout-minutes: 15\n' $'    timeout-minutes: 15\n    concurrency:\n      group: merge\n      cancel-in-progress: true\n'

# 3. The superseded-run check.
# shellcheck disable=SC2016 # the workflow text holds literal shell variables.
GUARD_TEXT=$'          verdict="$(node scripts/ci/check-superseded-publish.mjs --repo "$REPO" --ref "$GITHUB_REF" --sha "$GITHUB_SHA")" || verdict="error"\n'
mutation 'superseded check removed' 'does not start with set -euo pipefail and then the superseded-run check' workflow detect "$GUARD_TEXT" ''
mutation 'superseded check removed (behaviour)' 'the check must run first' workflow detect "$GUARD_TEXT" $'          verdict=publish\n'
# shellcheck disable=SC2016
mutation 'the manual-run exit ahead of the check' 'a superseded workflow_dispatch run must write force_all=false and superseded=true only' workflow detect $'          set -euo pipefail\n          # A run must not publish' $'          set -euo pipefail\n          if [ "$EVENT" != "push" ]; then echo "force_all=true" >> "$GITHUB_OUTPUT"; exit 0; fi\n          # A run must not publish'
mutation 'a superseded run goes on to build' 'a superseded push run must stop before the base lookup' workflow detect $'              echo "superseded=true" >> "$GITHUB_OUTPUT"\n              exit 0\n' $'              echo "superseded=true" >> "$GITHUB_OUTPUT"\n'
mutation 'a crashed check fails the step' 'a check that crashes must warn and publish, the step exited 1' workflow detect ' || verdict="error"' ''
mutation 'an unknown answer is read as superseded' 'a check with an unknown answer must publish as before' workflow detect $'            publish) ;;\n            *) echo' $'            publish) ;;\n            *) echo "superseded=true" >> "$GITHUB_OUTPUT"; echo'
# shellcheck disable=SC2016 # literal ${{ }} and shell text from the workflow.
mutation 'the check is told another ref' 'the check must run first as' workflow detect '--ref "$GITHUB_REF"' '--ref refs/heads/main'
mutation 'a superseded run still diffs' 'Detect changed paths if is "steps.base.outputs.force_all != '"'"'true'"'"'"' workflow detect " && steps.base.outputs.superseded != 'true'" ''
mutation 'Resolve build mode may fail' 'Resolve build mode has continue-on-error' workflow detect $'        id: base\n' $'        id: base\n        continue-on-error: true\n'
mutation 'Resolve build mode skipped on manual runs' 'Resolve build mode has an if:' workflow detect $'        id: base\n' $'        id: base\n        if: github.event_name == \'push\'\n'
mutation 'detect cannot read runs' 'detect permissions.actions is nil' workflow detect $'      actions: read\n' ''
mutation 'the script checks main' "does not contain \"export const CHECKED_REF = 'refs/heads/dev'\"" script - "export const CHECKED_REF = 'refs/heads/dev'" "export const CHECKED_REF = 'refs/heads/main'"

# 4. notify-infra skips a superseded run.
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'detect does not export superseded' 'detect outputs.superseded is nil' workflow detect $'      superseded: ${{ steps.base.outputs.superseded }}\n' ''
mutation 'notify-infra does not need detect' 'notify-infra needs is "merge"' workflow notify-infra $'    needs: [detect, merge]\n' $'    needs: merge\n'
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'notify-infra dispatches for a superseded run' 'notify-infra if is "${{ !inputs.hotfix_images && (github.event_name != '"'"'workflow_dispatch'"'"' || inputs.build_all) }}"' workflow notify-infra " && needs.detect.outputs.superseded != 'true'" ''

# 5. merge and notify-infra check again before they publish.
mutation 'merge cannot read runs' 'merge permissions are' workflow merge $'      actions: read\n' ''
mutation 'notify-infra cannot read runs' 'notify-infra permissions are' workflow notify-infra $'      actions: read\n' ''
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'the merge check has no token' 'merge "Check for a newer published run" env is' workflow merge $'          GH_TOKEN: ${{ github.token }}\n' ''
mutation 'the merge check answers under another id' 'merge "Check for a newer published run" id is "fresh"' workflow merge $'        id: newer\n' $'        id: fresh\n'
mutation 'the checkout keeps the token' 'merge "Check out the superseded-run check" with is' workflow merge 'persist-credentials: false' 'persist-credentials: true'
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'merge ignores the check' 'merge "Create the manifest list" SUPERSEDED env is nil' workflow merge $'          SUPERSEDED: ${{ steps.newer.outputs.superseded }}\n' ''
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'merge tags :latest when superseded' 'merge "Create the manifest list" does not hold' workflow merge ' && [ "$SUPERSEDED" != "true" ]' ''
mutation 'notify-infra dispatches when superseded' 'notify-infra dispatch if is' workflow notify-infra "steps.newer.outputs.superseded != 'true' && " ''
mutation 'the merge check fails closed' 'merge: a check answering crash must end the step green, it exited 1' workflow merge ' || verdict="error"' ''
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'an unknown answer in notify-infra reads as superseded' 'notify-infra: a check answering unknown must write superseded=false only' workflow notify-infra $'              echo "superseded=false" >> "$GITHUB_OUTPUT"\n              ;;' $'              echo "superseded=true" >> "$GITHUB_OUTPUT"\n              ;;'
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'notify-infra checks another ref' 'notify-infra: the check must run once as' workflow notify-infra '--ref "$GITHUB_REF"' '--ref refs/heads/main'

# 6. The superseded outputs gate the publishing steps.
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'merge tags :latest in its first tags line' "Create the manifest list with SUPERSEDED='true' must tag" workflow merge 'tags=(-t "$IMG:sha-$SHORT_SHA")' 'tags=(-t "$IMG:sha-$SHORT_SHA" -t "$IMG:latest")'
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'merge overrides the check answer' "Create the manifest list with SUPERSEDED='true' must tag" workflow merge $'          tags=(-t "$IMG:sha-$SHORT_SHA")\n' $'          SUPERSEDED=false\n          tags=(-t "$IMG:sha-$SHORT_SHA")\n'
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'merge bypasses the check with || true' "Create the manifest list with SUPERSEDED='true' must tag" workflow merge '[ "$SUPERSEDED" != "true" ]; then' '{ [ "$SUPERSEDED" != "true" ] || true; }; then'
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'merge tags :latest in a second imagetools call' "Create the manifest list with SUPERSEDED='true' must call docker once" workflow merge $'            "$IMG@$ARM64_DIGEST"\n' $'            "$IMG@$ARM64_DIGEST"\n          docker buildx imagetools create -t "$IMG:latest" "$IMG:sha-$SHORT_SHA"\n'
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'Create the manifest list without the select gate' 'merge "Create the manifest list" if is nil' workflow merge $'      - name: Create the manifest list\n        if: ${{ steps.select.outputs.build == \'true\' }}\n' $'      - name: Create the manifest list\n'
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'merge selects every image with || true' "with a superseded run's outputs (force_all=false, no changed paths), merge's Select this image must pick build=false" workflow merge '[ "$FORCE_ALL" = "true" ]; then' '[ "$FORCE_ALL" = "true" ] || true; then'
mutation 'another merge step runs imagetools' '"merge/Retag latest"' workflow merge $'          if-no-files-found: warn\n' $'          if-no-files-found: warn\n\n      - name: Retag latest\n        run: docker buildx imagetools create -t ghcr.io/evenfire-ai/x:latest ghcr.io/evenfire-ai/x:sha-0123456\n'
mutation 'notify-infra bypasses detect with || true' 'notify-infra if is' workflow notify-infra " && needs.detect.outputs.superseded != 'true' }}" " && (needs.detect.outputs.superseded != 'true' || true) }}"
mutation 'the dispatch bypasses the check with || true' 'notify-infra dispatch if is' workflow notify-infra "steps.newer.outputs.superseded != 'true' && " "(steps.newer.outputs.superseded != 'true' || true) && "
# shellcheck disable=SC2016 # literal shell text for the added step.
mutation 'another notify-infra step dispatches' '"notify-infra/Dispatch again"' workflow notify-infra $'          echo "dispatched images-published for: $IMAGES"\n' $'          echo "dispatched images-published for: $IMAGES"\n\n      - name: Dispatch again\n        run: curl -sS -X POST "https://api.github.com/repos/$DISPATCH_REPO/dispatches"\n'

# 7. notify-failure reports a failed push run on dev or main.
mutation 'notify-failure removed' 'no job notify-failure' workflow notify-failure $'  notify-failure:\n' $'  notify-other:\n'
mutation 'notify-failure does not need notify-infra' 'notify-failure needs is ["detect", "build-push", "merge"], want every other job ["build-push", "detect", "merge", "notify-infra"]' workflow notify-failure 'needs: [detect, build-push, merge, notify-infra]' 'needs: [detect, build-push, merge]'
# shellcheck disable=SC2016 # literal shell text from the workflow.
mutation 'a new job notify-failure does not need' 'notify-failure needs is ["detect", "build-push", "merge", "notify-infra"], want every other job ["build-push", "detect", "extra", "merge", "notify-infra"]' workflow notify-infra $'          echo "dispatched images-published for: $IMAGES"\n' $'          echo "dispatched images-published for: $IMAGES"\n\n  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: "true"\n'
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'notify-failure on manual and pull request runs' 'notify-failure if is "${{ always() && (github.ref ==' workflow notify-failure "github.event_name == 'push' && " ''
mutation 'notify-failure on any branch' 'notify-failure if is' workflow notify-failure " && (github.ref == 'refs/heads/dev' || github.ref == 'refs/heads/main')" ''
# shellcheck disable=SC2016 # literal ${{ }} from the workflow.
mutation 'notify-failure misses a timed-out job' 'notify-failure if is "${{ failure() &&' workflow notify-failure "always() && " "failure() && "
mutation 'notify-failure misses cancelled jobs' 'notify-failure if is' workflow notify-failure " || contains(needs.*.result, 'cancelled')" ''
mutation 'notify-failure inherits every secret' 'notify-failure secrets is "inherit"' workflow notify-failure $'    secrets:\n      TELEGRAM_DEPLOY_BOT_TOKEN: ${{ secrets.TELEGRAM_DEPLOY_BOT_TOKEN }}\n      TELEGRAM_DEPLOY_CHAT_ID: ${{ secrets.TELEGRAM_DEPLOY_CHAT_ID }}\n' $'    secrets: inherit\n'
# Ruby 3.4 prints a Hash with spaces around =>, so the message is matched up to its brace.
mutation 'notify-failure gets a write token' 'notify-failure permissions is {' workflow notify-failure $'      actions: read\n' $'      actions: write\n'
mutation 'notify-failure gets contents: read again' 'notify-failure permissions is {' workflow notify-failure $'      actions: read\n' $'      actions: read\n      contents: read\n'
mutation 'notify-failure calls another workflow' 'notify-failure uses is "./.github/workflows/notify-pr-merged.yml"' workflow notify-failure 'uses: ./.github/workflows/notify-push-failure.yml' 'uses: ./.github/workflows/notify-pr-merged.yml'
mutation 'notify-failure as a job of its own steps' 'notify-failure has the keys ["if", "name", "needs", "permissions", "runs-on", "secrets", "steps"]' workflow notify-failure '    uses: ./.github/workflows/notify-push-failure.yml' $'    runs-on: ubuntu-latest\n    steps:\n      - run: "true"'

# 8. Repo hygiene runs the pin and the unit tests.
mutation 'this test removed from Repo hygiene' 'repo-hygiene runs "bash scripts/tests/test-build-publish-run-guards.sh" in 0 steps, want 1' ci repo-hygiene $'      - name: Test the build-publish run guards\n        run: bash scripts/tests/test-build-publish-run-guards.sh\n' ''
mutation 'the unit tests may fail' 'has the keys ["continue-on-error", "name", "run"]' ci repo-hygiene $'      - name: Test the build-publish superseded-run check\n' $'      - name: Test the build-publish superseded-run check\n        continue-on-error: true\n'
mutation 'the unit tests skipped' 'has the keys ["if", "name", "run"]' ci repo-hygiene $'      - name: Test the build-publish superseded-run check\n' $'      - name: Test the build-publish superseded-run check\n        if: false\n'

if [ "$MUTATIONS_FAILED" -ne 0 ]; then
  echo "FAIL - $MUTATIONS_FAILED mutation case(s) did not behave" >&2
  exit 1
fi
