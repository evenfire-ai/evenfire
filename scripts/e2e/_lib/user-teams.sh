# shellcheck shell=bash
# Users, sessions and teams for the journeys that go through External REST
# (e2e-access-catalog.sh, e2e-team-administration.sh). Sourced after e2e-lib.sh,
# load-dotenv.sh and admin-credentials.sh; needs ROOT. The users are those of
# seed-e2e-data.sh. The teams are created here and removed by clean_user_teams.
{ set +x; } 2>/dev/null
# shellcheck source=scripts/e2e/e2e-rpc-http-lib.sh
source "${ROOT}/scripts/e2e/e2e-rpc-http-lib.sh"

CREATED_TEAMS=()
# The admin session is a cookie. curl reads it from this file, which keeps it out of argv.
ADMIN_COOKIE_FILE="$(mktemp)"

call_budget() { printf '%s\n' "$1"; }

die() {
  fail "$*"
  print_results || true
  exit 1
}

# api <method> <url> <bearer|''> [json] [curl args...] → HTTP_STATUS / HTTP_BODY
api() {
  local method=$1 url=$2 bearer=$3 body=${4:-}
  shift $(($# < 4 ? $# : 4))
  http_call "${method} ${url}" 30 "$body" "$bearer" -X "$method" -H 'Content-Type: application/json' \
    "$@" "$url" || true
}

field() { jq -r "$1 // empty" 2>/dev/null <<<"$HTTP_BODY" || true; }

# The bodies of these answers can carry a token: failures report the status only.
login_admin() {
  local password body
  password="$(e2e_resolve_admin_password "$ROOT" 'changeme123!')"
  body="$(LOGIN="${ADMIN_USERNAME:-admin}" PASSWORD="$password" \
    jq -cn '{username: env.LOGIN, password: env.PASSWORD}')"
  api POST "${CONTROL_BASE}/admin/auth/login" '' "$body" -D "$ADMIN_COOKIE_FILE"
  body="$(sed -nE 's/^[Ss]et-[Cc]ookie: *(control_ui_admin_session=[^;]+).*/Cookie: \1/p' "$ADMIN_COOKIE_FILE")"
  [ "$HTTP_STATUS" = 200 ] && [ -n "$body" ] || die "admin login → HTTP ${HTTP_STATUS}"
  require_in_cluster control_admin_users "$(field .me.id)" "$CONTROL_BASE"
  printf '%s\n' "$body" >"$ADMIN_COOKIE_FILE"
}

# login_user <email> → USER_SESSION / USER_ID
login_user() {
  local password body attempt
  password="${E2E_USER_PASSWORD:-$(e2e_resolve_admin_password "$ROOT" 'changeme123!')}"
  body="$(LOGIN="$1" PASSWORD="$password" jq -cn '{email: env.LOGIN, password: env.PASSWORD}')"
  # One password check at a time for the whole cluster, and few per minute from one
  # address: the second of two logins waits as long as the 429 says.
  for attempt in 1 2 3; do
    api POST "${EDGE_BASE}/auth/password-login" '' "$body"
    if [ "$HTTP_STATUS" != 429 ] || [ "$attempt" = 3 ]; then break; fi
    sleep "$(jq -r '.retryAfterSeconds // 10' <<<"$HTTP_BODY")"
  done
  USER_SESSION="$(field .token)"
  USER_ID="$(field .me.id)"
  [ -n "$USER_SESSION" ] && [ -n "$USER_ID" ] || die "login of $1 → HTTP ${HTTP_STATUS}"
  require_in_cluster users "$USER_ID" "$EDGE_BASE"
}

# admin <method> <path> [json]: a step of the setup, which must succeed.
admin() {
  api "$1" "${CONTROL_BASE}/admin$2" '' "${3:-}" -H "@${ADMIN_COOKIE_FILE}"
  [ "$HTTP_STATUS" = 200 ] || die "setup: $1 /admin$2 → HTTP ${HTTP_STATUS}: ${HTTP_BODY}"
}

# create_team <user id> <role> → TEAM_ID
create_team() {
  admin POST /teams "$(jq -cn --arg name "e2e-team-$(date +%s)-${RANDOM}" '{name: $name}')"
  TEAM_ID="$(field .id)"
  [ -n "$TEAM_ID" ] || die "setup: the new team has no id"
  CREATED_TEAMS+=("$TEAM_ID")
  add_member "$TEAM_ID" "$1" "$2"
}

add_member() {
  admin POST "/teams/$1/members" "$(jq -cn --arg id "$2" --arg role "$3" '{userId: $id, role: $role}')"
}

# sql <statement> → its rows, from the database of the Kubernetes context.
sql() {
  kctl -n "$CONTROL_NS" exec deploy/control-postgres -- psql -v ON_ERROR_STOP=1 -qtAX -U postgres \
    -d "${PG_DB:-profiles}" -c "$1"
}

# require_in_cluster <table> <id> <url>: the id that <url> gave is in the database of the
# Kubernetes context. The teams are created over HTTP and deleted with kubectl, so with a
# port-forward to another cluster they would stay there.
require_in_cluster() {
  [ "$(sql "SELECT id FROM $1 WHERE id = '$2'::uuid")" = "$2" ] ||
    die "$3 does not serve the cluster of context $(current_e2e_context)"
}

# clean_user_teams <exit status>: for the EXIT trap. A team left behind fails the run.
# In SQL because the API deletes no team that still has members.
clean_user_teams() {
  local status=$1 team
  rm -f "$ADMIN_COOKIE_FILE"
  for team in ${CREATED_TEAMS[@]+"${CREATED_TEAMS[@]}"}; do
    if [ "$(sql "DELETE FROM teams WHERE id = '${team}'::uuid RETURNING id")" != "$team" ]; then
      fail "cleanup: team ${team} was not deleted"
      status=1
    fi
  done
  exit "$status"
}

expect_status() {
  local expected=$1 what=$2
  if [ "$HTTP_STATUS" = "$expected" ]; then
    ok "${what} → ${expected}"
  else
    fail "${what} → HTTP ${HTTP_STATUS}, expected ${expected}: ${HTTP_BODY}"
  fi
}

# expect_body <what> <jq predicate> [jq args...]
expect_body() {
  local what=$1 predicate=$2
  shift 2
  if jq -e "$@" "$predicate" >/dev/null 2>&1 <<<"$HTTP_BODY"; then
    ok "$what"
  else
    fail "${what}: ${HTTP_BODY}"
  fi
}

# Sets CONTROL_BASE and EDGE_BASE. A branch profile has its own ports, in its ports.env.
resolve_urls() {
  local context ports_env
  context="$(current_e2e_context)"
  if is_branch_scoped_e2e_context "$context"; then
    ports_env="${E2E_PROFILE_PORTS_ENV:-${HOME}/.cache/clerum/minikube-profiles/${context}/ports.env}"
    port_url() { awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$ports_env"; }
    [ -r "$ports_env" ] || die "cannot read ${ports_env}, the ports of context ${context}"
    CONTROL_API_BASE_URL="${E2E_CONTROL_API_URL:-$(port_url CONTROL_API_URL)}"
    EXTERNAL_REST_API_BASE_URL="${E2E_EXTERNAL_REST_API_URL:-$(port_url EXTERNAL_REST_API_URL)}"
    # The check below covers these two as well.
    CONTROL_UI_BASE_URL="$(port_url CONTROL_UI_URL)"
    RPC_PROXY_BASE_URL="$(port_url RPC_PROXY_URL)"
    export CONTROL_UI_BASE_URL RPC_PROXY_BASE_URL
    require_branch_profile_urls "$context" "$ports_env" || exit 2
  else
    CONTROL_API_BASE_URL="${E2E_CONTROL_API_URL:-http://localhost:8090}"
    EXTERNAL_REST_API_BASE_URL="${E2E_EXTERNAL_REST_API_URL:-http://localhost:8091}"
  fi
  CONTROL_BASE="${CONTROL_API_BASE_URL%/}/api/v1"
  EDGE_BASE="${EXTERNAL_REST_API_BASE_URL%/}/api/v1"
}

require_edge_journey() {
  local bin
  require_safe_kube_context || exit 2
  resolve_urls
  for bin in jq curl; do
    command -v "$bin" >/dev/null 2>&1 || die "missing required binary: ${bin}"
  done
  for bin in "$CONTROL_BASE" "$EDGE_BASE"; do
    api GET "${bin%/api/v1}/health" ''
    [ "$HTTP_STATUS" = 200 ] || die "${bin%/api/v1}/health → ${HTTP_STATUS} (is the port-forward up?)"
  done
}
