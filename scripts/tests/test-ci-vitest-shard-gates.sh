#!/usr/bin/env bash
# Pins the rules that make the sharded test jobs in ci-public.yml safe. GitHub counts a skipped
# required check as passing, so the required name `Build / test / typecheck (<svc>)` sits on a
# gate job that must always run, need only its own shard job, check every shard result before it
# reads the reports, and never soften a failure. The same holds for the gates of the split jobs
# `Real Postgres integration (Postgres 16)` and `Shell script syntax (bash -n)`. It also pins the
# mcp-host shards' font cache and font install steps, and runs those steps' text against stub
# apt and dpkg commands. This runs in the required repo-hygiene job: a red pin blocks the merge.
#
# Usage: test-ci-vitest-shard-gates.sh [workflow.yml]
# With a path it checks only that file. Without one it checks .github/workflows/ci-public.yml,
# then applies mutations to copies of it and requires the check, or the font step cases, to fail
# on each one.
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

# Playwright runs apt under sudo. The same runner setup must also precede
# Desktop's earlier native dependency install.
group("Chromium package sources") do |errors|
  targets = { "desktop-app-shards" => jobs["desktop-app-shards"], "test" => jobs["test"] }
  targets["stall-shards"] = YAML.load_file(ARGV[1]).fetch("jobs")["stall-shards"] if ARGV[1]
  targets.each do |id, job|
    steps = steps_of(job || {})
    condition = id == "test" ? "matrix.service == 'external-rest-api'" : nil
    setup = steps.index do |s|
      s["run"] == "bash scripts/ci/use-ubuntu-apt-sources.sh" && s["if"] == condition && !soft?(s)
    end
    installs = id == "test" ? ["Install Profile UI recovery Chromium"] :
      ["Install Desktop native build prerequisite", "Install Playwright Chromium"]
    installs.each do |name|
      install = steps.index { |s| s["name"] == name }
      errors << "#{id} must select Ubuntu sources before #{name}" unless setup && install && setup < install
    end
  end
end

# The mcp-host shards install the image fonts; fonts-noto-cjk alone is 61 MB. A cache hit
# installs the cached packages without the apt mirror, and dpkg must then report every package
# installed. A cached install that fails warns and falls back to the download, so the step
# never skips the fonts. A miss downloads from the mirror. A mirror connection that trickles
# must fail the font step inside its own budget instead of using up the shard's job timeout:
# every download attempt runs under a deadline, only the deadline is retried, the step timeout
# outlasts all attempts so the step can report the failure itself, and it leaves the rest of
# the job at least half the budget. The cache steps around it are pinned too: the key names the
# runner's Ubuntu release, its architecture and the package list; the restore and the save use
# the same pinned action, path and key; a stalled restore gives up after a minute; and a merge
# queue run, whose ref is used once, saves nothing.
FONT_STEP = "Install the mcp-host image fonts".freeze
FONT_KEY_STEP = "Name the mcp-host font cache".freeze
FONT_RESTORE_STEP = "Restore the mcp-host font packages".freeze
FONT_SAVE_STEP = "Save the mcp-host font packages".freeze
FONT_CACHE_SHA = "caa296126883cff596d87d8935842f9db880ef25".freeze
FONT_CACHE_WITH = {
  "path" => "${{ runner.temp }}/mcp-host-fonts",
  "key" => "${{ steps.font-cache-key.outputs.key }}"
}.freeze
FONT_ENV = {
  "FONT_CACHE_HIT" => "${{ steps.font-cache.outputs.cache-hit }}",
  "FONT_DEBS" => "${{ runner.temp }}/mcp-host-fonts"
}.freeze
FONT_RESTORE_ENV = { "SEGMENT_DOWNLOAD_TIMEOUT_MINS" => "1" }.freeze
FONT_SAVE_IF = "steps.fonts.outputs.save == 'true' && github.event_name != 'merge_group'".freeze
FONT_KEY_RUN = <<~'RUN'.freeze
  set -euo pipefail
  test -n "$ImageOS"
  packages="fonts-dejavu-core fonts-noto-core fonts-noto-cjk"
  echo "key=mcp-host-fonts-v1-$ImageOS-$RUNNER_ARCH-${packages// /+}" >>"$GITHUB_OUTPUT"
