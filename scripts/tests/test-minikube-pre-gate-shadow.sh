#!/usr/bin/env bash
set -u
FAIL=0
PASS_COUNT=0

# A ghcr cluster runs RELEASE images. Before this harness existed, the pre-gate
# had no idea: it built clerum/<svc>:test, restarted the Deployment, and the pod
# came back on the SAME release digest, because nothing referenced the image it
# had just built. The gate then passed against code that was never deployed --
# the worst outcome this whole change can produce.
#
# Every case here runs the REAL scripts against PATH stubs for
# docker/minikube/kubectl/make, in a throwaway copy of deploy/ + scripts/ with a
# real git history. Nothing needs a cluster or a network.
#
# The assertions are written to die on INVERTED LOGIC, not on a renamed
# identifier: they observe the docker/make/kubectl calls the scripts actually
# make and the refs those calls carry. Swapping the ghcr and local refs in the
# retag, or wrapping the shadow loop in `if false`, fails them.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GHCR_COMPONENT="$REPO_ROOT/deploy/components/ghcr-images/kustomization.yaml"
# Resolved before any case prepends a stub directory to PATH, so a git stub can
# hand every call it does not fail on to the real binary.
TEST_REAL_GIT="$(command -v git)"
export TEST_REAL_GIT

pass() { echo "PASS: $1"; PASS_COUNT=$((PASS_COUNT + 1)); }
fail() { echo "FAIL: $1"; FAIL=1; }

# Cleanup is part of fixture isolation and must affect the suite verdict.
cleanup_fixture() {
  local fixture_dir="$1"
  if ! rm -rf -- "$fixture_dir" || [[ -e "$fixture_dir" || -L "$fixture_dir" ]]; then
    fail "temporary fixture cleanup failed: $fixture_dir"
    return 1
  fi
}

PIN_TAG="$(sed -n 's/^[[:space:]]*newTag:[[:space:]]*\([^[:space:]]*\)[[:space:]]*$/\1/p' "$GHCR_COMPONENT" | sort -u)"
if [ -z "$PIN_TAG" ] || [ "$(printf '%s\n' "$PIN_TAG" | wc -l | tr -d ' ')" != "1" ]; then
  echo "FAIL: could not read a single committed pin from $GHCR_COMPONENT (got '$PIN_TAG')"
  exit 1
fi

# Derived from the manifest, deliberately NOT from the code under test.
ghcr_refs_for_selector() {
  local selector="$1" tag="$2"
  node -e '
    import("'"$REPO_ROOT"'/scripts/release/images-manifest.mjs").then(m => {
      for (const i of m.pullInGhcrMode()) {
        if (!i.name.includes(process.argv[1]) && !m.localRef(i).includes(process.argv[1])) continue
        console.log(`ghcr.io/evenfire-ai/${i.name}:${process.argv[2]}`)
      }
    }).catch(e => { console.error(e.message); process.exit(1) })' "$selector" "$tag"
}

local_ref_for_image() {
  node -e '
    import("'"$REPO_ROOT"'/scripts/release/images-manifest.mjs").then(m => {
      const i = m.IMAGES.find(x => x.name === process.argv[1])
      if (!i) { console.error("no such image"); process.exit(1) }
      console.log(m.localRef(i))
    }).catch(e => { console.error(e.message); process.exit(1) })' "$1"
}

make_stubs() {
  local d=$1
  mkdir -p "$d/bin"
  cat > "$d/bin/docker" <<'STUB'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"${TEST_LOG_FILE:?}"
case "${1:-}" in
  context)
    if [[ "${2:-}" == inspect ]]; then
      if [[ "$*" == *SkipTLSVerify* ]]; then
        printf 'unix:///tmp/evenfire-docker.sock\tfalse\t{}\n'
      else
        printf 'unix:///tmp/evenfire-docker.sock\n'
      fi
    fi
    ;;
  inspect)
    # The only inspect the pre-gate makes is the OCI revision-label read that
    # gives it the commit a release image was built from.
    printf '%s\n' "${TEST_IMAGE_REVISION:-}"
    exit 0
    ;;
  tag)
    if [ "${TEST_DOCKER_TAG_FAILS:-0}" = "1" ]; then
      echo "Error response from daemon: simulated retag failure" >&2
      exit 1
    fi
    exit 0
    ;;
esac
exit 0
STUB
  cat > "$d/bin/minikube" <<'STUB'
#!/usr/bin/env bash
printf 'minikube %s\n' "$*" >>"${TEST_LOG_FILE:?}"
case "$*" in
  *docker-env*)
    if [ "${TEST_MINIKUBE_HANG_DOCKER_ENV:-0}" = "1" ]; then
      trap '' TERM
      while :; do sleep 1; done
    fi
    if [ "${TEST_EMPTY_DOCKER_ENV:-0}" = "1" ]; then
      exit 0
    fi
    echo 'export DOCKER_HOST="tcp://127.0.0.1:2376"'
    exit 0
    ;;
esac
exit 0
STUB
  cat > "$d/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
printf 'kubectl %s\n' "$*" >>"${TEST_LOG_FILE:?}"
case "$*" in
  *"get nodes"*) echo "minikube  Ready  control-plane  1d  v1.30.0"; exit 0 ;;
  *"get configmap"*jsonpath*)
    key="$(printf '%s' "$*" | sed -n 's/.*{\.data\.\([A-Za-z]*\)}.*/\1/p')"
    [ -n "$key" ] || exit 1
    if [ "${TEST_KUBECTL_MARKER_ERROR:-0}" = "1" ]; then
      echo "The connection to the server was refused" >&2
      exit 1
    fi
    # As the real CLI answers: a missing ConfigMap is NotFound, and a key the
    # ConfigMap does not carry prints nothing and succeeds.
    if [ ! -d "${TEST_MARKER_DIR:-/nonexistent}" ]; then
      echo 'Error from server (NotFound): configmaps "clerum-pre-gate-sync-state" not found' >&2
      exit 1
    fi
    file="${TEST_MARKER_DIR}/${key}"
    [ -f "$file" ] || exit 0
    cat "$file"
    exit 0
    ;;
esac
exit 0
STUB
  cat > "$d/bin/make" <<'STUB'
#!/usr/bin/env bash
printf 'make %s T2_SKIP_LOCK=%s T2_LOCK_TOKEN_SET=%s\n' \
  "$*" "${T2_SKIP_LOCK:-false}" "$([ -n "${T2_LOCK_TOKEN:-}" ] && printf true || printf false)" \
  >>"${TEST_LOG_FILE:?}"
exit 0
STUB
  chmod +x "$d/bin/docker" "$d/bin/minikube" "$d/bin/kubectl" "$d/bin/make"
}

# A throwaway repo carrying the REAL deploy/ and scripts/, with a real git
# history so incremental_plan's diffs work, and a stubbed build-images.sh so a
# "build" is observable without Docker.
prepare_repo() {
  local d=$1
  make_stubs "$d"
  mkdir -p "$d/repo"
  cp -R "$REPO_ROOT/deploy" "$d/repo/deploy"
  cp -R "$REPO_ROOT/scripts" "$d/repo/scripts"
  rm -rf "$d/repo/deploy/minikube"
  cat > "$d/repo/scripts/minikube/require-t2-mutation-lock.sh" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
  chmod +x "$d/repo/scripts/minikube/require-t2-mutation-lock.sh"
  # patches/k8s-api-ip.yaml is GENERATED and gitignored (the overlay commits
  # only the .template), so whether the developer's tree has one is incidental.
  # Materialise it deterministically: by the time anything renders, `make
  # minikube-setup` / `make minikube-deploy-all` have written it. Its absence is
  # its own case (assert_a_render_copy_without_the_generated_patch_...), which
  # deletes this file again.
  cp "$d/repo/deploy/overlays/minikube/patches/k8s-api-ip.yaml.template" \
    "$d/repo/deploy/overlays/minikube/patches/k8s-api-ip.yaml"
  # patches/profile-ui-origin.yaml is generated the same way, by the real
  # generator, for a shared profile and against an empty profile cache so the
  # developer's own profiles never leak in.
  rm -f "$d/repo/deploy/overlays/minikube/patches/profile-ui-origin.yaml"
  CLERUM_PROFILE_CACHE_ROOT="$d/profile-cache" \
    env -u CLERUM_PROFILE_PORTS_ENV -u PROFILE_UI_URL \
    bash "$d/repo/scripts/minikube/render-profile-ui-origin-patch.sh" ensure \
    --context clerum-test --overlay-dir "$d/repo/deploy/overlays/minikube" >/dev/null
  cat > "$d/repo/scripts/minikube/build-images.sh" <<'STUB'
#!/usr/bin/env bash
printf 'build-images %s\n' "$*" >>"${TEST_LOG_FILE:?}"
exit 0
STUB
  mkdir -p "$d/repo/control-api/src"
  echo "export const x = 1" > "$d/repo/control-api/src/index.ts"
  # The real ignore rules, so the generated image manifest and API-IP patch are
  # ignored here as they are in a clone and never reach the plan as untracked
  # paths.
  cp "$REPO_ROOT/.gitignore" "$d/repo/.gitignore"
  (
    cd "$d/repo"
    git init -q .
    # Fixture repositories must not launch background maintenance or inherit
    # filesystem monitors while the suite removes them after each scenario.
    git config maintenance.auto false
    git config gc.auto 0
    git config core.fsmonitor false
    git add -A
    git -c user.email=t@t -c user.name=t commit -qm base
  )
}

write_manifest() {
  local d=$1 body=$2
  mkdir -p "$d/repo/deploy/minikube"
  printf '%s' "$body" > "$d/repo/deploy/minikube/.image-manifest.json"
}

repo_head() { git -C "$1/repo" rev-parse HEAD; }

# A cluster sync marker as pre-gate-sync.sh stamps it, served by the kubectl
# stub from TEST_MARKER_DIR="$d/marker". A clean stamp lists no uncommitted
# path and carries the count "0".
write_marker() {
  local d=$1 head=$2 generated=$3 source=$4 tag=$5 count=${6:-0} paths=${7:-}
  mkdir -p "$d/marker"
  printf '%s' "$head" > "$d/marker/gitHead"
  printf '%s' "$generated" > "$d/marker/imagesGeneratedAt"
  printf '%s' "$source" > "$d/marker/imageSource"
  printf '%s' "$tag" > "$d/marker/imageTag"
  printf '%s' "$count" > "$d/marker/uncommittedPathCount"
  printf '%s' "$paths" > "$d/marker/uncommittedPaths"
}

