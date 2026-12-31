#!/usr/bin/env bash
# The command line client for the identity migration: what it sends, what it
# prints, and that the password and the session stay out of everything else.
# Hermetic: a small server on the loopback address stands for Control API.
# Runs in the bash that starts it, so run it once with /bin/bash of macOS too.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
CLIENT="$ROOT/deploy/scripts/identity-migration-client.sh"
[ -x "$CLIENT" ] || { printf 'FAIL: client not found or not executable: %s\n' "$CLIENT" >&2; exit 1; }

TMP="$(mktemp -d)"
STATE="$TMP/state"
# Everything that the client could leave behind goes here.
LEFT="$TMP/left"
mkdir -p "$TMP/bin" "$STATE" "$LEFT"
SERVER_PID=''
stop() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap stop EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/out" "$TMP/err" "$STATE/requests" "$STATE/server.log"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; head -c 4000 "$file" >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

# Characters that a shell, JSON or a curl configuration could change.
MARK="fixture-$RANDOM$RANDOM"
SIGN_IN="  $MARK \"q\" \\n \$HOME \`id\` 'é' %41 # end "
SESSION="fixture.$RANDOM$RANDOM$RANDOM.session-_"
ADMIN='a0000000-0000-4000-8000-000000000001'

# Every program that the client starts goes through a shim that keeps its
# arguments and its environment, as a process list would show them.
for program in curl jq od tr sleep; do
  real="$(command -v "$program")"
  {
    printf '#!/bin/bash\n{ set +x; } 2>/dev/null\n'
    printf 'printf "%%s\\n" "%s $*" >>"%s"\n' "$program" "$STATE/processes"
    printf 'env >>"%s"\n' "$STATE/processes"
    # shellcheck disable=SC2016 # the shim asks for its own umask
    printf 'printf "umask %%s\\n" "$(umask)" >>"%s"\n' "$STATE/processes"
    # Waiting is recorded and not done.
    [ "$program" = sleep ] && printf 'exit 0\n' || printf 'exec "%s" "$@"\n' "$real"
  } >"$TMP/bin/$program"
  chmod +x "$TMP/bin/$program"
done

cat >"$TMP/server.py" <<'PY'
import http.server, json, os, sys, time

state, session, expected = sys.argv[1], sys.argv[2], sys.stdin.read()

def setting(name, default=""):
    try:
        with open(os.path.join(state, name)) as file:
            return file.read()
    except FileNotFoundError:
        return default

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, status, body, headers=()):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def handle_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        path = self.path
        signed_in = self.headers.get("Cookie") == "control_ui_admin_session=" + session
        with open(os.path.join(state, "requests"), "a") as file:
            file.write(json.dumps({
                "method": self.command, "path": path, "signedIn": signed_in,
                "key": self.headers.get("Idempotency-Key"),
                "type": self.headers.get("Content-Type"),
                "body": None if path.endswith("/login") else body,
            }) + "\n")
        if path.endswith("/admin/auth/login"):
            wrong = json.loads(body) != {"username": "fixture-admin", "password": expected}
            status = 401 if wrong else int(setting("login-status", "200"))
            cookie = setting("login-cookie", "control_ui_admin_session=" + session + "; Path=/; HttpOnly; Secure; SameSite=Lax")
            headers = [("Set-Cookie", "other=1; Path=/"), ("sEt-cOOkie", cookie)] if status == 200 else []
            if status == 307:
                headers = [("Location", "/elsewhere")]
            return self.answer(status, '{"me":{}}' if status == 200 else '{"error":"Unauthorized"}', headers)
        if path.endswith("/admin/auth/logout"):
            time.sleep(float(setting("logout-delay", "0")))
            return self.answer(int(setting("logout-status", "200")), '{"ok":true}')
        if not signed_in:
            return self.answer(401, '{"error":"Unauthorized"}')
        plan = json.loads(setting("answers", "[]"))
        if plan:
            step = plan.pop(0)
            with open(os.path.join(state, "answers"), "w") as file:
                json.dump(plan, file)
            if step == "drop":
                self.close_connection = True
                return
            if step == "wait":
                time.sleep(3)
                return
            return self.answer(step[0], step[1])
        self.answer(200, '{"status":"RECORDED"}')

    do_GET = do_POST = do_DELETE = handle_request

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(os.path.join(state, "port.tmp"), "w") as file:
    file.write(str(server.server_address[1]))
os.rename(os.path.join(state, "port.tmp"), os.path.join(state, "port"))
server.serve_forever()
PY

# Starts the client as a terminal does: with a process group of its own and the
# usual signals. A shell without job control starts it with INT ignored.
cat >"$TMP/drive.py" <<'PY'
import os, pty, select, signal, subprocess, sys, time

mode, state, secret_file, command = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
with open(secret_file) as file:
    secret = file.read()

def usual_signals():
    for one in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(one, signal.SIG_DFL)

def wait_for(path):
    for _ in range(200):
        with open(os.path.join(state, "requests")) as file:
            if path in file.read():
                return
        time.sleep(0.05)
    sys.exit("no request for " + path)

if mode == "terminal":
    child, terminal = pty.fork()
    if child == 0:
        usual_signals()
        os.execvp(command[0], command)
    shown, answered = b"", False
    # What somebody types after "type ", as the client asks for it.
    name = os.environ.get("TYPED", "")
    while select.select([terminal], [], [], 20)[0]:
        try:
            part = os.read(terminal, 4096)
        except OSError:
            break
        if not part:
            break
        shown += part
        if not answered and b"Password of " in shown:
            answered = True
            time.sleep(0.2)
            os.write(terminal, secret.encode() + b"\n")
        if name and b"To disconnect, type " in shown:
            time.sleep(0.2)
            os.write(terminal, name.encode() + b"\n")
            name = ""
    sys.stdout.buffer.write(shown)
    sys.exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))

