#!/usr/bin/env bash
# How a script signs in to control-api as the administrator. To be sourced.
# Needs bash 3.2 or later, jq, and curl or a pod with Node.
#
# An installation has the old administrator accounts, which sign in with a
# username, or unified accounts, where an administrator is a member and signs in
# with the email address. Only this file and tests/e2e/helpers/adminLogin.ts know
# what each of them expects. scripts/tests/admin-login-callers.test.mjs refuses
# any other file that posts to the sign-in or to the first setup.
#
# Usage:
#   source scripts/lib/admin-login.sh
#   admin_login_use_curl "http://127.0.0.1:$port"
#   admin_login ADMIN_USER ADMIN_EMAIL ADMIN_PASS || die "$ADMIN_LOGIN_PROBLEM"
#   admin_session_curl -fsS "http://127.0.0.1:$port/api/v1/admin/users"
#
# The arguments of admin_login are the NAMES of the variables. So the password is
# in no call, and a message can name the variable that is missing. The email
# address is needed with unified accounts only, and the username without them
# only: which one, control-api says first.
#
# Sign in once and keep the session. With unified accounts every sign-in counts
# for the limits that a member has too, and a sign-in right after another one has
# to wait. admin_login waits by itself. For the sign-in of a member, which a script
# sends by itself, there is admin_login_in_turn. Do not call admin_login in $( ),
# because its results would stay in there.
#
# The password and the session reach other programs on a descriptor only. The
# arguments of a program show in a process list, and bash writes here-documents
# and here-strings to a file.

# `bash -x` would write both. So the trace ends here, for the script that loads this
# file too. A script that has a password earlier than this ends it by itself, which
# scripts/tests/admin-login-callers.test.mjs checks.
{ set +x; } 2>/dev/null

# A proxy would be another machine that gets both in plain text. So no request to this
# computer goes through one, also none that the script which loads this file sends by
# itself. For every other address curl decides as always.
case "${no_proxy:-${NO_PROXY:-}}" in
  '*' | *localhost,127.0.0.1,::1) ;;
  *)
    no_proxy="${no_proxy:-${NO_PROXY:-}}"
    export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"
    ;;
esac

# Results. The session is the value of the cookie: with neither kind of accounts
# is there a token in the answer.
ADMIN_LOGIN_SESSION=''
# legacy or canonical, and pending, done or, from an older release, nothing.
ADMIN_LOGIN_MODE=''
ADMIN_LOGIN_SETUP=''
# Of the request with the password. The status is empty when it was not sent or
# not answered.
ADMIN_LOGIN_STATUS=''
ADMIN_LOGIN_BODY=''
# After a failure: what is wrong, for the message of the caller. It has no secret.
ADMIN_LOGIN_PROBLEM=''

# Set it to a function that runs before every request, for a caller that has to
# check something right then, such as whether its port-forward is still alive.
# When it fails, the request is not sent.
ADMIN_LOGIN_BEFORE_REQUEST=''

ADMIN_LOGIN_COOKIE='control_ui_admin_session'
ADMIN_LOGIN_SEND=''
ADMIN_LOGIN_BASE_URL=''
ADMIN_LOGIN_EXEC=()

# ── How requests are sent ───────────────────────────────────────────────────

admin_login_use_curl() { # <address, without /api/v1>
  ADMIN_LOGIN_BASE_URL="${1%/}"
  ADMIN_LOGIN_SEND=admin_login_send_with_curl
}

# For a control-api that is reached from inside its pod only:
#   admin_login_use_exec http://127.0.0.1:8090 \
#     kubectl --context "$context" -n control-plane exec -i deploy/control-api --
admin_login_use_exec() { # <address in the pod, without /api/v1> <command that runs a program there...>
  ADMIN_LOGIN_BASE_URL="${1%/}"
  shift
  ADMIN_LOGIN_EXEC=("$@")
  ADMIN_LOGIN_SEND=admin_login_send_with_exec
}

# Both read the body on the standard input. They print one line with the status, a
# space and the session if there is one, and after it the body. They fail when there
# was no answer. The session is the last value that is not empty of the cookie with
# exactly this name, as in tests/e2e/helpers/adminLogin.ts.

