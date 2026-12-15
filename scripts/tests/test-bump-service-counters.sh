#!/usr/bin/env bash
# bump-service-counters.mjs in throwaway repositories. At release it raises, once, the counter of
# every package root whose code changed since the last release tag, keeps each package-lock.json and the
# release manifest in step, and refuses rather than overwrite or guess.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
# The fixtures read git's defaults, not the caller's: a global diff.renames or core.quotepath
# would change what the rename and quoting cases prove.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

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
  printf '{\n  "name": "%s",\n  "version": "%s"\n}\n' "$(basename "$1")" "$2" >"$1/package.json"
}

write_manifest() { # <file> <releaseId> <externalRestApiVersion> <rpcProxyVersion> <desktopVersion> <minimumDesktopVersion>
  mkdir -p "$(dirname "$1")"
  cat >"$1" <<EOF
export type ReleaseManifest = {
  releaseId: string
  externalRestApiVersion: string
  rpcProxyVersion: string
  desktopVersion: string
  minimumDesktopVersion: string
}

export const releaseManifest: ReleaseManifest = {
  releaseId: '$2',
  externalRestApiVersion: '$3',
  rpcProxyVersion: '$4',
  desktopVersion: '$5',
  minimumDesktopVersion: '$6',
}
EOF
}

commit_all() { # <message>
  git_q add -A
  git_q commit -q -m "$1"
}

version_of() { # <root>
  node -p 'require(process.argv[1]).version' "$PWD/$1/package.json"
}

next_patch() { # <x.y.z>
  echo "${1%.*}.$((${1##*.} + 1))"
}

# The tracked files that differ from HEAD, sorted, on one line.
changed() {
  git diff --name-only HEAD | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//'
}

# A run that bumps prints, once, the ref it compared with and the commit it names. run_bump keeps
# that line in SINCE and the rest of the output in OUT, so the assertions on OUT read the bump
# alone; the cases that name the base check SINCE with expect_since.
SINCE_LINE='service counters: changes since '
run_bump() { # <args...>: the CLI's exit code in STATUS, the base line in SINCE, the rest in OUT
  local raw
  STATUS=0
  raw="$(node scripts/release/bump-service-counters.mjs "$@" 2>&1)" || STATUS=$?
  SINCE="$(printf '%s\n' "$raw" | grep -F -- "$SINCE_LINE" || true)"
  OUT="$(printf '%s\n' "$raw" | grep -vF -- "$SINCE_LINE" || true)"
  # Fail loud: a run that succeeds without naming its base, or names it twice, is a failure here,
  # not output the assertions below would read past.
  if [ "$STATUS" -eq 0 ] && [ "$(printf '%s\n' "$SINCE" | grep -cF -- "$SINCE_LINE")" -ne 1 ]; then
    fail "a run that exits 0 names its base once: output [$raw]"
  fi
}

expect_since() { # <name> <ref>: the base line names this ref and the commit it resolves to
  local want
  want="${SINCE_LINE}$2 ($(git rev-parse --verify "$2^{commit}"))"
  if [ "$SINCE" = "$want" ]; then
    pass
  else
    fail "$1: base line [$SINCE], want [$want]"
  fi
}

expect_out() { # <name> <want-exit> <want-output>: the whole output
  if [ "$STATUS" -eq "$2" ] && [ "$OUT" = "$3" ]; then
    pass
  else
    fail "$1: exit $STATUS (want $2), output [$OUT], want [$3]"
  fi
}

expect_refusal() { # <name> <want-in-output> <want-changed>: exit 1, the message, and only these files changed
  local now
  now="$(changed)"
  if [ "$STATUS" -eq 1 ] && printf '%s' "$OUT" | grep -qF -- "$2" && [ "$now" = "$3" ]; then
    pass
  else
    fail "$1: exit $STATUS (want 1), changed [$now] (want [$3]), output [$OUT] (want '$2' in it)"
  fi
}

new_fixture() { # <dir> <root...>: the scripts, desktop-app at 0.12.1, the manifest, and these roots plus external-rest-api and rpc-proxy at 0.1.9, tagged v0.12.0
  local dir="$WORK/$1" root
  shift
  mkdir -p "$dir/scripts/release" "$dir/scripts/prettier"
  cd "$dir"
  git_q init -q -b dev
  cp "$REPO_ROOT/scripts/release/"{bump-service-counters,service-counter-roots,update-desktop-release-manifest,release-coordinates}.mjs scripts/release/
  cp "$REPO_ROOT/scripts/prettier/paths.mjs" scripts/prettier/
  write_package desktop-app 0.12.1
  for root in external-rest-api rpc-proxy "$@"; do
    write_package "$root" 0.1.9
    mkdir -p "$root/src"
    echo one >"$root/src/code.ts"
  done
  write_manifest external-rest-api/src/releaseManifest.ts v0.12.0 0.1.9 0.1.9 0.12.1 0.1.252
  commit_all 'release v0.12.0'
  git_q tag v0.12.0
}

