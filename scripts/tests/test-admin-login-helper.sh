#!/usr/bin/env bash
# scripts/lib/admin-login.sh against a server that records what it gets.
# scripts/tests/admin-login-helper.test.mjs has the same cases for the TypeScript
# helper. Hermetic: the server listens on a free port of this computer.
# Runs in the bash that starts it, so run it once with /bin/bash of macOS too.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(cd -- "$(mktemp -d)" && pwd -P)"
SERVER_PID='' FINISHED=''
stop() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf -- "${TMP:?}"
  # The bash of macOS ends with 0 here after an unset variable stopped the test.
  [ -n "$FINISHED" ] || exit 1
}
trap stop EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  for file in "$TMP/err" "$TMP/requests" "$TMP/server.log"; do
    [ ! -s "$file" ] || { printf -- '--- %s ---\n' "${file##*/}" >&2; tail -c 3000 "$file" >&2; }
  done
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

mkdir -p "$TMP/bin" "$TMP/left"
# Every program that the helper starts goes through a shim that keeps its
# arguments and its environment, as a process list would show them.
for program in curl jq node; do
  real="$(command -v "$program")"
  {
    printf '#!/bin/bash\n'
    printf 'printf "%%s\\n" "%s $*" >>"%s"\n' "$program" "$TMP/processes"
    printf 'env >>"%s"\n' "$TMP/processes"
    printf 'exec "%s" "$@"\n' "$real"
  } >"$TMP/bin/$program"