running = subprocess.Popen(command, stdin=subprocess.PIPE, start_new_session=True, preexec_fn=usual_signals)
running.stdin.write(secret.encode() + b"\n" + os.environ.get("TYPED", "").encode() + b"\n")
running.stdin.close()
wait_for(os.environ.get("WAIT_FOR", "/identity-migration/"))
os.killpg(running.pid, getattr(signal, mode))
wait_for("/logout")
# Whoever is impatient does it again.
for one in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
    os.killpg(running.pid, one)
sys.exit(running.wait())
PY
printf '%s' "$SIGN_IN" >"$TMP/expected"
python3 "$TMP/server.py" "$STATE" "$SESSION" <"$TMP/expected" >"$STATE/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 100); do
  [ ! -e "$STATE/port" ] || break
  sleep 0.1
done
[ -e "$STATE/port" ] || fail 'the server did not start'
BASE="http://127.0.0.1:$(cat "$STATE/port")"

# Starts from an empty record and leaves the exit code in CODE.
run() {
  rm -f "$STATE/requests" "$STATE/processes"
  : >"$STATE/requests"
  : >"$STATE/processes"
  : >"$TMP/out"
  CODE=0
  case "${OUTPUT:-file}" in
    file) start "$@" >"$TMP/out" || CODE=$? ;;
    closed) CLOSED='>&-' start "$@" >"$TMP/out" || CODE=$? ;;
    # The same for a client that its first line starts, as the guide does it.
    closed-directly) DIRECTLY=yes CLOSED='>&-' start "$@" >"$TMP/out" || CODE=$? ;;
    # Nobody reads it, once with the signal that says so and once without.
    unread) { start "$@" || CODE=$?; printf '%s' "$CODE" >"$TMP/code"; } | true ;;
    ignored) { trap '' PIPE; start "$@" || CODE=$?; printf '%s' "$CODE" >"$TMP/code"; } | true ;;
    # What the server had got when the first of the answer arrived.
    watched) { start "$@" || CODE=$?; printf '%s' "$CODE" >"$TMP/code"; } |
      { dd bs=1 count=1 2>/dev/null >"$TMP/out"; cp "$STATE/requests" "$TMP/requests"; cat >>"$TMP/out"; } ;;
  esac
  [ ! -e "$TMP/code" ] || CODE="$(cat "$TMP/code")"
  rm -f "$TMP/code"
}
# CLOSED names a descriptor that the client does not get. A shell closes it after env,
# because the env of Ubuntu 26.04 opens /dev/null for one that is closed.
start() {
  local by=("$BASH" ${SHELL_FLAGS:+"$SHELL_FLAGS"})
  [ -z "${DIRECTLY:-}" ] || by=()
  [ -z "${CLOSED:-}" ] || by=("$BASH" -c "exec \"\$@\" $CLOSED" bash ${by[@]+"${by[@]}"})
  printf '%s\n' "${INPUT-$SIGN_IN}" |
    env PATH="$TMP/bin:$PATH" TMPDIR="$LEFT" HOME="$LEFT" ${ENVIRONMENT[@]+"${ENVIRONMENT[@]}"} \
      ${by[@]+"${by[@]}"} "$CLIENT" "$@" 2>"${ERRORS:-$TMP/err}"
}
client() { run --base-url "$BASE" --login fixture-admin "$@"; }
answers() { printf '%s' "$1" >"$STATE/answers"; }
sent() { jq -rs "$1" "$STATE/requests"; }

expect_code() { [ "$CODE" = "$1" ] || fail "$2: exit code $CODE instead of $1"; }
expect_error() { grep -qF -- "$1" "$TMP/err" || fail "$2: stderr does not say '$1'"; }
expect_sent() { [ "$(sent "$1")" = "$2" ] || fail "$3: $1 is $(sent "$1") instead of $2"; }
# Nobody but the server may have seen the password or the session.
expect_silent() {
  local secret
  for secret in "$MARK" "$SESSION"; do
    if grep -rqF -- "$secret" "$TMP/out" "$TMP/err" "$STATE/requests" "$STATE/processes" "$LEFT"; then
      fail "$1: the password or the session went somewhere else"
    fi
  done
  [ -z "$(find "$LEFT" -type f)" ] || fail "$1: a file was left behind: $(find "$LEFT" -type f)"
}
# One sign-in, and one sign-out with the session at the very end.
expect_session_ended() {
  expect_sent 'map(select(.path | endswith("/login"))) | length' 1 "$1"
  expect_sent '[last | .path, .signedIn] | join(" ")' '/api/v1/admin/auth/logout true' "$1"
}

ENVIRONMENT=()
ALL_PATHS='.[1:-1] | map(.method + " " + .path) | join(",")'
printf '{"legacyAdminId":"%s","reason":"fixture \\"reason\\" \\\\ é"}' "$ADMIN" >"$TMP/payload.json"

# ── Commands ────────────────────────────────────────────────────────────────

API='/api/v1/admin/identity-migration'
while IFS='|' read -r command method path payload; do
  arguments=("$command")
  [ "$payload" = none ] || arguments=(--payload "$TMP/payload.json" "$command")
  client "${arguments[@]}"
  expect_code 0 "$command"
  expect_sent "$ALL_PATHS" "$method $path" "$command"
  [ "$(jq -r .status "$TMP/out")" = RECORDED ] || fail "$command: the answer is not on stdout"
  [ ! -s "$TMP/err" ] || fail "$command: something is on stderr"
  expect_session_ended "$command"
  expect_silent "$command"
  if [ "$method" = POST ]; then
    expect_sent '.[1].key | test("^[0-9a-f]{32}$")' true "$command"
    expect_sent '.[1].type' application/json "$command"
  else
    expect_sent '.[1].key' null "$command"
  fi
  if [ "$payload" = payload ]; then
    [ "$(sent '.[1].body' | jq -cS .)" = "$(jq -cS . "$TMP/payload.json")" ] ||
      fail "$command: the payload was changed on the way"
  fi