# A git that fails exactly one of the working-tree reads the pre-gate makes,
# named by TEST_GIT_FAIL, and logs that it did. Every other call is real git.
make_failing_git_stub() {
  local d=$1
  cat > "$d/bin/git" <<'STUB'
#!/usr/bin/env bash
read_name=""
case "$*" in
  *" diff --name-only HEAD") read_name=tracked ;;
  *" diff --name-only "*" HEAD") read_name=committed ;;
  *" ls-files --others --exclude-standard") read_name=untracked ;;
esac
if [ -n "$read_name" ] && [ "$read_name" = "${TEST_GIT_FAIL:-}" ]; then
  printf 'git-fail %s\n' "$read_name" >>"${TEST_LOG_FILE:?}"
  echo "fatal: simulated ${read_name} read failure" >&2
  exit 128
fi
exec "${TEST_REAL_GIT:?}" "$@"
STUB
  chmod +x "$d/bin/git"
}

# Loads pre-gate-incremental.sh the way pre-gate-sync.sh does, in a subshell the
# caller controls, and runs $2 with the callers' contract satisfied. That
# includes pre-gate-sync.sh's set -euo pipefail, so a set -u or errexit failure
# the sync would hit fails the case too. Call it as a plain assignment and read
# $? after: on the left of `||`, bash 4.4 and later ignore errexit inside it.
run_incremental() {
  local d=$1 fn=$2
  (
    set -euo pipefail
    PROJECT_DIR="$d/repo"
    PROFILE="clerum-test"
    KC="kubectl --context=${PROFILE}"
    CLUSTER_SYNC_STATE_CONFIGMAP="clerum-pre-gate-sync-state"
    FORCE_CLUSTER_SYNC="${FORCE_CLUSTER_SYNC:-false}"
    log() { printf '[pre-gate-sync] %s\n' "$*"; }
    rollout_if_present() { :; }
    # shellcheck source=/dev/null
    . "$PROJECT_DIR/scripts/minikube/pre-gate-incremental.sh"
    eval "$fn"
  ) 2>&1
}

# ---------------------------------------------------------------------------
# The shadow build itself
# ---------------------------------------------------------------------------

# The whole trick: build LOCALLY, then tag that build with the exact ghcr ref
# the Deployment already references, so IfNotPresent picks it up with no
# manifest edit. Building clerum/control-api:test alone leaves the pod on the
# release digest.
assert_a_targeted_ghcr_build_is_retagged_onto_the_running_ghcr_ref() {
  local d out rc want_local want_ghcr
  d="$(mktemp -d)"
  prepare_repo "$d"
  want_local="$(local_ref_for_image control-api)"
  want_ghcr="ghcr.io/evenfire-ai/control-api:${PIN_TAG}"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
    INCREMENTAL_TARGETS_INIT="control-api|control-plane|control-api" \
      run_incremental "$d" 'INCREMENTAL_TARGETS=("control-api|control-plane|control-api"); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq "build-images --only=control-api" "$d/ops.log" \
     && grep -Fq "docker tag ${want_local} ${want_ghcr}" "$d/ops.log"; then
    pass "a targeted ghcr build is retagged onto the ref the Deployment runs"
  else
    fail "expected 'docker tag ${want_local} ${want_ghcr}'; rc=$rc log=$(cat "$d/ops.log") out=$out"
  fi
  cleanup_fixture "$d"
}

# A SELECTOR IS NOT AN IMAGE NAME. build-images.sh's --only does SUBSTRING
# matching, so --only=workflow builds four images. Resolving the selector to one
# name would shadow one and leave three on their release digests while the
# report claimed the whole selector was covered.
assert_a_multi_image_selector_shadows_every_image_it_builds() {
  local d out rc ref missing="" count
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
      run_incremental "$d" 'INCREMENTAL_TARGETS=("workflow|control-plane|workflow-recipes"); incremental_build_images'
  )"
  rc=$?
  count=0
  while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    count=$((count + 1))
    grep -Fq "docker tag " "$d/ops.log" && grep -Fq " ${ref}" "$d/ops.log" || missing+="${ref} "
  done < <(ghcr_refs_for_selector workflow "$PIN_TAG")
  # An image with no published counterpart carries `-` as its ghcr ref; tagging
  # onto that would put a literal `-` image in the daemon.
  if grep -q 'docker tag .* -$' "$d/ops.log"; then
    missing+="(retagged an unpublished image onto '-') "
  fi
  if [ "$rc" -eq 0 ] && [ "$count" -ge 4 ] && [ -z "$missing" ]; then
    pass "a multi-image selector shadows every image build-images.sh --only builds (${count})"
  else
    fail "selector 'workflow' resolved to ${count} image(s), not shadowed: ${missing:-none}; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The other direction, so the fix cannot be "always retag": a locally built
# cluster runs clerum/* refs, and inventing a ghcr tag there would put an image
# in the daemon that no pod references and no verify expects.
assert_local_mode_never_retags_onto_a_ghcr_ref() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=local IMAGE_TAG="" \
      run_incremental "$d" 'INCREMENTAL_TARGETS=("control-api|control-plane|control-api"); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq "build-images --only=control-api" "$d/ops.log" \
     && ! grep -q 'docker tag' "$d/ops.log" \
     && ! grep -q 'SHADOWED' <<< "$out"; then
    pass "local mode builds the image and never retags it onto a ghcr ref"
  else
    fail "local mode retagged or reported a shadow; rc=$rc log=$(cat "$d/ops.log") out=$out"
  fi
  cleanup_fixture "$d"
}

# Nobody can act on a shadow they cannot see. The report is the difference
# between "the gate is green" and "the gate is green about these two images".
assert_the_shadow_set_is_reported_with_every_ref() {
  local d out rc want
  d="$(mktemp -d)"
  prepare_repo "$d"
  want="ghcr.io/evenfire-ai/control-api:${PIN_TAG}"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
      run_incremental "$d" 'INCREMENTAL_TARGETS=("control-api|control-plane|control-api"); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] && grep -q 'SHADOWED' <<< "$out" && grep -Fq "$want" <<< "$out"; then
    pass "the shadow set is reported explicitly, naming every shadowed ref"
  else
    fail "expected a SHADOWED report naming ${want}; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# With nothing to shadow the report must still run and must say so, or an
# operator reads silence as "my code is deployed".
assert_an_empty_shadow_set_is_reported_as_release_only() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
      run_incremental "$d" 'INCREMENTAL_TARGETS=(); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] && grep -q 'SHADOWED: none' <<< "$out" && grep -Fq "$PIN_TAG" <<< "$out"; then
    pass "an empty shadow set is reported as 'every image is the release build'"
  else
    fail "expected an explicit empty-shadow report naming ${PIN_TAG}; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# A retag that fails leaves the pod on the release digest with a freshly built
# local image nothing references -- exactly the silent-wrong-code state. It has
# to stop the gate.
assert_a_failed_retag_fails_the_pre_gate() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_DOCKER_TAG_FAILS=1 \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
      run_incremental "$d" 'INCREMENTAL_TARGETS=("control-api|control-plane|control-api"); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -ne 0 ] && grep -qi 'undeployed\|could not shadow' <<< "$out"; then
    pass "a failed retag stops the pre-gate instead of reporting a build success"
  else
    fail "expected a non-zero exit naming the failed shadow; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# ---------------------------------------------------------------------------
# What INCREMENTAL_FULL_IMAGE_BUILD means in each mode
# ---------------------------------------------------------------------------

# "Build everything" is the wrong recovery in ghcr mode: it reinstates the
# 20-minute build this change exists to remove and leaves the cluster holding
# clerum/* images the ghcr overlay never references.
assert_a_full_sync_in_ghcr_mode_repulls_instead_of_building_everything() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
      IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" T2_LOCK_TOKEN=test-token \
      run_incremental "$d" 'INCREMENTAL_REPULL_ALL=true; INCREMENTAL_TARGETS=("control-api|control-plane|control-api"); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq "make minikube-pull-images" "$d/ops.log" \
     && grep -Fq 'make minikube-pull-images T2_SKIP_LOCK=true T2_LOCK_TOKEN_SET=true' "$d/ops.log" \
     && ! grep -Fq "make minikube-build-images" "$d/ops.log" \
     && grep -Fq "docker tag $(local_ref_for_image control-api) ghcr.io/evenfire-ai/control-api:${PIN_TAG}" "$d/ops.log"; then
    pass "a ghcr full sync re-pulls the release set, then shadows the changed set on top"
  else
    fail "expected a re-pull followed by the shadow build; rc=$rc log=$(cat "$d/ops.log") out=$out"
  fi
  cleanup_fixture "$d"
}

# Local mode is untouched: a full image build still means build everything.
assert_local_mode_still_builds_everything_on_a_full_image_build() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
      IMAGE_SOURCE=local IMAGE_TAG="" T2_LOCK_TOKEN=test-token \
      run_incremental "$d" 'INCREMENTAL_FULL_IMAGE_BUILD=true; incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq "make minikube-build-images" "$d/ops.log" \
     && grep -Fq 'make minikube-build-images T2_SKIP_LOCK=true T2_LOCK_TOKEN_SET=true' "$d/ops.log" \
     && ! grep -Fq "make minikube-pull-images" "$d/ops.log"; then
    pass "local mode still builds every image when the change cannot be targeted"
  else
    fail "expected a full local build and no pull; rc=$rc log=$(cat "$d/ops.log") out=$out"
  fi
  cleanup_fixture "$d"
}

