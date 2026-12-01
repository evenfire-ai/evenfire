#!/usr/bin/env bash
# external-rest-api publishes EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL as
# profileUiBaseUrl in GET /api/v1/desktop/environment, and the desktop stores
# it. deploy/base must not set it: a loopback default there would be published
# by every overlay that forgets to override it. Each minikube overlay must set
# it once, as a literal, to the same origin control-api uses for invitations
# (control-api-config CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL), so local
# development publishes the profile-ui it actually serves.
#
# usage: test-external-rest-api-profile-ui-base-render.sh <name>=<rendered-yaml> ...
# The deploy-manifest-check job renders deploy/base and the four minikube
# overlays with `kubectl kustomize` and passes them here; the name "base" marks
# the deploy/base render.
#
# Two negative controls (variable removed from an overlay render, variable
# added to the base render) must be rejected, so the check cannot pass
# vacuously.
set -u

EXPECTED="base minikube minikube-ghcr minikube-no-uis minikube-no-uis-ghcr"
EXPECTED_VALUE="http://127.0.0.1:3001"
FAIL=0
CHECKED=0

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

command -v ruby >/dev/null 2>&1 || { echo "FAIL: ruby is required to parse the renders"; exit 1; }

# check_render <rendered-yaml> <base|overlay> <expected-value> [drop-var|add-var]
# Prints OK or the first violation and exits 1.
check_render() {
  RUBYOPT=--disable=gems ruby -ryaml -e '
    path, mode, expected, mutation = ARGV
    env_name = "EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL"
    docs = YAML.load_stream(File.read(path)).select { |d| d.is_a?(Hash) }
    dep = docs.find do |d|
      d["kind"] == "Deployment" &&
        d.dig("metadata", "name") == "external-rest-api" &&
        d.dig("metadata", "namespace") == "profiles"
    end
    abort("missing profiles/Deployment/external-rest-api") unless dep
    containers = dep.dig("spec", "template", "spec", "containers") || []
    c = containers.find { |x| x["name"] == "external-rest-api" }
    abort("missing container external-rest-api") unless c
    env = (c["env"] ||= [])
    if mutation == "drop-var"
      env.reject! { |e| e["name"] == env_name }
    elsif mutation == "add-var"
      env << { "name" => env_name, "value" => expected }
    end

    entries = env.select { |e| e["name"] == env_name }
    if mode == "base"
      abort("deploy/base sets #{env_name}") unless entries.empty?
    else
      abort("#{env_name} appears #{entries.size} times, expected 1") unless entries.size == 1
      entry = entries[0]
      unless entry["value"] == expected && !entry.key?("valueFrom")
        abort("#{env_name} is #{entry.inspect}, expected the literal #{expected.inspect}")
      end
      cm = docs.find do |d|
        d["kind"] == "ConfigMap" &&
          d.dig("metadata", "name") == "control-api-config" &&
          d.dig("metadata", "namespace") == "control-plane"
      end
      abort("missing control-plane/ConfigMap/control-api-config") unless cm
      invitations = cm.dig("data", "CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL")
      unless invitations == entry["value"]
        abort("#{env_name} #{entry["value"].inspect} differs from control-api-config CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL #{invitations.inspect}")
      end
    end
    puts "OK"
  ' "$@"
}

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <name>=<rendered-yaml> ..." >&2
  exit 2
fi

seen=""
base_render=""
overlay_render=""
for arg in "$@"; do
  name="${arg%%=*}"
  rendered="${arg#*=}"
  if [ "$name" = "$arg" ] || [ ! -s "$rendered" ]; then
    fail "argument '$arg' is not <name>=<non-empty rendered yaml>"
    continue
  fi
  seen="$seen $name"
  if [ "$name" = "base" ]; then
    mode=base
    base_render="$rendered"
  else
    mode=overlay
    [ -n "$overlay_render" ] || overlay_render="$rendered"
  fi
  if out="$(check_render "$rendered" "$mode" "$EXPECTED_VALUE" 2>&1)"; then
    CHECKED=$((CHECKED + 1))
    pass "$name renders the external-rest-api profile-ui base as expected for $mode"
  else
    fail "$name: $out"
  fi
done

for expected in $EXPECTED; do
  case " $seen " in
    *" $expected "*) ;;
    *) fail "render $expected was not checked" ;;
  esac
done

if [ -z "$overlay_render" ]; then
  fail "negative control has no overlay render to mutate"
elif out="$(check_render "$overlay_render" overlay "$EXPECTED_VALUE" drop-var 2>&1)"; then
  fail "negative control: an overlay render without the variable was accepted"
elif [[ "$out" != *"appears 0 times"* ]]; then
  fail "negative control: an overlay render without the variable was rejected for another reason ($out)"
else
  pass "negative control: an overlay render without the variable is rejected ($out)"
fi

if [ -z "$base_render" ]; then
  fail "negative control has no base render to mutate"
elif out="$(check_render "$base_render" base "$EXPECTED_VALUE" add-var 2>&1)"; then
  fail "negative control: a base render setting the variable was accepted"
elif [[ "$out" != *"deploy/base sets"* ]]; then
  fail "negative control: a base render setting the variable was rejected for another reason ($out)"
else
  pass "negative control: a base render setting the variable is rejected ($out)"
fi

echo "RENDERS_CHECKED=$CHECKED"
exit "$FAIL"
