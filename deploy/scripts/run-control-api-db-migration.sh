#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION_POLICY_FILE="${SCRIPT_DIR}/control-api-migration-execution-policy.json"
RUNTIME_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/control-api-runtime-access-profiles.tsv"
RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/control-api-runtime-sequence-access-profiles.tsv"
MAINTENANCE_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/trace-maintenance-runtime-access-profiles.tsv"
MAINTENANCE_SEQUENCE_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/trace-maintenance-runtime-sequence-access-profiles.tsv"
MAINTENANCE_FUNCTION_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/trace-maintenance-runtime-function-access-profiles.tsv"
WORKFLOW_RECIPES_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/workflow-recipes-runtime-access-profiles.tsv"
WORKFLOW_RECIPES_COLUMN_ACCESS_PROFILES_FILE="${SCRIPT_DIR}/workflow-recipes-runtime-column-access-profiles.tsv"
CONTEXT="${CONTEXT:?set CONTEXT to the target kube-context}"
ALLOWED_CONTEXTS="${ALLOWED_CONTEXTS:?set ALLOWED_CONTEXTS to an exact comma-separated context allowlist}"

# Runs the control-api schema bootstrap as an explicit Kubernetes Job before the
# rest of the overlay rolls out. The Job reuses the rendered control-api image
# + env wiring, so the same code that owns the schema (`control-api/src/db.ts`)
# performs the migration with the same runtime config it will use in production.
#
# Guarantees added by this script:
#   1. The deploy blocks until DB migration succeeds.
#   2. Migration uses the target control-api image (after overlay tag bumps).
#   3. The migration pod is labeled `app=control-api`, so existing NetworkPolicy
#      rules for control-api ↔ control-postgres still apply.

usage() {
  cat <<'EOF'
Usage:
  deploy/scripts/run-control-api-db-migration.sh --overlay <path> [--job-name <name>] [--timeout <duration>]
    [--fresh-install <deploymentId>]
  deploy/scripts/run-control-api-db-migration.sh --check-release-floor --overlay <path>

Options:
  --overlay    Kustomize overlay directory (required)
  --job-name   Kubernetes Job name (default: control-api-db-migrate)
  --timeout    kubectl wait timeout (default: canonical 360s; may only be increased)
  --check-release-floor
               Only check the overlay's images against the target's release
               floor: apply nothing and create no Job. Prints the reason code
               and exits 0 (may apply) or 3 (refused).
  --fresh-install <deploymentId>
               Install with unified accounts: no bootstrap administrator is
               created, and first setup creates the first account. The id is
               yours to choose and stays: if a later run gives the option
               again, it has to be the same one. An upgrade does not need it.
               Refused with
                 fresh_install_not_empty  the database or the release floor
                                          belongs to another installation
                 authority_unverifiable   this deployment was set up before,
                                          and its database is empty now; or the
                                          identity keys of the release floor
                                          are damaged or unknown. Without this
                                          option an empty database is refused
                                          with the same code when the floor has
                                          identity keys
                 ingress_open             first setup is not done, and Control
                                          UI or Control API can be reached from
                                          outside the cluster. Apply the
                                          ingress after setup

Environment:
  CONTEXT      Required target kubectl context
  ALLOWED_CONTEXTS
               Required exact comma-separated context allowlist
  GITHUB_RUN_ID / MIGRATION_JOB_SUFFIX
               Optional CI-specific suffix appended to the Job name to avoid
               collisions across concurrent deploy runs.
  CONTROL_API_IMAGE_LABEL_SOURCE
               Where the release-floor check reads image labels: registry
               (default, needs crane) or docker (a minikube profile's local
               builds).
  CONTROL_API_FLOOR_DB_WAIT_SECONDS
               Bound on the release-floor check's wait for control-postgres
               (default: the --timeout value). The check does not read the
               database when the recorded floor names the new schema.
EOF
}

kctl() {
  kubectl --context="$CONTEXT" "$@"
}

log() {
  printf '[control-api-db-migrate] %s\n' "$*" >&2
}

die() {
  log "ERROR: $*"
  exit 1
}

load_migration_policy() {
  [ -f "$MIGRATION_POLICY_FILE" ] || die "migration policy not found: $MIGRATION_POLICY_FILE"
  read -r \
    MIGRATION_LOCK_TIMEOUT_MS \
    MIGRATION_ORDINARY_STATEMENT_TIMEOUT_MS \
    MIGRATION_ONLINE_INDEX_STATEMENT_TIMEOUT_MS \
    MIGRATION_IDLE_TRANSACTION_TIMEOUT_MS \
    MIGRATION_JOB_ACTIVE_DEADLINE_SECONDS \
    MIGRATION_CLIENT_WAIT_SECONDS \
    MIGRATION_TERMINATION_PROOF_SECONDS \
    MIGRATION_JOB_BACKOFF_LIMIT \
    MIGRATION_JOB_TTL_SECONDS \
    MIGRATION_POLICY_SHA256 < <(
      ruby -rjson -rdigest -e '
        path = ARGV.fetch(0)
        policy = JSON.parse(File.read(path))
        keys = %w[
          lockTimeoutMs ordinaryStatementTimeoutMs onlineIndexStatementTimeoutMs
          idleInTransactionTimeoutMs jobActiveDeadlineSeconds clientWaitSeconds
          terminationProofSeconds backoffLimit ttlSecondsAfterFinished
        ]
        abort("migration policy keys mismatch") unless policy.keys == keys
        values = keys.map do |key|
          value = policy.fetch(key)
          abort("invalid migration policy value: #{key}") unless value.is_a?(Integer) && value.positive?
          value
        end
        abort("lock timeout must be below ordinary statement timeout") unless values[0] < values[1]
        abort("client wait must cover active deadline plus termination proof") unless values[5] >= values[4] + values[6]
        puts(values.push(Digest::SHA256.file(path).hexdigest).join(" "))
      ' "$MIGRATION_POLICY_FILE"
    )
  [ -n "${MIGRATION_POLICY_SHA256:-}" ] || die "migration policy could not be loaded"
  export MIGRATION_JOB_ACTIVE_DEADLINE_SECONDS MIGRATION_JOB_BACKOFF_LIMIT
  export MIGRATION_JOB_TTL_SECONDS MIGRATION_POLICY_SHA256
}

duration_seconds() {
  local value="$1"
  [[ "$value" =~ ^[0-9]+[smh]$ ]] || return 1
  case "$value" in
    *s) printf '%s' "${value%s}" ;;
    *m) printf '%s' "$(( ${value%m} * 60 ))" ;;
    *h) printf '%s' "$(( ${value%h} * 3600 ))" ;;
    *) return 1 ;;
  esac
}

sanitize_diagnostics() {
  sed -E \
    -e 's#(postgres(ql)?://)[^/@[:space:]]+:[^/@[:space:]]+@#\1[REDACTED]@#g' \
    -e 's/(authorization:?[[:space:]]*bearer)[[:space:]]+[^[:space:]]+/\1 [REDACTED]/Ig' \
    -e 's/((password|token|secret|cookie)[^:=[:space:]]*[=:])[[:space:]]*[^[:space:]]+/\1[REDACTED]/Ig'
}

context_is_allowed() {
  local candidate
  local entries=()
  IFS=',' read -r -a entries <<<"$ALLOWED_CONTEXTS"
  for candidate in "${entries[@]}"; do
    if [ "$candidate" = "$CONTEXT" ]; then
      return 0
    fi
  done
  return 1
}

sanitize_job_suffix() {
  local raw="${1:-}"
  printf '%s' "$raw" \
    | tr '[:upper:]_' '[:lower:]-' \
    | tr -cd 'a-z0-9-' \
    | sed -E 's/^-+//; s/-+$//; s/-+/-/g' \
    | cut -c1-20
}

build_effective_job_name() {
  local base_name="$1"
  local suffix_source="${MIGRATION_JOB_SUFFIX:-${GITHUB_RUN_ID:-}}"
  local effective_name="$base_name"
  if [ -n "$suffix_source" ]; then
    local cleaned_suffix
    cleaned_suffix="$(sanitize_job_suffix "$suffix_source")"
    if [ -n "$cleaned_suffix" ]; then
      effective_name="${base_name}-${cleaned_suffix}"
    fi
  fi
  printf '%.63s' "$effective_name"
}

job_exists() {
  kctl get job "$JOB_NAME" -n control-plane >/dev/null 2>&1
}

create_job() {
  local output diagnostics status diagnostics_file
  diagnostics_file="$(mktemp)"
  set +e
  output="$({ JOB_NAME="$JOB_NAME" build_job_manifest | \
    kctl create -f - -o jsonpath='{.metadata.uid}'; } 2>"$diagnostics_file")"
  status=$?
  set -e
  diagnostics="$(cat "$diagnostics_file")"
  rm -f "$diagnostics_file"

  if [ "$status" -eq 0 ]; then
    JOB_UID="$(printf '%s' "$output" | tr -d '[:space:]')"
    [ -n "$JOB_UID" ] || \
      die "created migration Job did not report a UID; refusing ownership of its cleanup"
    JOB_ROLE=owner
    return 0
  fi

  if [[ "$diagnostics" == *"AlreadyExists"* ]]; then
    if ! verify_active_job_identity; then
      die "concurrently created migration Job identity does not match the requested migration"
    fi
    log "Migration job $JOB_NAME was created concurrently with matching identity; waiting"
    return 0
  fi

  if [ -n "$diagnostics" ]; then
    printf '%s\n' "$diagnostics" >&2
  fi
  return "$status"
}