# pre-gate-sync acquires the profile lock itself before it sources this file.
# minikube-build-images and minikube-pull-images wrap their body in
# with-t2-mutation-lock.sh, which acquires the lock unless T2_SKIP_LOCK=true;
# called without the inherited lease they find the lock held by their own
# parent and refuse with PROFILE_BUSY. Both calls must pass the parent's lease,
# exactly as the minikube-deploy-crds / minikube-deploy-all calls do.
assert_full_image_calls_inherit_the_parent_profile_lock() {
  local d out_local out_ghcr rc_local rc_ghcr build_line pull_line
  d="$(mktemp -d)"
  prepare_repo "$d"
  cat > "$d/bin/make" <<'STUB'
#!/usr/bin/env bash
printf 'make %s T2_SKIP_LOCK=%s T2_LOCK_TOKEN=%s\n' "$*" "${T2_SKIP_LOCK:-}" "${T2_LOCK_TOKEN:-}" >>"${TEST_LOG_FILE:?}"
exit 0
STUB
  chmod +x "$d/bin/make"
  # The parent's state after t2_lock_acquire: it owns the lock, so its own
  # T2_SKIP_LOCK is empty and its token is exported.
  out_local="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=local IMAGE_TAG="" T2_SKIP_LOCK="" T2_LOCK_TOKEN="parent-lease-token" \
      run_incremental "$d" 'INCREMENTAL_FULL_IMAGE_BUILD=true; incremental_build_images'
  )"
  rc_local=$?
  out_ghcr="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" T2_SKIP_LOCK="" T2_LOCK_TOKEN="parent-lease-token" \
      run_incremental "$d" 'INCREMENTAL_REPULL_ALL=true; INCREMENTAL_TARGETS=(); incremental_build_images'
  )"
  rc_ghcr=$?
  build_line="$(grep -c '^make minikube-build-images ' "$d/ops.log")"
  pull_line="$(grep -c '^make minikube-pull-images ' "$d/ops.log")"
  # Liveness: each lock-wrapped target was called exactly once. Only then does
  # the lease assertion mean anything.
  if [ "$rc_local" -eq 0 ] && [ "$rc_ghcr" -eq 0 ] \
     && [ "$build_line" = 1 ] && [ "$pull_line" = 1 ] \
     && grep -Fqx "make minikube-build-images T2_SKIP_LOCK=true T2_LOCK_TOKEN=parent-lease-token" "$d/ops.log" \
     && grep -Fqx "make minikube-pull-images T2_SKIP_LOCK=true T2_LOCK_TOKEN=parent-lease-token" "$d/ops.log"; then
    pass "full-image build and re-pull inherit the parent's profile lock"
  else
    fail "expected build/pull to carry T2_SKIP_LOCK=true and the parent token; rc_local=$rc_local rc_ghcr=$rc_ghcr log=$(cat "$d/ops.log") out_local=$out_local out_ghcr=$out_ghcr"
  fi
  cleanup_fixture "$d"
}

# The minikube-verify-images recipe runs `build-images.sh --verify-only` with no
# mutation-lock wrapper, and build-images.sh returns from
# require_inherited_mutation_lease before any lease check when --verify-only is
# set. T2_SKIP_LOCK / T2_LOCK_TOKEN on that call would therefore be ignored and
# would read as if it needed the lease, so it is called without them. This test
# checks the call sites and the Makefile recipe text only (the --verify-only
# flag is present and no mutation-lock wrapper is); it does not run
# build-images.sh, so the script-side skip is not asserted here. If the recipe
# ever gains a lock wrapper, the recipe check below fails and the call must pass
# the lease like the build and pull calls above.
assert_verify_images_is_called_without_the_lock_lease() {
  local d out_local out_ghcr rc_local rc_ghcr verify_calls bare_calls recipe
  recipe="$(awk '/^minikube-verify-images:/{f=1;next} f&&/^[^\t]/{exit} f' "$REPO_ROOT/Makefile")"
  d="$(mktemp -d)"
  prepare_repo "$d"
  cat > "$d/bin/make" <<'STUB'
#!/usr/bin/env bash
printf 'make %s T2_SKIP_LOCK=%s\n' "$*" "${T2_SKIP_LOCK:-}" >>"${TEST_LOG_FILE:?}"
exit 0
STUB
  chmod +x "$d/bin/make"
  out_local="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=local IMAGE_TAG="" T2_SKIP_LOCK="" T2_LOCK_TOKEN="parent-lease-token" \
      run_incremental "$d" 'INCREMENTAL_FULL_IMAGE_BUILD=true; incremental_build_images'
  )"
  rc_local=$?
  out_ghcr="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" T2_SKIP_LOCK="" T2_LOCK_TOKEN="parent-lease-token" \
      run_incremental "$d" 'INCREMENTAL_REPULL_ALL=true; INCREMENTAL_TARGETS=(); incremental_build_images'
  )"
  rc_ghcr=$?
  verify_calls="$(grep -c '^make minikube-verify-images ' "$d/ops.log")"
  bare_calls="$(grep -Fxc 'make minikube-verify-images T2_SKIP_LOCK=' "$d/ops.log")"
  # Liveness: one verify call per path (full build and re-pull), and the recipe
  # is the verify-only build script, before the absence of a lease means anything.
  if [ "$rc_local" -eq 0 ] && [ "$rc_ghcr" -eq 0 ] \
     && [ "$verify_calls" = 2 ] && [ "$bare_calls" = 2 ] \
     && grep -Fq 'build-images.sh --verify-only' <<< "$recipe" \
     && ! grep -Fq 'mutation-lock' <<< "$recipe"; then
    pass "verify-images takes no lock and is called without the lock lease"
  else
    fail "expected two verify-images calls without T2_SKIP_LOCK and a lock-free recipe; rc_local=$rc_local rc_ghcr=$rc_ghcr verify=$verify_calls bare=$bare_calls log=$(cat "$d/ops.log") recipe=$recipe out_local=$out_local out_ghcr=$out_ghcr"
  fi
  cleanup_fixture "$d"
}

# An unmapped runtime path in ghcr mode is the one case the shadow cannot cover:
# there is no image to build. Passing here would gate against undeployed code,
# so it must stop, name the path, and name a remedy that works.
assert_an_unmapped_change_hard_fails_in_ghcr_mode_with_a_remedy() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
      run_incremental "$d" 'INCREMENTAL_FULL_IMAGE_BUILD=true; INCREMENTAL_FULL_IMAGE_BUILD_REASON=unmapped; INCREMENTAL_UNMAPPED=("some/unmapped/file.ts"); incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -ne 0 ] \
     && grep -Fq 'some/unmapped/file.ts' <<< "$out" \
     && grep -Fq 'minikube-setup-local' <<< "$out"; then
    pass "an unmapped change in ghcr mode hard-fails, naming the path and a working remedy"
  else
    fail "expected a hard fail naming the unmapped path and minikube-setup-local; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The same rule for the other unrecoverable case: no baseline means the shadow
# set is unknowable, and "shadow nothing" would read as "everything is fine".
assert_an_unresolvable_baseline_hard_fails_in_ghcr_mode() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    IMAGE_SOURCE=ghcr IMAGE_TAG=latest \
      run_incremental "$d" 'INCREMENTAL_FULL_IMAGE_BUILD=true; INCREMENTAL_FULL_IMAGE_BUILD_REASON=no-baseline; incremental_build_images'
  )"
  rc=$?
  if [ "$rc" -ne 0 ] \
     && grep -Fq 'minikube-setup-local' <<< "$out" \
     && grep -q 'baseline' <<< "$out"; then
    pass "an unresolvable release baseline hard-fails instead of gating on release code"
  else
    fail "expected a hard fail naming the missing baseline and a remedy; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# ---------------------------------------------------------------------------
# Where the shadow baseline comes from
# ---------------------------------------------------------------------------

# Published images carry org.opencontainers.image.revision (build-publish.yml),
# so a ghcr cluster with no usable marker still knows exactly which commit its
# release images were built from -- including on the `latest` bootstrap tag,
# which resolves to no git ref at all.
assert_the_release_image_revision_label_supplies_the_missing_baseline() {
  local d out rc base
  d="$(mktemp -d)"
  prepare_repo "$d"
  base="$(repo_head "$d")"
  echo "// changed" >> "$d/repo/control-api/src/index.ts"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_IMAGE_REVISION="$base" \
    TEST_MARKER_DIR="$d/nomarker" \
    IMAGE_SOURCE=ghcr IMAGE_TAG=latest \
      run_incremental "$d" 'incremental_plan; echo "targets=$(incremental_target_summary) full=${INCREMENTAL_FULL_IMAGE_BUILD} repull=${INCREMENTAL_REPULL_ALL}"'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq 'targets=control-api' <<< "$out" \
     && grep -Fq 'full=false' <<< "$out" \
     && grep -Fq 'repull=true' <<< "$out"; then
    pass "the release image's revision label supplies the baseline when no marker exists"
  else
    fail "expected a control-api-only plan from the revision label; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# Without a marker AND without a resolvable release revision there is no
# baseline at all, and the plan must say so rather than compute an empty delta.
assert_no_marker_and_no_revision_label_fails_closed() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  echo "// changed" >> "$d/repo/control-api/src/index.ts"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_IMAGE_REVISION="" \
    TEST_MARKER_DIR="$d/nomarker" \
    IMAGE_SOURCE=ghcr IMAGE_TAG=latest \
      run_incremental "$d" 'incremental_plan; echo "full=${INCREMENTAL_FULL_IMAGE_BUILD} reason=${INCREMENTAL_FULL_IMAGE_BUILD_REASON}"'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq 'full=true' <<< "$out" \
     && grep -Fq 'reason=no-baseline' <<< "$out"; then
    pass "no marker and no revision label fails closed with an explicit reason"
  else
    fail "expected full=true reason=no-baseline; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The baseline read runs inside a command substitution, so a diagnostic printed
# on stdout there would be captured AS the baseline and then diffed against.
# A daemon this pre-gate cannot reach must produce no baseline at all. Under
# pre-gate-sync.sh's errexit the failed read stops the plan where it happens,
# naming the daemon, before any delta is derived.
assert_an_unreachable_docker_daemon_cannot_become_a_baseline() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  cat > "$d/bin/minikube" <<'STUB'
#!/usr/bin/env bash
printf 'minikube %s\n' "$*" >>"${TEST_LOG_FILE:?}"
echo "minikube: profile not found" >&2
exit 1
STUB
  chmod +x "$d/bin/minikube"
  echo "// changed" >> "$d/repo/control-api/src/index.ts"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/nomarker" \
    IMAGE_SOURCE=ghcr IMAGE_TAG=latest \
      run_incremental "$d" 'incremental_plan; echo "full=${INCREMENTAL_FULL_IMAGE_BUILD} reason=${INCREMENTAL_FULL_IMAGE_BUILD_REASON}"'
  )"
  rc=$?
  if [ "$rc" -ne 0 ] \
     && grep -Fq 'minikube -p clerum-test docker-env' "$d/ops.log" \
     && grep -Fq 'DOCKER_ENV_UNRESOLVED' <<< "$out" \
     && ! grep -Fq 'deriving the shadow set' <<< "$out" \
     && ! grep -q '^full=' <<< "$out"; then
    pass "an unreachable Docker daemon stops the plan instead of becoming a baseline"
  else
    fail "expected the plan to stop on DOCKER_ENV_UNRESOLVED from an unreachable daemon; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The plan's delta is three git reads. Read as empty, a failed one says "nothing
