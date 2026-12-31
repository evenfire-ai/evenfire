#!/usr/bin/env bash
# The seeds that sign in as the administrator talk to their own port-forward
# only. A program that listens on their local port already, such as the
# port-forward of another cluster, must not get a single request from them.
#
# Hermetic: kubectl and sleep are stubs on PATH. The listener is a real one on a
# free port of this computer; it writes down every request, with the names of what
# the body has and whether the session came with it. It says which accounts the
# installation has. In most cases it lets no seed in, so a seed gets no further
# than its first requests.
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
      own | ends-after-*) echo "Forwarding from 127.0.0.1:$port -> 8090" ;;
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
import http.server, json, os, signal, sys

def read(name):
    with open(os.path.join(sys.argv[1], name)) as file:
        return file.read().strip()

class Listener(http.server.BaseHTTPRequestHandler):
    def answer(self):
        sent = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        fields = " " + ",".join(sorted(json.loads(sent))) if sent else ""
        session = " +session" if self.headers.get("Cookie") == "control_ui_admin_session=fixture-session" else ""
        with open(os.path.join(sys.argv[1], "requests"), "a") as requests:
            requests.write(f"{self.command} {self.path}{fields}{session}\n")
        if read("forward") == "ends-after-" + self.command:
            try:
                os.kill(int(read("forward-pid")), signal.SIGTERM)
            except ProcessLookupError:
                pass
        # The shapes of control-api/src/routes/admin/auth.ts and canonicalOperatorLinks.ts.
        account = "00000000-0000-4000-8000-000000000001"
        status, body = int(read("status")), {}
        signs_in = sent and status == 200
        if self.path == "/api/v1/admin/auth/capabilities":
            mode, setup = read("accounts").split()
            # A release from before this route answers with 404.
            status, body = (200, {"identityMode": mode, "setup": setup}) if mode != "older" else (404, {})
        elif signs_in:
            email = json.loads(sent)["email"]
            body = {"me": {"id": account, "username": email, "email": email, "name": None, "role": "admin"}}
        elif self.path.endswith(account + "/gfs-operator-link"):
            body = {"gfsOperatorLinkStatus": read("link"), "canonicalAdminUserId": account, "desktopUserId": account}
        body = json.dumps(body).encode()
        self.send_response(status)
        if signs_in:
            self.send_header("Set-Cookie", "control_ui_admin_session=fixture-session; Path=/; HttpOnly; SameSite=Lax")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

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

