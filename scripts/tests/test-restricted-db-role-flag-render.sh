#!/usr/bin/env bash
# CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE makes control-api and workflow-recipes
# refuse to serve with an owner connection to Postgres.
#
# deploy/base must leave it unset: installations are rendered from base by
# tools that may still give the services an owner login, and those would stop
# starting. The minikube overlays provision the restricted logins, so they set
# it, on the two serving containers only. A ConfigMap is the wrong place: the
# migration Job reads control-api-config too, and it connects as the owner.
#
# usage: test-restricted-db-role-flag-render.sh <name>=<rendered-yaml> ...
# The name "base" is the deploy/base render; every other name is a minikube
# overlay. The deploy-manifest-check job renders them with `kubectl kustomize`.
#
# Every check is repeated on a copy of the render with one mistake in it, which
# must be rejected.
set -u

EXPECTED_RENDERS="base minikube minikube-ghcr minikube-no-uis minikube-no-uis-ghcr"
IN_BASE="none"
IN_OVERLAY="Deployment/control-plane/control-api:control-api:env=\"true\" Deployment/control-plane/workflow-recipes:workflow-recipes:env=\"true\""
FAIL=0
CHECKED=0

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=1; }

command -v ruby >/dev/null 2>&1 || { echo "FAIL: ruby is required to parse the renders"; exit 1; }

# flag_receivers <rendered-yaml> [mistake]
# Prints every container that would get the variable, and how, or "none".
flag_receivers() {
  RUBYOPT=--disable=gems ruby -ryaml -e '
    name = "CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE"
    docs = YAML.load_stream(File.read(ARGV.fetch(0))).select { |d| d.is_a?(Hash) }
    find = lambda do |kind, wanted|
      docs.find do |d|
        d["kind"] == kind && d.dig("metadata", "name") == wanted &&
          d.dig("metadata", "namespace") == "control-plane"
      end || abort("missing control-plane/#{kind}/#{wanted}")
    end
    serving = lambda do |service|
      containers = find.call("Deployment", service).dig("spec", "template", "spec", "containers") || []
      containers.find { |c| c["name"] == service } || abort("missing container #{service}")
    end
    api, wrc = serving.call("control-api"), serving.call("workflow-recipes")
    config = find.call("ConfigMap", "control-api-config")
    # The ConfigMap reaches a container only through envFrom.
    unless (api["envFrom"] || []).any? { |src| src.dig("configMapRef", "name") == "control-api-config" }
      abort("control-api does not read control-api-config")
    end

    case ARGV[1]
    when nil then nil
    when "in the ConfigMap" then (config["data"] ||= {})[name] = "true"
    when "on control-api" then (api["env"] ||= []) << { "name" => name, "value" => "true" }
    when "on workflow-recipes" then (wrc["env"] ||= []) << { "name" => name, "value" => "true" }
    when "through a prefixed envFrom"
      docs << { "kind" => "ConfigMap", "metadata" => { "name" => "extra", "namespace" => "control-plane" },
                "data" => { "REQUIRE_RESTRICTED_DB_ROLE" => "true" } }
      (wrc["envFrom"] ||= []) << { "prefix" => "CONTROL_API_", "configMapRef" => { "name" => "extra" } }
    when "on an init container"
      pod = find.call("Deployment", "control-api").dig("spec", "template", "spec")
      (pod["initContainers"] ||= []) << { "name" => "migrate", "env" => [{ "name" => name, "value" => "true" }] }
    when "missing on control-api" then api["env"].reject! { |e| e["name"] == name }
    when "missing on workflow-recipes" then wrc["env"].reject! { |e| e["name"] == name }
    when "another value" then api["env"].find { |e| e["name"] == name }["value"] = "1"
    else abort("unknown mistake #{ARGV[1]}")
    end

    exported = docs.select { |d| %w[ConfigMap Secret].include?(d["kind"]) }.to_h do |d|
      [[d["kind"], d.dig("metadata", "namespace"), d.dig("metadata", "name")],
       (d["data"] || {}).keys + (d["stringData"] || {}).keys]
    end
    pod_specs = lambda do |node|
      case node
      when Hash then (node["containers"].is_a?(Array) ? [node] : []) + node.values.flat_map(&pod_specs)
      when Array then node.flat_map(&pod_specs)
      else []
      end
    end

    found = docs.flat_map do |d|
      namespace = d.dig("metadata", "namespace")
      pod_specs.call(d).flat_map { |s| %w[initContainers containers].flat_map { |f| s[f] || [] } }.flat_map do |c|
        owner = "#{d["kind"]}/#{namespace}/#{d.dig("metadata", "name")}:#{c["name"]}"
        direct = (c["env"] || []).select { |e| e["name"] == name }.map { |e| "#{owner}:env=#{e["value"].inspect}" }
        imported = (c["envFrom"] || []).map do |src|
          kind, ref = src["configMapRef"] ? ["ConfigMap", src["configMapRef"]] : ["Secret", src["secretRef"] || {}]
          keys = exported[[kind, namespace, ref["name"]]] || []
          "#{owner}:envFrom:#{kind}/#{ref["name"]}" if keys.any? { |key| "#{src["prefix"]}#{key}" == name }
        end
        direct + imported.compact
      end
    end
    puts(found.empty? ? "none" : found.sort.join(" "))
  ' "$@"
}

expect_rejected() { # <name> <rendered-yaml> <expected> <mistake>
  local receivers
  if ! receivers="$(flag_receivers "$2" "$4" 2>&1)"; then
    fail "$1 with the flag $4: $receivers"
  elif [ "$receivers" = "$3" ]; then
    fail "$1 with the flag $4 is not noticed"
  else
    pass "$1 with the flag $4 would be rejected"
  fi
}

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <name>=<rendered-yaml> ..." >&2
  exit 2
fi

seen=""
for arg in "$@"; do
  name="${arg%%=*}"
  rendered="${arg#*=}"
  if [ "$name" = "$arg" ] || [ ! -s "$rendered" ]; then
    fail "argument '$arg' is not <name>=<non-empty rendered yaml>"
    continue
  fi
  seen="$seen $name"
  if [ "$name" = "base" ]; then expected="$IN_BASE"; else expected="$IN_OVERLAY"; fi
  if ! receivers="$(flag_receivers "$rendered" 2>&1)"; then
    fail "$name: $receivers"
    continue
  fi
  CHECKED=$((CHECKED + 1))
  if [ "$receivers" != "$expected" ]; then
    fail "$name gives CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE to: $receivers; expected: $expected"
    continue
  fi
  pass "$name gives CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE to: $receivers"
  expect_rejected "$name" "$rendered" "$expected" "in the ConfigMap"
  expect_rejected "$name" "$rendered" "$expected" "through a prefixed envFrom"
  expect_rejected "$name" "$rendered" "$expected" "on an init container"
  if [ "$name" = "base" ]; then
    expect_rejected "$name" "$rendered" "$expected" "on control-api"
    expect_rejected "$name" "$rendered" "$expected" "on workflow-recipes"
  else
    expect_rejected "$name" "$rendered" "$expected" "missing on control-api"
    expect_rejected "$name" "$rendered" "$expected" "missing on workflow-recipes"
    expect_rejected "$name" "$rendered" "$expected" "another value"
  fi
done

for expected in $EXPECTED_RENDERS; do
  case " $seen " in
    *" $expected "*) ;;
    *) fail "$expected was not checked" ;;
  esac
done

echo "RENDERS_CHECKED=$CHECKED"
exit "$FAIL"