# changed": the sync builds nothing, skips the database reconcile and the GFS
# verification, and stamps a marker. Each read must stop the plan instead. The
# positive control gives each read a path of its own, so the three selectors in
# its plan prove all three reads ran.
assert_an_unreadable_plan_delta_stops_the_sync() {
  local d base out rc mode bad=""
  d="$(mktemp -d)"
  prepare_repo "$d"
  make_failing_git_stub "$d"
  mkdir -p "$d/repo/rpc-proxy/src"
  echo "export const y = 1" > "$d/repo/rpc-proxy/src/index.ts"
  git -C "$d/repo" add -A
  git -C "$d/repo" -c user.email=t@t -c user.name=t commit -qm release
  base="$(repo_head "$d")"
  echo "// committed" >> "$d/repo/control-api/src/index.ts"
  git -C "$d/repo" -c user.email=t@t -c user.name=t commit -qam committed
  echo "// edited" >> "$d/repo/rpc-proxy/src/index.ts"
  mkdir -p "$d/repo/mcp-host/src"
  echo "export const z = 1" > "$d/repo/mcp-host/src/new.ts"
  for mode in none committed tracked untracked; do
    out="$(
      PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_GIT_FAIL="$mode" \
      TEST_IMAGE_REVISION="$base" TEST_MARKER_DIR="$d/nomarker" \
      IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" \
        run_incremental "$d" 'incremental_plan; echo "targets=$(incremental_target_summary)"'
    )"
    rc=$?
    if [ "$mode" = none ]; then
      if [ "$rc" -ne 0 ] \
         || ! grep -Eq '^targets=.*control-api' <<< "$out" \
         || ! grep -Eq '^targets=.*rpc-proxy' <<< "$out" \
         || ! grep -Eq '^targets=.*mcp-host' <<< "$out"; then
        bad+="control(rc=$rc out=$out) "
      fi
    elif [ "$rc" -eq 0 ] \
         || ! grep -Fqx "git-fail ${mode}" "$d/ops.log" \
         || ! grep -Fq 'PLAN_INPUT_UNREADABLE' <<< "$out" \
         || grep -q '^targets=' <<< "$out"; then
      bad+="${mode}(rc=$rc out=$out) "
    fi
  done
  if [ -z "$bad" ]; then
    pass "each unreadable git read in the plan's delta stops the sync before it plans"
  else
    fail "an unreadable plan delta did not stop the sync: ${bad}log=$(cat "$d/ops.log")"
  fi
  cleanup_fixture "$d"
}

# A `make minikube-setup` between two pre-gates re-pulls every release image and
# DISCARDS the shadows, while leaving the marker untouched. Trusting the
# marker's gitHead there computes an empty delta and gates on release code.
assert_a_re_acquisition_invalidates_the_marker_baseline_in_ghcr_mode() {
  local d out rc head
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_marker "$d" "$head" "2026-08-06T00:00:00Z" ghcr "$PIN_TAG"
  write_manifest "$d" '{"generated":"2026-08-06T09:99:99Z","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT="2026-08-06T09:99:99Z" \
      run_incremental "$d" 'echo "baseline=[$(incremental_marker_git_head)]"'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] && grep -Fq 'baseline=[]' <<< "$out"; then
    pass "a re-acquisition since the marker invalidates its gitHead baseline in ghcr mode"
  else
    fail "expected an empty baseline after a re-acquisition; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# A local rebuild can also replace image IDs without changing gitHead. The
# incremental planner must not treat that newer acquisition as proof that the
# old deployment is still the image set being tested.
assert_a_re_acquisition_invalidates_the_marker_baseline_in_local_mode() {
  local d out rc head
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_marker "$d" "$head" "2026-08-06T00:00:00Z" local ""
  write_manifest "$d" '{"generated":"2026-08-06T09:99:99Z","imageSource":"local","imageTag":"","images":{}}'
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    IMAGE_SOURCE=local IMAGE_TAG="" IMAGES_GENERATED_AT="2026-08-06T09:99:99Z" \
      run_incremental "$d" 'echo "baseline=[$(incremental_marker_git_head)]"'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] && grep -Fq 'baseline=[]' <<< "$out"; then
    pass "a newer local image acquisition invalidates its gitHead baseline"
  else
    fail "expected an empty local baseline after a re-acquisition; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The complement, so the fix cannot be "never trust the marker": an untouched
# image set keeps its baseline, which is what makes the incremental path fast.
assert_an_untouched_image_set_keeps_the_marker_baseline() {
  local d out rc head
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_marker "$d" "$head" "2026-08-06T00:00:00Z" ghcr "$PIN_TAG"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT="2026-08-06T00:00:00Z" \
      run_incremental "$d" 'echo "baseline=[$(incremental_marker_git_head)]"'
  )"
  rc=$?
  if [ "$rc" -eq 0 ] && grep -Fq "baseline=[${head}]" <<< "$out"; then
    pass "an untouched image set keeps the marker's gitHead as the shadow baseline"
  else
    fail "expected baseline=[${head}]; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# A MINIKUBE_IMAGE_TAG override changes the tag a run resolves without pulling
# or rendering anything. The plan compared only gitHead and the acquisition
# stamp, found nothing to do, and the marker was stamped with the new tag while
# every pod kept the old one. A re-pull alone leaves the Deployments on the old
# tag, so the full deployment is asserted with it. The same-tag run keeps the
# marker baseline, and a marker that cannot be read proves no render either.
assert_a_tag_override_on_a_synced_profile_re_pulls_and_re_deploys() {
  local d head out_new out_same out_err rc_new rc_same rc_err
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_manifest "$d" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  write_marker "$d" "$head" g7 ghcr "$PIN_TAG"
  out_new="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_IMAGE_REVISION="$head" \
    IMAGE_SOURCE=ghcr IMAGE_TAG=override-tag IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_new=$?
  out_same="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_IMAGE_REVISION="$head" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_same=$?
  out_err="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_KUBECTL_MARKER_ERROR=1 TEST_IMAGE_REVISION="$head" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_err=$?
  if [ "$rc_new" -eq 0 ] && [ "$rc_same" -eq 0 ] && [ "$rc_err" -eq 0 ] \
     && grep -Fqx 'plan repull=true deploy=true build=false' <<< "$out_new" \
     && grep -Fq "ghcr:override-tag is unproven (marker=ghcr:${PIN_TAG})" <<< "$out_new" \
     && grep -Fqx 'plan repull=false deploy=false build=false' <<< "$out_same" \
     && ! grep -Fq 'No usable marker baseline' <<< "$out_same" \
     && grep -Fqx 'plan repull=true deploy=true build=false' <<< "$out_err" \
     && grep -Fq 'WARNING: unable to read' <<< "$out_err"; then
    pass "a tag override on a synced profile re-pulls and re-deploys; the same tag keeps the baseline"
  else
    fail "expected override -> repull+deploy, same tag -> neither, unreadable marker -> repull+deploy; rc=$rc_new/$rc_same/$rc_err new=$out_new same=$out_same err=$out_err"
  fi
  cleanup_fixture "$d"
}

# The same override on a profile no sync has stamped yet: setup rendered the
# tag it recorded in the image manifest, and the override names another.
assert_a_tag_override_on_an_unsynced_profile_re_deploys() {
  local d base out_new out_same rc_new rc_same
  d="$(mktemp -d)"
  prepare_repo "$d"
  base="$(repo_head "$d")"
  write_manifest "$d" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  out_new="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/nomarker" \
    TEST_IMAGE_REVISION="$base" \
    IMAGE_SOURCE=ghcr IMAGE_TAG=override-tag IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_new=$?
  out_same="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/nomarker" \
    TEST_IMAGE_REVISION="$base" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_same=$?
  if [ "$rc_new" -eq 0 ] && [ "$rc_same" -eq 0 ] \
     && grep -Fqx 'plan repull=true deploy=true build=false' <<< "$out_new" \
     && grep -Fq "ghcr:override-tag is unproven (manifest=ghcr:${PIN_TAG})" <<< "$out_new" \
     && grep -Fqx 'plan repull=true deploy=false build=false' <<< "$out_same"; then
    pass "a tag override on an unsynced profile re-deploys; setup's own tag only re-pulls"
  else
    fail "expected override -> repull+deploy and the recorded tag -> repull only; rc=$rc_new/$rc_same new=$out_new same=$out_same"
  fi
  cleanup_fixture "$d"
}

# A marker stamped at the tag this run resolves does not prove the render when
# an image acquisition at another tag has happened since. A sync at one tag, then
# `MINIKUBE_IMAGE_TAG=<other> make minikube-setup`, then a pre-gate back at the
# first tag left the pods on <other> under a marker naming the first. The image
# manifest records that acquisition, so it must agree too. When it records the
# resolved tag, the stale marker costs a re-pull and no render.
assert_an_acquisition_at_another_tag_since_the_marker_re_deploys() {
  local d head out_other out_same rc_other rc_same
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_marker "$d" "$head" g7 ghcr "$PIN_TAG"
  write_manifest "$d" '{"generated":"g8","imageSource":"ghcr","imageTag":"other-tag","images":{}}'
  out_other="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_IMAGE_REVISION="$head" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g8 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_other=$?
  write_manifest "$d" '{"generated":"g8","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  out_same="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_IMAGE_REVISION="$head" \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g8 \
      run_incremental "$d" 'incremental_plan; echo "plan repull=${INCREMENTAL_REPULL_ALL} deploy=${INCREMENTAL_FULL_DEPLOYMENT} build=${INCREMENTAL_FULL_IMAGE_BUILD}"'
  )"
  rc_same=$?
  if [ "$rc_other" -eq 0 ] && [ "$rc_same" -eq 0 ] \
     && grep -Fqx 'plan repull=true deploy=true build=false' <<< "$out_other" \
     && grep -Fq "ghcr:${PIN_TAG} is unproven (manifest=ghcr:other-tag)" <<< "$out_other" \
     && grep -Fqx 'plan repull=true deploy=false build=false' <<< "$out_same"; then
    pass "an acquisition at another tag since the marker re-deploys; one at the same tag only re-pulls"
  else
    fail "expected another-tag acquisition -> repull+deploy, same-tag -> repull only; rc=$rc_other/$rc_same other=$out_other same=$out_same"
  fi
  cleanup_fixture "$d"
}

