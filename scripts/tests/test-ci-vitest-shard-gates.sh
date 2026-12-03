#!/usr/bin/env bash
# Pins the rules that make the sharded test jobs in ci-public.yml safe. GitHub counts a skipped
# required check as passing, so the required name `Build / test / typecheck (<svc>)` sits on a
# gate job that must always run, need only its own shard job, check every shard result before it
# reads the reports, and never soften a failure. This runs in the required repo-hygiene job: a
# red pin blocks the merge.
#
# Usage: test-ci-vitest-shard-gates.sh [workflow.yml]
# With a path it checks only that file. Without one it checks .github/workflows/ci-public.yml,
# then applies mutations to copies of it and requires the check to fail on each one.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [ "$#" -gt 1 ]; then
  echo "usage: $0 [workflow.yml]" >&2
  exit 2
fi
WORKFLOW="${1:-$REPO_ROOT/.github/workflows/ci-public.yml}"
[ -f "$WORKFLOW" ] || { echo "FAIL - workflow not found: $WORKFLOW" >&2; exit 1; }

# The check. Prints `ok   - <group>` per passing group and `FAIL - <message>` per violation.
cat >"$WORK/check.rb" <<'RUBY'
require "yaml"

SERVICES = { "desktop-app" => 4, "mcp-host" => 3, "control-api" => 3 }.freeze
PINNED = {
  "mcp-host" => {
    "PINNED_SUITES" => "gfsClient.retry429.test.ts logPayloadKeys.test.ts taskExecutor.test.ts",
    "PINNED_CASES" => "scripts/ci/pinned-vitest-cases/mcp-host.json"
  },
  "control-api" => {
    "PINNED_SUITES" => "helpers.realPostgresTeardown.test.ts routes.mcp-host.llmProviderAttempts.test.ts passwordRecovery.http.contract.test.ts",
    "PINNED_CASES" => "scripts/ci/pinned-vitest-cases/control-api.json"
  }
}.freeze
PINNED_RUN = "set -euo pipefail\n# shellcheck disable=SC2086 # one argument per pinned file name\nnode scripts/ci/assert-pinned-vitest-suites.mjs \"$RUNNER_TEMP/vitest-combined.json\" $PINNED_SUITES\nnode scripts/ci/assert-pinned-vitest-suites.mjs --cases \"$RUNNER_TEMP/vitest-combined.json\" \"$PINNED_CASES\"\n".freeze
LIST_RUN = "npx vitest list --filesOnly --json=\"$RUNNER_TEMP/files.json\"".freeze
TEST_RUN = "set -euo pipefail\nnpm test -- --shard=\"$SHARD\" --reporter=default --reporter=github-actions --reporter=json --outputFile.json=\"$RUNNER_TEMP/report.json\"\n".freeze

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

doc = YAML.load_file(ARGV.fetch(0))
jobs = doc.fetch("jobs")

def steps_of(job); job.fetch("steps", []); end
def named(steps, name); steps.select { |s| s["name"] == name }; end
def soft?(hash); hash.key?("continue-on-error"); end