# Without --since, the release is the highest vX.Y.Z tag: here v0.12.1, which already holds a
# control-ui change, and not the older v0.12.0 or the non-release tag on HEAD. Only code counts: a
# top-level test/ directory and docs outside every root do not.
new_fixture since-tag control-api control-ui
echo two >control-ui/src/code.ts
commit_all 'a control-ui change in the release'
git_q tag v0.12.1
echo two >control-api/src/code.ts
mkdir -p control-ui/test docs
echo helper >control-ui/test/helper.ts
echo guide >docs/guide.md
commit_all 'control-api code, a control-ui test and docs'
git_q tag nightly
run_bump
expect_out 'bumps only the services changed since the tag' 0 'control-api/package.json: 0.1.9 -> 0.1.10'
expect_since 'the default base is printed with its commit' v0.12.1
if [ "$(changed)" = 'control-api/package.json' ] && [ "$(version_of control-api)" = 0.1.10 ]; then
  pass
else
  fail "bumps only the services changed since the tag: changed [$(changed)], control-api $(version_of control-api)"
fi

# A jwt-key-policy change bumps every root whose package.json declares a file: dependency on it.
# These are the real package.json files and release manifest, so the real consumers are the ones
# found; control-ui is a real root that does not depend on it.
new_fixture jwt
for root in control-api control-ui external-rest-api rpc-proxy desktop-app packages/jwt-key-policy; do
  mkdir -p "$root"
  cp "$REPO_ROOT/$root/package.json" "$root/"
done
cp "$REPO_ROOT/external-rest-api/src/releaseManifest.ts" external-rest-api/src/
echo 'module.exports = { revision: 1 }' >packages/jwt-key-policy/index.cjs
commit_all 'the real package manifests'
checkpoint="$(git rev-parse HEAD)"
echo 'module.exports = { revision: 2 }' >packages/jwt-key-policy/index.cjs
commit_all 'a jwt-key-policy change'
want=''
for root in control-api external-rest-api rpc-proxy; do
  version="$(version_of "$root")"
  want="$want${want:+$'\n'}$root/package.json: $version -> $(next_patch "$version")"
done
run_bump --since "$checkpoint"
expect_out 'a jwt-key-policy change bumps its consumers' 0 "$want"
want_changed='control-api/package.json external-rest-api/package.json external-rest-api/src/releaseManifest.ts rpc-proxy/package.json'
if [ "$(changed)" = "$want_changed" ]; then
  pass
else
  fail "a jwt-key-policy change leaves non-consumers alone: changed [$(changed)], want [$want_changed]"
fi
if output="$(node scripts/release/update-desktop-release-manifest.mjs --validate-only 2>&1)"; then
  pass
else
  fail "the real manifest follows the jwt consumers: $output"
fi

# A desktop-app-links change bumps the roots that declare it, read from the real package.json
# files: external-rest-api, whose desktop discovery imports it, mcp-host, whose GFS tool results
# carry EvenDrive web links, and profile-ui. control-ui and rpc-proxy do not declare it and keep
# their counters.
new_fixture links
for root in control-ui external-rest-api mcp-host profile-ui rpc-proxy desktop-app packages/desktop-app-links; do
  mkdir -p "$root"
  cp "$REPO_ROOT/$root/package.json" "$root/"
done
cp "$REPO_ROOT/external-rest-api/src/releaseManifest.ts" external-rest-api/src/
echo 'module.exports = { revision: 1 }' >packages/desktop-app-links/index.cjs
commit_all 'the real package manifests'
checkpoint="$(git rev-parse HEAD)"
echo 'module.exports = { revision: 2 }' >packages/desktop-app-links/index.cjs
commit_all 'a desktop-app-links change'
want=''
for root in external-rest-api mcp-host profile-ui; do
  version="$(version_of "$root")"
  want="$want${want:+$'\n'}$root/package.json: $version -> $(next_patch "$version")"
done
run_bump --since "$checkpoint"
expect_out 'a desktop-app-links change bumps its consumers' 0 "$want"
want_changed='external-rest-api/package.json external-rest-api/src/releaseManifest.ts mcp-host/package.json profile-ui/package.json'
if [ "$(changed)" = "$want_changed" ]; then
  pass