RUN
FONT_RUN = <<~'RUN'.freeze
  set -euo pipefail
  # Succeeds when dpkg reports every font package installed.
  fonts_installed() {
    local pkg
    for pkg in fonts-dejavu-core fonts-noto-core fonts-noto-cjk; do
      [ "$(dpkg-query -W -f='${Status}' "$pkg")" = "install ok installed" ] || { echo "$pkg is not installed."; return 1; }
    done
  }
  if [ "$FONT_CACHE_HIT" = true ]; then
    if sudo dpkg -i "$FONT_DEBS"/*.deb && fonts_installed; then
      echo "Installed the fonts from the Actions cache, without the apt mirror."
      exit 0
    fi
    echo "::warning::The cached font packages did not install. Downloading them from the apt mirror instead."
  fi
  ubuntu_sources=/etc/apt/sources.list.d/ubuntu.sources
  if [ ! -s "$ubuntu_sources" ]; then
    echo "::error::Missing Ubuntu package sources at $ubuntu_sources"
    exit 1
  fi
  apt_sources=(-o "Dir::Etc::sourcelist=$ubuntu_sources" -o Dir::Etc::sourceparts=-)
  sudo apt-get update "${apt_sources[@]}" --error-on=any --no-list-cleanup
  # Empty apt's archive directory, so that it holds only what this step downloads.
  sudo apt-get clean
  for attempt in 1 2 3; do
    status=0
    sudo timeout -k 10 150 apt-get install "${apt_sources[@]}" -y --no-install-recommends --download-only fonts-dejavu-core fonts-noto-core fonts-noto-cjk || status=$?
    if [ "$status" -eq 0 ]; then
      break
    fi
    if [ "$status" -ne 124 ] && [ "$status" -ne 137 ]; then
      exit "$status"
    fi
    if [ "$attempt" -eq 3 ]; then
      echo "::error::The font download missed its 150 s deadline 3 times: the apt mirror is too slow."
      exit 1
    fi
    echo "::warning::The font download missed its 150 s deadline (attempt $attempt of 3). Retrying on a new connection."
  done
  sudo apt-get install "${apt_sources[@]}" -y --no-install-recommends fonts-dejavu-core fonts-noto-core fonts-noto-cjk
  # A miss keeps what it downloaded for the save step. A failed cached
  # install keeps nothing: its key already has an entry. Nothing is kept
  # when the runner image already has every package.
  if [ "$FONT_CACHE_HIT" != true ]; then
    shopt -s nullglob
    downloaded=(/var/cache/apt/archives/*.deb)
    if [ "${#downloaded[@]}" -gt 0 ]; then
      mkdir -p "$FONT_DEBS"
      cp "${downloaded[@]}" "$FONT_DEBS"/
      echo "save=true" >>"$GITHUB_OUTPUT"
    fi
  fi
RUN
FONT_KILL, FONT_DEADLINE = FONT_RUN[/timeout -k (\d+) (\d+) apt-get/, 0].scan(/\d+/).map(&:to_i)
FONT_ATTEMPTS = FONT_RUN[/for attempt in ([\d ]+);/, 1].split.length

group("mcp-host font install") do |errors|
  shards = jobs["mcp-host-shards"] || {}
  steps = steps_of(shards)
  found = [FONT_KEY_STEP, FONT_RESTORE_STEP, FONT_STEP, FONT_SAVE_STEP].map do |name|
    matches = named(steps, name)
    errors << "want one step '#{name}' in mcp-host-shards, found #{matches.length}" unless matches.length == 1
    matches.first
  end
  next if found.include?(nil)
  key, restore, step, save = found
  errors << "the font cache key step id is #{key["id"].inspect}, want \"font-cache-key\"" unless key["id"] == "font-cache-key"
  errors << "the font cache key step run is #{key["run"].inspect}, want #{FONT_KEY_RUN.inspect}" unless key["run"] == FONT_KEY_RUN
  errors << "the font cache restore id is #{restore["id"].inspect}, want \"font-cache\"" unless restore["id"] == "font-cache"
  errors << "the font cache restore uses #{restore["uses"].inspect}, want actions/cache/restore@#{FONT_CACHE_SHA}" unless restore["uses"] == "actions/cache/restore@#{FONT_CACHE_SHA}"
  errors << "the font cache restore with is #{restore["with"].inspect}, want #{FONT_CACHE_WITH.inspect}" unless restore["with"] == FONT_CACHE_WITH
  errors << "the font cache restore env is #{restore["env"].inspect}, want #{FONT_RESTORE_ENV.inspect}" unless restore["env"] == FONT_RESTORE_ENV
  errors << "the font step id is #{step["id"].inspect}, want \"fonts\"" unless step["id"] == "fonts"
  errors << "the font step env is #{step["env"].inspect}, want #{FONT_ENV.inspect}" unless step["env"] == FONT_ENV
  errors << "the font step run is #{step["run"].inspect}, want #{FONT_RUN.inspect}" unless step["run"] == FONT_RUN
  errors << "the font cache save uses #{save["uses"].inspect}, want actions/cache/save@#{FONT_CACHE_SHA}" unless save["uses"] == "actions/cache/save@#{FONT_CACHE_SHA}"
  errors << "the font cache save with is #{save["with"].inspect}, want #{FONT_CACHE_WITH.inspect}" unless save["with"] == FONT_CACHE_WITH
  errors << "the font cache save if is #{save["if"].inspect}, want #{FONT_SAVE_IF.inspect}" unless save["if"] == FONT_SAVE_IF
  [[key, "the font cache key step"], [restore, "the font cache restore"], [step, "the font step"]].each do |s, label|
    errors << "#{label} has an if: #{s["if"].inspect}" if s.key?("if")
  end
  job_timeout = shards["timeout-minutes"]
  step_timeout = step["timeout-minutes"]
  if !step_timeout.is_a?(Integer) || !job_timeout.is_a?(Integer) || !step_timeout.between?(1, job_timeout / 2)
    errors << "the font step timeout-minutes is #{step_timeout.inspect}, want an integer from 1 to half the job's #{job_timeout.inspect}"
  elsif step_timeout * 60 <= FONT_ATTEMPTS * (FONT_DEADLINE + FONT_KILL)
    errors << "the font step timeout-minutes #{step_timeout} ends before #{FONT_ATTEMPTS} attempts of #{FONT_DEADLINE}+#{FONT_KILL} s"
  end
  at = found.map { |s| steps.index(s) }
  errors << "the font steps must run in the order #{found.map { |s| s["name"] }}" unless at == at.sort
  test_at = steps.index { |s| s["name"] == "Test" }
  errors << "the font step must come before 'Test'" unless test_at && steps.index(step) < test_at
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

# ─── Real Postgres integration ─────────────────────────────────────────────────────────────────
# The control-api real Postgres suites run as shard jobs behind one gate that carries the check
# name. The verifier label is not prefixed by control-api-, so the control-api gate's
# vitest-control-api-* download never picks up these reports.
REALPG_GATE_ID = "control-api-migration-gate".freeze
REALPG_SHARDS_ID = "control-api-migration".freeze
REALPG_GATE_NAME = "Real Postgres integration (Postgres 16)".freeze
REALPG_LABEL = "realpg-control-api".freeze
REALPG_COUNT = 7
REALPG_TEST = "Run control-api real Postgres suites (migration + GFS)".freeze
REALPG_TEST_RUN = <<~'RUN'.freeze
  set -euo pipefail
  log_file="$(mktemp)"
  normalized_log="$(mktemp)"
  trap 'rm -f "$log_file" "$normalized_log"' EXIT
  test -n "${CONTROL_API_REAL_PG_ADMIN_URL}"
  # These cross-service recovery suites use the private Member Registration
  # producer and its database, neither of which is available to public CI.
  # They run with the real producer and PostgreSQL in the dedicated local
  # integration lane; do not replace them with a test-only token producer.
  node ../scripts/ci/password-recovery-suite-contract.mjs verify
  private_selection="$(node ../scripts/ci/password-recovery-suite-contract.mjs private all)"
  mapfile -t private_suites <<< "$private_selection"
  test "${#private_suites[@]}" -eq 2
  exclude_args=()
  for suite in "${private_suites[@]}"; do
    test -s "$suite"
    exclude_args+=(--exclude "$suite")
  done
  FORCE_COLOR=0 NO_COLOR=1 npm test -- --run realPostgres --shard="$SHARD" \
    "${exclude_args[@]}" \
    --reporter=default --reporter=json --outputFile.json="$RUNNER_TEMP/report.json" 2>&1 | tee "$log_file"
  sed $'s/\033\\[[0-9;]*m//g' "$log_file" > "$normalized_log"
  grep -Eq 'Test Files[[:space:]]+[1-9][0-9]* passed' "$normalized_log" || {
    echo 'real-Postgres control-api lane executed zero passing test files' >&2
    exit 1
  }
  grep -Eq 'Tests[[:space:]]+[1-9][0-9]* passed' "$normalized_log" || {
    echo 'real-Postgres control-api lane executed zero passing tests' >&2
    exit 1
  }
  if grep -Eq '(Test Files|Tests).*([1-9][0-9]*) skipped' "$normalized_log"; then
    echo 'real-Postgres control-api lane reported skipped tests' >&2
    exit 1
  fi
RUN
REALPG_LIST_RUN = <<~'RUN'.freeze
  set -euo pipefail
  private_selection="$(node ../scripts/ci/password-recovery-suite-contract.mjs private all)"
  mapfile -t private_suites <<< "$private_selection"
  test "${#private_suites[@]}" -eq 2
  exclude_args=()
  for suite in "${private_suites[@]}"; do
    test -s "$suite"
    exclude_args+=(--exclude "$suite")
  done
  npx vitest list --filesOnly --json="$RUNNER_TEMP/files.json" realPostgres "${exclude_args[@]}"
RUN
REALPG_CENSUS_RUN = 'node scripts/ci/password-recovery-suite-contract.mjs report publicPostgres "$RUNNER_TEMP/vitest-combined.json"'.freeze
REALPG_PINNED_RUN = "set -euo pipefail\n# shellcheck disable=SC2086 # one argument per pinned file name\nnode scripts/ci/assert-pinned-vitest-suites.mjs \"$RUNNER_TEMP/vitest-combined.json\" $PINNED_SUITES\n".freeze
REALPG_PINNED_SUITES = %w[
  db.codexSubscriptionConnection.realPostgres.integration.test.ts
  services.codexSubscriptionOAuth.realPostgres.integration.test.ts
  services.codexSubscriptionCatalog.realPostgres.integration.test.ts
  services.llmProviderAttemptAuthorization.realPostgres.integration.test.ts
  llmProviderAttemptAuthorizer.cancellation.realPostgres.integration.test.ts
  services.llmProviderAttemptStore.realPostgres.integration.test.ts
  services.llmProviderAttemptRedemption.realPostgres.integration.test.ts
  services.llmProviderAttemptFinalization.realPostgres.integration.test.ts
  pluginWorkloadSdkCodexDualLedger.realPostgres.integration.test.ts
  pluginWorkloadSdkGrokDualLedger.realPostgres.integration.test.ts
  services.grokSubscriptionConnection.realPostgres.integration.test.ts
  services.grokProviderAttemptRedemption.realPostgres.integration.test.ts
  services.controlAdminReplaceInviter.realPostgres.integration.test.ts
  services.adminAuthDelete.realPostgres.integration.test.ts
  services.grokProviderAttemptRedemption.refresh.realPostgres.integration.test.ts
  services.codexSubscriptionLifecycle.realPostgres.integration.test.ts
  db.llmProviderAttemptConnectionIntegrity.realPostgres.integration.test.ts
  services.llmCatalogSync.realPostgres.integration.test.ts
  services.codexSubscriptionRefreshRejected.realPostgres.integration.test.ts
  routes.externalGfsRateLimitStress.realPostgres.integration.test.ts
  routes.externalGfsRateLimitFailClosed.realPostgres.integration.test.ts
  routes.rateLimitProcessMemory.realPostgres.integration.test.ts
  services.rateLimiter.realPostgres.integration.test.ts
  services.rateLimiterPoolSaturation.realPostgres.integration.test.ts
  services.adminSubscriptionRateLimitMigration.realPostgres.integration.test.ts
  pluginWorkloadSdkSteplessQuota.realPostgres.integration.test.ts
  entityChangeFeed.realPostgres.integration.test.ts
  routes.mcp-host.renewal.realPostgres.integration.test.ts
  routes.mcpOauth.brokerBinding.realPostgres.integration.test.ts
  oauth.contextGrant.scenarios.realPostgres.integration.test.ts
  oauth.contextGrant.purge.scenarios.realPostgres.integration.test.ts
  oauth.contextGrantLifecycle.model.realPostgres.integration.test.ts
  routes.resources.contextGrantPurge.realPostgres.integration.test.ts
  oauth.mcpDisconnect.realPostgres.integration.test.ts
  services.access.mcpInvocable.grantGate.realPostgres.integration.test.ts
  services.access.mcpConnectors.realPostgres.integration.test.ts
  oauth.store.installIdentityFence.realPostgres.integration.test.ts
  oauth.legacyGrantLaneFence.realPostgres.integration.test.ts
  routes.mcpOauth.legacyGrantLaneFence.realPostgres.integration.test.ts
  oauth.dcrCredential.installIdentity.realPostgres.integration.test.ts
  db.realPostgresMigration.integration.test.ts
  accessDatabaseCancellation.realPostgres.integration.test.ts
  actionAccessPaths.realPostgres.integration.test.ts
  directoryManagedWriterLockOrder.realPostgres.integration.test.ts
  externalSessionSingleTouch.realPostgres.integration.test.ts
  invitationAcceptedOnboarding.realPostgres.integration.test.ts
  legacyPasswordEpochBackfill.realPostgres.integration.test.ts
  legacySessionExchangeRace.realPostgres.integration.test.ts
  migrationExecutionPolicy.realPostgres.integration.test.ts
  migrationPreviousImageCompatibility.realPostgres.integration.test.ts
  pr1MigrationLocks.realPostgres.integration.test.ts
  pr2ReadinessEvidence.realPostgres.integration.test.ts
  routes.externalTeamsFinalAuthority.realPostgres.integration.test.ts
  routes.externalTeamsLegacyAdminRevocation.realPostgres.integration.test.ts
  userAccessRuntimeContract.realPostgres.integration.test.ts
  workflowAuthorityBindings.realPostgres.integration.test.ts
  userSessionDatabaseClock.realPostgres.integration.test.ts
  userSessionUserLockMode.realPostgres.integration.test.ts
  workflowRunReadAndApprovalV1Compatibility.realPostgres.integration.test.ts
  contracts.llmAttention.wire.realPostgres.integration.test.ts
  db.llmRetireSeededCatalog.realPostgres.integration.test.ts
  routes.adminLlmProviderCatalogPolicy.realPostgres.integration.test.ts
  routes.llmCatalogDismissed.realPostgres.integration.test.ts
  services.llmAllowlistPublication.realPostgres.integration.test.ts
  services.llmCatalogAutoEnable.realPostgres.integration.test.ts
  services.llmCatalogSyncFakeDb.concurrency.realPostgres.integration.test.ts
  services.llmCatalogSyncFakeDb.differential.realPostgres.integration.test.ts
  services.llmProviderCatalogSettings.realPostgres.integration.test.ts
].join(" ").freeze
NEEDS_RUN = 'node scripts/ci/verify-vitest-shards.mjs needs "$NEEDS_JSON"'.freeze

# Checks one artifact upload step: exact name, path and options.
def upload_errors(step, label, want_if, want_name, want_path)
  errors = []
  with = step["with"] || {}
  errors << "#{label} if is #{step["if"].inspect}, want #{want_if.inspect}" unless step["if"] == want_if
  errors << "#{label} name is #{with["name"].inspect}, want #{want_name.inspect}" unless with["name"] == want_name
  errors << "#{label} path is #{with["path"].inspect}, want #{want_path.inspect}" unless with["path"] == want_path
  errors << "#{label} if-no-files-found is #{with["if-no-files-found"].inspect}, want 'error'" unless with["if-no-files-found"] == "error"
  errors << "#{label} overwrite is #{with["overwrite"].inspect}, want true" unless with["overwrite"] == true
  errors << "#{label} retention-days is #{with["retention-days"].inspect}, want 7" unless with["retention-days"] == 7
  errors
end

# Checks what every gate shares: one job with the name, always(), the exact needs, nothing soft,
# and the needs check first. Returns the gate's steps, or nil when the job is missing.
def gate_errors(jobs, errors, gate_id, gate_name, want_needs, needs_step_name)
  holders = jobs.select { |_, j| j["name"] == gate_name }.keys
  errors << "want exactly one job named '#{gate_name}' with id #{gate_id}, found #{holders}" unless holders == [gate_id]
  gate = jobs[gate_id]
  if gate.nil?
    errors << "no job #{gate_id}"
    return nil
  end
  errors << "if is #{gate["if"].inspect}, want '${{ always() }}'" unless gate["if"] == "${{ always() }}"
  errors << "needs is #{gate["needs"].inspect}, want #{want_needs}" unless Array(gate["needs"]) == want_needs
  errors << "the gate has continue-on-error" if soft?(gate)
  errors << "the gate has a strategy" if gate.key?("strategy")
  steps = steps_of(gate)
  steps.each { |s| errors << "gate step #{(s["name"] || s["uses"]).inspect} has an if: #{s["if"].inspect}" if s.key?("if") }
  errors << "a gate step has continue-on-error" if steps.any? { |s| soft?(s) }
  needs_steps = named(steps, needs_step_name)
  if needs_steps.length != 1
    errors << "want one step '#{needs_step_name}', found #{needs_steps.length}"
  else
    needs_step = needs_steps.first
    errors << "NEEDS_JSON is #{(needs_step["env"] || {})["NEEDS_JSON"].inspect}, want '${{ toJSON(needs) }}'" unless (needs_step["env"] || {})["NEEDS_JSON"] == "${{ toJSON(needs) }}"
    errors << "the needs check runs #{needs_step["run"].inspect}, want #{NEEDS_RUN.inspect}" unless needs_step["run"] == NEEDS_RUN
    download = steps.index { |s| s["uses"].to_s.start_with?("actions/download-artifact@") }
    errors << "'#{needs_step_name}' must come before the download-artifact step" if download && steps.index(needs_step) > download
  end
  steps
end

group("real Postgres gate") do |errors|
  steps = gate_errors(jobs, errors, REALPG_GATE_ID, REALPG_GATE_NAME, [REALPG_SHARDS_ID], "Every shard job succeeded")
  next if steps.nil?
  download = steps.select { |s| s["uses"].to_s.start_with?("actions/download-artifact@") }
  if download.length != 1
    errors << "want one download-artifact step, found #{download.length}"
  else
    dw = download.first["with"] || {}
    errors << "download pattern is #{dw["pattern"].inspect}, want #{"vitest-#{REALPG_LABEL}-*".inspect}" unless dw["pattern"] == "vitest-#{REALPG_LABEL}-*"
    errors << "download path is #{dw["path"].inspect}, want '${{ runner.temp }}/vitest'" unless dw["path"] == "${{ runner.temp }}/vitest"
  end
  want = {
    "Every test file ran exactly once" => "node scripts/ci/verify-vitest-shards.mjs reports --service #{REALPG_LABEL} --root \"$GITHUB_WORKSPACE/control-api\" --dir \"$RUNNER_TEMP/vitest\" --combined \"$RUNNER_TEMP/vitest-combined.json\"",
    "Every public PostgreSQL suite ran and passed" => REALPG_CENSUS_RUN,
    "Pinned suites ran and passed" => REALPG_PINNED_RUN
  }
  at = want.keys.map do |name|
    found = named(steps, name)
    if found.length != 1
      errors << "want one step '#{name}', found #{found.length}"
      next nil
    end
    errors << "the step '#{name}' runs #{found.first["run"].inspect}, want #{want[name].inspect}" unless found.first["run"] == want[name]
    steps.index(found.first)
  end
  download_at = steps.index { |s| s["uses"].to_s.start_with?("actions/download-artifact@") }
  order = [download_at, *at]
  errors << "the gate must download, check the files, then run the census, then the pins" unless order.none?(&:nil?) && order == order.sort
  pins = named(steps, "Pinned suites ran and passed").first
  if pins
    got = (pins["env"] || {})["PINNED_SUITES"]
    errors << "PINNED_SUITES is #{got.inspect}, want #{REALPG_PINNED_SUITES.inspect}" unless got == REALPG_PINNED_SUITES
  end
end

group("real Postgres shard job") do |errors|
  shards = jobs[REALPG_SHARDS_ID]
  if shards.nil?
    errors << "no job #{REALPG_SHARDS_ID}"
    next
  end
  want_name = "Real Postgres shard (${{ matrix.shard }}/${{ strategy.job-total }})"
  errors << "name is #{shards["name"].inspect}, want #{want_name.inspect}" unless shards["name"] == want_name
  strategy = shards["strategy"] || {}
  errors << "strategy.fail-fast is #{strategy["fail-fast"].inspect}, want false" unless strategy["fail-fast"] == false
  matrix = strategy["matrix"] || {}
  errors << "matrix keys are #{matrix.keys}, want [\"shard\"]" unless matrix.keys == ["shard"]
  errors << "matrix.shard is #{matrix["shard"].inspect}, want #{(1..REALPG_COUNT).to_a}" unless matrix["shard"] == (1..REALPG_COUNT).to_a
  errors << "the job has continue-on-error" if soft?(shards)
  errors << "the shard job has an if: #{shards["if"].inspect}" if shards.key?("if")
  timeout = shards["timeout-minutes"]
  errors << "timeout-minutes is #{timeout.inspect}, want an integer from 1 to 30" unless timeout.is_a?(Integer) && timeout.between?(1, 30)
  postgres = (shards["services"] || {})["postgres"] || {}
  errors << "the shard job has no Postgres 16 service, image is #{postgres["image"].inspect}" unless postgres["image"].to_s.include?("postgres:16")
  steps = steps_of(shards)
  errors << "a step has continue-on-error" if steps.any? { |s| soft?(s) }
  tests = named(steps, REALPG_TEST)
  if tests.length != 1
    errors << "want one step '#{REALPG_TEST}', found #{tests.length}"
  else
    t = tests.first
    env = t["env"] || {}
    errors << "Test env.SHARD is #{env["SHARD"].inspect}" unless env["SHARD"] == "${{ matrix.shard }}/${{ strategy.job-total }}"
    errors << "Test env.CONTROL_API_REAL_PG_REQUIRED is #{env["CONTROL_API_REAL_PG_REQUIRED"].inspect}, want '1'" unless env["CONTROL_API_REAL_PG_REQUIRED"] == "1"
    errors << "Test env.CONTROL_API_REAL_PG_ADMIN_URL is empty" if env["CONTROL_API_REAL_PG_ADMIN_URL"].to_s.empty?
    errors << "Test run is #{t["run"].inspect}, want #{REALPG_TEST_RUN.inspect}" unless t["run"] == REALPG_TEST_RUN
    errors << "the Test step has an if: #{t["if"].inspect}" if t.key?("if")
    errors << "Test working-directory is #{t["working-directory"].inspect}, want \"control-api\"" unless t["working-directory"] == "control-api"
  end
  lists = named(steps, "List test files")
  if lists.length != 1
    errors << "want one step 'List test files', found #{lists.length}"
  else
    l = lists.first
    errors << "List test files if is #{l["if"].inspect}, want 'matrix.shard == 1'" unless l["if"] == "matrix.shard == 1"
    errors << "List test files working-directory is #{l["working-directory"].inspect}, want \"control-api\"" unless l["working-directory"] == "control-api"
    errors << "List test files run is #{l["run"].inspect}, want #{REALPG_LIST_RUN.inspect}" unless l["run"] == REALPG_LIST_RUN
  end
  file_uploads = named(steps, "Upload the test file list")
  if file_uploads.length != 1
    errors << "want one step 'Upload the test file list', found #{file_uploads.length}"
  else
    errors.concat(upload_errors(file_uploads.first, "test file list upload", "matrix.shard == 1", "vitest-#{REALPG_LABEL}-files", "${{ runner.temp }}/files.json"))
  end
  uploads = named(steps, "Upload the shard report")
  if uploads.length != 1
    errors << "want one step 'Upload the shard report', found #{uploads.length}"
  else
    errors.concat(upload_errors(uploads.first, "shard report upload", "always()", "vitest-#{REALPG_LABEL}-shard-${{ matrix.shard }}-of-${{ strategy.job-total }}", "${{ runner.temp }}/report.json"))
    errors << "the shard report upload must come after '#{REALPG_TEST}'" unless tests.length == 1 && steps.index(uploads.first) > steps.index(tests.first)
  end
  gfs = named(steps, "Run gfs-controller real Postgres suites")
  if gfs.length != 1
    errors << "want one step 'Run gfs-controller real Postgres suites', found #{gfs.length}"
  else
    g = gfs.first
    errors << "the gfs-controller step if is #{g["if"].inspect}, want 'matrix.shard == 1'" unless g["if"] == "matrix.shard == 1"
    errors << "the gfs-controller step env.CONTROL_API_REAL_PG_REQUIRED is #{(g["env"] || {})["CONTROL_API_REAL_PG_REQUIRED"].inspect}, want '1'" unless (g["env"] || {})["CONTROL_API_REAL_PG_REQUIRED"] == "1"
  end
  allowed_if = [nil, "matrix.shard == 1", "always()"]
  steps.each { |s| errors << "step #{(s["name"] || s["uses"]).inspect} has an if: #{s["if"].inspect}" unless allowed_if.include?(s["if"]) }
end

# ─── Shell script syntax ───────────────────────────────────────────────────────────────────────
# The shell steps run in part jobs behind one gate that carries the check name. The gate needs
# every part, so a part added without being listed fails here instead of being ignored.
SHELL_GATE_ID = "shell-syntax-gate".freeze
SHELL_GATE_NAME = "Shell script syntax (bash -n)".freeze
SHELL_PART_COUNT = 4
SHELL_PART_NAME = /\AShell script syntax \(part (\d+)\/(\d+)\)\z/
# The parts that hold one long test and nothing else.
SHELL_ALONE = {
  3 => {
    "Test local Minikube T0/T1/T2 contract" => "bash scripts/tests/test-minikube-t2-contract.sh",
    "Test local Minikube T0/T1/T2 contract with a trailing-slash TMPDIR" => "TMPDIR=/tmp/ bash scripts/tests/test-minikube-t2-contract.sh"
  },
  4 => { "Test the switch to unified accounts" => "bash scripts/tests/test-control-api-owner-switch.sh" }
}.freeze

group("shell syntax gate") do |errors|
  parts = jobs.select { |_, j| j["name"].to_s.match?(SHELL_PART_NAME) }.keys
  want_parts = (1..SHELL_PART_COUNT).map { |k| "shell-syntax-part-#{k}" }
  errors << "the part jobs are #{parts}, want #{want_parts}" unless parts.sort == want_parts
  gate_errors(jobs, errors, SHELL_GATE_ID, SHELL_GATE_NAME, want_parts, "Every part succeeded")
end

group("shell syntax parts") do |errors|
  seen = Hash.new { |h, k| h[k] = [] }
  (1..SHELL_PART_COUNT).each do |k|
    id = "shell-syntax-part-#{k}"
    part = jobs[id]
    if part.nil?
      errors << "no job #{id}"
      next
    end
    want_name = "Shell script syntax (part #{k}/#{SHELL_PART_COUNT})"
    errors << "#{id} name is #{part["name"].inspect}, want #{want_name.inspect}" unless part["name"] == want_name
    errors << "#{id} has continue-on-error" if soft?(part)
    errors << "#{id} has an if: #{part["if"].inspect}" if part.key?("if")
    errors << "#{id} has a strategy" if part.key?("strategy")
    timeout = part["timeout-minutes"]
    errors << "#{id} timeout-minutes is #{timeout.inspect}, want an integer from 1 to 30" unless timeout.is_a?(Integer) && timeout.between?(1, 30)
    steps = steps_of(part)
    checkout, node = steps[0] || {}, steps[1] || {}
    errors << "#{id} does not start with a full-history checkout" unless checkout["uses"].to_s.start_with?("actions/checkout@") && (checkout["with"] || {})["fetch-depth"] == 0
    errors << "#{id} does not set up Node from .nvmrc second" unless node["uses"].to_s.start_with?("actions/setup-node@") && (node["with"] || {})["node-version-file"] == ".nvmrc"
    steps.each do |s|
      errors << "#{id} step #{(s["name"] || s["uses"]).inspect} has an if: #{s["if"].inspect}" if s.key?("if")
      errors << "#{id} step #{(s["name"] || s["uses"]).inspect} has continue-on-error" if soft?(s)
      seen[s["name"]] << id if s["name"]
    end
    tests = steps.drop(2).map { |s| s["name"] }
    errors << "#{id} has no steps after its setup" if tests.empty?
    if (alone = SHELL_ALONE[k])
      errors << "#{id} steps are #{tests}, want #{alone.keys}" unless tests == alone.keys
      alone.each { |name, run| errors << "#{id} '#{name}' runs #{named(steps, name).map { |s| s["run"] }}" unless named(steps, name).map { |s| s["run"] } == [run] }
    end
  end
  seen.each { |name, ids| errors << "step '#{name}' is in #{ids}, want exactly one part" unless ids.length == 1 }
  bash_n = seen["Run bash -n on all .sh files"]
  errors << "'Run bash -n on all .sh files' is in #{bash_n}, want shell-syntax-part-1" unless bash_n == ["shell-syntax-part-1"]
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

run_check() { RUBYOPT=--disable=gems ruby -ryaml "$WORK/check.rb" "$@"; }

# ─── The font steps, run against stub commands ──────────────────────────────────────────────────
# The pins above fix the text of the font cache key step and the font step; this runs that text.
# It takes both run texts from mcp-host-shards, points the font step's two system paths (the
# Ubuntu sources file and apt's archive directory) into a scratch root, and runs each under this
# bash with sudo, timeout, apt-get, dpkg and dpkg-query replaced by stubs that log their calls.
STUBS="$WORK/stubs"
FAKE="$WORK/fake"
export FAKE
mkdir -p "$STUBS"
cat >"$STUBS/sudo" <<'EOF'
#!/usr/bin/env bash
exec "$@"
EOF
cat >"$STUBS/timeout" <<'EOF'
#!/usr/bin/env bash
# timeout -k <grace> <deadline> <command>...: logs its bounds and the command it bounds, and
# fails with 124 (the deadline) while $FAKE/deadlines counts above zero.
echo "timeout $1 $2 $3 $4 $5" >>"$FAKE/calls"
shift 3
left="$(cat "$FAKE/deadlines")"
if [ "$left" -gt 0 ]; then
  echo $((left - 1)) >"$FAKE/deadlines"
  exit 124
fi
exec "$@"
EOF
cat >"$STUBS/apt-get" <<'EOF'
#!/usr/bin/env bash
# update succeeds and clean empties the archive directory. An install fails with $APT_STATUS
# when it is set. A --download-only install puts the packages the fonts need into the archive
# directory, and any other install marks the font packages it names installed.
echo "apt-get $*" >>"$FAKE/calls"
case "$1" in
  update) exit 0 ;;
  clean) rm -f "$FAKE/archives"/*.deb; exit 0 ;;
esac
[ -z "${APT_STATUS:-}" ] || exit "$APT_STATUS"
case " $* " in
  *" --download-only "*)
    for pkg in fonts-noto-cjk fonts-noto-core fonts-noto-mono; do echo "$pkg" >"$FAKE/archives/${pkg}_1_all.deb"; done
    exit 0
    ;;
esac
for arg in "$@"; do
  case "$arg" in fonts-*) touch "$FAKE/installed/$arg" ;; esac
done
EOF
cat >"$STUBS/dpkg" <<'EOF'
#!/usr/bin/env bash
# dpkg -i <file>...: marks each package installed. A missing file, or one whose content is
# "corrupt", fails the call.
echo "dpkg $*" >>"$FAKE/calls"
[ "$1" = -i ] || exit 2
shift
status=0
for deb in "$@"; do
  if [ ! -f "$deb" ] || [ "$(cat "$deb")" = corrupt ]; then
    echo "dpkg: error processing archive $deb" >&2
    status=1
    continue
  fi
  name="$(basename "$deb")"
  touch "$FAKE/installed/${name%%_*}"
done
exit "$status"
EOF
cat >"$STUBS/dpkg-query" <<'EOF'
#!/usr/bin/env bash
# dpkg-query -W -f=<format> <package>: the status of the package named last.
for pkg in "$@"; do :; done
if [ -e "$FAKE/installed/$pkg" ]; then
  printf 'install ok installed'
else
  echo "dpkg-query: no packages found matching $pkg" >&2
  exit 1
fi
EOF
chmod +x "$STUBS"/*

cat >"$WORK/font-steps.rb" <<'RUBY'
require "yaml"
workflow, root, key_out, font_out = ARGV
steps = YAML.load_file(workflow).dig("jobs", "mcp-host-shards", "steps") || []
run_of = lambda do |name|
  step = steps.find { |s| s["name"] == name }
  abort "no step '#{name}' in mcp-host-shards" unless step
  step["run"].to_s
end
File.write(key_out, run_of.call("Name the mcp-host font cache"))
run = run_of.call("Install the mcp-host image fonts")
{ "/etc/apt/sources.list.d/ubuntu.sources" => "#{root}/ubuntu.sources", "/var/cache/apt/archives" => "#{root}/archives" }.each do |path, fake|
  abort "the font step does not name #{path}" unless run.include?(path)
  run = run.gsub(path, fake)
end
File.write(font_out, run)
RUBY

# A runner image that has fonts-dejavu-core, as ubuntu-24.04 does. With `cached`, the restore
# step found the three packages the image lacks.
new_root() {
  rm -rf "$FAKE"
  mkdir -p "$FAKE/archives" "$FAKE/installed"
  echo 'Types: deb' >"$FAKE/ubuntu.sources"
  echo 0 >"$FAKE/deadlines"
  : >"$FAKE/calls"
  : >"$FAKE/output"
  touch "$FAKE/installed/fonts-dejavu-core"
  if [ "${1:-}" = cached ]; then
    mkdir -p "$FAKE/debs"
    for pkg in fonts-noto-cjk fonts-noto-core fonts-noto-mono; do echo "$pkg" >"$FAKE/debs/${pkg}_1_all.deb"; done
  fi
}

# run_font_step <cache-hit> [apt status]: sets step_status, step_out and calls.
run_font_step() {
  step_status=0
  step_out="$(PATH="$STUBS:$PATH" FONT_CACHE_HIT="$1" FONT_DEBS="$FAKE/debs" GITHUB_OUTPUT="$FAKE/output" APT_STATUS="${2:-}" \
    "$BASH" --noprofile --norc -eo pipefail "$WORK/font-step.sh" 2>&1)" || step_status=$?
  calls="$(cat "$FAKE/calls")"
}

# want <problem> <command>...: records the problem when the command fails.
want() {
  local problem="$1"
  shift
  "$@" || problems="$problems $problem;"
}
count_of() { grep -cF -- "$1" <<<"$2" || true; }
has() { grep -qF -- "$1" <<<"$2"; }
lacks() { ! grep -qF -- "$1" <<<"$2"; }
fonts_in_place() { [ -e "$FAKE/installed/fonts-dejavu-core" ] && [ -e "$FAKE/installed/fonts-noto-core" ] && [ -e "$FAKE/installed/fonts-noto-cjk" ]; }
saves() { grep -qx 'save=true' "$FAKE/output"; }
# The file names the step left for the save step, in order (a missing directory lists as *).
kept_for_cache() {
  local deb names=""
  for deb in "$FAKE/debs"/*; do names="$names${deb##*/} "; done
  echo "$names"
}
keeps_nothing() { ! saves; }
mirror_install() { grep -qx 'apt-get install -o Dir::Etc::sourcelist=[^ ]* -o Dir::Etc::sourceparts=- -y --no-install-recommends fonts-dejavu-core fonts-noto-core fonts-noto-cjk' <<<"$calls"; }
no_mirror_install() { ! mirror_install; }
report_font() {
  if [ -z "$problems" ]; then
    echo "ok   - font step: $1"
  else
    echo "FAIL - font step: $1:$problems"
    font_failed=1
  fi
  problems=""
}