done <<TABLE
classify|POST|$API/classify|none
plans|GET|$API/plans|none
registry-status|GET|$API/registry-status|none
attest|POST|$API/attest|payload
resolve|POST|$API/plans/$ADMIN/resolve|payload
TABLE
pass 'every command signs in, sends one request and signs out'

# As many administrators as the evidence may have. Each has two accounts here.
jq -cn '{registry: {transcript: {subjects: [range(1000) | {
    sub: "a0000000-0000-4000-8000-\(. + 100000000000)", accountsInOtherDeployments: 1,
    accounts: [range(2) | {binding: "bound", role: "member", grants: 1,
      tokens: [range(4) | {class: "voucher_exchange", readOnly: true, count: 1,
        lastExpiresAt: "2027-01-01T00:00:00.000Z"}],
      keys: {count: 1, withoutExpiry: 1, lastExpiresAt: "2027-01-01T00:00:00.000Z"}}]}]}}}' \
  >"$TMP/large.json"
[ "$(wc -c <"$TMP/large.json")" -gt 1000000 ] || fail 'the large payload is not large'
client --payload "$TMP/large.json" attest
expect_code 0 'a large payload'
sent '.[1].body' >"$TMP/large.sent"
printf '%s\n' "$(cat "$TMP/large.json")" | cmp -s - "$TMP/large.sent" || fail 'a large payload arrives changed'
expect_silent 'a large payload'
pass 'a payload about 1000 administrators arrives as it is'

printf '{"registry":{"transcript":{"accessReference":{"auditReference":"fixture\\u001b entry 42"}}}}' \
  >"$TMP/attest.json"
client --payload "$TMP/attest.json" attest
expect_code 0 'attest with evidence'
expect_error '{"auditReference":"fixture\u001b entry 42"}' 'attest with evidence'
pass 'attest shows the entry of the access log that it confirms'

"$BASH" "$CLIENT" --help >"$TMP/help"
[ "$(grep -c -- '-n <gfs-namespace>' "$TMP/help")" = 2 ] || fail 'the help does not ask for the namespace'
! grep -q -- '-n gfs ' "$TMP/help" || fail 'the help names the namespace of another installation'
pass 'the help asks for the namespace of the file system'

client classify
first="$(sent '.[1].key')"
# Some proxies refuse a POST without a body.
expect_sent '[.[1, 2].body] | unique | join(" ")' '{}' 'calls without a payload'
client classify
[ "$first" != "$(sent '.[1].key')" ] || fail 'two runs used the same idempotency key'
client --idempotency-key "$first" classify
expect_sent '.[1].key' "$first" 'a given key'
pass 'every run has its own idempotency key unless one is given'

answers '[[200,"{\"status\":\"READY_FOR_REVALIDATION\"}"]]'
client manifest
expect_code 0 'a manifest that is ready'
expect_sent "$ALL_PATHS" "GET $API/manifest" manifest
for status in BLOCKED SOMETHING_ELSE; do
  answers "[[200,\"{\\\"status\\\":\\\"$status\\\"}\"]]"
  client manifest
  expect_code 3 "a manifest that is $status"
  [ "$(jq -r .status "$TMP/out")" = "$status" ] || fail 'the manifest is not on stdout'
done
answers '[[200,"{\"status\":\"READY_FOR_REVALIDATION\",\"registry\":{\"facts\":{}}}"]]'
client manifest
expect_code 0 'a manifest with facts'
expect_error 'accounts in other deployments are only a number' 'a manifest with facts'
pass 'a manifest that is not ready is printed and ends with 3'

# ── The password and the session ────────────────────────────────────────────

SHELL_FLAGS=-x
client plans
expect_code 0 'with bash -x'
expect_silent 'with bash -x'
SHELL_FLAGS=
# Exported names that the script uses would hand their new values to every program.
names="$(grep -oE '^ *(local +)?[a-z_]+=' "$CLIENT" | sed -E 's/^ *(local +)?//' | sort -u)"
[ "$(printf '%s\n' "$names" | wc -l)" -gt 5 ] || fail 'the names in the client were not found'
while IFS= read -r name; do ENVIRONMENT+=("${name}exported"); done <<<"$names"
ENVIRONMENT+=(SHELLOPTS=xtrace:allexport "SSLKEYLOGFILE=$LEFT/keys")
client plans
expect_code 0 'with exported names'
expect_silent 'with exported names'
! grep -q '^SSLKEYLOGFILE=' "$STATE/processes" || fail 'curl may write the keys of the connection to a file'
ENVIRONMENT=()
[ "$(grep -c '^umask 0077$' "$STATE/processes")" -gt 2 ] || fail 'a file could be readable for others'
! grep '^umask ' "$STATE/processes" | grep -vqx 'umask 0077' || fail 'a program has another umask'
pass 'the client never prints or stores the password or session'

# A function stands for curl here, because it sees every variable of the client.
cat >"$TMP/watch.sh" <<'WATCH'
curl() { set >"$WATCHED.$(ls "$WATCHED".* 2>/dev/null | wc -l | tr -d ' ')"; command curl "$@"; }
WATCH
ENVIRONMENT=("BASH_ENV=$TMP/watch.sh" "WATCHED=$TMP/variables")
client plans
ENVIRONMENT=()
expect_code 0 'with a look at the variables'
grep -qF -- "$MARK" "$TMP/variables.0" || fail 'the look at the variables sees nothing'
for number in 1 2; do
  [ -s "$TMP/variables.$number" ] || fail "request $number was not seen"
  ! grep -qF -- "$MARK" "$TMP/variables.$number" || fail 'the password is kept after the sign-in'
