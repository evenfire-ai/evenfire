#!/bin/bash
# Calls the identity migration routes of Control API as an administrator.
# See --help, and docs/deploy/identity-migration.md for what to do with them.
#
# Not started through env: the one of Ubuntu 26.04 opens /dev/null in the place of a
# closed standard output, and an answer that nobody can see would count as printed.
#
# This file is self-contained: it needs bash 3.2 or later, curl and jq, and can
# be copied alone to whoever runs it.
#
# The password and the session never leave this process except to Control API.
# curl and jq get them on their standard input or another descriptor, because the
# arguments and the environment of a program show in a process list. Here-documents and
# here-strings are not used for them, since bash writes those to a file.
{ set +x; } 2>/dev/null
set +a
unset password body session headers raw
set -euo pipefail
umask 077
# curl can write the keys of a connection to the file that this names.
unset SSLKEYLOGFILE

api_path='/api/v1/admin/identity-migration'
cookie_name='control_ui_admin_session'

usage() {
  cat <<'HELP'
Usage:
  identity-migration-client.sh --base-url <url> --login <name>
    [--payload <file>] [--idempotency-key <key>] <command>

Signs in as an administrator of Evenfire, sends one request, prints the answer
as JSON and signs out. The password is the first line of the standard input. In
a terminal you are asked for it. It cannot be given as an argument.

Commands:
  classify         Look at every administrator again and store a plan for each.
  plans            Print the plans. They contain e-mail addresses.
  resolve          Record whose account it is. Needs --payload, and the payload
                   names the administrator in "legacyAdminId".
  registry-status  Print what the Registry says about the connection of a
                   self-hosted installation, for "corroboration" in the
                   attestation.
  attest           Record what you have checked. Needs --payload. Shows which
                   entry of the access log you confirm with it.
  manifest         Print whether the installation is ready, and what is missing.
  registry-disconnect
                   End the connection of a self-hosted installation to the
                   Registry, before the switch to unified accounts. It says what
                   is lost and asks for the name of the organization: in a
                   terminal, or as the second line of the standard input. If
                   there is no connection it says so, and that is no error.

Options:
  --base-url <url>         The address of Control UI with /control-api at the
                           end. It has to be https. Plain http is accepted for
                           localhost, 127.0.0.1 and [::1] only.
  --login <name>           The user name or the e-mail address.
  --payload <file>         A file with one JSON object.
  --idempotency-key <key>  Only to repeat a call whose result is not known. The
                           failed call prints the key. Use the same payload.

Exit codes:
  0  done; for manifest: ready
  1  refused or without an answer, and this call recorded nothing; the code is
     on stderr. With --idempotency-key the earlier call can have been recorded
     all the same
  2  wrong usage; nothing was sent
  3  manifest only: not ready, see "blockers"
  4  resolve, classify and attest only: nobody knows whether it was recorded, or
     it was recorded and the answer could not be printed; the key to repeat the
     call is on stderr. registry-disconnect: nobody knows whether the connection
     has ended; run the same command again
  129, 130, 143  stopped by a signal; if a write was sent, its key is on stderr

"gfsIdentitySchema" in the attestation
  Every pod of the file system service exports gfs_identity_schema_prepared.
  The service address answers with one pod only, so ask each of them:

    kubectl --context <kube-context> -n <gfs-namespace> get pods \
      -l app=gfs-controller -L clerum.io/gfsc-role
    kubectl --context <kube-context> -n <gfs-namespace> exec <pod> -- node -e '
      fetch("http://localhost:" + process.env.GFS_PORT + "/metrics")
        .then(answer => answer.text())
        .then(text => console.log(
          /^gfs_identity_schema_prepared .*$/m.exec(text)?.[0] ?? "no such series"))'

  The namespace is gfs, or gfs-<slug> for a managed tenant.

  Enter every pod with its number, and in "podCount" the number of pods that
  the first command shows for the role. A pod without this series runs an older
  image. That is not 0: enter null, update the image and attest again.

The Registry
  Do not open the pages with keys or images of the Registry in Control UI, or the
  form that creates a connector, while the evidence is collected: they sign you in
  to the Registry.
HELP
}

wrong_usage() {
  printf '%s\nRun with --help to see the usage.\n' "$*" >&2 || true
  exit 2
}

