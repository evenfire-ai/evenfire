#!/usr/bin/env bash
# Rebuilds the cross-agent session catalog of one or more Hosts from their own
# state.db. The script only writes the request annotation on each Host; HCC
# registers it in control-api, control-api wakes the Host, and the Host sends
# a full snapshot. control-api writes the outcome back on the Host as
# clerum.io/session-catalog-rebuild-result=<nonce>:<status>:<rows>:<error|->,
# which this script waits for.
set -euo pipefail

usage() {
  cat <<'EOF'
usage:
  rebuild-session-catalog.sh (--host <ref> [--host <ref> ...] | --all) [options]

  --host <ref>             Host to rebuild (repeatable)
  --all                    every Host in the namespace (wakes suspended ones)
  --namespace <ns>         Host namespace. Default: CONTEXT_MAPPER_HOST_NAMESPACE
                           of the HCC Deployment, or mcp-host when it is unset
  --hcc-namespace <ns>     HCC namespace (default control-plane)
  --hcc-deployment <name>  HCC Deployment (default host-context-controller)
  --timeout <dur>          how long to wait for the results: <n>s, <n>m or <n>h
                           (default 27m: the 20 min rebuild deadline plus one
                           HCC resync plus a margin)
  --no-wait                write the request annotations and exit

Environment:
  CONTEXT          required target kube-context
  ALLOWED_CONTEXTS required exact comma-separated context allowlist

One nonce per run, shared by every Host. Only a result carrying this run's
nonce counts; results of other nonces and later changes of the request
annotation are ignored.

Exit: 0 every Host completed; 1 a Host failed or this run was superseded;
2 usage, jq or openssl missing, a failed annotate, or Host reads that keep
failing or cannot be parsed (the table is still printed); 3 timed out. Neither 2 after the requests nor 3 means "run it
again": a new run supersedes the one in progress. Ask again later.
"Superseded" is reported only when this run's own superseded result is read.
If a newer run's result replaces it before the next poll, this run waits
until the timeout and exits 3: a changed request annotation is not taken as
superseded, because a GitOps revert also changes it while the rebuild goes on.
EOF
}

KUBECTL_BIN="${KUBECTL_BIN:-kubectl}"
REQUEST_ANNOTATION='clerum.io/session-catalog-rebuild'
RESULT_ANNOTATION='clerum.io/session-catalog-rebuild-result'
POLL_SECONDS="${REBUILD_SESSION_CATALOG_POLL_SECONDS:-10}"

die() {
  printf '[rebuild-session-catalog] ERROR: %s\n' "$*" >&2
  exit 2
}
usage_error() {
  printf '[rebuild-session-catalog] %s\n' "$*" >&2
  usage >&2
  exit 2
}
log() { printf '[rebuild-session-catalog] %s\n' "$*" >&2; }

CONTEXT="${CONTEXT:-}"
ALLOWED_CONTEXTS="${ALLOWED_CONTEXTS:-}"
HOSTS=()
ALL=false
NAMESPACE=''
HCC_NAMESPACE=control-plane
HCC_DEPLOYMENT=host-context-controller
TIMEOUT=27m
WAIT=true

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host)
      [ "$#" -ge 2 ] || usage_error "--host requires a value"
      HOSTS+=("$2")
      shift 2
      ;;
    --all)
      ALL=true
      shift
      ;;
    --namespace)
      [ "$#" -ge 2 ] || usage_error "--namespace requires a value"
      NAMESPACE="$2"
      shift 2
      ;;
    --hcc-namespace)
      [ "$#" -ge 2 ] || usage_error "--hcc-namespace requires a value"
      HCC_NAMESPACE="$2"
      shift 2
      ;;
    --hcc-deployment)
      [ "$#" -ge 2 ] || usage_error "--hcc-deployment requires a value"
      HCC_DEPLOYMENT="$2"
      shift 2
      ;;
    --timeout)
      [ "$#" -ge 2 ] || usage_error "--timeout requires a value"
      TIMEOUT="$2"
      shift 2
      ;;
    --no-wait)
      WAIT=false
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) usage_error "unknown argument: $1" ;;
  esac
done