done
pass 'the password is forgotten after the sign-in'

drive() { # <signal or terminal> [command]
  rm -f "$STATE/requests"
  : >"$STATE/requests"
  CODE=0
  env PATH="$TMP/bin:$PATH" TMPDIR="$LEFT" HOME="$LEFT" python3 "$TMP/drive.py" "$1" "$STATE" "$TMP/expected" \
    "$BASH" "$CLIENT" --base-url "$BASE" --login fixture-admin "${2:-plans}" >"$TMP/out" 2>"$TMP/err" || CODE=$?
}
printf 1 >"$STATE/logout-delay"
while read -r signal code; do
  answers '["wait"]'
  drive "$signal"
  expect_code "$code" "a run that gets $signal"
  expect_session_ended "a run that gets $signal"
  expect_silent "a run that gets $signal"
  [ ! -s "$TMP/err" ] || fail "a run that gets $signal: the sign-out was stopped as well"
  answers '["wait"]'
  drive "$signal" classify
  expect_code "$code" "a write that gets $signal"
  expect_session_ended "a write that gets $signal"
  expect_error "--idempotency-key $(sent '.[1].key')" "a write that gets $signal"
done <<'TABLE'
SIGHUP 129
SIGINT 130
SIGTERM 143
TABLE
rm -f "$STATE/answers" "$STATE/logout-delay"
pass 'a run that is stopped signs out as well, and names the key of a write'

drive terminal
expect_code 0 'on a terminal'
grep -qF 'Password of fixture-admin: ' "$TMP/out" || fail 'on a terminal: nobody is asked for the password'
grep -qF RECORDED "$TMP/out" || fail 'on a terminal: there is no answer'
expect_silent 'on a terminal'
pass 'on a terminal it asks for the password and does not show it'

printf 500 >"$STATE/logout-status"
client plans
expect_code 0 'a failed sign-out'
expect_error 'could not be ended' 'a failed sign-out'
rm "$STATE/logout-status"
pass 'a failed sign-out is said and changes no result'

INPUT='wrong' client plans
expect_code 1 'a wrong password'
expect_error 'refused: sign_in_refused (HTTP 401)' 'a wrong password'
expect_sent length 1 'a wrong password'
INPUT='wrong' client --idempotency-key fixture-key classify
expect_code 1 'a wrong password when a call is repeated'
expect_error 'refused: sign_in_refused (HTTP 401)' 'a wrong password when a call is repeated'
expect_error 'The earlier call with this key can have been recorded' 'a wrong password when a call is repeated'
INPUT='wrong' client classify
! grep -q 'earlier call' "$TMP/err" || fail 'a first call names an earlier one'
INPUT='' client plans
expect_code 2 'no password'
expect_sent length 0 'no password'
while read -r status code; do
  printf '%s' "$status" >"$STATE/login-status"
  client plans
  expect_code 1 "sign-in with $status"
  expect_error "refused: $code (HTTP $status)" "sign-in with $status"
  # A second attempt could lock the account, and a redirect could lead anywhere.
  expect_sent length 1 "sign-in with $status"
  expect_silent "sign-in with $status"
done <<'TABLE'
400 sign_in_refused
423 account_locked
429 too_many_requests
307 unexpected_answer
503 sign_in_failed
TABLE
rm "$STATE/login-status"
for cookie in 'other=1' 'control_ui_admin_session=' 'control_ui_admin_session=a"b; Path=/' \
  'control_ui_admin_session=a\nurl; Path=/'; do
  printf '%s' "$cookie" >"$STATE/login-cookie"
  client plans
  expect_code 1 "the cookie $cookie"
  expect_error 'refused: no_session' "the cookie $cookie"
  expect_sent length 1 "the cookie $cookie"
done
rm "$STATE/login-cookie"
pass 'a refused sign-in is tried once'

# Whatever follows the first line is not part of the password.
INPUT="$SIGN_IN"$'\nanother line'
client plans
unset INPUT
expect_code 0 'more than one line'
expect_silent 'more than one line'
pass 'the password is the first line of the input'

# ── What it needs ───────────────────────────────────────────────────────────

for missing in curl jq; do
  mkdir "$TMP/without-$missing"
  for program in curl jq od tr sleep; do
    [ "$program" = "$missing" ] || ln -s "$TMP/bin/$program" "$TMP/without-$missing/$program"
  done
  ENVIRONMENT=("PATH=$TMP/without-$missing")
  client plans
  ENVIRONMENT=()
  expect_code 2 "without $missing"
  expect_error "$missing is needed and was not found." "without $missing"
  expect_sent length 0 "without $missing"
done
pass 'a missing program is named before the sign-in'

# ── Where it connects to ────────────────────────────────────────────────────

port="${BASE##*:}"
for url in "http://control.example.test" "http://localhost.example.test" "http://127.0.0.1.example.test" \
  "http://127.0.0.1@example.test" "http://10.0.0.1:$port" "http://127.0.0.2:$port" "HTTP://example.test" \
  "ftp://example.test" "file:///etc/hosts" "example.test" "" "https://" "https://user:x@example.test" \
  "https://example.test/?a=1" "https://example.test/#a" "https://example.test/ x" \
  "https://example.test/{a,b}" $'https://example.test\nhttp://example.test' "-K/etc/hosts"; do
  run --base-url "$url" --login fixture-admin plans
  expect_code 2 "the address '$url'"
  [ ! -s "$STATE/processes" ] || fail "the address '$url': a program was started"
done
pass 'plain http is refused except for the loopback address'

