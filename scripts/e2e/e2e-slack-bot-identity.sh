#!/usr/bin/env bash
# Slack bot identity lane: two Slack agent apps in one workspace, both bound to
# one Host, receive the same channel messages. No replayed message is in a
# one-to-one DM or is only a mention, and the one thread reply (scenario M2)
# mentions bot A, so the reader hands a person's message (or edit) to a bot
# when its text mentions that bot in any position or is a text approval
# command, and ignores it otherwise. The reader does not read the channels'
# stored replyOnlyWhenMentioned, which lane-objects.cjs still sets to true.
# A fake Slack provider pod replays recorded Events API envelopes to the
# approval reader's two Slack target routes and the lane checks which bot each
# message reaches:
#   - the reader's HTTP answer to every delivery (recorded by the fake pod);
#   - channel-reader's `Provider Event:` and `Duplicate provider message
#     ignored` lines for this run's event ids, read with the literal context:
#     each scenario's `accepted:` duplicate lines (a twin hand-off of a message
#     channel-reader already accepted) match its expectAcceptDuplicates, and a
#     `provider:` duplicate line is red.
# The lane sets up no pending approval and asserts nothing about channel-reader's
# approval-command mention gate: `Provider Event:` is logged before that gate
# runs. channel-reader/src/__tests__/approvalCommandMention.test.ts covers it.
# Context read (PR11): before channel-reader forwards a mention to mcp-host it
# reads the channel or thread from Slack, asks mcp-host to classify the
# senders and looks up the rest with users.info; a failed read is answered in
# Slack and the message is not forwarded. It then asks Slack for the names of
# the people, apps and channels the model will read (users.info,
# conversations.info), and forwards names instead of Slack codes. The fake answers those reads from
# `context` in envelopes.json (the identity scenarios' channel has an empty
# history, so their mentions forward with an empty context), and the preload
# also logs a `[lane-witness]` line for each classification call and each
# forward with mcp-host's HTTP status and the context's shape. Scenarios M1-M4
# run in their own channels: M1 a channel of mixed senders (members, guests,
# Slack Connect, deleted, unknown, bots), M2 a thread, M3 55 unknown senders
# (at most 50 users.info lookups, newest first), M4 a
# history read refused with missing_scope (named failure reply, no forward).
# After the Provider Event wait, the lane waits up to $CONTEXT_WAIT_SECONDS for
# each context scenario's terminal line (its forwards, or its failure reply)
# and fails the run (exit 2) when the deadline passes. evaluate.cjs checks the
# forwards, contexts, names, Slack reads, users.info lookups and replies per scenario
# from channel-reader's and the fake pod's logs.
# control-api is pointed at the fake pod through WORKFLOW_APPROVAL_SLACK_API_ROOT
# for the run, so auth.test resolves each app's bot identity and scopes, and
# users.info gives the sender's email. channel-reader has no such setting, and it
# answers 503 to a hand-off whose Slack adapter is not connected, so its Slack
# Web API calls are pointed at the fake pod with a Node preload
# (slack-api-redirect.mjs) in NODE_OPTIONS of ConfigMap
# clerum-channel-reader-config. The key is added before the lane's channels
# exist and is the first thing the exit trap removes. A channel-reader pod reads
# that ConfigMap only when it starts; the pod of another Host that started during
# the run would keep the preload until its next restart. A channel-reader pod
# without the preload that sees a lane channel (the one the run replaces, or one
# that starts while the trap deletes the channels) can call slack.com with the
# tokens generated for the run; the verdict reads only the pod that replaced it.
# The preload redirects every Slack Web API call of the pod, not only those of
# the lane's two apps; file downloads still go to Slack. Another Slack channel
# bound to the same Host sends its bot token to the fake pod, which refuses it
# without logging it, and that channel has no connected adapter until cleanup.
# While control-api points at the fake, each Slack call it makes through that
# setting goes there with the bot token of the Slack channel the call is for,
# which can be a channel bound to any Host. Those calls are:
#   - the startup report at every control-api start (auth.test for each Slack
#     channel);
#   - the one-app check of a save that makes a channel with Slack on start
#     using a bot token: a create or a credentials PUT that sends a Slack bot
#     token to such a channel, and a create or a settings save that turns
#     Slack on over a stored credentials Secret (auth.test for that token and
#     for the stored token of each other Slack channel of the namespace); no
#     other save runs it;
#   - the approval reader's verify-signature route (auth.test, for a request
#     that needs the bot's user id and finds none cached, and users.info for the
#     ids named in a thread the bot follows alone);
#   - the sender email lookup (auth.test, then users.info);
#   - the admin slack-email-permission route (auth.test);
#   - the approval reader's send-message and update-message routes of a Slack
#     target (chat.postMessage and chat.update);
#   - the approval notification delivery worker (conversations.open and
#     chat.postMessage).
# The preconditions do not look for other Slack channels.
#
# Email link: the fixture's human (workspace.humanUserId) has the email of
# workspace.users, which must belong to exactly one active Evenfire user (the T2
# seed's admin). The lane names that user in the access of each lane channel; the
# user must already have the agent $HOST_REF, directly or through a team, which
# the lane does not check. channel-reader authorizes each handed-off message, so
# control-api links that Slack account to the user by email, which it does only
# for a user who may use the receiving channel. After the replay the lane reads
# the account's active identity from control-postgres and requires origin
# `email`; the value is kept in <run dir>/email-link.txt. Before the run the lane
# refuses a profile that already holds an identity or a remembered sender of the
# fixture's team, and on exit it deletes that team's identities, remembered
# senders and projected account rows. A remembered sender is a row of
# external_channel_unmatched_senders: control-api writes one for a sender whose
# email lookup linked nobody, also when the matched user may not use the channel.
#
# Runs as the T2 user-facing health command of a branch-owned profile:
#   make minikube-t2-slack-bot-identity
# Everything the lane creates or changes is restored by its exit trap, and the
# control-api and channel-reader rollouts are Ready again before it returns.
# The trap's own lines and its kubectl output are kept in
# <run dir>/cleanup.log, so they survive a closed stdout or stderr.
#
# Exit codes: 0 every scenario green and the account linked by email; 1 a
# scenario is red or the account is not linked by email; 2 harness or
# precondition failure (including a failed cleanup or a failed database read).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
LANE_DIR="$SCRIPT_DIR/fake-slack-provider"
# shellcheck source=scripts/e2e/e2e-lib.sh
source "$SCRIPT_DIR/e2e-lib.sh"