ANSWER=500 ACCOUNTS='legacy done' SEED_PROFILE=e2e BEFORE_SIGN_IN='' SHELL_FLAGS=+x
SEED_CONTEXT=clerum-test
seed() { # <script> <what the port-forward does>
  printf '%s' "$ANSWER" >"$TMP/status"
  printf '%s' "$ACCOUNTS" >"$TMP/accounts"
  printf '%s\n' "$BEFORE_SIGN_IN" >"$TMP/before-sign-in"
  : >"$TMP/calls"
  : >"$TMP/requests"
  rm -f -- "$TMP/forward-pid"
  printf '%s' "$2" >"$TMP/forward"
  STATUS=0
  env -i PATH="$TMP/bin:$PATH" HOME="$TMP" TMPDIR="$TMP/tmp" STUB_DIR="$TMP" CONTEXT="$SEED_CONTEXT" \
    E2E_DISABLE_CANONICAL_DOTENV=true ADMIN_PASSWORD=fixture-password \
    CONTROL_API_LOCAL_PORT="$PORT" STATELESS_SEED_CAPI_LOCAL_PORT="$PORT" \
    SEED_PROFILE="$SEED_PROFILE" BASH_ENV="$TMP/bash-env" \
    "$BASH" "$SHELL_FLAGS" "$ROOT/scripts/e2e/$1" >"$TMP/out" 2>&1 </dev/null || STATUS=$?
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

  # What the seed signs in with, by the accounts that the installation has.
  for accounts in 'legacy done:password,username' 'canonical done:email,password'; do
    ACCOUNTS="${accounts%:*}"
    seed "$script" own
    [ "$(head -n 2 "$TMP/requests")" = "GET /api/v1/admin/auth/capabilities
POST /api/v1/admin/auth/login ${accounts#*:}" ] || fail "$script, $ACCOUNTS: not the sign-in that was expected"
  done
  ACCOUNTS='unavailable done'
  seed "$script" own
  [ "$STATUS" != 0 ] || fail "$script went on although the sign-in is unavailable"
  [ "$(cat "$TMP/requests")" = 'GET /api/v1/admin/auth/capabilities' ] || fail "$script sent more than the question"
  grep -q 'sign-in of this installation is unavailable' "$TMP/out" || fail "$script does not say that the sign-in is unavailable"
  ACCOUNTS='legacy done'
  pass "$script signs in with what the installation expects, or says why it does not"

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
  seed "$script" ends-after-GET
  [ "$STATUS" != 0 ] || fail "$script went on although its port-forward had ended after the first question"
  [ "$(cat "$TMP/requests")" = 'GET /api/v1/admin/auth/capabilities' ] || fail "$script signed in although its port-forward had ended"
  grep -q 'has ended. The administrator' "$TMP/out" || fail "$script does not say that its port-forward has ended"
  pass "$script sends no password after a signal, or when its port-forward has ended"
done

# The second request with the password: the setup after a sign-in that was
# refused, and the sign-in after a setup that was done before.
second_request() { # <profile> <accounts> <answer> <first request> <second request>
  local question='GET /api/v1/admin/auth/capabilities'
  SEED_PROFILE="$1" ACCOUNTS="$2" ANSWER="$3"
  seed seed-e2e-data.sh own
  [ "$(cat "$TMP/requests")" = "$question
POST /api/v1/admin/auth/$4
$question
POST /api/v1/admin/auth/$5" ] || fail "$1, $2: not the requests that were expected"
  seed seed-e2e-data.sh ends-after-POST
  [ "$STATUS" != 0 ] || fail "$1, $2: the seed went on although its port-forward had ended"
  [ "$(cat "$TMP/requests")" = "$question
POST /api/v1/admin/auth/$4" ] || fail "$1, $2: a request was sent after the port-forward had ended"
  grep -q 'has ended. The administrator' "$TMP/out" || fail "$1, $2: the seed does not say that its port-forward has ended"
}
second_request e2e 'legacy pending' 401 'login password,username' 'setup email,password,username'
second_request minimal 'legacy done' 409 'setup email,password,username' 'login password,username'
second_request e2e 'canonical pending' 409 'login email,password' 'setup email,name,password'
second_request minimal 'canonical done' 409 'setup email,name,password' 'login email,password'
pass 'every request with the password needs a port-forward that is alive'

# A wrong password must not look like something else that is missing. Elsewhere than on
# minikube the seed has no address of its own, which only a setup needs.
SEED_PROFILE=e2e ANSWER=401
wrong_password() { # <context> <accounts> <administrator> <requests after the question> [another text of the message]
  SEED_CONTEXT="$1" ACCOUNTS="$2"
  seed seed-e2e-data.sh own
  [ "$STATUS" != 0 ] || fail "$2, wrong password: the seed went on"
  [ "$(tail -n +2 "$TMP/requests")" = "$4" ] || fail "$2, wrong password: not the requests that were expected"
  grep -q "ADMIN_PASSWORD is wrong for user '$3'" "$TMP/out" || fail "$2: the seed does not say that the password is wrong"
  [ -n "${5:-}" ] || ! grep -q 'ADMIN_EMAIL is not set' "$TMP/out" || fail "$2: the seed asks for an address"
  grep -q "${5:-HTTP 401}" "$TMP/out" || fail "$2, wrong password: the message has no '${5:-HTTP 401}'"
}
dev=gke_your-gcp-project_us-central1-a_example-dev
login='POST /api/v1/admin/auth/login'
wrong_password "$dev" 'legacy done' admin "$login password,username"
wrong_password clerum-test 'canonical done' admin@clerum.io "$login email,password"
# An older release does not say whether the setup is over, so the seed tries it.
wrong_password "$dev" 'older -' admin "$login password,username
GET /api/v1/admin/auth/capabilities" 'ADMIN_EMAIL is not set'
SEED_CONTEXT=clerum-test
pass 'the seed says that the password is wrong'

# The minimal profile goes on only with the operator link of the new administrator.
SEED_PROFILE=minimal ACCOUNTS='canonical pending' ANSWER=200
for link in active revoked; do
  printf '%s' "$link" >"$TMP/link"
  seed seed-e2e-data.sh own
  [ "$(sed -n 2,3p "$TMP/requests")" = "POST /api/v1/admin/auth/setup email,name,password
GET /api/v1/admin/control-admins/00000000-0000-4000-8000-000000000001/gfs-operator-link +session" ] ||
    fail "unified accounts, link $link: the seed does not check its new administrator"
done
[ "$STATUS" != 0 ] || fail 'the seed went on without an operator link'
[ "$(wc -l <"$TMP/requests" | tr -d ' ')" = 3 ] || fail 'the seed sent more requests without an operator link'
grep -q 'has no active Desktop operator link (status=revoked)' "$TMP/out" || fail 'the seed does not say that the operator link is missing'
printf active >"$TMP/link"
seed seed-e2e-data.sh own
[ "$(wc -l <"$TMP/requests" | tr -d ' ')" -gt 3 ] || fail 'the seed did not go on with an operator link'
pass 'with unified accounts the minimal profile checks the operator link of its administrator'

# `bash -x` writes every command with its values. Unified accounts, because the
# sign-in of the listener answers a request with an email address only.
ACCOUNTS='canonical done' ANSWER=200 SEED_PROFILE=e2e SHELL_FLAGS=-x
for script in seed-e2e-data.sh seed-stateless-host.sh; do
  seed "$script" own
  grep -q '^POST /api/v1/admin/auth/login email,password$' "$TMP/requests" || fail "$script, bash -x: it did not sign in"
  grep -q ' +session$' "$TMP/requests" || fail "$script, bash -x: it sent no request with its session"
  grep -q '^+ set -euo pipefail$' "$TMP/out" || fail "$script: bash -x wrote nothing"
  for secret in fixture-password fixture-session; do
    ! grep -q "$secret" "$TMP/out" || fail "$script: bash -x shows $secret"
  done
done
SHELL_FLAGS=+x
pass 'bash -x shows neither the password nor the session of a seed'

[ -z "$(find "$TMP/tmp" -type f)" ] || fail 'the output of the port-forward or the session was left behind'
pass 'nothing of the port-forward and no session is left behind'
