#!/usr/bin/env bash
# validate-release-version-bumps.mjs in throwaway repositories: service counters move only in a
# release preparation and never go down, the roots it checks are packageRoots, and its required
# CI steps.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

TESTS_RUN=0
TESTS_FAILED=0
pass() { TESTS_RUN=$((TESTS_RUN + 1)); }
fail() {
  TESTS_RUN=$((TESTS_RUN + 1))
  TESTS_FAILED=$((TESTS_FAILED + 1))
  echo "FAIL: $1" >&2
}

git_q() { git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null -c core.excludesFile=/dev/null "$@"; }

write_package() { # <root> <version>
  mkdir -p "$1"
  printf '{ "name": "%s", "version": "%s" }\n' "$(basename "$1")" "$2" >"$1/package.json"
}

commit_all() { # <message>
  git_q add -A
  git_q commit -q -m "$1"
}

expect_run() { # <name> <want-exit> <want-output> <args...>
  local name="$1" want_exit="$2" want_output="$3" exit_code=0 output
  shift 3
  output="$(node scripts/release/validate-release-version-bumps.mjs "$@" 2>&1)" || exit_code=$?
  if [ "$exit_code" -ne "$want_exit" ]; then
    fail "$name: exit $exit_code, want $want_exit: $output"
  elif ! printf '%s' "$output" | grep -qF -- "$want_output"; then
    fail "$name: output lacks '$want_output': $output"
  else
    pass
  fi
}

new_fixture() { # <dir> <root...>: the validator, these packages at 0.1.9 and desktop-app at 0.12.1
  local dir="$WORK/$1" root
  shift
  mkdir -p "$dir/scripts/release"
  cd "$dir"
  git_q init -q -b dev
  cp "$REPO_ROOT/scripts/release/"{validate-release-version-bumps,service-counter-roots}.mjs scripts/release/
  mkdir -p scripts/prettier
  cp "$REPO_ROOT/scripts/prettier/paths.mjs" scripts/prettier/
  write_package desktop-app 0.12.1
  for root in "$@"; do
    write_package "$root" 0.1.9
    mkdir -p "$root/src"
    echo one >"$root/src/code.ts"
  done
  commit_all 'base'
}

# Branches no longer bump service counters. scripts/release/bump-service-counters.mjs does, in the
# release preparation: the change that raises desktop-app's version.
new_fixture branch control-api control-ui
echo two >control-api/src/code.ts
echo two >control-ui/src/code.ts
commit_all 'code with no bump'
expect_run 'code changed with no bump passes' 0 \
  'Service counters are valid.' --previous HEAD^ --all-services

checkpoint="$(git rev-parse HEAD)"
echo three >control-api/src/code.ts
write_package control-api 0.1.10
commit_all 'a counter raised on a branch'
expect_run 'a non-release counter change fails with the reset hint' 1 \
  '::error::control-api/package.json version changed from 0.1.9 to 0.1.10 outside a release preparation. Service counters are bumped only by scripts/release/bump-service-counters.mjs at release. Reset it with: (cd control-api && npm version --no-git-tag-version 0.1.9)' \
  --previous "$checkpoint" --all-services
# The hint works: with it applied, the same change passes.
(cd control-api && npm version --no-git-tag-version 0.1.9 >/dev/null)
commit_all 'reset as the hint says'
expect_run 'the reset hint clears the failure' 0 'are valid' --previous "$checkpoint" --all-services

# The same counter raise beside a raise of desktop-app's version is a release preparation.
checkpoint="$(git rev-parse HEAD)"
write_package control-api 0.1.10
write_package desktop-app 0.12.2
commit_all 'a release preparation'
expect_run 'a release preparation may raise counters' 0 'are valid' --previous "$checkpoint" --all-services
# Only a raise makes one: desktop-app going down does not.
checkpoint="$(git rev-parse HEAD)"
write_package control-api 0.1.11
write_package desktop-app 0.12.1
commit_all 'a counter raised beside a lower desktop-app version'
expect_run 'desktop-app going down is not a release preparation' 1 \
  '::error::control-api/package.json version changed from 0.1.10 to 0.1.11 outside a release preparation' \
  --previous "$checkpoint" --all-services
