#!/usr/bin/env bash
# CONTROL_API_ALLOW_LOOPBACK_PROFILE_UI lets control-api hand out share links
# that point at a Profile UI only the opening machine can reach. That is right
# for a local dev cluster and wrong anywhere else, so the flag must be absent
# from the base render and set to exactly "true" in every shipped minikube
# overlay.
#
# usage: test-control-api-loopback-flag-render.sh <name>=<rendered-yaml> ...
# The name "base" is the deploy/base render; every other name is a minikube
# overlay. The deploy-manifest-check job renders them with `kubectl kustomize`.
#
# Two negative controls (flag dropped from an overlay render, flag added to the
# base render) must be rejected, so the check cannot pass vacuously.
set -u

EXPECTED_OVERLAYS="minikube minikube-ghcr minikube-no-uis minikube-no-uis-ghcr"
FLAG_NAME="CONTROL_API_ALLOW_LOOPBACK_PROFILE_UI"
FAIL=0
CHECKED=0

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

command -v ruby >/dev/null 2>&1 || { echo "FAIL: ruby is required to parse the renders"; exit 1; }

# loopback_flag <rendered-yaml> [drop|add]
# Prints FLAG=<unset|value|non-string:<class>> for the control-api ConfigMap, or exits 1.
loopback_flag() {
  RUBYOPT=--disable=gems ruby -ryaml -e '
    name = "CONTROL_API_ALLOW_LOOPBACK_PROFILE_UI"
    docs = YAML.load_stream(File.read(ARGV.fetch(0))).select { |d| d.is_a?(Hash) }
    cms = docs.select do |d|
      d["kind"] == "ConfigMap" &&
        d.dig("metadata", "name") == "control-api-config" &&
        d.dig("metadata", "namespace") == "control-plane"
    end
    abort("missing control-plane/ConfigMap/control-api-config") if cms.empty?
    abort("control-plane/ConfigMap/control-api-config rendered more than once") if cms.size > 1
    data = (cms[0]["data"] ||= {})
    abort("ConfigMap has no CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL") unless data.key?("CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL")
    case ARGV[1]
    when "drop" then data.delete(name)
    when "add" then data[name] = "true"
    end
    if !data.key?(name)
      puts "FLAG=unset"
    elsif data[name].is_a?(String)
      puts "FLAG=#{data[name]}"
    else
      puts "FLAG=non-string:#{data[name].class}"
    end
  ' "$@"
}

# flag_ok <role> <flag-line>: base must be unset, overlays exactly "true".
flag_ok() {
  case "$1:$2" in
    base:FLAG=unset | overlay:FLAG=true) return 0 ;;
    *) return 1 ;;
  esac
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
  if [ "$name" = "base" ]; then role=base; else role=overlay; fi
  if ! flag="$(loopback_flag "$rendered" 2>&1)"; then
    fail "$name: $flag"
    continue
  fi
  CHECKED=$((CHECKED + 1))
  if [ "$role" = "base" ]; then
    [ -n "$base_render" ] || base_render="$rendered"
  else
    [ -n "$overlay_render" ] || overlay_render="$rendered"
  fi
  if flag_ok "$role" "$flag"; then
    pass "$name renders $FLAG_NAME as expected for $role ($flag)"
  elif [ "$role" = "base" ]; then
    fail "base renders $FLAG_NAME ($flag); it must stay out of base so production never inherits it"
  else
    fail "$name renders $FLAG_NAME as $flag; minikube overlays must set exactly \"true\""
  fi
done

for expected in base $EXPECTED_OVERLAYS; do
  case " $seen " in
    *" $expected "*) ;;
    *) fail "$expected was not checked" ;;
  esac
done

if [ -z "$overlay_render" ]; then
  fail "negative control (drop) has no overlay render to mutate"
elif ! control="$(loopback_flag "$overlay_render" drop 2>&1)"; then
  fail "negative control (drop): $control"
elif flag_ok overlay "$control"; then
  fail "negative control (drop) read $control; the check would not catch an overlay without the flag"
else
  pass "negative control: an overlay render without the flag is rejected ($control)"
fi

if [ -z "$base_render" ]; then
  fail "negative control (add) has no base render to mutate"
elif ! control="$(loopback_flag "$base_render" add 2>&1)"; then
  fail "negative control (add): $control"
elif flag_ok base "$control"; then
  fail "negative control (add) read $control; the check would not catch the flag leaking into base"
else
  pass "negative control: a base render carrying the flag is rejected ($control)"
fi

echo "RENDERS_CHECKED=$CHECKED"
exit "$FAIL"