CHANNELS_NS=channels
CONTROL_PLANE_NS=control-plane
HOST_REF=chatllm
CHANNEL_READER="channel-reader-${HOST_REF}"
CHANNEL_READER_SELECTOR="app=channel-reader,clerum.io/host=${HOST_REF}"
CONTROL_API=control-api
READER_SERVICE=workflow-approval-request-reader
READER_PORT=8098
FAKE=fake-slack-provider
FAKE_PORT=8080
FAKE_APPS_SECRET=fake-slack-provider-apps
LANE_CHANNELS="lane-slack-a lane-slack-b"
SLACK_ROOT_ENV=WORKFLOW_APPROVAL_SLACK_API_ROOT
POSTGRES=deployment/control-postgres
# The minikube overlay's control-api connection string names this role and
# database (deploy/overlays/minikube/configmaps/control-api-config.yaml); the
# seed scripts read control-postgres the same way
# (scripts/minikube/seed-sandbox-ui-test-data.sh).
PSQL_ARGS=(psql -U postgres -d profiles -tA -v ON_ERROR_STOP=1 -c)
EMAIL_LINK_WAIT_SECONDS=30
READER_CONFIG=clerum-channel-reader-config
READER_CONFIG_JSONPATH='jsonpath={.data.NODE_OPTIONS}'
READER_CONFIG_REMOVE='{"data":{"NODE_OPTIONS":null}}'
ROLLOUT_TIMEOUT=120s
# The exit trap must finish inside T2's 300-second kill grace. Every kubectl
# call of cleanup runs through cleanup_step, under a cap that ends it with KILL,
# and no attempt starts once the 265-second budget is spent. An attempt ends at
# most 1 s after its limit and the revision wait sleeps at most 3 s past the
# budget, so cleanup ends at most 270 s after it starts, whatever signals arrive.
# The channel-reader ConfigMap step runs first, so no other step can use up its
# time.
CLEANUP_BUDGET_SECONDS=265
CLEANUP_ROLLOUT_TIMEOUT=90s
CLEANUP_DELETE_TIMEOUT=20s
CLEANUP_REVISION_SECONDS=30
HANDOFF_READY_SECONDS=120
LOG_WAIT_SECONDS=90
LOG_SETTLE_SECONDS=10
CONTEXT_WAIT_SECONDS=120

DRY_RUN=false

usage() {
  cat <<'USAGE'
usage: e2e-slack-bot-identity.sh [--dry-run]

Environment (all required):
  KUBECONTEXT                        generated branch-scoped context (clerum-<name>-<8hex>)
  MINIKUBE_PROFILE                   must equal KUBECONTEXT
  T2_HEALTHCHECK_KILL_GRACE_SECONDS  must be 300 (the exit trap restores control-api,
                                     the channels, channel-reader and its ConfigMap
                                     within it)
  SLACK_LANE_EVIDENCE_DIR            existing absolute directory; each run writes a
                                     run-<UTC stamp> subdirectory there

--dry-run validates the environment and the lane files, prints the plan and
exits without any cluster call.
USAGE
}

