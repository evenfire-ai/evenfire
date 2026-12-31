/**
 * Workload Recipes Controller (WRC) configuration.
 * Follows the same env-config pattern as host-context-controller/src/config.ts
 */
import { STATUS_OUTPUT_MAX_CHARS, registryHostFromUrl } from '@clerum/workflow-runtime-core'

export interface DbConfig {
  connectionString?: string
  host: string
  port: number
  user: string
  password: string
  database: string
  ssl: boolean
  poolMax: number
  instanceId: string
  leaderPollMs: number
  runPollMs: number
}

export type NetworkPolicyEnforcementMode = 'warn' | 'required'

export interface OperatorConfig {
  devMode: boolean
  port: number
  /**
   * Namespace for McpServer transport children that WRC renders for recipe
   * workloads with `transport`. This is not the WorkflowRecipe CRD namespace.
   */
  namespace: string
  /** WorkflowRecipe CRDs, coordinator pods, and recipe mcp-host pods live here. */
  sandboxNamespace: string
  /**
   * Namespace where sandbox UI workloads (referenced by `spec.ui.workloadRef`)
   * are deployed. Isolated from sandbox-recipes so NetworkPolicy enforcement
   * can scope rpc-proxy ingress to UI pods only.
   */
  sandboxUiNamespace: string
  hostNamespace: string
  /**
   * Base URL of the evenfire registry. Deliberately the SAME variable control-api reads
   * (`CLERUM_REGISTRY_URL`), because both services must agree on which images are ours:
   * control-api provisions the platform pull credential for those images, WRC attaches it.
   * A divergence here means recipe pods silently get no credential while MCP servers do.
   * Empty (the default) disables platform pull-secret injection entirely.
   */
  registryUrl: string
  selfName: string
  internalControlJwtWrcHmacSecret: string
  enableCustomCoordinatorImage: boolean
  enableSnippetRuntime: boolean
  /**
   * Master switch for the Plugin Workload SDK (promptBridge +
   * clientNotifications). When false the reconciler still accepts and
   * validates spec.pluginWorkloadSdk, but annotates the recipe status with
   * condition PluginWorkloadSdkCapability=False (feature flag off) and no
   * runtime capability is activated.
   */
  pluginWorkloadSdkEnabled: boolean
  grokSubscriptionEnabled: boolean
  /**
   * profile-ui origin forwarded to workflow pods for EvenDrive web links, and
   * whether a loopback origin may be used. WRC only forwards both values and
   * validates neither: checking the origin, and refusing a loopback one
   * without the flag, is left to the consumer in the pod.
   */
  profileUiBaseUrl: string | undefined
  allowLoopbackProfileUi: boolean
  maxWorkflowSteps: number
  workflowMaxWorkloadsPerRecipe: number
  workflowUiEgressInternalMaxItems: number
  allowedCoordinatorImagePrefixes: string[]
  requireCoordinatorImageDigest: boolean
  enableDeterministicMode: boolean
  /** Best-effort governed tracing to control-api. Default ON to preserve behavior. */
  governedTracingEnabled: boolean
  /** Image reference WRC injects into per-recipe webhook-gateway Deployments. */
  webhookGatewayImage: string
  /** Namespace label of webhook-proxy (used in per-recipe NetworkPolicies). */
  webhookIngressNamespace: string
  /** Namespace label of the Prometheus scraper (used in per-recipe NetworkPolicies). */
  monitoringNamespace: string
  /**
   * Namespace where control-api runs. Used in the per-recipe egress
   * NetworkPolicy that lets background-OAuth workloads reach the broker route.
   */
  controlPlaneNamespace: string
  workflowDefaultRunDurationSeconds: number
  workflowMaxRunDurationSeconds: number
  workflowStepOutputPreviewMaxChars: number
  runtimeTokenTtlSeconds: number
  runtimeTokenRefreshBeforeSeconds: number
  runtimeEgressDnsOverlapSeconds: number
  // issue #299: external egress sliding-window accumulator (fqdnResolver +
  // externalEgressAccumulator). `overlap` is the grace kept after the DNS TTL;
  // `refreshInterval` is the periodic requeue backstop; `refreshFloor` clamps
  // the TTL-aware advance so a TTL=0/1 cannot hot-loop; `maxEntries` is the
  // per-policy alarm cap across ALL declared FQDNs of the recipe (evict, never
  // reject) — HCC's identical knob is per-FQDN since HCC writes one policy per
  // binding (R1-L2). Invariant enforced at startup: floor <= interval <=
  // overlap/2 (the renewal-write window is only overlap/2 wide, R1-M6).
  externalEgressOverlapSeconds: number
  externalEgressRefreshIntervalSeconds: number
  externalEgressRefreshFloorSeconds: number
  externalEgressMaxEntries: number
  networkPolicyEnforcementMode: NetworkPolicyEnforcementMode
  networkPolicyEnforcementConfirmed: boolean
  workflowMaxSteps: number
  workflowStepDependsOnMaxItems: number
  workflowStepAllowedToolsMaxItems: number
  workflowStepMcpServersMaxItems: number
  workflowStatefulSetMaxReplicas: number
  workflowStatefulSetMaxVolumeClaimTemplates: number
  workflowStatefulSetMaxPvcPreflightChecks: number
  // Optional only for unit tests that exercise pure reconciler logic without
  // a live Postgres pool. Production and E2E use the DB-backed run pipeline.
  db?: DbConfig
  /** Refuse to serve when the database login has owner rights; otherwise only warn. */
  requireRestrictedDbRole: boolean
}