else
  fail "a desktop-app-links change leaves non-consumers alone: changed [$(changed)], want [$want_changed]"
fi
if output="$(node scripts/release/update-desktop-release-manifest.mjs --validate-only 2>&1)"; then
  pass
else
  fail "the real manifest follows the desktop-app-links consumers: $output"
fi

# packages/workflow-sdk carries a prerelease. A bump raises the patch and keeps the suffix, and the
# raised counter orders above the release's, so a second run leaves it.
new_fixture prerelease packages/workflow-sdk
write_package packages/workflow-sdk 1.0.37-beta.0
commit_all 'a prerelease counter'
checkpoint="$(git rev-parse HEAD)"
echo two >packages/workflow-sdk/src/code.ts
commit_all 'workflow-sdk code'
run_bump --since "$checkpoint"
expect_out 'a prerelease counter keeps its suffix' 0 \
  'packages/workflow-sdk/package.json: 1.0.37-beta.0 -> 1.0.38-beta.0'
commit_all 'the release preparation'
run_bump --since "$checkpoint"
expect_out 'a raised prerelease counter is not bumped again' 0 "no service counters to bump since $checkpoint"
# Versions it cannot order against the release's are named as such, not as going down: another
# prerelease label, and a release with no version.
checkpoint="$(git rev-parse HEAD)"
write_package packages/workflow-sdk 1.0.38-rc.0
echo three >packages/workflow-sdk/src/code.ts
commit_all 'another prerelease label'
run_bump --since "$checkpoint"
expect_refusal 'another prerelease label is named as unorderable' \
  "cannot order packages/workflow-sdk/package.json from 1.0.38-beta.0 at $checkpoint to 1.0.38-rc.0 at HEAD; bump it by hand or fix the version" ''
printf '{\n  "name": "workflow-sdk"\n}\n' >packages/workflow-sdk/package.json
commit_all 'a counter without a version'
checkpoint="$(git rev-parse HEAD)"
write_package packages/workflow-sdk 1.0.39
echo four >packages/workflow-sdk/src/code.ts
commit_all 'a version again'
run_bump --since "$checkpoint"
expect_refusal 'a release without a version is named as unorderable' \
  "cannot order packages/workflow-sdk/package.json from (no version) at $checkpoint to 1.0.39 at HEAD; bump it by hand or fix the version" ''

# A second run for the same release changes nothing. Uncommitted, it derives the same counters from
# HEAD and writes the same bytes, so a release preparation that failed later can be re-run.
# Committed, it finds the counters raised and bumps nothing.
new_fixture second-run control-api
checkpoint="$(git rev-parse HEAD)"
echo two >control-api/src/code.ts
echo two >external-rest-api/src/code.ts
commit_all 'control-api and external-rest-api code'
run_bump --since "$checkpoint"
first="$OUT"
expect_out 'the first run bumps both' 0 \
  $'control-api/package.json: 0.1.9 -> 0.1.10\nexternal-rest-api/package.json: 0.1.9 -> 0.1.10'
counter_files='control-api/package.json external-rest-api/package.json external-rest-api/src/releaseManifest.ts'
# shellcheck disable=SC2086 # One word per file.
sums="$(cksum $counter_files)"
run_bump --since "$checkpoint"
# shellcheck disable=SC2086 # One word per file.
if [ "$STATUS" -eq 0 ] && [ "$OUT" = "$first" ] && [ "$(cksum $counter_files)" = "$sums" ] \
  && [ "$(version_of control-api)" = 0.1.10 ]; then
  pass
else
  fail "an uncommitted second run writes the same counters: exit $STATUS, output [$OUT], control-api $(version_of control-api)"
fi
commit_all 'the release preparation'
manifest_sum="$(cksum external-rest-api/src/releaseManifest.ts)"
run_bump --since "$checkpoint"
if [ "$STATUS" -eq 0 ] && [ "$OUT" = "no service counters to bump since $checkpoint" ] && [ -z "$(changed)" ] \
  && [ "$(cksum external-rest-api/src/releaseManifest.ts)" = "$manifest_sum" ]; then
  pass
else
  fail "a second run bumps nothing and leaves the manifest unchanged: exit $STATUS, output [$OUT], changed [$(changed)]"
fi

# With no v* tag (a fresh fork, a shallow clone) the script stops instead of bumping every root.
# A tag of another name is not a release.
new_fixture no-tag control-api
git_q tag -d v0.12.0 >/dev/null
git_q tag build-7
echo two >control-api/src/code.ts
commit_all 'control-api code'
run_bump
expect_refusal 'no v* tag stops with the --since hint' \
  'no v* release tag found; pass --since <ref>' ''
