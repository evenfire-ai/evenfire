#!/usr/bin/env bash
# Runs the Slack bot identity lane under /bin/bash and under the first bash on
# PATH, with a kubectl stub first on PATH, so no case can reach a cluster:
#   - argument, environment and dry-run paths, with a stub that records each
#     call and exits 99;
#   - the exit trap's restore (cleanup) and the bound of the settle wait, with
#     the stateful stub
#     scripts/tests/fixtures/slack-lane-kubectl-stub.pl, which plays the profile
#     in a state file and answers signals as the probed kubectl does
#     (scripts/tests/fixtures/kubectl-signal-probe.txt);
#   - the log wait, the context wait, the read after its settle sleep and the
#     verdict's exit code (S43, S44), and a context-read failure reply in the
#     identity scenarios' channel (S56), and the context wait's deadline (S57,
#     on a copy of the lane whose only change is a short CONTEXT_WAIT_SECONDS),
#     with the stub's mode C: it replays results, channel-reader logs and the
#     fake provider's log that the lane's own producers build once per run;
#   - the email link and the access of the lane channels (S53) and the
#     control-postgres preconditions (S54): the stub answers the lane's psql
#     reads, the fixture user's id included, and its cleanup delete;
#   - the access checks (the admission cases): the stub plays control-api's admin
#     API, the second person's messages and channel-reader's answers to them. What
#     the admin programs send is tested in slack-bot-identity-lane.test.mjs.
# Also checks the stateful stub's own answers to a create over an existing
# object and to a read of a missing channel, against kubectl's text, and
# checks the Makefile target and the image the fake provider reuses.
# The signal cases of cleanup are in slack-bot-identity-lane.test.mjs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
LANE="$ROOT/scripts/e2e/e2e-slack-bot-identity.sh"
MANIFESTS="$ROOT/scripts/e2e/fake-slack-provider/manifests.yaml"
TELEGRAM_DEPLOYMENT="$ROOT/deploy/overlays/minikube/fake-telegram/deployment.yaml"
MAKEFILE="$ROOT/Makefile"
STUB_SRC="$ROOT/scripts/tests/fixtures/slack-lane-kubectl-stub.pl"
PROBE_TABLE="$ROOT/scripts/tests/fixtures/kubectl-signal-probe.txt"
CONTEXT='clerum-slack-lane-0123abcd'

passed=0
failed=0
pass() { passed=$((passed + 1)); echo "PASS: $*"; }
fail() { failed=$((failed + 1)); echo "FAIL: $*" >&2; }

# SLACK_LANE_TEST_CASES, when set, limits the stub cases to the named ones
# (S20a S20 S21 S23 S38 S39a S39b S39c S39d S39e S39f S39g S39h S39i S40 S41 S43
# S44 S45 S46 S47 S49 S50 S53 S54 S55 S56 S57 admission admission-red admission-silent
# admission-harness admission-canonical); the other checks always run. An unknown name
# is refused, so a mistyped selection cannot pass with no case.
known_cases=' S20a S20 S21 S23 S38 S39a S39b S39c S39d S39e S39f S39g S39h S39i S40 S41 S43 S44 S45 S46 S47 S49 S50 S53 S54 S55 S56 S57 admission admission-red admission-silent admission-harness admission-canonical '
for selected in ${SLACK_LANE_TEST_CASES:-}; do
  case "$known_cases" in
    *" $selected "*) ;;
    *)
      echo "FAIL: SLACK_LANE_TEST_CASES names an unknown case: $selected" >&2
      exit 2
      ;;
  esac