# A forced ghcr sync re-pulls every release image, which discards the shadows
# earlier syncs built. Its delta must therefore start at the release commit: from
# the marker's gitHead it is empty, and control-api, shadowed by the sync that
# stamped the marker, would go back to release code under a marker naming HEAD.
# Without --force-cluster-sync nothing is re-pulled and the marker baseline holds.
assert_a_forced_ghcr_sync_shadows_every_change_since_the_release() {
  local d base head out_forced out_plain rc_forced rc_plain
  d="$(mktemp -d)"
  prepare_repo "$d"
  base="$(repo_head "$d")"
  echo "// shadowed by an earlier sync" >> "$d/repo/control-api/src/index.ts"
  git -C "$d/repo" -c user.email=t@t -c user.name=t commit -qam change
  head="$(repo_head "$d")"
  write_manifest "$d" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  write_marker "$d" "$head" g7 ghcr "$PIN_TAG"
  out_forced="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_IMAGE_REVISION="$base" FORCE_CLUSTER_SYNC=true \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan targets=$(incremental_target_summary) repull=${INCREMENTAL_REPULL_ALL}"'
  )"
  rc_forced=$?
  out_plain="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
    TEST_IMAGE_REVISION="$base" FORCE_CLUSTER_SYNC=false \
    IMAGE_SOURCE=ghcr IMAGE_TAG="$PIN_TAG" IMAGES_GENERATED_AT=g7 \
      run_incremental "$d" 'incremental_plan; echo "plan targets=$(incremental_target_summary) repull=${INCREMENTAL_REPULL_ALL}"'
  )"
  rc_plain=$?
  if [ "$rc_forced" -eq 0 ] && [ "$rc_plain" -eq 0 ] \
     && grep -Fqx 'plan targets=control-api repull=true' <<< "$out_forced" \
     && grep -Fq "release images' commit ${base:0:12}" <<< "$out_forced" \
     && grep -Fqx 'plan targets=none repull=false' <<< "$out_plain"; then
    pass "a forced ghcr sync shadows every change since the release commit it re-pulls"
  else
    fail "expected forced -> control-api from the release commit, plain -> none; rc=$rc_forced/$rc_plain forced=$out_forced plain=$out_plain"
  fi
  cleanup_fixture "$d"
}

# A sync over an uncommitted control-api edit builds that edit into the image,
# and its marker names only HEAD. Once the edit is reverted the tree equals HEAD
# again, so the plan saw no delta, built nothing, and stamped a valid marker over
# the image still running the reverted code. The marker now lists the paths, and
# the plan rebuilds each one, in both modes. A clean stamp keeps the empty plan.
# A marker with no count (stamped before the list existed) or with a count its
# list does not match is no baseline at all.
assert_a_reverted_uncommitted_change_is_rebuilt() {
  local d head out rc bad="" scenario mode tag want
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  for scenario in local-dirty local-clean local-legacy local-mismatch ghcr-dirty; do
    mode="${scenario%%-*}"
    tag=""
    [ "$mode" = ghcr ] && tag="$PIN_TAG"
    write_manifest "$d" '{"generated":"g7","imageSource":"'"$mode"'","imageTag":"'"$tag"'","images":{}}'
    rm -rf "$d/marker"
    case "$scenario" in
      *-dirty) write_marker "$d" "$head" g7 "$mode" "$tag" 1 "control-api/src/index.ts" ;;
      *-clean) write_marker "$d" "$head" g7 "$mode" "$tag" ;;
      *-legacy)
        write_marker "$d" "$head" g7 "$mode" "$tag"
        rm -f "$d/marker/uncommittedPathCount" "$d/marker/uncommittedPaths"
        ;;
      *-mismatch) write_marker "$d" "$head" g7 "$mode" "$tag" 2 "control-api/src/index.ts" ;;
    esac
    case "$scenario" in
      local-dirty) want='plan targets=control-api build=false reason= repull=false' ;;
      local-clean) want='plan targets=none build=false reason= repull=false' ;;
      local-legacy|local-mismatch) want='plan targets=none build=true reason=no-marker repull=false' ;;
      ghcr-dirty) want='plan targets=control-api build=false reason= repull=false' ;;
    esac
    out="$(
      PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_MARKER_DIR="$d/marker" \
      IMAGE_SOURCE="$mode" IMAGE_TAG="$tag" IMAGES_GENERATED_AT=g7 \
        run_incremental "$d" 'incremental_plan; echo "plan targets=$(incremental_target_summary) build=${INCREMENTAL_FULL_IMAGE_BUILD} reason=${INCREMENTAL_FULL_IMAGE_BUILD_REASON} repull=${INCREMENTAL_REPULL_ALL}"'
    )"
    rc=$?
    if [ "$rc" -ne 0 ] || ! grep -Fqx "$want" <<< "$out"; then
      bad+="${scenario}(rc=$rc want='$want' out=$out) "
    fi
  done
  if [ -z "$bad" ] && [ -z "$(git -C "$d/repo" status --porcelain)" ]; then
    pass "a reverted uncommitted change the marker lists is rebuilt; a marker without the list is no baseline"
  else
    fail "the plan ignored the marker's uncommitted paths: ${bad}status=$(git -C "$d/repo" status --porcelain)"
  fi
  cleanup_fixture "$d"
}

# The stamp side: every path uncommitted when the sync planned (reverted since)
# or when it stamps lands in the marker with its count, a clean tree stamps "0",
# and a working tree that cannot be read stamps nothing.
assert_the_marker_records_every_uncommitted_path() {
  local d c f out rc out_clean rc_clean out_fail rc_fail
  d="$(mktemp -d)"
  c="$(mktemp -d)"
  f="$(mktemp -d)"
  prepare_repo "$d"
  prepare_repo "$c"
  prepare_repo "$f"
  make_failing_git_stub "$f"
  for x in "$d" "$c" "$f"; do
    write_manifest "$x" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  done
  echo "// uncommitted" >> "$d/repo/control-api/src/index.ts"
  mkdir -p "$d/repo/rpc-proxy/src"
  echo "export const y = 1" > "$d/repo/rpc-proxy/src/new.ts"
  echo "// uncommitted" >> "$f/repo/control-api/src/index.ts"
  out="$(
    (
      set +u
      PATH="$d/bin:$PATH"; TEST_LOG_FILE="$d/ops.log"; TMPDIR="$d/state"
      export PATH TEST_LOG_FILE TMPDIR
      source_pre_gate_marker_fns "$d" >/dev/null
      INCREMENTAL_UNCOMMITTED_PATHS="mcp-host/src/reverted.ts"
      persist_cluster_marker fingerprint-a fingerprint-b
    ) 2>&1
  )"
  rc=$?
  out_clean="$(
    (
      set +u
      PATH="$c/bin:$PATH"; TEST_LOG_FILE="$c/ops.log"; TMPDIR="$c/state"
      export PATH TEST_LOG_FILE TMPDIR
      source_pre_gate_marker_fns "$c" >/dev/null
      persist_cluster_marker fingerprint-a fingerprint-b
    ) 2>&1
  )"
  rc_clean=$?
  out_fail="$(
    (
      set +u
      PATH="$f/bin:$PATH"; TEST_LOG_FILE="$f/ops.log"; TMPDIR="$f/state"
      export PATH TEST_LOG_FILE TMPDIR
      source_pre_gate_marker_fns "$f" >/dev/null
      TEST_GIT_FAIL=untracked
      export TEST_GIT_FAIL
      persist_cluster_marker fingerprint-a fingerprint-b
    ) 2>&1
  )"
  rc_fail=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq -- '--from-literal=uncommittedPathCount=3' "$d/ops.log" \
     && grep -Fqx -- 'mcp-host/src/reverted.ts' "$d/ops.log" \
     && grep -Fq -- '--from-literal=uncommittedPaths=control-api/src/index.ts' "$d/ops.log" \
     && grep -Fq -- 'rpc-proxy/src/new.ts --from-literal=gate=' "$d/ops.log" \
     && [ "$rc_clean" -eq 0 ] \
     && grep -Fq -- '--from-literal=uncommittedPathCount=0 --from-literal=uncommittedPaths= ' "$c/ops.log" \
     && [ "$rc_fail" -ne 0 ] \
     && grep -Fqx 'git-fail untracked' "$f/ops.log" \
     && grep -Fq 'cannot list the uncommitted paths' <<< "$out_fail" \
     && ! grep -Fq 'create configmap' "$f/ops.log"; then
    pass "the marker records every uncommitted path with its count, and a failed read stamps nothing"
  else
    fail "the marker's uncommitted paths are wrong; rc=$rc/$rc_clean/$rc_fail log=$(cat "$d/ops.log") clean=$(cat "$c/ops.log") failed=$(cat "$f/ops.log") out=$out out_clean=$out_clean out_fail=$out_fail"
  fi
  cleanup_fixture "$d"
  cleanup_fixture "$c"
  cleanup_fixture "$f"
}

# ---------------------------------------------------------------------------
# The mode the pre-gate assumes, and the marker that records it
# ---------------------------------------------------------------------------

# Runs pre-gate-sync.sh up to its configuration seam. No cluster call happens
# before that point.
run_pre_gate_config() {
  local d=$1; shift
  (
    cd "$d/repo" || exit 1
    PATH="$d/bin:$PATH" \
    TEST_LOG_FILE="$d/ops.log" \
    TMPDIR="$d/state" \
    PRE_GATE_SYNC_CONFIG_ONLY=true \
    env "$@" bash "$d/repo/scripts/minikube/pre-gate-sync.sh" --gate manual
  ) 2>&1
}

# A cluster set up in one mode and pre-gated in the other must not silently
# agree. What the cluster RUNS decides, and that is recorded by whichever writer
# last acquired images -- not by whatever IMAGE_SOURCE this shell defaults to.
assert_the_pre_gate_adopts_the_recorded_cluster_mode_over_the_environment() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  out="$(run_pre_gate_config "$d" IMAGE_SOURCE=local)"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq "imageSource=ghcr" <<< "$out" \
     && grep -Fq "imageTag=${PIN_TAG}" <<< "$out" \
     && grep -Fq "renderDir=${d}/repo/deploy/overlays/minikube-ghcr" <<< "$out"; then
    pass "the pre-gate adopts the mode the cluster's images were acquired in"
  else
    fail "expected the recorded ghcr mode to win over IMAGE_SOURCE=local; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The other direction, so the fix cannot be "always ghcr": a locally built
