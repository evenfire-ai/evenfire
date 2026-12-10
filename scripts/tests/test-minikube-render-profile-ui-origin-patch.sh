#!/usr/bin/env bash
# Contract for scripts/minikube/render-profile-ui-origin-patch.sh, the generator
# of the minikube overlay's patches/profile-ui-origin.yaml, and for the resolver
# it shares with scripts/minikube/sync-external-rest-api-cors-origin.sh
# (scripts/minikube/lib/profile-ui-origin.sh).
#
# A branch profile serves Profile UI on its own port. The generated patch puts
# that origin into the render: control-api-config, the channel-reader config,
# and a pod-template annotation on control-api, HCC and workflow-recipes. The
# generator and the external-rest-api sync must resolve the same origin from
# the same rules, or the desktop and the in-cluster links point at different
# Profile UIs.
#
# Everything runs on temporary copies with a temporary profile cache: the
# developer's own deploy/overlays/minikube/patches/profile-ui-origin.yaml is
# never read or written. The render cases need kubectl (client only, no
# cluster).
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
GENERATOR="${ROOT}/scripts/minikube/render-profile-ui-origin-patch.sh"
SYNC="${ROOT}/scripts/minikube/sync-external-rest-api-cors-origin.sh"
LIB="${ROOT}/scripts/minikube/lib/profile-ui-origin.sh"
TEMPLATE_REL="deploy/overlays/minikube/patches/profile-ui-origin.yaml.template"

for file in "${GENERATOR}" "${SYNC}" "${LIB}" "${ROOT}/${TEMPLATE_REL}"; do
  [[ -f "${file}" ]] || { printf 'FAIL: missing file under test: %s\n' "${file}" >&2; exit 1; }
done
command -v kubectl >/dev/null 2>&1 || { printf 'FAIL: kubectl (client) is required to render the overlay\n' >&2; exit 1; }

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/profile-ui-origin-patch.XXXXXX")"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT

BRANCH_PROFILE="clerum-feat-origin-1234abcd"
OTHER_BRANCH_PROFILE="clerum-feat-other-abcd1234"
BRANCH_PORT=23118
BRANCH_ORIGIN="http://127.0.0.1:${BRANCH_PORT}"
SHARED_ORIGIN="http://127.0.0.1:3001"
CACHE="${TMP_DIR}/cache"
export CLERUM_PROFILE_CACHE_ROOT="${CACHE}"
unset CLERUM_PROFILE_PORTS_ENV PROFILE_UI_URL MINIKUBE_PROFILE KUBECONTEXT BRANCH_PROFILE_DEPLOY_DIR

write_ports() {
  local profile="$1" port="$2"
  mkdir -p "${CACHE}/${profile}"
  cat >"${CACHE}/${profile}/ports.env" <<EOF
PROFILE_UI_PORT=${port}
EXTERNAL_REST_API_PORT=23208
RPC_PROXY_PORT=23211
PROFILE_UI_URL=http://127.0.0.1:${port}
EXTERNAL_REST_API_URL=http://127.0.0.1:23208
RPC_PROXY_URL=http://127.0.0.1:23211
EOF
}
write_ports "${BRANCH_PROFILE}" "${BRANCH_PORT}"
write_ports "${OTHER_BRANCH_PROFILE}" 24118

ASSERTIONS=0
CASE_OUT=""
CASE_RC=0
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  if [[ -n "${CASE_OUT}" && -f "${CASE_OUT}" ]]; then
    sed -n '1,30p' "${CASE_OUT}" >&2
  fi
  exit 1
}
ok() { ASSERTIONS=$((ASSERTIONS + 1)); }

# A deploy/ copy with the generated k8s-api-ip.yaml, as every deploy path has
# by the time it renders. Prints the overlay dir.
new_deploy() {
  local name="$1" d
  d="${TMP_DIR}/${name}"
  rm -rf "${d}"
  mkdir -p "${d}"
  cp -R "${ROOT}/deploy" "${d}/deploy"
  rm -f "${d}/deploy/overlays/minikube/patches/profile-ui-origin.yaml"
  sed 's#__K8S_API_IP__#10.96.0.1#g' \
    "${d}/deploy/overlays/minikube/patches/k8s-api-ip.yaml.template" \
    >"${d}/deploy/overlays/minikube/patches/k8s-api-ip.yaml"
  printf '%s' "${d}/deploy/overlays/minikube"
}

