#!/usr/bin/env bash
# Finds what lets somebody outside the cluster reach Control UI or Control API.
# First setup has no signed-in user, so a script that leads to it has to know.
# Source this file. It needs kubectl and ruby, and only reads.

# control_plane_exposure <kube-context>
# Prints one line for each opening, and nothing when there is none. Returns 2
# when the cluster could not be read: then nobody knows.
#
# These count: a Service for the pods of Control UI or Control API with an
# address outside the cluster, an Ingress or HTTPRoute to such a Service, and a
# cloudflared pod in the namespace `ingress`, whose routes are not in the cluster.
#
# These are not seen, so an empty answer is no proof: Gateway API kinds other
# than HTTPRoute, the routes of Traefik, Istio and OpenShift, hostPort and
# hostNetwork, a proxy of your own in front of the Services, and a tunnel in
# another namespace. In a cluster that enforces NetworkPolicies, the base
# policy `control-ui-network` lets only the cloudflared pod in `ingress` reach
# Control UI; an overlay can admit more.
control_plane_exposure() (
  dir="$(mktemp -d "${TMPDIR:-/tmp}/control-plane-exposure.XXXXXXXX")" || exit 2
  # A shell of its own, so that the files go after Ctrl-C too.
  trap 'rm -rf "$dir"' EXIT
  trap 'exit 2' HUP INT QUIT TERM
  _control_plane_exposure "$1" "$dir" || exit 2
)

_control_plane_exposure() {
  local context="$1" dir="$2"
  kubectl --context="$context" get services --all-namespaces -o json >"$dir/services" || return 1
  kubectl --context="$context" get ingresses.networking.k8s.io --all-namespaces -o json \
    >"$dir/ingresses" || return 1
  if ! kubectl --context="$context" get httproutes.gateway.networking.k8s.io --all-namespaces \
    -o json >"$dir/httproutes" 2>"$dir/error"; then
    # Without the Gateway API there is no such kind.
    if ! grep -q "the server doesn't have a resource type" "$dir/error"; then
      cat "$dir/error" >&2
      return 1
    fi
    printf '{"items":[]}' >"$dir/httproutes"
  fi
  kubectl --context="$context" get pods --namespace=ingress -o json >"$dir/pods" || return 1

  ruby -rjson -e '
    services, ingresses, routes, pods = ARGV.map { |path| JSON.parse(File.read(path)).fetch("items") }
    apps = %w[control-ui control-api]
    id = ->(item) { [item.dig("metadata", "namespace"), item.dig("metadata", "name")] }
    open = []

    fronts = services.select do |service|
      namespace, name = id.call(service)
      namespace == "control-plane" &&
        (apps.include?(name) || apps.include?(service.dig("spec", "selector", "app")))
    end
    fronts.each do |service|
      type = service.dig("spec", "type")
      type = "externalIPs" if (service.dig("spec", "externalIPs") || []).any?
      open << "Service #{id.call(service).join("/")} (#{type})" if
        %w[LoadBalancer NodePort externalIPs].include?(type)
    end

    # The Services do not have to exist yet for a route to name them.
    targets = apps.map { |app| ["control-plane", app] } | fronts.map(&id)
    aliases = services.select do |service|
      name, namespace = service.dig("spec", "externalName").to_s.split(".")
      service.dig("spec", "type") == "ExternalName" && targets.include?([namespace, name])
    end
    targets |= aliases.map(&id)

    ingresses.each do |ingress|
      spec = ingress["spec"] || {}
      paths = (spec["rules"] || []).flat_map { |rule| rule.dig("http", "paths") || [] }
      backends = [spec["defaultBackend"], *paths.map { |path| path["backend"] }].compact
      namespace, = id.call(ingress)
      open << "Ingress #{id.call(ingress).join("/")}" if
        backends.any? { |backend| targets.include?([namespace, backend.dig("service", "name")]) }
    end
    routes.each do |route|
      namespace, = id.call(route)
      backends = (route.dig("spec", "rules") || []).flat_map { |rule| rule["backendRefs"] || [] }
      open << "HTTPRoute #{id.call(route).join("/")}" if
        backends.any? { |backend| targets.include?([backend["namespace"] || namespace, backend["name"]]) }
    end
    pods.each do |pod|
      next if %w[Succeeded Failed].include?(pod.dig("status", "phase"))
      containers = (pod.dig("spec", "containers") || []).map { |container| container["name"] }
      open << "Pod #{id.call(pod).join("/")} (cloudflared)" if
        pod.dig("metadata", "labels", "app") == "cloudflared" || containers.include?("cloudflared")
    end
    puts open
  ' "$dir/services" "$dir/ingresses" "$dir/httproutes" "$dir/pods"
}