admin_login_send_with_curl() { # <method> <path>
  local options=(-q --silent --show-error --globoff --connect-timeout 10 --max-time 60 --include
    --write-out '\n%{http_code}' --request "$1")
  [ "$1" = GET ] || options+=(--header 'Content-Type: application/json' --header 'Expect:' --data-binary @-)

  local answer headers='' session='' line blank=$'\r\n\r\n'
  answer="$(curl "${options[@]}" "$ADMIN_LOGIN_BASE_URL$2")" || return 1
  local status="${answer##*$'\n'}"
  answer="${answer%$'\n'*}"
  # More than one block of headers when a server or a proxy answers in between.
  while [[ "$answer" == HTTP/* && "$answer" == *"$blank"* ]]; do
    headers="${answer%%"$blank"*}"
    answer="${answer#*"$blank"}"
  done
  while IFS= read -r line; do
    case "$line" in
      [Ss][Ee][Tt]-[Cc][Oo][Oo][Kk][Ii][Ee]:*) ;;
      *) continue ;;
    esac
    line="${line%$'\r'}"
    line="${line#*:}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ "$line" == "$ADMIN_LOGIN_COOKIE="* ]] || continue
    line="${line#*=}"
    line="${line%%;*}"
    [ -z "$line" ] || session="$line"
  done < <(printf '%s\n' "$headers")
  printf '%s %s\n%s' "$status" "$session" "$answer"
}

# shellcheck disable=SC2016
ADMIN_LOGIN_POD_PROGRAM='
let text = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", part => { text += part })
process.stdin.on("end", async () => {
  try {
    const asked = JSON.parse(text)
    const answer = await fetch(asked.url, {
      method: asked.method,
      headers: { "Content-Type": "application/json" },
      body: asked.method === "GET" ? undefined : asked.body,
      redirect: "manual",
      signal: AbortSignal.timeout(60000),
    })
    const session = answer.headers.getSetCookie()
      .filter(one => one.startsWith(asked.cookie + "="))
      .map(one => one.split(";")[0].slice(asked.cookie.length + 1))
      .filter(Boolean).at(-1) ?? ""
    process.stdout.write(answer.status + " " + session + "\n" + await answer.text())
  } catch (error) {
    process.stderr.write("no answer from control-api: " + (error.cause?.code ?? error.name) + "\n")
    process.exitCode = 1
  }
})'

admin_login_send_with_exec() { # <method> <path>
  jq -Rsc --arg method "$1" --arg url "$ADMIN_LOGIN_BASE_URL$2" --arg cookie "$ADMIN_LOGIN_COOKIE" \
    '{$method, $url, $cookie, body: .}' |
    "${ADMIN_LOGIN_EXEC[@]}" node -e "$ADMIN_LOGIN_POD_PROGRAM"
}

# ── What is sent ────────────────────────────────────────────────────────────

admin_login_problem() {
  ADMIN_LOGIN_PROBLEM="$*"
  return 1
}

# Sets ADMIN_LOGIN_STATUS and ADMIN_LOGIN_BODY, and the session if the answer has one.
admin_login_request() { # <method> <path> <body>
  local answer line
  ADMIN_LOGIN_STATUS='' ADMIN_LOGIN_BODY='' ADMIN_LOGIN_SESSION=''
  if [ -n "$ADMIN_LOGIN_BEFORE_REQUEST" ] && ! "$ADMIN_LOGIN_BEFORE_REQUEST"; then
    admin_login_problem 'the request to control-api was not sent'
    return 1
  fi
  if ! answer="$(printf '%s' "$3" | "$ADMIN_LOGIN_SEND" "$1" "$2")" || [[ "$answer" != [1-5][0-9][0-9]' '* ]]; then
    admin_login_problem "control-api gives no answer to $1 $2"
    return 1
  fi
  line="${answer%%$'\n'*}"
  ADMIN_LOGIN_STATUS="${line%% *}"
  ADMIN_LOGIN_SESSION="${line#* }"
  [ "$answer" = "$line" ] || ADMIN_LOGIN_BODY="${answer#*$'\n'}"
}

# control-api checks one password every 7.5 seconds for the whole installation, and
# lets nobody queue: it refuses the others with 429 and says how long to wait.
ADMIN_LOGIN_USUAL_WAIT=8
# In seconds, for all waits of one sign-in. Five attempts a minute from one address
# are over after at most 60. After too many wrong passwords it is up to 900, which is
# nothing to wait for.
ADMIN_LOGIN_LONGEST_WAIT=75

# Runs a command that sends a password. After a 429 it waits as long as the answer
# says and runs the command again, twice at most, because a refused attempt counts
# towards the five a minute too. The caller looks at the status as without it: it is
# still 429 when the waits were not enough. Fails only when the command does.
#   admin_login_in_turn HTTP_STATUS HTTP_BODY http_request POST "$url" "$body"
admin_login_in_turn() { # <name of the variable with the status> <of the one with the body> <command...>
  local admin_login_status_in="$1" admin_login_body_in="$2" admin_login_repeats=2
  local admin_login_left="$ADMIN_LOGIN_LONGEST_WAIT" admin_login_wait
  shift 2
  while :; do
    "$@" || return
    [ "${!admin_login_status_in:-}" = 429 ] && [ "$admin_login_repeats" -gt 0 ] || return 0
    admin_login_wait="$(printf '%s' "${!admin_login_body_in:-}" |
      jq -r '.retryAfterSeconds | numbers | select(. > 0) | [ceil, 9999] | min' 2>/dev/null)" || admin_login_wait=''
    [ -n "$admin_login_wait" ] || admin_login_wait="$ADMIN_LOGIN_USUAL_WAIT"
    [ "$admin_login_wait" -le "$admin_login_left" ] || return 0
    printf 'control-api takes no other sign-in yet (HTTP 429). Trying again in %s seconds.\n' "$admin_login_wait" >&2
    sleep "$admin_login_wait"
    admin_login_left=$((admin_login_left - admin_login_wait)) admin_login_repeats=$((admin_login_repeats - 1))
  done
}

# Asks which accounts the installation has. Sets ADMIN_LOGIN_MODE and
# ADMIN_LOGIN_SETUP. Anything but a clear answer is a failure, and nobody guesses:
# the password would go out in the wrong shape, and a wrong attempt counts
# towards a lock of the account.
admin_login_capabilities() {
  local mode status body
  ADMIN_LOGIN_MODE='' ADMIN_LOGIN_SETUP='' ADMIN_LOGIN_PROBLEM=''
  if [ -z "$ADMIN_LOGIN_SEND" ]; then
    admin_login_problem 'admin_login_use_curl or admin_login_use_exec has to come first'
    return 1
  fi
  if ! command -v jq >/dev/null; then
    admin_login_problem 'jq is needed to sign in as the administrator, and was not found'
    return 1
  fi
  admin_login_request GET /api/v1/admin/auth/capabilities '' || return 1
  status="$ADMIN_LOGIN_STATUS" body="$ADMIN_LOGIN_BODY"
  ADMIN_LOGIN_STATUS='' ADMIN_LOGIN_BODY=''
  case "$status" in
    200) ;;
    404)
      # A release from before this route has the old accounts. No other failure
      # says anything about the accounts.
      ADMIN_LOGIN_MODE=legacy
      return 0
      ;;
    *)
      admin_login_problem "control-api does not say how an administrator signs in (HTTP $status)"
      return 1
      ;;
  esac
  mode="$(printf '%s' "$body" | jq -r '.identityMode | strings' 2>/dev/null)" || mode=''
  case "$mode" in
    legacy | canonical) ;;
    unavailable)
      admin_login_problem 'the administrator sign-in of this installation is unavailable: control-api cannot verify which accounts administer it'
      return 1
      ;;
    *)
      admin_login_problem 'control-api names a kind of administrator accounts that this script does not know'
      return 1
      ;;
  esac
  ADMIN_LOGIN_SETUP="$(printf '%s' "$body" | jq -r '.setup | strings' 2>/dev/null)" || ADMIN_LOGIN_SETUP=''
  ADMIN_LOGIN_MODE="$mode"
}

admin_login_needs() { # <name of a variable> <why it is needed>
  [ -z "${!1:-}" ] || return 0
  admin_login_problem "$1 is not set. $2"
}

# Sends the body that jq makes of the password, which is its input. The names of the
# local variables are long because a caller's variable with the same name would be
# hidden here, and `password` is a likely one.
admin_login_send_password() { # <what it is, for messages> <path> <name of the password variable> <jq argument...>
  local admin_login_what="$1" admin_login_path="$2" admin_login_password="$3" admin_login_body admin_login_reason
  shift 3
  if ! admin_login_body="$(printf '%s' "${!admin_login_password}" | jq -Rsc "$@")"; then
    admin_login_problem "the request for $admin_login_what could not be written"
    return 1
  fi
  admin_login_in_turn ADMIN_LOGIN_STATUS ADMIN_LOGIN_BODY \
    admin_login_request POST "$admin_login_path" "$admin_login_body" || return 1
  if [ "$ADMIN_LOGIN_STATUS" != 200 ]; then
    ADMIN_LOGIN_SESSION=''
    admin_login_reason="$(printf '%s' "$ADMIN_LOGIN_BODY" |
      jq -r '.error | strings | gsub("[^ -~]"; "?") | .[0:200]' 2>/dev/null)" || admin_login_reason=''
    admin_login_problem "$admin_login_what was refused (HTTP $ADMIN_LOGIN_STATUS${admin_login_reason:+: $admin_login_reason})"
    return 1
  fi
  # Only what a cookie can have, because it becomes a header line later.
  if ! [[ "$ADMIN_LOGIN_SESSION" =~ ^[A-Za-z0-9._~-]+$ ]]; then
    ADMIN_LOGIN_SESSION=''
    admin_login_problem "control-api accepted $admin_login_what and gave no session"
    return 1
  fi
}

ADMIN_LOGIN_NEEDS_EMAIL='This installation has unified accounts, and there an administrator signs in with an email address.'
ADMIN_LOGIN_NEEDS_USERNAME='This installation has the old administrator accounts, which have a username.'

admin_login() { # <name of the username variable> <of the email variable> <of the password variable>
  ADMIN_LOGIN_SESSION=''
  admin_login_capabilities || return 1
  if [ "$ADMIN_LOGIN_MODE" = canonical ]; then
    admin_login_needs "$2" "$ADMIN_LOGIN_NEEDS_EMAIL" || return 1
    set -- "$3" --arg email "${!2}" '{$email, password: .}'
  else
    admin_login_needs "$1" "$ADMIN_LOGIN_NEEDS_USERNAME" || return 1
    set -- "$3" --arg username "${!1}" '{$username, password: .}'
  fi
  admin_login_needs "$1" 'It is the password of the administrator.' || return 1
  admin_login_send_password 'the administrator sign-in' /api/v1/admin/auth/login "$@"
}

# Creates the first administrator and signs them in. The email address is needed
# with both kinds of accounts, the username with the old ones, the name with
# unified ones. A caller that asked admin_login_capabilities before can look at
# ADMIN_LOGIN_SETUP first; an older release does not say it, and refuses with 409.
admin_setup() { # <name of the username variable> <of the email variable> <of the name variable> <of the password variable>
  ADMIN_LOGIN_SESSION=''
  admin_login_capabilities || return 1
  admin_login_needs "$2" 'The first administrator gets this email address.' || return 1
  if [ "$ADMIN_LOGIN_MODE" = canonical ]; then
    admin_login_needs "$3" 'It is the name of the first administrator.' || return 1
    set -- "$4" --arg email "${!2}" --arg name "${!3}" '{$email, $name, password: .}'
  else
    admin_login_needs "$1" "$ADMIN_LOGIN_NEEDS_USERNAME" || return 1
    set -- "$4" --arg email "${!2}" --arg username "${!1}" '{$email, $username, password: .}'
  fi
  admin_login_needs "$1" 'It is the password of the first administrator.' || return 1
  admin_login_send_password 'the first setup' /api/v1/admin/auth/setup "$@"
}

# ── Requests with the session ───────────────────────────────────────────────

# curl with the session. The administrator routes read it from the cookie only,
# and an Authorization header is refused there. It uses descriptor 3, so the
# standard input is free for the body.
admin_session_curl() { # <curl argument...>
  if [ -z "$ADMIN_LOGIN_SESSION" ]; then
    printf 'admin-login: no administrator is signed in\n' >&2
    return 1
  fi
  curl --header @/dev/fd/3 "$@" \
    3< <(printf 'Cookie: %s=%s\n' "$ADMIN_LOGIN_COOKIE" "$ADMIN_LOGIN_SESSION")
}