# Shared by verify_active_job_identity and build_job_manifest.
# read -d '' returns 1 at EOF under set -e; an empty body still fails below.
read -r -d '' JOB_IDENTITY_RUBY <<'RUBY' || true
def deep_sort(value)
  case value
  when Hash
    value.keys.sort.each_with_object({}) do |key, acc|
      acc[key] = deep_sort(value[key])
    end
  when Array
    value.map { |entry| deep_sort(entry) }.sort_by { |entry| JSON.generate(entry) }
  else
    value
  end
end
def normalize_container(value)
  container = Marshal.load(Marshal.dump(value))
  container.delete("terminationMessagePath") if
    [nil, "/dev/termination-log"].include?(container["terminationMessagePath"])
  container.delete("terminationMessagePolicy") if
    [nil, "File"].include?(container["terminationMessagePolicy"])
  %w[env envFrom ports volumeDevices volumeMounts].each do |key|
    container.delete(key) if container[key] == []
  end
  %w[resources securityContext].each do |key|
    container.delete(key) if container[key].nil? || container[key] == {}
  end
  container
end
def normalize_pod(value)
  pod = Marshal.load(Marshal.dump(value))
  containers = pod["containers"] || []
  abort("migration Job must contain exactly one migrate container") unless
    containers.length == 1 && containers.first["name"] == "migrate"
  pod["containers"] = containers.map { |item| normalize_container(item) }
  %w[initContainers ephemeralContainers imagePullSecrets tolerations topologySpreadConstraints
     readinessGates resourceClaims schedulingGates volumes].each do |key|
    pod.delete(key) if pod[key] == []
  end
  pod.delete("securityContext") if pod["securityContext"].nil? || pod["securityContext"] == {}
  pod.delete("serviceAccount") if pod["serviceAccount"] == pod["serviceAccountName"]
  pod.delete("dnsPolicy") if [nil, "ClusterFirst"].include?(pod["dnsPolicy"])
  pod.delete("schedulerName") if [nil, "default-scheduler"].include?(pod["schedulerName"])
  pod.delete("terminationGracePeriodSeconds") if
    [nil, 30].include?(pod["terminationGracePeriodSeconds"])
  pod.delete("enableServiceLinks") if [nil, true].include?(pod["enableServiceLinks"])
  pod.delete("preemptionPolicy") if [nil, "PreemptLowerPriority"].include?(pod["preemptionPolicy"])
  %w[hostNetwork hostPID hostIPC shareProcessNamespace setHostnameAsFQDN].each do |key|
    pod.delete(key) if [nil, false].include?(pod[key])
  end
  pod
end
def normalize_job_spec(value)
  spec = Marshal.load(Marshal.dump(value))
  spec.delete("selector")
  spec.delete("manualSelector") if [nil, false].include?(spec["manualSelector"])
  spec.delete("parallelism") if [nil, 1].include?(spec["parallelism"])
  spec.delete("completions") if [nil, 1].include?(spec["completions"])
  spec.delete("completionMode") if [nil, "NonIndexed"].include?(spec["completionMode"])
  # API server default without a podFailurePolicy (Kubernetes 1.34+ stores it).
  spec.delete("podReplacementPolicy") if
    [nil, "TerminatingOrFailed"].include?(spec["podReplacementPolicy"])
  spec.delete("suspend") if [nil, false].include?(spec["suspend"])
  template = spec.fetch("template")
  metadata = Marshal.load(Marshal.dump(template["metadata"] || {}))
  labels = Marshal.load(Marshal.dump(metadata["labels"] || {}))
  %w[batch.kubernetes.io/controller-uid batch.kubernetes.io/job-name
     controller-uid job-name].each { |key| labels.delete(key) }
  metadata["labels"] = labels
  metadata.delete("annotations") if metadata["annotations"] == {}
  template["metadata"] = metadata
  template["spec"] = normalize_pod(template["spec"] || {})
  spec["template"] = template
  spec
end
RUBY
if [ -z "$JOB_IDENTITY_RUBY" ]; then
  printf '%s\n' "migration Job identity normalizer is empty" >&2
  exit 1
fi

verify_active_job_identity() {
  local expected_file actual_file status
  expected_file="$(mktemp)"
  actual_file="$(mktemp)"
  status=0
  JOB_NAME="$JOB_NAME" build_job_manifest >"$expected_file"
  if ! kctl get job "$JOB_NAME" -n control-plane -o json >"$actual_file"; then
    rm -f "$expected_file" "$actual_file"
    return 1
  fi
  ruby -rjson -rdigest -e "$JOB_IDENTITY_RUBY" -e '
    execution_contract = lambda do |job|
      { "jobSpec" => normalize_job_spec(job["spec"] || {}) }
    end
    expected = JSON.parse(File.read(ARGV.fetch(0)))
    actual = JSON.parse(File.read(ARGV.fetch(1)))
    expected_annotations = expected.dig("metadata", "annotations") || {}
    actual_annotations = actual.dig("metadata", "annotations") || {}
    keys = %w[clerum.io/migration-policy-sha256 clerum.io/migration-configuration-sha256]
    abort("active migration Job identity mismatch") unless keys.all? do |key|
      expected_annotations[key] == actual_annotations[key]
    end
    expected_image = expected.dig("spec", "template", "spec", "containers", 0, "image")
    actual_image = actual.dig("spec", "template", "spec", "containers", 0, "image")
    abort("active migration Job image mismatch") unless expected_image == actual_image
    expected_contract = execution_contract.call(expected)
    actual_contract = execution_contract.call(actual)
    expected_identity = Digest::SHA256.hexdigest(JSON.generate(deep_sort(expected_contract)))
    actual_identity = Digest::SHA256.hexdigest(JSON.generate(deep_sort(actual_contract)))
    abort("expected migration Job configuration annotation mismatch") unless
      expected_identity == expected_annotations["clerum.io/migration-configuration-sha256"]
    abort("active migration Job configuration annotation mismatch") unless
      actual_identity == actual_annotations["clerum.io/migration-configuration-sha256"]
    abort("active migration Job execution configuration mismatch") unless
      actual_contract == expected_contract
  ' "$expected_file" "$actual_file" || status=$?
  rm -f "$expected_file" "$actual_file"
  return "$status"
}

# Sends a foreground DELETE for the Job named $JOB_NAME that only the API
# server's UID precondition lets through: a Job another caller created under
# the same name is never deleted. Prints kubectl's output and returns its
# status; the caller classifies a failure.
delete_job_with_uid_precondition() {
  local uid="$1" body_file delete_status=0
  body_file="$(mktemp)"
  printf '%s' \
    '{"apiVersion":"v1","kind":"DeleteOptions","propagationPolicy":"Foreground","preconditions":{"uid":"'"$uid"'"}}' \
    >"$body_file"
  kctl delete --raw \
    "/apis/batch/v1/namespaces/control-plane/jobs/$JOB_NAME" -f "$body_file" 2>&1 || \
    delete_status=$?
  rm -f "$body_file"
  return "$delete_status"
}

# Waits until the Job and its pods are gone, within one shared
# MIGRATION_TERMINATION_PROOF_SECONDS deadline.
prove_job_and_pods_deleted() {
  local deadline now remaining
  deadline="$(( SECONDS + MIGRATION_TERMINATION_PROOF_SECONDS ))"
  now="$SECONDS"
  remaining="$(( deadline - now ))"
  [ "$remaining" -gt 0 ] || return 1
  if ! kctl wait --for=delete --timeout="${remaining}s" \
    "job/$JOB_NAME" -n control-plane >/dev/null; then
    return 1
  fi
  now="$SECONDS"
  remaining="$(( deadline - now ))"
  [ "$remaining" -gt 0 ] || return 1
  if ! kctl wait --for=delete --timeout="${remaining}s" pod \
    -l "job-name=$JOB_NAME" -n control-plane >/dev/null; then
    return 1
  fi
}

terminate_migration_job() {
  local delete_output delete_status
  [ "$JOB_ROLE" = owner ] || return 1
  [ -n "$JOB_UID" ] || return 1
  if delete_output="$(delete_job_with_uid_precondition "$JOB_UID")"; then
    delete_status=0
  else
    delete_status=$?
  fi
  if [ "$delete_status" -ne 0 ]; then
    if [[ "$delete_output" == *"Precondition failed"* || "$delete_output" == *"NotFound"* ]]; then
      die "migration Job was replaced or removed by another caller; not deleting it"
    fi
    if [ -n "$delete_output" ]; then
      printf '%s\n' "$delete_output" >&2
    fi
    return 1
  fi
  prove_job_and_pods_deleted
}

# Replaces a Job that was terminal when its status was read. The delete is
# bound to that Job's UID, so a running Job another caller created under the
# same name in the meantime is never deleted.
delete_terminal_job_by_uid() {
  local uid="$1" delete_output delete_status
  if delete_output="$(delete_job_with_uid_precondition "$uid")"; then
    delete_status=0
  else
    delete_status=$?
  fi
  if [ "$delete_status" -ne 0 ]; then
    if [[ "$delete_output" == *"Precondition failed"* ]]; then
      die "migration Job was replaced by another caller; not deleting it"
    fi
    if [[ "$delete_output" == *"NotFound"* ]]; then
      log "Previous terminal migration job $JOB_NAME is already gone"
      return 0
    fi
    if [ -n "$delete_output" ]; then
      printf '%s\n' "$delete_output" >&2
    fi
    die "could not delete previous terminal migration Job $JOB_NAME"
  fi
  prove_job_and_pods_deleted || \
    die "previous terminal migration Job deletion could not be proven within ${MIGRATION_TERMINATION_PROOF_SECONDS}s"
}

