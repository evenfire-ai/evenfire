#!/usr/bin/env bash
# What counts as an open control plane. Hermetic: kubectl is a stub that prints
# files from a temporary directory.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
LIBRARY="$ROOT/deploy/scripts/lib/control-plane-exposure.sh"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}
[ -f "$LIBRARY" ] || fail "library not found: $LIBRARY"
# shellcheck source=deploy/scripts/lib/control-plane-exposure.sh
source "$LIBRARY"

cat >"$TMP/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = --context=fake-context ] || { echo "unexpected context: $1" >&2; exit 1; }
shift
printf '%s\n' "$*" >>"$STATE/calls.log"
case "$*" in
  'get services --all-namespaces -o json') kind=services ;;
  'get ingresses.networking.k8s.io --all-namespaces -o json') kind=ingresses ;;
  'get httproutes.gateway.networking.k8s.io --all-namespaces -o json') kind=httproutes ;;
  'get pods --namespace=ingress -o json') kind=pods ;;
  *) echo "unexpected call: $*" >&2; exit 1 ;;
esac
if [ -e "$STATE/$kind.error" ]; then
  cat "$STATE/$kind.error" >&2
  exit 1
fi
if [ -e "$STATE/$kind.json" ]; then cat "$STATE/$kind.json"; else echo '{"items":[]}'; fi
STUB
chmod +x "$TMP/bin/kubectl"
export STATE="$TMP/state"

# expect <description> <exit code> <output> <kind> <items...>
# Every case starts from an installation with its two ClusterIP Services.
CONTROL_UI='{"metadata":{"namespace":"control-plane","name":"control-ui"},"spec":{"type":"ClusterIP","selector":{"app":"control-ui"}}}'
CONTROL_API='{"metadata":{"namespace":"control-plane","name":"control-api"},"spec":{"type":"ClusterIP","selector":{"app":"control-api"}}}'
OTHER='{"metadata":{"namespace":"profiles","name":"profile-ui"},"spec":{"type":"LoadBalancer","selector":{"app":"profile-ui"}}}'
reset_state() {
  rm -rf "$STATE"
  mkdir -p "$STATE"
  printf '{"items":[%s,%s,%s]}' "$CONTROL_UI" "$CONTROL_API" "$OTHER" >"$STATE/services.json"
}
check() {
  RC=0
  OUTPUT="$(PATH="$TMP/bin:$PATH" control_plane_exposure fake-context 2>"$TMP/stderr")" || RC=$?
}
expect() {
  check
  [ "$RC" = "$2" ] || fail "$1: exit $RC, expected $2 ($(cat "$TMP/stderr"))"
  [ "$OUTPUT" = "$3" ] || fail "$1: printed '$OUTPUT', expected '$3'"
  printf 'PASS: %s\n' "$1"
}
items() { # <kind> <item>...
  local kind="$1" separator='' item
  shift
  {
    printf '{"items":['
    for item in "$@"; do
      printf '%s%s' "$separator" "$item"
      separator=,
    done
    printf ']}'
  } >"$STATE/$kind.json"
}

reset_state
expect "a new installation is closed" 0 ''
[ "$(wc -l <"$STATE/calls.log" | tr -d ' ')" = 4 ] || fail "not all four kinds were read"

# Services.
for type in LoadBalancer NodePort; do
  for app in control-ui control-api; do
    reset_state
    items services '{"metadata":{"namespace":"control-plane","name":"'$app'"},"spec":{"type":"'$type'","selector":{"app":"'$app'"}}}'
    expect "Service $app of type $type" 0 "Service control-plane/$app ($type)"
  done
done
reset_state
items services "$CONTROL_UI" '{"metadata":{"namespace":"control-plane","name":"public"},"spec":{"type":"LoadBalancer","selector":{"app":"control-ui","tier":"web"}}}'
expect "a second Service for the same pods" 0 'Service control-plane/public (LoadBalancer)'
reset_state
items services '{"metadata":{"namespace":"control-plane","name":"control-ui"},"spec":{"type":"ClusterIP","externalIPs":["192.0.2.1"],"selector":{"app":"control-ui"}}}'
expect "a Service with an external address" 0 'Service control-plane/control-ui (externalIPs)'
reset_state
items services '{"metadata":{"namespace":"other","name":"control-ui"},"spec":{"type":"LoadBalancer","selector":{"app":"control-ui"}}}'
expect "a Service of the same name elsewhere" 0 ''