[ -n "$CONTEXT" ] || usage_error "set CONTEXT to the target kube-context"
[ -n "$ALLOWED_CONTEXTS" ] || usage_error "set ALLOWED_CONTEXTS to an exact comma-separated context allowlist"
if [ "$ALL" = true ] && [ "${#HOSTS[@]}" -gt 0 ]; then
  usage_error "--host and --all are mutually exclusive"
fi
if [ "$ALL" = false ] && [ "${#HOSTS[@]}" -eq 0 ]; then
  usage_error "name at least one --host, or --all"
fi

# [[ =~ ]] anchors the whole value; grep matches each line on its own, so a
# value with a newline would pass on its first line.
DNS_NAME_RE='^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$'
is_dns_name() {
  [ "${#1}" -le 253 ] && [[ $1 =~ $DNS_NAME_RE ]]
}
for ref in ${HOSTS[@]+"${HOSTS[@]}"}; do
  is_dns_name "$ref" || usage_error "invalid Host name: $ref"
done
if [ -n "$NAMESPACE" ]; then
  is_dns_name "$NAMESPACE" || usage_error "invalid namespace: $NAMESPACE"
fi
# Every value that reaches a kubectl argument is a DNS name, so none can pass
# for a flag (a --context=... would escape the allowlist).
is_dns_name "$HCC_NAMESPACE" || usage_error "invalid --hcc-namespace: $HCC_NAMESPACE"
is_dns_name "$HCC_DEPLOYMENT" || usage_error "invalid --hcc-deployment: $HCC_DEPLOYMENT"