SERVICES.each do |svc, count|
  gate_id = "#{svc}-gate"
  shards_id = "#{svc}-shards"
  gate_name = "Build / test / typecheck (#{svc})"

  group("#{svc} gate") do |errors|
    holders = jobs.select { |_, j| j["name"] == gate_name }.keys
    errors << "want exactly one job named '#{gate_name}' with id #{gate_id}, found #{holders}" unless holders == [gate_id]
    gate = jobs[gate_id]
    if gate.nil?
      errors << "no job #{gate_id}"
      next
    end
    errors << "if is #{gate["if"].inspect}, want '${{ always() }}'" unless gate["if"] == "${{ always() }}"
    errors << "needs is #{gate["needs"].inspect}, want only #{shards_id}" unless Array(gate["needs"]) == [shards_id]
    errors << "the gate has continue-on-error" if soft?(gate)
    errors << "the gate has a strategy" if gate.key?("strategy")
    steps = steps_of(gate)
    steps.each { |s| errors << "gate step #{(s["name"] || s["uses"]).inspect} has an if: #{s["if"].inspect}" if s.key?("if") }
    errors << "a gate step has continue-on-error" if steps.any? { |s| soft?(s) }
    needs_steps = named(steps, "Every shard job succeeded")
    if needs_steps.length != 1
      errors << "want one step 'Every shard job succeeded', found #{needs_steps.length}"
    else
      needs_step = needs_steps.first
      errors << "NEEDS_JSON is #{(needs_step["env"] || {})["NEEDS_JSON"].inspect}, want '${{ toJSON(needs) }}'" unless (needs_step["env"] || {})["NEEDS_JSON"] == "${{ toJSON(needs) }}"
      want_run = 'node scripts/ci/verify-vitest-shards.mjs needs "$NEEDS_JSON"'
      errors << "the needs check runs #{needs_step["run"].inspect}, want #{want_run.inspect}" unless needs_step["run"] == want_run
      download = steps.index { |s| s["uses"].to_s.start_with?("actions/download-artifact@") }
      needs_at = steps.index(needs_step)
      errors << "'Every shard job succeeded' must come before the download-artifact step" unless download && needs_at < download
    end
    download = steps.select { |s| s["uses"].to_s.start_with?("actions/download-artifact@") }
    if download.length != 1
      errors << "want one download-artifact step, found #{download.length}"
    else
      dw = download.first["with"] || {}
      errors << "download pattern is #{dw["pattern"].inspect}, want #{"vitest-#{svc}-*".inspect}" unless dw["pattern"] == "vitest-#{svc}-*"
      errors << "download path is #{dw["path"].inspect}, want '${{ runner.temp }}/vitest'" unless dw["path"] == "${{ runner.temp }}/vitest"
    end
    once = named(steps, "Every test file ran exactly once")
    if once.length != 1
      errors << "want one step 'Every test file ran exactly once', found #{once.length}"
    else
      want_reports = "node scripts/ci/verify-vitest-shards.mjs reports --service #{svc} --root \"$GITHUB_WORKSPACE/#{svc}\" --dir \"$RUNNER_TEMP/vitest\" --combined \"$RUNNER_TEMP/vitest-combined.json\""
      errors << "the reports step runs #{once.first["run"].inspect}, want #{want_reports.inspect}" unless once.first["run"] == want_reports
    end
    if PINNED.key?(svc)
      pins = named(steps, "Pinned suites and cases ran and passed")
      if pins.length != 1
        errors << "want one step 'Pinned suites and cases ran and passed', found #{pins.length}"
      else
        env = pins.first["env"] || {}
        PINNED.fetch(svc).each { |key, want| errors << "#{key} is #{env[key].inspect}, want #{want.inspect}" unless env[key] == want }
        errors << "the pinned step has continue-on-error" if soft?(pins.first)
        errors << "the pinned step run is #{pins.first["run"].inspect}, want #{PINNED_RUN.inspect}" unless pins.first["run"] == PINNED_RUN
      end
    end
  end

  group("#{svc} shard job") do |errors|
    shards = jobs[shards_id]
    if shards.nil?
      errors << "no job #{shards_id}"
      next
    end
    want_name = "Test shard (#{svc} ${{ matrix.shard }}/${{ strategy.job-total }})"
    errors << "name is #{shards["name"].inspect}, want #{want_name.inspect}" unless shards["name"] == want_name
    strategy = shards["strategy"] || {}
    errors << "strategy.fail-fast is #{strategy["fail-fast"].inspect}, want false" unless strategy["fail-fast"] == false
    matrix = strategy["matrix"] || {}
    errors << "matrix keys are #{matrix.keys}, want [\"shard\"]" unless matrix.keys == ["shard"]
    errors << "matrix.shard is #{matrix["shard"].inspect}, want #{(1..count).to_a}" unless matrix["shard"] == (1..count).to_a
    errors << "the job has continue-on-error" if soft?(shards)
    errors << "the shard job has an if: #{shards["if"].inspect}" if shards.key?("if")
    steps = steps_of(shards)
    errors << "a step has continue-on-error" if steps.any? { |s| soft?(s) }
    timeout = shards["timeout-minutes"]
    errors << "timeout-minutes is #{timeout.inspect}, want an integer from 1 to 30" unless timeout.is_a?(Integer) && timeout.between?(1, 30)
    tests = named(steps, "Test")
    if tests.length != 1
      errors << "want one step 'Test', found #{tests.length}"
    else
      env = tests.first["env"] || {}
      errors << "Test env.SHARD is #{env["SHARD"].inspect}" unless env["SHARD"] == "${{ matrix.shard }}/${{ strategy.job-total }}"
      errors << "Test run is #{tests.first["run"].inspect}, want #{TEST_RUN.inspect}" unless tests.first["run"] == TEST_RUN
      errors << "the Test step has an if: #{tests.first["if"].inspect}" if tests.first.key?("if")
      errors << "Test working-directory is #{tests.first["working-directory"].inspect}, want #{svc.inspect}" unless tests.first["working-directory"] == svc
    end
    lists = named(steps, "List test files")
    if lists.length != 1
      errors << "want one step 'List test files', found #{lists.length}"
    else
      l = lists.first
      errors << "List test files if is #{l["if"].inspect}, want 'matrix.shard == 1'" unless l["if"] == "matrix.shard == 1"
      errors << "List test files working-directory is #{l["working-directory"].inspect}, want #{svc.inspect}" unless l["working-directory"] == svc
      errors << "List test files run is #{l["run"].inspect}, want #{LIST_RUN.inspect}" unless l["run"] == LIST_RUN
    end
    file_uploads = named(steps, "Upload the test file list")
    if file_uploads.length != 1
      errors << "want one step 'Upload the test file list', found #{file_uploads.length}"
    else
      fu = file_uploads.first
      fw = fu["with"] || {}
      errors << "test file list upload if is #{fu["if"].inspect}, want 'matrix.shard == 1'" unless fu["if"] == "matrix.shard == 1"
      errors << "test file list artifact name is #{fw["name"].inspect}, want #{"vitest-#{svc}-files".inspect}" unless fw["name"] == "vitest-#{svc}-files"
      errors << "test file list path is #{fw["path"].inspect}" unless fw["path"] == "${{ runner.temp }}/files.json"
      errors << "test file list if-no-files-found is #{fw["if-no-files-found"].inspect}, want 'error'" unless fw["if-no-files-found"] == "error"
      errors << "test file list overwrite is #{fw["overwrite"].inspect}, want true" unless fw["overwrite"] == true    end
    uploads = named(steps, "Upload the shard report")
    if uploads.length != 1
      errors << "want one step 'Upload the shard report', found #{uploads.length}"
    else
      up = uploads.first
      with = up["with"] || {}
      errors << "upload if is #{up["if"].inspect}, want 'always()'" unless up["if"] == "always()"
      want_artifact = "vitest-#{svc}-shard-${{ matrix.shard }}-of-${{ strategy.job-total }}"
      errors << "upload name is #{with["name"].inspect}, want #{want_artifact.inspect}" unless with["name"] == want_artifact
      errors << "upload path is #{with["path"].inspect}" unless with["path"] == "${{ runner.temp }}/report.json"
      errors << "upload if-no-files-found is #{with["if-no-files-found"].inspect}, want 'error'" unless with["if-no-files-found"] == "error"
      errors << "upload overwrite is #{with["overwrite"].inspect}, want true" unless with["overwrite"] == true
    end
  end
