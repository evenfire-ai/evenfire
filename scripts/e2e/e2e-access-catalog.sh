#!/usr/bin/env bash
# The access catalog of a user in two teams, through the public path: External REST,
# the profile gateway and control-api.
#
# Checks that it contains what each team gives, the same with a session of either
# team; that a request for some sections gets only those; and that leaving a team
# takes away what only that team gave.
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
#   E2E_TEST_EMAIL             (default: test@clerum.io)
#   E2E_HOST_REF               an existing Host (default: chatllm)
#   E2E_CONTEXT_ID             an existing Context (default: context1)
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

HOST_REF="${E2E_HOST_REF:-chatllm}"
CONTEXT_ID="${E2E_CONTEXT_ID:-context1}"
HEADERS_FILE="$(mktemp)"
cleanup() {
  local status=$?
  rm -f "$HEADERS_FILE"
  clean_user_teams "$status"
}
trap cleanup EXIT

header "Setup"
require_edge_journey
login_admin
login_user "${E2E_TEST_EMAIL:-test@clerum.io}"
create_team "$USER_ID" member
TEAM_A="$TEAM_ID"
create_team "$USER_ID" member
TEAM_B="$TEAM_ID"
for team in "$TEAM_A" "$TEAM_B"; do
  admin PUT "/teams/${team}/agents" \
    "$(jq -cn --arg host "$HOST_REF" '{agentNames: [$host], expectedCurrentAgentNames: []}')"
done
admin PUT "/teams/${TEAM_B}/contexts" "$(jq -cn --arg id "$CONTEXT_ID" '{contextIds: [$id]}')"
ok "user ${USER_ID} is in teams ${TEAM_A} and ${TEAM_B}"

# session_of <team> → TEAM_SESSION
session_of() {
  api POST "${EDGE_BASE}/me/switch-team" "$USER_SESSION" "$(jq -cn --arg id "$1" '{teamId: $id}')"
  TEAM_SESSION="$(field .token)"
  [ -n "$TEAM_SESSION" ] || die "switch-team → HTTP ${HTTP_STATUS}"
}

catalog() { api GET "${EDGE_BASE}/me/access/catalog${2:-}" "$1" '' -D "$HEADERS_FILE"; }

# expect_access <section> <key> <value> <jq predicate on .access>
expect_access() {
  expect_body "$1 has $3 with $4" \
    "[.sections[\$section].items[] | select(.[\$key] == \$value) | .access.teams | map(.teamId) | $4] == [true]" \
    --arg section "$1" --arg key "$2" --arg value "$3" --arg a "$TEAM_A" --arg b "$TEAM_B"
}

header "The union of both teams"
session_of "$TEAM_A"
SESSION_A="$TEAM_SESSION"
session_of "$TEAM_B"
SESSION_B="$TEAM_SESSION"
catalog "$SESSION_A"
expect_status 200 "GET /me/access/catalog with a session of team A"
if grep -qi '^cache-control:[[:space:]]*no-store' "$HEADERS_FILE"; then
  ok "the answer is not cacheable"
else
  fail "the answer has no Cache-Control: no-store"
fi
expect_body "every section is ok" '[.sections[].status] == ["ok", "ok", "ok", "ok", "ok"]'
# shellcheck disable=SC2016 # $a and $b are jq variables.
{
  expect_access hosts name "$HOST_REF" '(index($a) != null and index($b) != null)'
  expect_access contexts id "$CONTEXT_ID" '(index($a) == null and index($b) != null)'
  expect_body "both teams have a name" \
    '[.teams[] | select(.id == $a or .id == $b) | .name | length > 0] == [true, true]' \
    --arg a "$TEAM_A" --arg b "$TEAM_B"
}
CATALOG_A="$(jq -S . <<<"$HTTP_BODY")"
catalog "$SESSION_B"
expect_status 200 "GET /me/access/catalog with a session of team B"
if [ "$(jq -S . <<<"$HTTP_BODY")" = "$CATALOG_A" ]; then
  ok "the team of the session changes nothing"
else
  fail "the catalog differs with a session of team B: ${HTTP_BODY}"
fi

header "Sections"
catalog "$SESSION_A" '?sections=apps,hosts'
expect_status 200 "sections=apps,hosts"
expect_body "only those two are read" \
  '.sections | map_values(.status) == {hosts: "ok", contexts: "not_requested", connectors: "not_requested", apps: "ok", workflows: "not_requested"}'
for query in '?sections=' '?sections=agents'; do
  catalog "$SESSION_A" "$query"
  expect_status 400 "$query"
  expect_body "${query} is invalid_sections" '.error == "invalid_sections"'
done

header "Leaving team B"
admin DELETE "/teams/${TEAM_B}/members/${USER_ID}"
catalog "$SESSION_A"
expect_status 200 "GET /me/access/catalog"
# shellcheck disable=SC2016 # $a and $b are jq variables.
{
  expect_access hosts name "$HOST_REF" '(index($a) != null and index($b) == null)'
  expect_body "nothing of team B is left" '[.. | strings | select(. == $b)] == []' --arg b "$TEAM_B"
}

print_results