OVERLAY=""
CHECK_RELEASE_FLOOR_ONLY=false
FRESH_INSTALL=""
# What the release floor says about the accounts: none, canonical or damaged.
FLOOR_AUTHORITY=none
load_migration_policy

JOB_NAME="${JOB_NAME:-control-api-db-migrate}"
# Only the caller whose create succeeded owns cleanup. Attaching to a queued,
# active or concurrently created Job leaves it to its active deadline.
JOB_ROLE=observer
JOB_UID=""
TIMEOUT="${TIMEOUT:-${MIGRATION_CLIENT_WAIT_SECONDS}s}"

while [ $# -gt 0 ]; do
  case "$1" in
    --overlay)
      OVERLAY="${2:-}"
      shift 2
      ;;
    --job-name)
      JOB_NAME="${2:-}"
      shift 2
      ;;
    --timeout)
      TIMEOUT="${2:-}"
      shift 2
      ;;
    --check-release-floor)
      CHECK_RELEASE_FLOOR_ONLY=true
      shift
      ;;
    --fresh-install)
      FRESH_INSTALL="${2:-}"
      # migrate.js and the release-floor guard accept the same ids.
      [[ "$FRESH_INSTALL" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || \
        die "--fresh-install needs a deployment id of letters, digits, dots, dashes and underscores"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

TIMEOUT_SECONDS="$(duration_seconds "$TIMEOUT")" || die "unsupported timeout duration: $TIMEOUT"
[[ "$TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] || die "invalid timeout duration: $TIMEOUT"
[ "$TIMEOUT_SECONDS" -ge "$MIGRATION_CLIENT_WAIT_SECONDS" ] || \
  die "timeout must be at least ${MIGRATION_CLIENT_WAIT_SECONDS}s"

[ -n "$OVERLAY" ] || {
  usage >&2
  exit 1
}
[ -d "$OVERLAY" ] || die "overlay directory not found: $OVERLAY"
[ -z "$FRESH_INSTALL" ] || [ "$CHECK_RELEASE_FLOOR_ONLY" = false ] || \
  die "--fresh-install cannot be combined with --check-release-floor"
context_is_allowed || die "CONTEXT=$CONTEXT is not in ALLOWED_CONTEXTS"

JOB_NAME="$(build_effective_job_name "$JOB_NAME")"

RENDERED_MANIFEST_FILE="$(mktemp)"
FLOOR_AUTHORITY_FILE="$(mktemp)"
cleanup() {
  rm -f "$RENDERED_MANIFEST_FILE" "$FLOOR_AUTHORITY_FILE"
}
trap cleanup EXIT

kubectl kustomize "$OVERLAY" >"$RENDERED_MANIFEST_FILE"

extract_prereqs_by_mode() {
  local mode="$1"
  ruby -ryaml -rjson -e '
    mode = ARGV[1]
    targets = [
      ["ServiceAccount", "control-plane", "control-api"],
      ["ConfigMap", "control-plane", "control-api-config"],
      ["PersistentVolumeClaim", "control-plane", "control-postgres-data"],
      ["Deployment", "control-plane", "control-postgres"],
      ["Service", "control-plane", "control-postgres"],
    ]
    docs = []
    YAML.load_stream(File.read(ARGV[0])) do |doc|
      next unless doc.is_a?(Hash)
      if doc["kind"] == "List" && doc["items"].is_a?(Array)
        doc["items"].each { |item| docs << item if item.is_a?(Hash) }
      else
        docs << doc
      end
    end
    selected = docs.select do |item|
      meta = item["metadata"] || {}
      key = [item["kind"], meta["namespace"], meta["name"]]
      next false unless targets.include?(key)
      if mode == "pvc-only"
        item["kind"] == "PersistentVolumeClaim"
      else
        item["kind"] != "PersistentVolumeClaim"
      end
    end
    puts JSON.generate({"apiVersion" => "v1", "kind" => "List", "items" => selected})
  ' "$RENDERED_MANIFEST_FILE" "$mode"
}

extract_prereqs() {
  extract_prereqs_by_mode "non-pvc"
}

extract_pvc_prereq() {
  extract_prereqs_by_mode "pvc-only"
}

ensure_postgres_pvc() {
  local pvc_name="control-postgres-data"
  local pvc_manifest

  pvc_manifest="$(extract_pvc_prereq)"
  if [[ "$pvc_manifest" != *'"PersistentVolumeClaim"'* ]]; then
    die "control-postgres PVC manifest was not found in rendered overlay"
  fi

  if kctl get pvc "$pvc_name" -n control-plane >/dev/null 2>&1; then
    log "Reusing existing PVC control-plane/$pvc_name"
    return 0
  fi

  log "Creating PVC control-plane/$pvc_name"
  if ! printf '%s' "$pvc_manifest" | kctl create -f -; then
    if kctl get pvc "$pvc_name" -n control-plane >/dev/null 2>&1; then
      log "PVC control-plane/$pvc_name was created concurrently; reusing existing claim"
      return 0
    fi
    die "failed to create PVC control-plane/$pvc_name"
  fi
}

extract_secret_refs() {
  ruby -ryaml -e '
    docs = []
    YAML.load_stream(File.read(ARGV[0])) do |doc|
      next unless doc.is_a?(Hash)
      if doc["kind"] == "List" && doc["items"].is_a?(Array)
        doc["items"].each { |item| docs << item if item.is_a?(Hash) }
      else
        docs << doc
      end
    end
    target = docs.find do |doc|
      next false unless doc["kind"] == "Deployment"
      meta = doc["metadata"] || {}
      meta["namespace"] == "control-plane" && meta["name"] == "control-api"
    end
    abort("control-api Deployment not found in rendered overlay") unless target
    containers = target.dig("spec", "template", "spec", "containers") || []
    container = containers.find { |c| c["name"] == "control-api" }
    abort("control-api container not found in rendered Deployment") unless container
    refs = []
    (container["env"] || []).each do |env|
      next if env["name"] == "CONTROL_API_PG_CONNECTION_STRING"
      skr = (env["valueFrom"] || {})["secretKeyRef"]
      refs << skr["name"] if skr && !skr.fetch("optional", false)
    end
    (container["envFrom"] || []).each do |env_from|
      sr = env_from["secretRef"]
      refs << sr["name"] if sr && !env_from.fetch("optional", sr.fetch("optional", false))
    end
    refs << "control-postgres"
    refs.uniq.sort.each { |name| puts name }
  ' "$RENDERED_MANIFEST_FILE"
}

extract_control_api_image() {
  ruby -ryaml -e '
    docs = []
    YAML.load_stream(File.read(ARGV[0])) do |doc|
      next unless doc.is_a?(Hash)
      if doc["kind"] == "List" && doc["items"].is_a?(Array)
        doc["items"].each { |item| docs << item if item.is_a?(Hash) }
      else
        docs << doc
      end
    end
    docs.each do |doc|
      next unless doc["kind"] == "Deployment"
      meta = doc["metadata"] || {}
      next unless meta["namespace"] == "control-plane" && meta["name"] == "control-api"
      containers = doc.dig("spec", "template", "spec", "containers") || []
      target = containers.find { |c| c["name"] == "control-api" }
      if target && target["image"]
        puts target["image"]
        exit 0
      end
    end
    abort("control-api container image not found in rendered overlay")
  ' "$RENDERED_MANIFEST_FILE"
}

# Prints the image of control-plane/workflow-recipes, or the gfs-controller
# image that host-context-controller is told to start. Prints nothing when the
# rendered overlay does not name it.
extract_optional_image() {
  ruby -ryaml -e '
    service = ARGV.fetch(1)
    deployment = service == "gfs-controller" ? "host-context-controller" : service
    docs = []
    YAML.load_stream(File.read(ARGV[0])) do |doc|
      next unless doc.is_a?(Hash)
      if doc["kind"] == "List" && doc["items"].is_a?(Array)
        doc["items"].each { |item| docs << item if item.is_a?(Hash) }
      else
        docs << doc
      end
    end
    target = docs.find do |doc|
      meta = doc["metadata"] || {}
      doc["kind"] == "Deployment" && meta["namespace"] == "control-plane" && meta["name"] == deployment
    end
    containers = target&.dig("spec", "template", "spec", "containers") || []
    container = containers.find { |c| c["name"] == deployment } || {}
    image = if service == "gfs-controller"
      (container["env"] || []).find { |env| env["name"] == "CONTEXT_MAPPER_GFSC_IMAGE" }&.fetch("value", nil)
    else
      container["image"]
    end
    puts image if image
  ' "$RENDERED_MANIFEST_FILE" "$1"
}

# Unless the recorded floor names the new schema, the guard waits for
# control-postgres before the rollout wait below does, so it gets the same budget
# unless the caller chose one.
run_release_floor_guard() {
  CONTROL_API_FLOOR_DB_WAIT_SECONDS="${CONTROL_API_FLOOR_DB_WAIT_SECONDS:-$TIMEOUT_SECONDS}" \
    bash "${SCRIPT_DIR}/check-control-api-release-floor.sh" \
    --context "$CONTEXT" --namespace control-plane --tooling-dir "$SCRIPT_DIR" \
    --label-source "${CONTROL_API_IMAGE_LABEL_SOURCE:-registry}" \
    "${RELEASE_IMAGE_ARGS[@]}" "$@"
}

# Before the migration: refuses a release that lacks a capability the target
# already requires. With --record-floor, after the verified migration: writes the
# floor. What goes wrong then is no refusal of the release, so the message must not
# read as one: only the floor is missing, or the schema is incomplete
# (floor_not_recorded), and then the release must not be rolled out.
check_release_floor() {
  local reason
  if ! reason="$(run_release_floor_guard "$@")"; then
    reason="${reason:-no reason reported}"
    if [ "$reason" = floor_not_recorded ]; then
      die "the migration Job completed, but the schema is incomplete, so no release floor was recorded (floor_not_recorded). Look at the Job log above, and do not roll out this release before a run of this script ends without an error"
    fi
    if [ "${1:-}" = --record-floor ]; then
      die "the migration is applied and verified, but its release floor is not recorded ($reason). Fix the error above, then run this script again"
    fi
    die "release floor check refused this release: $reason"
  fi
  log "Release floor: $reason"
}

# What a release with unified accounts needs, on every image that decides who an
# administrator is.
CANONICAL_ENTRIES=(
  --record-entry control-api:identity-canonical
  --record-entry gfs-controller:identity-canonical
  --record-entry workflow-recipes:identity-canonical
)

refuse_fresh_install() {
  die "fresh install refused: $1: $2"
}

# Sets FLOOR_RECEIPT to the receipt id in the release floor.
check_fresh_install_floor() {
  local floor keys damaged deployment
  floor="$(kctl get configmap control-api-release-floor -n control-plane --ignore-not-found -o json)" || \
    die "the release floor could not be read"
  # The rule for damage is that of readIdentityFloor
  # (control-api/src/services/identity/authorityMode.ts).
  keys="$(printf '%s' "$floor" | ruby -rjson -e '
    text = STDIN.read
    data = text.empty? ? {} : (JSON.parse(text)["data"] || {})
    authority, deployment, receipt = %w[identityAuthority deploymentId identityReceiptId].map do |key|
      data[key].to_s.strip if data.key?(key)
    end
    damaged = authority.nil? ? (deployment || receipt) :
      (authority != "canonical" || deployment == "" || receipt == "")
    puts damaged ? "damaged" : "", deployment.to_s, receipt.to_s
  ')" || die "the release floor could not be read"
  { IFS= read -r damaged; IFS= read -r deployment; IFS= read -r FLOOR_RECEIPT; } <<<"$keys"$'\n\n'
  [ -z "$damaged" ] || refuse_fresh_install authority_unverifiable \
    "the identity keys of the release floor are damaged or unknown. Repair them first"
  [ -z "$deployment" ] || [ "$deployment" = "$FRESH_INSTALL" ] || \
    refuse_fresh_install fresh_install_not_empty "the release floor belongs to deployment $deployment"
}

# Prints `empty`, `history`, or the record as <mode>|<setup state>|<deployment id>.
# `empty` means the same as in decideAuthority (control-api/src/services/identity/authorityRecord.ts).
fresh_install_database() {
  local tables record versions
  tables="$(db_query "/* fresh-install tables */
    SELECT (to_regclass('public.identity_authority') IS NOT NULL)::text || '|' ||
           (to_regclass('public.schema_migrations') IS NOT NULL)::text || '|' ||
           (EXISTS (
             SELECT 1 FROM pg_class c
              WHERE c.relnamespace = 'public'::regnamespace
                AND c.relname NOT IN ('schema_migrations', 'schema_migrations_pkey')
                AND NOT EXISTS (
                  SELECT 1 FROM pg_depend d
                   WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
                )
           ))::text;")" || return 1
  case "$tables" in
    true\|*)
      record="$(db_query "/* fresh-install record */
        SELECT mode || '|' || setup_state || '|' || coalesce(deployment_id, '')
          FROM public.identity_authority;")" || return 1
      printf '%s' "${record:-history}"
      ;;
    false\|true\|false)
      versions="$(db_query "/* fresh-install history */ SELECT count(*) FROM public.schema_migrations;")" || return 1
      if [ "$versions" = 0 ]; then printf 'empty'; else printf 'history'; fi
      ;;
    false\|false\|false) printf 'empty' ;;
    false\|*\|true) printf 'history' ;;
    *) return 1 ;;
  esac
}