client plans
[ "$(grep -c '^curl ' "$STATE/processes")" = 3 ] || fail 'three requests were expected'
for option in '--globoff' '--connect-timeout 10' '--max-time 120' "--proto =http --noproxy *"; do
  [ "$(grep '^curl ' "$STATE/processes" | grep -cF -- "$option")" = 3 ] || fail "not every request has $option"
done
# curl takes the last one. Nobody can stop the sign-out, so it may not last long.
[ "$(grep '^curl ' "$STATE/processes" | grep -oE -- '--max-time [0-9]+' | tr '\n' ' ')" = \
  '--max-time 120 --max-time 120 --max-time 120 --max-time 15 ' ] || fail 'the sign-out has no limit of its own'
pass 'every request has its limits and one protocol'

for url in "http://localhost:$port" "$BASE/" "$BASE/control-api" "$BASE/control-api/"; do
  run --base-url "$url" --login fixture-admin plans
  expect_code 0 "the address '$url'"
done
expect_sent "$ALL_PATHS" "GET /control-api$API/plans" 'an address with a path'
# A proxy in the environment would get the password that was meant for the loopback address.
ENVIRONMENT=("http_proxy=http://127.0.0.1:1" "ALL_PROXY=http://127.0.0.1:1")
client plans
expect_code 0 'with a proxy in the environment'
ENVIRONMENT=()
# The server speaks no TLS. The client must not fall back to what it does speak.
run --base-url "https://127.0.0.1:$port" --login fixture-admin plans
expect_code 1 'a server without TLS'
expect_error 'refused: no_connection' 'a server without TLS'
expect_sent length 0 'a server without TLS'
run --base-url "https://127.0.0.1:$port" --login fixture-admin --idempotency-key fixture-key classify
expect_code 1 'a repeated call without a connection'
expect_error 'The earlier call with this key can have been recorded' 'a repeated call without a connection'
grep '^curl ' "$STATE/processes" | grep -qF -- '--proto =https' || fail 'a server without TLS: another protocol is allowed'
printf 'insecure\nverbose\n' >"$LEFT/.curlrc"
client plans
rm "$LEFT/.curlrc"
expect_code 0 'with a configuration of curl'
expect_silent 'with a configuration of curl'
[ ! -s "$TMP/err" ] || fail 'the configuration of curl was read'
pass 'it connects to the given address only'

# ── Refusals and lost answers ───────────────────────────────────────────────

for command in classify plans manifest; do
  answers '[[409,"{\"error\":\"observation_stale\"}"]]'
  client "$command"
  expect_code 1 "a refused $command"
  expect_error 'refused: observation_stale (HTTP 409)' "a refused $command"
  [ ! -s "$TMP/out" ] || fail "a refused $command: something is on stdout"
  expect_sent length 3 "a refused $command"
  expect_session_ended "a refused $command"
done
answers '[[400,"{\"error\":\"invalid_attestation\",\"field\":\"restoreCheck\"}"]]'
client --payload "$TMP/payload.json" attest
expect_code 1 'a refused field'
expect_error 'restoreCheck' 'a refused field'
answers '[[409,"{\"error\":\"registry_evidence_unverified\",\"cause\":\"stale\"}"]]'
client --payload "$TMP/payload.json" attest
expect_code 1 'a refused piece of evidence'
expect_error 'cause: stale' 'a refused piece of evidence'
for command in classify plans; do
  answers "[[500,\"{\\\"error\\\":\\\"stored_plan_unreadable\\\",\\\"legacyAdminId\\\":\\\"$ADMIN\\\"}\"]]"
  client "$command"
  expect_code 1 "$command with a plan that cannot be read"
  expect_error 'refused: stored_plan_unreadable (HTTP 500)' "$command with a plan that cannot be read"
  expect_error "legacyAdminId: $ADMIN" "$command with a plan that cannot be read"
  # It stays like this until somebody has looked at the plan.
  expect_sent length 3 "$command with a plan that cannot be read"
done
while IFS='|' read -r answer code; do
  answers "[$answer]"
  client plans
  expect_code 1 "the answer $answer"
  expect_error "refused: $code" "the answer $answer"
  [ ! -s "$TMP/out" ] || fail "the answer $answer: something is on stdout"
done <<'TABLE'
[401,"{\"error\":\"Unauthorized\"}"]|sign_in_refused (HTTP 401)
[404,"<html>Not here</html>"]|unexpected_answer (HTTP 404)
[403,"{\"error\":\"\\u001b[31m\"}"]|unexpected_answer (HTTP 403)
[302,""]|unexpected_answer (HTTP 302)
[200,"<html>Sign in</html>"]|unexpected_answer (HTTP 200)
[200,""]|unexpected_answer (HTTP 200)
[200,"[]"]|unexpected_answer (HTTP 200)
[200,"{\"a\":1}{\"a\":2}"]|unexpected_answer (HTTP 200)
TABLE
pass 'a refusal prints its code and ends with 1'

for answer in '[200,"<html>Sign in</html>"]' '[200,""]' '[302,""]' '[404,"{}"]' '[200,"{}"]' \
  '[200,"{\"status\":\"OK\"}"]' '[200,"{\"status\":[\"RECORDED\"]}"]'; do
  answers "[$answer]"
  client classify
  expect_code 4 "a write with the answer $answer"
  expect_error 'unknown: unexpected_answer (HTTP ' "a write with the answer $answer"
  expect_error "--idempotency-key $(sent '.[1].key')" "a write with the answer $answer"
done
pass 'a write whose answer is not from Control API is not called refused'