run_gen() {
  local name="$1"
  shift
  CASE_OUT="${TMP_DIR}/${name}.out"
  CASE_RC=0
  bash "${GENERATOR}" "$@" >"${CASE_OUT}" 2>&1 || CASE_RC=$?
}

run_gen_env() {
  local name="$1" assignment="$2"
  shift 2
  CASE_OUT="${TMP_DIR}/${name}.out"
  CASE_RC=0
  env "${assignment}" bash "${GENERATOR}" "$@" >"${CASE_OUT}" 2>&1 || CASE_RC=$?
}

run_sync_dry() {
  local name="$1"
  shift
  CASE_OUT="${TMP_DIR}/${name}.out"
  CASE_RC=0
  bash "${SYNC}" "$@" --dry-run >"${CASE_OUT}" 2>&1 || CASE_RC=$?
}

assert_rc() {
  [[ "${CASE_RC}" == "$1" ]] || fail "$2: expected exit $1, got ${CASE_RC}"
  ok
}
assert_rc_nonzero() {
  [[ "${CASE_RC}" != 0 ]] || fail "$1: expected a non-zero exit"
  ok
}
assert_out_has() {
  grep -Fq -- "$1" "${CASE_OUT}" || fail "$2: output lacks '$1'"
  ok
}
patch_of() { printf '%s/patches/profile-ui-origin.yaml' "$1"; }
digest() { shasum -a 256 "$1" | awk '{print $1}'; }

# ---- K1 · one resolver, structurally -----------------------------------------
# Both writers source the library and neither keeps a private copy of the rules.
for script in "${GENERATOR}" "${SYNC}"; do
  grep -Eq '^source "\$\{SCRIPT_DIR\}/lib/profile-ui-origin\.sh"$' "${script}" ||
    fail "${script##*/} does not source lib/profile-ui-origin.sh"
  ok
  for fn in validate_origin read_ports_env_value resolve_ports_env_origin resolve_profile_ui_origin \
            is_branch_scoped_profile is_shared_or_protected_profile; do
    if grep -Eq "^[[:space:]]*(function[[:space:]]+)?${fn}[[:space:]]*\(\)" "${script}"; then
      fail "${script##*/} defines its own ${fn}; the rules live only in lib/profile-ui-origin.sh"
    fi
    ok
  done
done

# ---- K1 · the same answer from both writers ----------------------------------
OV="$(new_deploy k1)"
# branch
run_gen k1-gen-branch ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k1 generator branch'
grep -Fqx "# origin: ${BRANCH_ORIGIN}" "$(patch_of "${OV}")" || fail 'k1 generator branch: header origin'
ok
run_sync_dry k1-sync-branch --context "${BRANCH_PROFILE}"
assert_rc 0 'k1 sync branch'
assert_out_has "Profile UI origin: ${BRANCH_ORIGIN}" 'k1 sync branch'
# no ports.env, not branch-scoped
run_gen k1-gen-shared ensure --context clerum-review-scratch --overlay-dir "${OV}"
assert_rc 0 'k1 generator without ports.env'
grep -Fqx "# origin: ${SHARED_ORIGIN}" "$(patch_of "${OV}")" || fail 'k1 generator without ports.env: expected the shared origin'
ok
run_sync_dry k1-sync-shared --context clerum-review-scratch
assert_rc 0 'k1 sync without ports.env'
assert_out_has 'nothing to sync' 'k1 sync without ports.env'
# Every refusal: same exit class and same reason from both writers, and the
# generator leaves the previous file byte for byte.
run_gen k1-seed ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k1 seed'
seed_digest="$(digest "$(patch_of "${OV}")")"
mkdir -p "${CACHE}/clerum-dev"
cp "${CACHE}/${BRANCH_PROFILE}/ports.env" "${CACHE}/clerum-dev/ports.env"
printf 'PROFILE_UI_URL=http://127.0.0.1:23118/login\n' >"${TMP_DIR}/bad-ports.env"
# name | generator args | sync args | env assignment | expected reason
refusal_case() {
  local label="$1" reason="$2" assignment="$3"
  shift 3
  if [[ -n "${assignment}" ]]; then
    run_gen_env "k1-gen-${label}" "${assignment}" ensure --overlay-dir "${OV}" "$@"
  else
    run_gen "k1-gen-${label}" ensure --overlay-dir "${OV}" "$@"
  fi
  assert_rc_nonzero "k1 generator ${label}"
  assert_out_has "${reason}" "k1 generator ${label}"
  [[ "$(digest "$(patch_of "${OV}")")" == "${seed_digest}" ]] ||
    fail "k1 generator ${label}: the previous patch was modified"
  ok
  CASE_OUT="${TMP_DIR}/k1-sync-${label}.out"
  CASE_RC=0
  if [[ -n "${assignment}" ]]; then
    env "${assignment}" bash "${SYNC}" "$@" --dry-run >"${CASE_OUT}" 2>&1 || CASE_RC=$?
  else
    bash "${SYNC}" "$@" --dry-run >"${CASE_OUT}" 2>&1 || CASE_RC=$?
  fi
  assert_rc_nonzero "k1 sync ${label}"
  assert_out_has "${reason}" "k1 sync ${label}"
}
refusal_case shared-with-ports 'refusing shared or protected context' '' --context clerum-dev
refusal_case branch-without-ports 'PROFILE_PORTS_MISSING' '' --context clerum-feat-none-0badc0de
refusal_case ambient-differs 'refusing ambient PROFILE_UI_URL' 'PROFILE_UI_URL=http://evil.example:8080' \
  --context "${BRANCH_PROFILE}"
