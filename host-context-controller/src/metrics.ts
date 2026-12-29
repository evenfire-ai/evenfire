/**
 * Prometheus metrics for the Host Context Controller (HCC).
 *
 * Uses a dedicated Registry to avoid polluting the global default registry.
 * Metrics follow the naming convention: clerum_hcc_<metric>_<unit>.
 */
import { Counter, Gauge, Histogram, Registry } from 'prom-client'

const REGISTRY_KEY = Symbol.for('clerum.hcc.prometheus.registry')
type MetricsGlobal = typeof globalThis & { [REGISTRY_KEY]?: Registry }
const metricsGlobal = globalThis as MetricsGlobal
const newRegistry = !metricsGlobal[REGISTRY_KEY]
export const registry = (metricsGlobal[REGISTRY_KEY] ??= new Registry())

if (newRegistry) registry.setDefaultLabels({ service: 'host-context-controller' })

function counter(options: {
  name: string
  help: string
  labelNames?: readonly string[]
}): Counter<string> {
  const existing = registry.getSingleMetric(options.name)
  if (existing) return existing as Counter<string>
  return new Counter({
    ...options,
    labelNames: [...(options.labelNames ?? [])],
    registers: [registry],
  })
}

function gauge(options: {
  name: string
  help: string
  labelNames?: readonly string[]
}): Gauge<string> {
  const existing = registry.getSingleMetric(options.name)
  if (existing) return existing as Gauge<string>
  return new Gauge({
    ...options,
    labelNames: [...(options.labelNames ?? [])],
    registers: [registry],
  })
}

/**
 * Buckets spanning sub-second admission through the urgent (5s), watch-recovery
 * (15s), and wake (45s) budgets, plus longer diagnostic tails. Shared by every
 * HCC reconcile/recovery latency histogram.
 */
const RECONCILE_LATENCY_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 15, 45, 120] as const

/**
 * Pass-duration buckets. Shared admission histograms top at 120s; GKE watch
 * recycle and the #462 duration criterion need an explicit 300s cut plus tails.
 */
export const NETWORKPOLICY_PASS_DURATION_BUCKETS = [
  1, 5, 15, 60, 120, 300, 600, 1200, 1800, 3600,
] as const

/** Idempotent Histogram helper mirroring counter()/gauge(). */
function histogram(options: {
  name: string
  help: string
  labelNames?: readonly string[]
  buckets?: readonly number[]
}): Histogram<string> {
  const existing = registry.getSingleMetric(options.name)
  if (existing) return existing as Histogram<string>
  return new Histogram({
    name: options.name,
    help: options.help,
    labelNames: [...(options.labelNames ?? [])],
    buckets: [...(options.buckets ?? RECONCILE_LATENCY_BUCKETS)],
    registers: [registry],
  })
}

export const mcpServersTotal = gauge({
  name: 'clerum_hcc_mcpservers_total',
  help: 'Total number of McpServer CRDs tracked by HCC',
  labelNames: ['status'] as const,
})

export const networkPoliciesTotal = gauge({
  name: 'clerum_hcc_networkpolicies_total',
  help: 'Total number of NetworkPolicies managed by HCC',
  labelNames: ['layer'] as const,
})

export const initialConvergenceRetriesTotal = counter({
  name: 'clerum_hcc_initial_convergence_retries_total',
  help:
    'Background convergence retries scheduled after a failed fleet pass or, for the McpServer ' +
    'lane, after a reconcile outside a fleet pass left an incomplete obligation.',
  labelNames: ['lane'] as const,
})

export const initialConvergenceLastSuccessTimestampSeconds = gauge({
  name: 'clerum_hcc_initial_convergence_last_success_timestamp_seconds',
  help: 'Unix timestamp of the last successful initial background convergence pass.',
  labelNames: ['lane'] as const,
})

export const initialConvergenceSwallowedTotal = counter({
  name: 'clerum_hcc_initial_convergence_swallowed_total',
  help: 'Initial background convergence requests that returned without certifying.',
  labelNames: ['lane', 'sink'] as const,
})
// The sink this release introduced is exposed at 0 so its first pass is visible to increase().
initialConvergenceSwallowedTotal.inc({ lane: 'NetworkPolicy', sink: 'inventory-changed' }, 0)

export const initialConvergenceEffectsDroppedTotal = counter({
  name: 'clerum_hcc_initial_convergence_effects_dropped_total',
  help: 'Positive NetworkPolicy effects dropped because the pass inventory lease was retired.',
  labelNames: ['lane', 'kind'] as const,
})