done
want_case() {
  [ -z "${SLACK_LANE_TEST_CASES:-}" ] && return 0
  case " $SLACK_LANE_TEST_CASES " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/slack-lane-test.XXXXXX")"
# Under set -euo pipefail, /bin/bash 3.2 can exit 0 when set -u stops the script
# on an unset variable in a function argument inside a loop and an EXIT trap
# runs, so the trap fails the run unless the script reached its summary.
finished=0
trap 'rm -rf "$WORK"; if [ "$finished" -ne 1 ]; then echo "FAIL: the test stopped before its summary" >&2; exit 1; fi' EXIT
mkdir "$WORK/bin" "$WORK/sbin" "$WORK/evidence" "$WORK/cases"
cat >"$WORK/bin/kubectl" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >>"$KUBECTL_STUB_LOG"
exit 99
STUB
chmod +x "$WORK/bin/kubectl"
cp "$STUB_SRC" "$WORK/sbin/kubectl"
chmod +x "$WORK/sbin/kubectl"

# The stub's mode C files for S43, S44, S53 and S56, built once by the lane's own
# producers: replay.json is `server.cjs replay` output over the apps config that
# lane-objects.cjs writes, with a reader stand-in that answers each delivery as
# the fixture expects (as headRun in slack-bot-identity-lane.test.mjs does), so
# no request leaves the host. channel-reader.log has one `Provider Event:` line
# (channel-reader/src/main.ts) per distinct Key of the expected hand-offs (the
# receiving channel's namespace/name and the provider event id): every one for
# S43, S53 and S56, every one but the last (M4's) for S44. All of them also
# hold one `Duplicate provider message ignored: accepted:<Key>` line per further
# hand-off of a Key (a twin channel-reader already accepted), and the lane
# witness lines (`[lane-witness]`, slack-api-redirect.mjs) of a green run's
# context reads. Every directory has fake-slack-provider.log, the fake
# provider's log of that green run (its reads, users.info lookups and chat
# posts); both come from scripts/tests/fixtures/slack-lane-green-run.cjs, which
# builds them from the fixture's expectations. So S43 and S44 are red only for
# their Provider Event count. S43's channel-reader-late.log repeats the first
# Provider Event line (scenario 1's) and no duplicate line. S56's fake log adds
# one context-read failure reply in the identity scenarios' channel. S57's
# channel-reader log is complete, and its fake log lacks M4's failure reply (the
# terminal line of the last context scenario that expects a read failure), so
# the context wait never sees M4 end. Built only when S43, S44, S53, S56,
# S57 or an admission case, which uses S53a's, is selected.
admission_selected() {
  want_case admission || want_case admission-red || want_case admission-silent || want_case admission-harness
}
if want_case S43 || want_case S44 || want_case S53 || want_case S56 || want_case S57 || admission_selected; then
  reader_service="$(awk -F= '$1 == "READER_SERVICE" { print $2; exit }' "$LANE")"
  reader_ns="$(awk -F= '$1 == "CHANNELS_NS" { print $2; exit }' "$LANE")"
  reader_port="$(awk -F= '$1 == "READER_PORT" { print $2; exit }' "$LANE")"
  reader_origin="http://${reader_service}.${reader_ns}.svc.cluster.local:${reader_port}"
  mkdir "$WORK/mode-c"
  build_rc=0
  # shellcheck disable=SC2016  # the node source is single-quoted on purpose
  node -e '
(async () => {
  const fs = require("node:fs")
  const path = require("node:path")
  const [laneDir, outDir, readerOrigin, greenRun] = process.argv.slice(1)
  const fixture = JSON.parse(fs.readFileSync(path.join(laneDir, "envelopes.json"), "utf8"))
  const { buildLaneObjects } = require(path.join(laneDir, "lane-objects.cjs"))
  const server = require(path.join(laneDir, "server.cjs"))
  const accessUserId = "00000000-0000-4000-8000-000000000001"
  const list = buildLaneObjects(fixture, { namespace: "channels", hostRef: "chatllm", readerOrigin, accessUserId })
  const secret = list.items.find(item => item.kind === "Secret" && item.metadata.name === "fake-slack-provider-apps")
  const apps = server.validateAppsConfig(JSON.parse(secret.stringData["apps.json"]))
  const answers = { handoff: { ok: true }, ignored: { ok: true, ignored: true } }
  const expects = fixture.scenarios.flatMap(scenario => scenario.deliveries.map(delivery => delivery.expect))
  let i = 0
  const post = async () => ({ status: 200, body: answers[expects[i++]] })
  const results = await server.replay(fixture, apps, Math.floor(Date.now() / 1000), post)
  const lines = []
  const accepted = []
  const scenarioOf = []
  const keys = new Set()
  for (const delivery of results.deliveries.filter(d => d.expect === "handoff")) {
    const key = `${apps.apps[delivery.app].namespace}/${apps.apps[delivery.app].name}:${delivery.providerEventId}`
    if (keys.has(key)) {
      accepted.push(`[Main] Duplicate provider message ignored: accepted:${key}\n`)
    } else {
      keys.add(key)
      lines.push(`[Main]   Provider Event: ${delivery.providerEventId}\n`)
      scenarioOf.push(delivery.scenario)
    }
  }
  const first = fixture.scenarios[0].name
  const last = fixture.scenarios[fixture.scenarios.length - 1].name
  if (scenarioOf[0] !== first || scenarioOf[scenarioOf.length - 1] !== last || !accepted.length) {
    throw new Error(`mode C lines do not start with ${first}, end with ${last} and carry accepted: lines`)
  }
  const { witness, fake } = require(greenRun).greenRunEvidence(fixture, results, apps)
  const witnessLines = witness.map(line => `${line}\n`)
  const failureReply = `${JSON.stringify({ event: "chat.postMessage", app: "A", ok: true, channel: fixture.workspace.channelId, replyClass: "context_read_failed:slack_unavailable" })}\n`
  const replay = `${JSON.stringify(results)}\n`
  for (const name of ["S43", "S44", "S53a", "S53b", "S56"]) {
    fs.mkdirSync(path.join(outDir, name))
    fs.writeFileSync(path.join(outDir, name, "replay.json"), replay)
    fs.writeFileSync(path.join(outDir, name, "fake-slack-provider.log"), name === "S56" ? `${fake}${failureReply}` : fake)
  }
  fs.writeFileSync(path.join(outDir, "S43", "channel-reader.log"), [...lines, ...accepted, ...witnessLines].join(""))
  fs.writeFileSync(path.join(outDir, "S43", "channel-reader-late.log"), lines[0])
  fs.writeFileSync(path.join(outDir, "S44", "channel-reader.log"), [...lines.slice(0, -1), ...accepted, ...witnessLines].join(""))
  for (const name of ["S53a", "S53b", "S56"]) {
    fs.writeFileSync(path.join(outDir, name, "channel-reader.log"), [...lines, ...accepted, ...witnessLines].join(""))
  }
  const failing = fixture.scenarios[fixture.scenarios.length - 1]
  if (!failing.expectReadFailure) throw new Error(`S57 needs ${failing.name} to expect a read failure`)
  const failingChannel = failing.deliveries[0].payload.event.channel
  const fakeLines = fake.split("\n").filter(line => line !== "")
  const kept = fakeLines.filter(line => {
    const record = JSON.parse(line)
    return !(record.event === "chat.postMessage" && record.channel === failingChannel &&
      String(record.replyClass).startsWith("context_read_failed:"))
  })
  if (kept.length !== fakeLines.length - 1) {
    throw new Error(`S57 must drop one failure reply in ${failingChannel}, dropped ${fakeLines.length - kept.length}`)
  }
  fs.mkdirSync(path.join(outDir, "S57"))
  fs.writeFileSync(path.join(outDir, "S57", "replay.json"), replay)
  fs.writeFileSync(path.join(outDir, "S57", "channel-reader.log"), [...lines, ...accepted, ...witnessLines].join(""))
  fs.writeFileSync(path.join(outDir, "S57", "fake-slack-provider.log"), kept.map(line => `${line}\n`).join(""))
})().catch(err => { console.error(err); process.exit(1) })
' "$ROOT/scripts/e2e/fake-slack-provider" "$WORK/mode-c" "$reader_origin" \
    "$ROOT/scripts/tests/fixtures/slack-lane-green-run.cjs" || build_rc=$?
  for built in S43/replay.json S43/channel-reader.log S43/channel-reader-late.log \
    S43/fake-slack-provider.log S44/replay.json S44/channel-reader.log S44/fake-slack-provider.log \
    S53a/replay.json S53a/channel-reader.log S53a/fake-slack-provider.log S53b/replay.json \
    S53b/channel-reader.log S53b/fake-slack-provider.log S56/replay.json S56/channel-reader.log \
    S56/fake-slack-provider.log S57/replay.json S57/channel-reader.log S57/fake-slack-provider.log; do
    if [ "$build_rc" -ne 0 ] || [ ! -s "$WORK/mode-c/$built" ]; then
      echo "FAIL: the mode C file $built for S43, S44, S53, S56 and S57 was not built (node exit $build_rc)" >&2
      exit 1
    fi
  done
fi

shells='/bin/bash'
path_bash="$(command -v bash)"
if [ "$(cd "$(dirname "$path_bash")" && pwd -P)/$(basename "$path_bash")" != /bin/bash ]; then
  shells="$shells $path_bash"
fi

# run_case <shell> <expected exit> <expected output fragment> <stub calls> [env...] -- [args...]
run_case() {
  local shell="$1" want_rc="$2" want_text="$3" want_calls="$4" rc=0 calls
  shift 4
  local envs=()
  while [ "$1" != -- ]; do
    envs+=("$1")
    shift
  done
  shift
  : >"$WORK/kubectl.log"
  env -i HOME="$HOME" PATH="$WORK/bin:$PATH" KUBECTL_STUB_LOG="$WORK/kubectl.log" \
    ${envs[@]+"${envs[@]}"} "$shell" "$LANE" ${@+"$@"} >"$WORK/out.txt" 2>&1 || rc=$?
  calls="$(awk 'END { print NR }' "$WORK/kubectl.log")"
  local label="$shell $* (${envs[*]:-no env})"
  if [ "$rc" -ne "$want_rc" ]; then
    fail "$label: exit $rc, expected $want_rc"
    sed 's/^/    /' "$WORK/out.txt" >&2
  elif ! grep -Fq -- "$want_text" "$WORK/out.txt"; then
    fail "$label: output lacks '$want_text'"
    sed 's/^/    /' "$WORK/out.txt" >&2
  elif [ "$calls" -ne "$want_calls" ]; then
    fail "$label: kubectl called $calls time(s), expected $want_calls"
  else
    pass "$label"
  fi
}

# Both copies of the lane below find the sign-in at ../lib.
mkdir "$WORK/lib" "$WORK/lane-copy"
cp "$ROOT/scripts/lib/admin-login.sh" "$WORK/lib/"
cp "$LANE" "$ROOT/scripts/e2e/e2e-lib.sh" "$ROOT/scripts/e2e/load-dotenv.sh" \
  "$ROOT/scripts/e2e/admin-credentials.sh" "$WORK/lane-copy/"
cp -R "$ROOT/scripts/e2e/fake-slack-provider" "$WORK/lane-copy/fake-slack-provider"
LANE_COPY="$WORK/lane-copy/e2e-slack-bot-identity.sh"

# S57's lane: a copy whose only change is CONTEXT_WAIT_SECONDS, a literal in the
# lane's source (no environment can set it), lowered to CONTEXT_WAIT_SHORT so
# the deadline branch runs in seconds. The copy is made from the lane under
# test, so any other edit of the lane reaches S57 unchanged.
CONTEXT_WAIT_SHORT=4
if want_case S57; then
  context_wait_lines="$(grep -c '^CONTEXT_WAIT_SECONDS=[0-9][0-9]*$' "$LANE" || true)"
  if [ "$context_wait_lines" -ne 1 ]; then
    echo "FAIL: S57 needs one CONTEXT_WAIT_SECONDS=<n> line in the lane, found $context_wait_lines" >&2
    exit 1
  fi
  mkdir "$WORK/lane-context-wait"
  cp "$ROOT/scripts/e2e/e2e-lib.sh" "$ROOT/scripts/e2e/load-dotenv.sh" \
    "$ROOT/scripts/e2e/admin-credentials.sh" "$WORK/lane-context-wait/"
  cp -R "$ROOT/scripts/e2e/fake-slack-provider" "$WORK/lane-context-wait/fake-slack-provider"
  LANE_CONTEXT_WAIT="$WORK/lane-context-wait/e2e-slack-bot-identity.sh"
  awk -v short="$CONTEXT_WAIT_SHORT" \
    '/^CONTEXT_WAIT_SECONDS=[0-9]+$/ { print "CONTEXT_WAIT_SECONDS=" short; next } { print }' \
    "$LANE" >"$LANE_CONTEXT_WAIT"
  changed_lines="$(diff "$LANE" "$LANE_CONTEXT_WAIT" | grep -c '^[<>]' || true)"
  if [ "$changed_lines" -ne 2 ]; then
    echo "FAIL: S57's lane copy must differ from the lane in one line, diff shows $changed_lines" >&2
    exit 1
  fi
fi

GOOD_ENV="KUBECONTEXT=$CONTEXT MINIKUBE_PROFILE=$CONTEXT T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 SLACK_LANE_EVIDENCE_DIR=$WORK/evidence"
for shell in $shells; do
  # shellcheck disable=SC2086 # GOOD_ENV is a list of assignments.
  {
    run_case "$shell" 0 'usage: e2e-slack-bot-identity.sh' 0 -- --help
    run_case "$shell" 2 'unknown argument: --bogus' 0 $GOOD_ENV -- --bogus
    run_case "$shell" 2 'KUBECONTEXT is required' 0 -- --dry-run
    run_case "$shell" 2 'is not a generated branch-scoped context' 0 \
      KUBECONTEXT=minikube MINIKUBE_PROFILE=minikube -- --dry-run
    run_case "$shell" 2 'is not a generated branch-scoped context' 0 \
      KUBECONTEXT=clerum-prod-0123abcd MINIKUBE_PROFILE=clerum-prod-0123abcd -- --dry-run
    run_case "$shell" 2 'MINIKUBE_PROFILE must equal KUBECONTEXT' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE=clerum-other-0123abcd -- --dry-run
    run_case "$shell" 2 'T2_HEALTHCHECK_KILL_GRACE_SECONDS must be 300' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=30 \
      SLACK_LANE_EVIDENCE_DIR="$WORK/evidence" -- --dry-run
    run_case "$shell" 2 'SLACK_LANE_EVIDENCE_DIR must be an absolute path' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 \
      SLACK_LANE_EVIDENCE_DIR=evidence -- --dry-run
    run_case "$shell" 2 'SLACK_LANE_EVIDENCE_DIR does not exist' 0 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 \
      SLACK_LANE_EVIDENCE_DIR="$WORK/missing" -- --dry-run
    run_case "$shell" 0 'replay 35 deliveries in 13 scenarios' 0 $GOOD_ENV -- --dry-run
    run_case "$shell" 0 'expect 13 Provider Event line(s) in channel-reader-chatllm' 0 $GOOD_ENV -- --dry-run
    run_case "$shell" 0 'dry run: no cluster call made' 0 $GOOD_ENV -- --dry-run
    # S51: the plan names the ConfigMap change, and a missing preload file is
    # refused before any call. The whole copy passes first, so each refusal comes
    # from the one file that was removed.
    run_case "$shell" 0 'add NODE_OPTIONS (Slack Web API redirect to fake-slack-provider) to configmap clerum-channel-reader-config in channels; removed on exit' \
      0 $GOOD_ENV -- --dry-run
    run_case "$shell" 0 'then check who lane-slack-a lets in, with one message at a time from Slack user U00000002' \
      0 $GOOD_ENV -- --dry-run
    LANE="$LANE_COPY"
    run_case "$shell" 0 'dry run: no cluster call made' 0 $GOOD_ENV -- --dry-run
    for file in slack-api-redirect.mjs reader-preload.cjs admin-operations.cjs; do
      mv "$WORK/lane-copy/fake-slack-provider/$file" "$WORK/$file.moved"
      run_case "$shell" 2 "fake-slack-provider/$file" 0 $GOOD_ENV -- --dry-run
      mv "$WORK/$file.moved" "$WORK/lane-copy/fake-slack-provider/$file"
    done
    LANE="$ROOT/scripts/e2e/e2e-slack-bot-identity.sh"
    # A real run stops at the first cluster read, which the stub refuses, and
    # the exit trap makes no call because the lane created nothing. Each shell
    # gets its own evidence directory: the lane names its run directory by the
    # second, and two real runs in the same second would collide.
    real_evidence="$WORK/evidence-$(printf '%s' "$shell" | tr / _)"
    mkdir "$real_evidence"
    run_case "$shell" 2 'cannot read deployment/control-api' 1 \
      KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 \
      SLACK_LANE_EVIDENCE_DIR="$real_evidence" --
  }
  if grep -Fq -- "--context $CONTEXT -n control-plane get deployment control-api" "$WORK/kubectl.log"; then
    pass "$shell: the first cluster call names the literal context"
  else
    fail "$shell: the first cluster call was '$(cat "$WORK/kubectl.log")'"
  fi
done

fake_image="$(awk '$1 == "image:" { print $2; exit }' "$MANIFESTS")"
telegram_image="$(awk '$1 == "image:" { print $2; exit }' "$TELEGRAM_DEPLOYMENT")"
if [ -n "$fake_image" ] && [ "$fake_image" = "$telegram_image" ]; then
  pass "the fake provider reuses the fake-telegram image $fake_image"
else
  fail "fake provider image '$fake_image' differs from fake-telegram image '$telegram_image'"
fi

# ---------------------------------------------------------------------------
# Stub fidelity (S20a): for every row of the probe table, the stub started in
# that launch shape gives the recorded verdict. The harness mirrors the probe:
#   shape A: foreground child of a shell with the lane's main-body handlers;
#   shape B: background child of a shell in cleanup's trap state.
# The signal goes to the stub only, once its marker exists.
# ---------------------------------------------------------------------------
cat >"$WORK/shape.sh" <<'SHAPE'
# shape.sh <stub dir> <signal> <shape> <stub path> <kubectl args...>
# The stub runs by its path, never through a PATH lookup of kubectl.
set -u
dir=$1 sig=$2 shape=$3 stub=$4
shift 4
killer() {
  local i=0 pid
  while [ ! -s "$dir/marker-1" ]; do
    i=$((i + 1))
    if [ "$i" -gt 200 ]; then
      echo nomarker >"$dir/verdict"
      return
    fi
    sleep 0.05
  done
  pid="$(cat "$dir/marker-1")"
  kill -"$sig" "$pid"
  sleep 1
  if kill -0 "$pid" 2>/dev/null; then
    echo running >"$dir/verdict"
    kill -KILL "$pid"
  else
    echo ended >"$dir/verdict"
  fi
}
if [ "$shape" = A ]; then
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 131' QUIT
  trap 'exit 141' PIPE
  trap 'exit 143' TERM
  killer &
  k=$!
  "$stub" "$@" >/dev/null 2>&1
  echo "$?" >"$dir/status"
  wait "$k"
else
  trap 'cleanup_signal=1' HUP INT QUIT TERM
  trap '' PIPE
  (exec "$stub" "$@") >/dev/null 2>&1 &
  pid=$!
  killer
  # The shell's job report for a killed child goes to /dev/null; the status stays.
  wait "$pid" 2>/dev/null
  echo "$?" >"$dir/status"
fi
SHAPE

probe_rows="$(grep -v -e '^#' -e '^[[:space:]]*$' "$PROBE_TABLE")"
probe_count="$(printf '%s\n' "$probe_rows" | awk 'END { print NR }')"
if [ "$probe_count" -eq 40 ]; then
  pass "the probe table has 40 rows"
else
  fail "the probe table has $probe_count rows, expected 40"
fi
if grep -Eq '^# kubectl: v[0-9]+\.[0-9]+\.[0-9]+' "$PROBE_TABLE"; then
  pass "the probe table names the kubectl version"
else
  fail "the probe table names no kubectl version"
fi

# shape_args <verb class>: a command line of that class that the stub answers.
shape_args() {
  case "$1" in
    rollout-status) echo '-n control-plane rollout status deployment/control-api --timeout=90s' ;;
    get) echo '-n channels get deployment fake-slack-provider' ;;
    delete) echo '-n channels delete secret fake-slack-provider-apps --ignore-not-found' ;;
    patch) echo '-n channels patch configmap clerum-channel-reader-config --type=merge -p {"data":{"NODE_OPTIONS":null}}' ;;
    set-env) echo '-n control-plane set env deployment/control-api -c control-api WORKFLOW_APPROVAL_SLACK_API_ROOT-' ;;
    *) return 1 ;;
  esac
}

row_index=0
for shell in $(want_case S20a && echo "$shells"); do
  while read -r verb sig shape want; do
    row_index=$((row_index + 1))
    dir="$WORK/cases/shape-$row_index"
    mkdir "$dir"
    printf '{"env":"","objects":{},"revision":"rev-before","nodeOptions":"","counters":{}}\n' >"$dir/state.json"
    printf 'block=30 1 %s\n' "$(shape_args "$verb")" >"$dir/actions"
    # The harness's own status is not the verdict: the verdict and status files are.
    # shellcheck disable=SC2046 # shape_args prints a word list.
    env -i HOME="$HOME" PATH="$WORK/sbin:$PATH" SLACK_LANE_STUB_DIR="$dir" \
      SLACK_LANE_STUB_TABLE="$PROBE_TABLE" SLACK_LANE_STUB_MODE=A SLACK_LANE_STUB_IMAGE="$fake_image" \
      "$shell" "$WORK/shape.sh" "$dir" "$sig" "$shape" "$WORK/sbin/kubectl" $(shape_args "$verb") </dev/null || :
    verdict="$(cat "$dir/verdict" 2>/dev/null || echo missing)"
    status="$(cat "$dir/status" 2>/dev/null || echo missing)"
    case "$verdict" in
      running) got=running ;;
      ended) got="status=$status" ;;
      *) got="no verdict ($verdict)" ;;
    esac
    label="$shell stub $verb $sig shape $shape"
    if [ ! -s "$dir/marker-1" ]; then
      fail "$label: no marker before the signal"
    elif [ "$got" = "$want" ]; then
      pass "$label: $got"
    else
      fail "$label: $got, the probe recorded $want"
    fi
  done <<ROWS
$probe_rows
ROWS
done