checkpoint="$(git rev-parse HEAD)"
write_package control-api 0.1.10
write_package desktop-app 0.12.2
commit_all 'a release preparation that lowers a counter'
expect_run 'a release preparation may not lower a counter' 1 \
  '::error::control-api/package.json went from 0.1.11 to 0.1.10; service counters never go down' \
  --previous "$checkpoint" --all-services
# A counter that goes down gets the reset hint too. control-api is not in the release manifest, so
# its line ends at the npm command.
down_line="$(node scripts/release/validate-release-version-bumps.mjs --previous "$checkpoint" --all-services 2>&1 | grep '^::error::control-api/' || true)"
if [ "$down_line" = '::error::control-api/package.json went from 0.1.11 to 0.1.10; service counters never go down. Reset it with: (cd control-api && npm version --no-git-tag-version 0.1.11)' ]; then
  pass
else
  fail "a counter that goes down has no reset hint: [$down_line]"
fi

# The push leg runs without --all-services. After a merge there is no branch left to reset, so it
# refuses only a counter that goes down. 0.1.10 is above 0.1.9: versions are ordered as numbers.
new_fixture push control-api rpc-proxy
checkpoint="$(git rev-parse HEAD)"
write_package control-api 0.1.10
commit_all 'a raise past nine'
expect_run 'push mode allows a raise' 0 'are valid' --previous "$checkpoint"
# Witness: the same change fails with --all-services, so the run above read the raise.
expect_run 'the raise push mode allows fails with --all-services' 1 \
  '::error::control-api/package.json version changed from 0.1.9 to 0.1.10 outside a release preparation' \
  --previous "$checkpoint" --all-services
checkpoint="$(git rev-parse HEAD)"
write_package rpc-proxy 0.1.8
commit_all 'a lower counter'
expect_run 'push mode rejects a lower' 1 \
  '::error::rpc-proxy/package.json went from 0.1.9 to 0.1.8; service counters never go down' \
  --previous "$checkpoint"

# packages/workflow-sdk carries a prerelease. A release preparation raises it and keeps the suffix.
new_fixture prerelease packages/workflow-sdk
write_package packages/workflow-sdk 1.0.37-beta.0
commit_all 'a prerelease counter'
checkpoint="$(git rev-parse HEAD)"
write_package packages/workflow-sdk 1.0.38-beta.0
write_package desktop-app 0.12.2
commit_all 'a release preparation raising the prerelease counter'
expect_run 'a prerelease counter is ordered' 0 'are valid' --previous "$checkpoint" --all-services
# Witnesses: the check reads that counter, and refuses it going down or moving to a version it
# cannot order against the base.
checkpoint="$(git rev-parse HEAD)"
write_package packages/workflow-sdk 1.0.37-beta.0
write_package desktop-app 0.12.3
commit_all 'a release preparation lowering the prerelease counter'
expect_run 'a lower prerelease counter fails' 1 \
  '::error::packages/workflow-sdk/package.json went from 1.0.38-beta.0 to 1.0.37-beta.0; service counters never go down' \
  --previous "$checkpoint" --all-services
checkpoint="$(git rev-parse HEAD)"
write_package packages/workflow-sdk 1.0.37-rc.0
write_package desktop-app 0.12.4
commit_all 'a release preparation moving to another prerelease'
expect_run 'a counter the check cannot order fails' 1 \
  '::error::packages/workflow-sdk/package.json went from 1.0.37-beta.0 to 1.0.37-rc.0; service counters never go down' \
  --previous "$checkpoint" --all-services