die() {
  echo "FAIL: $*" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=true ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

validate_environment() {
  [ -n "${KUBECONTEXT:-}" ] || die 'KUBECONTEXT is required'
  is_branch_scoped_e2e_context "$KUBECONTEXT" ||
    die "KUBECONTEXT '$KUBECONTEXT' is not a generated branch-scoped context"
  [ "${MINIKUBE_PROFILE:-}" = "$KUBECONTEXT" ] || die 'MINIKUBE_PROFILE must equal KUBECONTEXT'
  [ "${T2_HEALTHCHECK_KILL_GRACE_SECONDS:-}" = 300 ] ||
    die 'T2_HEALTHCHECK_KILL_GRACE_SECONDS must be 300; use make minikube-t2-slack-bot-identity'
  case "${SLACK_LANE_EVIDENCE_DIR:-}" in
    /*) ;;
    *) die 'SLACK_LANE_EVIDENCE_DIR must be an absolute path' ;;
  esac
  [ -d "$SLACK_LANE_EVIDENCE_DIR" ] || die "SLACK_LANE_EVIDENCE_DIR does not exist: $SLACK_LANE_EVIDENCE_DIR"
  command -v node >/dev/null 2>&1 || die 'node is required on PATH'
  local file
  for file in server.cjs envelopes.json evaluate.cjs lane-objects.cjs manifests.yaml \
    slack-api-redirect.mjs reader-preload.cjs; do
    [ -f "$LANE_DIR/$file" ] || die "missing lane file $LANE_DIR/$file"
  done
  read_fixture_identity
}

# read_fixture_identity: sets FIXTURE_TEAM, FIXTURE_USER and FIXTURE_EMAIL from
# envelopes.json (workspace.teamId, workspace.humanUserId and that user's email
# in workspace.users). Each value must match a narrow pattern, because the lane
# writes them into SQL.
read_fixture_identity() {
  local values team_re='^T[A-Z0-9]+$' user_re='^U[A-Z0-9]+$' email_re='^[a-z0-9._-]+@[a-z0-9.-]+$'
  values="$(node -e 'const w=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).workspace;const u=(w.users||{})[w.humanUserId]||{};console.log([w.teamId,w.humanUserId,u.email].join(" "))' \
    "$LANE_DIR/envelopes.json")" || die "cannot read the fixture identity from $LANE_DIR/envelopes.json"
  FIXTURE_TEAM='' FIXTURE_USER='' FIXTURE_EMAIL=''
  read -r FIXTURE_TEAM FIXTURE_USER FIXTURE_EMAIL <<<"$values"
  [[ "$FIXTURE_TEAM" =~ $team_re ]] || die "envelopes.json workspace.teamId '$FIXTURE_TEAM' is not a Slack team id"
  [[ "$FIXTURE_USER" =~ $user_re ]] || die "envelopes.json workspace.humanUserId '$FIXTURE_USER' is not a Slack user id"
  [[ "$FIXTURE_EMAIL" =~ $email_re ]] ||
    die "envelopes.json workspace.users gives $FIXTURE_USER no lowercase email ('$FIXTURE_EMAIL')"
}

expected_provider_events() {
  node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let n=0;for(const s of f.scenarios)n+=s.expectProviderEvents;if(!(n>0))throw new Error("fixture expects no Provider Event line");console.log(n)' \
    "$LANE_DIR/envelopes.json"
}

# The Slack user name of each fixture app, one per line.
expected_bot_names() {
  node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const n=Object.values(f.apps).map(a=>a.userName);if(!n.length||n.some(v=>!/^[a-z0-9_]+$/.test(v)))throw new Error("fixture names no usable app userName");console.log(n.join("\n"))' \
    "$LANE_DIR/envelopes.json"
}

print_plan() {
  cat <<PLAN
context: $KUBECONTEXT
evidence: $SLACK_LANE_EVIDENCE_DIR/run-<UTC stamp>
create in $CHANNELS_NS: ConfigMap and Secret $FAKE*, Deployment and Service $FAKE,
  CommunicationChannels $LANE_CHANNELS on Host $HOST_REF with their credentials Secrets
create NetworkPolicies from $LANE_DIR/manifests.yaml ($CHANNELS_NS and $CONTROL_PLANE_NS)
set $SLACK_ROOT_ENV on deployment/$CONTROL_API in $CONTROL_PLANE_NS; removed on exit
add NODE_OPTIONS (Slack Web API redirect to $FAKE) to configmap $READER_CONFIG in $CHANNELS_NS; removed on exit
replay $(node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(f.scenarios.reduce((n,s)=>n+s.deliveries.length,0)+" deliveries in "+f.scenarios.length+" scenarios")' "$LANE_DIR/envelopes.json")
expect $(expected_provider_events) Provider Event line(s) in $CHANNEL_READER
read $POSTGRES in $CONTROL_PLANE_NS: refuse identities or remembered senders of Slack team $FIXTURE_TEAM
  left by an earlier run; require exactly one active user with the email $FIXTURE_EMAIL
  and read that user's id, which the access of each lane CommunicationChannel names
require Slack account $FIXTURE_USER linked to that user with origin email after the replay
  (<run dir>/email-link.txt)
delete on exit the identities, remembered senders and projected Slack account rows of team $FIXTURE_TEAM
PLAN
}

validate_environment
# The lane's only SQL. The only values substituted into it are $FIXTURE_TEAM,
# $FIXTURE_USER and $FIXTURE_EMAIL, which read_fixture_identity checked; the
# rest is this script's own text. Keywords are upper case: the tests' kubectl
# stub classes a call by its lower-case verbs. psql runs the cleanup's three
# statements of one -c string in one transaction.
SQL_LANE_ROWS="SELECT (SELECT count(*) FROM external_channel_identities WHERE provider_scope_id = '$FIXTURE_TEAM'), (SELECT count(*) FROM external_channel_unmatched_senders WHERE provider_scope_id = '$FIXTURE_TEAM')"
SQL_FIXTURE_USERS="SELECT count(*) FROM users WHERE lower(email) = lower('$FIXTURE_EMAIL') AND lifecycle_state = 'active'"
SQL_FIXTURE_USER_ID="SELECT id FROM users WHERE lower(email) = lower('$FIXTURE_EMAIL') AND lifecycle_state = 'active'"
SQL_EMAIL_LINK="SELECT i.origin FROM external_channel_identities i JOIN users u ON u.id = i.user_id WHERE i.medium = 'slack' AND i.provider_scope_id = '$FIXTURE_TEAM' AND i.provider_account_id = '$FIXTURE_USER' AND i.disabled_at IS NULL AND lower(u.email) = lower('$FIXTURE_EMAIL')"
SQL_CLEANUP="DELETE FROM external_channel_identities WHERE provider_scope_id = '$FIXTURE_TEAM'; DELETE FROM external_channel_unmatched_senders WHERE provider_scope_id = '$FIXTURE_TEAM'; DELETE FROM workflow_approval_medium_accounts WHERE medium = 'slack' AND provider_workspace_id = '$FIXTURE_TEAM' AND projected"
if [ "$DRY_RUN" = true ]; then
  print_plan
  echo 'dry run: no cluster call made'
  exit 0
fi

require_safe_kube_context || exit 2

RUN_EPOCH="$(date +%s)"
RUN_DIR="$SLACK_LANE_EVIDENCE_DIR/run-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir "$RUN_DIR" || die "cannot create $RUN_DIR"
EXPECTED_TOTAL="$(expected_provider_events)" ||
  die 'cannot read the expected Provider Event count from envelopes.json'
BOT_NAMES="$(expected_bot_names)" || die 'cannot read the app user names from envelopes.json'
FAKE_ORIGIN="http://${FAKE}.${CHANNELS_NS}.svc.cluster.local:${FAKE_PORT}"
READER_ORIGIN="http://${READER_SERVICE}.${CHANNELS_NS}.svc.cluster.local:${READER_PORT}"

CREATED_OBJECTS=false
CREATED_MANIFESTS=false
CONTROL_API_PATCHED=false
DB_ROWS_POSSIBLE=false
READER_CONFIG_PATCHED=false
READER_CONFIG_FIX="kubectl --context $KUBECONTEXT -n $CHANNELS_NS patch configmap $READER_CONFIG --type=merge -p '$READER_CONFIG_REMOVE'"
READER_PODS_FIX="kubectl --context $KUBECONTEXT -n $CHANNELS_NS delete pod -l app=channel-reader"
revision_before=''
cleanup_signal=0
cleanup_deadline=0
pipe_exit=''
CLEANUP_LABEL=''
CONTROL_API_ROOT_JSONPATH="jsonpath={.spec.template.spec.containers[?(@.name==\"$CONTROL_API\")].env[?(@.name==\"$SLACK_ROOT_ENV\")].value}"
CHANNEL_READER_REVISION_JSONPATH='jsonpath={.spec.template.metadata.annotations.clerum\.io/credentials-revision}'

control_api_slack_root() {
  kctl -n "$CONTROL_PLANE_NS" get deployment "$CONTROL_API" -o "$CONTROL_API_ROOT_JSONPATH"
}

# db_read <sql>: one read of control-postgres; prints the unaligned rows.
db_read() {
  kctl -n "$CONTROL_PLANE_NS" exec "$POSTGRES" -- "${PSQL_ARGS[@]}" "$1"
}

# cleanup_say <text>: one line of cleanup output. It is appended to cleanup.log
# and written to stderr; a failed write to stderr (its reader is gone) is
# ignored, because cleanup.log keeps the line.
cleanup_say() {
  printf '%s\n' "$*" >>"$RUN_DIR/cleanup.log"
  printf '%s\n' "$*" >&2 2>/dev/null || :
}

# cleanup_label <kubectl args...>: sets CLEANUP_LABEL to "kubectl <verb> <kind>"
# without a subshell, which would run without cleanup's signal handlers.
cleanup_label() {
  local verb kind
  if [ "$1" = -n ]; then
    shift 2
  fi
  case "$1" in
    set | rollout)
      verb="$1 $2"
      kind=$3
      ;;
    *)
      verb=$1
      kind=$2
      ;;
  esac
  if [ "$kind" = -f ]; then
    kind="-f ${3##*/}"
  fi
  CLEANUP_LABEL="kubectl $verb $kind"
}