refusal_case invalid-origin 'refusing an unusable browser origin' '' \
  --context "${BRANCH_PROFILE}" --ports-env "${TMP_DIR}/bad-ports.env"
refusal_case missing-explicit 'profile ports file does not exist' '' \
  --context "${BRANCH_PROFILE}" --ports-env "${TMP_DIR}/nope.env"
# A newline in the name would forge a cache path or a header line.
newline_profile="$(printf '%s\n%s' "${BRANCH_PROFILE}" clerum-dev)"
run_gen k1-gen-newline ensure --context "${newline_profile}" --overlay-dir "${OV}"
assert_rc_nonzero 'k1 generator newline profile'
[[ "$(digest "$(patch_of "${OV}")")" == "${seed_digest}" ]] || fail 'k1 generator newline profile modified the patch'
ok
run_sync_dry k1-sync-newline --context "${newline_profile}"
assert_rc_nonzero 'k1 sync newline profile'
assert_out_has 'whitespace or control characters' 'k1 sync newline profile'

# ---- K2 · ensure ----------------------------------------------------------------
OV="$(new_deploy k2)"
PATCH="$(patch_of "${OV}")"
run_gen k2-branch ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k2 branch'
grep -Fqx "# profile: ${BRANCH_PROFILE}" "${PATCH}" || fail 'k2 branch: header does not name the profile'
ok
[[ "$(grep -c "'${BRANCH_ORIGIN}'" "${PATCH}")" == 5 ]] || fail 'k2 branch: expected the origin in all five documents'
ok
! grep -q '__PROFILE' "${PATCH}" || fail 'k2 branch: a template placeholder survived'
ok
first="$(digest "${PATCH}")"
run_gen k2-again ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k2 again'
[[ "$(digest "${PATCH}")" == "${first}" ]] || fail 'k2: two ensure runs for one profile are not byte-identical'
ok
# A file left by another profile is replaced, not kept.
run_gen k2-other ensure --context "${OTHER_BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k2 other profile'
run_gen k2-replace ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k2 replaces a file written for another profile'
[[ "$(digest "${PATCH}")" == "${first}" ]] || fail 'k2: ensure did not replace the other profile'"'"'s file'
ok
# Same for an older origin of the same profile.
sed -i.bak "s#${BRANCH_PORT}#29999#g" "${PATCH}" && rm -f "${PATCH}.bak"
run_gen k2-stale-origin ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k2 replaces a stale origin'
[[ "$(digest "${PATCH}")" == "${first}" ]] || fail 'k2: ensure kept a stale origin'
ok
# Nothing but the patch is left behind under patches/.
(cd "${OV}/patches" && ls -A) | grep -v -e '^profile-ui-origin.yaml$' >"${TMP_DIR}/after.ls"
(cd "${ROOT}/deploy/overlays/minikube/patches" && ls -A) |
  grep -v -e '^profile-ui-origin.yaml$' -e '^k8s-api-ip.yaml$' >"${TMP_DIR}/before.ls"
