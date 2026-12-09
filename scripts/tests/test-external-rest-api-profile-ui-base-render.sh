#!/usr/bin/env bash
# external-rest-api publishes EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL as
# profileUiBaseUrl in GET /api/v1/desktop/environment, and the desktop stores
# it. deploy/base must not set it: a loopback default there would be published
# by every overlay that forgets to override it. Each minikube overlay must set
# it once, as a literal, to the same origin every in-cluster link producer
# uses: control-api-config CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL (control-api,
# HCC and workflow-recipes), clerum-channel-reader-config CLERUM_PROFILE_UI_URL,
# and the evenfire.ai/profile-ui-origin pod-template annotation that rolls
# control-api, HCC and workflow-recipes when the origin changes. Those four come
# from the generated patches/profile-ui-origin.yaml; on a branch profile the
# generator writes the branch's origin into it and the sync script rewrites
# external-rest-api to the same value, so all of them move together.
#
# The published origin must also be one of the same container's
# EXTERNAL_REST_API_CORS_ORIGIN entries: Profile UI forwards the browser Origin
# unchanged and the browser mutation guard rejects a cookie-bearing POST from
# any other origin, so a share link opened on the published origin could not
# sign in.
#
# usage: test-external-rest-api-profile-ui-base-render.sh <name>=<rendered-yaml> ...
# The deploy-manifest-check job renders deploy/base and the four minikube
# overlays with `kubectl kustomize` (after generating the origin patch for a
# non-branch profile) and passes them here; the name "base" marks the
# deploy/base render.
#
# Negative controls (variable removed from an overlay render, published origin
# removed from that render's CORS origins, variable added to the base render,
# and control-api-config, the channel-reader config or one annotation moved off
# the published origin) must each be rejected for its own reason, so the check
# cannot pass vacuously.
set -u

EXPECTED="base minikube minikube-ghcr minikube-no-uis minikube-no-uis-ghcr"
# The value the generated patch carries for a non-branch profile, which is what
# CI renders; a branch profile's own value is covered by the generator's test.
EXPECTED_VALUE="http://127.0.0.1:3001"
FAIL=0
CHECKED=0

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

command -v ruby >/dev/null 2>&1 || { echo "FAIL: ruby is required to parse the renders"; exit 1; }

# check_render <rendered-yaml> <base|overlay> <expected-value>
#              [drop-var|drop-cors-origin|add-var|diverge-cm|diverge-channel-reader|drop-annotation]
# Prints OK or the first violation and exits 1.
check_render() {
  RUBYOPT=--disable=gems ruby -ryaml -e '
    path, mode, expected, mutation = ARGV
    env_name = "EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL"
    cors_name = "EXTERNAL_REST_API_CORS_ORIGIN"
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
    elsif mutation == "drop-cors-origin"
      env.each do |e|
        next unless e["name"] == cors_name && e["value"].is_a?(String)
        e["value"] = e["value"].split(",").map(&:strip).reject { |o| o == expected }.join(",")
      end
    elsif mutation == "add-var"
      env << { "name" => env_name, "value" => expected }
    end
    find_doc = lambda do |kind, ns, name|
      docs.find { |d| d["kind"] == kind && d.dig("metadata", "namespace") == ns && d.dig("metadata", "name") == name }
    end
    diverged = "http://diverged.invalid:1"
    if mutation == "diverge-cm"
      (find_doc.call("ConfigMap", "control-plane", "control-api-config")["data"] ||= {})["CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL"] = diverged
    elsif mutation == "diverge-channel-reader"
      (find_doc.call("ConfigMap", "channels", "clerum-channel-reader-config")["data"] ||= {})["CLERUM_PROFILE_UI_URL"] = diverged
    elsif mutation == "drop-annotation"
      ann = find_doc.call("Deployment", "control-plane", "workflow-recipes").dig("spec", "template", "metadata", "annotations")
      ann.delete("evenfire.ai/profile-ui-origin") if ann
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
      # Same split as parseCorsOrigin in external-rest-api/src/config.ts.
      cors_entries = env.select { |e| e["name"] == cors_name }
      abort("#{cors_name} appears #{cors_entries.size} times, expected 1") unless cors_entries.size == 1
      cors_value = cors_entries[0]["value"]
      abort("#{cors_name} is #{cors_entries[0].inspect}, expected a literal value") unless cors_value.is_a?(String)
      cors_origins = cors_value.split(",").map(&:strip).reject(&:empty?)
      unless cors_origins.include?(entry["value"])
        abort("published origin #{entry["value"].inspect} is not an allowed CORS origin of the same container (#{cors_name}=#{cors_value.inspect})")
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
      reader_cm = find_doc.call("ConfigMap", "channels", "clerum-channel-reader-config")
      abort("missing channels/ConfigMap/clerum-channel-reader-config") unless reader_cm
      reader = reader_cm.dig("data", "CLERUM_PROFILE_UI_URL")
      unless reader == invitations
        abort("clerum-channel-reader-config CLERUM_PROFILE_UI_URL #{reader.inspect} differs from control-api-config #{invitations.inspect}")
      end
      %w[control-api host-context-controller workflow-recipes].each do |name|
        d = find_doc.call("Deployment", "control-plane", name)
        abort("missing control-plane/Deployment/#{name}") unless d
        ann = d.dig("spec", "template", "metadata", "annotations", "evenfire.ai/profile-ui-origin")
        unless ann == invitations
          abort("control-plane/#{name} annotation evenfire.ai/profile-ui-origin #{ann.inspect} differs from control-api-config #{invitations.inspect}")
        end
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

if [ -z "$overlay_render" ]; then
  fail "negative control has no overlay render to mutate"
elif out="$(check_render "$overlay_render" overlay "$EXPECTED_VALUE" drop-cors-origin 2>&1)"; then
  fail "negative control: an overlay render whose CORS origins omit the published origin was accepted"
elif [[ "$out" != *"is not an allowed CORS origin"* ]]; then
  fail "negative control: an overlay render whose CORS origins omit the published origin was rejected for another reason ($out)"
else
  pass "negative control: an overlay render whose CORS origins omit the published origin is rejected ($out)"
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

# negative_control <mutation> <expected reason> <description>
negative_control() {
  local mutation="$1" reason="$2" what="$3" out
  if [ -z "$overlay_render" ]; then
    fail "negative control has no overlay render to mutate"
  elif out="$(check_render "$overlay_render" overlay "$EXPECTED_VALUE" "$mutation" 2>&1)"; then
    fail "negative control: an overlay render whose $what was accepted"
  elif [[ "$out" != *"$reason"* ]]; then
    fail "negative control: an overlay render whose $what was rejected for another reason ($out)"
  else
    pass "negative control: an overlay render whose $what is rejected ($out)"
  fi
}
negative_control diverge-cm "differs from control-api-config CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL" \
  "control-api-config is on another origin"
negative_control diverge-channel-reader "clerum-channel-reader-config CLERUM_PROFILE_UI_URL" \
  "channel-reader config is on another origin"
negative_control drop-annotation "workflow-recipes annotation evenfire.ai/profile-ui-origin nil" \
  "workflow-recipes lacks the origin annotation"

echo "RENDERS_CHECKED=$CHECKED"
exit "$FAIL"