# cleanup_step <cap seconds> <out> <kubectl args...>: runs one kubectl call of
# cleanup, at most twice, and returns its status.
#   - Each attempt is limited to min(cap, seconds left of cleanup's budget); an
#     attempt that would get no time is not started (status 124).
#   - The call is kctl's command line, exec'd in a background subshell so its pid
#     is kubectl's. It is polled once a second and measured with SECONDS; at the
#     limit it is ended with KILL (status 124).
#   - <out> is `log` (both streams appended to cleanup.log) or a file that
#     receives stdout (stderr is appended to cleanup.log).
#   - A call that ends with a status other than 0 while cleanup's handler noted
#     a signal is run once more. The exit status alone never decides that: the
#     runner sends one graceful signal, which ends some calls with their own
#     status (a rollout) and is ignored by others.
# shellcheck disable=SC2329 # Invoked by cleanup.
cleanup_step() {
  local cap=$1 out=$2 attempt=0 limit start pid status
  shift 2
  local cmd=("$KUBECTL_BIN")
  if [ -n "$E2E_KUBECONTEXT" ]; then
    cmd+=(--context "$E2E_KUBECONTEXT")
  fi
  cmd+=("$@")
  cleanup_label "$@"
  while :; do
    attempt=$((attempt + 1))
    limit=$((cleanup_deadline - SECONDS))
    if [ "$cap" -lt "$limit" ]; then
      limit=$cap
    fi
    if [ "$limit" -le 0 ]; then
      cleanup_say "cleanup: no budget left for $CLEANUP_LABEL"
      return 124
    fi
    cleanup_signal=0
    if [ "$out" = log ]; then
      (exec "${cmd[@]}") >>"$RUN_DIR/cleanup.log" 2>&1 &
    else
      (exec "${cmd[@]}") >"$out" 2>>"$RUN_DIR/cleanup.log" &
    fi
    pid=$!
    start=$SECONDS
    # A trapped signal makes `wait` return early while the call still runs, so
    # the call's status is read only once its pid is gone.
    while kill -0 "$pid" 2>/dev/null; do
      if [ $((SECONDS - start)) -ge "$limit" ]; then
        kill -KILL "$pid" 2>/dev/null
        wait "$pid" 2>/dev/null
        cleanup_say "cleanup: $CLEANUP_LABEL exceeded ${limit}s"
        return 124
      fi
      sleep 1
    done
    wait "$pid"
    status=$?
    if [ "$status" -eq 0 ]; then
      return 0
    fi
    if [ "$cleanup_signal" -eq 1 ] && [ "$attempt" -eq 1 ]; then
      cleanup_say "cleanup: $CLEANUP_LABEL ended while a signal arrived; running it again"
      continue
    fi
    return "$status"
  done
}