end

group("the test matrix") do |errors|
  test = jobs["test"]
  if test.nil?
    errors << "no job test"
    next
  end
  matrix = (test["strategy"] || {})["matrix"] || {}
  errors << "the service list names #{Array(matrix["service"]) & SERVICES.keys}, which run in shard jobs" unless (Array(matrix["service"]) & SERVICES.keys).empty?
  Array(matrix["include"]).each do |entry|
    named = entry.values.map(&:to_s) & SERVICES.keys
    errors << "an include entry names #{named}: #{entry}" unless named.empty?
  end
end

group("the workflow concurrency") do |errors|
  concurrency = doc["concurrency"]
  want_group = "${{ github.event_name == 'pull_request' && format('{0}-pr-{1}', github.workflow, github.event.pull_request.number) || format('{0}-{1}', github.workflow, github.run_id) }}"
  want_cancel = "${{ github.event_name == 'pull_request' }}"
  if !concurrency.is_a?(Hash)
    errors << "no workflow-level concurrency block"
  else
    errors << "concurrency group is #{concurrency["group"].inspect}, want #{want_group.inspect}" unless concurrency["group"] == want_group
    errors << "concurrency cancel-in-progress is #{concurrency["cancel-in-progress"].inspect}, want #{want_cancel.inspect}" unless concurrency["cancel-in-progress"] == want_cancel
  end
