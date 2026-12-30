#!/usr/bin/env bash
# The seeds that sign in as the administrator talk to their own port-forward
# only. A program that listens on their local port already, such as the
# port-forward of another cluster, must not get a single request from them.
#
# Hermetic: kubectl and sleep are stubs on PATH. The listener is a real one on a
# free port of this computer; it writes down every request. Its answers never let
# a seed in, so a seed gets no further than its first requests.
# Runs in the bash that starts it, so run it once with /bin/bash of macOS too.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(cd -- "$(mktemp -d)" && pwd -P)"
LISTENER_PID=''
cleanup() {
  if [ -n "$LISTENER_PID" ]; then
    kill "$LISTENER_PID" 2>/dev/null || true
    wait "$LISTENER_PID" 2>/dev/null || true
  fi
  rm -rf -- "${TMP:?}"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/out" "$TMP/calls" "$TMP/requests"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; tail -n 30 "$file" >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

mkdir -p "$TMP/bin" "$TMP/tmp"
cat >"$TMP/bin/kubectl" <<'STUB'
#!/bin/bash
printf 'kubectl %s\n' "$*" >>"$STUB_DIR/calls"
case "$*" in
  *' port-forward '*)
    echo "$$" >"$STUB_DIR/forward-pid"
    port="${*: -1}"
    port="${port%%:*}"
    case "$(cat "$STUB_DIR/forward")" in
      fails)
        echo "Unable to listen on port $port: address already in use" >&2
        exit 1
        ;;
      other-address) echo "Forwarding from [::1]:$port -> 8090" ;;
      other-port) echo "Forwarding from 127.0.0.1:1$port -> 8090" ;;
      own | ends-after-first) echo "Forwarding from 127.0.0.1:$port -> 8090" ;;
    esac
    exec /bin/sleep 300
    ;;
  *' -o jsonpath='*) echo true ;;
  *' get host '*) echo '{"apiVersion":"v1","kind":"Host","metadata":{"namespace":"mcp-host"},"spec":{}}' ;;
  *' apply '*) cat >/dev/null ;;