# font_behaviour <workflow>: runs every case; prints ok/FAIL per case and fails on any FAIL.
font_behaviour() {
  local hit cached_debs
  font_failed=0
  problems=""
  if ! RUBYOPT=--disable=gems ruby "$WORK/font-steps.rb" "$1" "$FAKE" "$WORK/key-step.sh" "$WORK/font-step.sh" >"$WORK/font-steps.err" 2>&1; then
    echo "FAIL - font step: $(cat "$WORK/font-steps.err")"
    return 1
  fi
  cached_debs="dpkg -i $FAKE/debs/fonts-noto-cjk_1_all.deb $FAKE/debs/fonts-noto-core_1_all.deb $FAKE/debs/fonts-noto-mono_1_all.deb"

  new_root
  out="$(ImageOS=ubuntu24 RUNNER_ARCH=X64 GITHUB_OUTPUT="$FAKE/output" "$BASH" --noprofile --norc -eo pipefail "$WORK/key-step.sh" 2>&1)" || problems="$problems exited non-zero: $out;"
  want "wrote $(cat "$FAKE/output"), want key=mcp-host-fonts-v1-ubuntu24-X64-fonts-dejavu-core+fonts-noto-core+fonts-noto-cjk" \
    grep -qx 'key=mcp-host-fonts-v1-ubuntu24-X64-fonts-dejavu-core+fonts-noto-core+fonts-noto-cjk' "$FAKE/output"
  report_font "the cache key names the Ubuntu release, the architecture and the packages"

  new_root
  if (unset ImageOS; RUNNER_ARCH=X64 GITHUB_OUTPUT="$FAKE/output" "$BASH" --noprofile --norc -eo pipefail "$WORK/key-step.sh") >/dev/null 2>&1; then
    problems="$problems exited 0;"
  fi
  want "wrote a key: $(cat "$FAKE/output")" lacks 'key=' "$(cat "$FAKE/output")"
  report_font "the cache key step fails without ImageOS"

  new_root cached
  run_font_step true
  want "exited $step_status, want 0" [ "$step_status" = 0 ]
  want "did not dpkg -i the cached packages" has "$cached_debs" "$calls"
  want "ran apt-get" lacks "apt-get" "$calls"
  want "warned" lacks "::warning::" "$step_out"
  want "asked the save step to run" keeps_nothing
  want "left a font package uninstalled" fonts_in_place
  report_font "a cache hit installs the cached packages with dpkg, without the apt mirror"

  new_root cached
  echo corrupt >"$FAKE/debs/fonts-noto-cjk_1_all.deb"
  run_font_step true
  want "exited $step_status, want 0" [ "$step_status" = 0 ]
  want "warned $(count_of '::warning::' "$step_out") times, want once" [ "$(count_of '::warning::' "$step_out")" = 1 ]
  want "did not download under the deadline" has "timeout -k 10 150 apt-get install" "$calls"
  want "did not install from the mirror" mirror_install
  want "asked the save step to run" keeps_nothing
  want "left a font package uninstalled" fonts_in_place
  report_font "a cached package that dpkg cannot install falls back to the mirror with a warning"

  new_root cached
  rm "$FAKE/installed/fonts-dejavu-core"
  run_font_step true
  want "exited $step_status, want 0" [ "$step_status" = 0 ]
  want "did not name the missing package" has "fonts-dejavu-core is not installed." "$step_out"
  want "warned $(count_of '::warning::' "$step_out") times, want once" [ "$(count_of '::warning::' "$step_out")" = 1 ]
  want "did not install from the mirror" mirror_install
  want "asked the save step to run" keeps_nothing
  want "left a font package uninstalled" fonts_in_place
  report_font "a cache that lacks a package falls back to the mirror with a warning"

  for hit in '' false; do
    new_root
    echo stray >"$FAKE/archives/stray_1_all.deb"
    run_font_step "$hit"
    want "exited $step_status, want 0" [ "$step_status" = 0 ]
    want "did not download under the deadline" has "timeout -k 10 150 apt-get install" "$calls"
    want "ran dpkg" lacks "dpkg " "$calls"
    want "warned" lacks "::warning::" "$step_out"
    want "did not install from the mirror" mirror_install
    want "left a font package uninstalled" fonts_in_place
    want "did not ask the save step to run" saves
    want "kept '$(kept_for_cache)' for the cache, want only the downloaded packages" \
      [ "$(kept_for_cache)" = "fonts-noto-cjk_1_all.deb fonts-noto-core_1_all.deb fonts-noto-mono_1_all.deb " ]
    report_font "a miss (cache-hit '$hit') downloads, installs and keeps only what it downloaded for the cache"
  done

  new_root
  echo 2 >"$FAKE/deadlines"
  run_font_step ''
  want "exited $step_status, want 0" [ "$step_status" = 0 ]
  want "ran $(count_of 'timeout -k 10 150' "$calls") download attempts, want 3" [ "$(count_of 'timeout -k 10 150' "$calls")" = 3 ]
  want "warned $(count_of '::warning::' "$step_out") times, want twice" [ "$(count_of '::warning::' "$step_out")" = 2 ]
  want "did not ask the save step to run" saves
  report_font "a download that misses its deadline twice is retried and succeeds"

  new_root
  echo 3 >"$FAKE/deadlines"
  run_font_step ''
  want "exited $step_status, want 1" [ "$step_status" = 1 ]
  want "reported $(count_of '::error::' "$step_out") errors, want 1" [ "$(count_of '::error::' "$step_out")" = 1 ]
  want "installed after the failed download" no_mirror_install
  want "asked the save step to run" keeps_nothing
  report_font "a download that misses its deadline 3 times fails the step"

  new_root
  run_font_step '' 100
  want "exited $step_status, want apt's 100" [ "$step_status" = 100 ]
  want "ran $(count_of 'timeout -k 10 150' "$calls") download attempts, want 1" [ "$(count_of 'timeout -k 10 150' "$calls")" = 1 ]
  want "warned" lacks "::warning::" "$step_out"
  report_font "an apt failure other than the deadline fails the step at once"

  return "$font_failed"
}