end

exit($failed ? 1 : 0)
RUBY

run_check() { RUBYOPT=--disable=gems ruby -ryaml "$WORK/check.rb" "$1"; }

if ! run_check "$WORKFLOW"; then
  echo "FAIL - $WORKFLOW breaks the sharded test gate rules above" >&2
  exit 1
fi

if [ "$#" -eq 1 ]; then
  echo "ok   - explicit workflow path: mutation cases skipped"
  exit 0
fi

# Mutations: each is applied to a copy of the workflow and the check must fail on it. A mutation
# whose old text is not in the named job is itself a failure, so the cases cannot silently stop
# applying when the workflow changes.
cat >"$WORK/mutate.rb" <<'RUBY'
src, dst, job, old, new = ARGV
text = File.read(src)
# job "-" targets the whole file (workflow-level keys).
segment = job == "-" ? text : text[/^  #{Regexp.escape(job)}:\n.*?(?=^  \S|\z)/m]
abort("job #{job} not found") unless segment
abort("old text not found in #{job}: #{old.inspect}") unless segment.include?(old)
File.write(dst, text.sub(segment) { segment.sub(old) { new } })
RUBY

MUTATIONS_FAILED=0
mutation() { # <name> <expected violation substring> <job> <old> <new>
  local name="$1" want="$2" job="$3" old="$4" new="$5" out
  if ! out="$(RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$WORKFLOW" "$WORK/mutated.yml" "$job" "$old" "$new" 2>&1)"; then
    echo "FAIL - mutation '$name' did not apply: $out" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
    return
  fi
  if run_check "$WORK/mutated.yml" >"$WORK/mutated.out" 2>&1; then
    echo "FAIL - mutation '$name' passed the check" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  elif ! grep -qF -- "$want" "$WORK/mutated.out"; then
    echo "FAIL - mutation '$name' was rejected for another reason, want '$want': $(head -3 "$WORK/mutated.out")" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  else
    echo "ok   - mutation '$name' is rejected with '$want'"
  fi
}