run_bump --since
expect_refusal '--since without a ref stops' 'usage: node scripts/release/bump-service-counters.mjs [--since <ref>]' ''
run_bump --since no-such-ref
expect_refusal 'a --since that names no commit stops' 'no-such-ref' ''
run_bump --since build-7
expect_out '--since names the release' 0 'control-api/package.json: 0.1.9 -> 0.1.10'
expect_since 'a --since base is printed with its commit' build-7

# A pre-release tag is not a release. Git's version sort ranks v1.0.0-rc.1 above v1.0.0, so the
# default base must skip it: here the rc sits before a control-api change that v1.0.0 released, and
# against the rc control-api would be bumped as well.
new_fixture rc-tag control-api control-ui
echo two >control-ui/src/code.ts
commit_all 'a control-ui change in the release candidate'
git_q tag v1.0.0-rc.1
echo two >control-api/src/code.ts
commit_all 'a control-api change in the release'
git_q tag v1.0.0
echo three >control-ui/src/code.ts
commit_all 'control-ui code after the release'
run_bump
expect_out 'a pre-release tag is not the release' 0 'control-ui/package.json: 0.1.9 -> 0.1.10'
expect_since 'the base is the release, not its candidate' v1.0.0

# Release tags sit on main's merge commits, and dev reaches one only once main is merged back. The
# highest vX.Y.Z tag is the release even when HEAD does not contain it: the change list compares
# trees. A warning names the tag, because services changed only on main since it get bumped too.
new_fixture side-tag control-api control-ui
git_q tag -d v0.12.0 >/dev/null
git_q checkout -q -b main
echo main >control-ui/src/code.ts
commit_all 'a control-ui change only on main'
git_q tag v0.13.0
git_q checkout -q dev
echo two >control-api/src/code.ts
commit_all 'control-api code on dev'
run_bump
expect_out 'a highest tag HEAD does not contain is used, with a warning' 0 \
  "warning: v0.13.0 is not merged into HEAD; services changed only on main since v0.13.0 may be bumped too. Merge main into dev first if that is not intended."$'\ncontrol-api/package.json: 0.1.9 -> 0.1.10\ncontrol-ui/package.json: 0.1.9 -> 0.1.10'

# The release that tagged v0.13.0 raised control-api on dev and was merged into main; main was not
# merged back. The nearest tag HEAD contains is v0.12.0, against which control-api reads as already
# raised, so its later change would go unbumped. Against v0.13.0 it is bumped again.
new_fixture stale-ancestor-tag control-api
write_package control-api 0.1.10
write_package desktop-app 0.13.0
echo two >control-api/src/code.ts
commit_all 'the v0.13.0 release preparation'
git_q checkout -q -b main v0.12.0
git_q merge -q --no-ff --no-edit dev
git_q tag v0.13.0
git_q checkout -q dev
echo three >control-api/src/code.ts
commit_all 'control-api code after the release'
run_bump
expect_out 'an older ancestor tag does not hide a change since the newest release' 0 \
  "warning: v0.13.0 is not merged into HEAD; services changed only on main since v0.13.0 may be bumped too. Merge main into dev first if that is not intended."$'\ncontrol-api/package.json: 0.1.10 -> 0.1.11'

# The release manifest follows external-rest-api and rpc-proxy, keeps its releaseId, and keeps
# desktopVersion and its floor: a counter bump is not a desktop release.
new_fixture manifest control-api
checkpoint="$(git rev-parse HEAD)"
echo two >external-rest-api/src/code.ts
echo two >rpc-proxy/src/code.ts
commit_all 'external-rest-api and rpc-proxy code'
run_bump --since "$checkpoint"
write_manifest "$WORK/want-manifest.ts" v0.12.0 0.1.10 0.1.10 0.12.1 0.1.252
if [ "$STATUS" -eq 0 ] && cmp -s "$WORK/want-manifest.ts" external-rest-api/src/releaseManifest.ts; then
  pass
else
  fail "the manifest follows external-rest-api and rpc-proxy: exit $STATUS, output [$OUT], manifest: $(cat external-rest-api/src/releaseManifest.ts)"
fi
if output="$(node scripts/release/update-desktop-release-manifest.mjs --validate-only 2>&1)"; then
  pass
else
  fail "the manifest passes --validate-only after the bump: $output"