# A caller supplying a single workflow still checks only that file.
scheduler="$REPO_ROOT/.github/workflows/desktop-scheduler-stall.yml"
if [ "$#" -gt 0 ]; then scheduler=; fi
if ! run_check "$WORKFLOW" ${scheduler:+"$scheduler"}; then
  echo "FAIL - $WORKFLOW breaks the sharded test gate rules above" >&2
  exit 1
fi
if ! font_behaviour "$WORKFLOW"; then
  echo "FAIL - the mcp-host font steps in $WORKFLOW do not behave as above" >&2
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
# Block forms: a String replacement would read the backslashes in a job's shell text as
# back-references.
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

mutation 'Desktop without Ubuntu sources' 'desktop-app-shards must select Ubuntu sources' desktop-app-shards 'bash scripts/ci/use-ubuntu-apt-sources.sh' 'true'
mutation 'Profile UI without Ubuntu sources' 'test must select Ubuntu sources' test 'bash scripts/ci/use-ubuntu-apt-sources.sh' 'true'

# A font install must never depend on other APT sources on the runner.
mutation 'font step includes unrelated apt sources' 'the font step run is' mcp-host-shards ' -o Dir::Etc::sourceparts=-' ''
# shellcheck disable=SC2016 # the workflow text holds a literal Bash array expansion.
mutation 'font install drops the selected sources' 'the font step run is' mcp-host-shards 'sudo apt-get install "${apt_sources[@]}"' 'sudo apt-get install'