mutation 'gate without if: always()' "if is nil, want '\${{ always() }}'" desktop-app-gate $'    if: ${{ always() }}\n' ''
mutation 'fail-fast true on mcp-host-shards' 'strategy.fail-fast is true' mcp-host-shards 'fail-fast: false' 'fail-fast: true'
mutation 'continue-on-error on control-api-shards' 'the job has continue-on-error' control-api-shards $'    timeout-minutes: 20\n' $'    timeout-minutes: 20\n    continue-on-error: true\n'
mutation 'desktop-app gate needs another shard job' 'want only desktop-app-shards' desktop-app-gate 'needs: desktop-app-shards' 'needs: [desktop-app-shards, mcp-host-shards]'
mutation 'desktop-app back in the test matrix' 'the service list names ["desktop-app"]' test $'          - channel-reader\n' $'          - desktop-app\n          - channel-reader\n'
mutation 'shard upload without overwrite' 'upload overwrite is nil' desktop-app-shards $'          if-no-files-found: error\n          overwrite: true\n          retention-days: 7\n\n      # Typecheck' $'          if-no-files-found: error\n          retention-days: 7\n\n      # Typecheck'
mutation 'desktop-app with three shards' 'matrix.shard is [1, 2, 3]' desktop-app-shards 'shard: [1, 2, 3, 4]' 'shard: [1, 2, 3]'
mutation 'shard report uploaded only on success' "upload if is nil, want 'always()'" mcp-host-shards $'      - name: Upload the shard report\n        if: always()\n' $'      - name: Upload the shard report\n'
mutation 'a download before the needs check' "must come before the download-artifact step" control-api-gate $'      - name: Every shard job succeeded\n' $'      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4\n        with:\n          pattern: vitest-control-api-*\n          path: ${{ runner.temp }}/vitest\n      - name: Every shard job succeeded\n'
mutation 'pinned suite dropped' 'PINNED_SUITES is "logPayloadKeys.test.ts taskExecutor.test.ts"' mcp-host-gate 'PINNED_SUITES: gfsClient.retry429.test.ts ' 'PINNED_SUITES: '
mutation 'test step swallows failures' 'Test run is' control-api-shards $'          set -euo pipefail\n          npm test' $'          npm test'
mutation 'if: false on the pinned step' 'has an if: false' control-api-gate $'      - name: Pinned suites and cases ran and passed\n' $'      - name: Pinned suites and cases ran and passed\n        if: false\n'
mutation 'if: false on the mcp-host pinned step' 'has an if: false' mcp-host-gate $'      - name: Pinned suites and cases ran and passed\n' $'      - name: Pinned suites and cases ran and passed\n        if: false\n'
mutation 'pinned step without the --cases line' 'the pinned step run is' mcp-host-gate $'          node scripts/ci/assert-pinned-vitest-suites.mjs --cases "$RUNNER_TEMP/vitest-combined.json" "$PINNED_CASES"\n' ''
mutation 'pinned step without the suites line' 'the pinned step run is' control-api-gate $'          node scripts/ci/assert-pinned-vitest-suites.mjs "$RUNNER_TEMP/vitest-combined.json" $PINNED_SUITES\n' ''
mutation 'if: false on the reports step' 'has an if: false' desktop-app-gate $'      - name: Every test file ran exactly once\n' $'      - name: Every test file ran exactly once\n        if: false\n'
mutation 'an if on the needs step' 'has an if:' mcp-host-gate $'      - name: Every shard job succeeded\n' $'      - name: Every shard job succeeded\n        if: success()\n'
mutation 'an if on the shard job' 'the shard job has an if:' desktop-app-shards $'    timeout-minutes: 20\n' $'    timeout-minutes: 20\n    if: github.event_name == \'push\'\n'
mutation 'an if on the gate job beside always()' "want '\${{ always() }}'" mcp-host-gate $'    if: ${{ always() }}\n' $'    if: ${{ always() && false }}\n'
mutation 'download pattern widened to vitest-*' 'download pattern is "vitest-*"' desktop-app-gate 'pattern: vitest-desktop-app-*' 'pattern: vitest-*'
# shellcheck disable=SC2016 # the workflow text holds a literal $GITHUB_WORKSPACE.
mutation 'reports step reads another root' 'the reports step runs' control-api-gate '--root "$GITHUB_WORKSPACE/control-api"' '--root "$GITHUB_WORKSPACE/mcp-host"'
mutation 'if on the Test step' 'the Test step has an if:' mcp-host-shards $'      - name: Test\n' $'      - name: Test\n        if: matrix.shard == 1\n'
mutation 'Test step in another directory' 'Test working-directory is' control-api-shards $'      - name: Test\n        working-directory: control-api\n' $'      - name: Test\n        working-directory: rpc-proxy\n'
mutation 'file list runs on every shard' 'List test files if is' mcp-host-shards $'      - name: List test files\n        if: matrix.shard == 1\n' $'      - name: List test files\n'
mutation 'file list upload tolerates a missing file' 'test file list if-no-files-found is' control-api-shards $'          name: vitest-control-api-files\n          path: ${{ runner.temp }}/files.json\n          if-no-files-found: error\n' $'          name: vitest-control-api-files\n          path: ${{ runner.temp }}/files.json\n          if-no-files-found: ignore\n'
mutation 'concurrency never cancels' 'concurrency cancel-in-progress is' - $'cancel-in-progress: ${{ github.event_name == \'pull_request\' }}' 'cancel-in-progress: false'
mutation 'concurrency cancels everything' 'concurrency cancel-in-progress is' - $'cancel-in-progress: ${{ github.event_name == \'pull_request\' }}' 'cancel-in-progress: true'
mutation 'concurrency block removed' 'no workflow-level concurrency block' - $'concurrency:\n  group: ${{ github.event_name == \'pull_request\' && format(\'{0}-pr-{1}\', github.workflow, github.event.pull_request.number) || format(\'{0}-{1}\', github.workflow, github.run_id) }}\n  cancel-in-progress: ${{ github.event_name == \'pull_request\' }}\n' ''
mutation 'pushes to main share a group' 'concurrency group is' - $'|| format(\'{0}-{1}\', github.workflow, github.run_id) }}' $'|| \'ci-main\' }}'

if [ "$MUTATIONS_FAILED" -ne 0 ]; then
  echo "FAIL - $MUTATIONS_FAILED mutation case(s) did not behave" >&2
  exit 1
fi