export const initialConvergencePassResultsTotal = counter({
  name: 'clerum_hcc_initial_convergence_pass_results_total',
  help: 'Named outcomes of initial background convergence passes.',
  labelNames: ['lane', 'result'] as const,
})

export const initialConvergencePassDurationSeconds = histogram({
  name: 'clerum_hcc_initial_convergence_pass_duration_seconds',
  help: 'Seconds spent in an initial background convergence pass, labeled by named result.',
  labelNames: ['lane', 'result'] as const,
  buckets: NETWORKPOLICY_PASS_DURATION_BUCKETS,
})

/**
 * Ordered stages of one full NetworkPolicy reconciliation. The owner records
 * the current stage so a pass that overruns its bound can say where it stopped.
 */
export const NETWORKPOLICY_PASS_PHASES = [
  'ensure-defaults',
  'inventory-list',
  'context-orphan-cleanup',
  'context-revocation',
  'server-orphan-cleanup',
  'server-revocation',
  'additive',
] as const
export type NetworkPolicyPassPhase = (typeof NETWORKPOLICY_PASS_PHASES)[number]
// 'starting' is the stage before the first phase is recorded.
export const NETWORKPOLICY_PASS_OVERRUN_PHASES = ['starting', ...NETWORKPOLICY_PASS_PHASES] as const
export type NetworkPolicyPassOverrunPhase = (typeof NETWORKPOLICY_PASS_OVERRUN_PHASES)[number]
export const NETWORKPOLICY_PASS_OVERRUN_SEVERITIES = ['warn', 'fatal'] as const
export type NetworkPolicyPassOverrunSeverity =
  (typeof NETWORKPOLICY_PASS_OVERRUN_SEVERITIES)[number]

const networkPolicyPassOverrunsTotal = counter({
  name: 'clerum_hcc_networkpolicy_pass_overruns_total',
  help: 'NetworkPolicy passes still running at an overrun mark (warn) or at the hard limit (fatal), by the stage they were in.',
  labelNames: ['severity', 'phase'] as const,
})
// Every label set exists at 0 from start, so the first overrun is visible to
// increase() and an alert on it.
for (const severity of NETWORKPOLICY_PASS_OVERRUN_SEVERITIES) {
  for (const phase of NETWORKPOLICY_PASS_OVERRUN_PHASES) {
    networkPolicyPassOverrunsTotal.inc({ severity, phase }, 0)
  }
}

/** Counts one overrun mark; the counter is reachable only through this typed helper. */
export function countNetworkPolicyPassOverrun(
  severity: NetworkPolicyPassOverrunSeverity,
  phase: NetworkPolicyPassOverrunPhase
): void {
  networkPolicyPassOverrunsTotal.inc({ severity, phase })
}

export const networkPolicySafetyPassDurationSeconds = histogram({
  name: 'clerum_hcc_networkpolicy_safety_pass_duration_seconds',
  help: 'Seconds until an authoritative NetworkPolicy safety pass has revoked stale allows.',
  labelNames: ['outcome'] as const,
  buckets: NETWORKPOLICY_PASS_DURATION_BUCKETS,
})

export const networkPolicySafetyPassPoliciesTotal = counter({
  name: 'clerum_hcc_networkpolicy_safety_pass_policies_total',
  help: 'NetworkPolicies listed and revoked by authoritative HCC safety passes.',
  labelNames: ['operation'] as const,
})

export const netPolOrphansDeletedTotal = counter({
  name: 'clerum_hcc_netpol_orphans_deleted_total',
  help: 'Orphan NetworkPolicies deleted by an HCC fullReconcile sweep.',
  labelNames: ['lane'] as const,
})

export const netPolOrphanSweepCappedTotal = counter({
  name: 'clerum_hcc_netpol_orphan_sweep_capped_total',
  help: 'NetworkPolicy orphan sweeps that refused deletes because the candidate count exceeded the absolute or percent cap. The pass still certifies.',
  labelNames: ['reason'] as const,
})

export const netPolResyncTicksSkippedTotal = counter({
  name: 'clerum_hcc_netpol_resync_ticks_skipped_total',
  help: 'Periodic NetworkPolicy resync ticks skipped because a full pass (`pass-in-flight`) or a defaults-only tick (`defaults-only-in-flight`) was already in flight.',
  labelNames: ['reason'] as const,
})