# The EXIT trap. It restores only what this run changed: every step is gated on
# the run flag set just before the change it undoes. It survives HUP, INT, QUIT
# and TERM (noted for cleanup_step) and ignores PIPE, so a closed stdout or
# stderr cannot end it.
# shellcheck disable=SC2329 # Invoked by the EXIT trap.
cleanup() {
  local rc=$? failed=0 name config_file root_file revision_file current loop_end read_status
  trap 'cleanup_signal=1' HUP INT QUIT TERM
  trap '' PIPE
  trap - EXIT
  set +e
  cleanup_deadline=$((SECONDS + CLEANUP_BUDGET_SECONDS))
  cleanup_say 'cleanup: restoring the profile'
  if [ "$READER_CONFIG_PATCHED" = true ]; then
    # First: deleting the channels makes HCC start a new channel-reader pod, which
    # must not read the key. As for control-api below, only a read that ends with
    # status 0 and an empty value confirms the removal.
    cleanup_step 10 log -n "$CHANNELS_NS" patch configmap "$READER_CONFIG" --type=merge \
      -p "$READER_CONFIG_REMOVE" || failed=1
    config_file="$RUN_DIR/cleanup-reader-config-node-options.txt"
    if ! cleanup_step 10 "$config_file" -n "$CHANNELS_NS" get configmap "$READER_CONFIG" \
      -o "$READER_CONFIG_JSONPATH" || [ -s "$config_file" ]; then
      cleanup_say "cleanup: cannot confirm that NODE_OPTIONS was removed from configmap $READER_CONFIG; remove it with: $READER_CONFIG_FIX and restart the pods that read it: $READER_PODS_FIX"
      failed=1
    fi
  fi
  if [ "$CREATED_OBJECTS" = true ]; then
    for name in $LANE_CHANNELS; do
      cleanup_step 25 log -n "$CHANNELS_NS" delete communicationchannel "$name" \
        --ignore-not-found --timeout="$CLEANUP_DELETE_TIMEOUT" || failed=1
      cleanup_step 10 log -n "$CHANNELS_NS" delete secret "cc-${name}-credentials" --ignore-not-found || failed=1
    done
    cleanup_step 10 log -n "$CHANNELS_NS" delete secret "$FAKE_APPS_SECRET" --ignore-not-found || failed=1
  fi
  if [ "$CONTROL_API_PATCHED" = true ]; then
    cleanup_step 10 log -n "$CONTROL_PLANE_NS" set env "deployment/$CONTROL_API" -c "$CONTROL_API" \
      "${SLACK_ROOT_ENV}-" || failed=1
    cleanup_step 95 log -n "$CONTROL_PLANE_NS" rollout status "deployment/$CONTROL_API" \
      --timeout="$CLEANUP_ROLLOUT_TIMEOUT" || failed=1
    # The read goes to a file, not through $(...): a command substitution runs
    # without cleanup's handlers. Only a read that ends with status 0 and an
    # empty value confirms the removal.
    root_file="$RUN_DIR/cleanup-control-api-root.txt"
    if ! cleanup_step 10 "$root_file" -n "$CONTROL_PLANE_NS" get deployment "$CONTROL_API" \
      -o "$CONTROL_API_ROOT_JSONPATH" || [ -s "$root_file" ]; then
      cleanup_say "cleanup: cannot confirm that $SLACK_ROOT_ENV was removed from $CONTROL_API"
      failed=1
    fi
  fi
  if [ "$DB_ROWS_POSSIBLE" = true ]; then
    # The replay can have made control-api link or record the fixture's sender.
    # Only rows of the fixture's Slack team go; the preconditions refused a
    # profile that already held identities or remembered senders of that team.
    cleanup_step 20 log -n "$CONTROL_PLANE_NS" exec "$POSTGRES" -- "${PSQL_ARGS[@]}" "$SQL_CLEANUP" || failed=1
  fi
  if [ "$CREATED_MANIFESTS" = true ]; then
    cleanup_step 25 log delete -f "$LANE_DIR/manifests.yaml" --ignore-not-found \
      --timeout="$CLEANUP_DELETE_TIMEOUT" || failed=1
    cleanup_step 10 log -n "$CHANNELS_NS" delete configmap "$FAKE" --ignore-not-found || failed=1
  fi
  if [ "$CREATED_OBJECTS" = true ]; then
    # HCC patches channel-reader's credentials revision asynchronously after the
    # channels are deleted. Its value is derived from the Secrets the Host's
    # channels reference, so once the lane's channels are gone it is the pre-run
    # value: wait for that value before waiting for the rollout. The wait is
    # measured with SECONDS, so a sleep that a signal ends early does not
    # shorten it, and it never runs past cleanup's budget. cleanup_step returns
    # 124 for a read that its limit (the cap or what is left of cleanup's budget)
    # ends, with an "exceeded" line in cleanup.log, and for a read it does not
    # start because cleanup's budget is spent, with a "no budget left" line.
    # Neither gives an answer, so the file is not read after either: an ended
    # call can leave it empty or partial, and `current` keeps the value of the
    # last read that answered. After such a read the wait reads again until its
    # own bound. A spent budget means that bound has passed too, since the bound
    # is never later than cleanup's deadline, so the wait ends at once with its
    # did-not-return line. A read that fails with any other status ends the wait
    # at once.
    revision_file="$RUN_DIR/cleanup-channel-reader-revision.txt"
    loop_end=$((SECONDS + CLEANUP_REVISION_SECONDS))
    if [ "$loop_end" -gt "$cleanup_deadline" ]; then
      loop_end=$cleanup_deadline
    fi
    current=''
    while :; do
      read_status=0
      cleanup_step 5 "$revision_file" -n "$CHANNELS_NS" get deployment "$CHANNEL_READER" \
        -o "$CHANNEL_READER_REVISION_JSONPATH" || read_status=$?
      if [ "$read_status" -eq 0 ]; then
        current=''
        IFS= read -r current <"$revision_file"
        [ "$current" = "$revision_before" ] && break
      elif [ "$read_status" -ne 124 ]; then
        failed=1
        break
      fi
      if [ "$SECONDS" -ge "$loop_end" ]; then
        cleanup_say "cleanup: $CHANNEL_READER did not return to the credentials revision it had before the run (now ${current:0:12}, before the run ${revision_before:0:12})"
        failed=1
        break
      fi
      sleep 3
    done
    cleanup_step 95 log -n "$CHANNELS_NS" rollout status "deployment/$CHANNEL_READER" \
      --timeout="$CLEANUP_ROLLOUT_TIMEOUT" || failed=1
  fi
  if [ "$failed" -ne 0 ]; then
    cleanup_say 'FAIL: cleanup did not restore the profile; inspect it before the next run'
    [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ] && rc=2
  fi
  exit "$rc"
}
# Each graceful signal and SIGPIPE end the main body through a handler, so the
# EXIT trap runs and its exit code stands. The PIPE handler ignores later
# SIGPIPEs first: with stderr closed, bash 5 writes its own message there on the
# way out, and a second SIGPIPE running the handler again would skip cleanup.
# It does not exit inside its own trap: it records 141 and sends TERM to the
# shell, whose handler exits with that code. When a TERM is already pending (the
# runner closed the output and sent TERM), bash runs PIPE first; a cleanup run
# from inside the PIPE trap would leave that TERM pending, and bash 5 then makes
# every `wait` in cleanup_step return 143 for calls that ended with 0.
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 131' QUIT
trap 'trap "" PIPE; pipe_exit=141; kill -s TERM $$' PIPE
trap 'exit "${pipe_exit:-143}"' TERM