export const DEFAULT_MAX_WORKFLOW_STEPS = 100
export const DEFAULT_MAX_WORKLOADS_PER_RECIPE = 25
export const DEFAULT_UI_EGRESS_INTERNAL_MAX_ITEMS = 25
export const DEFAULT_STATEFULSET_MAX_REPLICAS = 20
export const DEFAULT_STATEFULSET_MAX_VOLUME_CLAIM_TEMPLATES = 4
export const DEFAULT_WORKFLOW_DEFAULT_RUN_DURATION_SECONDS = 60 * 60
export const DEFAULT_WORKFLOW_MAX_RUN_DURATION_SECONDS = 24 * 60 * 60
export const DEFAULT_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS = 32 * 1024
export const MIN_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS = 1024
/** The coordinator cuts step output to this length before reporting it. */
export const MAX_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS = STATUS_OUTPUT_MAX_CHARS
export const DEFAULT_RUNTIME_TOKEN_TTL_SECONDS = 15 * 60
export const DEFAULT_RUNTIME_TOKEN_REFRESH_BEFORE_SECONDS = 5 * 60
export const DEFAULT_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS = 5 * 60
export const MIN_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS = 30
export const MAX_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS = 60 * 60

// issue #299: external egress accumulator knobs.
export const DEFAULT_EXTERNAL_EGRESS_OVERLAP_SECONDS = 60 * 60
export const MIN_EXTERNAL_EGRESS_OVERLAP_SECONDS = 30
export const MAX_EXTERNAL_EGRESS_OVERLAP_SECONDS = 60 * 60
export const DEFAULT_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS = 60
export const MIN_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS = 1
export const MAX_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS = 60 * 60
export const DEFAULT_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS = 5
export const MIN_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS = 1
export const MAX_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS = 60 * 60
export const DEFAULT_EXTERNAL_EGRESS_MAX_ENTRIES = 256
export const MIN_EXTERNAL_EGRESS_MAX_ENTRIES = 8
// Audit L2 + R1-M1: this is a coarse COUNT alarm cap (default 256). The real
// bound on annotation size — STATE **and** TARGETS together under Kubernetes'
// 256KB total-annotation limit — is enforced by the core's byte-aware eviction
// (MAX_ANNOTATION_BYTES in network-policy-core), which trims long-FQDN sets well
// before 1300. Kept equal to HCC's ceiling so the two controllers can't drift.
export const MAX_EXTERNAL_EGRESS_MAX_ENTRIES = 1300

function getEnvBool(key: string, defaultValue: boolean): boolean {
  const value = process.env[key]
  if (!value) return defaultValue
  return value.toLowerCase() === 'true' || value === '1'
}