# mcp-host font install: a slow apt mirror must fail the step inside its own budget.
mutation 'font step without a timeout' 'the font step timeout-minutes is nil' mcp-host-shards $'        id: fonts\n        timeout-minutes: 10\n' $'        id: fonts\n'
mutation 'font step timeout as long as the job' 'the font step timeout-minutes is 20, want an integer from 1 to half' mcp-host-shards $'        id: fonts\n        timeout-minutes: 10\n' $'        id: fonts\n        timeout-minutes: 20\n'
mutation 'font step timeout shorter than its attempts' 'the font step timeout-minutes 7 ends before 3 attempts of 150+10 s' mcp-host-shards $'        id: fonts\n        timeout-minutes: 10\n' $'        id: fonts\n        timeout-minutes: 7\n'
mutation 'font download without a deadline' 'the font step run is' mcp-host-shards 'sudo timeout -k 10 150 apt-get install' 'sudo apt-get install'
# shellcheck disable=SC2016 # the workflow text holds a literal $status.
mutation 'font download retried on any apt failure' 'the font step run is' mcp-host-shards $'            if [ "$status" -ne 124 ] && [ "$status" -ne 137 ]; then\n              exit "$status"\n            fi\n' ''
mutation 'font step skipped' 'the font step has an if: false' mcp-host-shards $'      - name: Install the mcp-host image fonts\n' $'      - name: Install the mcp-host image fonts\n        if: false\n'

