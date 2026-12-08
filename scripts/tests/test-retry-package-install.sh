#!/usr/bin/env bash
# Pins scripts/ci/retry-package-install.sh and the workflow steps that install packages from the
# runner's Ubuntu mirror through it. The check fails when:
#   1. the script, run against a stub command, does not return 0 after a command that fails
#      twice and then succeeds (with one ::warning:: per failure), does not stop after 3 attempts
#      with the command's own exit status and one ::error::, retries a command that succeeded,
#      or accepts a call without a command;
#   2. a step in .github/workflows/*.yml runs `apt-get install` or `playwright install
#      --with-deps` without the script. The mcp-host font step is exempt: its own bounded loop
#      is pinned by test-ci-vitest-shard-gates.sh;
#   3. the required Repo hygiene job stops running this test as a plain step.
#
# Usage: test-retry-package-install.sh
# It checks the repository's files, then applies mutations to copies of the workflows and
# requires the check to fail on each one with its own message.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
SCRIPT="$REPO_ROOT/scripts/ci/retry-package-install.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0
fail() { echo "FAIL - $*" >&2; failures=$((failures + 1)); }
pass() { echo "ok - $*"; }

# ── 1. behaviour against a stub command ─────────────────────────────────────
# The stub fails with exit 100 (apt's "Unable to fetch some archives") until it has been
# called $FAILS_BEFORE_SUCCESS times, counting calls in $COUNTER.
cat > "$WORK/stub-install" <<'EOF'
#!/usr/bin/env bash
n=$(( $(cat "$COUNTER" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$COUNTER"
[ "$n" -gt "$FAILS_BEFORE_SUCCESS" ] && exit 0
echo "E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?" >&2
exit 100
EOF
chmod +x "$WORK/stub-install"

run_case() { # <fails-before-success>; sets status, calls, out
  rm -f "$WORK/counter"
  status=0
  out="$(COUNTER="$WORK/counter" FAILS_BEFORE_SUCCESS="$1" APT_RETRY_PAUSE_SECONDS=0 \
    bash "$SCRIPT" "$WORK/stub-install" --with-deps chromium 2>&1)" || status=$?
  calls="$(cat "$WORK/counter" 2>/dev/null || echo 0)"
}
count() { printf '%s\n' "$out" | grep -c -- "$1" || true; }

run_case 0
if [ "$status" = 0 ] && [ "$calls" = 1 ] && [ "$(count '::warning::')" = 0 ]; then
  pass 'a command that succeeds runs once, without a warning'
else
  fail "a command that succeeds: status $status, $calls calls, output: $out"
fi

run_case 2
if [ "$status" = 0 ] && [ "$calls" = 3 ] && [ "$(count '::warning::')" = 2 ] && [ "$(count '::error::')" = 0 ]; then
  pass 'a command that fails twice then succeeds ends green after 3 calls and 2 warnings'
else
  fail "fails twice then succeeds: status $status, $calls calls, output: $out"
fi

run_case 99
if [ "$status" = 100 ] && [ "$calls" = 3 ] && [ "$(count '::warning::')" = 2 ] && [ "$(count '::error::')" = 1 ]; then
  pass 'a command that keeps failing stops after 3 calls with its own exit status and one error'
else
  fail "keeps failing: status $status (want 100), $calls calls (want 3), output: $out"
fi

status=0
bash "$SCRIPT" >/dev/null 2>&1 || status=$?
if [ "$status" = 2 ]; then
  pass 'a call without a command is a usage error'
else
  fail "a call without a command exited $status, want 2"
fi

# ── 2. and 3. workflow wiring ───────────────────────────────────────────────
cat > "$WORK/check.rb" <<'EOF'
require 'yaml'
workflows_dir, ci_public = ARGV
HELPER = 'scripts/ci/retry-package-install.sh'
EXEMPT = ['Install the mcp-host image fonts']
INSTALL = /apt-get install|playwright install --with-deps/
problems = []
Dir[File.join(workflows_dir, '*.yml')].sort.each do |path|
  doc = YAML.safe_load(File.read(path), aliases: true) || {}
  (doc['jobs'] || {}).each do |job_id, job|
    (job['steps'] || []).each do |step|
      run = step['run'].to_s
      next unless run =~ INSTALL
      next if EXEMPT.include?(step['name'])
      run.each_line do |line|
        next unless line =~ INSTALL
        next if line.include?(HELPER)
        problems << "#{File.basename(path)} job #{job_id} step '#{step['name']}' installs without #{HELPER}: #{line.strip}"
      end
    end
  end
end
doc = YAML.safe_load(File.read(ci_public), aliases: true)
hygiene = (doc.dig('jobs', 'repo-hygiene', 'steps') || [])
runs_test = hygiene.any? do |s|
  s['run'].to_s.strip == 'bash scripts/tests/test-retry-package-install.sh' && !s.key?('if') && !s.key?('continue-on-error')
end
problems << 'the Repo hygiene job does not run scripts/tests/test-retry-package-install.sh as a plain step' unless runs_test
if problems.empty?
  puts 'workflow wiring: ok'
else
  problems.each { |p| warn p }
  exit 1
end
EOF
run_check() { RUBYOPT=--disable=gems ruby "$WORK/check.rb" "$1" "$2"; }

if run_check "$REPO_ROOT/.github/workflows" "$REPO_ROOT/.github/workflows/ci-public.yml"; then
  pass 'every mirror install step in the workflows runs through the script'
else
  fail 'the repository workflows'
fi

# Each mutation edits a copy of the workflows and must make the check fail with its message.
mutation() { # <name> <expected message> <file> <from> <to>
  local name="$1" expect="$2" file="$3" from="$4" to="$5" copy="$WORK/wf" out
  rm -rf "$copy"; cp -R "$REPO_ROOT/.github/workflows" "$copy"
  if ! FROM="$from" TO="$to" RUBYOPT=--disable=gems ruby -e '
    path = ARGV[0]; s = File.read(path); from = ENV["FROM"]
    abort "mutation anchor not found in #{path}: #{from}" unless s.include?(from)
    File.write(path, s.sub(from) { ENV["TO"] })' "$copy/$file"; then
    fail "mutation '$name' could not be applied"
    return
  fi
  if out="$(run_check "$copy" "$copy/ci-public.yml" 2>&1)"; then
    fail "mutation '$name' passed the check"
  elif printf '%s\n' "$out" | grep -Fq -- "$expect"; then
    pass "mutation '$name' fails: $expect"
  else
    fail "mutation '$name' failed with the wrong message: $out"
  fi
}

H='bash "$GITHUB_WORKSPACE/scripts/ci/retry-package-install.sh" '
mutation 'desktop prerequisite without retry' "step 'Install Desktop native build prerequisite' installs without" \
  ci-public.yml "${H}bash -c 'sudo apt-get update && sudo apt-get install --yes libsecret-1-dev'" \
  'sudo apt-get update && sudo apt-get install --yes libsecret-1-dev'
mutation 'Profile UI Chromium without retry' "step 'Install Profile UI recovery Chromium' installs without" \
  ci-public.yml $'        timeout-minutes: 15\n        run: '"${H}"'npx playwright install --with-deps chromium' \
  $'        timeout-minutes: 15\n        run: npx playwright install --with-deps chromium'
mutation 'stall lane Chromium without retry' "desktop-scheduler-stall.yml job" \
  desktop-scheduler-stall.yml "run: ${H}npx playwright install --with-deps chromium" \
  'run: npx playwright install --with-deps chromium'
mutation 'new install step without retry' "step 'Install extra package' installs without" \
  ci-public.yml $'      - name: Install Desktop native build prerequisite\n' \
  $'      - name: Install extra package\n        run: sudo apt-get install --yes jq\n\n      - name: Install Desktop native build prerequisite\n'
mutation 'test dropped from Repo hygiene' 'the Repo hygiene job does not run' \
  ci-public.yml $'        run: bash scripts/tests/test-retry-package-install.sh\n' \
  $'        run: echo skipped\n'

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
echo 'All retry-package-install checks passed.'