grep -v '^k8s-api-ip.yaml$' "${TMP_DIR}/after.ls" | diff -u "${TMP_DIR}/before.ls" - >/dev/null ||
  fail "k2: ensure left extra files under patches/: $(diff "${TMP_DIR}/before.ls" "${TMP_DIR}/after.ls" | tr '\n' ' ')"
ok
# The temporary name the generator uses is ignored by git, so an interrupted
# run never dirties the tree.
# shellcheck disable=SC2016 # the literal source text of the generator
grep -Fq 'mktemp "${PATCH_FILE}.tmp.XXXXXX"' "${GENERATOR}" || fail 'k2: the generator temp file name changed'
ok
for path in deploy/overlays/minikube/patches/profile-ui-origin.yaml \
            deploy/overlays/minikube/patches/profile-ui-origin.yaml.tmp.Ab12Cd; do
  git -C "${ROOT}" check-ignore -q "${path}" || fail "k2: ${path} is not gitignored"
  ok
done
if git -C "${ROOT}" check-ignore -q "${TEMPLATE_REL}"; then
  fail 'k2: the template itself is gitignored'
fi
ok

# ---- K2 · check -------------------------------------------------------------------
run_gen k2-check-ok check --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc 0 'k2 check on a fresh ensure'
run_gen k2-check-other-profile check --context "${OTHER_BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc_nonzero 'k2 check for another profile'
assert_out_has "generated for profile '${BRANCH_PROFILE}'" 'k2 check for another profile'
[[ "$(digest "${PATCH}")" == "${first}" ]] || fail 'k2: check wrote the patch'
ok
sed -i.bak "s#${BRANCH_PORT}#29999#g" "${PATCH}" && rm -f "${PATCH}.bak"
run_gen k2-check-stale check --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc_nonzero 'k2 check with a stale origin'
assert_out_has 'carries Profile UI origin' 'k2 check with a stale origin'
grep -q 29999 "${PATCH}" || fail 'k2: check repaired the patch instead of failing'
ok
rm -f "${PATCH}"
run_gen k2-check-missing check --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
assert_rc_nonzero 'k2 check with no patch'
assert_out_has 'is missing' 'k2 check with no patch'
[[ ! -e "${PATCH}" ]] || fail 'k2: check created the patch'
ok

# ---- K2 · an overlay older than the patch is left alone ---------------------------
OLD="$(new_deploy k2-old)"
grep -v 'patches/profile-ui-origin.yaml' "${OLD}/kustomization.yaml" >"${OLD}/kustomization.yaml.new"
mv "${OLD}/kustomization.yaml.new" "${OLD}/kustomization.yaml"
for mode in ensure check; do
  run_gen "k2-old-${mode}" "${mode}" --context "${BRANCH_PROFILE}" --overlay-dir "${OLD}"
  assert_rc 0 "k2 ${mode} on an overlay without the patch"
  assert_out_has 'does not use patches/profile-ui-origin.yaml' "k2 ${mode} on an overlay without the patch"
  [[ ! -e "$(patch_of "${OLD}")" ]] || fail "k2 ${mode} wrote into an overlay that does not use the patch"
  ok
done

# ---- K2 · the template comes from the repo, not from --overlay-dir ----------------
COPY="$(new_deploy k2-copy)"
rm -f "${COPY}/patches/profile-ui-origin.yaml.template"
run_gen k2-copy ensure --context "${BRANCH_PROFILE}" --overlay-dir "${COPY}"
assert_rc 0 'k2 ensure into a copy without the template'
grep -Fqx "# origin: ${BRANCH_ORIGIN}" "$(patch_of "${COPY}")" || fail 'k2: copy without template got no patch'
ok

# ---- K3 · K4 · the render carries the origin, and only there ----------------------
# Contract: the committed overlay ConfigMaps no longer carry the two keys, so
# the generated patch is their only source in minikube.
for pair in configmaps/control-api-config.yaml:CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL \
            configmaps/channel-reader-config.yaml:CLERUM_PROFILE_UI_URL; do
  file="${pair%%:*}" key="${pair##*:}"
  if grep -Eq "^[[:space:]]*${key}:" "${ROOT}/deploy/overlays/minikube/${file}"; then
    fail "K4: deploy/overlays/minikube/${file} still sets ${key}; the generated patch must be its only source"
  fi
  ok