fi
# desktop-app ahead of the manifest's desktopVersion: the manifest keeps 0.12.1.
commit_all 'the release preparation'
write_package desktop-app 0.13.0
commit_all 'desktop-app ahead of the manifest'
checkpoint="$(git rev-parse HEAD)"
echo three >external-rest-api/src/code.ts
commit_all 'external-rest-api code'
run_bump --since "$checkpoint"
write_manifest "$WORK/want-manifest.ts" v0.12.0 0.1.11 0.1.10 0.12.1 0.1.252
if [ "$STATUS" -eq 0 ] && cmp -s "$WORK/want-manifest.ts" external-rest-api/src/releaseManifest.ts; then
  pass
else
  fail "the manifest keeps desktopVersion and its floor: exit $STATUS, output [$OUT], manifest: $(cat external-rest-api/src/releaseManifest.ts)"
fi
# A change to the manifest alone does not bump external-rest-api, and the manifest's own fields
# survive the regeneration.
commit_all 'the release preparation'
checkpoint="$(git rev-parse HEAD)"
write_manifest external-rest-api/src/releaseManifest.ts v0.12.0 0.1.11 0.1.10 0.12.1 0.1.253
echo four >control-api/src/code.ts
commit_all 'a manifest floor and control-api code'
run_bump --since "$checkpoint"
if [ "$STATUS" -eq 0 ] && [ "$OUT" = 'control-api/package.json: 0.1.9 -> 0.1.10' ] && [ "$(changed)" = 'control-api/package.json' ]; then
  pass
else
  fail "a manifest-only change does not bump external-rest-api: exit $STATUS, output [$OUT], changed [$(changed)]"
fi

# package-lock.json follows package.json: its top-level version and packages[""].version where
# each exists, and nothing else. A root without a lock gets none.
new_fixture locks control-api control-ui channel-reader
printf '%s\n' '{"name":"control-api","version":"0.1.9","lockfileVersion":3,"requires":true,"packages":{"":{"name":"control-api","version":"0.1.9"},"node_modules/left-pad":{"version":"1.3.0"}}}' \
  >control-api/package-lock.json
printf '%s\n' '{"name":"control-ui","version":"0.1.9","lockfileVersion":1,"requires":true,"dependencies":{"left-pad":{"version":"1.3.0"}}}' \
  >control-ui/package-lock.json
commit_all 'lockfiles'
checkpoint="$(git rev-parse HEAD)"
for root in control-api control-ui channel-reader; do echo two >"$root/src/code.ts"; done
commit_all 'code in three roots'
run_bump --since "$checkpoint"
# shellcheck disable=SC2016 # JavaScript source.
if output="$(node -e '
  const assert = require("node:assert/strict")
  const lock = require(process.argv[1])
  assert.equal(lock.version, "0.1.10")
  assert.equal(lock.packages[""].version, "0.1.10")
  assert.equal(lock.packages["node_modules/left-pad"].version, "1.3.0")
' "$PWD/control-api/package-lock.json" 2>&1)"; then
  pass
else
  fail "package-lock.json versions follow: $output"
fi
# shellcheck disable=SC2016 # JavaScript source.
if output="$(node -e '
  const assert = require("node:assert/strict")
  const lock = require(process.argv[1])
  assert.equal(lock.version, "0.1.10")
  assert.equal(lock.packages, undefined)
  assert.equal(lock.dependencies["left-pad"].version, "1.3.0")
' "$PWD/control-ui/package-lock.json" 2>&1)"; then
  pass
else
  fail "a lock without packages keeps that shape: $output"
fi
if printf '%s' "$OUT" | grep -qF 'channel-reader/package.json: 0.1.9 -> 0.1.10' && [ ! -e channel-reader/package-lock.json ]; then
  pass
else
  fail "a root without a lock gets none: output [$OUT]"
fi

# Change detection. The file list has every path as it is and both sides of a rename.
new_fixture detection control-api control-ui
echo 'export const moved = 1' >control-api/src/moved.ts
echo 'export const gone = 1' >control-ui/src/gone.ts
commit_all 'files to move'
base="$(git rev-parse HEAD)"
# A source file renamed to a test name, and one moved out of its root, still change their roots.
git_q mv control-api/src/moved.ts control-api/src/moved.test.ts
mkdir -p docs
git_q mv control-ui/src/gone.ts docs/gone.ts
commit_all 'renames'
run_bump --since "$base"
expect_out 'a renamed file counts on both sides' 0 \
  $'control-api/package.json: 0.1.9 -> 0.1.10\ncontrol-ui/package.json: 0.1.9 -> 0.1.10'