base_url=''
login=''
payload_file=''
idempotency_key=''
command=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --base-url | --login | --payload | --idempotency-key)
      [ "$#" -ge 2 ] && [ -n "$2" ] || wrong_usage "$1 needs a value."
      case "$1" in
        --base-url) base_url="$2" ;;
        --login) login="$2" ;;
        --payload) payload_file="$2" ;;
        --idempotency-key) idempotency_key="$2" ;;
      esac
      shift 2
      ;;
    -*) wrong_usage 'There is an option that does not exist.' ;;
    *)
      [ -z "$command" ] || wrong_usage 'Give one command.'
      command="$1"
      shift
      ;;
  esac
done

method=POST
needs_payload=''
case "$command" in
  classify) ;;
  resolve | attest) needs_payload=yes ;;
  plans | manifest | registry-status) method=GET ;;
  registry-disconnect) method=DELETE ;;
  *) wrong_usage 'Give one of the commands classify, plans, resolve, registry-status, attest, manifest or registry-disconnect.' ;;
esac
[ -n "$base_url" ] || wrong_usage '--base-url is missing.'
[ -n "$login" ] || wrong_usage '--login is missing.'

# No user, no query and no fragment, and nothing that curl would expand. Every
# character is listed, so a line break cannot start another setting either.
host_pattern='([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])'
loopback_pattern='(localhost|127\.0\.0\.1|\[::1\])'
rest_pattern='(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'
https_pattern="^https://$host_pattern$rest_pattern"
http_pattern="^http://$loopback_pattern$rest_pattern"
curl_options=(-q --config - --silent --show-error --globoff --connect-timeout 10 --max-time 120)
if [[ "$base_url" =~ $https_pattern ]]; then
  curl_options+=(--proto '=https')
elif [[ "$base_url" =~ $http_pattern ]]; then
  # A proxy would be another machine that gets the password in plain text.
  curl_options+=(--proto '=http' --noproxy '*')
else
  wrong_usage '--base-url has to be an https address, or http for the loopback address, without a user, a query or a fragment.'
fi
while [ "${base_url%/}" != "$base_url" ]; do base_url="${base_url%/}"; done

for program in curl jq; do
  command -v "$program" >/dev/null || wrong_usage "$program is needed and was not found."
done

payload=''
if [ -n "$needs_payload" ]; then
  [ -n "$payload_file" ] || wrong_usage "$command needs --payload."
  [ -f "$payload_file" ] && [ -r "$payload_file" ] || wrong_usage 'The payload file cannot be read.'
  payload="$(jq -cs 'if length == 1 and (.[0] | type) == "object" then .[0] else empty end' \
    <"$payload_file" 2>/dev/null)" || payload=''
  [ -n "$payload" ] || wrong_usage 'The payload has to be a file with one JSON object.'
elif [ -n "$payload_file" ]; then
  wrong_usage "$command takes no payload."
fi

path="$api_path/$command"
if [ "$command" = attest ]; then
  # Whoever attests answers for this entry, so they see it. jq quotes what a
  # terminal could take for a command.
  access_entry="$(printf '%s' "$payload" |
    jq -c '.registry.transcript.accessReference // empty' 2>/dev/null)" || access_entry=''
  [ -z "$access_entry" ] || printf '%s\n%s\n%s\n' \
    'With "accessLogEntrySeen": true you state that you have seen this entry in the' \
    'access log of the Registry database:' "$access_entry" >&2
fi
if [ "$command" = resolve ]; then
  admin_id="$(printf '%s' "$payload" | jq -r '.legacyAdminId | strings')"
  uuid_pattern='^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$'
  [[ "$admin_id" =~ $uuid_pattern ]] ||
    wrong_usage 'The payload has to name the administrator in "legacyAdminId".'
  path="$api_path/plans/$admin_id/resolve"
fi

# Before the sign-in nobody can say what became of a call that is repeated.
is_repeated="$idempotency_key"
if [ "$method" != POST ]; then
  [ -z "$idempotency_key" ] || wrong_usage "$command takes no --idempotency-key."
elif [ -z "$idempotency_key" ]; then
  idempotency_key="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
fi
key_pattern='^[A-Za-z0-9._:-]*$'
[[ "$idempotency_key" =~ $key_pattern ]] && [ "${#idempotency_key}" -le 256 ] ||
  wrong_usage 'The idempotency key may have up to 256 letters, digits and . _ : -'

# read leaves it unset when the standard input is closed.
password=''
if [ -t 0 ]; then
  printf 'Password of %s: ' "$login" >&2
  IFS= read -rs password || true
  printf '\n' >&2
else
  # The last line of a file may have no line break. read says no then and has it.
  IFS= read -r password || true