export const contextMetadataOnlyEventsTotal = counter({
  name: 'clerum_hcc_context_metadata_only_events_total',
  help: 'Context MODIFIED watch events that did not move the desired revision, so Host and SharedFileSystem fan-out were skipped (#460 Loop A label churn absorbed by HCC). A rising rate here is the storm returning; it is deliberately a counter and not a log line, because the event fires on exactly the churn that made the logs unreadable (#492).',
})

export const netPolDefaultsOnlyTicksTotal = counter({
  name: 'clerum_hcc_netpol_defaults_only_ticks_total',
  help: 'NetworkPolicy defaults-only ticks by named result (success/error).',
  labelNames: ['result'] as const,
})

export const netPolDefaultsOnlyTickDurationSeconds = histogram({
  name: 'clerum_hcc_netpol_defaults_only_tick_duration_seconds',
  help: 'Seconds spent in a NetworkPolicy defaults-only tick, labeled by named result.',
  labelNames: ['result'] as const,
  buckets: NETWORKPOLICY_PASS_DURATION_BUCKETS,
})

export const contextReconciliationsTotal = counter({
  name: 'clerum_hcc_context_reconciliations_total',
  help: 'Total Context CRD reconciliations',
  labelNames: ['result'] as const,
})

export const bindingReconciliationsTotal = counter({
  name: 'clerum_hcc_binding_reconciliations_total',
  help: 'Total binding policy reconciliations',
  labelNames: ['result'] as const,
})

export const SECRET_INFORMER_EVENT_TYPES = ['ADDED', 'MODIFIED', 'DELETED'] as const

export const secretInformerEventsTotal = counter({
  name: 'clerum_hcc_secret_informer_events_total',
  help: 'Secret informer events delivered to the consumer, by informer namespace and event type',
  labelNames: ['namespace', 'type'] as const,
})

export const secretInformerReconnectsTotal = counter({
  name: 'clerum_hcc_secret_informer_reconnects_total',
  help: 'Secret informer reconnection attempts, by informer namespace',
  labelNames: ['namespace'] as const,
})

export const secretInformerRunning = gauge({
  name: 'clerum_hcc_secret_informer_running',
  help:
    '1 when the SecretInformer watch of the namespace is currently established, 0 when stopped, ' +
    'reconnecting or waiting for a complete Secret list',
  labelNames: ['namespace'] as const,
})

export const SECRET_INFORMER_LIST_OUTCOMES = ['initial', 'relist', 'failed'] as const
export type SecretInformerListOutcome = (typeof SECRET_INFORMER_LIST_OUTCOMES)[number]

const secretInformerListsTotal = counter({
  name: 'clerum_hcc_secret_informer_lists_total',
  help:
    'Paginated Secret lists of a resume-mode SecretInformer, by namespace and outcome ' +
    '(initial, relist after a resume became impossible, failed)',
  labelNames: ['namespace', 'outcome'] as const,
})

const secretInformerResumesTotal = counter({
  name: 'clerum_hcc_secret_informer_resumes_total',
  help: 'Secret watches of a resume-mode SecretInformer reopened from the last resourceVersion seen',
  labelNames: ['namespace'] as const,
})

/**
 * Exposes the reconnect and event counters of one SecretInformer at 0, and its
 * running gauge at 0, in every mode, so the first reconnect or event of its
 * namespace is visible to increase() and a watch that never starts still
 * reads 0. The namespaces are known only where the informer is built, so its
 * constructor calls this.
 */
export function exposeSecretInformerSeries(namespace: string): void {
  secretInformerReconnectsTotal.inc({ namespace }, 0)
  for (const type of SECRET_INFORMER_EVENT_TYPES) {
    secretInformerEventsTotal.inc({ namespace, type }, 0)
  }
  secretInformerRunning.set({ namespace }, 0)
}

/**
 * Exposes the list and resume series of one resume-mode SecretInformer at 0.
 * The namespaces are known only where the informer is built, so its
 * constructor calls this; a replay-mode informer never emits these series.
 */
export function exposeSecretInformerResumeSeries(namespace: string): void {
  for (const outcome of SECRET_INFORMER_LIST_OUTCOMES) {
    secretInformerListsTotal.inc({ namespace, outcome }, 0)
  }
  secretInformerResumesTotal.inc({ namespace }, 0)
}