git_q reset -q --hard "$base"
# A path git quotes without -z.
printf 'export const x = 1\n' >'control-api/src/naïve "quoted" name.ts'
commit_all 'a path git quotes'
run_bump --since "$base"
expect_out 'a path that needs quoting counts' 0 'control-api/package.json: 0.1.9 -> 0.1.10'
git_q reset -q --hard "$base"
# A deletion alone changes the root.
git_q rm -q control-api/src/code.ts
commit_all 'a deletion'
run_bump --since "$base"
expect_out 'a deletion-only change bumps' 0 'control-api/package.json: 0.1.9 -> 0.1.10'
git_q reset -q --hard "$base"
# src/test/ is shipped source; test/, tests/, e2e/, __tests__/, test files, Markdown and dev-only
# root files are not.
mkdir -p control-api/src/test control-ui/test control-ui/tests control-ui/e2e control-ui/src/__tests__
echo x >control-api/src/test/fixture.ts
for file in test/helper.ts tests/helper.ts e2e/flow.ts src/__tests__/helper.ts src/view.test.tsx README.md Makefile vitest.config.ts; do
  echo x >"control-ui/$file"
done
commit_all 'src/test and test-only files'
run_bump --since "$base"
expect_out 'a src/test/ file counts and a top-level test/ does not' 0 'control-api/package.json: 0.1.9 -> 0.1.10'
git_q reset -q --hard "$base"
# A package.json or lockfile edit that leaves the version counts as code, as it reaches the image.
echo '{}' >control-ui/package-lock.json
commit_all 'a control-ui lock'
lock_base="$(git rev-parse HEAD)"
printf '{\n  "name": "control-api",\n  "description": "an edit",\n  "version": "0.1.9"\n}\n' >control-api/package.json
echo '{ "lockfileVersion": 3 }' >control-ui/package-lock.json
commit_all 'package.json and lockfile edits'
run_bump --since "$lock_base"
if [ "$STATUS" -eq 0 ] && [ "$OUT" = $'control-api/package.json: 0.1.9 -> 0.1.10\ncontrol-ui/package.json: 0.1.9 -> 0.1.10' ] \
  && grep -qF '"description": "an edit"' control-api/package.json && [ "$(version_of control-api)" = 0.1.10 ]; then
  pass
else
  fail "a package.json or lockfile edit counts as code: exit $STATUS, output [$OUT], control-api/package.json: $(cat control-api/package.json)"
fi

# Roots nest (mcp-servers/web-search inside mcp-servers; tests/e2e/fixtures/mock-mcp-server inside
# tests/e2e/fixtures inside tests/e2e). A file counts only for the innermost root that holds it.
new_fixture nested mcp-servers mcp-servers/web-search mcp-servers/doc-generator \
  tests/e2e tests/e2e/fixtures tests/e2e/fixtures/mock-mcp-server
checkpoint="$(git rev-parse HEAD)"
echo two >mcp-servers/web-search/src/code.ts
echo two >tests/e2e/fixtures/mock-mcp-server/src/code.ts
commit_all 'web-search and mock-mcp-server code'
run_bump --since "$checkpoint"
expect_out 'a nested root change bumps only that root' 0 \
  $'mcp-servers/web-search/package.json: 0.1.9 -> 0.1.10\ntests/e2e/fixtures/mock-mcp-server/package.json: 0.1.9 -> 0.1.10'

# Refusals: nothing is written when a counter file has changes the run did not make, or when the
# run cannot finish what it computes.
new_fixture refusals control-api control-ui
echo '{ "lockfileVersion": 3 }' >control-ui/package-lock.json
commit_all 'a control-ui lock'
base="$(git rev-parse HEAD)"
echo two >control-api/src/code.ts
echo two >control-ui/src/code.ts
echo two >rpc-proxy/src/code.ts
commit_all 'code in three roots'
work="$(git rev-parse HEAD)"
write_package control-api 0.9.99
run_bump --since "$base"
expect_refusal 'an uncommitted package.json stops the run' 'control-api/package.json has uncommitted changes' \
  'control-api/package.json'
git_q checkout -q -- .
echo '{ "lockfileVersion": 2 }' >control-ui/package-lock.json
run_bump --since "$base"
expect_refusal 'an uncommitted lockfile stops the run' 'control-ui/package-lock.json has uncommitted changes' \
  'control-ui/package-lock.json'
git_q checkout -q -- .
# The manifest regeneration reads every manifest counter's package.json from disk, so an edit to
# one the run does not bump would reach the manifest.
write_package external-rest-api 0.9.99
run_bump --since "$base"
expect_refusal 'an uncommitted external-rest-api package.json stops the run' \
  'external-rest-api/package.json has uncommitted changes' 'external-rest-api/package.json'