# cluster must render the local overlay even though ghcr is the default.
assert_a_recorded_local_build_renders_the_local_overlay() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"local","images":{}}'
  out="$(run_pre_gate_config "$d")"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq "imageSource=local" <<< "$out" \
     && grep -Fq "renderDir=${d}/repo/deploy/overlays/minikube" <<< "$out" \
     && ! grep -q "minikube-ghcr" <<< "$out"; then
    pass "a recorded local build renders the local overlay despite the ghcr default"
  else
    fail "expected the local overlay for a recorded local build; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# The migration Job EXTRACTS THE CONTROL-API IMAGE from the overlay it renders.
# Rendering the local overlay on a ghcr cluster yields clerum/control-api:test,
# which does not exist there, so the Job ImagePullBackOffs on every ghcr
# pre-gate; rendering the pinned ghcr overlay when the cluster runs an
# overridden tag pulls an image the cluster never had.
assert_the_migration_job_renders_the_overlay_the_cluster_runs() {
  local d out rc hardcoded
  d="$(mktemp -d)"
  prepare_repo "$d"
  hardcoded='--overlay "${PROJECT_DIR}/deploy/overlays/minikube"'
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"latest","images":{}}'
  out="$(run_pre_gate_config "$d")"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -q "renderDir=.*/deploy/overlays/minikube-ghcr" <<< "$out" \
     && grep -Fq 'newTag: latest' "$(grep -o 'renderDir=.*' <<< "$out" | head -1 | cut -d= -f2-)/../../components/ghcr-images/kustomization.yaml" \
     && ! grep -Fq -- "$hardcoded" "$REPO_ROOT/scripts/minikube/pre-gate-sync.sh" \
     && grep -Fq -- '--overlay "${PRE_GATE_RENDER_DIR}"' "$REPO_ROOT/scripts/minikube/pre-gate-sync.sh"; then
    pass "the migration Job renders the overlay (and tag) the cluster actually runs"
  else
    fail "the migration overlay does not follow the cluster's mode/tag; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# Sourcing the script stops at the same seam, which leaves its marker functions
# defined and callable against the stubbed kubectl.
source_pre_gate_marker_fns() {
  local d=$1
  cd "$d/repo" || return 1
  PRE_GATE_SYNC_CONFIG_ONLY=true
  export PRE_GATE_SYNC_CONFIG_ONLY
  # A sourced script sees the SOURCING function's positional parameters, and
  # pre-gate-sync.sh rejects unknown arguments. Clear them first.
  set --
  # shellcheck source=/dev/null
  . "$d/repo/scripts/minikube/pre-gate-sync.sh"
}

# gitHead alone cannot tell a ghcr cluster from a local one, nor v0.6.0 from
# latest. Both belong in the marker or a mode change reads as "in sync".
assert_the_marker_records_the_image_source_and_tag() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  out="$(
    (
      set +u
      PATH="$d/bin:$PATH"
      TEST_LOG_FILE="$d/ops.log"
      TMPDIR="$d/state"
      export PATH TEST_LOG_FILE TMPDIR
      source_pre_gate_marker_fns "$d" >/dev/null
      persist_cluster_marker fingerprint-a fingerprint-b
    ) 2>&1
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fq -- "--from-literal=imageSource=ghcr" "$d/ops.log" \
     && grep -Fq -- "--from-literal=imageTag=${PIN_TAG}" "$d/ops.log" \
     && grep -Fq -- "--from-literal=imagesGeneratedAt=g7" "$d/ops.log" \
     && grep -Fq -- "--from-literal=gitHead=" "$d/ops.log"; then
    pass "the marker records imageSource, imageTag and the image-acquisition stamp beside gitHead"
  else
    fail "the marker does not record the image mode; rc=$rc log=$(cat "$d/ops.log") out=$out"
  fi
  cleanup_fixture "$d"
}

# A marker written by a ghcr pre-gate must not match a local one.
marker_matches_for() {
  local d=$1
  (
    set +u
    PATH="$d/bin:$PATH"
    TEST_LOG_FILE="$d/ops.log"
    TEST_MARKER_DIR="$d/marker"
    TMPDIR="$d/state"
    export PATH TEST_LOG_FILE TEST_MARKER_DIR TMPDIR
    source_pre_gate_marker_fns "$d" >/dev/null
    printf '%s' "$WORKTREE_ID" > "$d/marker/worktreeId"
    cluster_marker_matches fingerprint-a "$WORKTREE_ID"
  ) >/dev/null 2>&1
}

assert_a_mode_change_forces_a_full_resync() {
  local d rc_same rc_diff head
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_manifest "$d" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  mkdir -p "$d/marker"
  printf '%s' "fingerprint-a" > "$d/marker/clusterFingerprint"
  printf '%s' "$head" > "$d/marker/gitHead"
  printf '%s' "g7" > "$d/marker/imagesGeneratedAt"
  printf '%s' "$PIN_TAG" > "$d/marker/imageTag"
  printf '%s' "ghcr" > "$d/marker/imageSource"
  marker_matches_for "$d"; rc_same=$?
  printf '%s' "local" > "$d/marker/imageSource"
  marker_matches_for "$d"; rc_diff=$?
  if [ "$rc_same" -eq 0 ] && [ "$rc_diff" -ne 0 ]; then
    pass "an identical marker matches and a changed imageSource forces a resync"
  else
    fail "expected match=0 and mode-change!=0; got same=$rc_same changed=$rc_diff"
  fi
  cleanup_fixture "$d"
}

# The tag is half the coordinate: v0.6.0 and latest are different clusters.
assert_a_tag_change_forces_a_full_resync() {
  local d rc_same rc_diff head
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_manifest "$d" '{"generated":"g7","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  mkdir -p "$d/marker"
  printf '%s' "fingerprint-a" > "$d/marker/clusterFingerprint"
  printf '%s' "$head" > "$d/marker/gitHead"
  printf '%s' "g7" > "$d/marker/imagesGeneratedAt"
  printf '%s' "ghcr" > "$d/marker/imageSource"
  printf '%s' "$PIN_TAG" > "$d/marker/imageTag"
  marker_matches_for "$d"; rc_same=$?
  printf '%s' "some-other-tag" > "$d/marker/imageTag"
  marker_matches_for "$d"; rc_diff=$?
  if [ "$rc_same" -eq 0 ] && [ "$rc_diff" -ne 0 ]; then
    pass "an identical marker matches and a changed image tag forces a resync"
  else
    fail "expected match=0 and tag-change!=0; got same=$rc_same changed=$rc_diff"
  fi
  cleanup_fixture "$d"
}

# A setup between two pre-gates replaces every image and discards the shadows.
# Without this the marker still matches and no sync runs at all.
assert_a_re_acquisition_forces_a_full_resync() {
  local d rc_same rc_diff head
  d="$(mktemp -d)"
  prepare_repo "$d"
  head="$(repo_head "$d")"
  write_manifest "$d" '{"generated":"g8","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  mkdir -p "$d/marker"
  printf '%s' "fingerprint-a" > "$d/marker/clusterFingerprint"
  printf '%s' "$head" > "$d/marker/gitHead"
  printf '%s' "ghcr" > "$d/marker/imageSource"
  printf '%s' "$PIN_TAG" > "$d/marker/imageTag"
  printf '%s' "g8" > "$d/marker/imagesGeneratedAt"
  marker_matches_for "$d"; rc_same=$?
  printf '%s' "g7" > "$d/marker/imagesGeneratedAt"
  marker_matches_for "$d"; rc_diff=$?
  if [ "$rc_same" -eq 0 ] && [ "$rc_diff" -ne 0 ]; then
    pass "a marker stamped before the last image acquisition forces a full resync"
  else
    fail "expected match=0 and stale-acquisition!=0; got same=$rc_same stale=$rc_diff"
  fi
  cleanup_fixture "$d"
}

# ---------------------------------------------------------------------------
# The other mode-crossing path: the full overlay apply
# ---------------------------------------------------------------------------

# `make minikube-deploy-all` hardcoded deploy/overlays/minikube, so a deploy/*
# change on a ghcr cluster applied manifests referencing clerum/*:test tags that
# were never built there -- cluster-wide ImagePullBackOff.
assert_make_deploy_all_renders_the_mode_aware_overlay() {
  local out
  # The public target now wraps its private body with the branch-profile lease;
  # inspect that body for the overlay resolver while the wrapper contract is
  # covered by test-minikube-makefile.sh.
  out="$(cd "$REPO_ROOT" && make -n minikube-deploy-all-body 2>&1)"
  if grep -q 'image-mode.sh --render-dir' <<< "$out" \
     && ! grep -q 'kustomize deploy/overlays/minikube |' <<< "$out"; then
    pass "make minikube-deploy-all resolves the overlay from the cluster's image mode"
  else
    fail "make minikube-deploy-all still hardcodes the local overlay: $out"
  fi
}

# The resolver is the single mechanism both call sites use, so its own
# behaviour is checked directly: a recorded mode wins over the environment.
assert_the_render_dir_resolver_follows_the_recorded_mode() {
  local d ghcr_out local_out
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  ghcr_out="$(IMAGE_SOURCE=local bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  write_manifest "$d" '{"generated":"g1","imageSource":"local","images":{}}'
  local_out="$(bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  if [ "$ghcr_out" = "$d/repo/deploy/overlays/minikube-ghcr" ] \
     && [ "$local_out" = "$d/repo/deploy/overlays/minikube" ]; then
    pass "the render-dir resolver follows the recorded mode, not the environment"
  else
    fail "resolver returned ghcr='$ghcr_out' local='$local_out'"
  fi
  cleanup_fixture "$d"
}

# An overridden tag is not committed anywhere, so rendering the committed
# overlay would apply the PINNED tag to a cluster running the override.
assert_an_overridden_tag_renders_from_a_copy_carrying_that_tag() {
  local d out rendered
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"latest","images":{}}'
  out="$(bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  rendered="${out}/../../components/ghcr-images/kustomization.yaml"
  if [ -d "$out" ] \
     && [ "${out#"$d/repo/deploy"}" = "$out" ] \
     && [ -f "$rendered" ] \
     && grep -q 'newTag: latest' "$rendered" \
     && ! grep -q "newTag: ${PIN_TAG}" "$rendered" \
     && grep -q "newTag: ${PIN_TAG}" "$d/repo/deploy/components/ghcr-images/kustomization.yaml"; then
    pass "an overridden tag renders from a copy carrying it, leaving the committed pin alone"
  else
    fail "expected an out-of-tree render dir pinned to 'latest'; got '$out'"
  fi
  cleanup_fixture "$d"
}