# Decides about <database>, as fresh_install_database printed it.
judge_fresh_install() {
  local openings
  check_fresh_install_floor
  case "$1" in
    # Setup is done, so the installation may be open.
    "canonical|initialized|$FRESH_INSTALL") return 0 ;;
    "canonical|setup_pending|$FRESH_INSTALL") ;;
    empty)
      [ -z "$FLOOR_RECEIPT" ] || refuse_fresh_install authority_unverifiable \
        "this deployment was set up before (receipt $FLOOR_RECEIPT), and its database is empty now. Restore the database"
      ;;
    *) refuse_fresh_install fresh_install_not_empty "the database already belongs to an installation" ;;
  esac
  # shellcheck source=deploy/scripts/lib/control-plane-exposure.sh
  source "${SCRIPT_DIR}/lib/control-plane-exposure.sh"
  openings="$(control_plane_exposure "$CONTEXT")" || \
    refuse_fresh_install ingress_open "the cluster could not be asked what exposes Control UI and Control API"
  [ -z "$openings" ] || refuse_fresh_install ingress_open \
    "first setup is not done, and these make Control UI or Control API reachable: ${openings//$'\n'/, }. Remove them, and apply the ingress after setup"
}

# What can be known before anything is applied. The database may not run yet, or
# need this deploy to run again; then this fails, and admit_migration is the
# first to see it.
deployed_database() {
  [ -n "$(kctl get deployment control-postgres -n control-plane --ignore-not-found -o name)" ] && \
    fresh_install_database 2>/dev/null
}

precheck_fresh_install() {
  local database
  check_fresh_install_floor
  if database="$(deployed_database)"; then judge_fresh_install "$database"; fi
  check_release_floor "${CANONICAL_ENTRIES[@]}" --dry-run
}

# Without --fresh-install an empty database gets the bootstrap administrator of
# the old accounts. A floor that names unified accounts outlived the database of
# this deployment, and would keep that administrator out.
refuse_lost_database() {
  [ "$1" = empty ] || return 0
  if [ "$FLOOR_AUTHORITY" = damaged ]; then
    die "authority_unverifiable: the database is empty, and the identity keys of the release floor are damaged or unknown. Repair them first"
  fi
  die "authority_unverifiable: the release floor says that this deployment has unified accounts, and its database is empty. Restore the database. If first setup was never done, pass --fresh-install with the deployment id of the floor"
}

# The check of an ordinary run. It asks about the database only when the floor
# says something about the accounts, which no floor of an old deployment does.
precheck_ordinary_run() {
  local database
  check_release_floor --authority-file "$FLOOR_AUTHORITY_FILE"
  FLOOR_AUTHORITY="$(cat "$FLOOR_AUTHORITY_FILE")"
  [ "$FLOOR_AUTHORITY" != none ] || return 0
  if database="$(deployed_database)"; then refuse_lost_database "$database"; fi
  [ "$FLOOR_AUTHORITY" != damaged ] || \
    log "WARNING: the identity keys of the release floor are damaged or unknown. control-api keeps administration closed until they are repaired"
}

# The last step before a migration Job. The release floor names the new
# authority only for a database that is empty or already has it: for any other
# one it would close the administration of a working deployment.
admit_migration() {
  local database reason
  [ -n "$FRESH_INSTALL" ] || [ "$FLOOR_AUTHORITY" != none ] || return 0
  database="$(fresh_install_database)" || die "the database could not be read. Nothing was migrated"
  if [ -z "$FRESH_INSTALL" ]; then
    refuse_lost_database "$database"
    return 0
  fi
  judge_fresh_install "$database"
  reason="$(run_release_floor_guard "${CANONICAL_ENTRIES[@]}" --record-deployment "$FRESH_INSTALL")" || \
    die "the release floor could not be recorded (${reason:-no reason reported}). Nothing was migrated; fix the error above, then run this script again"
  log "Release floor: $reason"
}