/** For a security setting: a typo stops the start instead of meaning false. */
function getEnvStrictBool(key: string): boolean {
  const value = process.env[key]
  if (value === undefined || value === '' || value === 'false') return false
  if (value === 'true') return true
  throw new Error(`${key} must be 'true' or 'false' (got '${value}')`)
}

function getEnvInt(key: string, defaultValue: number): number {
  const value = process.env[key]
  if (!value) return defaultValue
  const parsed = parseInt(value, 10)
  if (isNaN(parsed) || parsed < 0) {
    throw new Error(`Invalid value for ${key}: "${value}" (must be a positive integer)`)
  }
  return parsed
}

function getEnvBoundedInt(key: string, defaultValue: number, maxValue: number): number {
  const value = process.env[key]
  if (!value) return defaultValue
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxValue) {
    throw new Error(
      `Invalid value for ${key}: "${value}" (must be an integer between 1 and ${maxValue})`
    )
  }
  return parsed
}

function getEnvBoundedIntRange(
  key: string,
  defaultValue: number,
  minValue: number,
  maxValue: number
): number {
  const value = process.env[key]
  if (!value) return defaultValue
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minValue || parsed > maxValue) {
    throw new Error(
      `Invalid value for ${key}: "${value}" (must be an integer between ${minValue} and ${maxValue})`
    )
  }
  return parsed
}

function getEnv(key: string, defaultValue: string): string {
  return process.env[key] ?? defaultValue
}

function getEnvList(key: string): string[] {
  const value = process.env[key]
  if (!value) return []
  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
}

function getNetworkPolicyEnforcementMode(): NetworkPolicyEnforcementMode {
  const value = (process.env.CLERUM_NETWORK_POLICY_ENFORCEMENT_MODE ?? 'required').toLowerCase()
  if (value === 'warn' || value === 'required') return value
  throw new Error(
    `Invalid value for CLERUM_NETWORK_POLICY_ENFORCEMENT_MODE: "${value}" (must be "warn" or "required")`
  )
}

/**
 * Startup warning for a `CLERUM_REGISTRY_URL` the platform-registry predicate cannot use.
 *
 * `isPlatformRegistryImage(image, registryUrl)` derives a host from this URL and returns
 * false for EVERY image when it cannot — so an unset or unparseable value silently turns
 * off platform image-pull credential injection altogether. control-api still mints and
 * writes the pull Secret and reports success; WRC just never references it, and recipe
 * pods sit in ImagePullBackOff with no failing request to attribute it to. Unset is a
 * legitimate configuration (no platform registry), so this warns rather than throwing —
 * but it must not be silent. Risk R3 in
 * docs/architecture/registry-pull-secret-recipe-workloads.md.
 *
 * Returns null when the URL yields a host, otherwise the message to log.
 */
export function registryUrlStartupWarning(registryUrl: string): string | null {
  if (registryHostFromUrl(registryUrl)) return null
  const cause = registryUrl?.trim()
    ? `CLERUM_REGISTRY_URL="${registryUrl.trim()}" has no parseable host (it needs a scheme, e.g. https://)`
    : 'CLERUM_REGISTRY_URL is not set'
  return (
    `[Clerum] WARN: ${cause} — platform registry image-pull credential injection is DISABLED. ` +
    'Recipe workloads whose images come from the platform registry will fail with ImagePullBackOff ' +
    '("unauthorized: authentication required") even though control-api provisioned the credential. ' +
    'Project control-api-config.CLERUM_REGISTRY_URL into this Deployment — see ' +
    'deploy/base/control-plane/workflow-recipes.yaml.'
  )
}