/** Counts one Secret list of a resume-mode informer; reachable only through this typed helper. */
export function countSecretInformerList(
  namespace: string,
  outcome: SecretInformerListOutcome
): void {
  secretInformerListsTotal.inc({ namespace, outcome })
}

/** Counts one resumed Secret watch; reachable only through this helper. */
export function countSecretInformerResume(namespace: string): void {
  secretInformerResumesTotal.inc({ namespace })
}

export const deploymentInformerRunning = gauge({
  name: 'clerum_hcc_deployment_informer_running',
  help:
    '1 when the watch of HCC-managed Deployments in the namespace is currently established, ' +
    '0 when stopped, reconnecting or waiting for a list',
  labelNames: ['namespace'] as const,
})

export const SECRET_ACCESS_PROBE_OUTCOMES = ['allowed', 'denied', 'failed', 'no-target'] as const
export type SecretAccessProbeOutcome = (typeof SECRET_ACCESS_PROBE_OUTCOMES)[number]

const secretAccessProbesTotal = counter({
  name: 'clerum_hcc_secret_access_probes_total',
  help:
    'Secret access probes run while an McpServer is denied, by outcome ' +
    '(allowed, denied, failed, no-target)',
  labelNames: ['outcome'] as const,
})
// Every label set exists at 0 from start (see the overrun counter above).
for (const outcome of SECRET_ACCESS_PROBE_OUTCOMES) {
  secretAccessProbesTotal.inc({ outcome }, 0)
}

/** Counts one Secret access probe; the counter is reachable only through this typed helper. */
export function countSecretAccessProbe(outcome: SecretAccessProbeOutcome): void {
  secretAccessProbesTotal.inc({ outcome })
}

export const MCPSERVER_ROLLOUT_REREAD_OUTCOMES = [
  'unchanged',
  'moved',
  'deleted',
  'failed',
] as const
export type McpServerRolloutRereadOutcome = (typeof MCPSERVER_ROLLOUT_REREAD_OUTCOMES)[number]

const mcpserverRolloutRereadsTotal = counter({
  name: 'clerum_hcc_mcpserver_rollout_rereads_total',
  help:
    'Periodic Deployment reads of McpServers at a terminal RolloutIncomplete, by outcome ' +
    '(unchanged, moved, deleted, failed)',
  labelNames: ['outcome'] as const,
})
// Every label set exists at 0 from start (see the overrun counter above).
for (const outcome of MCPSERVER_ROLLOUT_REREAD_OUTCOMES) {
  mcpserverRolloutRereadsTotal.inc({ outcome }, 0)
}

/** Counts one terminal-rollout re-read; the counter is reachable only through this typed helper. */
export function countMcpServerRolloutReread(outcome: McpServerRolloutRereadOutcome): void {
  mcpserverRolloutRereadsTotal.inc({ outcome })
}

export const mcpserverMissingSecret = gauge({
  name: 'clerum_hcc_mcpserver_missing_secret',
  help: '1 when an McpServer references a non-existent Secret',
  labelNames: ['namespace', 'name', 'secret_name'] as const,
})

export const channelReaderCredentialsUnavailable = gauge({
  name: 'clerum_hcc_channel_reader_credentials_unavailable',
  help: "Number of a Host's CommunicationChannels whose credentials Secret the channel reader cannot use",
  labelNames: ['host'] as const,
})

/**
 * The reconcile steps whose failed Kubernetes call can decide the published
 * readiness verdict, and what happened to the verdict.
 */
export const MCPSERVER_VERDICT_CALL_SITES = [
  'secret_read',
  'resource_sync',
  'pre_deploy_handshake',
  'rollout_read',
] as const
export type VerdictCallSite = (typeof MCPSERVER_VERDICT_CALL_SITES)[number]
export const MCPSERVER_VERDICT_CALL_OUTCOMES = ['verdict_kept', 'not_ready_published'] as const
export type VerdictCallOutcome = (typeof MCPSERVER_VERDICT_CALL_OUTCOMES)[number]

const mcpserverReconcileCallFailuresTotal = counter({
  name: 'clerum_hcc_mcpserver_reconcile_call_failures_total',
  help:
    'Failed Kubernetes calls in an McpServer reconcile that decide its published readiness, ' +
    'by step (site) and by whether the authoritative verdict was kept or not-ready was published.',
  labelNames: ['site', 'outcome'] as const,
})
// Every label set exists at 0 from start (see the overrun counter above).
for (const site of MCPSERVER_VERDICT_CALL_SITES) {
  for (const outcome of MCPSERVER_VERDICT_CALL_OUTCOMES) {
    mcpserverReconcileCallFailuresTotal.inc({ site, outcome }, 0)
  }
}