fi
[ -n "$password" ] || wrong_usage 'The password is missing. It is the first line of the standard input.'

session=''
body=''
empty_body='{}'

# One request, without following a redirect. Leaves the answer in `raw`, with
# the HTTP status as the last three characters. Fails if there was no answer.
# The body has a descriptor of its own. Evidence about many administrators can have
# more than a megabyte, and how much curl takes in one line of its settings depends on
# its version.
send() { # <method> <path> <idempotency key> [curl option...]
  local method_to_send="$1" path_to_send="$2" key_to_send="$3"
  shift 3
  raw="$(
    {
      printf 'request = "%s"\nurl = "%s%s"\n' "$method_to_send" "$base_url" "$path_to_send"
      [ -z "$session" ] || printf 'header = "Cookie: %s=%s"\n' "$cookie_name" "$session"
      [ -z "$key_to_send" ] || printf 'header = "Idempotency-Key: %s"\n' "$key_to_send"
      # Some proxies refuse a POST without a body, so there always is one.
      [ "$method_to_send" = GET ] ||
        printf 'header = "Content-Type: application/json"\ndata-binary = "@/dev/fd/3"\n'
    } | curl "${curl_options[@]}" --write-out '\n%{http_code}' "$@" \
      3< <(printf '%s' "${body:-$empty_body}" 2>/dev/null)
  )"
}

# The exit code counts, also when nobody reads what is on stderr. In a process of
# its own, so that what could not be printed does not stay for the next curl. bash 3.2
# would go on after an exec that failed, and print to stdout.
say() { # <line...>
  (
    exec >&2 || exit
    printf '%s\n' "$@"
  ) || true
}

refuse() { # <code> [HTTP status]
  say "refused: $1${2:+ (HTTP $2)}"
  if [ -n "$is_repeated" ] && [ -z "$session" ]; then
    say 'The earlier call with this key can have been recorded all the same. Solve this,' \
      'and run the same command with the same key again.'
  fi
  exit 1
}

how_to_repeat() {
  if [ "$command" = registry-disconnect ]; then
    say 'Run the same command again. It says whether there still is a connection.'
    return 0 # In a trap bash 5.2 takes the exit code of the run without the number.
  fi
  say 'Run the same command with the same payload and' "  --idempotency-key $idempotency_key" \
    'It is recorded once only.'
}

stop_on_signals() {
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

sign_out() {
  [ -n "$session" ] || return 0
  # Whoever is impatient would leave a session behind that still works.
  trap '' HUP INT TERM
  body=''
  if ! send POST /api/v1/admin/auth/logout '' --max-time 15 || [[ "$raw" != *2?? ]]; then
    say 'The session could not be ended. It ends by itself when it expires.'
  fi
  session=''
  stop_on_signals
}

# A write that was sent and has no result yet.
in_flight=''

# Also after a refusal or a signal, so that no session stays behind.
finish() {
  local exit_code="$?"
  trap - EXIT
  if [ -n "$in_flight" ]; then
    if [ "$command" = registry-disconnect ]; then
      say 'Nobody knows whether the connection has ended.'
    else
      say 'Nobody knows whether this was recorded.'
    fi
    how_to_repeat
  fi
  sign_out
  exit "$exit_code"
}
trap finish EXIT
stop_on_signals
# An answer that nobody reads is an error that is handled, and not the end.
trap '' PIPE

# ── Sign in ─────────────────────────────────────────────────────────────────

# Not through scripts/lib/admin-login.sh, because this file is copied alone to an
# operator. It needs no other form of the sign-in: it works on an installation with
# the old administrator accounts only, and those have a username.
# Once only, because every wrong attempt counts towards a lock of the account.
body="$(printf '%s' "$password" |
  jq -Rsj --arg username "$login" '{username: $username, password: .} | tojson')"
unset password
if ! send POST /api/v1/admin/auth/login '' --dump-header - --output /dev/null; then
  refuse no_connection
fi
body=''
http_status="${raw: -3}"
case "$http_status" in
  200) ;;
  400 | 401) refuse sign_in_refused "$http_status" ;;
  423) refuse account_locked "$http_status" ;;
  429) refuse too_many_requests "$http_status" ;;
  5??) refuse sign_in_failed "$http_status" ;;
  *) refuse unexpected_answer "$http_status" ;;
