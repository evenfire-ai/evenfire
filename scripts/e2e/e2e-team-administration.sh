#!/usr/bin/env bash
# Administration of a team named in the path, through the public path: External REST,
# the profile gateway and control-api.
#
# A user creates a team and administers it with the session they already had, which is
# of another team. A plain member of the new team is refused.
#
# Prerequisites: a cluster seeded with scripts/e2e/seed-e2e-data.sh and port-forwards
# to control-api and external-rest-api.
#
# Environment:
#   KUBECONTEXT                (or the current context; must be an allowed test cluster)
#   E2E_CONTROL_API_URL        (default: that of the branch profile, or http://localhost:8090)
#   E2E_EXTERNAL_REST_API_URL  (default: that of the branch profile, or http://localhost:8091)
#   E2E_PROFILE_PORTS_ENV      ports.env of the branch profile (default: the one in ~/.cache/clerum)
#   ADMIN_USERNAME, ADMIN_PASSWORD, E2E_USER_PASSWORD (default: the seeded ones)
#   E2E_TEST_EMAIL             the admin of the team (default: test@clerum.io)
#   E2E_TEST_EMAIL_2           its other member (default: test2@clerum.io)
# shellcheck disable=SC2016 # The $names inside single quotes are jq variables.
{ set +x; } 2>/dev/null
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=scripts/e2e/e2e-lib.sh
source "${SCRIPT_DIR}/e2e-lib.sh"
# shellcheck source=scripts/e2e/load-dotenv.sh
source "${SCRIPT_DIR}/load-dotenv.sh"
# shellcheck source=scripts/e2e/admin-credentials.sh
source "${SCRIPT_DIR}/admin-credentials.sh"
# shellcheck source=scripts/e2e/_lib/user-teams.sh
source "${SCRIPT_DIR}/_lib/user-teams.sh"

trap 'clean_user_teams "$?"' EXIT

header "Setup"
require_edge_journey
login_admin
login_user "${E2E_TEST_EMAIL_2:-test2@clerum.io}"
MEMBER_SESSION="$USER_SESSION"
MEMBER_ID="$USER_ID"
MEMBER_EMAIL="${E2E_TEST_EMAIL_2:-test2@clerum.io}"
login_user "${E2E_TEST_EMAIL:-test@clerum.io}"

header "Creation"
api POST "${EDGE_BASE}/team" "$USER_SESSION" \
  "$(jq -cn --arg name "e2e-team-$(date +%s)-${RANDOM}" '{name: $name}')"
expect_status 201 "POST /team"
TEAM="$(field .team.id)"
[ -n "$TEAM" ] || die "POST /team gave no team"
CREATED_TEAMS+=("$TEAM")
# Not expect_body: on failure it would print the token.
if jq -e 'keys == ["team"] and .team.role == "admin"' >/dev/null <<<"$HTTP_BODY"; then
  ok "the answer is the team, without a session"
else
  fail "the answer has other fields than the team"
fi
add_member "$TEAM" "$MEMBER_ID" member
TEAM_URL="${EDGE_BASE}/teams/${TEAM}"

header "The admin"
api GET "$TEAM_URL" "$USER_SESSION"
expect_status 200 "GET /teams/:teamId"
expect_body "the caller is its admin" '.team.id == $id and .team.role == "admin"' --arg id "$TEAM"

NEW_NAME="e2e-renamed-$(date +%s)-${RANDOM}"
api PUT "${TEAM_URL}/name" "$USER_SESSION" "$(jq -cn --arg name "$NEW_NAME" '{name: $name}')"
expect_status 200 "PUT /teams/:teamId/name"
api GET "$TEAM_URL" "$USER_SESSION"
expect_body "the team has the new name" '.team.name == $name' --arg name "$NEW_NAME"

api GET "${TEAM_URL}/directory/search?q=$(jq -rn --arg q "$MEMBER_EMAIL" '$q | @uri')" "$USER_SESSION"
expect_status 200 "GET /teams/:teamId/directory/search"
expect_body "the search finds the member" '[.items[] | .. | strings | select(. == $email)] != []' \
  --arg email "$MEMBER_EMAIL"

# Without a registration service the invitation is authorized but cannot be sent.
api POST "${TEAM_URL}/members/invite" "$USER_SESSION" \
  "$(jq -cn --arg email "e2e-invited-${RANDOM}@example.invalid" '{email: $email, role: "member"}')"
if [ "$HTTP_STATUS" = 201 ] || [[ "$(field .error)" == member_registration_* ]]; then
  ok "POST /teams/:teamId/members/invite → ${HTTP_STATUS}"
else
  fail "POST /teams/:teamId/members/invite → HTTP ${HTTP_STATUS}: ${HTTP_BODY}"
fi

header "A plain member"
api GET "$TEAM_URL" "$MEMBER_SESSION"
expect_status 200 "GET /teams/:teamId"
api PUT "${TEAM_URL}/name" "$MEMBER_SESSION" '{"name":"must-not-apply"}'
expect_status 403 "PUT /teams/:teamId/name"
api POST "${TEAM_URL}/members/invite" "$MEMBER_SESSION" \
  '{"email":"must-not-apply@example.invalid","role":"member"}'
expect_status 403 "POST /teams/:teamId/members/invite"
api DELETE "${TEAM_URL}/members/${USER_ID}" "$MEMBER_SESSION"
expect_status 403 "DELETE /teams/:teamId/members/:userId"

header "Roles and removal"
api PATCH "${TEAM_URL}/members/${MEMBER_ID}/role" "$USER_SESSION" '{"role":"inviter"}'
expect_status 200 "PATCH /teams/:teamId/members/:userId/role"
api GET "$TEAM_URL" "$MEMBER_SESSION"
expect_body "the member is now an inviter" '.team.role == "inviter"'
api PATCH "${TEAM_URL}/members/${USER_ID}/role" "$USER_SESSION" '{"role":"member"}'
expect_status 400 "PATCH of the caller's own role"
api DELETE "${TEAM_URL}/members/${MEMBER_ID}" "$USER_SESSION"
expect_status 200 "DELETE /teams/:teamId/members/:userId"
api GET "$TEAM_URL" "$MEMBER_SESSION"
expect_status 403 "GET /teams/:teamId once removed"

header "Team ids"
api GET "${EDGE_BASE}/teams/$(tr '[:lower:]' '[:upper:]' <<<"$TEAM")" "$USER_SESSION"
expect_status 400 "a team id in uppercase"
api GET "${EDGE_BASE}/teams/00000000-0000-4000-8000-000000000000" "$USER_SESSION"
expect_status 403 "a team that does not exist"

print_results