/**
 * Counts one failed verdict-deciding call. The counter is reachable only through
 * this typed helper, so every label set it can emit is one the init above exposes.
 */
export function countMcpServerVerdictCallFailure(
  site: VerdictCallSite,
  outcome: VerdictCallOutcome
): void {
  mcpserverReconcileCallFailuresTotal.inc({ site, outcome })
}

export const infrastructureTelemetryEnqueuedTotal = counter({
  name: 'clerum_hcc_infrastructure_telemetry_enqueued_total',
  help: 'Infrastructure telemetry projections accepted by the bounded HCC reporter.',
  labelNames: ['telemetry_type'] as const,
})

export const infrastructureTelemetryDroppedTotal = counter({
  name: 'clerum_hcc_infrastructure_telemetry_dropped_total',
  help: 'Infrastructure telemetry projections dropped by the bounded HCC reporter.',
  labelNames: ['telemetry_type', 'reason'] as const,
})

export const infrastructureTelemetryFlushesTotal = counter({
  name: 'clerum_hcc_infrastructure_telemetry_flushes_total',
  help: 'Completed HCC infrastructure telemetry flush attempts.',
  labelNames: ['result'] as const,
})

export const infrastructureTelemetryRetriesTotal = counter({
  name: 'clerum_hcc_infrastructure_telemetry_retries_total',
  help: 'Infrastructure telemetry retries scheduled after a failed flush.',
  labelNames: ['telemetry_type'] as const,
})

export const infrastructureTelemetryGapsTotal = counter({
  name: 'clerum_hcc_infrastructure_telemetry_gaps_total',
  help: 'Infrastructure telemetry evidence gaps that block complete trace or cost coverage.',
  labelNames: ['telemetry_type', 'reason'] as const,
})

export const administrativeOutcomeReporterTotal = counter({
  name: 'clerum_hcc_administrative_outcome_reporter_total',
  help: 'Administrative outcome reporter results: enqueued, deduplicated, accepted, conflict, rejected, or a drop reason.',
  labelNames: ['result'] as const,
})

// Low-cardinality Host-scoped MCP API decisions. Resource names, JWT IDs,
// Contexts, and Secret selectors must never become metric labels.
export const mcpHostApiRequestsTotal = counter({
  name: 'clerum_hcc_mcp_host_api_requests_total',
  help: 'Host-scoped MCP API requests by route class, outcome, and bounded reason.',
  labelNames: ['action', 'outcome', 'reason'] as const,
})

// ── Host reconciliation scheduler telemetry (issue #791 follow-up) ──
// Low-cardinality labels only — never host names, users, teams, or session IDs.

export const hostReconcileQueueWaitSeconds = histogram({
  name: 'clerum_hcc_host_reconcile_queue_wait_seconds',
  help: 'Seconds a Host reconcile waited between dispatch and its per-Host chain admitting it.',
  labelNames: ['lane', 'outcome'] as const,
})

export const hostReconcileDurationSeconds = histogram({
  name: 'clerum_hcc_host_reconcile_duration_seconds',
  help: 'Seconds a Host reconcile body executed after admission to its per-Host chain.',
  labelNames: ['source', 'outcome'] as const,
})

export const hostReconcileInFlight = gauge({
  name: 'clerum_hcc_host_reconcile_in_flight',
  help: 'Host reconciles currently executing, by lane (urgent/retry/fleet).',
  labelNames: ['lane'] as const,
})

export const hostWatchRecoverySeconds = histogram({
  name: 'clerum_hcc_host_watch_recovery_seconds',
  help: 'Seconds for Host watch LIST-to-WATCH recovery phases (list/watch/total).',
  labelNames: ['phase', 'outcome'] as const,
})

export const hostFleetRequestsTotal = counter({
  name: 'clerum_hcc_host_fleet_requests_total',
  help: 'Host fleet reconcile requests by coalescing result (started/coalesced/trailing/failed).',
  labelNames: ['result'] as const,
})

// Closed `error` names; never a Host name.
export const hostFleetBenignSupersessionsTotal = counter({
  name: 'clerum_hcc_host_fleet_benign_supersessions_total',
  help: 'Host fleet workers withdrawn because a name-equivalent benign supersession retired the pass.',
  labelNames: ['error'] as const,
})