git_q checkout -q -- .
write_manifest external-rest-api/src/releaseManifest.ts scratch 0.1.9 0.1.9 0.12.1 0.1.252
run_bump --since "$base"
expect_refusal 'an uncommitted release manifest stops the run' \
  'external-rest-api/src/releaseManifest.ts has uncommitted changes' 'external-rest-api/src/releaseManifest.ts'
git_q checkout -q -- .
# The regeneration rewrites the whole file, so an edit outside its fields is refused too, and so
# is one only staged: the operator's commit would carry it.
echo '// a note' >>external-rest-api/src/releaseManifest.ts
run_bump --since "$base"
expect_refusal 'a comment added to the release manifest stops the run' \
  'external-rest-api/src/releaseManifest.ts has uncommitted changes' 'external-rest-api/src/releaseManifest.ts'
git_q checkout -q -- .
# Staged, then the file on disk put back as committed.
sed -i.bak 's/^  releaseId: string$/  releaseId: string \/\/ staged/' external-rest-api/src/releaseManifest.ts
rm external-rest-api/src/releaseManifest.ts.bak
git_q add external-rest-api/src/releaseManifest.ts
git_q show HEAD:external-rest-api/src/releaseManifest.ts >external-rest-api/src/releaseManifest.ts
run_bump --since "$base"
if [ "$STATUS" -eq 1 ] && printf '%s' "$OUT" | grep -qF 'external-rest-api/src/releaseManifest.ts has uncommitted changes' \
  && [ -z "$(changed)" ] && [ "$(git diff --cached --name-only)" = 'external-rest-api/src/releaseManifest.ts' ]; then
  pass
else
  fail "a staged release manifest edit stops the run: exit $STATUS, changed [$(changed)], staged [$(git diff --cached --name-only)], output [$OUT]"
fi
git_q reset -q --hard
# The regeneration keeps the manifest's releaseId. Without one it would write 'local'.
sed -i.bak "/releaseId: /d" external-rest-api/src/releaseManifest.ts
rm external-rest-api/src/releaseManifest.ts.bak
commit_all 'a manifest without a releaseId'
run_bump --since "$base"
if [ "$STATUS" -eq 1 ] && printf '%s' "$OUT" | grep -qF 'has no releaseId' && [ -z "$(changed)" ] \
  && ! grep -q "'local'" external-rest-api/src/releaseManifest.ts; then
  pass
else
  fail "a missing releaseId is refused, not made 'local': exit $STATUS, output [$OUT], changed [$(changed)]"
fi
git_q reset -q --hard "$work"
# A package.json that does not parse stops the run before any root is written.
printf '{\n<<<<<<< HEAD\n  "version": "0.1.9"\n=======\n  "version": "0.1.10"\n>>>>>>> feature\n}\n' >control-ui/package.json
commit_all 'a conflicted control-ui package.json'
run_bump --since "$base"
expect_refusal 'a parse error writes nothing' 'cannot parse control-ui/package.json at HEAD' ''
git_q reset -q --hard "$work"
write_package control-ui 0.1.8
commit_all 'a lower control-ui counter'
run_bump --since "$base"
expect_refusal 'a counter below the release stops the run' \
  'control-ui/package.json is 0.1.8 at HEAD and 0.1.9 at' ''
git_q reset -q --hard "$work"
git_q rm -q control-ui/package.json
commit_all 'control-ui without its package.json'
run_bump --since "$base"
expect_refusal 'a root that lost its package.json stops the run' 'control-ui/package.json is missing at HEAD' ''
git_q reset -q --hard "$work"
# A manifest regeneration that fails is reported with the counters already written, and a re-run
# once the cause is fixed completes the release preparation.
write_manifest external-rest-api/src/releaseManifest.ts v0.12.0 0.1.9 0.1.9 0.12.1 0.13.0
echo three >external-rest-api/src/code.ts
commit_all 'a manifest floor above desktopVersion'
run_bump --since "$base"
expect_refusal 'a failed manifest regeneration is reported' 'minimumDesktopVersion=0.13.0 is greater than desktopVersion=0.12.1' \
  'control-api/package.json control-ui/package.json external-rest-api/package.json rpc-proxy/package.json'
write_manifest external-rest-api/src/releaseManifest.ts v0.12.0 0.1.9 0.1.9 0.12.1 0.1.252
git_q add external-rest-api/src/releaseManifest.ts
git_q commit -q -m 'fix the floor'
run_bump --since "$base"
write_manifest "$WORK/want-manifest.ts" v0.12.0 0.1.10 0.1.10 0.12.1 0.1.252
if [ "$STATUS" -eq 0 ] && cmp -s "$WORK/want-manifest.ts" external-rest-api/src/releaseManifest.ts \
  && [ "$(version_of external-rest-api)" = 0.1.10 ]; then
  pass