# mcp-host font cache: the steps around the install.
mutation 'font cache key step skipped' 'the font cache key step has an if: false' mcp-host-shards $'      - name: Name the mcp-host font cache\n' $'      - name: Name the mcp-host font cache\n        if: false\n'
mutation 'font cache restore skipped' 'the font cache restore has an if: false' mcp-host-shards $'      - name: Restore the mcp-host font packages\n' $'      - name: Restore the mcp-host font packages\n        if: false\n'
mutation 'font cache restore by tag' 'the font cache restore uses "actions/cache/restore@v5"' mcp-host-shards 'uses: actions/cache/restore@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0' 'uses: actions/cache/restore@v5'
mutation 'font cache restore with a 10-minute stall' 'the font cache restore env is' mcp-host-shards "SEGMENT_DOWNLOAD_TIMEOUT_MINS: '1'" "SEGMENT_DOWNLOAD_TIMEOUT_MINS: '10'"
mutation 'font cache restore by key prefix' 'the font cache restore with is' mcp-host-shards $'          key: ${{ steps.font-cache-key.outputs.key }}\n\n      # On a cache hit' $'          key: ${{ steps.font-cache-key.outputs.key }}\n          restore-keys: mcp-host-fonts-\n\n      # On a cache hit'
# shellcheck disable=SC2016 # the workflow text holds a literal expression.
mutation 'font step does not read the cache result' 'the font step env is' mcp-host-shards 'FONT_CACHE_HIT: ${{ steps.font-cache.outputs.cache-hit }}' "FONT_CACHE_HIT: 'false'"
mutation 'font step renamed away from the save condition' 'the font step id is "font-install"' mcp-host-shards $'        id: fonts\n' $'        id: font-install\n'
mutation 'font cache saved from the merge queue' 'the font cache save if is' mcp-host-shards "if: steps.fonts.outputs.save == 'true' && github.event_name != 'merge_group'" "if: steps.fonts.outputs.save == 'true'"
mutation 'font cache saved after a failed install' 'the font cache save if is' mcp-host-shards "if: steps.fonts.outputs.save == 'true' && github.event_name != 'merge_group'" "if: always() && steps.fonts.outputs.save == 'true' && github.event_name != 'merge_group'"
mutation 'font cache saved to another path' 'the font cache save with is' mcp-host-shards $'        uses: actions/cache/save@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0\n        with:\n          path: ${{ runner.temp }}/mcp-host-fonts\n' $'        uses: actions/cache/save@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0\n        with:\n          path: ${{ runner.temp }}/fonts\n'
mutation 'a font cache restore ahead of its key' 'the font steps must run in the order' mcp-host-shards $'      - name: Name the mcp-host font cache\n        id: font-cache-key\n' $'      - name: Restore the mcp-host font packages\n        id: font-cache-early\n        uses: actions/cache/restore@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0\n\n      - name: Name the mcp-host font cache\n        id: font-cache-key\n'