# A branch that merges dev after a release preparation carries dev's counters. Its own commits
# change none, so its merge into dev passes.
new_fixture catch-up control-api
git_q checkout -q -b feature
echo feature >control-api/src/code.ts
commit_all 'feature work'
git_q checkout -q dev
write_package control-api 0.1.10
write_package desktop-app 0.12.2
commit_all 'a release preparation'
git_q checkout -q feature
git_q merge -q --no-edit dev
echo more >control-api/src/more.ts
commit_all 'more feature work after the catch-up'
git_q checkout -q dev
git_q merge -q --no-ff --no-edit feature
expect_run 'catch-up after a release preparation passes' 0 'are valid' --previous HEAD^1 --all-services
# Witness, and the merge the shallow clone below reads: a counter the branch raises itself after
# the catch-up still fails.
git_q checkout -q feature
write_package control-api 0.1.11
commit_all 'a counter raised after the catch-up'
git_q checkout -q dev
dev_tip="$(git rev-parse HEAD)"
git_q merge -q --no-ff --no-edit feature
[ "$(git rev-parse HEAD^1)" = "$dev_tip" ] || { echo "FAIL: fixture merge is not a merge commit" >&2; exit 1; }
git_q tag counter-merge
expect_run 'a counter the branch raises after the catch-up fails' 1 \
  '::error::control-api/package.json version changed from 0.1.10 to 0.1.11 outside a release preparation' \
  --previous HEAD^1 --all-services

# The release manifest carries external-rest-api's and rpc-proxy's versions, so resetting one of
# them also restores the manifest, from the base commit: CI passes --previous HEAD^1, which names
# another commit on the author's branch.
new_fixture manifest-reset control-api rpc-proxy
mkdir -p external-rest-api/src
echo "rpcProxyVersion: '0.1.9'" >external-rest-api/src/releaseManifest.ts
commit_all 'a release manifest'
checkpoint="$(git rev-parse HEAD)"
write_package control-api 0.1.10
write_package rpc-proxy 0.1.10
echo "rpcProxyVersion: '0.1.10'" >external-rest-api/src/releaseManifest.ts
commit_all 'raise a manifest counter and another'
expect_run 'resetting a release manifest counter also restores the manifest' 1 \
  "::error::rpc-proxy/package.json version changed from 0.1.9 to 0.1.10 outside a release preparation. Service counters are bumped only by scripts/release/bump-service-counters.mjs at release. Reset it with: (cd rpc-proxy && npm version --no-git-tag-version 0.1.9), then restore the release manifest: git checkout $checkpoint -- external-rest-api/src/releaseManifest.ts" \
  --previous HEAD^ --all-services
# Another root's hint stays as it was: its line ends at the npm command.
control_line="$(node scripts/release/validate-release-version-bumps.mjs --previous HEAD^ --all-services 2>&1 | grep '^::error::control-api/' || true)"
if [ "$control_line" = '::error::control-api/package.json version changed from 0.1.9 to 0.1.10 outside a release preparation. Service counters are bumped only by scripts/release/bump-service-counters.mjs at release. Reset it with: (cd control-api && npm version --no-git-tag-version 0.1.9)' ]; then
  pass
else
  fail "a root outside the release manifest got another hint: [$control_line]"
fi
# Both hints, followed as printed, leave a change that passes with the manifest as it was.
(cd control-api && npm version --no-git-tag-version 0.1.9 >/dev/null)
(cd rpc-proxy && npm version --no-git-tag-version 0.1.9 >/dev/null)
git_q checkout "$checkpoint" -- external-rest-api/src/releaseManifest.ts
commit_all 'reset as the hints say'
expect_run 'following the manifest hint passes' 0 'are valid' --previous "$checkpoint" --all-services
if git diff --quiet "$checkpoint" HEAD -- external-rest-api/src/releaseManifest.ts; then
  pass
else
  fail "following the hint left the release manifest changed: $(git diff "$checkpoint" HEAD -- external-rest-api/src/releaseManifest.ts)"
fi
# A release manifest counter that goes down gets the same two hints, and they clear the failure.
checkpoint="$(git rev-parse HEAD)"
write_package rpc-proxy 0.1.8
echo "rpcProxyVersion: '0.1.8'" >external-rest-api/src/releaseManifest.ts
commit_all 'lower a manifest counter'
expect_run 'a lower release manifest counter gets the reset and manifest hints' 1 \
  "::error::rpc-proxy/package.json went from 0.1.9 to 0.1.8; service counters never go down. Reset it with: (cd rpc-proxy && npm version --no-git-tag-version 0.1.9), then restore the release manifest: git checkout $checkpoint -- external-rest-api/src/releaseManifest.ts" \
  --previous HEAD^
