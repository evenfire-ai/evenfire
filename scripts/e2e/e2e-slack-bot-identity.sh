#!/usr/bin/env bash
# Slack bot identity lane: two Slack agent apps in one workspace, both bound to
# one Host with replyOnlyWhenMentioned true, receive the same channel messages.
# A fake Slack provider pod replays recorded Events API envelopes to the
# approval reader's two Slack target routes and the lane checks which bot each
# message reaches:
#   - the reader's HTTP answer to every delivery (recorded by the fake pod);
#   - channel-reader's `Provider Event:` and `Duplicate provider message
#     ignored` lines in the replay window, read with the literal context.
# control-api is pointed at the fake pod through WORKFLOW_APPROVAL_SLACK_API_ROOT
# for the run, so auth.test resolves each app's bot identity.
#
# Runs as the T2 user-facing health command of a branch-owned profile:
#   make minikube-t2-slack-bot-identity
# Everything the lane creates or changes is restored by its exit trap, and the
# control-api and channel-reader rollouts are Ready again before it returns.
#
# Exit codes: 0 every scenario green; 1 a scenario is red; 2 harness or
# precondition failure (including a failed cleanup).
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
ROLLOUT_TIMEOUT=120s
# The exit trap must finish inside T2's 300-second kill grace: two channel
# deletes (30 s each), two rollouts and the revision wait stay under 270 s.
CLEANUP_ROLLOUT_TIMEOUT=90s
CLEANUP_REVISION_SECONDS=30
HANDOFF_READY_SECONDS=120
LOG_WAIT_SECONDS=90
LOG_SETTLE_SECONDS=10

DRY_RUN=false

usage() {
  cat <<'USAGE'
usage: e2e-slack-bot-identity.sh [--dry-run]

Environment (all required):
  KUBECONTEXT                        generated branch-scoped context (clerum-<name>-<8hex>)
  MINIKUBE_PROFILE                   must equal KUBECONTEXT
  T2_HEALTHCHECK_KILL_GRACE_SECONDS  must be 300 (the exit trap restores control-api,
                                     the channels and channel-reader within it)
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
  for file in server.cjs envelopes.json evaluate.cjs lane-objects.cjs manifests.yaml; do
    [ -f "$LANE_DIR/$file" ] || die "missing lane file $LANE_DIR/$file"
  done
}