build_job_manifest() {
  ruby -ryaml -rjson -rdigest -e "$JOB_IDENTITY_RUBY" -e '
    # Canonical form for the configuration digest is JOB_IDENTITY_RUBY, shared
    # with verify_active_job_identity. Array order is not part of the digest;
    # verify_active_job_identity still compares the normalized contracts
    # directly, which keeps it significant.
    job_name = ENV.fetch("JOB_NAME")
    fresh_install = ARGV.fetch(1)
    docs = []
    YAML.load_stream(File.read(ARGV[0])) do |doc|
      next unless doc.is_a?(Hash)
      if doc["kind"] == "List" && doc["items"].is_a?(Array)
        doc["items"].each { |item| docs << item if item.is_a?(Hash) }
      else
        docs << doc
      end
    end
    target = docs.find do |doc|
      next false unless doc["kind"] == "Deployment"
      meta = doc["metadata"] || {}
      meta["namespace"] == "control-plane" && meta["name"] == "control-api"
    end
    abort("control-api Deployment not found in rendered overlay") unless target

    tpl = target.dig("spec", "template") || {}
    pod_spec = tpl["spec"] || {}
    container = (pod_spec["containers"] || []).find { |c| c["name"] == "control-api" }
    abort("control-api container not found in rendered Deployment") unless container
    # The migrations connect as the owner, so the Job gets neither the login of
    # the serving container nor its demand for a restricted one.
    serving_only = %w[CONTROL_API_PG_CONNECTION_STRING CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE]
    migration_env = container.fetch("env", []).reject { |env| serving_only.include?(env["name"]) }

    postgres_secret = lambda do |name|
      {
        "name" => name,
        "valueFrom" => {
          "secretKeyRef" => { "name" => "control-postgres", "key" => name },
        },
      }
    end
    migration_env.concat([
      # No "value" key: the API server drops an empty value, and the stored Job
      # must match this manifest for verify_active_job_identity. A name-only
      # entry still overrides the envFrom value with an empty string.
      { "name" => "CONTROL_API_PG_CONNECTION_STRING" },
      {
        "name" => "CONTROL_API_MIGRATION_PG_HOST",
        "value" => "control-postgres.control-plane.svc.cluster.local",
      },
      { "name" => "CONTROL_API_MIGRATION_PG_PORT", "value" => "5432" },
      postgres_secret.call("POSTGRES_USER"),
      postgres_secret.call("POSTGRES_PASSWORD"),
      postgres_secret.call("POSTGRES_DB"),
    ])

    job = {
      "apiVersion" => "batch/v1",
      "kind" => "Job",
      "metadata" => {
        "name" => job_name,
        "namespace" => "control-plane",
        "labels" => {
          "app" => "control-api",
          "clerum.io/component" => "control-api-db-migrate",
        },
        "annotations" => {
          "clerum.io/migration-policy-sha256" => ENV.fetch("MIGRATION_POLICY_SHA256"),
        },
      },
      "spec" => {
        # Retry a transient migration abort instead of failing the whole deploy.
        # Migration 0090_plugin_workload_sdk_runtime_contract_reconciliation takes an EXCLUSIVE lock on agent_run_events with a bounded
        # lock_timeout; if a concurrent writer (e.g. the trace-retention prune
        # DELETE) holds its lock past that timeout the Job exits 1. The migration
        # body is idempotent, so re-running is safe; restartPolicy Never makes each
        # retry a fresh pod, giving backoffLimit + 1 attempts before the deploy fails.
        # The accepted 300-second active deadline is authoritative over all
        # retries. Each pod inherits the canonical 10-second lock timeout, and
        # the client observes for at least 360 seconds so it can see the Job
        # deadline before beginning its separate termination proof.
        "activeDeadlineSeconds" => Integer(ENV.fetch("MIGRATION_JOB_ACTIVE_DEADLINE_SECONDS")),
        "backoffLimit" => Integer(ENV.fetch("MIGRATION_JOB_BACKOFF_LIMIT")),
        "ttlSecondsAfterFinished" => Integer(ENV.fetch("MIGRATION_JOB_TTL_SECONDS")),
        "template" => {
          "metadata" => {
            "labels" => {
              "app" => "control-api",
              "clerum.io/component" => "control-api-db-migrate",
            },
          },
          "spec" => {
            "restartPolicy" => "Never",
            "serviceAccountName" => pod_spec["serviceAccountName"],
            "containers" => [
              {
                "name" => "migrate",
                "image" => container["image"],
                "imagePullPolicy" => container.fetch("imagePullPolicy", "IfNotPresent"),
                "command" => ["node", "dist/migrate.js"] +
                  (fresh_install.empty? ? [] : ["--fresh-install", fresh_install]),
                "env" => migration_env,
                "envFrom" => container.fetch("envFrom", []),
                "resources" => container["resources"],
                "securityContext" => container["securityContext"],
              },
            ],
          },
        },
      },
    }

    %w[imagePullSecrets nodeSelector affinity tolerations topologySpreadConstraints priorityClassName securityContext].each do |key|
      value = pod_spec[key]
      job["spec"]["template"]["spec"][key] = value if value
    end

    configuration_contract = { "jobSpec" => normalize_job_spec(job.fetch("spec")) }
    job["metadata"]["annotations"]["clerum.io/migration-configuration-sha256"] =
      Digest::SHA256.hexdigest(JSON.generate(deep_sort(configuration_contract)))

    puts JSON.generate(job)
  ' "$RENDERED_MANIFEST_FILE" "$FRESH_INSTALL"
}

db_query() {
  local sql="$1"
  kctl exec -i deployment/control-postgres -n control-plane -- \
    sh -lc 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<<"$sql"
}

assert_db_query_true() {
  local description="$1"
  local sql="$2"
  local out
  out="$(db_query "$sql")"
  if [[ "$out" != "t" ]]; then
    die "${description} (expected true, got '${out:-<empty>}')"
  fi
}

assert_db_query_has_row() {
  local description="$1"
  local sql="$2"
  local out
  out="$(db_query "$sql")"
  if [[ -z "$out" ]]; then
    die "${description} (query returned no rows)"
  fi
}

assert_db_query_equals() {
  local description="$1"
  local expected="$2"
  local sql="$3"
  local out
  out="$(db_query "$sql")"
  if [[ "$out" != "$expected" ]]; then
    die "${description} (expected ${expected}, got '${out:-<empty>}')"
  fi
}

runtime_access_contract_values() {
  [ -f "$RUNTIME_ACCESS_PROFILES_FILE" ] || \
    die "runtime access profile file not found: $RUNTIME_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 2 { exit 2 }
    $1 !~ /^[a-z][a-z0-9_]*$/ { exit 3 }
    $2 !~ /^(legacy_dml|upsert|append|read|link_lifecycle|insert_delete|none)$/ { exit 4 }
    seen[$1]++ { exit 5 }
    {
      count++
      printf "%s(\047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2
    }
    END { if (count == 0) exit 6 }
  ' "$RUNTIME_ACCESS_PROFILES_FILE" || \
    die "runtime access profile file is malformed or contains duplicate relations: $RUNTIME_ACCESS_PROFILES_FILE"
}

runtime_sequence_access_contract_values() {
  [ -f "$RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE" ] || \
    die "runtime sequence access profile file not found: $RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 2 { exit 2 }
    $1 !~ /^[a-z][a-z0-9_]*$/ { exit 3 }
    $2 !~ /^(legacy_rw|consume|none)$/ { exit 4 }
    seen[$1]++ { exit 5 }
    {
      count++
      printf "%s(\047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2
    }
    END { if (count == 0) exit 6 }
  ' "$RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE" || \
    die "runtime sequence access profile file is malformed or contains duplicate sequences: $RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE"
}

maintenance_access_contract_values() {
  [ -f "$MAINTENANCE_ACCESS_PROFILES_FILE" ] || \
    die "maintenance access profile file not found: $MAINTENANCE_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 2 { exit 2 }
    $1 !~ /^[a-z][a-z0-9_]*$/ { exit 3 }
    $2 !~ /^(append|read)$/ { exit 4 }
    seen[$1]++ { exit 5 }
    {
      count++
      printf "%s(\047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2
    }
    END { if (count == 0) exit 6 }
  ' "$MAINTENANCE_ACCESS_PROFILES_FILE" || \
    die "maintenance access profile file is malformed or contains duplicate relations: $MAINTENANCE_ACCESS_PROFILES_FILE"
}

maintenance_sequence_access_contract_values() {
  [ -f "$MAINTENANCE_SEQUENCE_ACCESS_PROFILES_FILE" ] || \
    die "maintenance sequence profile file not found: $MAINTENANCE_SEQUENCE_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 2 { exit 2 }
    $1 !~ /^[a-z][a-z0-9_]*$/ { exit 3 }
    $2 != "consume" { exit 4 }
    seen[$1]++ { exit 5 }
    {
      count++
      printf "%s(\047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2
    }
    END { if (count == 0) exit 6 }
  ' "$MAINTENANCE_SEQUENCE_ACCESS_PROFILES_FILE" || \
    die "maintenance sequence profile file is malformed or contains duplicate sequences: $MAINTENANCE_SEQUENCE_ACCESS_PROFILES_FILE"
}

maintenance_function_access_contract_values() {
  [ -f "$MAINTENANCE_FUNCTION_ACCESS_PROFILES_FILE" ] || \
    die "maintenance function profile file not found: $MAINTENANCE_FUNCTION_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 2 { exit 2 }
    $1 !~ /^governed_trace_[a-z0-9_]*\([a-z0-9_,\[\]]*\)$/ { exit 3 }
    $2 !~ /^(execute|none)$/ { exit 4 }
    seen[$1]++ { exit 5 }
    {
      count++
      printf "%s(\047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2
    }
    END { if (count == 0) exit 6 }
  ' "$MAINTENANCE_FUNCTION_ACCESS_PROFILES_FILE" || \
    die "maintenance function profile file is malformed or contains duplicate functions: $MAINTENANCE_FUNCTION_ACCESS_PROFILES_FILE"
}

workflow_recipes_access_contract_values() {
  [ -f "$WORKFLOW_RECIPES_ACCESS_PROFILES_FILE" ] || \
    die "workflow-recipes access profile file not found: $WORKFLOW_RECIPES_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 2 { exit 2 }
    $1 !~ /^[a-z][a-z0-9_]*$/ { exit 3 }
    $2 !~ /^(legacy_dml|read|read_update|upsert|delete|none)$/ { exit 4 }
    seen[$1]++ { exit 5 }
    {
      count++
      printf "%s(\047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2
    }
    END { if (count == 0) exit 6 }
  ' "$WORKFLOW_RECIPES_ACCESS_PROFILES_FILE" || \
    die "workflow-recipes access profile file is malformed or contains duplicate relations: $WORKFLOW_RECIPES_ACCESS_PROFILES_FILE"
}