# ---------------------------------------------------------------------------
# Cleanup cases with the stateful stub (S20, S21, S23, S38, S39, S40), the
# settle wait's bound (S41), the log wait and the verdict (S43, S44), a failed
# setup step (S45, S55), channel-reader's redirect to the fake provider (S46 a
# leftover key, S47 the setup and cleanup order, S49 an adapter that does not
# connect, S50 a key that cannot be removed), the email link and the lane
# channels' access (S53) and the control-postgres preconditions, the fixture
# user's id included (S54).
# ---------------------------------------------------------------------------
ROOT_ENV=WORKFLOW_APPROVAL_SLACK_API_ROOT
L_ROOT_READ="-n control-plane get deployment control-api -o jsonpath={.spec.template.spec.containers[?(@.name==\"control-api\")].env[?(@.name==\"$ROOT_ENV\")].value}"
L_SETUP_SET_PREFIX="-n control-plane set env deployment/control-api -c control-api $ROOT_ENV="
L_UNSET="-n control-plane set env deployment/control-api -c control-api $ROOT_ENV-"
L_CAPI_ROLLOUT='-n control-plane rollout status deployment/control-api --timeout=90s'
L_READER_PATCH_PREFIX='-n channels patch configmap clerum-channel-reader-config --type=merge -p {"data":{"NODE_OPTIONS":'
L_READER_REMOVE="${L_READER_PATCH_PREFIX}null}}"
# The removal as the lane prints it for a person to run.
L_READER_PATCH_QUOTED="-n channels patch configmap clerum-channel-reader-config --type=merge -p '{\"data\":{\"NODE_OPTIONS\":null}}'"
L_READER_READ='-n channels get configmap clerum-channel-reader-config -o jsonpath={.data.NODE_OPTIONS}'
L_DEL_A='-n channels delete communicationchannel lane-slack-a --ignore-not-found --timeout=20s'
L_SEC_A='-n channels delete secret cc-lane-slack-a-credentials --ignore-not-found'
L_DEL_B='-n channels delete communicationchannel lane-slack-b --ignore-not-found --timeout=20s'
L_SEC_B='-n channels delete secret cc-lane-slack-b-credentials --ignore-not-found'
L_SEC_APPS='-n channels delete secret fake-slack-provider-apps --ignore-not-found'
L_DEL_F="delete -f $ROOT/scripts/e2e/fake-slack-provider/manifests.yaml --ignore-not-found --timeout=20s"
L_DEL_CM='-n channels delete configmap fake-slack-provider --ignore-not-found'
L_CR_ROLLOUT='-n channels rollout status deployment/channel-reader-chatllm --timeout=90s'
L_REV_READ='-n channels get deployment channel-reader-chatllm -o jsonpath={.spec.template.metadata.annotations.clerum\.io/credentials-revision}'
REV_READ_SUB='get deployment channel-reader-chatllm -o'
FAIL_LINE='FAIL: cleanup did not restore the profile; inspect it before the next run'
RESTORING='cleanup: restoring the profile'
STILL_CARRIES="cleanup: channel-reader-chatllm did not return to the credentials revision it had before the run"
BOTS='"slackConnected":["fake_bot_a","fake_bot_b"]'
EMPTY_STATE="{\"env\":\"\",\"objects\":{},\"revision\":\"rev-before\",\"nodeOptions\":\"\",$BOTS,\"counters\":{}}"
# The lane's control-postgres command lines, as the stub models them.
L_PSQL='-n control-plane exec deployment/control-postgres -- psql -U postgres -d profiles -tA -v ON_ERROR_STOP=1 -c '
L_DB_LANE_ROWS="${L_PSQL}SELECT (SELECT count(*) FROM external_channel_identities WHERE provider_scope_id = 'T00000001'), (SELECT count(*) FROM external_channel_unmatched_senders WHERE provider_scope_id = 'T00000001')"
L_DB_USERS="${L_PSQL}SELECT count(*) FROM users WHERE lower(email) = lower('admin@evenfire.local') AND lifecycle_state = 'active'"
L_DB_USER_ID="${L_PSQL}SELECT id FROM users WHERE lower(email) = lower('admin@evenfire.local') AND lifecycle_state = 'active'"
L_DB_LINK="${L_PSQL}SELECT i.origin FROM external_channel_identities i JOIN users u ON u.id = i.user_id WHERE i.medium = 'slack' AND i.provider_scope_id = 'T00000001' AND i.provider_account_id = 'U00000001' AND i.disabled_at IS NULL AND lower(u.email) = lower('admin@evenfire.local')"
L_DB_CLEANUP="${L_PSQL}DELETE FROM external_channel_identities WHERE provider_scope_id = 'T00000001'; DELETE FROM external_channel_unmatched_senders WHERE provider_scope_id = 'T00000001'; DELETE FROM workflow_approval_medium_accounts WHERE medium = 'slack' AND provider_workspace_id = 'T00000001' AND projected"
L_ADMIN='-n control-plane exec deployment/control-api -i -c control-api -- node -'
L_SIGN_IN="${L_ADMIN}e <program>"
L_DB_GRANTS="${L_PSQL}DELETE FROM user_agents WHERE agent_name = 'chatllm' AND created_at >= '2026-12-21 21:55:33.674092+00'; DELETE FROM user_contexts WHERE context_id = 'context1' AND created_at >= '2026-12-21 21:55:33.674092+00'"
L_DB_MEMBER="${L_PSQL}SELECT origin FROM external_channel_identities WHERE medium = 'slack' AND provider_scope_id = 'T00000001' AND provider_account_id = 'U00000002' AND user_id = '00000000-0000-4000-8000-000000000002' AND disabled_at IS NULL"
# The texts of the four access checks, and the lane's bound of each wait.
ADMISSION_1='open channel with an empty list, a member created while it is open'
ADMISSION_2='channel restricted to an empty list'
ADMISSION_3='channel open again'
ADMISSION_4='open channel, the agent taken from the member'
ADMISSION_WAIT=90
# The lane's bound of the email-link read, written here on purpose so that a
# lane edit of it turns S53b red.
EMAIL_LINK_WAIT=30
# The bound of the lane's settle wait, a literal in the lane's source.
HANDOFF_READY="$(awk -F= '$1 == "HANDOFF_READY_SECONDS" { print $2; exit }' "$LANE")"
# The lane's log-wait bound and settle sleep, written here on purpose so that a
# lane edit of either turns S43 or S44 red.
LOG_WAIT=90
LOG_SETTLE=10
# S43's late line is served this many seconds after the first window read:
# after the log wait's 5 s sleep would end, before the settle sleep does.
LATE_AFTER=8

ADMIN_FIXTURE=fixture-admin-password

# stub_case <shell> <name> <mode> <state json> [action lines...]
# Runs the lane once against the stateful stub. Mode C takes its files from the
# case of the same name, or from MODE_C_FILES. The admin password is a fixture one
# and the developer's .env is not read. CASE_ADMIN_EMAIL is the ADMIN_EMAIL of the
# lane, empty unless a case sets it. Sets CASE (its directory),
# CASE_RC, CASE_SECS, CALLS (the stub log without the context) and CLEANUP_LOG.
stub_case() {
  local shell="$1" name="$2" mode="$3" state="$4" action start rc=0 runs
  shift 4
  CASE="$WORK/cases/$(printf '%s' "$shell" | tr / _)-$name"
  mkdir "$CASE" "$CASE/stub" "$CASE/evidence" "$CASE/tmp"
  printf '%s\n' "$state" >"$CASE/stub/state.json"
  if [ "$mode" = C ]; then cp "$WORK/mode-c/${MODE_C_FILES:-$name}/"* "$CASE/stub/"; fi
  : >"$CASE/stub/actions"
  for action in "$@"; do
    printf '%s\n' "$action" >>"$CASE/stub/actions"
  done
  start=$SECONDS
  env -i HOME="$HOME" PATH="$WORK/sbin:$PATH" SLACK_LANE_STUB_DIR="$CASE/stub" \
    SLACK_LANE_STUB_TABLE="$PROBE_TABLE" SLACK_LANE_STUB_MODE="$mode" SLACK_LANE_STUB_IMAGE="$fake_image" \
    KUBECONTEXT="$CONTEXT" MINIKUBE_PROFILE="$CONTEXT" T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 \
    E2E_DISABLE_CANONICAL_DOTENV=true ADMIN_PASSWORD="$ADMIN_FIXTURE" ADMIN_EMAIL="${CASE_ADMIN_EMAIL:-}" TMPDIR="$CASE/tmp/" \
    SLACK_LANE_EVIDENCE_DIR="$CASE/evidence" "$shell" "$LANE" </dev/null >"$CASE/out.txt" 2>&1 || rc=$?
  CASE_RC=$rc
  CASE_SECS=$((SECONDS - start))
  CASE_LABEL="$shell $name"
  CASE_FAILED=0
  CALLS="$CASE/calls.txt"
  sed "s/^\([a-z]*\) --context $CONTEXT /\1 /" "$CASE/stub/calls.log" >"$CALLS"
  runs="$(find "$CASE/evidence" -mindepth 1 -maxdepth 1 -type d -name 'run-*' | awk 'END { print NR }')"
  CLEANUP_LOG="$(find "$CASE/evidence" -mindepth 2 -maxdepth 2 -name cleanup.log)"
  if [ "$runs" -ne 1 ] || [ -z "$CLEANUP_LOG" ]; then
    fail "$CASE_LABEL: expected one run directory with cleanup.log, found $runs"
    CLEANUP_LOG="$CASE/missing-cleanup.log"
    : >"$CLEANUP_LOG"
    CASE_FAILED=1
  fi
}

# admission_case <shell> <name> <extra state fields> [action lines...]: a mode C
# run whose scenarios and email link are green, so the access checks run.
admission_case() {
  local shell="$1" name="$2" extra="$3"
  shift 3
  MODE_C_FILES=S53a stub_case "$shell" "$name" C \
    "{\"env\":\"\",\"objects\":{},\"revision\":\"rev-before\",\"nodeOptions\":\"\",$BOTS,\"counters\":{}$extra}" \
    "revision=rev-lane 3 $REV_READ_SUB" "revision=rev-before 5 $REV_READ_SUB" ${@+"$@"}
}

check() {
  local what="$1"
  shift
  if "$@"; then
    pass "$CASE_LABEL: $what"
  else
    fail "$CASE_LABEL: $what"
    CASE_FAILED=1
  fi
}

# Shows the case's output, stub log and cleanup.log when one of its checks failed.
case_end() {
  if [ "$CASE_FAILED" -ne 0 ]; then
    {
      echo "    --- $CASE_LABEL: exit $CASE_RC after ${CASE_SECS}s; output:"
      sed 's/^/    /' "$CASE/out.txt"
      echo '    --- stub log:'
      sed 's/^/    /' "$CALLS"
      echo '    --- cleanup.log:'
      sed 's/^/    /' "$CLEANUP_LOG"
    } >&2
  fi
}