# mcp-host font steps run against stubs: each mutation edits the step text and must make a case
# of font_behaviour fail, apart from the text pin above.
behaviour_mutation() { # <name> <expected FAIL line substring> <old> <new>
  local name="$1" want="$2" old="$3" new="$4" out
  if ! out="$(RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$WORKFLOW" "$WORK/mutated.yml" mcp-host-shards "$old" "$new" 2>&1)"; then
    echo "FAIL - behaviour mutation '$name' did not apply: $out" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
    return
  fi
  if font_behaviour "$WORK/mutated.yml" >"$WORK/mutated.out" 2>&1; then
    echo "FAIL - behaviour mutation '$name' passed the font step cases" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  elif ! grep -F -- "FAIL - font step: " "$WORK/mutated.out" | grep -qF -- "$want"; then
    echo "FAIL - behaviour mutation '$name' failed another case, want '$want': $(grep -F 'FAIL - ' "$WORK/mutated.out" | head -3)" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  else
    echo "ok   - behaviour mutation '$name' fails with '$want'"
  fi
}
# shellcheck disable=SC2016 # the workflow text holds literal shell expansions.
behaviour_mutation 'a cache hit that installs nothing' 'a cache hit installs the cached packages with dpkg, without the apt mirror: did not dpkg -i the cached packages' \
  'if sudo dpkg -i "$FONT_DEBS"/*.deb && fonts_installed; then' 'if true; then'
# shellcheck disable=SC2016
behaviour_mutation 'a cached install trusted without the package check' 'a cache that lacks a package falls back to the mirror with a warning: did not name the missing package; warned 0 times, want once' \
  'if sudo dpkg -i "$FONT_DEBS"/*.deb && fonts_installed; then' 'if sudo dpkg -i "$FONT_DEBS"/*.deb; then'
behaviour_mutation 'a failed cached install skips the download' 'a cached package that dpkg cannot install falls back to the mirror with a warning: warned 0 times, want once; did not download' \
  $'            echo "::warning::The cached font packages did not install. Downloading them from the apt mirror instead."\n' $'            exit 0\n'
behaviour_mutation 'a failed cached install fails the step' 'a cached package that dpkg cannot install falls back to the mirror with a warning: exited 1, want 0' \
  $'            echo "::warning::The cached font packages did not install. Downloading them from the apt mirror instead."\n' $'            exit 1\n'
behaviour_mutation 'a failed cached install falls back silently' 'a cached package that dpkg cannot install falls back to the mirror with a warning: warned 0 times, want once;' \
  $'            echo "::warning::The cached font packages did not install. Downloading them from the apt mirror instead."\n' ''
# shellcheck disable=SC2016
behaviour_mutation 'a miss keeps nothing for the cache' "a miss (cache-hit '') downloads, installs and keeps only what it downloaded for the cache: did not ask the save step to run" \
  $'              echo "save=true" >>"$GITHUB_OUTPUT"\n' ''
# shellcheck disable=SC2016
behaviour_mutation 'a failed cached install saves again' 'a cached package that dpkg cannot install falls back to the mirror with a warning: asked the save step to run' \
  $'          if [ "$FONT_CACHE_HIT" != true ]; then\n            shopt -s nullglob\n' $'          if true; then\n            shopt -s nullglob\n'
behaviour_mutation 'the cache keeps what apt already had' "a miss (cache-hit '') downloads, installs and keeps only what it downloaded for the cache: kept 'fonts-noto-cjk_1_all.deb fonts-noto-core_1_all.deb fonts-noto-mono_1_all.deb stray_1_all.deb '" \
  $'          sudo apt-get clean\n' ''
# shellcheck disable=SC2016
behaviour_mutation 'a cache hit counted only from cache-hit false' "a miss (cache-hit '') downloads" \
  'if [ "$FONT_CACHE_HIT" = true ]; then' 'if [ "$FONT_CACHE_HIT" != false ]; then'
# shellcheck disable=SC2016
behaviour_mutation 'a cache key without the Ubuntu release' 'the cache key names the Ubuntu release, the architecture and the packages: wrote' \
  'key=mcp-host-fonts-v1-$ImageOS-$RUNNER_ARCH-' 'key=mcp-host-fonts-v1-$RUNNER_ARCH-'