workflow_recipes_column_access_contract_values() {
  [ -f "$WORKFLOW_RECIPES_COLUMN_ACCESS_PROFILES_FILE" ] || \
    die "workflow-recipes column access profile file not found: $WORKFLOW_RECIPES_COLUMN_ACCESS_PROFILES_FILE"

  awk -F '\t' '
    BEGIN { count = 0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    NF != 3 { exit 2 }
    $1 !~ /^[a-z][a-z0-9_]*$/ { exit 3 }
    $2 !~ /^[a-z][a-z0-9_]*$/ { exit 4 }
    $3 !~ /^SELECT$/ { exit 5 }
    {
      key = $1 SUBSEP $2 SUBSEP $3
      if (seen[key]++) exit 6
      count++
      printf "%s(\047%s\047, \047%s\047, \047%s\047)", (count == 1 ? "" : ",\n"), $1, $2, $3
    }
    END { if (count == 0) exit 7 }
  ' "$WORKFLOW_RECIPES_COLUMN_ACCESS_PROFILES_FILE" || \
    die "workflow-recipes column access profile file is malformed or contains duplicate privileges: $WORKFLOW_RECIPES_COLUMN_ACCESS_PROFILES_FILE"
}

verify_runtime_access_contract() {
  local expected_values expected_sequence_values
  expected_values="$(runtime_access_contract_values)"
  expected_sequence_values="$(runtime_sequence_access_contract_values)"

  assert_db_query_equals \
    "control_api_runtime relation privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(relation_name, access_profile) AS (
       VALUES ${expected_values}
     ),
     actual_relations AS (
       SELECT relation.oid, relation.relname AS relation_name
         FROM pg_class relation
         JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'public'
          AND relation.relkind IN ('r', 'p', 'v', 'm')
     ),
     relation_coverage_violations AS (
       SELECT COALESCE(expected.relation_name, actual.relation_name) AS relation_name
         FROM expected_access expected
         FULL OUTER JOIN actual_relations actual USING (relation_name)
        WHERE expected.relation_name IS NULL OR actual.relation_name IS NULL
     ),
     privilege_violations AS (
       SELECT expected.relation_name
         FROM expected_access expected
         JOIN actual_relations actual USING (relation_name)
         CROSS JOIN LATERAL (
           -- link_lifecycle deliberately permits create plus governed tombstone
           -- transitions. Physical DELETE remains denied so history cannot be
           -- erased by the runtime role.
           -- insert_delete permits immutable reservation creation and release,
           -- while UPDATE and privileged table operations remain denied.
           VALUES
             ('SELECT', expected.access_profile != 'none'),
             ('INSERT', expected.access_profile IN ('legacy_dml', 'upsert', 'append', 'link_lifecycle', 'insert_delete')),
             ('UPDATE', expected.access_profile IN ('legacy_dml', 'upsert', 'link_lifecycle')),
             ('DELETE', expected.access_profile IN ('legacy_dml', 'insert_delete')),
             ('TRUNCATE', false),
             ('REFERENCES', false),
             ('TRIGGER', false)
         ) required(privilege_name, allowed)
        WHERE has_table_privilege(
                'control_api_runtime',
                actual.oid,
                required.privilege_name
              ) IS DISTINCT FROM required.allowed
           OR (
             NOT required.allowed
             AND required.privilege_name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
             AND has_any_column_privilege(
                   'control_api_runtime',
                   actual.oid,
                   required.privilege_name
                 )
           )
     )
     SELECT
       (SELECT COUNT(*) FROM relation_coverage_violations)
       + (SELECT COUNT(*) FROM privilege_violations);"

  assert_db_query_equals \
    "control_api_runtime sequence privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(sequence_name, access_profile) AS (
       VALUES ${expected_sequence_values}
     ),
     actual_sequences AS (
       SELECT sequence.oid, sequence.relname AS sequence_name
         FROM pg_class sequence
         JOIN pg_namespace namespace ON namespace.oid = sequence.relnamespace
        WHERE namespace.nspname = 'public'
          AND sequence.relkind = 'S'
     ),
     sequence_coverage_violations AS (
       SELECT COALESCE(expected.sequence_name, actual.sequence_name) AS sequence_name
         FROM expected_access expected
         FULL OUTER JOIN actual_sequences actual USING (sequence_name)
        WHERE expected.sequence_name IS NULL OR actual.sequence_name IS NULL
     ),
     privilege_violations AS (
       SELECT expected.sequence_name
         FROM expected_access expected
         JOIN actual_sequences actual USING (sequence_name)
         CROSS JOIN LATERAL (
           VALUES
             ('USAGE', expected.access_profile != 'none'),
             ('SELECT', expected.access_profile != 'none'),
             ('UPDATE', expected.access_profile = 'legacy_rw')
         ) required(privilege_name, allowed)
        WHERE has_sequence_privilege(
                'control_api_runtime',
                actual.oid,
                required.privilege_name
              ) IS DISTINCT FROM required.allowed
     )
     SELECT
       (SELECT COUNT(*) FROM sequence_coverage_violations)
       + (SELECT COUNT(*) FROM privilege_violations);"
}

verify_trace_maintenance_access_contract() {
  local expected_values expected_sequence_values expected_function_values
  expected_values="$(maintenance_access_contract_values)"
  expected_sequence_values="$(maintenance_sequence_access_contract_values)"
  expected_function_values="$(maintenance_function_access_contract_values)"

  assert_db_query_equals \
    "trace_maintenance_runtime relation privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(relation_name, access_profile) AS (
       VALUES ${expected_values}
     ),
     actual_relations AS (
       SELECT relation.oid, relation.relname AS relation_name
         FROM pg_class relation
         JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'public'
          AND relation.relkind IN ('r', 'p', 'v', 'm')
     ),
     relation_coverage_violations AS (
       SELECT expected.relation_name
         FROM expected_access expected
         LEFT JOIN actual_relations actual USING (relation_name)
        WHERE actual.relation_name IS NULL
     ),
     privilege_violations AS (
       SELECT actual.relation_name
         FROM actual_relations actual
         LEFT JOIN expected_access expected USING (relation_name)
         CROSS JOIN LATERAL (
           VALUES
             ('SELECT', COALESCE(expected.access_profile IN ('append', 'read'), false)),
             ('INSERT', COALESCE(expected.access_profile = 'append', false)),
             ('UPDATE', false),
             ('DELETE', false),
             ('TRUNCATE', false),
             ('REFERENCES', false),
             ('TRIGGER', false)
         ) required(privilege_name, allowed)
        WHERE has_table_privilege(
                'trace_maintenance_runtime',
                actual.oid,
                required.privilege_name
              ) IS DISTINCT FROM required.allowed
           OR (
             NOT required.allowed
             AND required.privilege_name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
             AND has_any_column_privilege(
                   'trace_maintenance_runtime',
                   actual.oid,
                   required.privilege_name
                 )
           )
     )
     SELECT
       (SELECT COUNT(*) FROM relation_coverage_violations)
       + (SELECT COUNT(*) FROM privilege_violations);"

  assert_db_query_equals \
    "trace_maintenance_runtime sequence privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(sequence_name, access_profile) AS (
       VALUES ${expected_sequence_values}
     ),
     actual_sequences AS (
       SELECT sequence.oid, sequence.relname AS sequence_name
         FROM pg_class sequence
         JOIN pg_namespace namespace ON namespace.oid = sequence.relnamespace
        WHERE namespace.nspname = 'public'
          AND sequence.relkind = 'S'
     ),
     sequence_coverage_violations AS (
       SELECT expected.sequence_name
         FROM expected_access expected
         LEFT JOIN actual_sequences actual USING (sequence_name)
        WHERE actual.sequence_name IS NULL
     ),
     privilege_violations AS (
       SELECT actual.sequence_name
         FROM actual_sequences actual
         LEFT JOIN expected_access expected USING (sequence_name)
         CROSS JOIN LATERAL (
           VALUES
             ('USAGE', COALESCE(expected.access_profile = 'consume', false)),
             ('SELECT', COALESCE(expected.access_profile = 'consume', false)),
             ('UPDATE', false)
         ) required(privilege_name, allowed)
        WHERE has_sequence_privilege(
                'trace_maintenance_runtime',
                actual.oid,
                required.privilege_name
              ) IS DISTINCT FROM required.allowed
     )
     SELECT
       (SELECT COUNT(*) FROM sequence_coverage_violations)
       + (SELECT COUNT(*) FROM privilege_violations);"

  assert_db_query_equals \
    "trace_maintenance_runtime governed function privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(function_signature, access_profile) AS (
       VALUES ${expected_function_values}
     ),
     actual_functions AS (
       SELECT routine.oid, routine.oid::regprocedure::text AS function_signature
         FROM pg_proc routine
         JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
        WHERE namespace.nspname = 'public'
          AND routine.proname LIKE 'governed_trace_%'
     ),
     function_coverage_violations AS (
       SELECT COALESCE(expected.function_signature, actual.function_signature) AS function_signature
         FROM expected_access expected
         FULL OUTER JOIN actual_functions actual USING (function_signature)
        WHERE expected.function_signature IS NULL OR actual.function_signature IS NULL
     ),
     privilege_violations AS (
       SELECT actual.function_signature
         FROM actual_functions actual
         LEFT JOIN expected_access expected USING (function_signature)
        WHERE has_function_privilege(
                'trace_maintenance_runtime',
                actual.oid,
                'EXECUTE'
              ) IS DISTINCT FROM COALESCE(expected.access_profile = 'execute', false)
     )
     SELECT
       (SELECT COUNT(*) FROM function_coverage_violations)
       + (SELECT COUNT(*) FROM privilege_violations);"
}