esac
line_break=$'\n'
carriage_return=$'\r'
session_pattern="${line_break}[Ss][Ee][Tt]-[Cc][Oo][Oo][Kk][Ii][Ee]: *$cookie_name=([A-Za-z0-9._~-]+)[;$carriage_return$line_break]"
if [[ "$raw" =~ $session_pattern ]]; then
  session="${BASH_REMATCH[1]}"
else
  refuse no_session "$http_status"
fi

# ── The request ─────────────────────────────────────────────────────────────

body="$payload"

# The code of a refusal, if it is one of Control API and safe to print.
code_of() { # <answer>
  local code
  code="$(printf '%s' "$1" | jq -r '.error | strings' 2>/dev/null)" || code=''
  local code_pattern='^[a-z][a-z0-9_]*$'
  if [[ "$code" =~ $code_pattern ]]; then
    printf '%s' "$code"
  elif [ "$http_status" = 429 ]; then
    printf too_many_requests
  elif [ "$http_status" = 401 ]; then
    printf sign_in_refused
  else
    printf unexpected_answer
  fi
}

# ── The connection to the Registry ──────────────────────────────────────────

connection_path='/api/v1/admin/registry/connect'

# Sets `connection` and `organization`, or fails and leaves the reason in `problem`.
read_connection() {
  connection='' organization='' problem=no_answer
  send GET "$connection_path" '' || return 1
  http_status="${raw: -3}"
  answer="${raw%????}"
  if [ "$http_status" != 200 ]; then
    problem="$(code_of "$answer") (HTTP $http_status)"
    return 1
  fi
  problem='unexpected_answer (HTTP 200)'
  connection="$(printf '%s' "$answer" | jq -r '.state | strings' 2>/dev/null)" || return 1
  organization="$(printf '%s' "$answer" | jq -r '.org // .requestedOrgName | strings' 2>/dev/null)" || return 1
  case "$connection" in
    disconnected | pending | connecting | approved | rejected | connected) ;;
    *) return 1 ;;
  esac
  case "$organization" in *[[:cntrl:]]*) return 1 ;; esac
  problem=''
}

# Leaves the answer in `pretty`. Ends the run when the connection stays, or when nobody
# knows whether it does.
disconnect() {
  local word typed='' pause refusal=''
  if ! read_connection; then
    case "$problem" in
      not_self_hosted*)
        say 'REGISTRY_CONNECTION_MODE of Control API is not self-hosted. If there is a connection, it' \
          'comes from the configuration: CONTROL_API_REGISTRY_VOUCHER_PRIVATE_KEY and' \
          'CONTROL_API_REGISTRY_VOUCHER_KID. Whoever manages the configuration ends it there.'
        ;;
      registry_signing_material_unavailable*)
        say 'Control API cannot read the key of the connection. After a change of its encryption key,' \
          'set the earlier one again. Otherwise end the connection in Control UI: Marketplace, Connect,' \
          'Start over. That deletes it for good, as this command does.'
        ;;
      registry_url_not_configured*) say 'Set CLERUM_REGISTRY_URL for Control API again first.' ;;
    esac
    say 'Nothing was changed.'
    refuse "$problem"
  fi
  if [ "$connection" = disconnected ]; then
    say 'This installation has no connection to the Registry. Nothing was changed.'
    pretty='{"status": "NOT_CONNECTED"}'
    return
  fi

  word="${organization:-disconnect}"
  say "This installation is connected to the Registry, as the organization \"$organization\"." \
    'To disconnect deletes the key and the credentials of this connection, and cannot be undone:' \
    '- The name of the organization stays taken. To connect again makes a new one with another name.' \
    '- Nobody can reach the earlier organization from here any more, nor change what it has published.'
  [ "$connection" = connected ] || say "The connection is not finished: $connection."
  # Nobody can confirm what was not shown. In a process of its own, as in `say`.
  if ! (
    exec >&2 || exit
    printf 'To disconnect, type %s\n' "$word"
  ); then
    refuse not_confirmed
  fi
  IFS= read -r typed || true
  if [ "$typed" != "$word" ]; then
    say 'Something else was typed. Nothing was changed.'
    refuse not_confirmed
  fi

  in_flight=yes
  body=''
  if send DELETE "$connection_path" ''; then
    http_status="${raw: -3}"
    answer="${raw%????}"
    refusal="$(code_of "$answer")"
    # An answer of Control API that it did not do it.
    if [[ "$http_status" = 4?? ]] && [ "$refusal" != unexpected_answer ]; then
      in_flight=''
      say 'Nothing was changed.'
      refuse "$refusal" "$http_status"
    fi
  fi
  # Whatever the answer was, only a look says that it is gone. Another pod of Control API
  # can remember the connection for 15 seconds.
  for pause in 2 5 10 last; do
    if read_connection && [ "$connection" = disconnected ]; then
      in_flight=''
      say 'This installation is disconnected from the Registry.'
      pretty="$(jq -n --arg organization "$word" '{status: "DISCONNECTED", organization: $organization}')"
      return
    fi
    [ "$pause" = last ] || sleep "$pause"
  done
  say "unknown: ${problem:-the connection is still there}"
  exit 4
}