expected_provider_events() {
  node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let n=0;for(const s of f.scenarios)n+=s.expectProviderEvents;if(!(n>0))throw new Error("fixture expects no Provider Event line");console.log(n)' \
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
replay $(node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(f.scenarios.reduce((n,s)=>n+s.deliveries.length,0)+" deliveries in "+f.scenarios.length+" scenarios")' "$LANE_DIR/envelopes.json")
expect $(expected_provider_events) Provider Event line(s) in $CHANNEL_READER
PLAN
}

validate_environment
if [ "$DRY_RUN" = true ]; then
  print_plan
  echo 'dry run: no cluster call made'
  exit 0
fi

require_safe_kube_context || exit 2

RUN_EPOCH="$(date +%s)"
RUN_DIR="$SLACK_LANE_EVIDENCE_DIR/run-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir "$RUN_DIR" || die "cannot create $RUN_DIR"
EXPECTED_TOTAL="$(expected_provider_events)"
FAKE_ORIGIN="http://${FAKE}.${CHANNELS_NS}.svc.cluster.local:${FAKE_PORT}"
READER_ORIGIN="http://${READER_SERVICE}.${CHANNELS_NS}.svc.cluster.local:${READER_PORT}"

CREATED_OBJECTS=false
CREATED_MANIFESTS=false
CONTROL_API_PATCHED=false
LANE_REVISION=''

control_api_slack_root() {
  kctl -n "$CONTROL_PLANE_NS" get deployment "$CONTROL_API" \
    -o "jsonpath={.spec.template.spec.containers[?(@.name==\"$CONTROL_API\")].env[?(@.name==\"$SLACK_ROOT_ENV\")].value}"
}

# shellcheck disable=SC2329 # Invoked by the EXIT trap.
cleanup() {
  local rc=$? failed=0 name
  trap - EXIT INT TERM
  set +e
  log 'cleanup: restoring the profile'
  if [ "$CREATED_OBJECTS" = true ]; then
    for name in $LANE_CHANNELS; do
      kctl -n "$CHANNELS_NS" delete communicationchannel "$name" --ignore-not-found --timeout=30s || failed=1
      kctl -n "$CHANNELS_NS" delete secret "cc-${name}-credentials" --ignore-not-found || failed=1
    done
    kctl -n "$CHANNELS_NS" delete secret "$FAKE_APPS_SECRET" --ignore-not-found || failed=1
  fi
  if [ "$CONTROL_API_PATCHED" = true ]; then
    kctl -n "$CONTROL_PLANE_NS" set env "deployment/$CONTROL_API" -c "$CONTROL_API" "${SLACK_ROOT_ENV}-" || failed=1
    kctl -n "$CONTROL_PLANE_NS" rollout status "deployment/$CONTROL_API" --timeout="$CLEANUP_ROLLOUT_TIMEOUT" || failed=1
    if ! restored_root="$(control_api_slack_root)" || [ -n "$restored_root" ]; then
      echo "cleanup: cannot confirm that $SLACK_ROOT_ENV was removed from $CONTROL_API" >&2
      failed=1
    fi
  fi
  if [ "$CREATED_MANIFESTS" = true ]; then
    kctl delete -f "$LANE_DIR/manifests.yaml" --ignore-not-found || failed=1
    kctl -n "$CHANNELS_NS" delete configmap "$FAKE" --ignore-not-found || failed=1
  fi
  if [ "$CREATED_OBJECTS" = true ]; then
    # HCC patches channel-reader's credentials revision asynchronously after the
    # channels are deleted; wait for that patch before waiting for the rollout,
    # or the rollout check can pass on the lane's own revision.
    if [ -n "$LANE_REVISION" ]; then
      local waited=0 current
      while :; do
        current="$(kctl -n "$CHANNELS_NS" get deployment "$CHANNEL_READER" -o jsonpath='{.spec.template.metadata.annotations.clerum\.io/credentials-revision}')" || {
          failed=1
          break
        }
        [ "$current" != "$LANE_REVISION" ] && break
        if [ "$waited" -ge "$CLEANUP_REVISION_SECONDS" ]; then
          echo "cleanup: $CHANNEL_READER still carries the lane's credentials revision" >&2
          failed=1
          break
        fi
        sleep 3
        waited=$((waited + 3))
      done
    fi
    kctl -n "$CHANNELS_NS" rollout status "deployment/$CHANNEL_READER" --timeout="$CLEANUP_ROLLOUT_TIMEOUT" || failed=1
  fi
  if [ "$failed" -ne 0 ]; then
    echo 'FAIL: cleanup did not restore the profile; inspect it before the next run' >&2
    [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ] && rc=2
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

header 'Preconditions'
current_root="$(control_api_slack_root)" || die "cannot read deployment/$CONTROL_API"
[ -z "$current_root" ] ||
  die "$SLACK_ROOT_ENV is already set on $CONTROL_API; the lane owns it for the run"
for name in $LANE_CHANNELS; do
  kctl -n "$CHANNELS_NS" get communicationchannel "$name" >/dev/null 2>&1 &&
    die "communicationchannel $name already exists; a previous run did not clean up"
done
kctl -n "$CHANNELS_NS" get deployment "$FAKE" >/dev/null 2>&1 &&
  die "deployment $FAKE already exists; a previous run did not clean up"
kctl -n "$CHANNELS_NS" rollout status "deployment/$CHANNEL_READER" --timeout="$ROLLOUT_TIMEOUT" ||
  die "$CHANNEL_READER is not Ready before the run"
revision_before="$(kctl -n "$CHANNELS_NS" get deployment "$CHANNEL_READER" -o jsonpath='{.spec.template.metadata.annotations.clerum\.io/credentials-revision}')" ||
  die "cannot read deployment/$CHANNEL_READER"
fake_image="$(awk '$1 == "image:" { print $2; exit }' "$LANE_DIR/manifests.yaml")"
[ -n "$fake_image" ] || die 'manifests.yaml names no image'
running_images="$(kctl get pods -A -o jsonpath='{range .items[*]}{range .spec.containers[*]}{.image}{"\n"}{end}{end}')"
printf '%s\n' "$running_images" | grep -Fx "$fake_image" >/dev/null ||
  die "no pod in the cluster runs $fake_image; the lane does not pull new images"
ok "preconditions hold on $KUBECONTEXT"

header 'Setup'
CREATED_OBJECTS=true
node "$LANE_DIR/lane-objects.cjs" "$LANE_DIR/envelopes.json" "$CHANNELS_NS" "$HOST_REF" "$READER_ORIGIN" |
  kctl create -f - >/dev/null
CREATED_MANIFESTS=true
kctl -n "$CHANNELS_NS" create configmap "$FAKE" \
  --from-file=server.cjs="$LANE_DIR/server.cjs" \
  --from-file=envelopes.json="$LANE_DIR/envelopes.json" >/dev/null
kctl apply -f "$LANE_DIR/manifests.yaml" >/dev/null
CONTROL_API_PATCHED=true
kctl -n "$CONTROL_PLANE_NS" set env "deployment/$CONTROL_API" -c "$CONTROL_API" \
  "${SLACK_ROOT_ENV}=${FAKE_ORIGIN}/api" >/dev/null
kctl -n "$CHANNELS_NS" rollout status "deployment/$FAKE" --timeout="$ROLLOUT_TIMEOUT" ||
  die "$FAKE did not become Ready"
kctl -n "$CONTROL_PLANE_NS" rollout status "deployment/$CONTROL_API" --timeout="$ROLLOUT_TIMEOUT" ||
  die "$CONTROL_API did not roll out with $SLACK_ROOT_ENV"
[ "$(control_api_slack_root)" = "${FAKE_ORIGIN}/api" ] || die "$SLACK_ROOT_ENV was not applied"
ok "$FAKE is Ready and $CONTROL_API points at it"

# The new channels change channel-reader's credentials revision, so HCC rolls
# it. Wait until the Deployment carries a new revision and a Ready pod of that
# revision logs that its hand-off server listens.
channel_reader_pod=''
elapsed=0
while [ "$elapsed" -lt "$HANDOFF_READY_SECONDS" ]; do
  if kctl -n "$CHANNELS_NS" rollout status "deployment/$CHANNEL_READER" --timeout=10s >/dev/null 2>&1; then
    pod="$(ready_pod_name "$CHANNELS_NS" "$CHANNEL_READER_SELECTOR" || true)"
    revision="$(kctl -n "$CHANNELS_NS" get deployment "$CHANNEL_READER" -o jsonpath='{.spec.template.metadata.annotations.clerum\.io/credentials-revision}')"
    if [ -n "$revision" ] && [ "$revision" != "$revision_before" ]; then
      LANE_REVISION="$revision"
    fi
    # grep reads the whole log (no -q), so pipefail never sees a SIGPIPE writer.
    if [ -n "$pod" ] && [ -n "$LANE_REVISION" ] && [ "$revision" = "$LANE_REVISION" ] &&
      [ "$(kctl -n "$CHANNELS_NS" get pod "$pod" -o jsonpath='{.metadata.annotations.clerum\.io/credentials-revision}')" = "$revision" ] &&
      kctl -n "$CHANNELS_NS" logs "$pod" | grep 'Channel-reader handoff server listening' >/dev/null; then
      channel_reader_pod="$pod"
      break
    fi
  fi
  sleep 5
  elapsed=$((elapsed + 15))
done
[ -n "$channel_reader_pod" ] || die "$CHANNEL_READER did not settle with the lane channels in ${HANDOFF_READY_SECONDS}s"
restarts_before="$(kctl -n "$CHANNELS_NS" get pod "$channel_reader_pod" -o jsonpath='{.status.containerStatuses[0].restartCount}')"
ok "$CHANNEL_READER settled on $channel_reader_pod"

header 'Replay'
fake_pod="$(ready_pod_name "$CHANNELS_NS" "app=$FAKE")" || die "$FAKE has no Ready pod"
window_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
sleep 1
kctl -n "$CHANNELS_NS" exec "$fake_pod" -c server -- node /app/server.cjs replay "$RUN_EPOCH" \
  >"$RUN_DIR/replay.json" || die 'the replay did not complete'
log "replay results: $RUN_DIR/replay.json"

collect_logs() {
  kctl -n "$CHANNELS_NS" logs "$channel_reader_pod" --since-time="$window_start" >"$RUN_DIR/channel-reader.log"
}
elapsed=0
while :; do
  collect_logs || die "cannot read $CHANNEL_READER logs"
  seen="$(node "$LANE_DIR/evaluate.cjs" count "$RUN_DIR/replay.json" "$RUN_DIR/channel-reader.log")"
  [ "$seen" -ge "$EXPECTED_TOTAL" ] && break
  [ "$elapsed" -ge "$LOG_WAIT_SECONDS" ] && break
  sleep 5
  elapsed=$((elapsed + 5))
done
# Late or extra hand-offs must still land in the window before the verdict.
sleep "$LOG_SETTLE_SECONDS"
collect_logs || die "cannot read $CHANNEL_READER logs"
kctl -n "$CHANNELS_NS" logs "$fake_pod" -c server >"$RUN_DIR/fake-slack-provider.log" ||
  die "cannot read $FAKE logs"
kctl -n "$CHANNELS_NS" logs -l "app.kubernetes.io/name=$READER_SERVICE" --tail=-1 --since-time="$window_start" \
  >"$RUN_DIR/reader.log" || die "cannot read $READER_SERVICE logs"

pod_after="$(ready_pod_name "$CHANNELS_NS" "$CHANNEL_READER_SELECTOR" || true)"
restarts_after="$(kctl -n "$CHANNELS_NS" get pod "$channel_reader_pod" -o jsonpath='{.status.containerStatuses[0].restartCount}' || true)"
[ "$pod_after" = "$channel_reader_pod" ] && [ "$restarts_after" = "$restarts_before" ] ||
  die "$CHANNEL_READER changed during the window ($channel_reader_pod/$restarts_before -> ${pod_after:-none}/${restarts_after:-unknown})"

header 'Verdict'
verdict_rc=0
node "$LANE_DIR/evaluate.cjs" verdict "$RUN_DIR/replay.json" "$RUN_DIR/channel-reader.log" \
  >"$RUN_DIR/verdict.txt" || verdict_rc=$?
cat "$RUN_DIR/verdict.txt"
echo "LANE_EXIT=$verdict_rc" | tee -a "$RUN_DIR/verdict.txt"
exit "$verdict_rc"