verify_workflow_recipes_runtime_boundary() {
  local expected_values expected_column_values
  expected_values="$(workflow_recipes_access_contract_values)"
  expected_column_values="$(workflow_recipes_column_access_contract_values)"

  assert_db_query_equals \
    "workflow_recipes_runtime relation privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(relation_name, access_profile) AS (
       VALUES ${expected_values}
     ),
     actual_relations AS (
       SELECT relation.oid, relation.relname AS relation_name
         FROM pg_class relation
         JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'public'
          AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
     ),
     relation_coverage_violations AS (
       SELECT COALESCE(expected.relation_name, actual.relation_name) AS relation_name
         FROM expected_access expected
         FULL OUTER JOIN actual_relations actual USING (relation_name)
        WHERE expected.relation_name IS NULL OR actual.relation_name IS NULL
     ),
     privilege_violations AS (
       SELECT actual.relation_name
         FROM actual_relations actual
         LEFT JOIN expected_access expected USING (relation_name)
         CROSS JOIN LATERAL (
           VALUES
             ('SELECT', COALESCE(expected.access_profile IN ('legacy_dml', 'read', 'read_update', 'upsert'), false)),
             ('INSERT', COALESCE(expected.access_profile IN ('legacy_dml', 'upsert'), false)),
             ('UPDATE', COALESCE(expected.access_profile IN ('legacy_dml', 'read_update', 'upsert'), false)),
             ('DELETE', COALESCE(expected.access_profile IN ('legacy_dml', 'delete'), false)),
             ('TRUNCATE', false),
             ('REFERENCES', false),
             ('TRIGGER', false)
         ) required(privilege_name, allowed)
        WHERE has_table_privilege(
                'workflow_recipes_runtime',
                actual.oid,
                required.privilege_name
              ) IS DISTINCT FROM required.allowed
     )
     SELECT
       (SELECT COUNT(*) FROM relation_coverage_violations)
       + (SELECT COUNT(*) FROM privilege_violations);"

  assert_db_query_equals \
    "workflow_recipes_runtime effective column privileges differ from the explicit access contract" \
    "0" \
    "WITH expected_access(relation_name, access_profile) AS (
       VALUES ${expected_values}
     ),
     expected_column_access(relation_name, column_name, privilege_name) AS (
       VALUES ${expected_column_values}
     ),
     actual_relations AS (
       SELECT relation.oid, relation.relname AS relation_name
         FROM pg_class relation
         JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'public'
          AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
     ),
     actual_columns AS (
       SELECT relation.oid,
              relation.relation_name,
              attribute.attname AS column_name
         FROM actual_relations relation
         JOIN pg_attribute attribute ON attribute.attrelid = relation.oid
        WHERE attribute.attnum > 0
          AND NOT attribute.attisdropped
     ),
     column_policy_coverage_violations AS (
       SELECT exception.relation_name, exception.column_name, exception.privilege_name
         FROM expected_column_access exception
         LEFT JOIN expected_access profile USING (relation_name)
         LEFT JOIN actual_columns actual
           ON actual.relation_name = exception.relation_name
          AND actual.column_name = exception.column_name
        WHERE profile.relation_name IS NULL
           OR actual.column_name IS NULL
           OR CASE exception.privilege_name
                WHEN 'SELECT' THEN profile.access_profile IN ('legacy_dml', 'read', 'read_update', 'upsert')
                WHEN 'INSERT' THEN profile.access_profile IN ('legacy_dml', 'upsert')
                WHEN 'UPDATE' THEN profile.access_profile IN ('legacy_dml', 'read_update', 'upsert')
                WHEN 'REFERENCES' THEN false
              END
     ),
     column_privilege_violations AS (
       SELECT actual.relation_name, actual.column_name, required.privilege_name
         FROM actual_columns actual
         JOIN expected_access profile USING (relation_name)
         CROSS JOIN LATERAL (
           VALUES
             ('SELECT', profile.access_profile IN ('legacy_dml', 'read', 'read_update', 'upsert')),
             ('INSERT', profile.access_profile IN ('legacy_dml', 'upsert')),
             ('UPDATE', profile.access_profile IN ('legacy_dml', 'read_update', 'upsert')),
             ('REFERENCES', false)
         ) required(privilege_name, table_allowed)
         LEFT JOIN expected_column_access exception
           ON exception.relation_name = actual.relation_name
          AND exception.column_name = actual.column_name
          AND exception.privilege_name = required.privilege_name
        WHERE has_column_privilege(
                'workflow_recipes_runtime',
                actual.oid,
                actual.column_name,
                required.privilege_name
              ) IS DISTINCT FROM (required.table_allowed OR exception.relation_name IS NOT NULL)
     )
     SELECT
       (SELECT COUNT(*) FROM column_policy_coverage_violations)
       + (SELECT COUNT(*) FROM column_privilege_violations);"

  assert_db_query_equals \
    "workflow_recipes_runtime sequence privileges differ from the explicit access contract" \
    "0" \
    "SELECT COUNT(*)
       FROM pg_class sequence
       JOIN pg_namespace namespace ON namespace.oid = sequence.relnamespace
      WHERE namespace.nspname = 'public'
        AND sequence.relkind = 'S'
        AND (
          has_sequence_privilege('workflow_recipes_runtime', sequence.oid, 'USAGE')
          OR has_sequence_privilege('workflow_recipes_runtime', sequence.oid, 'SELECT')
          OR has_sequence_privilege('workflow_recipes_runtime', sequence.oid, 'UPDATE')
        );"

  assert_db_query_equals \
    "workflow_recipes_runtime governed function privileges differ from the explicit access contract" \
    "0" \
    "SELECT COUNT(*)
       FROM pg_proc routine
       JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
      WHERE namespace.nspname = 'public'
        AND routine.proname LIKE 'governed_trace_%'
        AND has_function_privilege('workflow_recipes_runtime', routine.oid, 'EXECUTE');"
}