TIMEOUT_RE='^[0-9]{1,6}[smh]?$'
[[ $TIMEOUT =~ $TIMEOUT_RE ]] || usage_error "invalid --timeout: $TIMEOUT"
case "$TIMEOUT" in
  *s) TIMEOUT_SECONDS=$((10#${TIMEOUT%s})) ;;
  *m) TIMEOUT_SECONDS=$((10#${TIMEOUT%m} * 60)) ;;
  *h) TIMEOUT_SECONDS=$((10#${TIMEOUT%h} * 3600)) ;;
  *) TIMEOUT_SECONDS=$((10#$TIMEOUT)) ;;
esac
[ "$TIMEOUT_SECONDS" -gt 0 ] 2>/dev/null || usage_error "invalid --timeout: $TIMEOUT"

context_is_allowed() {
  local candidate entries=()
  IFS=',' read -r -a entries <<<"$ALLOWED_CONTEXTS"
  for candidate in ${entries[@]+"${entries[@]}"}; do
    [ "$candidate" = "$CONTEXT" ] && return 0
  done
  return 1
}
context_is_allowed || die "CONTEXT=$CONTEXT is not in ALLOWED_CONTEXTS"

# Checked before any request: without jq no result can be read, and the run
# would only wait out the timeout.
for tool in jq openssl; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required and was not found in PATH"
done

kc() { "$KUBECTL_BIN" --context="$CONTEXT" "$@"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# ─── namespace ────────────────────────────────────────────────────────
# hcc_env <name>: <unset>, <valueFrom> or the literal value. A variable set
# through envFrom or valueFrom has no value in the Deployment, so its default
# must not be assumed. A duplicated entry resolves to the last one.
hcc_env() {
  jq -r --arg n "$1" '.spec.template.spec.containers[] | select(.name == "host-context-controller")
    | ((.envFrom // []) | length > 0) as $from
    | [.env[]? | select(.name == $n)]
    | if length == 0 then (if $from then "<valueFrom>" else "<unset>" end)
      elif .[-1].valueFrom then "<valueFrom>" else (.[-1].value // "") end' "$WORK/hcc.json"
}

if [ -z "$NAMESPACE" ]; then
  kc get deployment "$HCC_DEPLOYMENT" -n "$HCC_NAMESPACE" -o json >"$WORK/hcc.json" \
    || die "cannot read deployment $HCC_NAMESPACE/$HCC_DEPLOYMENT"
  jq -e '[.spec.template.spec.containers[]? | select(.name == "host-context-controller")] | length == 1' \
    "$WORK/hcc.json" >/dev/null \
    || die "$HCC_NAMESPACE/$HCC_DEPLOYMENT has no container named host-context-controller"
  NAMESPACE="$(hcc_env CONTEXT_MAPPER_HOST_NAMESPACE)" \
    || die "cannot read CONTEXT_MAPPER_HOST_NAMESPACE from $HCC_NAMESPACE/$HCC_DEPLOYMENT"
  case "$NAMESPACE" in
    '<unset>') NAMESPACE=mcp-host ;;
    '' | '<valueFrom>')
      die "cannot resolve CONTEXT_MAPPER_HOST_NAMESPACE ($NAMESPACE) from the HCC Deployment; pass --namespace"
      ;;
  esac
  is_dns_name "$NAMESPACE" || die "invalid CONTEXT_MAPPER_HOST_NAMESPACE in the HCC Deployment"
fi

if [ "$ALL" = true ]; then
  kc get hosts.clerum.io -n "$NAMESPACE" -o json >"$WORK/hosts.json" \
    || die "cannot list hosts in $NAMESPACE"
  jq -r '.items[]?.metadata.name' "$WORK/hosts.json" >"$WORK/hosts.txt" \
    || die "cannot parse the hosts listed in $NAMESPACE"
  while IFS= read -r ref; do
    [ -n "$ref" ] && HOSTS+=("$ref")
  done <"$WORK/hosts.txt"
  [ "${#HOSTS[@]}" -gt 0 ] || die "no Hosts in namespace $NAMESPACE"
fi

# ─── request ──────────────────────────────────────────────────────────
NONCE="$(date -u +%y%m%d%H%M%S)-$(openssl rand -hex 4)"
NONCE_RE='^[a-z0-9-]{8,64}$'
[[ $NONCE =~ $NONCE_RE ]] || die "could not build a nonce"
log "context=$CONTEXT namespace=$NAMESPACE nonce=$NONCE hosts=${#HOSTS[@]}"

for ref in "${HOSTS[@]}"; do
  kc annotate "hosts.clerum.io/$ref" -n "$NAMESPACE" "$REQUEST_ANNOTATION=$NONCE" --overwrite >/dev/null \
    || die "could not annotate Host $ref (hosts annotated before it keep the request)"
done

if [ "$WAIT" = false ]; then
  log "requested; read each result later with:"
  log "  kubectl --context=$CONTEXT get hosts.clerum.io/<host> -n $NAMESPACE -o jsonpath='{.metadata.annotations.clerum\\.io/session-catalog-rebuild-result}'"
  log "a result counts only when it starts with $NONCE:"
  exit 0
fi

# ─── wait ─────────────────────────────────────────────────────────────
# Per Host, in step with HOSTS: the status, rows, error and seconds to the result.
STATUS=()
ROWS=()
ERRORS=()
DURATION=()
for _ in "${HOSTS[@]}"; do
  STATUS+=(pending)
  ROWS+=(-)
  ERRORS+=(-)
  DURATION+=(-)
done

# read_results: one "<host>\t<result annotation>" line per Host still pending,
# in $WORK/results.tsv; --all reads the namespace with one list per round.
# A Host that is gone (NotFound) simply has no result. Fails (1) when a read
# failed for any other reason; the Hosts read before and after it still count.
# Fails (2) when jq cannot parse what was read: that does not heal by polling.
read_results() {
  : >"$WORK/results.tsv"
  : >"$WORK/read.err"
  if [ "$ALL" = true ]; then
    kc get hosts.clerum.io -n "$NAMESPACE" -o json >"$WORK/round.json" 2>"$WORK/read.err" || return 1
    jq -r --arg k "$RESULT_ANNOTATION" \
      '.items[]? | [.metadata.name, (.metadata.annotations[$k] // "")] | @tsv' \
      "$WORK/round.json" >"$WORK/results.tsv" 2>"$WORK/parse.err" || return 2
    return 0
  fi
  local i=0 ref failed=0
  for ref in "${HOSTS[@]}"; do
    if [ "${STATUS[$i]}" = pending ]; then
      if kc get "hosts.clerum.io/$ref" -n "$NAMESPACE" -o json >"$WORK/host.json" 2>"$WORK/host.err"; then
        jq -r --arg k "$RESULT_ANNOTATION" \
          '[.metadata.name, (.metadata.annotations[$k] // "")] | @tsv' \
          "$WORK/host.json" >>"$WORK/results.tsv" 2>"$WORK/parse.err" || return 2
      elif grep -q 'NotFound' "$WORK/host.err"; then
        log "Host $ref is gone; it stays without a result"
      else
        failed=1
        printf '%s: %s\n' "$ref" "$(head -n 1 "$WORK/host.err")" >>"$WORK/read.err"
      fi
    fi
    i=$((i + 1))
  done
  return "$failed"
}

# print_table: the per-Host table; sets exit_code and timed_out.
print_table() {
  local i=0 ref
  printf '%-40s %-11s %-8s %-20s %s\n' HOST STATUS ROWS ERROR DURATION
  exit_code=0
  timed_out=false
  for ref in "${HOSTS[@]}"; do
    printf '%-40s %-11s %-8s %-20s %s\n' "$ref" "${STATUS[$i]}" "${ROWS[$i]}" "${ERRORS[$i]}" "${DURATION[$i]}"
    case "${STATUS[$i]}" in
      failed | superseded) exit_code=1 ;;
      pending) timed_out=true ;;
    esac
    i=$((i + 1))
  done
}

NO_RELAUNCH="Do NOT run the script again: a new run supersedes the rebuild in progress."

MAX_READ_FAILURES=3
read_failures=0
START=$SECONDS
DEADLINE=$((START + TIMEOUT_SECONDS))
while :; do
  # A read past the deadline would report a result after the timeout: it ends
  # the wait as timed out instead.
  [ "$SECONDS" -gt "$DEADLINE" ] && break
  read_status=0
  read_results || read_status=$?
  if [ "$read_status" -eq 2 ]; then
    print_table
    log "cannot parse the Hosts read: $(head -n 1 "$WORK/parse.err")"
    log "This says nothing about the rebuilds. $NO_RELAUNCH"
    log "Ask again later for results starting with $NONCE:"
    exit 2
  fi
  if [ "$read_status" -eq 0 ]; then
    read_failures=0
  else
    read_failures=$((read_failures + 1))
    log "could not read Hosts ($read_failures/$MAX_READ_FAILURES): $(head -n 1 "$WORK/read.err")"
    if [ "$read_failures" -ge "$MAX_READ_FAILURES" ]; then
      # The requests are written: the rebuilds go on without this script.
      print_table
      log "Hosts keep failing to read; this says nothing about the rebuilds. $NO_RELAUNCH"
      log "Ask again later for results starting with $NONCE:"
      exit 2
    fi
  fi
  pending=0
  i=0
  for ref in "${HOSTS[@]}"; do
    if [ "${STATUS[$i]}" = pending ]; then
      value="$(awk -F '\t' -v h="$ref" '$1 == h { print $2; exit }' "$WORK/results.tsv")"
      # Only this run's own result counts: another nonce's result, older or
      # newer, says nothing about this one.
      case "$value" in
        "$NONCE":*)
          IFS=':' read -r _ status rows error <<<"$value"
          case "$status" in
            completed | failed | superseded)
              STATUS[i]="$status"
              ROWS[i]="${rows:--}"
              ERRORS[i]="${error:--}"
              DURATION[i]="$((SECONDS - START))s"
              ;;
          esac
          ;;
      esac
      [ "${STATUS[$i]}" = pending ] && pending=$((pending + 1))
    fi
    i=$((i + 1))
  done
  [ "$pending" -eq 0 ] && break
  remaining=$((DEADLINE - SECONDS))
  [ "$remaining" -le 0 ] && break
  # Never sleep past the deadline: the last read lands at it, not a poll later.
  # A fractional poll interval cannot be compared in bash; it sleeps as given.
  if [ "$remaining" -lt "$POLL_SECONDS" ] 2>/dev/null; then
    sleep "$remaining"
  else
    sleep "$POLL_SECONDS"
  fi
done

print_table
if [ "$timed_out" = true ]; then
  log "timed out after ${TIMEOUT}: some Hosts have no result for $NONCE yet."
  log "This is not a failure. $NO_RELAUNCH"
  log "Ask again later for results starting with $NONCE: (or use --no-wait and check afterwards)."
  [ "$exit_code" -eq 0 ] && exit_code=3
fi
exit "$exit_code"