else
  fail "a re-run after a failed manifest regeneration completes: exit $STATUS, output [$OUT], manifest: $(cat external-rest-api/src/releaseManifest.ts)"
fi

# The roots are counterRoots(), which is packageRoots in scripts/prettier/paths.mjs: a change in
# each bumps each, once.
package_roots="$(node --input-type=module -e \
  "const { packageRoots } = await import(process.argv[1]); console.log(packageRoots.join('\\n'))" \
  "$REPO_ROOT/scripts/prettier/paths.mjs" | LC_ALL=C sort)"
# shellcheck disable=SC2086 # One word per root.
new_fixture roots $package_roots
checkpoint="$(git rev-parse HEAD)"
for root in $package_roots; do echo two >"$root/src/code.ts"; done
commit_all 'code in every root'
run_bump --since "$checkpoint"
named="$(printf '%s\n' "$OUT" | sed -n 's|^\(.*\)/package\.json: 0\.1\.9 -> 0\.1\.10$|\1|p' | LC_ALL=C sort)"
if [ "$STATUS" -eq 0 ] && [ "$named" = "$package_roots" ] \
  && [ "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" = "$(printf '%s\n' "$package_roots" | wc -l | tr -d ' ')" ]; then
  pass
else
  fail "every counter root is bumped once: exit $STATUS, roots differ: $(diff <(printf '%s\n' "$package_roots") <(printf '%s\n' "$named") || true)"
fi

# The exported functions, for prepare-release.mjs: importing runs nothing, bumpServiceCounters
# writes the counter files, leaves the manifest to its caller and returns the commit its base
# names, and latestReleaseTag names the tag.
new_fixture library control-api
echo two >control-api/src/code.ts
echo two >external-rest-api/src/code.ts
commit_all 'control-api and external-rest-api code'
# shellcheck disable=SC2016 # JavaScript source.
output="$(node --input-type=module -e '
  const { bumpServiceCounters, latestReleaseTag } = await import(process.argv[1])
  const since = latestReleaseTag(process.cwd())
  console.log(JSON.stringify({ since, result: bumpServiceCounters({ cwd: process.cwd(), since }) }))
' "$PWD/scripts/release/bump-service-counters.mjs" 2>&1)" || true
want='{"since":"v0.12.0","result":{"since":"v0.12.0","sinceCommit":"'"$(git rev-parse 'v0.12.0^{commit}')"'","bumped":[{"root":"control-api","from":"0.1.9","to":"0.1.10"},{"root":"external-rest-api","from":"0.1.9","to":"0.1.10"}],"files":["control-api/package.json","external-rest-api/package.json"]}}'
if [ "$output" = "$want" ] && [ "$(changed)" = 'control-api/package.json external-rest-api/package.json' ]; then
  pass
else
  fail "the functions prepare-release imports: output [$output], changed [$(changed)]"
fi

# A tree with no counter root at HEAD has no counter file to guard. The guard's git diff then gets
# no paths, and without them it would list every changed file, so an unrelated edit would stop it.
mkdir -p "$WORK/no-roots/scripts/release" "$WORK/no-roots/scripts/prettier"
cd "$WORK/no-roots"
git_q init -q -b dev
cp "$REPO_ROOT/scripts/release/"{bump-service-counters,service-counter-roots,update-desktop-release-manifest,release-coordinates}.mjs scripts/release/
cp "$REPO_ROOT/scripts/prettier/paths.mjs" scripts/prettier/
echo one >notes.txt
commit_all 'a tree without counter roots'
echo two >notes.txt
# shellcheck disable=SC2016 # JavaScript source.
output="$(node --input-type=module -e '
  const { bumpServiceCounters } = await import(process.argv[1])
  console.log(JSON.stringify(bumpServiceCounters({ cwd: process.cwd(), since: "HEAD" })))
' "$PWD/scripts/release/bump-service-counters.mjs" 2>&1)" || true
if [ "$output" = '{"since":"HEAD","sinceCommit":"'"$(git rev-parse HEAD)"'","bumped":[],"files":[]}' ] && [ "$(changed)" = 'notes.txt' ]; then
  pass
else
  fail "a tree without counter files ignores an unrelated edit: output [$output], changed [$(changed)]"
fi

printf 'bump-service-counters: %d checks, %d failed\n' "$TESTS_RUN" "$TESTS_FAILED"
[ "$TESTS_RUN" -eq 53 ] || { echo "FAIL: expected 53 checks, ran $TESTS_RUN" >&2; exit 1; }
[ "$TESTS_FAILED" -eq 0 ]