lost='[503,"{\"error\":\"identity_migration_busy\"}"],[500,"{}"],"drop"'
answers "[$lost,[200,\"{\\\"status\\\":\\\"RECORDED\\\",\\\"replayed\\\":true}\"]]"
client --payload "$TMP/payload.json" attest
expect_code 0 'three lost answers'
expect_sent '.[1:-1] | length' 4 'three lost answers'
expect_sent '.[1:-1] | map(.key + .body) | unique | length' 1 'three lost answers'
expect_session_ended 'three lost answers'
answers "[$lost,\"drop\",[200,\"{}\"]]"
client --payload "$TMP/payload.json" attest
expect_code 4 'four lost answers'
expect_sent '.[1:-1] | length' 4 'four lost answers'
expect_error 'unknown: no_answer' 'four lost answers'
expect_error "--idempotency-key $(sent '.[1].key')" 'four lost answers'
expect_silent 'four lost answers'
answers "[$lost,[503,\"{\\\"error\\\":\\\"identity_migration_busy\\\"}\"]]"
client classify
expect_code 4 'a service that stays busy'
expect_error 'unknown: identity_migration_busy (HTTP 503)' 'a service that stays busy'
mkfifo "$TMP/nobody"
answers "[$lost,\"drop\"]"
true <"$TMP/nobody" &
ERRORS="$TMP/nobody" client classify
expect_code 4 'a lost answer when nobody reads stderr'
expect_session_ended 'a lost answer when nobody reads stderr'
answers "[$lost,\"drop\"]"
client plans
expect_code 1 'a read without an answer'
expect_error 'refused: no_answer' 'a read without an answer'
! grep -qF idempotency "$TMP/err" || fail 'a read without an answer names a key'
# What a terminal could take for a command is left out, whoever it comes from.
answers "$(jq -cn --arg hidden $'a\e[31mb' --arg long "$(printf 'x%.0s' $(seq 81))" '
  [{field: $hidden, legacyAdminId: "a b", cause: "stale"},
   {field: "registry.transcript", legacyAdminId: $long, cause: "a\nb"}]
  | map([409, ({error: "registry_evidence_unverified"} + . | tojson)])')"
client --payload "$TMP/payload.json" attest
expect_error 'cause: stale' 'a detail with other characters'
! grep -qE '^(field|legacyAdminId):' "$TMP/err" || fail 'a detail with other characters is printed'
[ -z "$(LC_ALL=C tr -d '\n -~' <"$TMP/err")" ] || fail 'stderr has a character that does not show'
client --payload "$TMP/payload.json" attest
expect_error 'field: registry.transcript' 'a detail that is too long'
! grep -qE '^(legacyAdminId|cause):' "$TMP/err" || fail 'a detail that is too long is printed'
pass 'only details without other characters are printed'

too_many='[429,"{\"error\":\"Too Many Requests\",\"code\":\"rate_limited\",\"retryAfterSeconds\":37}"]'
for command in plans manifest classify; do
  answers "[$too_many]"
  client "$command"
  expect_code 1 "too many calls of $command"
  expect_error 'refused: too_many_requests (HTTP 429)' "too many calls of $command"
  expect_error 'Try again in 37 seconds.' "too many calls of $command"
  # Asking again at once would only count as well.
  expect_sent length 3 "too many calls of $command"
done
for seconds in '"37"' -1 0 1.5 1e9 '"\u001b[31m"' null; do
  answers "$(jq -cn --argjson seconds "$seconds" '[[429, ({retryAfterSeconds: $seconds} | tojson)]]')"
  client plans
  expect_code 1 "a wait of $seconds seconds"
  expect_error 'Try again in a minute.' "a wait of $seconds seconds"
done
pass 'too many calls are named, with the time to wait'

# The one whose answer was lost can still have been recorded, or be recorded yet.
while IFS='|' read -r answer code; do
  answers "[\"drop\",$answer]"
  client classify
  expect_code 4 "a refusal after a lost answer: $answer"
  expect_error "unknown: $code" "a refusal after a lost answer: $answer"
  expect_error "--idempotency-key $(sent '.[1].key')" "a refusal after a lost answer: $answer"
  answers "[\"drop\",$answer]"
  client plans
  expect_code 1 "a read that is refused after a lost answer: $answer"
  expect_error "refused: $code" "a read that is refused after a lost answer: $answer"
done <<'TABLE'
[401,"{\"error\":\"Unauthorized\"}"]|sign_in_refused (HTTP 401)
[429,"{\"error\":\"Too Many Requests\"}"]|too_many_requests (HTTP 429)
[409,"{\"error\":\"observation_stale\"}"]|observation_stale (HTTP 409)
[500,"{\"error\":\"stored_plan_unreadable\"}"]|stored_plan_unreadable (HTTP 500)
TABLE
rm -f "$STATE/answers"
pass 'a lost answer is asked for again with the same key, and then said to be unknown'

# ── Disconnect from the Registry ────────────────────────────────────────────

CONNECT=/api/v1/admin/registry/connect
at_registry() { jq -cn --arg text "$1" '[200, $text]'; }
connected="$(at_registry '{"state":"connected","deploymentId":"d","org":"fixture-org","authEnabled":true}')"
no_connection="$(at_registry '{"state":"disconnected","authEnabled":false}')"
disconnect() { # <what is typed> <answers>
  answers "[$2]"
  # Not in front of the call: there it would go to the environment of every program.
  INPUT="$SIGN_IN"$'\n'"$1"
  client registry-disconnect
  unset INPUT
  expect_silent 'a disconnect'
  expect_session_ended 'a disconnect'
}
said() { [ "$(jq -r .status "$TMP/out")" = "$1" ] || fail "$2: the answer is not $1"; }
nothing_changed() { # <what>
  expect_code 1 "$1"
  expect_error 'Nothing was changed.' "$1"
  [ ! -s "$TMP/out" ] || fail "$1: something is on stdout"
}