header 'Preconditions'
current_root="$(control_api_slack_root)" || die "cannot read deployment/$CONTROL_API"
[ -z "$current_root" ] ||
  die "$SLACK_ROOT_ENV is already set on $CONTROL_API; the lane owns it for the run"
# These checks all run before the lane refuses, so one refusal names every
# leftover they find, with the command that undoes it: NODE_OPTIONS, the
# channels, the Secrets and the fake's ConfigMap and Deployment. They do not look
# for the fake's Service and NetworkPolicies, which setup applies over.
reader_node_options="$(kctl -n "$CHANNELS_NS" get configmap "$READER_CONFIG" -o "$READER_CONFIG_JSONPATH")" ||
  die "cannot read configmap $READER_CONFIG"
leftovers=''
note_leftover() {
  leftovers="$leftovers
$1 $2 already exists; a previous run did not clean up. Delete it with: kubectl --context $KUBECONTEXT -n $CHANNELS_NS delete $1 $2"
}
# The key goes first: removing the channels while it is set would start a
# channel-reader pod that reads it.
if [ -n "$reader_node_options" ]; then
  leftovers="
NODE_OPTIONS is already set on configmap $READER_CONFIG; a previous run did not clean up, or another tool set it. Remove it first with: $READER_CONFIG_FIX and restart the pods that read it: $READER_PODS_FIX"
fi
for name in $LANE_CHANNELS; do
  kctl -n "$CHANNELS_NS" get communicationchannel "$name" >/dev/null 2>&1 &&
    note_leftover communicationchannel "$name"
done
kctl -n "$CHANNELS_NS" get secret "$FAKE_APPS_SECRET" >/dev/null 2>&1 &&
  note_leftover secret "$FAKE_APPS_SECRET"
for name in $LANE_CHANNELS; do
  kctl -n "$CHANNELS_NS" get secret "cc-${name}-credentials" >/dev/null 2>&1 &&
    note_leftover secret "cc-${name}-credentials"
done
kctl -n "$CHANNELS_NS" get configmap "$FAKE" >/dev/null 2>&1 &&
  note_leftover configmap "$FAKE"
kctl -n "$CHANNELS_NS" get deployment "$FAKE" >/dev/null 2>&1 &&
  note_leftover deployment "$FAKE"
# Identity rows of the fixture's Slack team exist only after a lane run, so a
# row found now is a leftover: cleanup deletes that team's rows, and a row this
# run did not make must not be deleted silently.
lane_rows="$(db_read "$SQL_LANE_ROWS")" || die "cannot read the identity rows of Slack team $FIXTURE_TEAM from $POSTGRES"
lane_identities='' lane_unmatched=''
IFS='|' read -r lane_identities lane_unmatched <<<"$lane_rows"
for count in "$lane_identities" "$lane_unmatched"; do
  case "$count" in
    '' | *[!0-9]*) die "unexpected identity row counts from $POSTGRES: '$lane_rows'" ;;
  esac
done
note_rows_leftover() {
  [ "$2" -eq 0 ] || leftovers="$leftovers
$2 row(s) of $1 for Slack team $FIXTURE_TEAM already exist; a previous run did not clean up. Delete them with: kubectl --context $KUBECONTEXT -n $CONTROL_PLANE_NS exec $POSTGRES -- ${PSQL_ARGS[*]} \"DELETE FROM $1 WHERE provider_scope_id = '$FIXTURE_TEAM'\""
}
note_rows_leftover external_channel_identities "$lane_identities"
note_rows_leftover external_channel_unmatched_senders "$lane_unmatched"
[ -z "$leftovers" ] || die "the profile holds objects from an earlier run:$leftovers"
fixture_users="$(db_read "$SQL_FIXTURE_USERS")" || die "cannot read the users with the fixture email from $POSTGRES"
[ "$fixture_users" = 1 ] ||
  die "exactly one active Evenfire user must have the fixture email $FIXTURE_EMAIL, found '$fixture_users'; the lane creates no user"
fixture_user_id="$(db_read "$SQL_FIXTURE_USER_ID")" || die "cannot read the id of the fixture user from $POSTGRES"
fixture_user_id_re='^[0-9a-f-]{36}$'
[[ "$fixture_user_id" =~ $fixture_user_id_re ]] ||
  die "unexpected id of the fixture user from $POSTGRES: '$fixture_user_id'"
kctl -n "$CHANNELS_NS" rollout status "deployment/$CHANNEL_READER" --timeout="$ROLLOUT_TIMEOUT" ||
  die "$CHANNEL_READER is not Ready before the run"
revision_before="$(kctl -n "$CHANNELS_NS" get deployment "$CHANNEL_READER" -o jsonpath='{.spec.template.metadata.annotations.clerum\.io/credentials-revision}')" ||
  die "cannot read deployment/$CHANNEL_READER"
fake_image="$(awk '$1 == "image:" { print $2; exit }' "$LANE_DIR/manifests.yaml")" ||
  die "cannot read $LANE_DIR/manifests.yaml"
[ -n "$fake_image" ] || die 'manifests.yaml names no image'
running_images="$(kctl get pods -A -o jsonpath='{range .items[*]}{range .spec.containers[*]}{.image}{"\n"}{end}{end}')" ||
  die 'cannot list the images running in the cluster'
printf '%s\n' "$running_images" | grep -Fx "$fake_image" >/dev/null ||
  die "no pod in the cluster runs $fake_image; the lane does not pull new images"
ok "preconditions hold on $KUBECONTEXT"