(cd rpc-proxy && npm version --no-git-tag-version 0.1.9 >/dev/null)
git_q checkout "$checkpoint" -- external-rest-api/src/releaseManifest.ts
commit_all 'reset as the went-down hints say'
expect_run 'following the went-down hints passes' 0 'are valid' --previous "$checkpoint" --all-services

# Fail loud: a root the base has cannot pass as unchanged by losing its package.json.
new_fixture missing control-api
checkpoint="$(git rev-parse HEAD)"
mv control-api/package.json control-api/package.json.moved
commit_all 'a root without its package.json'
expect_run 'a missing package.json still fails' 1 \
  '::error::control-api/package.json is missing at HEAD; restore it, or remove control-api from packageRoots in scripts/prettier/paths.mjs' \
  --previous "$checkpoint" --all-services
expect_run 'a missing package.json fails in push mode too' 1 \
  '::error::control-api/package.json is missing at HEAD' --previous "$checkpoint"

# A root the base does not have has no counter to compare, so one change can add it. mcp-proxy
# stands for the new root: it is in packageRoots.
new_fixture new-service control-api
checkpoint="$(git rev-parse HEAD)"
write_package mcp-proxy 0.1.1
mkdir -p mcp-proxy/src
echo one >mcp-proxy/src/code.ts
commit_all 'a new counter root'
expect_run 'a counter root the base does not have passes' 0 'are valid' --previous "$checkpoint" --all-services
# Witness: a root the base has is still checked beside the new one.
write_package control-api 0.1.10
commit_all 'a raise beside the new root'
expect_run 'a root the base has is still checked beside a new one' 1 \
  '::error::control-api/package.json version changed from 0.1.9 to 0.1.10 outside a release preparation' \
  --previous "$checkpoint" --all-services
# A rename that leaves packageRoots as it was fails: the check would stop covering the root.
checkpoint="$(git rev-parse HEAD)"
git_q mv mcp-proxy mcp-gateway
commit_all 'rename a counter root'
expect_run 'renaming a counter root without editing packageRoots fails' 1 \
  '::error::mcp-proxy/package.json is missing at HEAD' --previous "$checkpoint" --all-services

# A version is quoted in the annotation as one message: a newline in it cannot start a second
# workflow command. The check cannot order it, so it fails once, as going down, and not again as a
# change outside a release preparation.
new_fixture hostile-version control-api
checkpoint="$(git rev-parse HEAD)"
node -e 'require("fs").writeFileSync("control-api/package.json", JSON.stringify({ name: "control-api", version: "1.0.1\n::warning title=injected::pwn" }) + "\n")'
commit_all 'a version with a newline'
expect_run 'a newline in a version stays inside the annotation' 1 \
  '::error::control-api/package.json went from 0.1.9 to 1.0.1%0A::warning title=injected::pwn; service counters never go down' \
  --previous "$checkpoint" --all-services
commands="$(node scripts/release/validate-release-version-bumps.mjs --previous "$checkpoint" --all-services 2>&1 | grep -c '^::' || true)"
if [ "$commands" -eq 1 ]; then pass; else fail "a hostile version printed $commands workflow commands, want 1"; fi

# The roots the check covers are counterRoots(), which is packageRoots in scripts/prettier/paths.mjs,
# in both modes: each root raised outside a release preparation is named once with
# --all-services, and each root lowered is named once without it.
package_roots="$(node --input-type=module -e \
  "const { packageRoots } = await import(process.argv[1]); console.log(packageRoots.join('\\n'))" \
  "$REPO_ROOT/scripts/prettier/paths.mjs" | LC_ALL=C sort)"