disconnect fixture-org "$connected,[204,\"\"],$no_connection"
expect_code 0 'a disconnect'
expect_sent "$ALL_PATHS" "GET $CONNECT,DELETE $CONNECT,GET $CONNECT" 'a disconnect'
expect_sent '[.[1:-1][].key] | unique | map(tostring) | join(" ")' null 'a disconnect'
expect_error 'as the organization "fixture-org"' 'a disconnect'
expect_error 'The name of the organization stays taken' 'a disconnect'
expect_error 'Nobody can reach the earlier organization from here any more' 'a disconnect'
said DISCONNECTED 'a disconnect'
[ "$(jq -r .organization "$TMP/out")" = fixture-org ] || fail 'a disconnect: the answer does not name the organization'
# One that is not finished has to end as well, and its name is the one that was asked for.
disconnect wanted-org "$(at_registry '{"state":"connecting","requestedOrgName":"wanted-org"}'),[204,\"\"],$no_connection"
expect_code 0 'a connection that is not finished'
expect_error 'The connection is not finished: connecting.' 'a connection that is not finished'
answers "[$connected,[204,\"\"],$no_connection]"
TYPED=fixture-org drive terminal registry-disconnect
expect_code 0 'a disconnect on a terminal'
grep -qF '"status": "DISCONNECTED"' "$TMP/out" || fail 'a disconnect on a terminal: there is no answer'
pass 'a disconnect says what is lost, asks for the name and looks afterwards'

for typed in '' fixture-or 'fixture-org ' yes; do
  disconnect "$typed" "$connected"
  nothing_changed "the name '$typed'"
  expect_error 'refused: not_confirmed' "the name '$typed'"
  expect_sent "$ALL_PATHS" "GET $CONNECT" "the name '$typed'"