has() { grep -Fq -- "$2" "$1"; }
lacks() { ! grep -Fq -- "$2" "$1"; }
exit_is() { [ "$CASE_RC" -eq "$1" ]; }
secs_below() { [ "$CASE_SECS" -lt "$1" ]; }
secs_at_least() { [ "$CASE_SECS" -ge "$1" ]; }
# count_is <n> <file> <exact line>
count_is() { [ "$(grep -Fxc -- "$3" "$2" || true)" -eq "$1" ]; }
count_at_least() { [ "$(grep -Fxc -- "$3" "$2" || true)" -ge "$1" ]; }
# starts_equal_dones <command line>: every call of it that logged `start` also
# logged `done`, and at least one did.
starts_equal_dones() {
  local starts dones
  starts="$(grep -Fxc -- "start $1" "$CALLS" || true)"
  dones="$(grep -Fxc -- "done $1" "$CALLS" || true)"
  [ "$starts" -gt 0 ] && [ "$starts" -eq "$dones" ]
}
# prefix_count_is <n> <file> <prefix>: lines that start with the prefix.
prefix_count() { P="$2" awk 'index($0, ENVIRON["P"]) == 1 { n++ } END { print n + 0 }' "$1"; }
prefix_count_is() { [ "$(prefix_count "$2" "$3")" -eq "$1" ]; }
# window_reads_is / window_reads_at_least <n>: reads of channel-reader's pod log
# done after the replay. The lane reads the whole pod log, so the settle wait's
# read before the replay is the same command line and is not counted.
window_reads() {
  awk 'index($0, "done -n channels exec fake-slack-provider-pod -c server -- node /app/server.cjs replay ") == 1 { on = 1; next }
    on && $0 == "done -n channels logs channel-reader-pod" { n++ }
    END { print n + 0 }' "$CALLS"
}
window_reads_is() { [ "$(window_reads)" -eq "$1" ]; }
window_reads_at_least() { [ "$(window_reads)" -ge "$1" ]; }
# last_line_no <exact line>: the stub log line number of its last occurrence (0: none).
last_line_no() { L="$1" awk '$0 == ENVIRON["L"] { n = NR } END { print n + 0 }' "$CALLS"; }
# before <exact line a> <exact line b>: the last a comes before the last b, both present.
before() {
  local a b
  a="$(last_line_no "$1")"
  b="$(last_line_no "$2")"
  [ "$a" -gt 0 ] && [ "$b" -gt "$a" ]
}
state_get() {
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify(s[process.argv[2]]))' \
    "$CASE/stub/state.json" "$1"
}
# admission_get <field>: a field of the stub's `admission` state (undefined: absent).
admission_get() {
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify((s.admission||{})[process.argv[2]]))' \
    "$CASE/stub/state.json" "$1"
}
admission_is() { [ "$(admission_get "$1")" = "$2" ]; }
# messages_sent_is <n>: messages of the second person the fake provider sent.
messages_sent_is() { prefix_count_is "$1" "$CALLS" 'done -n channels exec fake-slack-provider-pod -c server -- node /app/server.cjs admission '; }
# no_secret_kept: neither the admin password nor the admin session is in the
# lane's output, its evidence, its temporary directory or a kubectl command line.
no_secret_kept() {
  ! grep -rFq -e "$ADMIN_FIXTURE" -e fixture-admin-session "$CASE/out.txt" "$CASE/evidence" "$CASE/tmp" "$CALLS"
}
verdict_has() { find "$CASE/evidence" -name verdict.txt -exec grep -Fxq -- "$1" {} +; }
# admission_removed: cleanup removed what the access checks left: the second
# person, after the lane's channels and before control-api rolls out again, the
# grants, and the private directory with the admin session.
admission_removed() {
  admission_is member undefined && admission_is openedAt undefined &&
    before "done $L_DEL_B" "done $L_ADMIN" && before "done $L_ADMIN" "done $L_UNSET" &&
    count_is 1 "$CALLS" "done $L_DB_GRANTS" && [ -z "$(ls -A "$CASE/tmp")" ]
}
admission_cleanup_checks() {
  check "cleanup retired the person, deleted the grants and the session" admission_removed
  check "no secret is kept" no_secret_kept
  check "RESTORED" restored yes
  check "no FAIL line" lacks "$CLEANUP_LOG" "$FAIL_LINE"
  check "witness: cleanup ran" has "$CLEANUP_LOG" "$RESTORING"
  check "the stub modelled every call" no_unknown_calls
}
state_is() { [ "$(state_get "$1")" = "$2" ]; }
# db_cleanups_is <n>: the stub ran the lane's cleanup delete n times.
db_cleanups_is() {
  [ "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log((s.db&&s.db.cleanups)||0)' \
    "$CASE/stub/state.json")" -eq "$1" ]
}
# email_link_is <value>: the run directory's email-link.txt holds that one line.
email_link_is() {
  local file
  file="$(find "$CASE/evidence" -mindepth 2 -maxdepth 2 -name email-link.txt)"
  [ -n "$file" ] && [ "$(cat "$file")" = "$1" ]
}
# lane_channels_access_is <user id>: the lane made two creates, the Secrets and
# then the channels, and in the second the access of each lane
# CommunicationChannel names that user and nobody else.
lane_channels_access_is() {
  node -e '
const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean)
if (lines.length !== 2) process.exit(1)
const channels = JSON.parse(lines[1]).items.filter(item => item.kind === "CommunicationChannel")
const names = channels.map(item => item.metadata.name).sort().join(" ")
const want = JSON.stringify({ users: [process.argv[2]] })
process.exit(names === "lane-slack-a lane-slack-b" && channels.every(item => JSON.stringify(item.spec.access) === want) ? 0 : 1)
' "$CASE/stub/create-input.json" "$1"
}
# window_span_at_least <seconds>: the last window read started at least that
# many seconds after the first (the stub's windowReadAt start times).
window_span_at_least() {
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const t=s.windowReadAt;process.exit(Array.isArray(t)&&t.length>1&&t[t.length-1]-t[0]>=Number(process.argv[2])?0:1)' \
    "$CASE/stub/state.json" "$1"
}
no_change_calls() { ! grep -Eq '^start (-n [^ ]+ )?(create|apply|set|patch|delete) ' "$CALLS"; }
# no_unknown_calls: the stub modelled every call. A call it does not model ends
# with exit 98, which a lane read with `>/dev/null 2>&1 &&` would hide.
no_unknown_calls() { ! grep -q '^unknown ' "$CALLS"; }
one_start() { [ "$(grep -c '^start ' "$CALLS" || true)" -eq 1 ]; }
# restored <yes|no>: RESTORED for a run that changed everything; yes also
# requires channel-reader's credentials revision to be the pre-run one.
restored() {
  state_is env '""' && state_is objects '{}' && state_is nodeOptions '""' &&
    { [ "$1" = no ] || state_is revision '"rev-before"'; } &&
    [ "$(last_line_no "done $L_CAPI_ROLLOUT")" -gt 0 ] &&
    [ "$(last_line_no "done $L_CR_ROLLOUT")" -gt 0 ]
}
expected_cleanup_done() {
  printf 'done %s\n' "$L_READER_REMOVE" "$L_READER_READ" "$L_DEL_A" "$L_SEC_A" "$L_DEL_B" "$L_SEC_B" "$L_SEC_APPS" "$L_UNSET" \
    "$L_CAPI_ROLLOUT" "$L_ROOT_READ" "$L_DEL_F" "$L_DEL_CM" "$L_REV_READ" "$L_CR_ROLLOUT"
}
cleanup_done_lines() {
  L="start $L_READER_REMOVE" awk '$0 == ENVIRON["L"] { on = 1 } on && /^done /' "$CALLS"
}
cleanup_done_in_order() { [ "$(cleanup_done_lines)" = "$(expected_cleanup_done)" ]; }
setup_set_done() { grep -Fq -- "done $L_SETUP_SET_PREFIX" "$CALLS"; }
# setup_revision_reads <n>: the revision read is done n times before cleanup starts.
setup_revision_reads() {
  [ "$(S="start $L_READER_REMOVE" L="done $L_REV_READ" awk '$0 == ENVIRON["S"] { exit } $0 == ENVIRON["L"] { n++ } END { print n + 0 }' "$CALLS")" -eq "$1" ]
}
# setup_sequence: setup's finished calls that decide the order of the run, one
# word each, up to the first call of cleanup.
setup_sequence() {
  S="start $L_READER_REMOVE" P="done $L_READER_PATCH_PREFIX" E="done $L_SETUP_SET_PREFIX" awk '
    $0 == ENVIRON["S"] { exit }
    $0 == "done create -f -" { printf "create " }
    index($0, "done apply -f ") == 1 { printf "manifests " }
    index($0, ENVIRON["E"]) == 1 { printf "set-env " }
    index($0, "done -n channels rollout status deployment/fake-slack-provider ") == 1 { printf "fake-ready " }
    index($0, "done -n control-plane rollout status deployment/control-api ") == 1 { printf "control-api-ready " }
    index($0, ENVIRON["P"]) == 1 { printf "reader-patch " }' "$CALLS"
}
setup_sequence_is() { [ "$(setup_sequence)" = "$1 " ]; }
# preload_at_channel_create: NODE_OPTIONS held the rendered preload when the lane
# created its channels: one data: URL that decodes to slack-api-redirect.mjs with
# the fake provider's origin in place of the placeholder.
preload_at_channel_create() {
  node -e '
const fs = require("node:fs")
const assert = require("node:assert/strict")
const [state, source] = process.argv.slice(1, 3).map(file => fs.readFileSync(file, "utf8"))
const value = JSON.parse(state).nodeOptionsAtChannelCreate
const prefix = "--import=data:text/javascript;base64,"
assert.ok(value.startsWith(prefix), value)
const decoded = Buffer.from(value.slice(prefix.length), "base64").toString("utf8")
assert.ok(!decoded.includes("__FAKE_SLACK_ORIGIN__"))
assert.equal(decoded, source.replace("__FAKE_SLACK_ORIGIN__", process.argv[3]))
' "$CASE/stub/state.json" "$ROOT/scripts/e2e/fake-slack-provider/slack-api-redirect.mjs" \
    'http://fake-slack-provider.channels.svc.cluster.local:8080'
}
# text_before <a> <b>: in the lane's output, the line with a comes before the
# line with b, both present.
text_before() {
  A="$1" B="$2" awk 'index($0, ENVIRON["A"]) && !a { a = NR } index($0, ENVIRON["B"]) && !b { b = NR }
    END { exit !(a > 0 && b > a) }' "$CASE/out.txt"
}
settle_log_has() {
  local log
  log="$(find "$CASE/evidence" -mindepth 2 -maxdepth 2 -name channel-reader-settle.log)"
  [ -n "$log" ] && has "$log" "$1"
}
unset_done_before_root_read() {
  local unset_done read_start
  unset_done="$(last_line_no "done $L_UNSET")"
  read_start="$(last_line_no "start $L_ROOT_READ")"
  [ "$unset_done" -gt 0 ] && [ "$read_start" -gt "$unset_done" ]
}

# stub_direct <name> <state json> <stdin file> <kubectl args...>
# Runs the stateful stub once, without the lane, so the stub's own answers can
# be checked against kubectl's, in mode DIRECT_MODE (default A), with the action
# lines in DIRECT_ACTIONS (default none). Sets CASE,
# CASE_RC, CASE_LABEL and CALLS; the stub's stderr is "$CASE/err.txt".
stub_direct() {
  local name="$1" state="$2" input="$3"
  shift 3
  CASE="$WORK/cases/stub-$name"
  mkdir "$CASE" "$CASE/stub"
  printf '%s\n' "$state" >"$CASE/stub/state.json"
  printf '%s' "${DIRECT_ACTIONS:-}" >"$CASE/stub/actions"
  CASE_RC=0
  env -i HOME="$HOME" PATH="$PATH" SLACK_LANE_STUB_DIR="$CASE/stub" SLACK_LANE_STUB_TABLE="$PROBE_TABLE" \
    SLACK_LANE_STUB_MODE="${DIRECT_MODE:-A}" SLACK_LANE_STUB_IMAGE="$fake_image" "$WORK/sbin/kubectl" --context "$CONTEXT" "$@" \
    <"$input" >"$CASE/out.txt" 2>"$CASE/err.txt" || CASE_RC=$?
  CASE_LABEL="stub $name"
  CASE_FAILED=0
  CALLS="$CASE/calls.txt"
  sed "s/^\([a-z]*\) --context $CONTEXT /\1 /" "$CASE/stub/calls.log" >"$CALLS"
}
stub_direct_end() {
  if [ "$CASE_FAILED" -ne 0 ]; then
    {
      echo "    --- $CASE_LABEL: exit $CASE_RC; stderr:"
      sed 's/^/    /' "$CASE/err.txt"
      echo '    --- stub log:'
      sed 's/^/    /' "$CALLS"
      echo '    --- state.json:'
      sed 's/^/    /' "$CASE/stub/state.json"
    } >&2
  fi
}

# The stub answers a create over an existing object as kubectl does: `create -f`
# creates every other item, prints one AlreadyExists error per existing item
# and exits 1 (kubectl's create builder continues on error); `create configmap`
# exits 1 with its own prefix. Resource names in the errors are
# <plural>[.<group>], as the API server writes them. These checks always run.
cat >"$WORK/cases/stub-create-list.json" <<'JSON'
{"apiVersion":"v1","kind":"List","items":[
{"apiVersion":"v1","kind":"Secret","metadata":{"name":"fake-slack-provider-apps","namespace":"channels"}},
{"apiVersion":"clerum.io/v1alpha1","kind":"CommunicationChannel","metadata":{"name":"lane-slack-a","namespace":"channels"}},
{"apiVersion":"clerum.io/v1alpha1","kind":"CommunicationChannel","metadata":{"name":"lane-slack-b","namespace":"channels"}}]}
JSON
# Mode B: in mode A every create that holds a channel fails by design.
DIRECT_MODE=B stub_direct create-list '{"env":"","objects":{"communicationchannel/lane-slack-a":true,"secret/fake-slack-provider-apps":true},"revision":"rev-before","nodeOptions":"","counters":{}}' \
  "$WORK/cases/stub-create-list.json" create -f -
check 'exit 1' exit_is 1
check 'AlreadyExists for the existing Secret' has "$CASE/err.txt" \
  'Error from server (AlreadyExists): error when creating "STDIN": secrets "fake-slack-provider-apps" already exists'
check 'AlreadyExists for the existing channel' has "$CASE/err.txt" \
  'Error from server (AlreadyExists): error when creating "STDIN": communicationchannels.clerum.io "lane-slack-a" already exists'
check 'no error for the new channel' lacks "$CASE/err.txt" '"lane-slack-b"'
check 'the new channel is created, the others kept' state_is objects \
  '{"communicationchannel/lane-slack-a":true,"communicationchannel/lane-slack-b":true,"secret/fake-slack-provider-apps":true}'
check 'witness: the call ran to its end' count_is 1 "$CALLS" 'done create -f -'
stub_direct_end

stub_direct create-configmap '{"env":"","objects":{"configmap/fake-slack-provider":true},"revision":"rev-before","nodeOptions":"","counters":{}}' \
  /dev/null -n channels create configmap fake-slack-provider --from-file=server.cjs=server.cjs
check 'exit 1' exit_is 1
check 'already exists error' has "$CASE/err.txt" \
  'error: failed to create configmap: configmaps "fake-slack-provider" already exists'
check 'the ConfigMap is kept' state_is objects '{"configmap/fake-slack-provider":true}'
check 'witness: the call ran to its end' \
  prefix_count_is 1 "$CALLS" 'done -n channels create configmap fake-slack-provider '
stub_direct_end

stub_direct get-channel "$EMPTY_STATE" /dev/null -n channels get communicationchannel lane-slack-a
check 'exit 1' exit_is 1
check 'NotFound names the CRD resource' has "$CASE/err.txt" \
  'Error from server (NotFound): communicationchannels.clerum.io "lane-slack-a" not found'
check 'witness: the call ran to its end' count_is 1 "$CALLS" 'done -n channels get communicationchannel lane-slack-a'
stub_direct_end

# S39i: a malformed `stall=` line (its seconds are not <digits>[.<digits>]) is an
# unknown action, as every `stall=` line was at f70c3e3dfb: the call that reaches
# its occurrence logs `start`, does not stall, and ends with exit 98 and the
# stub's error. A well-formed line on the same read stalls, then answers.
if want_case S39i; then
  for stall in abc 30s; do
    DIRECT_ACTIONS="stall=$stall 1 $REV_READ_SUB" stub_direct "S39i-stall-$stall" "$EMPTY_STATE" /dev/null \
      -n channels get deployment channel-reader-chatllm \
      -o 'jsonpath={.spec.template.metadata.annotations.clerum\.io/credentials-revision}'
    check "S39i stall=$stall: exit 98" exit_is 98
    check "S39i stall=$stall: unknown action error" has "$CASE/err.txt" \
      "kubectl stub: unknown action 'stall=$stall' on line 1"
    check "S39i stall=$stall: no stall" test ! -e "$CASE/stub/marker-1"
    check "S39i stall=$stall: no answer" count_is 0 "$CALLS" "done $L_REV_READ"
    check "S39i stall=$stall witness: the read reached the action pass" count_is 1 "$CALLS" "start $L_REV_READ"
    stub_direct_end
  done
  DIRECT_ACTIONS="stall=0.2 1 $REV_READ_SUB" stub_direct S39i-stall-0.2 "$EMPTY_STATE" /dev/null \
    -n channels get deployment channel-reader-chatllm \
    -o 'jsonpath={.spec.template.metadata.annotations.clerum\.io/credentials-revision}'
  check 'S39i stall=0.2: exit 0' exit_is 0
  check 'S39i stall=0.2: the stall ran' test -s "$CASE/stub/marker-1"
  check 'S39i stall=0.2: the read answered' has "$CASE/out.txt" rev-before
  check 'S39i stall=0.2 witness: the read ran to its end' count_is 1 "$CALLS" "done $L_REV_READ"
  stub_direct_end