# Ingresses.
ingress() { printf '{"metadata":{"namespace":"%s","name":"fixture"},"spec":%s}' "$1" "$2"; }
for app in control-ui control-api; do
  reset_state
  items ingresses "$(ingress control-plane '{"rules":[{"http":{"paths":[{"backend":{"service":{"name":"other"}}},{"backend":{"service":{"name":"'$app'"}}}]}}]}')"
  expect "an Ingress rule for $app" 0 'Ingress control-plane/fixture'
done
reset_state
items ingresses "$(ingress control-plane '{"defaultBackend":{"service":{"name":"control-ui"}}}')"
expect "a default backend" 0 'Ingress control-plane/fixture'
reset_state
items ingresses "$(ingress profiles '{"rules":[{"host":"a.example"},{"http":{"paths":[{"backend":{"service":{"name":"profile-ui"}}},{"backend":{"resource":{"kind":"Bucket","name":"control-ui"}}}]}}]}')" \
  "$(ingress other '{"defaultBackend":{"service":{"name":"control-ui"}}}')"
expect "Ingresses for something else" 0 ''
reset_state
items services "$CONTROL_UI" '{"metadata":{"namespace":"web","name":"admin"},"spec":{"type":"ExternalName","externalName":"control-ui.control-plane.svc.cluster.local"}}'
items ingresses "$(ingress web '{"defaultBackend":{"service":{"name":"admin"}}}')"
expect "an Ingress through an ExternalName Service" 0 'Ingress web/fixture'

# HTTPRoutes name a namespace, and without one mean their own.
route() { printf '{"metadata":{"namespace":"%s","name":"fixture"},"spec":{"rules":[{"filters":[]},{"backendRefs":[%s]}]}}' "$1" "$2"; }
for app in control-ui control-api; do
  reset_state
  items httproutes "$(route gateway '{"name":"'$app'","namespace":"control-plane","port":80}')"
  expect "an HTTPRoute for $app from another namespace" 0 'HTTPRoute gateway/fixture'
done
reset_state
items httproutes "$(route control-plane '{"name":"control-ui"}')"
expect "an HTTPRoute in the same namespace" 0 'HTTPRoute control-plane/fixture'
reset_state
items httproutes "$(route gateway '{"name":"control-ui"}')"
expect "an HTTPRoute for something else" 0 ''

# The tunnel.
pod() { printf '{"metadata":{"namespace":"ingress","name":"fixture","labels":{"app":"%s"}},"spec":{"containers":[{"name":"%s"}]},"status":{"phase":"%s"}}' "$1" "$2" "$3"; }
for phase in Running Pending Unknown; do
  reset_state
  items pods "$(pod cloudflared cloudflared "$phase")"
  expect "a cloudflared pod that is $phase" 0 'Pod ingress/fixture (cloudflared)'
done
reset_state
items pods "$(pod tunnel cloudflared Running)"
expect "a cloudflared container under another label" 0 'Pod ingress/fixture (cloudflared)'
reset_state
items pods "$(pod cloudflared cloudflared Succeeded)" "$(pod cloudflared cloudflared Failed)" "$(pod nginx nginx Running)"
expect "pods that are over, or are something else" 0 ''

reset_state
items services '{"metadata":{"namespace":"control-plane","name":"control-ui"},"spec":{"type":"LoadBalancer","selector":{"app":"control-ui"}}}'
items ingresses "$(ingress control-plane '{"defaultBackend":{"service":{"name":"control-ui"}}}')"
items pods "$(pod cloudflared cloudflared Running)"
expect "everything that is open is listed" 0 'Service control-plane/control-ui (LoadBalancer)
Ingress control-plane/fixture
Pod ingress/fixture (cloudflared)'

# A cluster without the Gateway API has no HTTPRoute. Every other failure means
# that nobody knows.
reset_state
echo "error: the server doesn't have a resource type \"httproutes\"" >"$STATE/httproutes.error"
expect "a cluster without the Gateway API" 0 ''
for kind in services ingresses httproutes pods; do
  reset_state
  echo "Error from server (Forbidden): $kind is forbidden" >"$STATE/$kind.error"
  expect "unreadable $kind" 2 ''
  grep -q 'is forbidden' "$TMP/stderr" || fail "unreadable $kind: the cause is not shown"
done
reset_state
echo 'not JSON' >"$STATE/pods.json"
expect "an answer that is no JSON" 2 ''
