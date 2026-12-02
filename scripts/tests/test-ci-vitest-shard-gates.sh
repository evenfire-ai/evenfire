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
TEST_RUN = "set -euo pipefail\nnpm test -- --shard=\"$SHARD\" --reporter=default --reporter=json --outputFile.json=\"$RUNNER_TEMP/report.json\"\n".freeze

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
    once = named(steps, "Every test file ran exactly once")
    if once.length != 1
      errors << "want one step 'Every test file ran exactly once', found #{once.length}"
    else
      errors << "the reports step lacks '--service #{svc}': #{once.first["run"].inspect}" unless once.first["run"].to_s.match?(/--service #{Regexp.escape(svc)}(\s|\z)/)
    end
    if PINNED.key?(svc)
      pins = named(steps, "Pinned suites and cases ran and passed")
      if pins.length != 1
        errors << "want one step 'Pinned suites and cases ran and passed', found #{pins.length}"
      else
        env = pins.first["env"] || {}
        PINNED.fetch(svc).each { |key, want| errors << "#{key} is #{env[key].inspect}, want #{want.inspect}" unless env[key] == want }
        errors << "the pinned step has continue-on-error" if soft?(pins.first)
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
    end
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
segment = text[/^  #{Regexp.escape(job)}:\n.*?(?=^  \S|\z)/m]
abort("job #{job} not found") unless segment
abort("old text not found in #{job}: #{old.inspect}") unless segment.include?(old)
File.write(dst, text.sub(segment, segment.sub(old) { new }))
RUBY

MUTATIONS_FAILED=0
mutation() { # <name> <job> <old> <new>
  local name="$1" job="$2" old="$3" new="$4" out
  if ! out="$(RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$WORKFLOW" "$WORK/mutated.yml" "$job" "$old" "$new" 2>&1)"; then
    echo "FAIL - mutation '$name' did not apply: $out" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
    return
  fi
  if run_check "$WORK/mutated.yml" >"$WORK/mutated.out" 2>&1; then
    echo "FAIL - mutation '$name' passed the check" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  else
    # The first violation names why: a mutation that only broke the YAML would show here.
    echo "ok   - mutation '$name' is rejected: $(grep -m1 '^FAIL' "$WORK/mutated.out" || head -1 "$WORK/mutated.out")"
  fi
}

mutation 'gate without if: always()' desktop-app-gate $'    if: ${{ always() }}\n' ''
mutation 'fail-fast true on mcp-host-shards' mcp-host-shards 'fail-fast: false' 'fail-fast: true'
mutation 'continue-on-error on control-api-shards' control-api-shards $'    timeout-minutes: 20\n' $'    timeout-minutes: 20\n    continue-on-error: true\n'
mutation 'desktop-app gate needs another shard job' desktop-app-gate 'needs: desktop-app-shards' 'needs: [desktop-app-shards, mcp-host-shards]'
mutation 'desktop-app back in the test matrix' test $'          - channel-reader\n' $'          - desktop-app\n          - channel-reader\n'
mutation 'shard upload without overwrite' desktop-app-shards $'          if-no-files-found: error\n          overwrite: true\n          retention-days: 3\n\n      # Typecheck' $'          if-no-files-found: error\n          retention-days: 3\n\n      # Typecheck'
mutation 'desktop-app with three shards' desktop-app-shards 'shard: [1, 2, 3, 4]' 'shard: [1, 2, 3]'
mutation 'shard report uploaded only on success' mcp-host-shards $'      - name: Upload the shard report\n        if: always()\n' $'      - name: Upload the shard report\n'
mutation 'a download before the needs check' control-api-gate $'      - name: Every shard job succeeded\n' $'      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4\n        with:\n          pattern: vitest-control-api-*\n          path: ${{ runner.temp }}/vitest\n      - name: Every shard job succeeded\n'
mutation 'pinned suite dropped' mcp-host-gate 'PINNED_SUITES: gfsClient.retry429.test.ts ' 'PINNED_SUITES: '
mutation 'test step swallows failures' control-api-shards $'          set -euo pipefail\n          npm test' $'          npm test'

if [ "$MUTATIONS_FAILED" -ne 0 ]; then
  echo "FAIL - $MUTATIONS_FAILED mutation case(s) did not behave" >&2
  exit 1
fi