fi

for shell in $shells; do
  # S20: mode A, no signal. cleanup undoes every change, in order, once each.
  if want_case S20; then
    stub_case "$shell" S20 A "$EMPTY_STATE"
    check 'S20 exit 2' exit_is 2
    check 'S20 die message' has "$CASE/out.txt" 'FAIL: cannot create the lane channels'
    check 'S20 cleanup calls done in order, once each' cleanup_done_in_order
    check 'S20 RESTORED' restored no
    check 'S20 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S20 no second attempt' lacks "$CLEANUP_LOG" 'running it again'
    check 'S20 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S20 witness: setup set the env' setup_set_done
    check 'S20 the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S21: the env is already set. One call, no change, no FAIL line.
  if want_case S21; then
    stub_case "$shell" S21 A '{"env":"preexisting-root","objects":{},"revision":"rev-before","nodeOptions":"","counters":{}}'
    check 'S21 exit 2' exit_is 2
    check 'S21 die message' has "$CASE/out.txt" 'WORKFLOW_APPROVAL_SLACK_API_ROOT is already set on control-api'
    check 'S21 exactly one kubectl call' one_start
    check 'S21 witness: the one call is the root read' count_is 1 "$CALLS" "start $L_ROOT_READ"
    check 'S21 no create, apply, set, patch or delete' no_change_calls
    check 'S21 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S21 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S21 the env is left as found' state_is env '"preexisting-root"'
    case_end
  fi

  # S23: a cleanup call never returns. The watchdog ends it and cleanup goes on.
  if want_case S23; then
    stub_case "$shell" S23 A "$EMPTY_STATE" 'hang 1 delete secret fake-slack-provider-apps'
    check 'S23 exit 2' exit_is 2
    check 'S23 exceeded line' has "$CLEANUP_LOG" 'cleanup: kubectl delete secret exceeded 10s'
    check 'S23 FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S23 the unset is done after the hung call' before "start $L_SEC_APPS" "done $L_UNSET"
    check 'S23 the root read is done after the unset' before "done $L_UNSET" "done $L_ROOT_READ"
    check 'S23 the Secret is still in the state' state_is objects '{"secret/fake-slack-provider-apps":true}'
    check 'S23 ends inside 60 s' secs_below 60
    check 'S23 witness: the hung call started' count_is 1 "$CALLS" "start $L_SEC_APPS"
    check 'S23 witness: the hung call never ended' count_is 0 "$CALLS" "done $L_SEC_APPS"
    case_end
  fi

  # S38: a precondition refusal leaves the profile as found.
  if want_case S38; then
    stub_case "$shell" S38-channel A '{"env":"","objects":{"communicationchannel/lane-slack-a":true},"revision":"rev-before","nodeOptions":"","counters":{}}'
    check 'S38 channel: exit 2' exit_is 2
    check 'S38 channel: die message' has "$CASE/out.txt" 'communicationchannel lane-slack-a already exists'
    check 'S38 channel: no create, apply, set, patch or delete' no_change_calls
    check 'S38 channel: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 channel: the channel is left as found' state_is objects '{"communicationchannel/lane-slack-a":true}'
    check 'S38 channel: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 channel: witness: the refusing read ran' count_is 1 "$CALLS" 'done -n channels get communicationchannel lane-slack-a'
    case_end
  fi

  if want_case S38; then
    stub_case "$shell" S38-fake A '{"env":"","objects":{"deployment/fake-slack-provider":true},"revision":"rev-before","nodeOptions":"","counters":{}}'
    check 'S38 fake: exit 2' exit_is 2
    check 'S38 fake: die message' has "$CASE/out.txt" 'deployment fake-slack-provider already exists'
    check 'S38 fake: no create, apply, set, patch or delete' no_change_calls
    check 'S38 fake: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 fake: the Deployment is left as found' state_is objects '{"deployment/fake-slack-provider":true}'
    check 'S38 fake: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 fake: witness: the refusing read ran' count_is 1 "$CALLS" 'done -n channels get deployment fake-slack-provider'
    case_end
  fi

  # S38 lane objects: a Secret or the ConfigMap left by an earlier run is
  # refused before setup, so cleanup deletes nothing the run did not create.
  if want_case S38; then
    stub_case "$shell" S38-secret-apps A '{"env":"","objects":{"secret/fake-slack-provider-apps":true},"revision":"rev-before","nodeOptions":"","counters":{}}'
    check 'S38 secret-apps: exit 2' exit_is 2
    check 'S38 secret-apps: die message' has "$CASE/out.txt" \
      'secret fake-slack-provider-apps already exists; a previous run did not clean up'
    check 'S38 secret-apps: no create, apply, set, patch or delete' no_change_calls
    check 'S38 secret-apps: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 secret-apps: the Secret is left as found' state_is objects '{"secret/fake-slack-provider-apps":true}'
    check 'S38 secret-apps: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 secret-apps: witness: the refusing read ran' \
      count_is 1 "$CALLS" 'done -n channels get secret fake-slack-provider-apps'
    check 'S38 secret-apps: the stub modelled every call' no_unknown_calls
    case_end
  fi

  if want_case S38; then
    stub_case "$shell" S38-secret-channel A '{"env":"","objects":{"secret/cc-lane-slack-b-credentials":true},"revision":"rev-before","nodeOptions":"","counters":{}}'
    check 'S38 secret-channel: exit 2' exit_is 2
    check 'S38 secret-channel: die message' has "$CASE/out.txt" \
      'secret cc-lane-slack-b-credentials already exists; a previous run did not clean up'
    check 'S38 secret-channel: no create, apply, set, patch or delete' no_change_calls
    check 'S38 secret-channel: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 secret-channel: the Secret is left as found' state_is objects '{"secret/cc-lane-slack-b-credentials":true}'
    check 'S38 secret-channel: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 secret-channel: witness: the refusing read ran' \
      count_is 1 "$CALLS" 'done -n channels get secret cc-lane-slack-b-credentials'
    check 'S38 secret-channel: the stub modelled every call' no_unknown_calls
    case_end
  fi

  if want_case S38; then
    stub_case "$shell" S38-configmap A '{"env":"","objects":{"configmap/fake-slack-provider":true},"revision":"rev-before","nodeOptions":"","counters":{}}'
    check 'S38 configmap: exit 2' exit_is 2
    check 'S38 configmap: die message' has "$CASE/out.txt" \
      'configmap fake-slack-provider already exists; a previous run did not clean up'
    check 'S38 configmap: no create, apply, set, patch or delete' no_change_calls
    check 'S38 configmap: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 configmap: the ConfigMap is left as found' state_is objects '{"configmap/fake-slack-provider":true}'
    check 'S38 configmap: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 configmap: witness: the refusing read ran' \
      count_is 1 "$CALLS" 'done -n channels get configmap fake-slack-provider'
    check 'S38 configmap: the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S38 many: three leftovers give one refusal that names each of them with
  # the command that deletes it.
  if want_case S38; then
    many_state='{"env":"","objects":{"communicationchannel/lane-slack-a":true,"configmap/fake-slack-provider":true,"secret/fake-slack-provider-apps":true},"revision":"rev-before","nodeOptions":"","counters":{}}'
    stub_case "$shell" S38-many A "$many_state"
    check 'S38 many: exit 2' exit_is 2
    check 'S38 many: one refusal' prefix_count_is 1 "$CASE/out.txt" 'FAIL: '
    check 'S38 many: the refusal heads the list' has "$CASE/out.txt" \
      'FAIL: the profile holds objects from an earlier run:'
    for leftover in 'communicationchannel lane-slack-a' 'secret fake-slack-provider-apps' \
      'configmap fake-slack-provider'; do
      check "S38 many: names $leftover" has "$CASE/out.txt" \
        "$leftover already exists; a previous run did not clean up"
      check "S38 many: delete command for $leftover" has "$CASE/out.txt" \
        "Delete it with: kubectl --context $CONTEXT -n channels delete $leftover"
    done
    check 'S38 many: no create, apply, set, patch or delete' no_change_calls
    check 'S38 many: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 many: the objects are left as found' state_is objects \
      '{"communicationchannel/lane-slack-a":true,"configmap/fake-slack-provider":true,"secret/fake-slack-provider-apps":true}'
    check 'S38 many: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 many: witness: the checks ran past the first leftover' \
      count_is 1 "$CALLS" 'done -n channels get configmap fake-slack-provider'
    check 'S38 many: witness: the last check ran' \
      count_is 1 "$CALLS" 'done -n channels get deployment fake-slack-provider'
    check 'S38 many: the stub modelled every call' no_unknown_calls
    case_end
  fi

  if want_case S38; then
    stub_case "$shell" S38-reader A '{"env":"","objects":{},"revision":"rev-before","nodeOptions":"","channelReaderNotReady":true,"counters":{}}'
    check 'S38 reader: exit 2' exit_is 2
    check 'S38 reader: die message' has "$CASE/out.txt" 'channel-reader-chatllm is not Ready before the run'
    check 'S38 reader: no create, apply, set, patch or delete' no_change_calls
    check 'S38 reader: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S38 reader: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S38 reader: witness: the refusing read ran' \
      count_is 1 "$CALLS" 'done -n channels rollout status deployment/channel-reader-chatllm --timeout=120s'
    case_end
  fi

  # S39: mode B, setup settled on the lane's revision; cleanup waits until HCC
  # puts back the revision read before the run (rev-before).
  # Revision read occurrences: 1 precondition, 2 settle loop, 3 and later cleanup.
  # A `stall=` action counts entries instead: entry 4 is the second cleanup
  # read, and a read the 5 s cap ends during its stall logs nothing and takes no
  # occurrence of the other actions (S39f, S39g).
  if want_case S39a; then
    stub_case "$shell" S39a B "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB"
    check 'S39a exit 2' exit_is 2
    check 'S39a die message' has "$CASE/out.txt" 'the replay did not complete'
    check 'S39a no did-not-return line' lacks "$CLEANUP_LOG" "$STILL_CARRIES"
    check 'S39a no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39a RESTORED' restored yes
    check 'S39a witness: three cleanup revision reads done' count_is 5 "$CALLS" "done $L_REV_READ"
    check 'S39a witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39a witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  if want_case S39b; then
    stub_case "$shell" S39b B "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB"
    check 'S39b exit 2' exit_is 2
    check 'S39b did-not-return line' has "$CLEANUP_LOG" "$STILL_CARRIES"
    check 'S39b the line names both revisions' has "$CLEANUP_LOG" "$STILL_CARRIES (now rev-lane, before the run rev-before)"
    check 'S39b FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check "S39b the state keeps the lane's revision" state_is revision '"rev-lane"'
    check 'S39b witness: at least two cleanup revision reads done' count_at_least 4 "$CALLS" "done $L_REV_READ"
    check 'S39b witness: the final rollout is done' count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    check 'S39b witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39b witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  if want_case S39c; then
    stub_case "$shell" S39c B "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      'revision=rev-before 3 rollout status deployment/channel-reader-chatllm'
    check 'S39c exit 2' exit_is 2
    check 'S39c did-not-return line' has "$CLEANUP_LOG" "$STILL_CARRIES"
    check 'S39c FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39c RESTORED at the end' restored yes
    check 'S39c witness: at least two cleanup revision reads done' count_at_least 4 "$CALLS" "done $L_REV_READ"
    check 'S39c witness: the final rollout is done' count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    check 'S39c witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39c witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  if want_case S39d; then
    stub_case "$shell" S39d B "$EMPTY_STATE" "fail=1 3 $REV_READ_SUB"
    check 'S39d exit 2' exit_is 2
    check 'S39d FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39d exactly one cleanup revision read started' count_is 3 "$CALLS" "start $L_REV_READ"
    check 'S39d witness: the failed read ran' count_is 1 "$CALLS" "fail $L_REV_READ"
    check 'S39d witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39d witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S39e: the first cleanup read finds a revision that is neither the lane's nor
  # the pre-run one (HCC has not finished); cleanup keeps waiting until the
  # pre-run revision is back.
  if want_case S39e; then
    stub_case "$shell" S39e B "$EMPTY_STATE" "revision=rev-mid 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB"
    check 'S39e exit 2' exit_is 2
    check 'S39e die message' has "$CASE/out.txt" 'the replay did not complete'
    check 'S39e three cleanup revision reads done' count_is 5 "$CALLS" "done $L_REV_READ"
    check 'S39e no did-not-return line' lacks "$CLEANUP_LOG" "$STILL_CARRIES"
    check 'S39e no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39e RESTORED' restored yes
    check 'S39e witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39e witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S39f: the second cleanup revision read stalls before it runs and the 5 s cap
  # ends it (the T2 run of PR #1962 at f70c3e3dfb). The wait reads again
  # instead of failing; HCC never puts the revision back here, so it ends at its
  # bound.
  if want_case S39f; then
    stub_case "$shell" S39f B "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      'revision=rev-before 3 rollout status deployment/channel-reader-chatllm' \
      "stall=3600 4 $REV_READ_SUB"
    check 'S39f exit 2' exit_is 2
    check 'S39f witness: the cap ended a revision read' \
      count_at_least 1 "$CLEANUP_LOG" 'cleanup: kubectl get deployment exceeded 5s'
    check 'S39f witness: the stalled read entered the stub' test -s "$CASE/stub/marker-3"
    check 'S39f witness: the ended read never logged start' starts_equal_dones "$L_REV_READ"
    check 'S39f did-not-return line' has "$CLEANUP_LOG" "$STILL_CARRIES"
    check 'S39f a revision read after the capped one' count_at_least 4 "$CALLS" "done $L_REV_READ"
    check 'S39f FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39f RESTORED at the end' restored yes
    check 'S39f witness: the final rollout is done' count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    check 'S39f witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39f witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S39g: the same stall, and the read after it finds the pre-run revision back
  # (entry 5 is occurrence 4, entry 6 occurrence 5).
  if want_case S39g; then
    stub_case "$shell" S39g B "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB" "stall=3600 4 $REV_READ_SUB"
    check 'S39g exit 2' exit_is 2
    check 'S39g die message' has "$CASE/out.txt" 'the replay did not complete'
    check 'S39g no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39g no did-not-return line' lacks "$CLEANUP_LOG" "$STILL_CARRIES"
    check 'S39g witness: the cap ended a revision read' \
      count_at_least 1 "$CLEANUP_LOG" 'cleanup: kubectl get deployment exceeded 5s'
    check 'S39g witness: the stalled read entered the stub' test -s "$CASE/stub/marker-3"
    check 'S39g witness: three cleanup revision reads done' count_is 5 "$CALLS" "done $L_REV_READ"
    check 'S39g RESTORED' restored yes
    check 'S39g witness: the setup read recorded the revision' setup_revision_reads 2
    check 'S39g witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S39h: every revision read after the first cleanup one hangs and is ended at
  # the cap. The wait still stops at its bound, before the read of occurrence 10
  # (which fails, so a wait without the bound ends the lane, as in S41).
  if want_case S39h; then
    stub_case "$shell" S39h B "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "hang 4 $REV_READ_SUB" "hang 5 $REV_READ_SUB" "hang 6 $REV_READ_SUB" \
      "hang 7 $REV_READ_SUB" "hang 8 $REV_READ_SUB" "hang 9 $REV_READ_SUB" \
      "fail=97 10 $REV_READ_SUB"
    check 'S39h exit 2' exit_is 2
    check 'S39h FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S39h did-not-return line keeps the last read revision' \
      has "$CLEANUP_LOG" "$STILL_CARRIES (now rev-lane, before the run rev-before)"
    check 'S39h the cap ended the hung reads' \
      count_at_least 2 "$CLEANUP_LOG" 'cleanup: kubectl get deployment exceeded 5s'
    check 'S39h the wait stopped at its bound' count_is 0 "$CALLS" "fail $L_REV_READ"
    check 'S39h witness: the wait kept reading' count_at_least 5 "$CALLS" "start $L_REV_READ"
    check 'S39h witness: the final rollout is done' count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    check "S39h the state keeps the lane's revision" state_is revision '"rev-lane"'
    check 'S39h witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S40: the root read inside cleanup exits 1 (occurrence 3 in mode A: the
  # precondition and the check after the rollout come first).
  if want_case S40; then
    stub_case "$shell" S40 A "$EMPTY_STATE" 'fail=1 3 get deployment control-api -o'
    check 'S40 exit 2' exit_is 2
    check 'S40 cannot-confirm line' has "$CLEANUP_LOG" 'cleanup: cannot confirm that WORKFLOW_APPROVAL_SLACK_API_ROOT was removed from control-api'
    check 'S40 FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S40 the state has no env value' state_is env '""'
    check 'S40 one start for the cleanup root read' count_is 3 "$CALLS" "start $L_ROOT_READ"
    check 'S40 witness: the unset is done before the read' unset_done_before_root_read
    check 'S40 witness: the failed read ran' count_is 1 "$CALLS" "fail $L_ROOT_READ"
    check 'S40 witness: delete -f is done' count_is 1 "$CALLS" "done $L_DEL_F"
    check 'S40 witness: the ConfigMap delete is done' count_is 1 "$CALLS" "done $L_DEL_CM"
    check 'S40 witness: the channel-reader rollout is done' count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    case_end
  fi

  # S41: mode B, HCC never patches the revision (the settle loop's first read,
  # occurrence 2, puts rev-before back). The settle wait lasts its whole bound
  # in real time before the lane gives up with its message. A bounded wait
  # reads the revision at most 25 times; the 30th read fails, so a wait without
  # its bound ends the lane instead of hanging the suite. The time check covers
  # the whole run, setup and cleanup included, and checks the lower edge only.
  if want_case S41; then
    stub_case "$shell" S41 B "$EMPTY_STATE" "revision=rev-before 2 $REV_READ_SUB" \
      "fail=97 30 $REV_READ_SUB"
    check 'S41 exit 2' exit_is 2
    check 'S41 die message' has "$CASE/out.txt" \
      "channel-reader-chatllm did not settle with the lane channels in ${HANDOFF_READY}s"
    check "S41 the run lasted at least ${HANDOFF_READY}s" secs_at_least "$HANDOFF_READY"
    check 'S41 the state keeps the revision found before the run' state_is revision '"rev-before"'
    check 'S41 witness: the settle loop read the revision more than once' count_at_least 3 "$CALLS" "done $L_REV_READ"
    check 'S41 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S43: mode C. channel-reader's log holds every expected Provider Event line
  # and every expected accepted: duplicate line from the first read after the
  # replay, so the log wait ends at once, and the fake provider's log holds
  # every context scenario's terminal line, so the context wait's one read ends
  # it too. One more Provider Event line (scenario 1's) lands LATE_AFTER
  # seconds after the first read: after the loop's 5 s sleep would end, before
  # the settle sleep does. The read after the settle sleep is the one the
  # verdict uses, so scenario 1, and only it, is red for its Provider Event
  # count and the lane exits 1. Cleanup restores the profile (revision read
  # occurrence 5, as in S39a).
  if want_case S43; then
    stub_case "$shell" S43 C \
      "{\"env\":\"\",\"objects\":{},\"revision\":\"rev-before\",\"nodeOptions\":\"\",$BOTS,\"counters\":{},\"windowLateAfterSeconds\":$LATE_AFTER}" \
      "revision=rev-lane 3 $REV_READ_SUB" "revision=rev-before 5 $REV_READ_SUB"
    check 'S43 exit 1' exit_is 1
    check 'S43 red scenario' has "$CASE/out.txt" 'SCENARIO FAIL'
    check 'S43 scenario 1 is red for the late Provider Event line only' count_is 1 "$CASE/out.txt" \
      'SCENARIO FAIL: a mention of bot A reaches both apps, B first: expected 1 Provider Event line(s), saw 2'
    check 'S43 one red scenario' has "$CASE/out.txt" 'scenarios: 12 passed, 1 failed'
    check 'S43 LANE_EXIT=1' has "$CASE/out.txt" 'LANE_EXIT=1'
    check 'S43 no log read failed' lacks "$CASE/out.txt" 'cannot read channel-reader-chatllm logs'
    check 'S43 witness: the log is read exactly three times after the replay (log wait, context wait, settle)' \
      window_reads_is 3
    check 'S43 witness: the replay is done once' \
      prefix_count_is 1 "$CALLS" 'done -n channels exec fake-slack-provider-pod -c server -- node /app/server.cjs replay '
    check 'S43 RESTORED' restored yes
    check 'S43 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S43 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S44: mode C. channel-reader's log stays one Provider Event line (M4's, the
  # last scenario's) short after the replay, with every expected accepted:
  # duplicate line, so the log wait runs to its bound; the context wait reads
  # once (M4's failure reply is in the fake provider's log), the lane sleeps the
  # settle and reads again; the verdict is red for M4's Provider Event count
  # only. A correct wait reads the log about 21 times after
  # the replay; the 31st read of the pod log (the settle wait's read comes
  # first, so it is the 30th after the replay) fails, so a wait without its
  # bound ends the lane instead of hanging the suite. The time check covers the
  # reads after the replay, from the first to the last, and checks the lower
  # edge only.
  if want_case S44; then
    stub_case "$shell" S44 C "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB" \
      'fail=97 31 logs channel-reader-pod'
    check 'S44 exit 1' exit_is 1
    check 'S44 red scenario' has "$CASE/out.txt" 'SCENARIO FAIL'
    check 'S44 M4 is red for the missing Provider Event line only' count_is 1 "$CASE/out.txt" \
      'SCENARIO FAIL: M4 a history read refused with missing_scope fails closed: expected 1 Provider Event line(s), saw 0'
    check 'S44 one red scenario' has "$CASE/out.txt" 'scenarios: 12 passed, 1 failed'
    check 'S44 LANE_EXIT=1' has "$CASE/out.txt" 'LANE_EXIT=1'
    check 'S44 no log read failed' lacks "$CASE/out.txt" 'cannot read channel-reader-chatllm logs'
    check "S44 window reads span at least $((LOG_WAIT + LOG_SETTLE - 2))s" \
      window_span_at_least $((LOG_WAIT + LOG_SETTLE - 2))
    check 'S44 witness: the log wait read the log at least 3 times after the replay' \
      window_reads_at_least 3
    check 'S44 witness: the replay is done once' \
      prefix_count_is 1 "$CALLS" 'done -n channels exec fake-slack-provider-pod -c server -- node /app/server.cjs replay '
    check 'S44 RESTORED' restored yes
    check 'S44 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S44 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    case_end
  fi

  # S45: a setup step that fails exits 2 with its own message (the header's
  # harness failure), not with the failed command's status. Each case fails one
  # setup call once; cleanup still runs.
  if want_case S45; then
    stub_case "$shell" S45a A "$EMPTY_STATE" 'fail=1 1 get pods -A'
    check 'S45a exit 2' exit_is 2
    check 'S45a die message' has "$CASE/out.txt" 'FAIL: cannot list the images running in the cluster'
    check 'S45a no create, apply, set, patch or delete' no_change_calls
    check 'S45a witness: the failed call ran' prefix_count_is 1 "$CALLS" 'fail get pods -A '
    check 'S45a witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45a no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    # No run flag is set yet, so nothing changed: the state is the one found.
    check 'S45a the env is left as found' state_is env '""'
    check 'S45a no object is left' state_is objects '{}'
    check 'S45a the revision is left as found' state_is revision '"rev-before"'
    check 'S45a the stub modelled every call' no_unknown_calls
    case_end

    stub_case "$shell" S45b A "$EMPTY_STATE" 'fail=1 1 create -f -'
    check 'S45b exit 2' exit_is 2
    check 'S45b die message' has "$CASE/out.txt" 'FAIL: cannot create the Secrets of the lane channels'
    check 'S45b witness: the failed call ran' prefix_count_is 1 "$CALLS" 'fail create -f -'
    check 'S45b witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45b no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    # The stub's fail= ends the create before it changes the state, so the
    # call log shows that cleanup undid the create.
    check 'S45b cleanup deleted the lane channels' count_is 1 "$CALLS" "done $L_DEL_A"
    check "S45b cleanup waited for channel-reader's rollout" count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    check 'S45b the stub modelled every call' no_unknown_calls
    case_end

    stub_case "$shell" S45c A "$EMPTY_STATE" 'fail=1 1 create configmap fake-slack-provider'
    check 'S45c exit 2' exit_is 2
    check 'S45c die message' has "$CASE/out.txt" 'FAIL: cannot create configmap fake-slack-provider'
    check 'S45c witness: the failed call ran' \
      prefix_count_is 1 "$CALLS" 'fail -n channels create configmap fake-slack-provider '
    check 'S45c witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45c no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S45c no object is left' state_is objects '{}'
    check 'S45c the revision is the pre-run one' state_is revision '"rev-before"'
    check 'S45c cleanup deleted the ConfigMap' count_is 1 "$CALLS" "done $L_DEL_CM"
    check 'S45c the stub modelled every call' no_unknown_calls
    case_end

    stub_case "$shell" S45d A "$EMPTY_STATE" 'fail=1 1 apply -f'
    check 'S45d exit 2' exit_is 2
    check 'S45d die message' has "$CASE/out.txt" \
      "FAIL: cannot apply $ROOT/scripts/e2e/fake-slack-provider/manifests.yaml"
    check 'S45d witness: the failed call ran' prefix_count_is 1 "$CALLS" 'fail apply -f '
    check 'S45d witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45d no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S45d no object is left' state_is objects '{}'
    check 'S45d cleanup deleted the manifests' count_is 1 "$CALLS" "done $L_DEL_F"
    check 'S45d the stub modelled every call' no_unknown_calls
    case_end

    # The substring matches setup's `set env …=http…`, not cleanup's unset.
    stub_case "$shell" S45e A "$EMPTY_STATE" "fail=1 1 $ROOT_ENV=http"
    check 'S45e exit 2' exit_is 2
    check 'S45e die message' has "$CASE/out.txt" "FAIL: cannot set $ROOT_ENV on control-api"
    check 'S45e witness: the failed call ran' prefix_count_is 1 "$CALLS" "fail $L_SETUP_SET_PREFIX"
    check 'S45e witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45e no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S45e no object is left' state_is objects '{}'
    check 'S45e cleanup unset the env' count_is 1 "$CALLS" "done $L_UNSET"
    check "S45e cleanup waited for control-api's rollout" count_is 1 "$CALLS" "done $L_CAPI_ROLLOUT"
    check "S45e cleanup waited for channel-reader's rollout" count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
    check 'S45e RESTORED' restored yes
    check 'S45e the stub modelled every call' no_unknown_calls
    case_end

    # Revision read occurrences: 1 precondition, 2 the settle loop's first read.
    stub_case "$shell" S45f B "$EMPTY_STATE" "fail=1 2 $REV_READ_SUB"
    check 'S45f exit 2' exit_is 2
    check 'S45f die message' has "$CASE/out.txt" 'FAIL: cannot read deployment/channel-reader-chatllm'
    check 'S45f witness: the failed call ran' prefix_count_is 1 "$CALLS" "fail $L_REV_READ"
    check 'S45f witness: the precondition read was done' setup_revision_reads 1
    check 'S45f witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45f no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S45f RESTORED' restored yes
    check 'S45f the stub modelled every call' no_unknown_calls
    case_end

    stub_case "$shell" S45g B "$EMPTY_STATE" 'fail=1 1 restartCount'
    check 'S45g exit 2' exit_is 2
    check 'S45g die message' has "$CASE/out.txt" 'FAIL: cannot read the restart count of channel-reader-pod'
    check 'S45g witness: the failed call ran' \
      prefix_count_is 1 "$CALLS" 'fail -n channels get pod channel-reader-pod -o jsonpath={.status.containerStatuses[0].restartCount}'
    check 'S45g witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S45g no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S45g RESTORED' restored yes
    check 'S45g the stub modelled every call' no_unknown_calls
    case_end

    # The ConfigMap patch fails: no channel is created, so no channel-reader pod
    # starts, and cleanup still confirms that the key is absent.
    stub_case "$shell" S45h A "$EMPTY_STATE" 'fail=1 1 patch configmap clerum-channel-reader-config'
    check 'S45h exit 2' exit_is 2
    check 'S45h die message' has "$CASE/out.txt" \
      'FAIL: cannot add NODE_OPTIONS to configmap clerum-channel-reader-config'
    check 'S45h witness: the failed call ran' prefix_count_is 1 "$CALLS" "fail $L_READER_PATCH_PREFIX"
    check 'S45h no channel was created' state_is createdKinds '["secret"]'
    check 'S45h cleanup removed the key and read it' before "done $L_READER_REMOVE" "done $L_READER_READ"
    check 'S45h no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S45h RESTORED' restored yes
    check 'S45h the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S46: an earlier run left the key and a channel. One refusal names both, the
  # key first with its two commands; nothing is changed.
  if want_case S46; then
    stub_case "$shell" S46 A \
      '{"env":"","objects":{"communicationchannel/lane-slack-a":true},"revision":"rev-before","nodeOptions":"--import=data:leftover","counters":{}}'
    check 'S46 exit 2' exit_is 2
    check 'S46 one refusal' prefix_count_is 1 "$CASE/out.txt" 'FAIL: '
    check 'S46 names the key and the ConfigMap' has "$CASE/out.txt" \
      'NODE_OPTIONS is already set on configmap clerum-channel-reader-config; a previous run did not clean up, or another tool set it.'
    check 'S46 the command that removes the key' has "$CASE/out.txt" \
      "Remove it first with: kubectl --context $CONTEXT $L_READER_PATCH_QUOTED"
    check 'S46 the command that restarts the pods' has "$CASE/out.txt" \
      "restart the pods that read it: kubectl --context $CONTEXT -n channels delete pod -l app=channel-reader"
    check 'S46 the key comes before the channel' text_before 'NODE_OPTIONS is already set' \
      'communicationchannel lane-slack-a already exists'
    check 'S46 no create, apply, set, patch or delete' no_change_calls
    check 'S46 the key is left as found' state_is nodeOptions '"--import=data:leftover"'
    check 'S46 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S46 witness: the refusing read ran' count_is 1 "$CALLS" "done $L_READER_READ"
    check 'S46 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S46 the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S47: the order of the run. channel-reader calls auth.test once at start-up,
  # so the channels, which make HCC start the pod, come after everything the call
  # needs; in cleanup the key is gone before the first channel delete, which
  # makes HCC start another pod.
  if want_case S47; then
    stub_case "$shell" S47 A "$EMPTY_STATE"
    check 'S47 exit 2' exit_is 2
    check 'S47 setup order' setup_sequence_is \
      'create manifests set-env fake-ready control-api-ready reader-patch create'
    check 'S47 the Secrets come first, the channels last' state_is createdKinds \
      '["secret","communicationchannel"]'
    check 'S47 the preload was in the ConfigMap when the channels were created' preload_at_channel_create
    check 'S47 the key was gone at the last channel delete' state_is nodeOptionsAtChannelDelete '""'
    check 'S47 the key was removed and read before the first channel delete' cleanup_done_in_order
    check 'S47 witness: a channel was deleted' count_is 1 "$CALLS" "done $L_DEL_A"
    check 'S47 the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S49: mode B. channel-reader settles but never connects app B, so the lane
  # stops before the replay and says why. A bounded wait reads the revision at
  # most 25 times; the 30th read fails, as in S41.
  if want_case S49; then
    stub_case "$shell" S49 B \
      '{"env":"","objects":{},"revision":"rev-before","nodeOptions":"","slackConnected":["fake_bot_a"],"counters":{}}' \
      "fail=97 30 $REV_READ_SUB"
    check 'S49 exit 2' exit_is 2
    check 'S49 die message names the missing app only' has "$CASE/out.txt" \
      "its Slack adapters did not connect to fake-slack-provider: no '[Slack] Connected as' line for fake_bot_b; slack_connect_failed lines: 0."
    check "S49 the run lasted at least ${HANDOFF_READY}s" secs_at_least "$HANDOFF_READY"
    check 'S49 the settle log is kept' settle_log_has '[Slack] Connected as @fake_bot_a'
    check 'S49 no replay' lacks "$CALLS" 'node /app/server.cjs replay'
    check 'S49 witness: the settle wait read the log more than once' \
      count_at_least 2 "$CALLS" 'done -n channels logs channel-reader-pod'
    check 'S49 RESTORED' restored yes
    check 'S49 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S49 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S49 the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S50: cleanup cannot remove the key (patch), or cannot read it back (read).
  # It says so with the commands that repair it, and restores everything else.
  if want_case S50; then
    for step in patch read; do
      if [ "$step" = patch ]; then
        action="fail=1 1 ${L_READER_REMOVE#-n channels }" failed_line="$L_READER_REMOVE"
      else
        action="fail=1 2 ${L_READER_READ#-n channels }" failed_line="$L_READER_READ"
      fi
      stub_case "$shell" "S50-$step" A "$EMPTY_STATE" "$action"
      check "S50 $step: exit 2" exit_is 2
      check "S50 $step: cannot-confirm line with the repair commands" has "$CLEANUP_LOG" \
        "cleanup: cannot confirm that NODE_OPTIONS was removed from configmap clerum-channel-reader-config; remove it with: kubectl --context $CONTEXT $L_READER_PATCH_QUOTED and restart the pods that read it: kubectl --context $CONTEXT -n channels delete pod -l app=channel-reader"
      check "S50 $step: FAIL line" has "$CLEANUP_LOG" "$FAIL_LINE"
      check "S50 $step: witness: the failed call ran" count_is 1 "$CALLS" "fail $failed_line"
      check "S50 $step: the lane objects are gone" state_is objects '{}'
      check "S50 $step: the env is gone" state_is env '""'
      check "S50 $step: control-api's rollout is done" count_is 1 "$CALLS" "done $L_CAPI_ROLLOUT"
      check "S50 $step: channel-reader's rollout is done" count_is 1 "$CALLS" "done $L_CR_ROLLOUT"
      check "S50 $step: the stub modelled every call" no_unknown_calls
      case_end
    done
  fi

  # S53: mode C, every scenario green. S53a: the email-link read finds origin
  # email; the lane exits 0 and cleanup deletes the fixture team's rows once.
  # The created lane channels give access to the user whose id the lane read.
  # S53b: the account is linked by code; the read runs to its bound and the
  # lane exits 1, though every scenario is green.
  if want_case S53; then
    stub_case "$shell" S53a C "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB"
    check 'S53a exit 0' exit_is 0
    check 'S53a no red scenario' lacks "$CASE/out.txt" 'SCENARIO FAIL'
    check 'S53a every scenario green' has "$CASE/out.txt" 'scenarios: 13 passed, 0 failed'
    check 'S53a every users.info lookup expected' has "$CASE/out.txt" \
      'CHECK PASS: every users.info (POST) lookup is an expected account check (59 ids) or a name of an included author (4 ids)'
    check "S53a witness: the fake provider's log is read by the context wait, after the settle and by the 4 access checks" \
      count_is 6 "$CALLS" 'done -n channels logs fake-slack-provider-pod -c server'
    check 'S53a EMAIL LINK OK' has "$CASE/out.txt" \
      'EMAIL LINK OK: Slack account U00000001 of T00000001 is linked to admin@evenfire.local by email'
    check 'S53a LANE_EXIT=0' has "$CASE/out.txt" 'LANE_EXIT=0'
    check 'S53a email-link.txt records email' email_link_is email
    check 'S53a witness: the email-link read ran once' count_is 1 "$CALLS" "done $L_DB_LINK"
    check 'S53a witness: the preconditions read the lane rows' count_is 1 "$CALLS" "done $L_DB_LANE_ROWS"
    check 'S53a witness: the preconditions read the fixture users' count_is 1 "$CALLS" "done $L_DB_USERS"
    check "S53a witness: the preconditions read the fixture user's id" count_is 1 "$CALLS" "done $L_DB_USER_ID"
    check 'S53a each lane channel gives access to the fixture user' \
      lane_channels_access_is 00000000-0000-4000-8000-000000000001
    check 'S53a cleanup deleted the team rows once' count_is 1 "$CALLS" "done $L_DB_CLEANUP"
    check 'S53a the stub ran the delete once' db_cleanups_is 1
    check 'S53a RESTORED' restored yes
    check 'S53a no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S53a witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S53a the stub modelled every call' no_unknown_calls
    case_end

    stub_case "$shell" S53b C \
      '{"env":"","objects":{},"revision":"rev-before","nodeOptions":"","slackConnected":["fake_bot_a","fake_bot_b"],"counters":{},"db":{"emailLinkOrigin":"code"}}' \
      "revision=rev-lane 3 $REV_READ_SUB" "revision=rev-before 5 $REV_READ_SUB"
    check 'S53b exit 1' exit_is 1
    check 'S53b no red scenario' lacks "$CASE/out.txt" 'SCENARIO FAIL'
    check 'S53b EMAIL LINK FAIL names the origin' has "$CASE/out.txt" \
      "EMAIL LINK FAIL: Slack account U00000001 of T00000001 has no active identity of admin@evenfire.local with origin email after ${EMAIL_LINK_WAIT}s (origin 'code')"
    check 'S53b LANE_EXIT=1' has "$CASE/out.txt" 'LANE_EXIT=1'
    check 'S53b the access checks do not run' verdict_has 'ADMISSION NOT RUN: a scenario or the email link is red'
    check 'S53b no admin call' count_is 0 "$CALLS" "start $L_ADMIN"
    check 'S53b no sign-in' count_is 0 "$CALLS" "start $L_SIGN_IN"
    check 'S53b email-link.txt records code' email_link_is code
    check 'S53b witness: the email-link read ran more than once' count_at_least 2 "$CALLS" "done $L_DB_LINK"
    check 'S53b cleanup deleted the team rows once' count_is 1 "$CALLS" "done $L_DB_CLEANUP"
    check 'S53b RESTORED' restored yes
    check 'S53b no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S53b the stub modelled every call' no_unknown_calls
    case_end
  fi

  # The four access checks, green.
  if want_case admission; then
    admission_case "$shell" admission ''
    check 'exit 0' exit_is 0
    check 'check 1 passes' verdict_has "ADMISSION PASS: $ADMISSION_1: admitted, linked by email"
    check 'check 2 passes' verdict_has "ADMISSION PASS: $ADMISSION_2: refused, with a notice"
    check 'check 3 passes' verdict_has "ADMISSION PASS: $ADMISSION_3: admitted"
    check 'check 4 passes' verdict_has "ADMISSION PASS: $ADMISSION_4: refused, with a second notice"
    check 'LANE_EXIT=0' verdict_has 'LANE_EXIT=0'
    check 'the admin operations, in order' admission_is operations \
      '["login","set-access members","set-access workspace","create-user","set-access members","set-access workspace","revoke-agent","retire-user"]'
    check 'witness: four messages were sent' messages_sent_is 4
    check 'witness: the identity was read' count_is 1 "$CALLS" "done $L_DB_MEMBER"
    admission_cleanup_checks
    case_end
  fi

  # With unified accounts the administrator signs in with the address, and the lane
  # says so when it is missing.
  if want_case admission-canonical; then
    CASE_ADMIN_EMAIL=admin@evenfire.local
    admission_case "$shell" admission-canonical ',"identityMode":"canonical"'
    CASE_ADMIN_EMAIL=''
    check 'exit 0' exit_is 0
    check 'witness: two requests signed in' count_is 2 "$CALLS" "done $L_SIGN_IN"
    check 'witness: four messages were sent' messages_sent_is 4
    admission_cleanup_checks
    case_end

    admission_case "$shell" admission-canonical-no-email ',"identityMode":"canonical"'
    check 'exit 2' exit_is 2
    check 'the harness line names ADMIN_EMAIL' has "$CASE/out.txt" \
      'ADMISSION HARNESS FAIL: the admin login on control-api failed: ADMIN_EMAIL is not set.'
    check 'witness: the capabilities were asked, and nothing else' count_is 1 "$CALLS" "done $L_SIGN_IN"
    check 'no admin operation' admission_is operations undefined
    check 'no secret is kept' no_secret_kept
    check 'RESTORED' restored yes
    case_end
  fi

  # Each check turns red when channel-reader logs the other line for its message,
  # when the notices differ, or when the account is not linked by email. The phase
  # ends there and the lane exits 1.
  if want_case admission-red; then
    while IFS='~' read -r name extra sent line; do
      admission_case "$shell" "admission-red-$name" "$extra"
      check 'exit 1' exit_is 1
      check 'the red line' verdict_has "ADMISSION FAIL: $line"
      check 'LANE_EXIT=1' verdict_has 'LANE_EXIT=1'
      check "witness: $sent message(s) were sent" messages_sent_is "$sent"
      check 'the checks before it passed' prefix_count_is "$((sent - 1))" "$CASE/out.txt" 'ADMISSION PASS: '
      admission_cleanup_checks
      case_end
    done <<ROWS
1~,"admissionOutcome":{"1":"refused"}~1~$ADMISSION_1: expected admitted, the message was refused
2~,"admissionOutcome":{"2":"admitted"}~2~$ADMISSION_2: expected refused, the message was admitted
3~,"admissionOutcome":{"3":"refused"}~3~$ADMISSION_3: expected admitted, the message was refused
4~,"admissionOutcome":{"4":"admitted"}~4~$ADMISSION_4: expected refused, the message was admitted
read-failed~,"admissionOutcome":{"1":"read-failed"}~1~$ADMISSION_1: expected admitted, the sender was let in and then the context read of the message failed
no-notice~,"admissionNotices":{"2":0}~2~$ADMISSION_2: expected 1 notice(s) to U00000002 in this run, the fake provider got 0
no-second-notice~,"admissionNotices":{"4":0}~4~$ADMISSION_4: expected 2 notice(s) to U00000002 in this run, the fake provider got 1
third-notice~,"admissionNotices":{"4":2}~4~$ADMISSION_4: expected 2 notice(s) to U00000002 in this run, the fake provider got 3
linked-by-code~,"admissionOrigin":"code"~1~$ADMISSION_1: Slack account U00000002 is not linked to the member by email (origin 'code')
ROWS
  fi

  # channel-reader logs the message and never says what it did with it: the wait
  # ends at its bound and the check is red. Without the bound the 45th read of the
  # pod log (about 30 fit in the bound) ends the lane.
  if want_case admission-silent; then
    admission_case "$shell" admission-silent ',"admissionOutcome":{"1":"none"}' 'fail=97 45 logs channel-reader-pod'
    check 'exit 1' exit_is 1
    check 'the red line' verdict_has \
      "ADMISSION FAIL: $ADMISSION_1: expected admitted, no answer in the channel-reader-chatllm log after ${ADMISSION_WAIT}s"
    # From the first read after the replay: the settle sleep, then the wait.
    check "the wait lasted at least ${ADMISSION_WAIT}s" window_span_at_least $((ADMISSION_WAIT + LOG_SETTLE - 2))
    check 'witness: the message was sent' messages_sent_is 1
    admission_cleanup_checks
    case_end
  fi

  # The admin API refuses the restriction (the sixth admin call: the two requests of
  # the sign-in, two saves and the user create come first). The lane exits 2 and still removes the person.
  if want_case admission-harness; then
    admission_case "$shell" admission-harness-save '' "fail=1 6 exec deployment/control-api -i"
    check 'exit 2' exit_is 2
    check 'the harness line' verdict_has "ADMISSION HARNESS FAIL: $ADMISSION_2: cannot save lane-slack-a"
    check 'LANE_EXIT=2' verdict_has 'LANE_EXIT=2'
    check 'witness: the first check passed' verdict_has "ADMISSION PASS: $ADMISSION_1: admitted, linked by email"
    check 'witness: the failed call ran' count_is 1 "$CALLS" "fail $L_ADMIN"
    admission_cleanup_checks
    case_end

    # The retire call of cleanup (the ninth admin call) fails: cleanup says so.
    admission_case "$shell" admission-harness-retire '' "fail=1 9 exec deployment/control-api -i"
    check 'exit 2' exit_is 2
    check 'witness: the person is still there' has "$CASE/stub/state.json" '"member" : "slack-lane-member-'
    check 'cleanup names the person' has "$CLEANUP_LOG" 'cleanup: cannot confirm that the user slack-lane-member-'
    check 'FAIL line' has "$CLEANUP_LOG" "$FAIL_LINE"
    check 'witness: the four checks passed' prefix_count_is 4 "$CASE/out.txt" 'ADMISSION PASS: '
    check 'the grants are deleted' admission_is openedAt undefined
    check 'no secret is kept' no_secret_kept
    case_end
  fi

  # S54: control-postgres preconditions refuse the run before any change. Rows of
  # the fixture's team are leftovers, named with their delete command and never
  # deleted; a fixture email held by no active user or by two refuses too, and so
  # does an answer to the id read that is not an id.
  if want_case S54; then
    stub_case "$shell" S54a A \
      '{"env":"","objects":{},"revision":"rev-before","nodeOptions":"","counters":{},"db":{"laneIdentities":1,"laneUnmatched":2}}'
    check 'S54a exit 2' exit_is 2
    check 'S54a one refusal' prefix_count_is 1 "$CASE/out.txt" 'FAIL: '
    check 'S54a names the identity rows' has "$CASE/out.txt" \
      '1 row(s) of external_channel_identities for Slack team T00000001 already exist; a previous run did not clean up'
    check 'S54a names the remembered-sender rows' has "$CASE/out.txt" \
      '2 row(s) of external_channel_unmatched_senders for Slack team T00000001 already exist'
    check 'S54a gives the delete command' has "$CASE/out.txt" \
      "Delete them with: kubectl --context $CONTEXT -n control-plane exec deployment/control-postgres -- psql -U postgres -d profiles -tA -v ON_ERROR_STOP=1 -c \"DELETE FROM external_channel_identities WHERE provider_scope_id = 'T00000001'\""
    check 'S54a no create, apply, set or delete' no_change_calls
    check 'S54a no cleanup delete' count_is 0 "$CALLS" "start $L_DB_CLEANUP"
    check 'S54a the stub ran no delete' db_cleanups_is 0
    check 'S54a no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S54a witness: the refusing read ran' count_is 1 "$CALLS" "done $L_DB_LANE_ROWS"
    check 'S54a witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S54a the stub modelled every call' no_unknown_calls
    case_end

    for users in 0 2; do
      stub_case "$shell" "S54-users-$users" A \
        "{\"env\":\"\",\"objects\":{},\"revision\":\"rev-before\",\"nodeOptions\":\"\",\"counters\":{},\"db\":{\"fixtureUsers\":$users}}"
      check "S54 users $users: exit 2" exit_is 2
      check "S54 users $users: die message" has "$CASE/out.txt" \
        "FAIL: exactly one active Evenfire user must have the fixture email admin@evenfire.local, found '$users'; the lane does not create that user"
      check "S54 users $users: no create, apply, set or delete" no_change_calls
      check "S54 users $users: no FAIL line" lacks "$CLEANUP_LOG" "$FAIL_LINE"
      check "S54 users $users: witness: the refusing read ran" count_is 1 "$CALLS" "done $L_DB_USERS"
      check "S54 users $users: witness: cleanup ran" has "$CLEANUP_LOG" "$RESTORING"
      check "S54 users $users: the stub modelled every call" no_unknown_calls
      case_end
    done

    stub_case "$shell" S54-user-id A \
      '{"env":"","objects":{},"revision":"rev-before","nodeOptions":"","counters":{},"db":{"fixtureUserId":""}}'
    check 'S54 user id: exit 2' exit_is 2
    check 'S54 user id: one refusal' prefix_count_is 1 "$CASE/out.txt" 'FAIL: '
    check 'S54 user id: die message' has "$CASE/out.txt" \
      "FAIL: unexpected id of the fixture user from deployment/control-postgres: ''"
    check 'S54 user id: no create, apply, set or delete' no_change_calls
    check 'S54 user id: no cleanup delete' count_is 0 "$CALLS" "start $L_DB_CLEANUP"
    check 'S54 user id: no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S54 user id: witness: the id read ran once' count_is 1 "$CALLS" "done $L_DB_USER_ID"
    check 'S54 user id: witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S54 user id: the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S56: mode C, as S53a, but the fake provider's log also holds one
  # context-read failure reply (`I could not read this conversation (...)`,
  # logged as its reply class) in the identity scenarios' channel. Each of the
  # three mention scenarios there is red for it and the lane exits 1: a mention
  # whose context read failed is not forwarded, so a lane that sees such a
  # reply cannot be green.
  if want_case S56; then
    stub_case "$shell" S56 C "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB"
    check 'S56 exit 1' exit_is 1
    check 'S56 three red scenarios' has "$CASE/out.txt" 'scenarios: 10 passed, 3 failed'
    for name in 'a mention of bot A reaches both apps, B first' 'a human mention leads, then a mention of bot A' \
      'a message that mentions both bots'; do
      check "S56 $name is red" prefix_count_is 1 "$CASE/out.txt" "SCENARIO FAIL: $name: "
    done
    check 'S56 the red scenarios name the failure reply' has "$CASE/out.txt" 'context_read_failed:slack_unavailable'
    check 'S56 LANE_EXIT=1' has "$CASE/out.txt" 'LANE_EXIT=1'
    check 'S56 witness: the M scenarios stay green' prefix_count_is 6 "$CASE/out.txt" 'SCENARIO PASS: M'
    check 'S56 witness: the context wait read the fake log' \
      count_at_least 1 "$CALLS" 'done -n channels logs fake-slack-provider-pod -c server'
    check 'S56 RESTORED' restored yes
    check 'S56 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S56 the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S57: mode C, on the lane copy with CONTEXT_WAIT_SECONDS=$CONTEXT_WAIT_SHORT.
  # channel-reader's log holds every expected line, so the log wait ends at
  # once; the fake provider's log never holds M4's failure reply, so M4 stays
  # pending and the context wait dies at its deadline, naming M4, before any
  # verdict. The number of passes before the deadline depends on the host's
  # speed, so only one read of the fake log is required. The 6th read of the
  # fake log fails, so a wait without its deadline ends the lane ("cannot read
  # ... logs") instead of hanging the suite.
  if want_case S57; then
    LANE="$LANE_CONTEXT_WAIT"
    stub_case "$shell" S57 C "$EMPTY_STATE" "revision=rev-lane 3 $REV_READ_SUB" \
      "revision=rev-before 5 $REV_READ_SUB" \
      'fail=97 6 logs fake-slack-provider-pod'
    LANE="$ROOT/scripts/e2e/e2e-slack-bot-identity.sh"
    check 'S57 exit 2' exit_is 2
    check 'S57 the deadline die names M4' has "$CASE/out.txt" \
      "FAIL: 1 context scenario(s) without their forward or failure reply after ${CONTEXT_WAIT_SHORT}s: pending: M4 a history read refused with missing_scope fails closed;"
    check 'S57 no log read failed' lacks "$CASE/out.txt" 'cannot read'
    check 'S57 no verdict was reached' lacks "$CASE/out.txt" 'scenarios:'
    check 'S57 witness: the context wait read the fake log' \
      count_at_least 1 "$CALLS" 'done -n channels logs fake-slack-provider-pod -c server'
    check 'S57 RESTORED' restored yes
    check 'S57 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S57 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S57 the stub modelled every call' no_unknown_calls
    case_end
  fi

  # S55: the fake provider never becomes Ready. The lane stops there, before the
  # preload and the channels, and cleanup undoes what setup had done.
  if want_case S55; then
    stub_case "$shell" S55 B "$EMPTY_STATE" \
      'fail=1 1 rollout status deployment/fake-slack-provider'
    check 'S55 exit 2' exit_is 2
    check 'S55 die message' has "$CASE/out.txt" 'FAIL: fake-slack-provider did not become Ready'
    check 'S55 witness: the failed wait ran' count_is 1 "$CALLS" \
      'fail -n channels rollout status deployment/fake-slack-provider --timeout=120s'
    check 'S55 witness: setup set the env' setup_set_done
    check 'S55 the preload was never added' prefix_count_is 0 "$CALLS" \
      "start $L_READER_PATCH_PREFIX"
    check 'S55 no channel was created' state_is createdKinds '["secret"]'
    check 'S55 RESTORED' restored no
    check 'S55 no FAIL line' lacks "$CLEANUP_LOG" "$FAIL_LINE"
    check 'S55 witness: cleanup ran' has "$CLEANUP_LOG" "$RESTORING"
    check 'S55 the stub modelled every call' no_unknown_calls
    case_end
  fi
done

target="$(awk '/^minikube-t2-slack-bot-identity:/ { on = 1 } on && /^$/ { exit } on' "$MAKEFILE")"
# shellcheck disable=SC2016 # Match literal Makefile source.
for fragment in \
  'bash scripts/tests/test-slack-bot-identity-lane.sh' \
  'node --test scripts/tests/slack-bot-identity-lane.test.mjs' \
  "KUBECONTEXT=\"\$\$context\" MINIKUBE_PROFILE='\$(MINIKUBE_PROFILE)' T2_HEALTHCHECK_KILL_GRACE_SECONDS=300 bash scripts/e2e/e2e-slack-bot-identity.sh --dry-run >/dev/null" \
  "T2_HEALTHCHECK_COMMAND='KUBECONTEXT=\"\$\$T2_CONTEXT\" MINIKUBE_PROFILE=\"\$\$T2_PROFILE\" bash scripts/e2e/e2e-slack-bot-identity.sh'" \
  'T2_HEALTHCHECK_TIMEOUT_SECONDS=900 T2_HEALTHCHECK_KILL_GRACE_SECONDS=300' \
  '$(MAKE) minikube-t2'; do
  if printf '%s\n' "$target" | grep -Fq -- "$fragment"; then
    pass "Makefile target has: $fragment"
  else
    fail "Makefile target lacks: $fragment"
  fi
done
# The lane's dry run checks the evidence directory with every other input; the
# recipe no longer repeats that one check.
if printf '%s\n' "$target" | grep -Fq -- '[ -d'; then
  fail 'Makefile target still has a [ -d check of its own'
else
  pass 'Makefile target has no [ -d check of its own'
fi

total=$((passed + failed))
finished=1
echo "slack bot identity lane static test: $passed passed, $failed failed, $total total"
[ "$total" -gt 0 ] || { echo 'FAIL: no case ran' >&2; exit 1; }
[ "$failed" -eq 0 ] || exit 1