if [ "$command" = registry-disconnect ]; then
  pretty=''
  disconnect
  sign_out
  if ! printf '%s\n' "$pretty" 2>/dev/null; then
    # bash 3.2 keeps the start of it for whatever is printed next.
    printf '\n' >/dev/null || true
    say 'The answer could not be printed.'
    how_to_repeat
    exit 4
  fi
  exit 0
fi

# ── One request ─────────────────────────────────────────────────────────────

# After a server error or without an answer nobody knows whether it was done.
# The same key makes it safe to ask again, and a new one could do it twice.
[ "$method" = GET ] || in_flight=yes
problem=''
was_lost=''
for pause in 2 5 10 last; do
  problem=''
  if ! send "$method" "$path" "$idempotency_key"; then
    problem=no_answer
  else
    http_status="${raw: -3}"
    answer="${raw%????}"
    code="$(code_of "$answer")"
    # A plan that cannot be read stays like that until somebody has looked at it.
    if [[ "$http_status" = 5?? ]] && [ "$code" != stored_plan_unreadable ]; then
      problem="$code (HTTP $http_status)"
    fi
  fi
  [ -n "$problem" ] && [ "$pause" != last ] || break
  was_lost=yes
  sleep "$pause"
done

pretty=''
if [ -z "$problem" ] && [ "$http_status" = 200 ]; then
  pretty="$(printf '%s' "$answer" | jq -s --arg method "$method" '
    if length == 1 and (.[0] | type) == "object" and ($method == "GET" or .[0].status == "RECORDED")
    then .[0] else empty end' 2>/dev/null)" || pretty=''
  [ -n "$pretty" ] || problem='unexpected_answer (HTTP 200)'
elif [ -z "$problem" ]; then
  if [ "$code" != unexpected_answer ]; then
    # Which field, which administrator, and why the evidence does not count.
    printf '%s' "$answer" | jq -r '
      {field, legacyAdminId, cause} | to_entries[]
      | select(.value | type == "string" and test("^[A-Za-z0-9_.-]{1,80}$"))
      | "\(.key): \(.value)"' >&2 2>/dev/null || true
  fi
  if [ "$http_status" = 429 ]; then
    seconds="$(printf '%s' "$answer" | jq -r '.retryAfterSeconds | numbers
      | select(. == floor and . > 0 and . <= 3600) | tostring + " seconds"' 2>/dev/null)" || seconds=''
    say "Try again in ${seconds:-a minute}."
  fi
  # The attempt without an answer can have been recorded, or be recorded yet.
  if [ "$code" != unexpected_answer ] && { [ "$method" = GET ] || [ -z "$was_lost" ]; }; then
    in_flight=''
    refuse "$code" "$http_status"
  fi
  problem="$code (HTTP $http_status)"
fi

if [ -n "$problem" ]; then
  if [ "$method" = GET ]; then
    say "refused: $problem"
    exit 1
  fi
  say "unknown: $problem"
  exit 4
fi
in_flight=''

# Before the answer is printed: that can take as long as somebody reads, and
# what bash could not print it would hand to the next curl as its settings.
sign_out
if ! printf '%s\n' "$pretty" 2>/dev/null; then
  # bash 3.2 keeps the start of it for whatever is printed next.
  printf '\n' >/dev/null || true
  if [ "$method" = GET ]; then
    say 'The answer could not be printed.'
    exit 1
  fi
  say 'This was recorded, but the answer could not be printed. To see it:'
  how_to_repeat
  exit 4
fi

if [ "$command" = manifest ]; then
  if printf '%s' "$pretty" | jq -e '.registry.facts' >/dev/null 2>&1; then
    say 'In the facts from the Registry, accounts in other deployments are only a number.' \
      'Access to the Registry stays open.'
  fi
  readiness="$(printf '%s' "$pretty" | jq -r '.status | strings')"
  if [ "$readiness" != READY_FOR_REVALIDATION ]; then
    say 'The installation is not ready.'
    exit 3
  fi
fi
