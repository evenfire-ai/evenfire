#!/usr/bin/env bash
# Every producer of EvenDrive web links treats a loopback profile-ui base as
# unconfigured unless its own *_ALLOW_LOOPBACK_PROFILE_UI flag is "true". The
# flag may only come from the minikube overlays: a base render that carried it
# would let any overlay that keeps the loopback default publish links that
# point nowhere, and a minikube render without it would silently drop the
# links in local development.
#
# usage: test-profile-ui-loopback-flag-render.sh <name>=<rendered-yaml> ...
# The deploy-manifest-check job renders deploy/base and the four minikube
# overlays with `kubectl kustomize` and passes them here; the name "base" marks
# the deploy/base render.
#
# For the control-plane HCC and WRC Deployments it asserts:
#   - the base env (HCC_MCP_HOST_PROFILE_UI_BASE_URL / WRC_PROFILE_UI_BASE_URL)
#     appears once, as an optional configMapKeyRef to
#     control-api-config/CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL;
#   - the flag (HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI /
#     WRC_ALLOW_LOOPBACK_PROFILE_UI) is absent in base and exactly "true" in
#     every minikube overlay.
# For the base render it also asserts:
#   - no *_ALLOW_LOOPBACK_PROFILE_UI appears anywhere (ConfigMap data, any
#     container env, any key or string value). A Host pod loads
#     mcp-host-config through envFrom, so a flag placed there would reach
#     mcp-host without going through HCC;
#   - the HCC and WRC containers do not use envFrom, which could set their
#     flag from a ConfigMap or Secret this check cannot see.
# Negative controls (flag removed from an overlay render; flag added to the
# base HCC env; flag added to a base mcp-host-config ConfigMap; envFrom added
# to the base WRC container) must be rejected, so the check cannot pass
# vacuously.
set -u

EXPECTED="base minikube minikube-ghcr minikube-no-uis minikube-no-uis-ghcr"
FAIL=0
CHECKED=0

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

command -v ruby >/dev/null 2>&1 || { echo "FAIL: ruby is required to parse the renders"; exit 1; }

# check_render <rendered-yaml> <base|overlay> [drop-flag|add-flag|add-configmap-flag|add-envfrom]
# Prints OK or the first violation and exits 1.
check_render() {
  RUBYOPT=--disable=gems ruby -ryaml -e '
    path, mode, mutation = ARGV
    docs = YAML.load_stream(File.read(path)).select { |d| d.is_a?(Hash) }
    if mutation == "add-configmap-flag"
      docs << {
        "apiVersion" => "v1",
        "kind" => "ConfigMap",
        "metadata" => { "name" => "mcp-host-config", "namespace" => "mcp-host" },
        "data" => { "MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI" => "true" },
      }
    end
    producers = [
      ["host-context-controller", "HCC_MCP_HOST_PROFILE_UI_BASE_URL", "HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI"],
      ["workflow-recipes", "WRC_PROFILE_UI_BASE_URL", "WRC_ALLOW_LOOPBACK_PROFILE_UI"],
    ]
    producers.each_with_index do |(name, base_env, flag_env), index|
      dep = docs.find do |d|
        d["kind"] == "Deployment" &&
          d.dig("metadata", "name") == name &&
          d.dig("metadata", "namespace") == "control-plane"
      end
      abort("missing control-plane/Deployment/#{name}") unless dep
      containers = dep.dig("spec", "template", "spec", "containers") || []
      c = containers.find { |x| x["name"] == name }
      abort("missing container #{name}") unless c
      env = (c["env"] ||= [])
      if index == 0 && mutation == "drop-flag"
        env.reject! { |e| e["name"] == flag_env }
      elsif index == 0 && mutation == "add-flag"
        env << { "name" => flag_env, "value" => "true" }
      elsif index == 1 && mutation == "add-envfrom"
        c["envFrom"] = [{ "configMapRef" => { "name" => "workflow-recipes-extra" } }]
      end

      if mode == "base"
        pod_spec = dep.dig("spec", "template", "spec") || {}
        with_env_from = ((pod_spec["containers"] || []) + (pod_spec["initContainers"] || []))
          .select { |x| x.key?("envFrom") }
          .map { |x| x["name"] }
        abort("#{name}: deploy/base gives container(s) #{with_env_from.join(", ")} an envFrom") unless with_env_from.empty?
      end

      refs = env.select { |e| e["name"] == base_env }
      abort("#{name}: #{base_env} appears #{refs.size} times, expected 1") unless refs.size == 1
      ref = refs[0].dig("valueFrom", "configMapKeyRef") || {}
      unless ref["name"] == "control-api-config" &&
             ref["key"] == "CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL" &&
             ref["optional"] == true
        abort("#{name}: #{base_env} is not an optional configMapKeyRef to control-api-config/CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL")
      end

      flags = env.select { |e| e["name"] == flag_env }
      if mode == "base"
        abort("#{name}: deploy/base sets #{flag_env}") unless flags.empty?
      else
        abort("#{name}: #{flag_env} appears #{flags.size} times, expected 1") unless flags.size == 1
        abort("#{name}: #{flag_env} is #{flags[0].inspect}, expected the literal \"true\"") unless flags[0]["value"] == "true" && !flags[0].key?("valueFrom")
      end
    end

    if mode == "base"
      walk = lambda do |node, trail, hits|
        case node
        when Hash then node.each { |k, v| walk.call(k, trail + [k.to_s], hits); walk.call(v, trail + [k.to_s], hits) }
        when Array then node.each_with_index { |v, i| walk.call(v, trail + [i.to_s], hits) }
        when String then hits << trail.join(".") if node.include?("_ALLOW_LOOPBACK_PROFILE_UI")
        end
        hits
      end
      docs.each do |d|
        hits = walk.call(d, [], [])
        next if hits.empty?
        where = [d["kind"], d.dig("metadata", "namespace"), d.dig("metadata", "name")].compact.join("/")
        abort("deploy/base carries a *_ALLOW_LOOPBACK_PROFILE_UI in #{where} at #{hits.first}")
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
  if out="$(check_render "$rendered" "$mode" 2>&1)"; then
    CHECKED=$((CHECKED + 1))
    pass "$name renders the profile-ui base ref and the loopback flag as expected for $mode"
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
elif out="$(check_render "$overlay_render" overlay drop-flag 2>&1)"; then
  fail "negative control: an overlay render without the flag was accepted"
else
  pass "negative control: an overlay render without the flag is rejected ($out)"
fi

# base_control <mutation> <description>
base_control() {
  if [ -z "$base_render" ]; then
    fail "negative control has no base render to mutate"
  elif out="$(check_render "$base_render" base "$1" 2>&1)"; then
    fail "negative control: a base render with $2 was accepted"
  else
    pass "negative control: a base render with $2 is rejected ($out)"
  fi
}

base_control add-flag "the HCC flag in its env"
base_control add-configmap-flag "the mcp-host flag in mcp-host-config"
base_control add-envfrom "an envFrom on the WRC container"

echo "RENDERS_CHECKED=$CHECKED"
exit "$FAIL"