root_count="$(printf '%s\n' "$package_roots" | wc -l | tr -d ' ')"
expect_named() { # <name> <message after "<root>/package.json "> <args...>: the check names every root once
  local name="$1" message="$2" output named errors
  shift 2
  output="$(node scripts/release/validate-release-version-bumps.mjs "$@" 2>&1)" || true
  named="$(printf '%s\n' "$output" | grep -F -- "$message" | sed -n 's|^::error::\(.*\)/package\.json .*|\1|p' | LC_ALL=C sort || true)"
  errors="$(printf '%s\n' "$output" | grep -c '^::error::' || true)"
  if [ "$root_count" -gt 0 ] && [ "$named" = "$package_roots" ] && [ "$errors" -eq "$root_count" ]; then
    pass
  else
    fail "$name: $errors errors for $root_count roots; named roots differ from packageRoots: $(diff <(printf '%s\n' "$package_roots") <(printf '%s\n' "$named") || true)"
  fi
}
# shellcheck disable=SC2086 # One word per root.
new_fixture roots $package_roots
for root in $package_roots; do write_package "$root" 0.1.10; done
commit_all 'raise every counter'
expect_named 'every counter root is checked with --all-services' \
  'version changed from 0.1.9 to 0.1.10 outside a release preparation' --previous HEAD^ --all-services
for root in $package_roots; do write_package "$root" 0.1.8; done
commit_all 'lower every counter'
expect_named 'every counter root is checked in push mode' \
  'went from 0.1.10 to 0.1.8; service counters never go down' --previous HEAD^

# Every counter root in the real tree has a version the check can order, so a release can raise it.
# shellcheck disable=SC2016 # JavaScript source.
if unorderable="$(node --input-type=module -e '
  const { readFileSync } = await import("node:fs")
  const [repo] = process.argv.slice(1)
  const { packageRoots } = await import(`${repo}/scripts/prettier/paths.mjs`)
  const { compareVersions } = await import(`${repo}/scripts/release/service-counter-roots.mjs`)
  for (const root of packageRoots) {
    const { version } = JSON.parse(readFileSync(`${repo}/${root}/package.json`, "utf8"))
    if (compareVersions(version, version) !== 0) console.log(`${root}: ${version}`)
  }
' "$REPO_ROOT" 2>&1)" && [ -z "$unorderable" ]; then
  pass
else
  fail "counter roots in the real tree with a version the check cannot order: $unorderable"
fi

# The CI steps: in the job the dev ruleset requires, on pull requests and on dev's merge queue,
# with no filter that could skip them, exactly these commands with no key that softens them, on
# the merge result, and with history enough to read HEAD^1. Depth comes from the workflow, so the
# clone below proves it. The job's other steps are not pinned: one inserted before these can
# still change what they see.
# shellcheck disable=SC2016 # Ruby source.
if depth="$(RUBYOPT=--disable=gems ruby -ryaml -e '
  doc = YAML.load_file(ARGV.fetch(0))
  # YAML 1.1 reads the bare key `on` as true.
  triggers = doc.fetch(true)
  abort("pull_request has a filter: #{triggers["pull_request"]}") unless triggers.key?("pull_request") && triggers["pull_request"].nil?
  # The queue merges only when the required checks report on the queued merge result, the
  # commit dev moves to. Without this trigger a counter change in a queued entry goes unseen there.
  abort("merge_group is missing or has a filter: #{triggers["merge_group"]}") unless triggers.key?("merge_group") && triggers["merge_group"].nil?
  # These two reach every step from the top of the file: a shell or a BASH_ENV could soften them.
  %w[defaults env].each { |key| abort("the workflow sets #{key}: #{doc[key]}") if doc.key?(key) }
  check = "node scripts/release/validate-release-version-bumps.mjs --previous HEAD^1 --all-services"
  own_test = "bash scripts/tests/test-validate-release-version-bumps.sh"
  [check, own_test].each do |command|
    holders = doc.fetch("jobs").select { |_, job| job.fetch("steps", []).any? { |s| s["run"] == command } }.keys
    abort("`#{command}` runs in #{holders}, want only repo-hygiene") unless holders == ["repo-hygiene"]
  end
  job = doc["jobs"]["repo-hygiene"]
  # The ruleset requires this job by this exact name.
  abort("job name changed: #{job["name"]}") unless job["name"] == "Repo hygiene (no internal working artifacts)"
  # Exactly these keys: if, needs, continue-on-error or strategy could skip or soften the job.
  # permissions and timeout-minutes may be added: they change the token rights or end the job
  # red, but neither can skip these steps or turn their failure green.
  hardening = %w[permissions timeout-minutes]
  abort("the job has other keys: #{job.keys}") unless (job.keys - hardening).sort == %w[name runs-on steps]
  steps = job.fetch("steps")
  gate = steps.index { |s| s["run"] == check }
  pin = steps.index { |s| s["run"] == own_test }
  node = steps.index { |s| s["uses"].to_s.start_with?("actions/setup-node@") }
  abort("setup-node must come before both steps") unless node && node < gate && node < pin
  wanted = "(github.event_name == \x27pull_request\x27 && github.base_ref == \x27dev\x27) || " \
    "(github.event_name == \x27merge_group\x27 && github.event.merge_group.base_ref == \x27refs/heads/dev\x27)"
  [gate, pin, node].each { |i| abort("step #{i} runs on: #{steps[i]["if"]}") unless steps[i]["if"] == wanted }
  # Exactly these keys: continue-on-error, shell, env or working-directory could soften them.
  [gate, pin].each { |i| abort("step #{i} has other keys: #{steps[i].keys}") unless steps[i].keys.sort == %w[if name run] }
  # One checkout, first, setting the depth and at most persist-credentials: a ref moves HEAD off
  # the merge result, so HEAD^1 stops being the base and a collision with it goes green.
  checkouts = steps.select { |s| s["uses"].to_s.start_with?("actions/checkout@") }
  abort("want one checkout, as the first step: #{checkouts}") unless checkouts == [steps.first]
  with = steps.first.fetch("with")
  abort("the checkout sets other keys: #{with.keys}") unless (with.keys - ["persist-credentials"]) == ["fetch-depth"]
  depth = with.fetch("fetch-depth")
  abort("fetch-depth #{depth}: the clone below needs a positive integer") unless depth.is_a?(Integer) && depth > 0
  puts depth
