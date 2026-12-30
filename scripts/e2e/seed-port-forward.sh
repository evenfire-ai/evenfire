# shellcheck shell=bash
# The port-forward to control-api of a seed that signs in as the administrator.
#
# A listener on the local port does not prove that the seed talks to the cluster
# it was started for: it can be the port-forward of another cluster. The proof is
# the line that this kubectl prints once it has bound 127.0.0.1 itself, while it
# still runs. The address is explicit because kubectl binds [::1] as well, and
# goes on with that one alone when 127.0.0.1 is taken.

SEED_PORT_FORWARD_PID=""
SEED_PORT_FORWARD_LOG=""

# Fails, after printing what kubectl said, when it has no port-forward of its own.
seed_port_forward_open() { # <kubectl context> <namespace> <service> <local port>
  local context="$1" namespace="$2" service="$3" port="$4" attempts=0
  SEED_PORT_FORWARD_LOG="$(mktemp "${TMPDIR:-/tmp}/clerum-seed-port-forward.XXXXXX")" || return 1
  kubectl --context="$context" -n "$namespace" port-forward --address 127.0.0.1 \
    "svc/$service" "$port:8090" >"$SEED_PORT_FORWARD_LOG" 2>&1 &
  SEED_PORT_FORWARD_PID=$!
  while [ "$attempts" -lt 30 ] && kill -0 "$SEED_PORT_FORWARD_PID" 2>/dev/null; do
    if grep -q "^Forwarding from 127\.0\.0\.1:${port} -> " "$SEED_PORT_FORWARD_LOG" &&
      kill -0 "$SEED_PORT_FORWARD_PID" 2>/dev/null; then
      return 0
    fi
    sleep 0.5
    attempts=$((attempts + 1))
  done
  sed 's/^/    kubectl: /' "$SEED_PORT_FORWARD_LOG" >&2
  return 1
}

# For right before a request that carries the administrator's password. When the
# port-forward has ended, somebody else can listen on its port.
seed_port_forward_is_alive() {
  [ -n "$SEED_PORT_FORWARD_PID" ] && kill -0 "$SEED_PORT_FORWARD_PID" 2>/dev/null
}

seed_port_forward_close() {
  if [ -n "$SEED_PORT_FORWARD_PID" ]; then
    kill "$SEED_PORT_FORWARD_PID" >/dev/null 2>&1 || true
    SEED_PORT_FORWARD_PID=""
  fi
  if [ -n "$SEED_PORT_FORWARD_LOG" ]; then
    rm -f -- "$SEED_PORT_FORWARD_LOG"
    SEED_PORT_FORWARD_LOG=""
  fi
}