# The channels are created last: they make HCC roll channel-reader, and the new
# pod calls auth.test once at start-up, so by then the fake pod must answer, the
# NetworkPolicies must allow the call and the preload must be in the ConfigMap.
# The Secrets alone roll nothing: HCC hashes only Secrets that a channel names.
header 'Setup'
CREATED_OBJECTS=true
node "$LANE_DIR/lane-objects.cjs" "$LANE_DIR/envelopes.json" "$CHANNELS_NS" "$HOST_REF" "$READER_ORIGIN" \
  "$fixture_user_id" secrets |
  kctl create -f - >/dev/null ||
  die 'cannot create the Secrets of the lane channels'
CREATED_MANIFESTS=true
# The fake shifts the context messages it serves with the epoch the replay uses.
printf '{"runEpoch":%s}\n' "$RUN_EPOCH" >"$RUN_DIR/run.json" || die "cannot write $RUN_DIR/run.json"
kctl -n "$CHANNELS_NS" create configmap "$FAKE" \
  --from-file=server.cjs="$LANE_DIR/server.cjs" \
  --from-file=envelopes.json="$LANE_DIR/envelopes.json" \
  --from-file=run.json="$RUN_DIR/run.json" >/dev/null ||
  die "cannot create configmap $FAKE"
kctl apply -f "$LANE_DIR/manifests.yaml" >/dev/null || die "cannot apply $LANE_DIR/manifests.yaml"
CONTROL_API_PATCHED=true
kctl -n "$CONTROL_PLANE_NS" set env "deployment/$CONTROL_API" -c "$CONTROL_API" \
  "${SLACK_ROOT_ENV}=${FAKE_ORIGIN}/api" >/dev/null ||
  die "cannot set $SLACK_ROOT_ENV on $CONTROL_API"
kctl -n "$CHANNELS_NS" rollout status "deployment/$FAKE" --timeout="$ROLLOUT_TIMEOUT" ||
  die "$FAKE did not become Ready"
kctl -n "$CONTROL_PLANE_NS" rollout status "deployment/$CONTROL_API" --timeout="$ROLLOUT_TIMEOUT" ||
  die "$CONTROL_API did not roll out with $SLACK_ROOT_ENV"
[ "$(control_api_slack_root)" = "${FAKE_ORIGIN}/api" ] || die "$SLACK_ROOT_ENV was not applied"
reader_config_patch="$(node "$LANE_DIR/reader-preload.cjs" patch "$FAKE_ORIGIN")" ||
  die 'cannot render the channel-reader preload'
READER_CONFIG_PATCHED=true
kctl -n "$CHANNELS_NS" patch configmap "$READER_CONFIG" --type=merge -p "$reader_config_patch" >/dev/null ||
  die "cannot add NODE_OPTIONS to configmap $READER_CONFIG"
node "$LANE_DIR/lane-objects.cjs" "$LANE_DIR/envelopes.json" "$CHANNELS_NS" "$HOST_REF" "$READER_ORIGIN" \
  "$fixture_user_id" channels |
  kctl create -f - >/dev/null ||
  die 'cannot create the lane channels'
ok "$FAKE is Ready; $CONTROL_API and $CHANNEL_READER point at it"

# The new channels change channel-reader's credentials revision, so HCC rolls
# it. Wait until the Deployment carries a new revision and a Ready pod of that
# revision logs that its hand-off server listens and that each fixture app
# connected to the fake pod: a new hand-off for an app without a connected
# adapter is answered 503 channel_reader_retry. A second roll or channel-reader's own watch
# can still connect a missing app, so the wait does not fail before its deadline.
# A log read that fails only fails its pass. The deadline is measured with
# SECONDS and checked before each pass, so slow passes cannot extend it; a pass
# that starts before the deadline runs to its end (at most the 10 s rollout
# timeout, the reads and the 5 s sleep).
settle_log="$RUN_DIR/channel-reader-settle.log"
# missing_bots: prints ` <name>` for each fixture app without a connect line in
# the settle log.
missing_bots() {
  local name
  for name in $BOT_NAMES; do
    grep -Fx "[Slack] Connected as @$name" "$settle_log" >/dev/null || printf ' %s' "$name"
  done
}
channel_reader_pod=''
listening_pod=''
missing=''
settle_end=$((SECONDS + HANDOFF_READY_SECONDS))
while [ "$SECONDS" -lt "$settle_end" ]; do
  listening_pod=''
  if kctl -n "$CHANNELS_NS" rollout status "deployment/$CHANNEL_READER" --timeout=10s >/dev/null 2>&1; then
    pod="$(ready_pod_name "$CHANNELS_NS" "$CHANNEL_READER_SELECTOR" || true)"
    revision="$(kctl -n "$CHANNELS_NS" get deployment "$CHANNEL_READER" -o jsonpath='{.spec.template.metadata.annotations.clerum\.io/credentials-revision}')" ||
      die "cannot read deployment/$CHANNEL_READER"
    if [ -n "$pod" ] && [ -n "$revision" ] && [ "$revision" != "$revision_before" ] &&
      [ "$(kctl -n "$CHANNELS_NS" get pod "$pod" -o jsonpath='{.metadata.annotations.clerum\.io/credentials-revision}')" = "$revision" ] &&
      kctl -n "$CHANNELS_NS" logs "$pod" >"$settle_log" &&
      grep 'Channel-reader handoff server listening' "$settle_log" >/dev/null; then
      listening_pod="$pod"
      missing="$(missing_bots)"
      if [ -z "$missing" ]; then
        channel_reader_pod="$pod"
        break
      fi
    fi
  fi
  sleep 5
done
if [ -n "$listening_pod" ] && [ -z "$channel_reader_pod" ]; then
  die "$CHANNEL_READER settled on $listening_pod but its Slack adapters did not connect to $FAKE: no '[Slack] Connected as' line for$missing; slack_connect_failed lines: $(grep -c slack_connect_failed "$settle_log" || true). New hand-offs for them would be answered 503 channel_reader_retry. Log: $settle_log"