done
disconnect '' "$no_connection"
expect_code 0 'no connection'
said NOT_CONNECTED 'no connection'
expect_error 'has no connection to the Registry. Nothing was changed.' 'no connection'
expect_sent "$ALL_PATHS" "GET $CONNECT" 'no connection'
disconnect fixture-org '[409,"{\"error\":\"not_self_hosted\"}"]'
nothing_changed 'a connection from the configuration'
expect_error 'comes from the configuration: CONTROL_API_REGISTRY_VOUCHER_PRIVATE_KEY' 'a connection from the configuration'
expect_error 'refused: not_self_hosted (HTTP 409)' 'a connection from the configuration'
expect_sent "$ALL_PATHS" "GET $CONNECT" 'a connection from the configuration'
disconnect fixture-org '[409,"{\"error\":\"registry_url_not_configured\"}"]'
nothing_changed 'no address of the Registry'
expect_error 'Set CLERUM_REGISTRY_URL' 'no address of the Registry'
disconnect fixture-org '[409,"{\"error\":\"registry_signing_material_unavailable\"}"]'
nothing_changed 'a key that nobody can read'
expect_error 'Start over. That deletes it for good' 'a key that nobody can read'
for answer in '"drop"' '[500,"{}"]' '[200,"{}"]' '[200,"<html>"]' "$(at_registry '{"state":"something"}')" \
  "$(at_registry '{"state":"connected","org":"a\u001b[31m"}')"; do
  disconnect fixture-org "$answer"
  nothing_changed "the first answer $answer"
  ! grep -q not_confirmed "$TMP/err" || fail "the first answer $answer: the name is asked for all the same"
  expect_sent "$ALL_PATHS" "GET $CONNECT" "the first answer $answer"
done
disconnect fixture-org "$connected,[401,\"{\\\"error\\\":\\\"unauthorized\\\"}\"]"
nothing_changed 'a disconnect that is refused'
expect_error 'refused: unauthorized (HTTP 401)' 'a disconnect that is refused'
pass 'without the name, a connection or a clear answer nothing is disconnected'

# Another pod of Control API can remember the connection for some seconds.
disconnect fixture-org "$connected,[204,\"\"],$connected,$connected,$no_connection"
expect_code 0 'a pod that remembers the connection'
said DISCONNECTED 'a pod that remembers the connection'
for answer in '"drop"' '[502,""]' '[404,"<html>"]' '[200,"{}"]'; do
  # The look afterwards says it, whatever became of the answer.
  disconnect fixture-org "$connected,$answer,$no_connection"
  expect_code 0 "disconnected after $answer"
  said DISCONNECTED "disconnected after $answer"
done
for look in "$connected" '"drop"' '[500,"{}"]' '[200,"<html>"]'; do
  for answer in '[204,""]' '"drop"'; do
    disconnect fixture-org "$connected,$answer,$look,$look,$look,$look"
    expect_code 4 "looks that say $look"
    [ ! -s "$TMP/out" ] || fail "looks that say $look: something is on stdout"
    expect_error 'unknown: ' "looks that say $look"
    expect_error 'Nobody knows whether the connection has ended.' "looks that say $look"
    expect_error 'Run the same command again.' "looks that say $look"
    ! grep -qE 'idempotency|is disconnected from' "$TMP/err" || fail "looks that say $look: stderr says something else"
    expect_sent '[.[] | select(.method == "DELETE")] | length' 1 "looks that say $look"
  done
done
[ "$(grep '^sleep ' "$STATE/processes" | cut -d' ' -f2 | jq -s add)" -gt 15 ] || fail 'the looks end before every pod has forgotten the connection'
printf 1 >"$STATE/logout-delay"
answers "[$connected,\"wait\"]"
TYPED=fixture-org WAIT_FOR='"DELETE"' drive SIGINT registry-disconnect
expect_code 130 'a disconnect that is stopped'
expect_error 'Nobody knows whether the connection has ended.' 'a disconnect that is stopped'
expect_session_ended 'a disconnect that is stopped'
rm -f "$STATE/answers" "$STATE/logout-delay"
pass 'a disconnect counts only when a look says so'

for output in closed closed-directly unread ignored; do
  OUTPUT="$output" disconnect fixture-org "$connected,[204,\"\"],$no_connection"
  expect_code 4 "a disconnect that is $output"
  expect_error 'This installation is disconnected from the Registry.' "a disconnect that is $output"
  expect_error 'The answer could not be printed.' "a disconnect that is $output"
  expect_error 'Run the same command again.' "a disconnect that is $output"
  ! grep -q '[{}]' "$TMP/err" || fail "a disconnect that is $output: some of the answer is on stderr"
done
# What is lost was not shown, so nobody can have agreed to it.
CLOSED='2>&-' disconnect fixture-org "$connected,[204,\"\"],$no_connection"
expect_code 1 'a disconnect with a closed stderr'
expect_sent "$ALL_PATHS" "GET $CONNECT" 'a disconnect with a closed stderr'
[ ! -s "$TMP/out" ] || fail 'a disconnect with a closed stderr: something is on stdout'
rm -f "$STATE/answers"
pass 'a disconnect that nobody sees is no success, and without the question there is none'

# ── An answer that cannot be printed ────────────────────────────────────────

OUTPUT=watched client plans
expect_code 0 'an answer that is read'
[ "$(jq -r .status "$TMP/out")" = RECORDED ] || fail 'an answer that is read: it is not complete'
[ "$(jq -rs 'last.path' "$TMP/requests")" = /api/v1/admin/auth/logout ] ||
  fail 'the answer was printed before the session had ended'
# Large enough to fill a pipe, and with lines that curl would take for its own.
lines="$(jq -cn '{status: "RECORDED", lines: [range(9000) | "url = /elsewhere"]} | tojson')"
for output in closed closed-directly unread ignored; do
  answers "[[200,$lines]]"
  OUTPUT="$output" client classify
  expect_code 4 "a recorded answer that is $output"
  expect_error 'This was recorded, but' "a recorded answer that is $output"
  expect_error "--idempotency-key $(sent '.[1].key')" "a recorded answer that is $output"
  ! grep -qE '[{}]|elsewhere' "$TMP/err" || fail "a recorded answer that is $output: some of it is on stderr"
  expect_session_ended "a recorded answer that is $output"
  expect_sent length 3 "a recorded answer that is $output"
  answers "[[200,$lines]]"
  OUTPUT="$output" client plans
  expect_code 1 "a list that is $output"
  expect_session_ended "a list that is $output"
done
rm -f "$STATE/answers"
pass 'the session ends before the answer is printed, and a write that was not shown names its key'

# What was meant for a closed stderr must not get into the JSON.
answers '[[200,"{\"status\":\"BLOCKED\",\"registry\":{\"facts\":{}}}"]]'
CLOSED='2>&-' client manifest
expect_code 3 'a manifest with a closed stderr'
[ "$(jq -rs 'map(.status) | join(" ")' "$TMP/out")" = BLOCKED ] || fail 'a manifest with a closed stderr: more than the answer is on stdout'
answers '[[409,"{\"error\":\"observation_stale\"}"]]'
CLOSED='2>&-' client classify
expect_code 1 'a refusal with a closed stderr'
[ ! -s "$TMP/out" ] || fail 'a refusal with a closed stderr: something is on stdout'
expect_session_ended 'a refusal with a closed stderr'
# Nobody can confirm an entry of the access log that was not shown.
CLOSED='2>&-' client --payload "$TMP/attest.json" attest
expect_code 1 'attest with a closed stderr'
expect_sent length 0 'attest with a closed stderr'
rm -f "$STATE/answers"
pass 'with a closed stderr nothing but the answer is on stdout'

# ── Usage ───────────────────────────────────────────────────────────────────

printf '[]' >"$TMP/list.json"
printf '{"a":1}{"a":2}' >"$TMP/two.json"
printf '{"legacyAdminId":"../../auth/logout"}' >"$TMP/path.json"
printf '{"a":' >"$TMP/broken.json"
: >"$TMP/empty.json"
usage() {
  run "$@"
  expect_code 2 "usage: $*"
  expect_sent length 0 "usage: $*"
}
L=(--base-url "$BASE" --login fixture-admin)
usage
usage plans
usage --base-url "$BASE" plans
usage --login fixture-admin plans
usage "${L[@]}"
usage "${L[@]}" unknown
usage "${L[@]}" plans manifest
usage "${L[@]}" --password x plans
usage "${L[@]}" plans --payload
usage "${L[@]}" attest
usage "${L[@]}" resolve
usage "${L[@]}" --payload "$TMP/payload.json" classify
usage "${L[@]}" --payload "$TMP/missing.json" attest
for file in list two path broken empty; do usage "${L[@]}" --payload "$TMP/$file.json" resolve; done
usage "${L[@]}" --idempotency-key 'a b' classify
usage "${L[@]}" --idempotency-key '' classify
usage "${L[@]}" --idempotency-key abc plans
usage "${L[@]}" --idempotency-key abc registry-disconnect
usage "${L[@]}" --payload "$TMP/payload.json" registry-disconnect
client plans --payload "$TMP/payload.json"
expect_code 2 'a payload for a command that takes none'
CLOSED='2>&-' usage "${L[@]}" unknown
CLOSED='<&-' usage "${L[@]}" plans
expect_error 'The password is missing.' 'a closed standard input'
pass 'a wrong call ends with 2 before anything is sent'

run --help
expect_code 0 help
! grep 'kubectl ' "$TMP/out" | grep -qv -- 'kubectl --context <kube-context> ' ||
  fail 'the help has a command for whatever cluster is set'
for text in 'kubectl --context' gfs_identity_schema_prepared 'is not 0' --idempotency-key 'first line' 'Control UI'; do
  grep -qF -- "$text" "$TMP/out" || fail "the help does not say '$text'"
done
pass 'the help says how to read the state of the file system pods'