// Closed `decision` set: applied | retry.
export const hostFleetLifecycleCatchTotal = counter({
  name: 'clerum_hcc_host_fleet_lifecycle_catch_total',
  help: 'Host fleet catch-path decisions while a CommunicationChannel lifecycle generation is in flight (applied when hostFailures is empty, retry otherwise).',
  labelNames: ['decision'] as const,
})

// Outcomes partition completed creates; sum created, conflict, and error for
// completed attempts. The bounded kind inventory includes the read-first Secret.
export const CREATE_KINDS = [
  'NetworkPolicy',
  'Service',
  'Deployment',
  'ConfigMap',
  'PersistentVolumeClaim',
  'ServiceAccount',
  'Role',
  'RoleBinding',
  'PodDisruptionBudget',
  'Secret',
] as const
export type CreateKind = (typeof CREATE_KINDS)[number]
export const createsTotal = counter({
  name: 'clerum_hcc_creates_total',
  help: 'Kubernetes create outcomes by kind: created (resolved), conflict (409), error, or skipped after successful presence-based suppression; errors and cancellations are not skipped.',
  labelNames: ['kind', 'outcome'] as const,
})
for (const kind of CREATE_KINDS) {
  for (const outcome of ['created', 'conflict', 'error', 'skipped']) {
    createsTotal.inc({ kind, outcome }, 0)
  }
}

// Actual GETs in the documented create/converge paths, including retry reads.
// LIST results and reused caller snapshots do not represent new requests.
export const existenceReadsTotal = counter({
  name: 'clerum_hcc_existence_reads_total',
  help: 'Kubernetes existence GET outcomes in instrumented create/converge paths: found, absent (404), or error, by kind.',
  labelNames: ['kind', 'outcome'] as const,
})
for (const kind of CREATE_KINDS) {
  for (const outcome of ['found', 'absent', 'error']) {
    existenceReadsTotal.inc({ kind, outcome }, 0)
  }
}

// #493: successful replace() only, inside replaceWithConflictRetry. Kind is
// next.kind ?? 'unknown'. Host Role PUTs go through the helper and are
// counted; replace() calls made outside the helper are not.
export const writesTotal = counter({
  name: 'clerum_hcc_writes_total',
  help: 'Successful Kubernetes replace() calls issued through replaceWithConflictRetry, by object kind.',
  labelNames: ['kind'] as const,
})

// Twin of writesTotal. Incremented when isUpToDate returns true, before the
// helper returns without replace(). Label set is {kind} only — policy_type
// belongs to #526.
export const writeSkipsTotal = counter({
  name: 'clerum_hcc_write_skips_total',
  help: 'No-op Kubernetes replaces skipped by replaceWithConflictRetry because the merged object was already up to date, by object kind.',
  labelNames: ['kind'] as const,
})

export const hostCleanupDeferredTotal = counter({
  name: 'clerum_hcc_host_cleanup_deferred_total',
  help: 'Orphan Host cleanup deferrals by bounded reason.',
  labelNames: ['reason'] as const,
})

// #827 (Addendum 4 item 5): bounded, low-cardinality Host deletion cleanup
// counter. `outcome` is a small fixed set — never a Host name — so cardinality
// stays flat regardless of fleet size.
//   queued     — a disappeared Host was enqueued for authoritative delete cleanup
//   confirmed  — the fresh authoritative snapshot confirmed the Host is gone
//   completed  — the delete cleanup finished (bundle removed / already absent)
//   retried    — a delete cleanup failed and is left to the safety-net sweep
//   superseded — a stale delete was suppressed because a same-name Host was recreated
export const hostDeleteCleanupTotal = counter({
  name: 'clerum_hcc_host_delete_cleanup_total',
  help: 'Host deletion cleanup by outcome (queued/confirmed/completed/retried/superseded).',
  labelNames: ['outcome'] as const,
})

// External-egress DNS retry saturation (#205 audit R3-M4 / R2-L1). A binding
// whose DNS never resolves is retried forever at the capped (maximum) backoff;
// without this signal the still-denied binding converges nowhere yet stays
// invisible. Tracks the COUNT of servers pinned at the cap — never a per-server
// label — so cardinality stays flat regardless of fleet size.
export const externalEgressRetriesAtCap = gauge({
  name: 'clerum_hcc_external_egress_retries_at_cap',
  help: 'McpServers whose external-egress DNS retry is pinned at the capped (maximum) backoff, i.e. repeatedly failing to converge.',
})