' "$REPO_ROOT/.github/workflows/ci-public.yml" 2>&1)"; then
  pass
  git_q -c advice.detachedHead=false clone -q --depth "$depth" --branch counter-merge "file://$WORK/catch-up" "$WORK/shallow"
  cd "$WORK/shallow"
  expect_run "the job's fetch depth ($depth) is enough to read the merge base" 1 \
    '::error::control-api/package.json version changed from 0.1.10 to 0.1.11 outside a release preparation' \
    --previous HEAD^1 --all-services
else
  fail "ci-public.yml: $depth"
fi

# Shell script syntax part 1/3 runs the script against the base of the event: the pull
# request's base, the merge queue's base, or the commit before a push. A merge group has neither
# of the other two, so without its base the script reads an empty --previous and skips.
# shellcheck disable=SC2016 # Ruby source.
if pin_output="$(RUBYOPT=--disable=gems ruby -ryaml -e '
  steps = YAML.load_file(ARGV.fetch(0)).fetch("jobs").fetch("shell-syntax-part-1").fetch("steps")
  wanted = "node scripts/release/validate-release-version-bumps.mjs --previous " \
    "\"${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}\""
  found = steps.select { |s| s["run"].to_s.include?("validate-release-version-bumps.mjs") }
  runs = found.map { |s| s["run"] }
  abort("shell-syntax runs #{runs}, want [#{wanted}]") unless runs == [wanted]
  # Exactly these keys: if or continue-on-error could skip or soften it on a merge group.
  abort("the step has other keys: #{found[0].keys}") unless found[0].keys.sort == %w[name run]
' "$REPO_ROOT/.github/workflows/ci-public.yml" 2>&1)"; then
  pass
else
  fail "ci-public.yml shell-syntax: $pin_output"
fi

printf 'validate-release-version-bumps: %d checks, %d failed\n' "$TESTS_RUN" "$TESTS_FAILED"
[ "$TESTS_RUN" -eq 34 ] || { echo "FAIL: expected 34 checks, ran $TESTS_RUN" >&2; exit 1; }
[ "$TESTS_FAILED" -eq 0 ]