# The copy has to carry the GENERATED patch, not just the committed files.
# overlays/minikube-ghcr renders `resources: ../minikube`, which patches with
# patches/k8s-api-ip.yaml -- gitignored, written by minikube-detect-k8s-api-ip.sh.
assert_a_render_copy_carries_the_generated_api_ip_patch() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"latest","images":{}}'
  out="$(bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && [ -d "$out" ] \
     && [ -f "${out}/../minikube/patches/k8s-api-ip.yaml" ] \
     && [ -f "${out}/../minikube/patches/profile-ui-origin.yaml" ]; then
    pass "the tag-override render copy carries the generated k8s-api-ip.yaml and profile-ui-origin.yaml"
  else
    fail "expected the copy to carry both generated patches; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# Reproduced before the fix: a fresh clone plus
# `MINIKUBE_IMAGE_TAG=latest make minikube-setup` generated the patch only into
# the setup's own mktemp copy, so the next pre-gate rendered a copy without one
# and kustomize failed with `evalsymlink failure on <temp>/patches/
# k8s-api-ip.yaml: no such file or directory` -- a path inside a temp dir, and
# no remedy. Fail before the copy is handed out, naming the file in the
# developer's tree and the command that writes it.
assert_a_render_copy_without_the_generated_api_ip_patch_fails_with_a_remedy() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"latest","images":{}}'
  rm -f "$d/repo/deploy/overlays/minikube/patches/k8s-api-ip.yaml"
  out="$(bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ] \
     && grep -Fq "$d/repo/deploy/overlays/minikube/patches/k8s-api-ip.yaml" <<< "$out" \
     && grep -Fq 'deploy/scripts/minikube-detect-k8s-api-ip.sh' <<< "$out" \
     && ! grep -q 'evalsymlink' <<< "$out"; then
    pass "a copy missing the generated patch fails naming the file and how to regenerate it"
  else
    fail "expected a named, actionable failure; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# Same for the generated Profile UI origin patch: a copy without it would fail
# inside kustomize on a temp path. Name the file and the command that writes it.
assert_a_render_copy_without_the_profile_ui_origin_patch_fails_with_a_remedy() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"latest","images":{}}'
  rm -f "$d/repo/deploy/overlays/minikube/patches/profile-ui-origin.yaml"
  out="$(bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ] \
     && grep -Fq "$d/repo/deploy/overlays/minikube/patches/profile-ui-origin.yaml" <<< "$out" \
     && grep -Fq 'render-profile-ui-origin-patch.sh ensure' <<< "$out"; then
    pass "a copy missing the profile-ui-origin patch fails naming the file and how to regenerate it"
  else
    fail "expected a named, actionable failure for profile-ui-origin.yaml; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# pre-gate-sync writes the Profile UI origin patch for its profile after the T2
# identity checks and before anything resolves the render dir (the copy is
# taken from the working tree). With PRE_GATE_SYNC_CONFIG_ONLY -- how tests
# source it over a real checkout -- it must not touch the patch at all.
assert_pre_gate_sync_writes_the_origin_patch_only_outside_config_only() {
  local f="$REPO_ROOT/scripts/minikube/pre-gate-sync.sh" problems="" identity ensure render guard_open guard_close
  local d out rc before after
  identity="$(grep -n '^  t2_profile_context_identity_check$' "$f" | head -1 | cut -d: -f1)"
  ensure="$(grep -n 'render-profile-ui-origin-patch.sh" ensure' "$f" | head -1 | cut -d: -f1)"
  render="$(grep -n 'PRE_GATE_RENDER_DIR="$(image_mode_render_dir' "$f" | head -1 | cut -d: -f1)"
  guard_open="$(grep -n '^if \[ "\$PRE_GATE_SYNC_CONFIG_ONLY" != true \]; then$' "$f" | head -1 | cut -d: -f1)"
  guard_close="$(awk -v start="$guard_open" 'NR > start && /^fi$/ { print NR; exit }' "$f")"
  [[ -n "$identity" && -n "$ensure" && -n "$render" && -n "$guard_open" && -n "$guard_close" ]] \
    || problems+="could not locate identity/ensure/render/guard lines; "
  if [ -z "$problems" ]; then
    [ "$ensure" -gt "$identity" ] || problems+="ensure runs before the T2 identity checks; "
    [ "$ensure" -lt "$render" ] || problems+="ensure runs after the render dir is resolved; "
    [[ "$ensure" -gt "$guard_open" && "$ensure" -lt "$guard_close" ]] \
      || problems+="ensure is outside the PRE_GATE_SYNC_CONFIG_ONLY guard; "
    grep -Fq -- '--overlay-dir "${PROJECT_DIR}/deploy/overlays/minikube"' <<<"$(sed -n "${ensure},$((ensure + 1))p" "$f")" \
      || problems+="ensure does not name the working-tree overlay; "
  fi
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"local","images":{}}'
  printf '# developer patch, must survive\n' >"$d/repo/deploy/overlays/minikube/patches/profile-ui-origin.yaml"
  before="$(shasum -a 256 "$d/repo/deploy/overlays/minikube/patches/profile-ui-origin.yaml" | awk '{print $1}')"
  out="$(run_pre_gate_config "$d")"
  rc=$?
  after="$(shasum -a 256 "$d/repo/deploy/overlays/minikube/patches/profile-ui-origin.yaml" | awk '{print $1}')"
  [ "$rc" -eq 0 ] && grep -Fq 'renderDir=' <<< "$out" || problems+="config-only run did not reach its seam (rc=$rc); "
  [ "$before" = "$after" ] || problems+="a config-only run rewrote the origin patch; "
  cleanup_fixture "$d"
  if [ -z "$problems" ]; then
    pass "pre-gate-sync writes the origin patch after identity, before the render dir, never in config-only runs"
  else
    fail "$problems out=$out"
  fi
}

# The pinned path renders the committed overlay in place, so it must NOT be
# gated on the generated patch: kustomize is what reports a missing patch there,
# and only the copy can be silently built without one.
assert_the_pinned_render_dir_is_not_gated_on_the_generated_patch() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"'"$PIN_TAG"'","images":{}}'
  rm -f "$d/repo/deploy/overlays/minikube/patches/k8s-api-ip.yaml"
  out="$(bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] && [ "$out" = "$d/repo/deploy/overlays/minikube-ghcr" ]; then
    pass "the pinned render dir resolves without the generated patch"
  else
    fail "expected the committed ghcr overlay; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# A mode that is neither ghcr nor local is a typo, and guessing one silently
# picks a cluster shape.
assert_an_unknown_image_source_is_rejected() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(IMAGE_SOURCE=gcr bash "$d/repo/scripts/minikube/image-mode.sh" --render-dir 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ] && grep -q 'gcr' <<< "$out"; then
    pass "an unknown IMAGE_SOURCE is rejected instead of guessed"
  else
    fail "expected a non-zero exit naming the bad mode; rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# A shadow build rewrites the image manifest through build-images.sh --only. If
# that run dropped the recorded tag, the next pre-gate would fall back to the
# committed pin and declare the cluster out of sync on every run.
# A shadow build is an --only run of build-images.sh, and that run REWRITES the
# image manifest. Dropping the recorded coordinate there would make the next
# pre-gate fall back to the committed pin, decide the cluster changed tag, and
# force a full resync on every single run.
assert_a_targeted_build_carries_the_recorded_coordinate_forward() {
  local d rc manifest mode tag
  d="$(mktemp -d)"
  prepare_repo "$d"
  # The REAL build-images.sh, not the stub prepare_repo installs.
  cp "$REPO_ROOT/scripts/minikube/build-images.sh" "$d/repo/scripts/minikube/build-images.sh"
  write_manifest "$d" '{"generated":"g1","imageSource":"ghcr","imageTag":"latest","images":{}}'
  (
    cd "$d/repo" || exit 1
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
      T2_PROJECT_DIR="$d/repo" T2_PROFILE=clerum-test T2_CONTEXT=clerum-test \
      MINIKUBE_PROFILE=clerum-test CONTROL_API_REAL_PG_CONTEXT=clerum-test \
      DOCKER_HOST=unix:///tmp/evenfire-docker.sock \
      bash "$d/repo/scripts/minikube/build-images.sh" --only=control-api
  ) >"$d/build.log" 2>&1
  rc=$?
  manifest="$d/repo/deploy/minikube/.image-manifest.json"
  mode="$(IMAGE_SOURCE=local bash "$d/repo/scripts/minikube/image-mode.sh" --image-source 2>&1)"
  tag="$(IMAGE_SOURCE=local bash "$d/repo/scripts/minikube/image-mode.sh" --image-tag 2>&1)"
  if [ "$rc" -eq 0 ] \
     && [ -f "$manifest" ] \
     && [ "$mode" = "ghcr" ] \
     && [ "$tag" = "latest" ]; then
    pass "a targeted build carries the recorded imageSource and imageTag forward"
  else
    fail "after --only the manifest records mode='$mode' tag='$tag' (rc=$rc): $(tail -3 "$d/build.log")"
  fi
  cleanup_fixture "$d"
}

assert_the_touched_scripts_parse() {
  local f bad=""
  for f in scripts/minikube/image-mode.sh scripts/minikube/pre-gate-marker.sh \
           scripts/minikube/pre-gate-sync.sh \
           scripts/minikube/pre-gate-incremental.sh scripts/minikube/build-images.sh \
           scripts/tests/test-minikube-pre-gate-shadow.sh; do
    bash -n "$REPO_ROOT/$f" || bad+="$f "
  done
  if [ -z "$bad" ]; then
    pass "every script this harness touches parses"
  else
    fail "bash -n failed for: $bad"
  fi
}

assert_incremental_runtime_calls_are_bounded() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" \
    TEST_MINIKUBE_HANG_DOCKER_ENV=1 \
    INCREMENTAL_RUNTIME_TIMEOUT_SECONDS=1 \
    MINIKUBE_DOCKER_KILL_GRACE_SECONDS=1 \
      run_incremental "$d" 'incremental_use_minikube_docker'
  )"
  rc=$?
  if [ "$rc" -ne 0 ] \
     && grep -Fq '[HARNESS_DEADLINE] label=incremental-docker-env event=timeout' <<< "$out"; then
    pass "incremental Docker daemon selection terminates at its explicit deadline"
  else
    fail "incremental docker-env was not bounded (rc=$rc out=$out)"
  fi
  cleanup_fixture "$d"
}