done

RB="${TMP_DIR}/render-check.rb"
cat >"${RB}" <<'RUBY'
require "yaml"
branch_path, shared_path, origin = ARGV
def docs(path)
  YAML.load_stream(File.read(path)).select { |d| d.is_a?(Hash) }
end
def find(ds, kind, ns, name)
  ds.find { |d| d["kind"] == kind && d.dig("metadata", "namespace") == ns && d.dig("metadata", "name") == name }
end
ANN = "evenfire.ai/profile-ui-origin"
KEYS = [
  ["ConfigMap", "control-plane", "control-api-config", ["data", "CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL"]],
  ["ConfigMap", "channels", "clerum-channel-reader-config", ["data", "CLERUM_PROFILE_UI_URL"]],
  ["Deployment", "control-plane", "control-api", ["spec", "template", "metadata", "annotations", ANN]],
  ["Deployment", "control-plane", "host-context-controller", ["spec", "template", "metadata", "annotations", ANN]],
  ["Deployment", "control-plane", "workflow-recipes", ["spec", "template", "metadata", "annotations", ANN]],
]
branch = docs(branch_path)
shared = docs(shared_path)
KEYS.each do |kind, ns, name, path|
  d = find(branch, kind, ns, name) or abort("missing #{ns}/#{kind}/#{name}")
  got = d.dig(*path)
  abort("#{ns}/#{kind}/#{name} #{path.last}=#{got.inspect}, expected #{origin.inspect}") unless got == origin
end
# Beyond those five keys, the branch render equals the shared one.
strip = lambda do |ds|
  ds.map do |d|
    d = Marshal.load(Marshal.dump(d))
    KEYS.each do |kind, ns, name, path|
      next unless d["kind"] == kind && d.dig("metadata", "namespace") == ns && d.dig("metadata", "name") == name
      parent = d.dig(*path[0..-2])
      parent.delete(path.last) if parent.is_a?(Hash)
    end
    d
  end
end
a = strip.call(branch)
b = strip.call(shared)
abort("render differs beyond the origin keys (#{a.size} vs #{b.size} documents)") unless a == b
puts "OK"
RUBY

for overlay in minikube minikube-ghcr minikube-no-uis minikube-no-uis-ghcr; do
  OV="$(new_deploy "k3-${overlay}")"
  run_gen "k3-${overlay}-branch" ensure --context "${BRANCH_PROFILE}" --overlay-dir "${OV}"
  assert_rc 0 "k3 ${overlay} branch ensure"
  kubectl kustomize "${OV}/../${overlay}" >"${TMP_DIR}/k3-${overlay}-branch.yaml" 2>"${TMP_DIR}/k3.err" ||
    fail "K3: ${overlay} does not render with a branch patch: $(cat "${TMP_DIR}/k3.err")"
  ok
  run_gen "k3-${overlay}-shared" ensure --context clerum-review-scratch --overlay-dir "${OV}"
  assert_rc 0 "k3 ${overlay} shared ensure"
  kubectl kustomize "${OV}/../${overlay}" >"${TMP_DIR}/k3-${overlay}-shared.yaml" 2>"${TMP_DIR}/k3.err" ||
    fail "K3: ${overlay} does not render with the shared patch: $(cat "${TMP_DIR}/k3.err")"
  ok
  out="$(RUBYOPT=--disable=gems ruby "${RB}" "${TMP_DIR}/k3-${overlay}-branch.yaml" \
    "${TMP_DIR}/k3-${overlay}-shared.yaml" "${BRANCH_ORIGIN}" 2>&1)" ||
    fail "K3: ${overlay}: ${out}"
  ok
  out="$(RUBYOPT=--disable=gems ruby "${RB}" "${TMP_DIR}/k3-${overlay}-shared.yaml" \
    "${TMP_DIR}/k3-${overlay}-shared.yaml" "${SHARED_ORIGIN}" 2>&1)" ||
    fail "K3: ${overlay} (shared profile): ${out}"
  ok
done

printf 'PASS: the generated patch carries one Profile UI origin per profile (%s assertions)\n' "${ASSERTIONS}"