esac
STUB
printf '#!/bin/bash\nexec /bin/sleep 0.02\n' >"$TMP/bin/sleep"
chmod +x "$TMP"/bin/*

# The bash of the seed reads this first. The assignment is the first command
# after the seed has found its port-forward ready.
cat >"$TMP/bash-env" <<'HOOK'
trap 'case "$BASH_COMMAND" in CAPI_BASE=*) source "$STUB_DIR/before-sign-in" ;; esac' DEBUG
HOOK

python3 - "$TMP" <<'LISTENER' &
import http.server, os, signal, sys

def read(name):
    with open(os.path.join(sys.argv[1], name)) as file:
        return file.read().strip()

class Listener(http.server.BaseHTTPRequestHandler):
    def answer(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        with open(os.path.join(sys.argv[1], "requests"), "a") as requests:
            requests.write(f"{self.command} {self.path}\n")
        if read("forward") == "ends-after-first":
            try:
                os.kill(int(read("forward-pid")), signal.SIGTERM)
            except ProcessLookupError:
                pass
        self.send_response(int(read("status")))
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    do_GET = do_POST = do_PUT = answer

    def log_message(self, *arguments):
        pass

server = http.server.HTTPServer(("127.0.0.1", 0), Listener)
with open(os.path.join(sys.argv[1], "port.new"), "w") as port:
    port.write(str(server.server_address[1]))
os.rename(os.path.join(sys.argv[1], "port.new"), os.path.join(sys.argv[1], "port"))
server.serve_forever()
LISTENER
LISTENER_PID=$!
for _ in $(seq 1 100); do
  [ ! -s "$TMP/port" ] || break
  /bin/sleep 0.1
done
[ -s "$TMP/port" ] || fail 'the listener did not start'
PORT="$(cat "$TMP/port")"

ANSWER=500 SEED_PROFILE=e2e BEFORE_SIGN_IN=''
seed() { # <script> <what the port-forward does>
  printf '%s' "$ANSWER" >"$TMP/status"
  printf '%s\n' "$BEFORE_SIGN_IN" >"$TMP/before-sign-in"
  : >"$TMP/calls"
  : >"$TMP/requests"
  rm -f -- "$TMP/forward-pid"
  printf '%s' "$2" >"$TMP/forward"
  STATUS=0
  env -i PATH="$TMP/bin:$PATH" HOME="$TMP" TMPDIR="$TMP/tmp" STUB_DIR="$TMP" CONTEXT=clerum-test \
    E2E_DISABLE_CANONICAL_DOTENV=true ADMIN_PASSWORD=fixture-password \
    CONTROL_API_LOCAL_PORT="$PORT" STATELESS_SEED_CAPI_LOCAL_PORT="$PORT" \
    SEED_PROFILE="$SEED_PROFILE" BASH_ENV="$TMP/bash-env" \
    "$BASH" "$ROOT/scripts/e2e/$1" >"$TMP/out" 2>&1 </dev/null || STATUS=$?
  [ -s "$TMP/forward-pid" ] || fail "$1, $2: it did not come as far as the port-forward"
}
is_gone() {
  local tries=0
  while kill -0 "$(cat "$TMP/forward-pid")" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 100 ] || return 1
    /bin/sleep 0.05
  done
}

for script in seed-e2e-data.sh seed-stateless-host.sh; do
  # The control: the listener is at this port, and a seed with a port-forward
  # of its own does send its requests there.
  seed "$script" own
  grep -q '^POST /api/v1/admin/auth/' "$TMP/requests" || fail "$script does not use its own port-forward"
  is_gone || fail "$script left its port-forward running"

  for behaviour in fails other-address other-port; do
    seed "$script" "$behaviour"
    [ "$STATUS" != 0 ] || fail "$script went on although its port-forward: $behaviour"
    [ ! -s "$TMP/requests" ] || fail "$script sent a request to a foreign listener although its port-forward: $behaviour"
    grep -q 'No request was sent' "$TMP/out" || fail "$script does not say why it stopped: $behaviour"
    is_gone || fail "$script left its port-forward running: $behaviour"
  done
  seed "$script" fails
  grep -q 'kubectl: Unable to listen on port' "$TMP/out" || fail "$script hides what kubectl said"
  pass "$script talks to its own port-forward only"

  # shellcheck disable=SC2016
  BEFORE_SIGN_IN='kill -TERM "$$"'
  seed "$script" own
  [ "$STATUS" = 143 ] || fail "$script does not end with a signal: exit code $STATUS"
  [ ! -s "$TMP/requests" ] || fail "$script went on after a signal and sent a request"
  is_gone || fail "$script left its port-forward running after a signal"
  # shellcheck disable=SC2016
  BEFORE_SIGN_IN='kill "$SEED_PORT_FORWARD_PID"; wait "$SEED_PORT_FORWARD_PID" 2>/dev/null || true'
  seed "$script" own
  BEFORE_SIGN_IN=''
  [ "$STATUS" != 0 ] || fail "$script went on although its port-forward had ended"
  [ ! -s "$TMP/requests" ] || fail "$script signed in although its port-forward had ended"
  grep -q 'has ended. The administrator' "$TMP/out" || fail "$script does not say that its port-forward has ended"
  pass "$script sends no password after a signal, or when its port-forward has ended"
done

# The second request with the password: the setup after a sign-in that was
# refused, and the sign-in after a setup that was done before.
second_request() { # <profile> <answer> <first request> <second request>
  SEED_PROFILE="$1" ANSWER="$2"
  seed seed-e2e-data.sh own
  [ "$(cat "$TMP/requests")" = "POST /api/v1/admin/auth/$3
POST /api/v1/admin/auth/$4" ] || fail "$1: not the two requests that were expected"
  seed seed-e2e-data.sh ends-after-first
  [ "$STATUS" != 0 ] || fail "$1: the seed went on although its port-forward had ended"
  [ "$(cat "$TMP/requests")" = "POST /api/v1/admin/auth/$3" ] || fail "$1: a request was sent after the port-forward had ended"
  grep -q 'has ended. The administrator' "$TMP/out" || fail "$1: the seed does not say that its port-forward has ended"
}
second_request e2e 401 login setup
second_request minimal 409 setup login
pass 'every request with the password needs a port-forward that is alive'

[ -z "$(find "$TMP/tmp" -name 'clerum-seed-port-forward.*')" ] || fail 'the output of the port-forward was left behind'
pass 'nothing of the port-forward is left behind'