assert_empty_incremental_docker_env_fails_closed() {
  local d out rc
  d="$(mktemp -d)"
  prepare_repo "$d"
  out="$(
    PATH="$d/bin:$PATH" TEST_LOG_FILE="$d/ops.log" TEST_EMPTY_DOCKER_ENV=1 \
      run_incremental "$d" 'incremental_use_minikube_docker'
  )"
  rc=$?
  if [ "$rc" -ne 0 ] && grep -Fq 'DOCKER_ENV_UNRESOLVED' <<<"$out" \
     && grep -Fq 'minikube -p clerum-test docker-env' "$d/ops.log"; then
    pass "empty incremental minikube docker-env output fails closed"
  else
    fail "expected the empty docker-env stub to fail closed: rc=$rc out=$out"
  fi
  cleanup_fixture "$d"
}

# A full setup leaves INCREMENTAL_TARGETS empty, and pre-gate-sync.sh runs with
# set -u. On bash 3.2 (macOS /bin/bash) "${arr[@]}" on an empty array is an
# unbound variable there, so the sync dies before writing its marker. This case
# loads the file directly under set -eu and needs no fixture repository. Its
# witness is a run of this file under /bin/bash 3.2; bash 4.4 and later accept
# the old form.
#
# Each witness has to prove its function ran. The three functions are declared
# before any call, because an undefined incremental_has_target would also print
# has_target=no. The one-target control proves the predicate can answer yes.
# set -e stops the subshell before restart=done when the restart call fails.
# The status is read with a plain assignment: on the left of `||`, bash 4.4 and
# later ignore errexit inside the substitution, and the subshell's set -e with it.
assert_an_empty_target_list_survives_set_u() {
  local out rc
  out="$(
    (
      set -eu
      PROJECT_DIR="$REPO_ROOT"
      PROFILE="clerum-test"
      KC="false"
      log() { printf '[pre-gate-sync] %s\n' "$*"; }
      rollout_if_present() { :; }
      # shellcheck source=/dev/null
      . "$REPO_ROOT/scripts/minikube/pre-gate-incremental.sh"
      for fn in incremental_has_target incremental_target_summary incremental_restart_targets; do
        declare -F "$fn" >/dev/null || { echo "undefined=$fn"; exit 3; }
      done
      INCREMENTAL_TARGETS=("control-api|control-plane|control-api")
      if incremental_has_target control-api; then echo "one_target=yes"; else echo "one_target=no"; fi
      echo "one_summary=$(incremental_target_summary)"
      INCREMENTAL_TARGETS=()
      if incremental_has_target control-api; then echo "has_target=yes"; else echo "has_target=no"; fi
      echo "summary=$(incremental_target_summary)"
      incremental_restart_targets
      echo "restart=done"
    ) 2>&1
  )"
  rc=$?
  if [ "$rc" -eq 0 ] \
     && grep -Fxq 'one_target=yes' <<<"$out" \
     && grep -Fxq 'one_summary=control-api' <<<"$out" \
     && grep -Fxq 'has_target=no' <<<"$out" \
     && grep -Fxq 'summary=none' <<<"$out" \
     && grep -Fxq 'restart=done' <<<"$out" \
     && ! grep -Fq 'undefined=' <<<"$out" \
     && ! grep -Fq 'unbound variable' <<<"$out"; then
    pass "an empty target list survives set -u (bash ${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]})"
  else
    fail "an empty target list under set -u: rc=$rc out=$out"
  fi
}

# CI runs this suite on ubuntu-latest, whose bash (4.4 and later) accepts
# "${arr[@]}" on an empty array under set -u, so the case above cannot fail
# there. This literal check can. Every function in pre-gate-incremental.sh that
# expands one of the file's INCREMENTAL_* arrays must use the
# ${arr[@]+"${arr[@]}"} form, or read the array's count first: the build loops
# return on ${#INCREMENTAL_TARGETS[@]} == 0 before they expand it.
assert_every_incremental_array_expansion_is_guarded() {
  local src arrays report unguarded fn body missing=""
  src="$REPO_ROOT/scripts/minikube/pre-gate-incremental.sh"
  arrays="$(sed -n 's/^\(INCREMENTAL_[A-Z_]*\)=()$/\1/p' "$src" | tr '\n' ' ')"
  report="$(awk -v arrays="$arrays" '
    function strip(text, needle,   at, kept) {
      kept = ""
      while ((at = index(text, needle)) > 0) {
        kept = kept substr(text, 1, at - 1)
        text = substr(text, at + length(needle))
      }
      return kept text
    }
    function check(   i, name, rest) {
      print "scanned " fn
      for (i = 1; i <= count; i++) {
        name = names[i]
        rest = strip(body, "${" name "[@]+\"${" name "[@]}\"}")
        if (index(rest, "\"${" name "[@]}\"") && !index(body, "${#" name "[@]}")) {
          print "unguarded " fn " " name
        }
      }
    }
    BEGIN { count = split(arrays, names, " ") }
    /^[a-z_]+[(][)] [{]$/ { fn = $1; sub(/[(][)]$/, "", fn); body = ""; infn = 1; next }
    infn && /^[}]$/ { check(); infn = 0; next }
    infn { body = body $0 "\n" }
  ' "$src")"
  unguarded="$(grep '^unguarded ' <<< "$report")"
  for fn in incremental_has_target incremental_restart_targets incremental_target_summary; do
    body="$(sed -n "/^${fn}() {\$/,/^}\$/p" "$src")"
    # shellcheck disable=SC2016
    if ! grep -Fqx "scanned ${fn}" <<< "$report" \
       || [[ "$body" != *'for target in ${INCREMENTAL_TARGETS[@]+"${INCREMENTAL_TARGETS[@]}"}; do'* ]]; then
      missing+="${fn} "
    fi
  done
  if [ -z "$unguarded" ] && [ -z "$missing" ] \
     && [[ " $arrays " == *" INCREMENTAL_TARGETS "* ]]; then
    pass "every INCREMENTAL_* array expansion is guarded for bash 3.2 under set -u"
  else
    fail "an INCREMENTAL_* array expansion can abort bash 3.2 under set -u: ${unguarded:-} missing=${missing:-none} arrays=${arrays}"
  fi
}

# Every assert_ case this file defines, one name per line.
defined_cases() {
  grep -oE '^assert_[a-z_]+\(\) \{' "$REPO_ROOT/scripts/tests/test-minikube-pre-gate-shadow.sh" \
    | sed -E 's/\(\) \{$//' | sort -u
}

assert_every_defined_case_is_invoked() {
  local self defined invoked missing
  self="$REPO_ROOT/scripts/tests/test-minikube-pre-gate-shadow.sh"
  defined="$(defined_cases)"
  invoked="$(grep -oE '^assert_[a-z_]+$' "$self" | sort -u)"
  missing="$(comm -23 <(printf '%s\n' "$defined") <(printf '%s\n' "$invoked"))"
  if [ -z "$missing" ]; then
    pass "every defined assert_ case is invoked in the call block"
  else
    fail "defined but never invoked: $(printf '%s ' $missing)"
  fi
}

assert_a_targeted_ghcr_build_is_retagged_onto_the_running_ghcr_ref
assert_a_multi_image_selector_shadows_every_image_it_builds
assert_local_mode_never_retags_onto_a_ghcr_ref
assert_the_shadow_set_is_reported_with_every_ref
assert_an_empty_shadow_set_is_reported_as_release_only
assert_a_failed_retag_fails_the_pre_gate
assert_a_full_sync_in_ghcr_mode_repulls_instead_of_building_everything
assert_local_mode_still_builds_everything_on_a_full_image_build
assert_full_image_calls_inherit_the_parent_profile_lock
assert_verify_images_is_called_without_the_lock_lease
assert_an_unmapped_change_hard_fails_in_ghcr_mode_with_a_remedy
assert_an_unresolvable_baseline_hard_fails_in_ghcr_mode
assert_the_release_image_revision_label_supplies_the_missing_baseline
assert_no_marker_and_no_revision_label_fails_closed
assert_an_unreachable_docker_daemon_cannot_become_a_baseline
assert_an_unreadable_plan_delta_stops_the_sync
assert_a_re_acquisition_invalidates_the_marker_baseline_in_ghcr_mode
assert_a_re_acquisition_invalidates_the_marker_baseline_in_local_mode
assert_an_untouched_image_set_keeps_the_marker_baseline
assert_a_tag_override_on_a_synced_profile_re_pulls_and_re_deploys
assert_a_tag_override_on_an_unsynced_profile_re_deploys
assert_an_acquisition_at_another_tag_since_the_marker_re_deploys
assert_a_forced_ghcr_sync_shadows_every_change_since_the_release
assert_a_reverted_uncommitted_change_is_rebuilt
assert_the_marker_records_every_uncommitted_path
assert_the_pre_gate_adopts_the_recorded_cluster_mode_over_the_environment
assert_a_recorded_local_build_renders_the_local_overlay
assert_the_migration_job_renders_the_overlay_the_cluster_runs
assert_the_marker_records_the_image_source_and_tag
assert_a_mode_change_forces_a_full_resync
assert_a_tag_change_forces_a_full_resync
assert_a_re_acquisition_forces_a_full_resync
assert_make_deploy_all_renders_the_mode_aware_overlay
assert_the_render_dir_resolver_follows_the_recorded_mode
assert_an_overridden_tag_renders_from_a_copy_carrying_that_tag
assert_a_render_copy_carries_the_generated_api_ip_patch
assert_a_render_copy_without_the_generated_api_ip_patch_fails_with_a_remedy
assert_a_render_copy_without_the_profile_ui_origin_patch_fails_with_a_remedy
assert_pre_gate_sync_writes_the_origin_patch_only_outside_config_only
assert_the_pinned_render_dir_is_not_gated_on_the_generated_patch
assert_an_unknown_image_source_is_rejected
assert_a_targeted_build_carries_the_recorded_coordinate_forward
assert_the_touched_scripts_parse
assert_incremental_runtime_calls_are_bounded
assert_empty_incremental_docker_env_fails_closed
assert_an_empty_target_list_survives_set_u
assert_every_incremental_array_expansion_is_guarded
assert_every_defined_case_is_invoked

# Suite verdict. FAIL=0 alone is not a pass: a run that executed none of the
# cases, or fewer than this file defines, must fail too.
DEFINED_CASE_COUNT="$(defined_cases | grep -c .)"
if [ "$PASS_COUNT" -eq 0 ] || [ "$PASS_COUNT" -lt "$DEFINED_CASE_COUNT" ]; then
  fail "${PASS_COUNT} of ${DEFINED_CASE_COUNT} defined cases passed"
fi
echo "${PASS_COUNT}/${DEFINED_CASE_COUNT} cases passed"
exit $FAIL