# Real Postgres integration: the gate and its shard job.
mutation 'real Postgres gate without if: always()' "if is nil, want '\${{ always() }}'" control-api-migration-gate $'    if: ${{ always() }}\n' ''
mutation 'real Postgres gate needs another job' 'want ["control-api-migration"]' control-api-migration-gate $'    needs: control-api-migration\n' $'    needs: [control-api-migration, control-api-shards]\n'
mutation 'the real Postgres gate name on the shard job' "want exactly one job named 'Real Postgres integration (Postgres 16)'" control-api-migration 'name: Real Postgres shard (${{ matrix.shard }}/${{ strategy.job-total }})' 'name: Real Postgres integration (Postgres 16)'
mutation 'real Postgres shards fail fast' 'strategy.fail-fast is true' control-api-migration 'fail-fast: false' 'fail-fast: true'
mutation 'real Postgres with four shards' 'matrix.shard is [1, 2, 3, 4]' control-api-migration 'shard: [1, 2, 3, 4, 5, 6, 7]' 'shard: [1, 2, 3, 4]'
mutation 'continue-on-error on the real Postgres shards' 'the job has continue-on-error' control-api-migration $'    timeout-minutes: 20\n' $'    timeout-minutes: 20\n    continue-on-error: true\n'
mutation 'real Postgres shards without the required flag' 'Test env.CONTROL_API_REAL_PG_REQUIRED is nil' control-api-migration $'          CONTROL_API_REAL_PG_REQUIRED: \'1\'\n          TASK106_R61_B1_DEV_SOURCE_DIR' '          TASK106_R61_B1_DEV_SOURCE_DIR'
# shellcheck disable=SC2016 # the workflow text holds a literal $SHARD.
mutation 'real Postgres run without --shard' 'Test run is' control-api-migration 'npm test -- --run realPostgres --shard="$SHARD" \' 'npm test -- --run realPostgres \'
mutation 'skipped real Postgres tests no longer fail a shard' 'Test run is' control-api-migration $'          if grep -Eq \'(Test Files|Tests).*([1-9][0-9]*) skipped\' "$normalized_log"; then\n            echo \'real-Postgres control-api lane reported skipped tests\' >&2\n            exit 1\n          fi\n' ''
# shellcheck disable=SC2016 # the workflow text holds a literal ${exclude_args[@]}.
mutation 'real Postgres file list without the private exclusions' 'List test files run is' control-api-migration 'files.json" realPostgres "${exclude_args[@]}"' 'files.json" realPostgres'
mutation 'real Postgres shard report uploaded only on success' 'shard report upload if is nil' control-api-migration $'      - name: Upload the shard report\n        if: always()\n' $'      - name: Upload the shard report\n'
mutation 'gfs-controller real Postgres suites skipped' 'the gfs-controller step if is false' control-api-migration $'      - name: Run gfs-controller real Postgres suites\n        if: matrix.shard == 1\n' $'      - name: Run gfs-controller real Postgres suites\n        if: false\n'
mutation 'real Postgres download picks up the control-api reports' 'download pattern is "vitest-control-api-*"' control-api-migration-gate 'pattern: vitest-realpg-control-api-*' 'pattern: vitest-control-api-*'
mutation 'real Postgres reports under the control-api label' "the step 'Every test file ran exactly once' runs" control-api-migration-gate '--service realpg-control-api' '--service control-api'
mutation 'a download before the real Postgres needs check' 'must come before the download-artifact step' control-api-migration-gate $'      - name: Every shard job succeeded\n' $'      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4\n        with:\n          pattern: vitest-realpg-control-api-*\n          path: ${{ runner.temp }}/vitest\n      - name: Every shard job succeeded\n'
mutation 'if: false on the census step' 'has an if: false' control-api-migration-gate $'      - name: Every public PostgreSQL suite ran and passed\n' $'      - name: Every public PostgreSQL suite ran and passed\n        if: false\n'
mutation 'a real Postgres pin dropped' 'PINNED_SUITES is' control-api-migration-gate $'            db.codexSubscriptionConnection.realPostgres.integration.test.ts\n' ''

# Shell script syntax: the gate and its parts.
mutation 'shell gate without if: always()' "if is nil, want '\${{ always() }}'" shell-syntax-gate $'    if: ${{ always() }}\n' ''
mutation 'shell gate misses a part' 'needs is ["shell-syntax-part-1", "shell-syntax-part-2", "shell-syntax-part-3"]' shell-syntax-gate 'needs: [shell-syntax-part-1, shell-syntax-part-2, shell-syntax-part-3, shell-syntax-part-4]' 'needs: [shell-syntax-part-1, shell-syntax-part-2, shell-syntax-part-3]'
mutation 'a fifth shell part the gate does not need' 'the part jobs are' shell-syntax-part-3 $'        run: bash scripts/tests/test-minikube-t2-contract.sh\n' $'        run: bash scripts/tests/test-minikube-t2-contract.sh\n\n  shell-syntax-part-5:\n    name: Shell script syntax (part 5/5)\n    runs-on: ubuntu-latest\n    timeout-minutes: 20\n    steps:\n      - run: bash scripts/tests/test-new.sh\n'
mutation 'the shell gate name on a part' "want exactly one job named 'Shell script syntax (bash -n)'" shell-syntax-part-1 'name: Shell script syntax (part 1/4)' 'name: Shell script syntax (bash -n)'
mutation 'continue-on-error on a shell part' 'shell-syntax-part-2 has continue-on-error' shell-syntax-part-2 $'    timeout-minutes: 20\n' $'    timeout-minutes: 20\n    continue-on-error: true\n'
mutation 'an if on a shell part' 'shell-syntax-part-3 has an if:' shell-syntax-part-3 $'    timeout-minutes: 20\n' $'    timeout-minutes: 20\n    if: github.event_name == \'push\'\n'
mutation 'a shell step skipped' 'has an if: false' shell-syntax-part-1 $'      - name: Run bash -n on all .sh files\n' $'      - name: Run bash -n on all .sh files\n        if: false\n'
mutation 'another step beside the Minikube contract' 'shell-syntax-part-3 steps are' shell-syntax-part-3 $'        run: bash scripts/tests/test-minikube-t2-contract.sh\n' $'        run: bash scripts/tests/test-minikube-t2-contract.sh\n\n      - name: Test the image manifest\n        run: bash scripts/tests/test-images-manifest.sh\n'
mutation 'another step beside the switch to unified accounts' 'shell-syntax-part-4 steps are' shell-syntax-part-4 $'        run: bash scripts/tests/test-control-api-owner-switch.sh\n' $'        run: bash scripts/tests/test-control-api-owner-switch.sh\n\n      - name: Test something else\n        run: bash scripts/tests/test-images-manifest.sh\n'
mutation 'the trailing-slash TMPDIR contract step dropped' "shell-syntax-part-3 'Test local Minikube T0/T1/T2 contract with a trailing-slash TMPDIR' runs []" shell-syntax-part-3 $'      - name: Test local Minikube T0/T1/T2 contract with a trailing-slash TMPDIR\n        # macOS gives TMPDIR a trailing slash, so "${TMPDIR:-/tmp}/x" holds an\n        # interior "//"; run the contract suite in that shape too (#1942).\n        run: TMPDIR=/tmp/ bash scripts/tests/test-minikube-t2-contract.sh\n' ''
mutation 'a shell part without full history' 'does not start with a full-history checkout' shell-syntax-part-2 'fetch-depth: 0' 'fetch-depth: 1'
mutation 'shell gate step softened' 'a gate step has continue-on-error' shell-syntax-gate $'      - name: Every part succeeded\n' $'      - name: Every part succeeded\n        continue-on-error: true\n'
mutation 'concurrency never cancels' 'concurrency cancel-in-progress is' - $'cancel-in-progress: ${{ github.event_name == \'pull_request\' }}' 'cancel-in-progress: false'
mutation 'concurrency cancels everything' 'concurrency cancel-in-progress is' - $'cancel-in-progress: ${{ github.event_name == \'pull_request\' }}' 'cancel-in-progress: true'
mutation 'concurrency block removed' 'no workflow-level concurrency block' - $'concurrency:\n  group: ${{ github.event_name == \'pull_request\' && format(\'{0}-pr-{1}\', github.workflow, github.event.pull_request.number) || format(\'{0}-{1}\', github.workflow, github.run_id) }}\n  cancel-in-progress: ${{ github.event_name == \'pull_request\' }}\n' ''
mutation 'pushes to main share a group' 'concurrency group is' - $'|| format(\'{0}-{1}\', github.workflow, github.run_id) }}' $'|| \'ci-main\' }}'

if [ "$MUTATIONS_FAILED" -ne 0 ]; then
  echo "FAIL - $MUTATIONS_FAILED mutation case(s) did not behave" >&2
  exit 1
fi