done
# Runs the program of the helper here instead of in a pod.
cat >"$TMP/bin/kubectl" <<'STUB'
#!/bin/bash
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
STUB
# A wait takes no time here. It is recorded, and after it the server answers as the next
# line of `later` says.
cat >"$TMP/bin/sleep" <<STUB
#!/bin/bash
printf '%s\n' "\$1" >>"$TMP/waits"
[ -s "$TMP/later" ] || exit 0
head -n 1 "$TMP/later" | tr -d '\n' >"$TMP/plan"
sed 1d "$TMP/later" >"$TMP/later.new"
mv "$TMP/later.new" "$TMP/later"
STUB
chmod +x "$TMP"/bin/*

node "$ROOT/scripts/tests/lib/admin-login-server.mjs" "$TMP" 2>"$TMP/server.log" &
SERVER_PID=$!
for _ in $(seq 1 100); do
  [ ! -s "$TMP/port" ] || break
  sleep 0.1
done
[ -s "$TMP/port" ] || fail 'the server did not start'
BASE="http://localhost:$(cat "$TMP/port")"

export PATH="$TMP/bin:$PATH" TMPDIR="$TMP/left"
# shellcheck source=scripts/lib/admin-login.sh
source "$ROOT/scripts/lib/admin-login.sh"

SESSION='fixture-header.fixture-claims.fixture-signature_-'
MARK="fixture-$RANDOM$RANDOM"
# What a shell, JSON or a curl configuration could change. Not exported.
password="$(printf ' %s "q" %s \\n \\ $HOME `id` %%41 é end ' "$MARK" "'q'")"
user=fixture-admin email=admin@example.test person='Fixture "Admin"' nothing=''
CAPABILITIES='GET /api/v1/admin/auth/capabilities'
LOGIN='POST /api/v1/admin/auth/login'
SETUP='POST /api/v1/admin/auth/setup'

plan() { printf '%s' "$*" >"$TMP/plan"; : >"$TMP/requests"; : >"$TMP/waits"; : >"$TMP/later"; }
later() { printf '%s\n' "$@" >"$TMP/later"; } # <plan after the first wait> <after the second...>
waited() { # <what> <seconds of every wait>
  [ "$(tr '\n' ' ' <"$TMP/waits")" = "${2:+$2 }" ] || fail "$1: it waited '$(tr '\n' ' ' <"$TMP/waits")'"
}
requests() { jq -r '"\(.method) \(.url)"' "$TMP/requests"; }
expect_requests() { # <what> <request...>
  local what="$1"
  shift
  [ "$(requests)" = "$(printf '%s\n' "$@")" ] || fail "$what: other requests than expected"
}
sent_is() { # <what> <jq expression of the body, with $password>
  tail -n 1 "$TMP/requests" | jq -e --rawfile password "$TMP/expected" \
    ".body | fromjson == $2" >/dev/null || fail "$1: another body than expected"
}
printf '%s' "$password" >"$TMP/expected"
refused() { # <what> <pattern of the message> <command...>
  local what="$1" pattern="$2"
  shift 2
  # Not in a subshell: a caller reads the results after a failure too.
  if "$@" 2>"$TMP/err"; then fail "$what: it went on"; fi
  # shellcheck disable=SC2254 # a pattern
  case "$ADMIN_LOGIN_PROBLEM" in
    $pattern) ;;
    *) fail "$what: the message is: $ADMIN_LOGIN_PROBLEM" ;;
  esac
  [ -z "$ADMIN_LOGIN_SESSION" ] || fail "$what: there is a session"
  # The callers decide by the status whether the password was refused.
  [ "$ADMIN_LOGIN_STATUS" = "${STATUS:-}" ] || fail "$what: the status is '$ADMIN_LOGIN_STATUS'"
  case "$ADMIN_LOGIN_PROBLEM$(cat "$TMP/err")" in *"$MARK"*) fail "$what: the password is in the output" ;; esac
}

refused 'without a way to send' 'admin_login_use_curl or *' admin_login user email password

for way in curl exec; do
  if [ "$way" = curl ]; then
    admin_login_use_curl "$BASE/"
  else
    admin_login_use_exec "$BASE" kubectl exec -i deploy/control-api --
  fi

  plan legacy
  admin_login user email password || fail "$way: $ADMIN_LOGIN_PROBLEM"
  expect_requests "$way, old accounts" "$CAPABILITIES" "$LOGIN"
  sent_is "$way, old accounts" '{username: "fixture-admin", password: $password}'
  [ "$ADMIN_LOGIN_MODE $ADMIN_LOGIN_SETUP $ADMIN_LOGIN_SESSION" = "legacy done $SESSION" ] || fail "$way: other results"
  [ "$(printf '%s' "$ADMIN_LOGIN_BODY" | jq -r .me.username)" = fixture-admin ] || fail "$way: another body"

  plan canonical
  admin_login user email password || fail "$way: $ADMIN_LOGIN_PROBLEM"
  expect_requests "$way, unified accounts" "$CAPABILITIES" "$LOGIN"
  sent_is "$way, unified accounts" '{email: "admin@example.test", password: $password}'
  [ "$ADMIN_LOGIN_MODE $ADMIN_LOGIN_SESSION" = "canonical $SESSION" ] || fail "$way: other results"
  pass "$way: sends a username in legacy mode, and an email address in canonical mode"

  plan missing
  admin_login user email password || fail "$way: $ADMIN_LOGIN_PROBLEM"
  sent_is "$way, older release" '{username: "fixture-admin", password: $password}'
  [ "$ADMIN_LOGIN_MODE,$ADMIN_LOGIN_SETUP" = legacy, ] || fail "$way: other results for an older release"
  pass "$way: takes a 404 for a release with the old accounts"

  while read -r mode pattern; do
    for attempt in 'admin_login user email password' 'admin_setup user email person password'; do
      plan "$mode"
      # shellcheck disable=SC2086 # a command with its arguments
      refused "$way, $mode" "$pattern" $attempt
      expect_requests "$way, $mode" "$CAPABILITIES"
    done
  done <<'CASES'
unavailable *sign-in of this installation is unavailable*
unknown *a kind of administrator accounts that this script does not know*
no-json *a kind of administrator accounts that this script does not know*
unauthorized *does not say how an administrator signs in (HTTP 401)
broken *does not say how an administrator signs in (HTTP 503)
empty *does not say how an administrator signs in (HTTP 502)
silent *gives no answer to GET /api/v1/admin/auth/capabilities
CASES
  pass "$way: stops with a clear message and sends no password when the kind of accounts is not known"

  plan legacy
  admin_login user nothing password || fail "$way: it needs an address for the old accounts"
  refused "$way, no username" 'nothing is not set.*' admin_login nothing email password
  plan canonical
  admin_login nothing email password || fail "$way: it needs a username for unified accounts"
  plan canonical
  refused "$way, no address" 'not_declared is not set.*' admin_login user not_declared password
  refused "$way, no password" 'nothing is not set.*' admin_login user email nothing
  expect_requests "$way, something is missing" "$CAPABILITIES" "$CAPABILITIES"
  pass "$way: names the variable that is missing, and needs only the name that is used"

  plan legacy-setup
  admin_setup user email nothing password || fail "$way: $ADMIN_LOGIN_PROBLEM"
  expect_requests "$way, first setup" "$CAPABILITIES" "$SETUP"
  sent_is "$way, first setup" '{email: "admin@example.test", username: "fixture-admin", password: $password}'
  [ "$ADMIN_LOGIN_SETUP $ADMIN_LOGIN_SESSION" = "pending $SESSION" ] || fail "$way: other results of the setup"
  plan canonical-setup
  admin_setup nothing email person password || fail "$way: $ADMIN_LOGIN_PROBLEM"
  sent_is "$way, first setup" '{email: "admin@example.test", name: "Fixture \"Admin\"", password: $password}'
  refused "$way, setup without a name" 'nothing is not set.*' admin_setup user email nothing password
  pass "$way: sets up the first administrator with what each kind of accounts takes"

  for answer in usual clear-then-set set-then-clear set-twice name-inside-another; do
    plan legacy "$answer"
    admin_login user email password || fail "$way, cookies $answer: $ADMIN_LOGIN_PROBLEM"
    [ "$ADMIN_LOGIN_SESSION" = "$SESSION" ] || fail "$way, cookies $answer: the session is $ADMIN_LOGIN_SESSION"
  done
  pass "$way: finds the session in several cookies"

  plan legacy 401
  STATUS=401 refused "$way, refused" 'the administrator sign-in was refused (HTTP 401: Unauthorized)' \
    admin_login user email password
  plan legacy no-session
  STATUS=200 refused "$way, no session" '*gave no session' admin_login user email password

  # control-api checks one password at a time. It refuses the others, and says for how long.
  too_many='the administrator sign-in was refused (HTTP 429: rate_limited)'
  plan canonical 429 8
  later 'canonical 429 3' canonical
  admin_login user email password 2>"$TMP/err" || fail "$way, two waits: $ADMIN_LOGIN_PROBLEM"
  waited "$way, two waits" '8 3'
  expect_requests "$way, two waits" "$CAPABILITIES" "$LOGIN" "$LOGIN" "$LOGIN"
  sent_is "$way, two waits" '{email: "admin@example.test", password: $password}'
  [ "$ADMIN_LOGIN_STATUS $ADMIN_LOGIN_SESSION" = "200 $SESSION" ] || fail "$way, two waits: other results"
  grep -qF '8 seconds' "$TMP/err" || fail "$way: it does not say that it waits"
  plan legacy-setup 429 2.5
  later legacy-setup
  admin_setup user email person password 2>"$TMP/err" || fail "$way, setup after a wait: $ADMIN_LOGIN_PROBLEM"
  waited "$way, setup after a wait" 3
  expect_requests "$way, setup after a wait" "$CAPABILITIES" "$SETUP" "$SETUP"
  pass "$way: waits as long as a 429 says, and sends the password again"

  plan legacy 429 8
  STATUS=429 refused "$way, always too early" "$too_many" admin_login user email password
  waited "$way, always too early" '8 8'
  expect_requests "$way, always too early" "$CAPABILITIES" "$LOGIN" "$LOGIN" "$LOGIN"
  # Too many wrong passwords: nobody waits for a quarter of an hour.
  plan legacy 429 900
  STATUS=429 refused "$way, locked" "$too_many" admin_login user email password
  waited "$way, locked" ''
  expect_requests "$way, locked" "$CAPABILITIES" "$LOGIN"
  # Both waits together have a limit too.
  plan legacy 429 60
  STATUS=429 refused "$way, two long waits" "$too_many" admin_login user email password
  waited "$way, two long waits" 60
  # Each of these says no time that can be used.
  for seconds in '' '"8"' 0 -5 null; do
    plan "legacy 429${seconds:+ $seconds}"
    later legacy
    admin_login user email password 2>"$TMP/err" || fail "$way, 429 with '$seconds': $ADMIN_LOGIN_PROBLEM"
    waited "$way, 429 with '$seconds'" 8
  done
  plan legacy 429 1e30
  STATUS=429 refused "$way, 429 with 1e30" "$too_many" admin_login user email password
  waited "$way, 429 with 1e30" ''
  plan legacy 429 8
  later 'legacy 401'
  STATUS=401 refused "$way, wrong password after a wait" '*(HTTP 401: Unauthorized)' admin_login user email password
  plan legacy 503 2
  STATUS=503 refused "$way, no 429" '*(HTTP 503: rate_limited)' admin_login user email password
  waited "$way, no 429" ''
  pass "$way: sends it at most twice more, inside a time limit, and after a 429 only"

  # shellcheck disable=SC2329 # the helper calls it
  before_request() { asked=$((asked + 1)); [ "$asked" -lt "$stop_at" ]; }
  ADMIN_LOGIN_BEFORE_REQUEST=before_request
  asked=0 stop_at=3
  plan legacy
  admin_login user email password || fail "$way: $ADMIN_LOGIN_PROBLEM"
  asked=0 stop_at=2
  plan legacy
  refused "$way, stopped by the caller" 'the request to control-api was not sent' admin_login user email password
  expect_requests "$way, stopped by the caller" "$CAPABILITIES"
  asked=0 stop_at=3
  plan legacy 429 8
  refused "$way, stopped after a wait" 'the request to control-api was not sent' admin_login user email password
  expect_requests "$way, stopped after a wait" "$CAPABILITIES" "$LOGIN"
  ADMIN_LOGIN_BEFORE_REQUEST=''
  pass "$way: asks the caller right before every request, and keeps what was refused"
done

# A member's sign-in has the same limits. The script sends it by itself.
send_member() { printf 'sent: %s\n' "$*" >>"$TMP/requests"; read -r member_status member_body <"$TMP/plan" || true; }
plan 429 '{"error":"rate_limited","retryAfterSeconds":5}'
later '200 {"token":"fixture"}'
admin_login_in_turn member_status member_body send_member one 'two words' 2>"$TMP/err" || fail 'a member: it failed'
[ "$member_status $member_body" = '200 {"token":"fixture"}' ] || fail "a member: the answer is $member_status $member_body"
waited 'a member' 5
[ "$(cat "$TMP/requests")" = $'sent: one two words\nsent: one two words' ] || fail 'a member: other requests than expected'
plan 429 '<html></html>'
admin_login_in_turn member_status member_body send_member 2>"$TMP/err" || fail 'a member who is refused: it failed'
[ "$member_status" = 429 ] || fail 'a member who is refused: the status is not the one of the answer'
waited 'a member who is refused' '8 8'
not_sent() { return 3; }
if admin_login_in_turn member_status member_body not_sent; then fail 'a member, not sent: it went on'; fi
pass 'a script can send the sign-in of a member in the same way'

admin_login_use_curl "$BASE"
[ -z "$ADMIN_LOGIN_SESSION" ] || fail 'the session of an earlier sign-in is still there'
if admin_session_curl "$BASE/" 2>/dev/null; then fail 'it sends a request without a session'; fi
plan legacy
admin_login user email password || fail "$ADMIN_LOGIN_PROBLEM"
# In a subshell and with a body on the standard input, as callers use it.
answer="$(printf '{"a":1}' | admin_session_curl -fsS -X POST -H 'Content-Type: application/json' -d @- "$BASE/api/v1/admin/things")"
[ -n "$answer" ] || fail 'no answer to a request with the session'
[ "$(tail -n 1 "$TMP/requests" | jq -r '"\(.cookie) \(.authorization) \(.body)"')" = \
  "control_ui_admin_session=$SESSION null {\"a\":1}" ] || fail 'the session is not sent as the cookie'
pass 'sends the session as the cookie, and leaves the standard input free'

# The server is the proxy too: a request that came through it has a whole address. It does
# not listen on ::1. So a request to that address reaches it through the proxy only, and
# otherwise fails, as it should here.
cat >"$TMP/proxy.sh" <<'PROXY'
set -euo pipefail
source "$1/scripts/lib/admin-login.sh"
user=fixture-admin email=admin@example.test password=fixture-password
admin_login_use_curl "$2"
admin_login user email password
for address in "$2" "http://127.0.0.1:$3" "http://[::1]:$3"; do admin_session_curl -sS "$address/session" || true; done
# Some scripts send the session by themselves.
curl -sS -H "Cookie: fixture=1" "$2/own"
for host in elsewhere excluded; do
  admin_session_curl -sS --resolve "$host.example.test:$3:127.0.0.1" "http://$host.example.test:$3/$host"
done
PROXY
port="${BASE##*:}"
for name in no_proxy NO_PROXY; do
  plan legacy
  env -u no_proxy -u NO_PROXY "$name=excluded.example.test" http_proxy="$BASE" \
    "$BASH" "$TMP/proxy.sh" "$ROOT" "$BASE" "$port" >"$TMP/err" 2>&1 || fail "$name: it failed with a proxy"
  through_proxy="$(requests | grep -F ' http:' || true)"
  [ "$through_proxy" = "GET http://elsewhere.example.test:$port/elsewhere" ] ||
    fail "$name: these requests went through the proxy: $through_proxy"
  # One for localhost and one for 127.0.0.1.
  [ "$(requests | grep -cxF 'GET /session')" = 2 ] &&
    requests | grep -qxF 'GET /own' && requests | grep -qxF 'GET /excluded' ||
    fail "$name: a request is missing"
done
plan legacy
env -u NO_PROXY no_proxy='*' http_proxy="$BASE" "$BASH" "$TMP/proxy.sh" "$ROOT" "$BASE" "$port" >"$TMP/err" 2>&1 || true
! requests | grep -F ' http:' >&2 || fail "with no_proxy='*' a request went through the proxy"
requests | grep -qxF 'GET /session' || fail "with no_proxy='*' a request is missing"
pass 'a proxy gets nothing that is for this computer, and the rest as curl does it'

# `bash -x` writes every command with its values. The first command of the script
# shows that the trace was on.
cat >"$TMP/traced.sh" <<'TRACED'
set -euo pipefail
: the trace is on
source "$1/scripts/lib/admin-login.sh"
user=fixture-admin email=admin@example.test password="$(<"$2")"
"$3" "${@:4}"
admin_login user email password
admin_login_use_curl "$4"
admin_session_curl -fsS "$4/api/v1/admin/things"
TRACED
for way in admin_login_use_curl admin_login_use_exec; do
  plan legacy
  "$BASH" -x "$TMP/traced.sh" "$ROOT" "$TMP/expected" "$way" "$BASE" kubectl exec -i deploy/control-api -- \
    >"$TMP/err" 2>&1 || fail "$way, bash -x: it failed"
  expect_requests "$way, bash -x" "$CAPABILITIES" "$LOGIN" 'GET /api/v1/admin/things'
  same_password="$(sed -n 2p "$TMP/requests" | jq --rawfile password "$TMP/expected" '.body | fromjson | .password == $password')"
  [ "$same_password" = true ] || fail "$way, bash -x: another password than expected"
  [ "$(tail -n 1 "$TMP/requests" | jq -r .cookie)" = "control_ui_admin_session=$SESSION" ] ||
    fail "$way, bash -x: the session was not sent"
  grep -qF '+ : the trace is on' "$TMP/err" || fail "$way: bash -x wrote nothing"
  ! grep -qF "$MARK" "$TMP/err" || fail "$way: bash -x shows the password"
  ! grep -qF "$SESSION" "$TMP/err" || fail "$way: bash -x shows the session"
done
pass 'bash -x shows neither the password nor the session'

kill "$SERVER_PID" && wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=''
refused 'nobody listens' '*gives no answer to GET*' admin_login user email password
pass 'stops when nobody listens'

# The control: the shims did see the programs, with their arguments.
grep -q '^curl .*/api/v1/admin/auth/login$' "$TMP/processes" || fail 'the shims recorded no curl'
grep -q '^node -e' "$TMP/processes" || fail 'the shims recorded no program in the pod'
! grep -qF "$MARK" "$TMP/processes" || fail 'the password is in the arguments or the environment of a program'
! grep -qF "$SESSION" "$TMP/processes" || fail 'the session is in the arguments or the environment of a program'
[ -z "$(find "$TMP/left" -type f)" ] || fail 'a file was left behind'
pass 'the password and the session are in no argument list, in no environment and in no file'
FINISHED=yes