fi
[ -n "$channel_reader_pod" ] || die "$CHANNEL_READER did not settle with the lane channels in ${HANDOFF_READY_SECONDS}s"
restarts_before="$(kctl -n "$CHANNELS_NS" get pod "$channel_reader_pod" -o jsonpath='{.status.containerStatuses[0].restartCount}')" ||
  die "cannot read the restart count of $channel_reader_pod"
ok "$CHANNEL_READER settled on $channel_reader_pod"

header 'Replay'
fake_pod="$(ready_pod_name "$CHANNELS_NS" "app=$FAKE")" || die "$FAKE has no Ready pod"
# From the first delivery on, control-api can write identity rows for the
# fixture's team; cleanup deletes them even when the replay fails part way.
DB_ROWS_POSSIBLE=true
kctl -n "$CHANNELS_NS" exec "$fake_pod" -c server -- node /app/server.cjs replay "$RUN_EPOCH" \
  >"$RUN_DIR/replay.json" || die 'the replay did not complete'
log "replay results: $RUN_DIR/replay.json"

collect_logs() {
  kctl -n "$CHANNELS_NS" logs "$channel_reader_pod" >"$RUN_DIR/channel-reader.log"
}
log_wait_end=$((SECONDS + LOG_WAIT_SECONDS))
while :; do
  collect_logs || die "cannot read $CHANNEL_READER logs"
  seen="$(node "$LANE_DIR/evaluate.cjs" count "$RUN_DIR/replay.json" "$RUN_DIR/channel-reader.log")" ||
    die 'cannot count the Provider Event lines'
  [ "$seen" -ge "$EXPECTED_TOTAL" ] && break
  [ "$SECONDS" -ge "$log_wait_end" ] && break
  sleep 5
done
collect_fake_log() {
  kctl -n "$CHANNELS_NS" logs "$fake_pod" -c server >"$RUN_DIR/fake-slack-provider.log"
}
# The context read's signals come after several Slack calls and mcp-host
# calls, so each context scenario's terminal line is waited for, with a
# deadline measured with SECONDS and checked after each pass.
context_wait_end=$((SECONDS + CONTEXT_WAIT_SECONDS))
while :; do
  collect_logs || die "cannot read $CHANNEL_READER logs"
  collect_fake_log || die "cannot read $FAKE logs"
  pending="$(node "$LANE_DIR/evaluate.cjs" pending "$RUN_DIR/replay.json" "$RUN_DIR/channel-reader.log" \
    "$RUN_DIR/fake-slack-provider.log" 2>"$RUN_DIR/context-pending.txt")" ||
    die "cannot count the pending context scenarios: $(cat "$RUN_DIR/context-pending.txt")"
  [ "$pending" -eq 0 ] && break
  [ "$SECONDS" -ge "$context_wait_end" ] &&
    die "$pending context scenario(s) without their forward or failure reply after ${CONTEXT_WAIT_SECONDS}s: $(tr '\n' ';' <"$RUN_DIR/context-pending.txt")"
  sleep 5
done
# Late or extra hand-offs must still reach the log before the verdict.
sleep "$LOG_SETTLE_SECONDS"
collect_logs || die "cannot read $CHANNEL_READER logs"
collect_fake_log || die "cannot read $FAKE logs"
kctl -n "$CHANNELS_NS" logs -l "app.kubernetes.io/name=$READER_SERVICE" --tail=-1 \
  >"$RUN_DIR/reader.log" || die "cannot read $READER_SERVICE logs"

pod_after="$(ready_pod_name "$CHANNELS_NS" "$CHANNEL_READER_SELECTOR" || true)"
restarts_after="$(kctl -n "$CHANNELS_NS" get pod "$channel_reader_pod" -o jsonpath='{.status.containerStatuses[0].restartCount}' || true)"
[ "$pod_after" = "$channel_reader_pod" ] && [ "$restarts_after" = "$restarts_before" ] ||
  die "$CHANNEL_READER changed during the window ($channel_reader_pod/$restarts_before -> ${pod_after:-none}/${restarts_after:-unknown})"

header 'Verdict'
verdict_rc=0
node "$LANE_DIR/evaluate.cjs" verdict "$RUN_DIR/replay.json" "$RUN_DIR/channel-reader.log" \
  "$RUN_DIR/fake-slack-provider.log" >"$RUN_DIR/verdict.txt" || verdict_rc=$?
cat "$RUN_DIR/verdict.txt"
# channel-reader authorized each handed-off message through control-api, which
# links the fixture's human by email. The link is read until it shows origin
# email or the bound passes; any other origin, or none, is a red lane.
email_rc=0
email_origin=''
email_wait_end=$((SECONDS + EMAIL_LINK_WAIT_SECONDS))
while :; do
  email_origin="$(db_read "$SQL_EMAIL_LINK")" ||
    die "cannot read the identity of Slack account $FIXTURE_USER from $POSTGRES"
  [ "$email_origin" = email ] && break
  [ "$SECONDS" -ge "$email_wait_end" ] && break
  sleep 3
done
printf '%s\n' "${email_origin:-none}" >"$RUN_DIR/email-link.txt"
if [ "$email_origin" = email ]; then
  echo "EMAIL LINK OK: Slack account $FIXTURE_USER of $FIXTURE_TEAM is linked to $FIXTURE_EMAIL by email" |
    tee -a "$RUN_DIR/verdict.txt"
else
  echo "EMAIL LINK FAIL: Slack account $FIXTURE_USER of $FIXTURE_TEAM has no active identity of $FIXTURE_EMAIL with origin email after ${EMAIL_LINK_WAIT_SECONDS}s (origin '${email_origin:-none}')" |
    tee -a "$RUN_DIR/verdict.txt"
  email_rc=1
fi
lane_rc=$verdict_rc
[ "$lane_rc" -ne 0 ] || lane_rc=$email_rc
echo "LANE_EXIT=$lane_rc" | tee -a "$RUN_DIR/verdict.txt"
exit "$lane_rc"