verify_db_migration_state() {
  log "Verifying DB-first schema in control-postgres"

  assert_db_query_true \
    "schema_migrations table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'schema_migrations');"

  assert_db_query_true \
    "baseline migration 0001_control_api_baseline was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0001_control_api_baseline');"

  assert_db_query_true \
    "follow-up migration 0002_workflow_runs_audit_recipe_triggered_at_index was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0002_workflow_runs_audit_recipe_triggered_at_index');"

  assert_db_query_true \
    "Phase 0 migration 0016_workflow_trigger_shared_foundation was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0016_workflow_trigger_shared_foundation');"

  assert_db_query_true \
    "governed trace schema foundation migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0061_governed_run_trace_schema_foundation');"

  assert_db_query_true \
    "governed trace runtime-role migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0062_governed_trace_runtime_roles');"

  assert_db_query_true \
    "workflow approval trace binding migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0063_workflow_approval_trace_binding');"

  assert_db_query_true \
    "agent decision source catalog migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0064_agent_decision_source_catalog');"

  assert_db_query_true \
    "governed session replay and prompt-history migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0065_governed_session_replay_and_prompt_history');"

  assert_db_query_true \
    "governed trace target-principal projection migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0066_governed_trace_target_principal_projection');"

  assert_db_query_true \
    "LLM runtime access profile migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0067_llm_runtime_access_profiles');"

  assert_db_query_true \
    "member-registration runtime DELETE revoke migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0070_member_registration_runtime_delete_revoke');"

  assert_db_query_true \
    "governed_event_stream.tenant_id is missing or incompatible after the tracing migrations" \
    "SELECT EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'governed_event_stream'
          AND column_name = 'tenant_id'
          AND data_type = 'text'
          AND is_nullable = 'YES'
          AND column_default IS NULL
     );"

  assert_db_query_true \
    "administrative_events unexpectedly duplicates canonical tenant attribution" \
    "SELECT NOT EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'administrative_events'
          AND column_name = 'tenant_id'
     );"

  assert_db_query_true \
    "governed event stream family identity is not unique" \
    "SELECT EXISTS (
       SELECT 1
         FROM pg_constraint relation_constraint
        WHERE relation_constraint.conrelid = 'public.governed_event_stream'::regclass
          AND relation_constraint.contype = 'u'
          AND relation_constraint.conkey = ARRAY[
            (SELECT attnum
               FROM pg_attribute
              WHERE attrelid = relation_constraint.conrelid
                AND attname = 'event_family'),
            (SELECT attnum
               FROM pg_attribute
              WHERE attrelid = relation_constraint.conrelid
                AND attname = 'event_id')
          ]::smallint[]
     );"

  assert_db_query_true \
    "administrative event stream integrity triggers are missing or disabled" \
    "SELECT EXISTS (
       SELECT 1
         FROM pg_trigger
        WHERE tgrelid = 'public.administrative_events'::regclass
          AND tgname = 'governed_administrative_event_stream_integrity'
          AND tgenabled = 'O'
          AND tgfoid = 'public.governed_trace_assert_stream_integrity()'::regprocedure
          AND tgconstraint <> 0
          AND tgdeferrable
          AND tginitdeferred
          AND tgtype = 13
     ) AND EXISTS (
       SELECT 1
         FROM pg_trigger
        WHERE tgrelid = 'public.governed_event_stream'::regclass
          AND tgname = 'governed_event_stream_family_integrity'
          AND tgenabled = 'O'
          AND tgfoid = 'public.governed_trace_assert_stream_integrity()'::regprocedure
          AND tgconstraint <> 0
          AND tgdeferrable
          AND tginitdeferred
          AND tgtype = 13
     );"

  assert_db_query_true \
    "workflow completion notification refresh migration was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0054_workflow_run_completed_notification_download_detection');"

  assert_db_query_equals \
    "control_api_runtime can mutate schema_migrations" \
    "f" \
    "SELECT has_table_privilege('control_api_runtime', 'public.schema_migrations', 'INSERT')
         OR has_table_privilege('control_api_runtime', 'public.schema_migrations', 'UPDATE')
         OR has_table_privilege('control_api_runtime', 'public.schema_migrations', 'DELETE')
         OR has_table_privilege('control_api_runtime', 'public.schema_migrations', 'TRUNCATE');"

  # Every public relation must be classified explicitly. The gate rejects both
  # missing privileges and broader privileges than the selected profile.
  verify_runtime_access_contract
  verify_trace_maintenance_access_contract
  verify_workflow_recipes_runtime_boundary

  assert_db_query_true \
    "workflow trigger run-intent migration 0020_workflow_approval_trigger_run_intents was not recorded" \
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0020_workflow_approval_trigger_run_intents');"

  assert_db_query_true \
    "workflow_runs table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_runs');"

  assert_db_query_true \
    "workflow_runs_audit table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_runs_audit');"

  assert_db_query_true \
    "workflow_schedules table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_schedules');"

  assert_db_query_true \
    "workflow_approval_trigger_intents table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_approval_trigger_intents');"

  assert_db_query_true \
    "workflow_approval_trigger_intents_archive table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_approval_trigger_intents_archive');"

  assert_db_query_true \
    "workflow_approval_trigger_run_intents table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_approval_trigger_run_intents');"

  assert_db_query_true \
    "workflow_approval_trigger_run_intents_archive table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workflow_approval_trigger_run_intents_archive');"

  assert_db_query_true \
    "team_workflow_triggers table is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'team_workflow_triggers');"

  assert_db_query_true \
    "workflow_runs.ttl_seconds_after_finished is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workflow_runs' AND column_name = 'ttl_seconds_after_finished');"

  assert_db_query_true \
    "workflow_schedules.ttl_seconds_after_finished is missing after migration gate" \
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workflow_schedules' AND column_name = 'ttl_seconds_after_finished');"

  assert_db_query_has_row \
    "idx_workflow_runs_audit_recipe_triggered_at is missing after migration gate" \
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'workflow_runs_audit' AND indexname = 'idx_workflow_runs_audit_recipe_triggered_at';"

  assert_db_query_has_row \
    "idx_wati_trigger is missing after migration gate" \
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'workflow_approval_trigger_intents' AND indexname = 'idx_wati_trigger';"

  assert_db_query_has_row \
    "idx_watia_trigger is missing after migration gate" \
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'workflow_approval_trigger_intents_archive' AND indexname = 'idx_watia_trigger';"

  assert_db_query_has_row \
    "idx_watri_idempotency is missing after migration gate" \
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'workflow_approval_trigger_run_intents' AND indexname = 'idx_watri_idempotency';"

  assert_db_query_has_row \
    "idx_watria_idempotency is missing after migration gate" \
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'workflow_approval_trigger_run_intents_archive' AND indexname = 'idx_watria_idempotency';"

  assert_db_query_has_row \
    "idx_team_workflow_triggers_recipe is missing after migration gate" \
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'team_workflow_triggers' AND indexname = 'idx_team_workflow_triggers_recipe';"

  assert_db_query_equals \
    "live trigger-bound approvals with malformed workflowTrigger metadata remain after migration gate" \
    "0" \
    "SELECT COUNT(*) FROM workflow_approval_requests war
      WHERE war.status IN ('pending', 'approved')
        AND war.payload->'metadata' ? 'workflowTrigger'
        AND NOT (
          jsonb_typeof(war.payload->'metadata'->'workflowTrigger') = 'object'
          AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger'->'namespace') = 'string'
          AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger'->'name') = 'string'
          AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger'->'caller') = 'string'
          AND btrim(war.payload->'metadata'->'workflowTrigger'->>'namespace') <> ''
          AND btrim(war.payload->'metadata'->'workflowTrigger'->>'name') <> ''
          AND btrim(war.payload->'metadata'->'workflowTrigger'->>'caller') <> ''
        );"

  assert_db_query_equals \
    "live valid trigger-bound approvals without typed intent remain after migration gate" \
    "0" \
    "SELECT COUNT(*) FROM workflow_approval_requests war
      WHERE war.status IN ('pending', 'approved')
        AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger') = 'object'
        AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger'->'namespace') = 'string'
        AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger'->'name') = 'string'
        AND jsonb_typeof(war.payload->'metadata'->'workflowTrigger'->'caller') = 'string'
        AND btrim(war.payload->'metadata'->'workflowTrigger'->>'namespace') <> ''
        AND btrim(war.payload->'metadata'->'workflowTrigger'->>'name') <> ''
        AND btrim(war.payload->'metadata'->'workflowTrigger'->>'caller') <> ''
        AND NOT EXISTS (
          SELECT 1
            FROM workflow_approval_trigger_intents wati
           WHERE wati.approval_request_id = war.id
        );"
}

CONTROL_API_IMAGE="$(extract_control_api_image)"
RELEASE_IMAGE_ARGS=(--image "control-api=$CONTROL_API_IMAGE")
for service in workflow-recipes gfs-controller; do
  service_image="$(extract_optional_image "$service")"
  if [ -n "$service_image" ]; then
    RELEASE_IMAGE_ARGS+=(--image "$service=$service_image")
  else
    log "The rendered overlay names no $service image; leaving it out of the release floor check"
  fi
done
if [ "$CHECK_RELEASE_FLOOR_ONLY" = true ]; then
  floor_status=0
  run_release_floor_guard || floor_status=$?
  exit "$floor_status"
fi
if [ -n "$FRESH_INSTALL" ]; then
  precheck_fresh_install
else
  precheck_ordinary_run
fi
log "Applying migration prerequisites from $OVERLAY"
ensure_postgres_pvc
extract_prereqs | kctl apply -f -
log "Using control-api image for migration: $CONTROL_API_IMAGE"

log "Waiting for control-postgres to be available"
kctl rollout status deployment/control-postgres -n control-plane --timeout="$TIMEOUT"

for secret_name in $(extract_secret_refs); do
  if ! kctl get secret "$secret_name" -n control-plane >/dev/null 2>&1; then
    die "required Secret control-plane/$secret_name is missing; run the secrets/bootstrap step first"
  fi
done

if job_exists; then
  if ! job_state="$(kctl get job "$JOB_NAME" -n control-plane -o json 2>/dev/null | \
    ruby -rjson -e '
      job = JSON.parse(STDIN.read)
      conditions = job.dig("status", "conditions") || []
      terminal = conditions.any? do |condition|
        %w[Complete Failed].include?(condition["type"]) && condition["status"] == "True"
      end
      if terminal
        uid = job.dig("metadata", "uid").to_s
        abort("terminal migration Job has no metadata.uid") if uid.empty?
        puts("terminal #{uid}")
      else
        puts("nonterminal")
      end
    ')"; then
    die "could not determine existing migration Job status"
  fi
  read -r job_state terminal_job_uid <<<"$job_state"
  if [ "$job_state" = "nonterminal" ]; then
    verify_active_job_identity || die "active migration Job identity does not match the current deployment"
    admit_migration
    log "Migration job $JOB_NAME is queued or active; waiting for the existing run"
  elif [ "$job_state" = "terminal" ] && [ -n "$terminal_job_uid" ]; then
    log "Deleting previous terminal migration job $JOB_NAME (uid $terminal_job_uid)"
    delete_terminal_job_by_uid "$terminal_job_uid"
    admit_migration
    log "Starting migration job $JOB_NAME"
    create_job
  else
    die "could not determine existing migration Job status"
  fi
else
  admit_migration
  log "Starting migration job $JOB_NAME"
  create_job
fi

verify_active_job_identity || die "migration Job identity does not match immediately before wait"
if ! kctl wait --for=condition=complete --timeout="$TIMEOUT" "job/$JOB_NAME" -n control-plane; then
  job_logs=""
  failure_message="migration Job failed or timed out"
  job_logs="$(kctl logs "job/$JOB_NAME" -n control-plane --all-containers=true 2>&1 || true)"
  log "Migration job failed or timed out; dumping diagnostics"
  { kctl describe job "$JOB_NAME" -n control-plane || true; } 2>&1 | sanitize_diagnostics >&2
  printf '%s\n' "$job_logs" | sanitize_diagnostics >&2
  if [[ "$job_logs" == *"Cannot find module '/app/dist/migrate.js'"* ]]; then
    failure_message="control-api image ${CONTROL_API_IMAGE} is missing dist/migrate.js; rebuild/push the current image and ensure deploy-dev resolves the correct sha tag before rerunning the gate"
  fi
  if [ "$JOB_ROLE" != "owner" ]; then
    die "migration Job was not created by this caller; leaving it to its active deadline instead of deleting it"
  fi
  terminate_migration_job || \
    die "migration Job cleanup could not prove Job and pod termination within ${MIGRATION_TERMINATION_PROOF_SECONDS}s"
  die "$failure_message"
fi

log "Migration job completed successfully"
kctl logs "job/$JOB_NAME" -n control-plane --all-containers=true || true
verify_db_migration_state
# In a fresh install the floor has entries since before the Job. They stay, and
# the schema entry is added.
check_release_floor --record-floor
log "Runtime role Secrets must contain connection-string before control-api and trace-maintenance rollout"