export function loadConfig(): OperatorConfig {
  const workflowMaxSteps = getEnvBoundedInt(
    'WRC_MAX_WORKFLOW_STEPS',
    getEnvBoundedInt(
      'CLERUM_WORKFLOW_MAX_STEPS',
      DEFAULT_MAX_WORKFLOW_STEPS,
      DEFAULT_MAX_WORKFLOW_STEPS
    ),
    DEFAULT_MAX_WORKFLOW_STEPS
  )
  const workflowMaxWorkloadsPerRecipe = getEnvBoundedInt(
    'CLERUM_WORKFLOW_MAX_WORKLOADS_PER_RECIPE',
    DEFAULT_MAX_WORKLOADS_PER_RECIPE,
    DEFAULT_MAX_WORKLOADS_PER_RECIPE
  )
  const workflowUiEgressInternalMaxItems = getEnvBoundedInt(
    'CLERUM_WORKFLOW_UI_EGRESS_INTERNAL_MAX_ITEMS',
    DEFAULT_UI_EGRESS_INTERNAL_MAX_ITEMS,
    DEFAULT_UI_EGRESS_INTERNAL_MAX_ITEMS
  )
  const workflowStatefulSetMaxReplicas = getEnvBoundedInt(
    'CLERUM_WORKFLOW_STATEFULSET_MAX_REPLICAS',
    DEFAULT_STATEFULSET_MAX_REPLICAS,
    DEFAULT_STATEFULSET_MAX_REPLICAS
  )
  const workflowStatefulSetMaxVolumeClaimTemplates = getEnvBoundedInt(
    'CLERUM_WORKFLOW_STATEFULSET_MAX_VOLUME_CLAIM_TEMPLATES',
    DEFAULT_STATEFULSET_MAX_VOLUME_CLAIM_TEMPLATES,
    DEFAULT_STATEFULSET_MAX_VOLUME_CLAIM_TEMPLATES
  )
  const workflowStatefulSetMaxPvcPreflightChecks =
    workflowStatefulSetMaxReplicas * workflowStatefulSetMaxVolumeClaimTemplates

  const workflowMaxRunDurationSeconds = getEnvBoundedInt(
    'WRC_WORKFLOW_MAX_RUN_DURATION_SECONDS',
    DEFAULT_WORKFLOW_MAX_RUN_DURATION_SECONDS,
    DEFAULT_WORKFLOW_MAX_RUN_DURATION_SECONDS
  )
  const workflowDefaultRunDurationSeconds = getEnvBoundedInt(
    'WRC_WORKFLOW_DEFAULT_RUN_DURATION_SECONDS',
    Math.min(DEFAULT_WORKFLOW_DEFAULT_RUN_DURATION_SECONDS, workflowMaxRunDurationSeconds),
    workflowMaxRunDurationSeconds
  )
  const runtimeTokenTtlSeconds = getEnvBoundedInt(
    'WRC_RUNTIME_TOKEN_TTL_SECONDS',
    DEFAULT_RUNTIME_TOKEN_TTL_SECONDS,
    DEFAULT_WORKFLOW_MAX_RUN_DURATION_SECONDS
  )
  const runtimeTokenRefreshBeforeSeconds = getEnvBoundedInt(
    'WRC_RUNTIME_TOKEN_REFRESH_BEFORE_SECONDS',
    DEFAULT_RUNTIME_TOKEN_REFRESH_BEFORE_SECONDS,
    runtimeTokenTtlSeconds
  )
  if (runtimeTokenRefreshBeforeSeconds >= runtimeTokenTtlSeconds) {
    throw new Error(
      'Invalid runtime token configuration: WRC_RUNTIME_TOKEN_REFRESH_BEFORE_SECONDS must be less than WRC_RUNTIME_TOKEN_TTL_SECONDS'
    )
  }

  const workflowStepOutputPreviewMaxChars = getEnvBoundedIntRange(
    'WRC_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS',
    DEFAULT_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS,
    MIN_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS,
    MAX_WORKFLOW_STEP_OUTPUT_PREVIEW_MAX_CHARS
  )
  const runtimeEgressDnsOverlapSeconds = getEnvBoundedIntRange(
    'WRC_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS',
    DEFAULT_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS,
    MIN_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS,
    MAX_RUNTIME_EGRESS_DNS_OVERLAP_SECONDS
  )

  // issue #299: external egress sliding-window accumulator knobs.
  const externalEgressOverlapSeconds = getEnvBoundedIntRange(
    'WRC_EXTERNAL_EGRESS_OVERLAP_SECONDS',
    DEFAULT_EXTERNAL_EGRESS_OVERLAP_SECONDS,
    MIN_EXTERNAL_EGRESS_OVERLAP_SECONDS,
    MAX_EXTERNAL_EGRESS_OVERLAP_SECONDS
  )
  const externalEgressRefreshIntervalSeconds = getEnvBoundedIntRange(
    'WRC_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS',
    DEFAULT_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS,
    MIN_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS,
    MAX_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS
  )
  const externalEgressRefreshFloorSeconds = getEnvBoundedIntRange(
    'WRC_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS',
    DEFAULT_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS,
    MIN_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS,
    MAX_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS
  )
  const externalEgressMaxEntries = getEnvBoundedIntRange(
    'WRC_EXTERNAL_EGRESS_MAX_ENTRIES',
    DEFAULT_EXTERNAL_EGRESS_MAX_ENTRIES,
    MIN_EXTERNAL_EGRESS_MAX_ENTRIES,
    MAX_EXTERNAL_EGRESS_MAX_ENTRIES
  )
  // Startup invariant (plan §5 + audit L2): floor <= interval <= overlap/2. The
  // renewal-write window is only overlap/2 wide, so an interval above overlap/2
  // lets the persisted window lapse before it is refreshed (reopening the drift
  // window); a floor above the interval is incoherent. Fail loud rather than run
  // with an unsafe window.
  if (
    !(
      externalEgressRefreshFloorSeconds <= externalEgressRefreshIntervalSeconds &&
      externalEgressRefreshIntervalSeconds * 2 <= externalEgressOverlapSeconds
    )
  ) {
    throw new Error(
      'Invalid external egress accumulator configuration: require floor <= interval <= overlap/2 ' +
        `(got floor=${externalEgressRefreshFloorSeconds}s, interval=${externalEgressRefreshIntervalSeconds}s, ` +
        `overlap=${externalEgressOverlapSeconds}s). Set WRC_EXTERNAL_EGRESS_REFRESH_FLOOR_SECONDS, ` +
        'WRC_EXTERNAL_EGRESS_REFRESH_INTERVAL_SECONDS, and WRC_EXTERNAL_EGRESS_OVERLAP_SECONDS accordingly.'
    )
  }

  return {
    devMode: getEnvBool('CLERUM_DEV_MODE', false),
    port: getEnvInt('CLERUM_OPERATOR_PORT', 8082),
    namespace: getEnv('CLERUM_NAMESPACE', 'mcp-server'),
    sandboxNamespace: getEnv('CLERUM_SANDBOX_NAMESPACE', 'sandbox-recipes'),
    sandboxUiNamespace: getEnv('CLERUM_SANDBOX_UI_NAMESPACE', 'sandbox-ui'),
    hostNamespace: getEnv('CLERUM_HOST_NAMESPACE', 'mcp-host'),
    registryUrl: getEnv('CLERUM_REGISTRY_URL', ''),
    selfName: getEnv('CLERUM_OPERATOR_NAME', 'workflow-recipes'),
    internalControlJwtWrcHmacSecret: getEnv('INTERNAL_CONTROL_JWT_WRC_HMAC_SECRET', ''),
    enableCustomCoordinatorImage: getEnvBool('WRC_ENABLE_CUSTOM_COORDINATOR_IMAGE', false),
    enableSnippetRuntime: getEnvBool('WRC_ENABLE_SNIPPET_RUNTIME', false),
    pluginWorkloadSdkEnabled: getEnvBool('PLUGIN_WORKLOAD_SDK_ENABLED', false),
    grokSubscriptionEnabled: getEnvBool('WRC_GROK_SUBSCRIPTION_ENABLED', false),
    profileUiBaseUrl: process.env.WRC_PROFILE_UI_BASE_URL?.trim() || undefined,
    // Exactly "true", surrounding whitespace ignored: the flag lets loopback
    // links out of the cluster, so a looser spelling must not turn it on.
    allowLoopbackProfileUi: process.env.WRC_ALLOW_LOOPBACK_PROFILE_UI?.trim() === 'true',
    maxWorkflowSteps: workflowMaxSteps,
    workflowMaxWorkloadsPerRecipe,
    workflowUiEgressInternalMaxItems,
    workflowStatefulSetMaxReplicas,
    workflowStatefulSetMaxVolumeClaimTemplates,
    workflowStatefulSetMaxPvcPreflightChecks,
    allowedCoordinatorImagePrefixes: getEnvList('WRC_ALLOWED_COORDINATOR_IMAGE_PREFIXES'),
    requireCoordinatorImageDigest: getEnvBool('WRC_REQUIRE_COORDINATOR_IMAGE_DIGEST', true),
    enableDeterministicMode: getEnvBool('WRC_ENABLE_DETERMINISTIC', true),
    governedTracingEnabled: getEnvBool('GOVERNED_TRACING_ENABLED', true),
    webhookGatewayImage: getEnv('WRC_WEBHOOK_GATEWAY_IMAGE', 'clerum/webhook-gateway:latest'),
    webhookIngressNamespace: getEnv('WRC_WEBHOOK_INGRESS_NAMESPACE', 'webhook-ingress'),
    monitoringNamespace: getEnv('WRC_MONITORING_NAMESPACE', 'monitoring'),
    controlPlaneNamespace: getEnv('WRC_CONTROL_PLANE_NAMESPACE', 'control-plane'),
    workflowDefaultRunDurationSeconds,
    workflowMaxRunDurationSeconds,
    workflowStepOutputPreviewMaxChars,
    runtimeTokenTtlSeconds,
    runtimeTokenRefreshBeforeSeconds,
    runtimeEgressDnsOverlapSeconds,
    externalEgressOverlapSeconds,
    externalEgressRefreshIntervalSeconds,
    externalEgressRefreshFloorSeconds,
    externalEgressMaxEntries,
    networkPolicyEnforcementMode: getNetworkPolicyEnforcementMode(),
    networkPolicyEnforcementConfirmed: getEnvBool(
      'CLERUM_NETWORK_POLICY_ENFORCEMENT_CONFIRMED',
      false
    ),
    workflowMaxSteps,
    workflowStepDependsOnMaxItems: getEnvBoundedInt(
      'CLERUM_WORKFLOW_STEP_DEPENDS_ON_MAX_ITEMS',
      100,
      100
    ),
    workflowStepAllowedToolsMaxItems: getEnvBoundedInt(
      'CLERUM_WORKFLOW_STEP_ALLOWED_TOOLS_MAX_ITEMS',
      50,
      100
    ),
    // This env can only lower the limit; the WorkflowRecipe CRD hard ceiling stays at 20.
    workflowStepMcpServersMaxItems: getEnvBoundedInt(
      'CLERUM_WORKFLOW_STEP_MCP_SERVERS_MAX_ITEMS',
      20,
      20
    ),
    db: {
      connectionString: process.env.POSTGRES_CONNECTION_STRING?.trim() || undefined,
      host: getEnv('POSTGRES_HOST', 'control-postgres.control-plane.svc.cluster.local'),
      port: getEnvInt('POSTGRES_PORT', 5432),
      user: getEnv('POSTGRES_USER', 'clerum'),
      password: getEnv('POSTGRES_PASSWORD', ''),
      database: getEnv('POSTGRES_DB', 'clerum'),
      ssl: getEnvBool('POSTGRES_SSL', false),
      poolMax: getEnvInt('POSTGRES_POOL_MAX', 4),
      // Unique ID per WRC replica — ends up stamped in workflow_runs.owner_instance_id.
      // HOSTNAME is the K8s pod name (stable per replica), falling back to selfName for dev.
      instanceId: getEnv('WRC_INSTANCE_ID', process.env.HOSTNAME ?? 'wrc-local'),
      // Leader lock re-probe cadence when NOT the leader.
      leaderPollMs: getEnvInt('WRC_LEADER_POLL_MS', 10_000),
      // Fallback poll for runs (in case a NOTIFY is missed across reconnects).
      runPollMs: getEnvInt('WRC_RUN_POLL_MS', 30_000),
    },
    requireRestrictedDbRole: getEnvStrictBool('CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE'),
  }
}
