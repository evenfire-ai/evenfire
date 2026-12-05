// side-workflow proof: host-context-controller change, do not merge
/**
 * McpServer Reconciler - manages Kubernetes Deployments and Services
 * based on McpServer CRD state.
 *
 * Responsibilities:
 * - Create Deployment + Service when a new McpServer CRD appears
 * - Update Deployment when an McpServer CRD is modified
 * - Delete Deployment + Service when an McpServer CRD is removed
 * - Validate that referenced secrets exist before creating deployments
 * - Full reconciliation on startup (sync desired vs actual state)
 */
import * as k8s from '@kubernetes/client-node'
import { IntOrString } from '@kubernetes/client-node/dist/types.js'
import { createHash } from 'crypto'
import { classifyPluginImage } from '@clerum/image-policy'
import {
  NETWORK_READY_ANNOTATION,
  NETWORK_READY_GENERATION_ANNOTATION,
  PRE_DEPLOY_ANNOTATION,
} from '@clerum/network-policy-core'
import { isWorkflowRecipeDefaultAllowedCapability } from '@clerum/workflow-recipe-capability-policy'
import { config } from './config'
import { MANAGED_BY_LABEL, MANAGED_BY_VALUE, MCPSERVER_LABEL } from './constants'
import { evaluateDeploymentRollout } from './deploymentRollout'
import type { DeploymentObservation } from './informers/deploymentInformer'
import { K8S_REQUEST_TIMEOUT_CODE, makeK8sApiClientWithDeadline } from './k8s/k8sRequestDeadline'
import { hccLogger } from './logger'
import {
  confirmAuthoritativeMcpServerAbsence,
  sameMcpServerDesiredRevision,
  shouldFailClosedForSecretFailure,
} from './mcpServerSafety'
import {
  type SecretAccessProbeOutcome,
  type VerdictCallSite,
  countMcpServerVerdictCallFailure,
  countSecretAccessProbe,
  createsTotal,
  mcpserverMissingSecret,
} from './metrics'
import { McpServerCRD, McpServerStatus } from './types'
import {
  type ResourceApplyResult,
  canonicalStringify,
  configMapMatchesDesired,
  deploymentMatchesDesired,
  ensureResource,
  getErrorCode,
  mapSettledWithConcurrency,
  observeCreate,
  observeExistenceRead,
  preserveDeploymentAnnotations,
  preserveObjectAnnotations,
  preserveServiceAssignedFields,
  replaceWithConflictRetry,
  serviceMatchesDesired,
} from './utils'

/**
 * Result of validating an envSecret reference. When `ok` is false, `reason`
 * classifies the failure so the caller can surface it via status conditions.
 */
export type SecretValidationResult =
  | {
      ok: true
      /**
       * sha256 of the validated Secret's content (issue #223). Empty when the
       * McpServer has no envSecret. Travels into the pod template as the
       * credentials-revision annotation, which is what makes a credential
       * rotation roll the pod: env vars come from `secretKeyRef` and Kubernetes
       * only injects those when the container starts.
       *
       * It is derived from the very Secret this validation read, so the digest
       * can never describe a different revision than the one that was checked.
       */
      revision: string
    }
  | {
      ok: false
      reason: 'SecretNotFound' | 'SecretMissingKey' | 'SecretAccessDenied' | 'ReadError'
      message: string
      /**
       * Set only on ReadError: `isTransientKubernetesFailure` of the read
       * error, classified where the error still exists (#1338).
       */
      transient?: boolean
    }

/**
 * Condition written to `status.conditions[]` on an McpServer CRD.
 * `status` is the K8s-standard string tri-state, NOT a boolean.
 */
export interface McpServerCondition {
  type: string
  status: 'True' | 'False' | 'Unknown'
  reason: string
  message: string
  lastTransitionTime: string
  observedGeneration?: number
}

type McpServerReconcilerDeps = {
  appsApi?: k8s.AppsV1Api
  coreApi?: k8s.CoreV1Api
  customApi?: k8s.CustomObjectsApi
  /**
   * TEST-ONLY escape hatch. When the inventory-authority fence is not wired
   * (setInventoryAuthority / setResolveCurrentServer never called), mutation
   * fences fail CLOSED by default. Unit tests that exercise the reconciler
   * without a watcher opt in to the legacy assume-current behavior here.
   * Production construction (k8sClient) must never set this.
   */
  assumeInventoryAuthorityWhenUnconfigured?: boolean
}

export type McpServerInventoryAuthoritySnapshot = {
  known: boolean
  generation: number
}

export type McpServerFullReconcileOptions = {
  runEffect?: (serverName: string, work: () => Promise<void>) => Promise<void>
  maxConcurrency?: number
  // Restrict create/update and orphan cleanup to these names. desiredServers
  // must still be the whole inventory so out-of-scope servers are never
  // mistaken for orphans.
  scope?: ReadonlySet<string>
}

export type McpServerMutationOptions = {
  isCurrent?: () => boolean
}

/** A published verdict only a change outside HCC can move. See verdictsAwaitingExternalChange. */
export type VerdictAwaitingExternalChange = 'RolloutIncomplete' | 'SecretAccessDenied'

/**
 * Transport error codes that mean the request got no answer from the
 * apiserver and that resolve without a change to HCC (#1338):
 * - ECONNRESET, EPIPE: the connection broke mid-request;
 * - ECONNREFUSED: the apiserver is restarting;
 * - ETIMEDOUT: the connect timed out;
 * - EHOSTUNREACH, ENETUNREACH: the network path is down;
 * - ERR_STREAM_PREMATURE_CLOSE: node-fetch (the client-node transport) sets
 *   it on `FetchError.code` when a chunked response body ends early.
 * DNS codes (HCC's in-cluster apiserver address is an IP, so a DNS failure is
 * misconfiguration), TLS and certificate codes, and every other Node `ERR_*`
 * code name a defect in HCC or its configuration and are not listed.
 */
const TRANSIENT_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_PREMATURE_CLOSE',
])

/**
 * A failure that says nothing about the object that was asked for: the
 * request hit HCC's deadline, the connection failed with a code in
 * TRANSIENT_TRANSPORT_ERROR_CODES, or the apiserver answered 429 or 5xx.
 * Every other status (404, 403, 409, 422, ...) and every other code is an
 * answer about the object or a defect, and keeps its meaning.
 */
function isTransientKubernetesFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (code === K8S_REQUEST_TIMEOUT_CODE) return true
  if (typeof code === 'string') return TRANSIENT_TRANSPORT_ERROR_CODES.has(code)
  const status = getErrorCode(error)
  return status === 429 || (typeof status === 'number' && status >= 500 && status <= 599)
}

// G2: Pre-deploy handshake constants — imported from @clerum/network-policy-core
// (single source of truth shared with WRC; a divergence is a compile error rather
// than a silent 30s fail-open timeout). clerum.io/network-ready-observed-generation
// (Issue #408) is the generation HCC stamps when acking, so WRC can reject a stale ack.

// Issue #223: sha256 of the envSecret content, carried on the POD TEMPLATE (not
// the Deployment object) so that changing it changes the pod template hash and
// Kubernetes performs a rolling restart on its own. Same mechanism the per-Host
// channel-readers use in hostReconciler.ts.
const CREDENTIALS_REVISION_ANNOTATION = 'clerum.io/credentials-revision'

// Codex P0 fix (PR #101): sanitization constants for remote.authHeaders.
// Only standard HTTP header token chars — letters, digits, and '-'. Rejecting
// anything else prevents smuggling headers like `X: foo\r\nAuthorization`.
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/
// Bound the value length so a pathological CRD cannot blow up the ConfigMap.
const MAX_AUTH_HEADER_VALUE_LENGTH = 2048
// Query placeholders are expanded by the image entrypoint after HCC has built
// the ConfigMap. Restrict them to environment-variable names; a name must also
// be declared by the CRD and survive into the proxy container (see
// buildNginxConfigMap), so an unresolved name cannot become an NGINX variable.
// envsubst and Kubernetes env names are case-sensitive and accept lowercase.
const QUERY_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
// The URL parser lowercases ASCII hostnames and converts IDNs to punycode, but
// it keeps `;`, `$` and braces. The hostname is rendered unquoted into NGINX
// directives, so it must stay within the CRD schema's host character class.
const REMOTE_HOSTNAME_RE = /^[a-z0-9._-]+$/
// Env names a CRD may not set on a workload container (sanitizeCrdSpec strips
// them from spec.env, compared in uppercase).
const FORBIDDEN_CONTAINER_ENV = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'PATH',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'JAVA_TOOL_OPTIONS',
  'KUBECONFIG',
  'KUBERNETES_SERVICE_HOST',
  'KUBERNETES_SERVICE_PORT',
])
// Egress proxy env whose container value the platform sets after every CRD env
// source (buildDeployment) or the image entrypoint sets itself before envsubst
// runs (15-local-resolvers.envsh is sourced ahead of
// 20-envsubst-on-templates.sh). A CRD declaration does not control their value.
// LC_ALL belongs here: the pinned image's envsh assigns LC_ALL=C, which
// overwrites any exported CRD value before envsubst substitutes the template.
const PLATFORM_OWNED_PROXY_ENV = new Set([
  'NGINX_ENTRYPOINT_LOCAL_RESOLVERS',
  'NGINX_ENVSUBST_FILTER',
  'NGINX_LOCAL_RESOLVERS',
  'LC_ALL',
])
// An authHeaders valueTemplate reference to an environment name, in either form
// the container reads: envsubst resolves `${NAME}` and NGINX reads bare `$NAME`.
// The name is captured whole, so a longer name that merely contains a reserved
// one is not affected. Both forms are exact-match on the captured name.
const TEMPLATE_ENV_REFERENCE_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g

const WRC_OWNED_RUNTIME_READY_REASON = 'WrcOwnedRuntimeRegistered'
// Keep fleet admission aligned with the external-egress convergence lane:
// enough parallelism for independent servers without allocating one pending
// effect promise per fleet member.
const DEFAULT_FULL_RECONCILE_MAX_CONCURRENCY = 10
// Status is a read/merge/write transaction shared with other controllers.
// Bound optimistic-conflict retries so a hot object cannot stall reconciliation.
const STATUS_CONDITION_WRITE_MAX_ATTEMPTS = 3

type StatusWritePrecondition = { op: 'test'; path: string; value: string | number }
/** Types HCC no longer writes and strips from every status write (#606). A future writer must not reuse `NetworkReady`; remove the entry first. */
const RETIRED_STATUS_CONDITION_TYPES = ['NetworkReady'] as const
export const RUNTIME_NOT_DESIRED_DISABLED_MESSAGE =
  'McpServer is disabled; HCC does not run its runtime'
export const RUNTIME_NOT_DESIRED_FAIL_CLOSED_MESSAGE =
  'Env Secret validation failed; HCC does not run its runtime'

function isRetiredStatusConditionType(type: string): boolean {
  return (RETIRED_STATUS_CONDITION_TYPES as readonly string[]).includes(type)
}

/**
 * True when NAME is a container env name the platform owns, compared exactly.
 * envsubst, Kubernetes env names and Linux all treat case as significant, so a
 * distinct-case spelling (`Path`, `kubernetes_service_host`) names a different
 * variable and is not platform-owned. An exact-case `KUBERNETES_` prefix is
 * platform-owned as a family: it is the prefix kubelet uses for injected
 * service env (`KUBERNETES_SERVICE_HOST`, `KUBERNETES_PORT_443_TCP_ADDR`,
 * ...), so no rendered template may reference such a name directly, whatever
 * declares it. The prefix lives only in this predicate, never enumerated in
 * the sets above. A name that merely contains the prefix
 * (`MY_KUBERNETES_PORT`) or spells it in a different case is ordinary here.
 *
 * The `spec.env` strip in sanitizeCrdSpec keeps its own uppercase comparison
 * against the enumerated set; callers that mirror that strip compare in
 * uppercase separately and do not go through this helper. The two rules are
 * deliberately asymmetric: a `spec.env` entry spelled `Path` is stripped by
 * the uppercase strip even though `Path` is an ordinary template name here,
 * so only an `envSecret` declaration can fill `${Path}` (otherwise the
 * backfill defines it empty); conversely a `KUBERNETES_*` name outside the
 * enumerated set survives the strip but still may not be referenced.
 */
function isPlatformOwnedTemplateName(name: string): boolean {
  return (
    name.startsWith('KUBERNETES_') ||
    FORBIDDEN_CONTAINER_ENV.has(name) ||
    PLATFORM_OWNED_PROXY_ENV.has(name)
  )
}

type StatusWriteDecline = 'record-obligation' | 'silent'
type StatusWriteDeclineArg = () => StatusWriteDecline
type StatusWriteOutcome = 'wrote' | 'unchanged' | 'declined'
type RuntimeWithdrawKind = 'disabled' | 'fail-closed'
type DeploymentDeleteOutcome = 'gone' | 'denied' | 'foreign'

type RetractManagedRuntimeResult = {
  retracted: boolean
  cleanupComplete: boolean
  foreignRuntime: boolean
  runtimeGone: boolean
}

function shouldStopAfterIncompleteRetract(
  retract: RetractManagedRuntimeResult,
  isCurrent: () => boolean
): boolean {
  if (retract.retracted || retract.foreignRuntime) return false
  return !(retract.runtimeGone && isCurrent())
}

function runtimeNotDesiredMessage(kind: RuntimeWithdrawKind): string {
  switch (kind) {
    case 'disabled':
      return RUNTIME_NOT_DESIRED_DISABLED_MESSAGE
    case 'fail-closed':
      return RUNTIME_NOT_DESIRED_FAIL_CLOSED_MESSAGE
    default: {
      const _exhaustive: never = kind
      return _exhaustive
    }
  }
}

function throwCleanupFailures(failures: unknown[], message: string): void {
  if (failures.length > 0) {
    throw new AggregateError(failures, message)
  }
}

/**
 * State of the readiness poll window for one McpServer (issue #223).
 *
 * A "window" is one bounded observation of a single Deployment rollout:
 * maxAttempts ticks of intervalMs each. The window survives repeated
 * reconciles — see `readinessPolls` below for why that is load-bearing.
 */
interface ReadinessPollState {
  /**
   * Timer for the next tick; undefined while a tick is executing its awaits
   * (the handle is consumed the moment the callback fires) and once the
   * window reached a terminal verdict.
   */
  timer: ReturnType<typeof setTimeout> | undefined
  /**
   * True while a tick is executing. `timer` alone cannot distinguish "tick
   * running RIGHT NOW" from "window ended", and the difference is
   * load-bearing for pollReadiness() re-entrancy (see `recheckRequested`).
   */
  ticking: boolean
  /**
   * Set by pollReadiness() when it is called while a tick is in flight. The
   * caller (a reconcile) may have JUST rewritten the Deployment — e.g. a
   * corrected credential rotation bumping the generation — and the in-flight
   * tick's read, started earlier, cannot have seen that write. While this
   * flag is set the tick must NOT commit a terminal verdict (ready or
   * exhausted): it defers one interval so the next read, which starts after
   * that Deployment write, observes the new generation and resets the
   * window. Without this, the exhausting tick could publish RolloutIncomplete
   * with the SUPERSEDED generation's numbers, and the new rollout would keep
   * that verdict until the Deployment informer or the watcher's 60 s re-read
   * of awaiting rollouts reports the new generation (before those existed,
   * nothing re-armed the poll: issue #223).
   */
  recheckRequested: boolean
  /**
   * Deployment generation the current window is watching; null until the
   * first tick reads it. A change means a NEW rollout (e.g. another
   * credential rotation), which resets the window so the new rollout gets
   * its own full budget. A Deployment HCC recreates starts at generation 1
   * again, which can equal the deleted one's generation, so a generation
   * match does not prove the same Deployment: forgetRolloutVerdict() sets
   * this back to null (with `attempts` and `exhausted`) when HCC posts the
   * new Deployment.
   */
  generation: number | null
  /** Ticks consumed by the current window. */
  attempts: number
  /** True once the terminal RolloutIncomplete verdict was written for `generation`. */
  exhausted: boolean
  /**
   * Mutation fence and CRD object of the LATEST reconcile that owns this
   * window. pollReadiness() REBINDS both on every call that finds the window
   * live: a superseding reconcile (e.g. the fullReconcile after a routine
   * McpServer watch recovery bumps the inventory-authority generation) becomes
   * the window's owner, so the next tick evaluates the CURRENT fence instead of
   * the arming reconcile's stale closure. Without the rebind the stale fence
   * self-terminates the window with no re-arm and — status-only MODIFIED events
   * being suppressed, with no periodic McpServer resync — DeploymentReady=False
   * sticks forever for a healthy rollout (the #223 rotation-timeout symptom,
   * reintroduced under a routine reconnect).
   *
   * Three ORTHOGONAL supersession guards protect this window; do not assume one
   * covers another (that assumption is exactly how the F1 race was born):
   *   - Identity retirement: beginStatusTracking()/clearStatus() retire the
   *     window on any CRD uid or CRD-generation change (spec edit, recreate),
   *     so a surviving window always has the caller's status identity — a
   *     rebind can never adopt a recreate or a superseded desired revision.
   *   - In-tick generation reset + recheckRequested: a credential rotation
   *     bumps neither CRD uid nor CRD generation (it changes the Deployment's
   *     metadata.generation only), so identity retirement does NOT fire; the
   *     rotation is instead guarded by the tick's live Deployment read (a new
   *     generation resets attempts/exhausted) and by recheckRequested deferring
   *     a mid-flight tick's terminal verdict past the rotation's write.
   *   - Recreate reset: deleting the Deployment and having HCC recreate it
   *     changes neither CRD uid nor CRD generation, and the new Deployment's
   *     metadata.generation starts at 1 again, so it can match the deleted
   *     one's generation and the in-tick reset does not fire. ensureDeployment's create callback
   *     calls forgetRolloutVerdict(), which clears generation/attempts/exhausted
   *     of this window, live or idle, before the POST.
   * A rebind never touches the budget fields (generation/attempts/exhausted)
   * above. Within a window, they are reset only by the in-tick generation
   * reset and by forgetRolloutVerdict().
   */
  isCurrent: () => boolean
  server: McpServerCRD
  /**
   * Snapshot of `readinessRetirements` at window create time (#606). A later
   * retirement increments the name's counter; the tick must not publish after
   * that, even if this state was already deleted from `readinessPolls`.
   */
  retirementEpoch: number
}

export class McpServerReconciler {
  private readonly appsApi: k8s.AppsV1Api
  private readonly coreApi: k8s.CoreV1Api
  private readonly customApi: k8s.CustomObjectsApi

  /**
   * Snapshot the McpServer LIST→WATCH authority owned by McpServerWatcher.
   * The fail-closed default prevents orphan cleanup until the watcher wires
   * the real authority source.
   */
  private inventoryAuthority: () => McpServerInventoryAuthoritySnapshot = () => ({
    known: false,
    generation: 0,
  })
  private inventoryAuthorityConfigured = false
  private resolveCurrentServer?: (name: string) => McpServerCRD | undefined
  /** See McpServerReconcilerDeps: test-only opt-in to assume-current when the
   * inventory-authority fence is unwired. Production leaves it false. */
  private readonly assumeInventoryAuthorityWhenUnconfigured: boolean
  private warnedUnconfiguredAuthority = false

  /** Tracks the deployment status of each managed McpServer. */
  private readonly statusMap: Map<string, McpServerStatus> = new Map()
  private readonly statusIdentities: Map<string, Pick<McpServerCRD, 'uid' | 'generation'>> =
    new Map()

  /** G7: Tracks the initial `managed` value per McpServer to enforce immutability. */
  private readonly managedSnapshot: Map<string, boolean> = new Map()

  /**
   * Readiness poll state per server name (issue #223, E2 status-update-loop).
   *
   * Entries outlive individual reconciles ON PURPOSE. A server can be
   * reconciled again while its window is live (a Secret event, a desired-state
   * change, a NetworkPolicy pass, a retry), and each of those reconciles calls
   * pollReadiness() again. When that call cancelled and re-armed the poll (the
   * pre-fix behavior), the attempt budget restarted on every reconcile, so a
   * rollout that never converges could NEVER exhaust its budget and the
   * terminal RolloutIncomplete verdict was never written to the CRD. This map
   * lets pollReadiness() detect a live window and leave it alone, and lets
   * reconcile() keep an exhausted verdict sticky for the same Deployment
   * generation. A Deployment that HCC recreates starts at generation 1 again,
   * so HCC clears the window's budget and verdict when it posts the new
   * Deployment (forgetRolloutVerdict(), live window or idle entry), and the
   * recreated Deployment is not held to the deleted one's verdict. A
   * status-only McpServer write does not start a reconcile: the
   * McpServer watch handler in k8sClient.ts only refreshes discovery for it.
   */
  private readonly readinessPolls: Map<string, ReadinessPollState> = new Map()
  /**
   * Retirement epoch per server name (#606). Incremented when a disabled or
   * fail-closed reconcile retracts the readiness window. `clearStatus` does
   * not delete entries: a recreated name keeps the counter so stale ticks fail
   * the epoch check in addition to the uid fence.
   */
  private readonly readinessRetirements = new Map<string, number>()

  /**
   * Tail promise of the in-flight reconcile chain per server name. Serializes
   * concurrent reconcile() calls for the same McpServer so the CRD watch and
   * SecretInformer can't race to replaceNamespacedDeployment() and produce
   * spurious 409 "object has been modified" errors.
   */
  private readonly inFlight: Map<string, Promise<void>> = new Map()

  // A fulfilled reconcile promise can mean an authority guard retired work or
  // a resource API error was reported through status. Keep that distinction
  // independently of discovery readiness and the per-name promise queue.
  private readonly pendingReconciliations = new Map<string, { namespace: string }>()

  // The Secret revision this process last applied to each server's Deployment,
  // so a read of another revision proves the runtime differs from the Secret.
  // Empty after a restart: until a server's first completed Deployment sync,
  // the revision the Deployment carries (clerum.io/credentials-revision) is
  // read back instead.
  private readonly appliedSecretRevisions = new Map<string, string>()

  /**
   * Published verdicts that HCC cannot finish by retrying. They are not
   * unfinished work, so they stay out of pendingReconciliations: they do not
   * hold certification, use the lane's retry, or force a recovery pass. One
   * reason per name, so each re-observation path reads only its own entries.
   */
  private readonly verdictsAwaitingExternalChange = new Map<string, VerdictAwaitingExternalChange>()

  // #1338: only the fleet lane reads pendingReconciliations, and only
  // at the end of its own pass. Work that runs outside a pass (watch events,
  // SecretInformer events, readiness-poll ticks) reports an obligation it
  // leaves through this listener, so the watcher can arm the lane's retry.
  private incompleteReconciliationListener: ((name: string) => void) | undefined

  // Mutation fences created by fullReconcile. A reconcile or orphan delete
  // that a fleet pass issued reports through the pass end
  // (runInitialMcpServerConvergenceCore), never through the listener, so a
  // mid-pass obligation does not arm a second, trailing run.
  private readonly fleetPassFences = new WeakSet<() => boolean>()

  /**
   * #1338: Secret-change evidence is
   * per-server state, not an argument of one reconcile call, so a superseded
   * reconcile, a fleet pass or a retry of the McpServer lane still sees it. The value is the
   * sequence number of the latest record. An entry is discharged by a
   * completed reconcile that read after the event (seq <= the watermark taken
   * when that reconcile started), by a completed delete, or by pruning when
   * the name leaves the inventory (hasSecretChangeEvidence). Only MODIFIED and
   * DELETED events record it. The mcp-server SecretInformer resumes after a
   * disconnect, or relists and diffs after a 410, so a change made while its
   * watch was down still arrives as one of them. A change made while HCC was
   * down is not recorded: the start list emits ADDED, which is not evidence.
   */
  private secretEvidenceSeq = 0
  private readonly secretChangeEvidence = new Map<string, number>()

  /** Record that this server's envSecret was observed to change (MODIFIED or DELETED). */
  recordSecretChangeEvidence(serverName: string): void {
    this.secretEvidenceSeq += 1
    this.secretChangeEvidence.set(serverName, this.secretEvidenceSeq)
  }

  /**
   * True while a server still in the inventory carries undischarged evidence.
   * Entries for names the inventory no longer holds are pruned here (#1338):
   *  a server that left the inventory without a delete reaching this
   * reconciler (a relist that dropped it, a WRC-owned server with no
   * Deployment to clean up) has nothing left to converge.
   */
  hasSecretChangeEvidence(): boolean {
    let present = false
    for (const name of [...this.secretChangeEvidence.keys()]) {
      if (
        this.resolveCurrentServer !== undefined &&
        this.resolveCurrentServer(name) === undefined
      ) {
        this.secretChangeEvidence.delete(name)
        continue
      }
      present = true
    }
    return present
  }

  private secretChangeObserved(serverName: string): boolean {
    return this.secretChangeEvidence.has(serverName)
  }

  private dischargeSecretChangeEvidence(serverName: string, watermark: number): void {
    const seq = this.secretChangeEvidence.get(serverName)
    if (seq !== undefined && seq <= watermark) this.secretChangeEvidence.delete(serverName)
  }

  hasIncompleteReconciliation(): boolean {
    return this.pendingReconciliations.size > 0
  }

  incompleteReconciliationNames(): string[] {
    return [...this.pendingReconciliations.keys()]
  }

  /** Names waiting under this reason. Prunes names the inventory no longer holds, for any reason. */
  namesAwaitingExternalChange(reason: VerdictAwaitingExternalChange): string[] {
    const names: string[] = []
    for (const [name, awaiting] of [...this.verdictsAwaitingExternalChange]) {
      if (
        this.resolveCurrentServer !== undefined &&
        this.resolveCurrentServer(name) === undefined
      ) {
        this.verdictsAwaitingExternalChange.delete(name)
        continue
      }
      if (awaiting === reason) names.push(name)
    }
    return names
  }

  /**
   * True when a Deployment observation can move a terminal RolloutIncomplete:
   * the rollout converged, a new generation started, or the Deployment is gone.
   * A stuck-to-stuck change returns false, so a flapping pod costs no reads.
   */
  rolloutObservationRequiresReconcile(observation: DeploymentObservation): boolean {
    if (this.verdictsAwaitingExternalChange.get(observation.name) !== 'RolloutIncomplete') {
      return false
    }
    return (
      observation.deleted ||
      observation.ready ||
      observation.generation !== this.readinessPolls.get(observation.name)?.generation
    )
  }

  /**
   * Read one Deployment's rollout as the observation the Deployment informer
   * would report, for rolloutObservationRequiresReconcile. A 404 is a deleted
   * Deployment. Any other failed read returns undefined and changes nothing.
   */
  async readRolloutObservation(
    name: string,
    namespace: string
  ): Promise<DeploymentObservation | undefined> {
    const rollout = await this.readDeploymentRollout(name, namespace)
    if (rollout.generation !== null) {
      return { name, deleted: false, ready: rollout.ready, generation: rollout.generation }
    }
    if (getErrorCode(rollout.readFailure) !== 404) return undefined
    return { name, deleted: true, ready: false, generation: 0 }
  }

  hasPendingReconciliation(): boolean {
    return (
      this.hasIncompleteReconciliation() ||
      this.inFlight.size > 0 ||
      [...this.readinessPolls.values()].some(
        poll => (poll.timer !== undefined || poll.ticking) && this.readinessPollStillDesired(poll)
      )
    )
  }

  /**
   * Test HCC's Secret access with one read for the first name that has an
   * envSecret. Authorization runs before lookup, so a 404 means access works;
   * the reconcile that follows publishes SecretNotFound. The response is
   * discarded, and this writes no status.
   */
  async probeSecretAccess(names: string[]): Promise<SecretAccessProbeOutcome> {
    const outcome = await this.runSecretAccessProbe(names)
    countSecretAccessProbe(outcome)
    return outcome
  }

  private async runSecretAccessProbe(names: string[]): Promise<SecretAccessProbeOutcome> {
    const target = names
      .map(name => this.resolveCurrentServer?.(name))
      .find(server => server?.spec.envSecret !== undefined)
    const secretName = target?.spec.envSecret?.name
    if (target === undefined || secretName === undefined) return 'no-target'
    try {
      await this.coreApi.readNamespacedSecret({
        name: secretName,
        namespace: target.namespace,
      })
      return 'allowed'
    } catch (error: unknown) {
      const code = getErrorCode(error)
      if (code === 404) return 'allowed'
      if (code === 401 || code === 403) return 'denied'
      hccLogger.warn('Secret access probe failed', {
        scope: '[Reconciler]',
        resourceName: secretName,
        name: target.name,
        err: error,
      })
      return 'failed'
    }
  }

  private readinessPollStillDesired(poll: ReadinessPollState): boolean {
    const current = this.resolveCurrentServer?.(poll.server.name)
    return (
      this.resolveCurrentServer === undefined ||
      (current !== undefined && sameMcpServerDesiredRevision(poll.server, current))
    )
  }

  private retainRetiredReadinessPoll(poll: ReadinessPollState): void {
    if (this.readinessPollStillDesired(poll)) {
      this.pendingReconciliations.set(poll.server.name, { namespace: poll.server.namespace })
      this.notifyIncompleteReconciliation(poll.server.name)
    }
  }

  /**
   * Wire the owner of obligations left outside a fleet pass (#1338).
   * Called once per incomplete out-of-pass reconcile, per incomplete
   * out-of-pass delete, and per readiness-poll tick that records an
   * obligation.
   */
  setIncompleteReconciliationListener(fn: (name: string) => void): void {
    this.incompleteReconciliationListener = fn
  }

  private notifyIncompleteReconciliation(name: string): void {
    this.incompleteReconciliationListener?.(name)
  }

  /**
   * Retract the live readiness window for a name that will no longer run a
   * runtime (#606). Increments the retirement epoch first so an in-flight tick
   * that already deleted its map entry still fails `retiredNow()`. Clears any
   * pending timer. Does not record an incomplete-publication obligation. Poll
   * ticks pass an `onDecline` factory evaluated at decline time: silent only
   * when `retiredNow()` is true, otherwise the revision fence still records
   * an obligation.
   */
  private retireReadinessWindow(name: string): void {
    this.readinessRetirements.set(name, (this.readinessRetirements.get(name) ?? 0) + 1)
    const poll = this.readinessPolls.get(name)
    if (poll === undefined) return
    if (poll.timer !== undefined) {
      clearTimeout(poll.timer)
      poll.timer = undefined
    }
    this.readinessPolls.delete(name)
  }

  /**
   * Clear the rollout budget and terminal verdict of a name whose Deployment
   * HCC is about to create. Called from ensureDeployment's create callback,
   * which runs only after the existence read returned 404, so the Deployment
   * these fields describe is gone. The new one starts at generation 1 again,
   * and a generation match alone cannot tell it from the deleted one. The
   * reset holds whatever the POST then returns: the object behind a create
   * the apiserver stored but the client deadline rejected, or behind one
   * answered 409, is still not the Deployment that spent the budget. The entry, its timer and its owner are kept, so a live window
   * goes on ticking and counts from 0; its next successful read sets the
   * generation.
   */
  private forgetRolloutVerdict(name: string): void {
    const poll = this.readinessPolls.get(name)
    if (poll === undefined) return
    poll.generation = null
    poll.exhausted = false
    poll.attempts = 0
  }

  constructor(kc: k8s.KubeConfig, deps?: McpServerReconcilerDeps) {
    // McpServer runtime work shares its keyed effect queue with the
    // authoritative NetworkPolicy pass, so a request that never settles here
    // would hold that pass forever (#1338).
    this.appsApi =
      deps?.appsApi ?? makeK8sApiClientWithDeadline(kc, k8s.AppsV1Api, config.k8sRequestTimeoutMs)
    this.coreApi =
      deps?.coreApi ?? makeK8sApiClientWithDeadline(kc, k8s.CoreV1Api, config.k8sRequestTimeoutMs)
    this.customApi =
      deps?.customApi ??
      makeK8sApiClientWithDeadline(kc, k8s.CustomObjectsApi, config.k8sRequestTimeoutMs)
    this.assumeInventoryAuthorityWhenUnconfigured =
      deps?.assumeInventoryAuthorityWhenUnconfigured ?? false
  }

  /**
   * Late-bound authority source for destructive full-reconcile cleanup.
   * A full pass may finish reconciling desired servers, but it may delete an
   * orphan only while the same authoritative inventory generation remains
   * active from pass start through delete admission.
   */
  setInventoryAuthority(fn: () => McpServerInventoryAuthoritySnapshot): void {
    this.inventoryAuthority = fn
    this.inventoryAuthorityConfigured = true
  }

  /**
   * Resolve current cache membership at effect admission. Full-reconcile
   * snapshots select candidates only; they must never overwrite or delete a
   * same-name CRD accepted by the continuing watch.
   */
  setResolveCurrentServer(fn: (name: string) => McpServerCRD | undefined): void {
    this.resolveCurrentServer = fn
  }

  /**
   * Verdict for a mutation fence evaluated while the inventory authority is NOT
   * wired. Fail closed (deny) unless a test explicitly opted in; deny loudly
   * once, because an unconfigured fence in a running controller is a
   * construction bug, never a runtime condition.
   */
  private currentWhenUnconfigured(): boolean {
    if (this.assumeInventoryAuthorityWhenUnconfigured) return true
    if (!this.warnedUnconfiguredAuthority) {
      this.warnedUnconfiguredAuthority = true
      hccLogger.error(
        'inventory authority not configured — mutation fences fail closed. ' +
          'Wire setInventoryAuthority() and setResolveCurrentServer() before reconciling.',
        { scope: '[Reconciler]' }
      )
    }
    return false
  }

  // ─── Status ────────────────────────────────────────────────────────

  /**
   * Get deployment status for an McpServer.
   * Returns current in-memory status when this process has reconciled the
   * server. After a controller restart, a generation-matched persisted Ready
   * condition is the only safe fallback: a legacy condition without
   * observedGeneration, or a condition for an older spec generation, cannot
   * prove that the current desired runtime is ready.
   */
  getStatus(serverOrName: string | McpServerCRD): McpServerStatus {
    const name = typeof serverOrName === 'string' ? serverOrName : serverOrName.name
    const current = this.statusMap.get(name)
    if (current && (typeof serverOrName === 'string' || this.statusIdentityMatches(serverOrName))) {
      return typeof serverOrName === 'string' ? current : { ...current, authoritative: true }
    }

    if (typeof serverOrName !== 'string' && serverOrName.generation !== undefined) {
      const readyConditions =
        serverOrName.status?.conditions?.filter(condition => condition.type === 'Ready') ?? []
      const persistedReady =
        readyConditions.length === 1 &&
        readyConditions[0].observedGeneration === serverOrName.generation
          ? readyConditions[0]
          : undefined
      if (persistedReady) {
        const ready = persistedReady.status === 'True'
        return {
          deployed: ready,
          ready,
          message: persistedReady.message,
          authoritative: true,
        }
      }
    }

    return {
      deployed: false,
      ready: false,
      message: 'Not reconciled yet',
      authoritative: false,
    }
  }

  private statusIdentityMatches(server: McpServerCRD): boolean {
    const identity = this.statusIdentities.get(server.name)
    return (
      identity !== undefined &&
      identity.uid === server.uid &&
      identity.generation === server.generation
    )
  }

  private beginStatusTracking(server: McpServerCRD): void {
    const previousIdentity = this.statusIdentities.get(server.name)
    if (!this.statusIdentityMatches(server)) {
      this.statusMap.delete(server.name)
      // A new CRD identity (uid/generation) retires any poll window armed for
      // the previous desired revision: its verdicts would describe a rollout
      // that no longer represents the desired state. The reconcile for the
      // new identity arms its own window after its Deployment write.
      const poll = this.readinessPolls.get(server.name)
      if (poll) {
        if (poll.timer !== undefined) clearTimeout(poll.timer)
        this.readinessPolls.delete(server.name)
      }
      if (previousIdentity !== undefined && previousIdentity.uid !== server.uid) {
        this.managedSnapshot.delete(server.name)
      }
    }
    this.statusIdentities.set(server.name, {
      uid: server.uid,
      generation: server.generation,
    })
  }

  /**
   * Update the status of an McpServer after reconciliation.
   */
  private setStatus(name: string, status: McpServerStatus): void {
    this.statusMap.set(name, status)
  }

  /**
   * Remove status tracking for a deleted McpServer.
   */
  private clearStatus(name: string): void {
    this.statusMap.delete(name)
    this.statusIdentities.delete(name)
    this.managedSnapshot.delete(name)
    this.verdictsAwaitingExternalChange.delete(name)
    this.appliedSecretRevisions.delete(name)
    const poll = this.readinessPolls.get(name)
    if (poll) {
      if (poll.timer !== undefined) clearTimeout(poll.timer)
      this.readinessPolls.delete(name)
    }
  }

  /**
   * Read a Deployment's rollout state; `evaluateDeploymentRollout` holds the
   * readiness formula. `generation` is null when the Deployment could not be
   * read.
   *
   * `readFailure` carries the error of a failed read, so a reconcile can tell
   * "the read failed" apart from "the rollout is not ready" (#1338).
   */
  private async readDeploymentRollout(
    name: string,
    namespace: string
  ): Promise<{
    ready: boolean
    detail: string
    generation: number | null
    readFailure?: unknown
  }> {
    try {
      const deployment = await this.appsApi.readNamespacedDeployment({ name, namespace })
      return evaluateDeploymentRollout(deployment)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ready: false,
        generation: null,
        detail: `Deployment read failed: ${message}`,
        readFailure: error,
      }
    }
  }

  /**
   * Poll deployment readiness until ready or maxAttempts reached.
   *
   * Re-entrancy is the whole point (issue #223, E2 status-update-loop):
   * reconcile() can run several times while a window is live (a Secret event,
   * a desired-state change, a NetworkPolicy pass, a retry) and calls this on
   * every run where the Deployment is not ready yet. Status-only writes do not
   * start a reconcile. A live window is therefore NEVER cancelled
   * or re-armed here; it keeps counting toward its budget so a rollout that
   * never converges reaches the terminal RolloutIncomplete verdict after
   * maxAttempts × intervalMs. A NEW rollout (bumped Deployment generation,
   * e.g. another credential rotation) is detected inside the poll tick
   * itself, which resets the window so the new rollout gets its own budget.
   * The tick cannot be relied on for a Deployment that HCC recreates: its
   * generation starts at 1 again and can equal the deleted one's, which the
   * tick reads as the same rollout. ensureDeployment's create callback resets
   * the budget and verdict instead (forgetRolloutVerdict(), before the POST),
   * so a live window counts the recreated Deployment from 0 and a fresh
   * window carries nothing from the deleted one.
   *
   * A call that lands while a tick is EXECUTING (mid-await) is not silently
   * dropped either: it flags `recheckRequested` so the tick defers any
   * terminal verdict until a read taken AFTER the caller's Deployment write
   * confirms the generation — otherwise the exhausting tick could seal the
   * window with a superseded generation's numbers and the new rollout would
   * never be observed (see ReadinessPollState.recheckRequested).
   */
  private pollReadiness(
    server: McpServerCRD,
    intervalMs = 5000,
    maxAttempts = 24,
    isCurrent: () => boolean = () => true
  ): void {
    const { name, namespace } = server

    const previous = this.readinessPolls.get(name)
    if (previous !== undefined && (previous.timer !== undefined || previous.ticking)) {
      // A window is already running for this server — leave its TIMER and
      // BUDGET alone (re-arming would reset the attempt budget: the E2
      // status-update-loop). But this caller is now the window's owner: rebind
      // the mutation fence (and the same-identity server object) so the next
      // tick evaluates the CURRENT fence instead of the arming reconcile's
      // stale closure, which would otherwise self-terminate the window with no
      // re-arm after a routine watch-generation bump.
      previous.isCurrent = isCurrent
      previous.server = server
      // If its tick is executing RIGHT NOW, the tick's Deployment read may
      // predate the Deployment write that triggered THIS call (a new
      // generation), so a silent no-op could let the tick end the window on
      // stale data. Record that a re-check is owed; the tick honors it before
      // committing any terminal verdict.
      if (previous.ticking) {
        previous.recheckRequested = true
      }
      return
    }

    // Fresh window. Carry over the generation and terminal verdict of a
    // previous exhausted window: if the Deployment has NOT changed since,
    // the new window must not mistake it for a new rollout, and reconcile()
    // keeps reporting the sticky RolloutIncomplete meanwhile. A Deployment HCC
    // recreated had both cleared by forgetRolloutVerdict(), so nothing is
    // carried for it.
    const state: ReadinessPollState = {
      timer: undefined,
      ticking: false,
      recheckRequested: false,
      generation: previous?.generation ?? null,
      attempts: 0,
      exhausted: previous?.exhausted ?? false,
      isCurrent,
      server,
      retirementEpoch: this.readinessRetirements.get(name) ?? 0,
    }
    this.readinessPolls.set(name, state)

    const poll = async (): Promise<void> => {
      // The timer handle was consumed the moment this callback fired; reflect
      // that, and mark the tick as in flight so a concurrent pollReadiness()
      // can tell "tick running" apart from "window ended" during our awaits.
      state.timer = undefined
      state.ticking = true
      const retiredNow = (): boolean =>
        (this.readinessRetirements.get(name) ?? 0) !== state.retirementEpoch
      const publishIfCurrent = (): boolean => state.isCurrent() && !retiredNow()
      const pollWriteDecline = (): StatusWriteDecline => {
        if (retiredNow()) return 'silent'
        // The write fence records the obligation right after this returns;
        // the listener only arms a later retry, so the order is not observable.
        this.notifyIncompleteReconciliation(name)
        return 'record-obligation'
      }
      // Mutation fencing: a superseded reconcile (desired-revision or
      // inventory-authority change) must not keep observing — or writing
      // status — on behalf of a stale desired state. End the window quietly;
      // the current reconcile arms its own window after its Deployment write.
      if (!state.isCurrent()) {
        this.retainRetiredReadinessPoll(state)
        state.ticking = false
        if (this.readinessPolls.get(name) === state) this.readinessPolls.delete(name)
        return
      }
      const rollout = await this.readDeploymentRollout(name, namespace)
      if (!state.isCurrent() || !this.statusIdentityMatches(state.server)) {
        this.retainRetiredReadinessPoll(state)
        state.ticking = false
        if (this.readinessPolls.get(name) === state) this.readinessPolls.delete(name)
        return
      }

      // The McpServer may have been deleted (clearStatus) while we were
      // reading. A cancelled window must not keep ticking or write status
      // for a CRD that is gone.
      if (this.readinessPolls.get(name) !== state) return

      // Generation change ⇒ a NEW rollout: it deserves its own full budget,
      // and any terminal verdict for the old generation no longer applies.
      // A failed read (generation null) never resets the window — otherwise
      // a flapping API server would grant infinite budget.
      if (rollout.generation !== null && rollout.generation !== state.generation) {
        state.generation = rollout.generation
        state.attempts = 0
        state.exhausted = false
      }
      state.attempts++

      // A pollReadiness() call landed while this tick was mid-await: the
      // Deployment may have been rewritten AFTER our read (that reconcile
      // writes the Deployment BEFORE calling pollReadiness()), so a terminal
      // verdict from this tick's data could blame a superseded generation —
      // and nothing else would ever re-arm the poll for the new one. Defer
      // the verdict one interval: the next read starts after that Deployment
      // write, so it MUST observe the new generation and reset the window
      // above. A same-generation echo merely delays the verdict by one tick;
      // the budget is NOT reset, so the E2 status-update-loop stays fixed.
      if (state.recheckRequested) {
        state.recheckRequested = false
        if (rollout.ready || state.attempts >= maxAttempts) {
          state.ticking = false
          state.timer = setTimeout(poll, intervalMs)
          return
        }
      }

      if (rollout.ready) {
        state.ticking = false
        this.readinessPolls.delete(name)
        // A Secret change is pending, so this rollout may run the old content.
        // The reconcile that owns the verdict reads the rollout itself.
        if (this.secretChangeObserved(name)) {
          this.retainRetiredReadinessPoll(state)
          return
        }
        this.setStatus(name, { deployed: true, ready: true, message: 'Running' })
        hccLogger.info('McpServer is now ready after poll(s)', {
          scope: '[Reconciler]',
          name,
          attempts: state.attempts,
        })
        // The poll MUST write the CRD, not just in-memory status (issue #223).
        // With generation-aware readiness the check right after a replace is
        // always false, so this is the ONLY place a converged rollout is ever
        // recorded — without it every successful credential rotation would sit
        // at DeploymentReady=False forever and the UI would report a timeout.
        if (retiredNow()) return
        await this.updateStatusConditions(
          state.server,
          true,
          undefined,
          publishIfCurrent,
          pollWriteDecline
        )
        // Readiness is decoupled from fleet convergence: the poll also
        // upgrades the persisted, generation-matched Ready condition so a
        // controller restart can trust the recorded readiness (see getStatus).
        if (retiredNow()) return
        await this.writeStatusCondition(
          state.server,
          {
            type: 'Ready',
            status: 'True',
            reason: 'ReconcileSuccess',
            message: 'Deployment created',
          },
          publishIfCurrent,
          pollWriteDecline
        )
        return
      }

      if (state.attempts >= maxAttempts) {
        // Terminal verdict for THIS generation. The entry stays in the map
        // (timer undefined since tick start, ticking cleared here — BEFORE
        // the status write below, so a reconcile arriving during that await
        // opens a fresh observation window instead of flagging a re-check
        // this dying tick would never honor) so reconcile() keeps the verdict
        // sticky until the Deployment informer, the watcher's 60 s re-read of
        // the Deployment, or a pass re-enqueues the server.
        state.ticking = false
        state.exhausted = true
        hccLogger.warn('McpServer not ready after polls — giving up', {
          scope: '[Reconciler]',
          name,
          maxAttempts,
          detail: rollout.detail,
        })
        // Give up loudly, on the CRD: a stuck rollout must be visible to the
        // operator with the numbers that prove it, never left as a stale
        // condition or a silent Unknown.
        if (retiredNow()) return
        // A failed read proved nothing about the rollout, so it is unfinished
        // work and the lane re-reads. Otherwise the verdict is published truth:
        // it waits for the Deployment to move. The name registers before the
        // write, so an event during the write queues a reconcile.
        if ('readFailure' in rollout) {
          this.pendingReconciliations.set(name, { namespace })
          this.notifyIncompleteReconciliation(name)
        } else {
          this.verdictsAwaitingExternalChange.set(name, 'RolloutIncomplete')
        }
        await this.updateStatusConditions(
          state.server,
          false,
          rollout.detail,
          publishIfCurrent,
          pollWriteDecline
        )
        return
      }

      // Schedule next poll
      state.ticking = false
      state.timer = setTimeout(poll, intervalMs)
    }

    state.timer = setTimeout(poll, intervalMs)
  }

  // ─── Secret Validation ──────────────────────────────────────────────

  /**
   * Validate that the referenced secret exists and contains all required keys.
   * Returns a discriminated result describing success or the exact failure mode.
   */
  async validateSecret(server: McpServerCRD): Promise<SecretValidationResult> {
    // No envSecret: nothing to hash, and no credentials annotation is written.
    if (!server.spec.envSecret) return { ok: true, revision: '' }

    const secretName = server.spec.envSecret.name

    // #1338: the try covers the read call only. A failure while
    // hashing or checking the data is a defect in HCC, not a transient read
    // error, so it rejects reconcile() instead of becoming `ReadError`.
    let secret: k8s.V1Secret
    try {
      secret = await this.coreApi.readNamespacedSecret({
        name: secretName,
        namespace: server.namespace,
      })
    } catch (error: unknown) {
      const code = getErrorCode(error)
      if (code === 404) {
        const message = `Secret "${secretName}" not found in namespace "${server.namespace}"`
        hccLogger.error(
          'Secret not found in namespace. McpServer will NOT be deployed. Create the secret first.',
          {
            scope: '[Reconciler]',
            resourceName: secretName,
            namespace: server.namespace,
            name: server.name,
          }
        )
        return { ok: false, reason: 'SecretNotFound', message }
      }
      if (code === 401 || code === 403) {
        const message =
          `Access denied reading Secret "${secretName}" in namespace "${server.namespace}" ` +
          `(K8s API ${code})`
        hccLogger.error(
          'Access denied reading Secret in namespace (K8s API). McpServer will be failed closed.',
          {
            scope: '[Reconciler]',
            resourceName: secretName,
            namespace: server.namespace,
            code,
            name: server.name,
          }
        )
        return { ok: false, reason: 'SecretAccessDenied', message }
      }
      const errMsg = error instanceof Error ? error.message : String(error)
      hccLogger.error('Failed to read secret', {
        scope: '[Reconciler]',
        resourceName: secretName,
        name: server.name,
        err: error,
      })
      return {
        ok: false,
        reason: 'ReadError',
        message: `Failed to read Secret "${secretName}": ${errMsg}`,
        transient: isTransientKubernetesFailure(error),
      }
    }

    const data = secret.data || {}
    const revision = createHash('sha256')
      .update(canonicalStringify(data as Record<string, unknown>))
      .digest('hex')

    for (const keyMapping of server.spec.envSecret.keys) {
      if (!(keyMapping.secretKey in data)) {
        const message =
          `Secret "${secretName}" is missing required key "${keyMapping.secretKey}" ` +
          `(needed for env var ${keyMapping.envVar})`
        hccLogger.error('Secret is missing required key (needed for env var) in McpServer', {
          scope: '[Reconciler]',
          resourceName: secretName,
          entryName: keyMapping.secretKey,
          envVar: keyMapping.envVar,
          name: server.name,
        })
        return { ok: false, reason: 'SecretMissingKey', message }
      }
    }

    hccLogger.info('Secret validated for McpServer', {
      scope: '[Reconciler]',
      resourceName: secretName,
      name: server.name,
    })
    return { ok: true, revision }
  }

  // ─── Resource Builders ──────────────────────────────────────────────

  // ─── Remote Egress Proxy ─────────────────────────────────────────

  /**
   * Check if this McpServer is a remote egress proxy (has spec.remote.baseUrl).
   */
  private isRemote(server: McpServerCRD): boolean {
    return !!server.spec.remote?.baseUrl
  }

  /**
   * Build nginx.conf ConfigMap for a remote MCP egress proxy.
   * Generates an nginx reverse proxy config that forwards to the external baseUrl.
   */
  /**
   * Validate and sanitize remote baseUrl to prevent SSRF and nginx.conf injection.
   * Returns safe URL reconstructed from parsed components.
   */
  private sanitizeRemoteUrl(rawUrl: string): {
    safeUrl: string
    host: string
    hostname: string
    port: string
    path: string
    search: string
  } {
    const parsed = new URL(rawUrl) // throws on malformed — no silent fallback
    if (parsed.protocol !== 'https:') {
      throw new Error(`remote.baseUrl must use HTTPS (got ${parsed.protocol})`)
    }
    // A trailing dot is the DNS root form of the same name: `svc.cluster.local.`
    // resolves exactly like `svc.cluster.local`. Every check below compares
    // strings (`endsWith`, `===`, the private-range prefix test), so the dotted
    // form would otherwise slip past the internal-service and private-range
    // guards. Canonicalize before any check, and write the canonical name back
    // into the parsed URL so `host`, `origin`, `safeUrl` and the rendered
    // `server` / `proxy_ssl_name` / Host header all use it.
    const parsedHostname = parsed.hostname
    const hostWithoutTrailingDots = parsedHostname.replace(/\.+$/, '')
    if (hostWithoutTrailingDots !== parsedHostname && hostWithoutTrailingDots !== '') {
      parsed.hostname = hostWithoutTrailingDots
    }
    // The WHATWG hostname setter re-parses its input: writing a numeric IPv4
    // spelling such as `0x7f.0.0.1` back into the URL can yield `127.0.0.1`.
    // Re-read the hostname after canonicalization so every check and every
    // rendered component use the same final value; the pre-setter string could
    // validate one host while the URL renders another.
    const host = parsed.hostname
    if (host === '') {
      throw new Error('remote.baseUrl must include a hostname')
    }
    // The setter is ignored when the dot-stripped name has a numeric last label
    // that is not a valid IPv4 address (`foo.0x10`, `example.123`): the re-read
    // hostname then still ends in a dot and would render a `server` name NGINX
    // cannot resolve (a 502 at runtime, not a bypass — this class cannot spell
    // `.svc`, `.local` or `kubernetes.default`). Reject it rather than render
    // it. Comparing against the stripped string instead would also fire on the
    // legitimate canonicalization (`0x7f.0.0.1..` reads back as `127.0.0.1`),
    // so the guard is the surviving dot itself. The error does not echo the
    // hostname.
    if (host.endsWith('.')) {
      throw new Error('remote.baseUrl hostname must not end with a trailing dot')
    }
    // Block IP-literal URLs entirely (IPv4 and IPv6) — require DNS hostnames only
    // This prevents IPv6 SSRF bypasses (::1, ::ffff:7f00:1, fd00::, etc.)
    const bareHost = host.replace(/^\[|\]$/g, '')
    if (/^[\d.:[\]]+$/.test(bareHost) || bareHost.includes(':')) {
      throw new Error(`remote.baseUrl must use a DNS hostname, not an IP address: ${host}`)
    }
    // The hostname is rendered unquoted in `server`, `proxy_ssl_name`,
    // `proxy_redirect` and the Host header, where `;` ends the directive and
    // `$name` is an NGINX variable. The CRD schema already limits it to
    // [a-zA-Z0-9._-]; repeat that here so the renderer does not depend on
    // admission. The error does not echo the hostname.
    if (!REMOTE_HOSTNAME_RE.test(host)) {
      throw new Error(
        'remote.baseUrl hostname contains a forbidden character (allowed: a-z, 0-9, ".", "-", "_")'
      )
    }
    // Block internal cluster services (SSRF prevention)
    if (
      host.endsWith('.svc.cluster.local') ||
      host.endsWith('.svc') ||
      host === 'kubernetes.default'
    ) {
      throw new Error(`remote.baseUrl must not point to internal cluster services: ${host}`)
    }
    // Block RFC1918, link-local, loopback (defense in depth for edge cases)
    const PRIVATE_IP = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.|169\.254\.|0\.)/
    if (PRIVATE_IP.test(host)) {
      throw new Error(`remote.baseUrl must not point to private/reserved IP ranges: ${host}`)
    }
    // Defense in depth for the generated NGINX directive: the query is rendered
    // unquoted in `proxy_pass`/`proxy_redirect`, so only complete placeholders
    // with environment-variable names may remain dynamic. The URL parser strips TAB/CR/LF and
    // percent-encodes spaces and other control characters, so in practice this
    // rejects `$`, braces, `\` and `;` outside a complete placeholder; undeclared
    // names are rejected below. The error does not echo the query.
    const queryWithoutPlaceholders = parsed.search.replace(QUERY_PLACEHOLDER_RE, '')
    if (/[\\;{}$\u0000-\u0020]/.test(queryWithoutPlaceholders)) {
      throw new Error(
        'remote.baseUrl query contains an invalid placeholder or forbidden character; ' +
          'query placeholders must use ${NAME} with NAME matching [A-Za-z_][A-Za-z0-9_]*'
      )
    }
    // The path is rendered unquoted in `location`, `proxy_pass` and
    // `proxy_redirect`, where NGINX expands `$name` as a variable and a `;`
    // ends the directive. The URL parser percent-encodes spaces and braces in
    // the path and turns `\` into `/`, so in practice this rejects `$` and `;`;
    // the rest of the class matches the query check. The error does not echo
    // the path.
    if (/[\\;{}$\u0000-\u0020]/.test(parsed.pathname)) {
      throw new Error(
        'remote.baseUrl path contains a forbidden character ($, ;, \\, braces or whitespace)'
      )
    }
    // Reconstruct safe URL from parsed components (strips injected chars like newlines)
    const path = parsed.pathname
    const safeUrl = parsed.origin + path + parsed.search
    return {
      safeUrl,
      host: parsed.host,
      hostname: parsed.hostname,
      port: parsed.port || '443',
      path,
      search: parsed.search,
    }
  }

  /**
   * Codex P0 fix (PR #101): sanitize + validate authHeaders from the McpServer CRD
   * before emitting them as nginx `proxy_set_header` lines. Prevents nginx config
   * injection (breakouts from the quoted string) and HTTP header smuggling.
   *
   * Returns a safe { header, valueTemplate } tuple with the valueTemplate already
   * escaped for nginx double-quoted string context, or null if the entry is
   * rejected (a warning is emitted describing why).
   */
  private sanitizeAuthHeader(h: {
    header: string
    valueTemplate: string
  }): { header: string; valueTemplate: string } | null {
    // Validate header name — HTTP token chars only (RFC 7230 subset we allow).
    if (!HEADER_NAME_RE.test(h.header)) {
      hccLogger.warn('Rejecting authHeader with invalid name', {
        scope: '[HCC]',
        header: h.header.slice(0, 32),
      })
      return null
    }
    // Bound the value length so a pathological CRD cannot blow up the ConfigMap.
    if (h.valueTemplate.length > MAX_AUTH_HEADER_VALUE_LENGTH) {
      hccLogger.warn('Rejecting authHeader value too long for header', {
        scope: '[HCC]',
        header: h.header,
      })
      return null
    }
    // CR/LF/NUL allow HTTP request smuggling and nginx directive injection.
    if (/[\r\n\0]/.test(h.valueTemplate)) {
      hccLogger.warn('Rejecting authHeader with CR/LF/NUL in value for header', {
        scope: '[HCC]',
        header: h.header,
      })
      return null
    }
    // A valueTemplate must not read a variable the platform owns.
    // `${NAME}` is resolved by envsubst from the proxy container's own
    // environment and bare `$NAME` is read by NGINX as its own variable, so
    // either form would send the container's PATH or a platform resolver value
    // upstream instead of the operator's Secret. Warn with the header and the
    // placeholder name only: the template value may be the credential.
    for (const match of h.valueTemplate.matchAll(TEMPLATE_ENV_REFERENCE_RE)) {
      const name = match[1] ?? match[2]
      if (isPlatformOwnedTemplateName(name)) {
        hccLogger.warn('Rejecting authHeader that references a platform-owned variable', {
          scope: '[HCC]',
          header: h.header,
          envVar: name,
        })
        return null
      }
    }
    // Escape backslashes (first, to avoid double-escaping) then double quotes so
    // the value is safe inside nginx's `"..."` string context.
    const escaped = h.valueTemplate.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return { header: h.header, valueTemplate: escaped }
  }

  private buildNginxConfigMap(server: McpServerCRD): k8s.V1ConfigMap {
    const {
      host: upstreamHost,
      hostname: upstreamHostname,
      port: upstreamPort,
      path: upstreamPath,
      search: upstreamSearch,
    } = this.sanitizeRemoteUrl(server.spec.remote!.baseUrl)
    // A declared query placeholder is the only dynamic name envsubst can fill.
    // An undeclared name survives into the rendered config, where NGINX resolves
    // it case-insensitively as one of its own variables (for example
    // ${HTTP_AUTHORIZATION}); reject it here, with an error that never echoes the
    // query. The comparison is exact and case-sensitive, like envsubst's.
    //
    // Only names whose container value the CRD controls count as declared. A
    // spec.env entry sanitizeCrdSpec strips (compared in uppercase, like that
    // strip) would otherwise pass this check and be filled by envsubst from the
    // container's own environment, sending that value (for example the cluster
    // API address) to the external upstream. buildDeployment does not filter
    // envSecret today — it emits every key as a secretKeyRef, and the producer
    // filter is tracked separately (#1281, subset of #1246) — so this consumer
    // check cannot rely on a producer strip: it excludes exact platform-owned
    // envSecret names here instead. Matching is exact, like envsubst's: a
    // distinct-case envSecret name is a different variable and does count.
    // Exact-case KUBERNETES_* names never reach this check: the loop below
    // rejects them outright before declared-ness is consulted.
    const declaredEnvNames = new Set([
      ...(server.spec.env ?? [])
        .map(entry => entry.name)
        .filter(name => !FORBIDDEN_CONTAINER_ENV.has(name.toUpperCase())),
      ...(server.spec.envSecret?.keys ?? [])
        .map(key => key.envVar)
        .filter(name => !isPlatformOwnedTemplateName(name)),
    ])
    for (const match of upstreamSearch.matchAll(QUERY_PLACEHOLDER_RE)) {
      // An exact-case KUBERNETES_* name is rejected outright, however it was
      // declared: the spec.env strip enumerates only two family members, so
      // a surviving literal would otherwise count as declared above, and
      // whether an explicit entry shadows a kubelet-injected value must not
      // decide what envsubst sends upstream. The error names the
      // placeholder only; it never echoes the query.
      if (match[1].startsWith('KUBERNETES_')) {
        throw new Error(
          `remote.baseUrl query placeholder \${${match[1]}} names a reserved Kubernetes service variable`
        )
      }
      if (PLATFORM_OWNED_PROXY_ENV.has(match[1])) {
        throw new Error(
          `remote.baseUrl query placeholder \${${match[1]}} names an egress proxy variable the platform sets`
        )
      }
      if (!declaredEnvNames.has(match[1])) {
        throw new Error(
          `remote.baseUrl query placeholder \${${match[1]}} is not declared in spec.env or spec.envSecret` +
            ' (spec.env names HCC strips as forbidden and envSecret names the platform owns do not count)'
        )
      }
    }
    const transportPort = server.spec.transport.port || 3000

    // Codex P1 fix (PR #101): forward credential secrets as upstream auth headers.
    // Each authHeader produces a `proxy_set_header` line; ${VAR} placeholders in
    // valueTemplate are resolved at pod startup by Clerum's nginx egress proxy
    // /etc/nginx/templates/ envsubst (env vars from envSecret are already mounted
    // into the egress-proxy container by buildDeployment).
    //
    // Codex P0 fix (PR #101): each entry is sanitized + validated via
    // sanitizeAuthHeader() before emission so an operator-authored CRD cannot
    // break out of the quoted string to inject arbitrary nginx config, and
    // cannot smuggle HTTP headers via CR/LF.
    const sanitizedAuthHeaders = (server.spec.remote!.authHeaders ?? [])
      .map(h => this.sanitizeAuthHeader(h))
      .filter((h): h is { header: string; valueTemplate: string } => h !== null)
    const authHeaderLines = sanitizedAuthHeaders
      .map(h => `        proxy_set_header ${h.header} "${h.valueTemplate}";`)
      .join('\n')

    // ── D-2 Authorization precedence/clearing ──
    // Exactly one Authorization directive is emitted, by precedence, because the
    // security decision here is non-obvious:
    //   oauth (and no static Authorization) → passthrough the per-user Bearer that
    //                                          mcp-host injects ($http_authorization);
    //   authHeaders declares Authorization  → emit nothing here — the operator's
    //                                          static credential (already rendered by
    //                                          authHeaderLines) wins;
    //   otherwise (static remote)           → clear it ("") so a static remote never
    //                                          forwards an incoming Authorization by accident.
    // An oauth server that also statically pins Authorization is a contradiction:
    // the static value would shadow the per-user Bearer. Reject the reconcile.
    //
    // Two different detections on purpose:
    //   - CONFLICT (oauth) is keyed on the RAW authHeaders: an oauth server must not
    //     declare Authorization at all, even a malformed value that sanitization would
    //     drop — otherwise the reject could be bypassed by injecting a bad value.
    //   - The clear-vs-operator-wins decision is keyed on the SANITIZED/EMITTED set:
    //     if the operator's Authorization entry was dropped by sanitizeAuthHeader (bad
    //     name/length/CR-LF-NUL/platform-owned reference), no static line is
    //     rendered, so we must still CLEAR — keying this on the raw list would leave
    //     the incoming Authorization forwarded.
    const isOAuth = server.spec.auth?.type === 'oauth'
    const rawDeclaresAuthorizationHeader = (server.spec.remote!.authHeaders ?? []).some(
      h => h.header.toLowerCase() === 'authorization'
    )
    const emitsAuthorizationHeader = sanitizedAuthHeaders.some(
      h => h.header.toLowerCase() === 'authorization'
    )
    if (isOAuth && rawDeclaresAuthorizationHeader) {
      hccLogger.error(
        'Rejecting remote reconcile: oauth server pins a static Authorization header',
        {
          scope: '[Reconciler]',
          mcpServer: server.name,
          namespace: server.namespace,
        }
      )
      throw new Error(
        `remote MCP server "${server.name}" uses auth.type 'oauth' but also declares a static ` +
          'Authorization header in spec.remote.authHeaders; the per-user Bearer must pass through — ' +
          'remove the Authorization entry'
      )
    }
    const authorizationDirective = isOAuth
      ? '        proxy_set_header Authorization $http_authorization;'
      : emitsAuthorizationHeader
        ? ''
        : '        proxy_set_header Authorization "";'
    const authorizationBlock = authorizationDirective
      ? `\n        # ── Authorization precedence (D-2): ${
          isOAuth
            ? 'passthrough the per-user Bearer'
            : 'clear — a static remote never forwards Authorization'
        } ──\n${authorizationDirective}\n`
      : ''

    const nginxConf = `# Auto-generated by Clerum HCC for remote MCP server: ${server.name}
# Stored as .conf.template; Clerum's nginx egress proxy runs envsubst at startup.
# The resolver name is deliberately bare (unbraced): the image exports
# NGINX_LOCAL_RESOLVERS from 15-local-resolvers.envsh, and envsubst substitutes
# the bare form with the same value.
resolver $NGINX_LOCAL_RESOLVERS ipv6=off;
upstream remote_upstream {
    zone remote_upstream 64k;
    server ${upstreamHostname}:${upstreamPort} resolve;
}

server {
    listen ${transportPort};

    # Mirror the upstream endpoint path locally so nginx URI replacement keeps
    # the remote endpoint path exactly once.
    location ${upstreamPath} {
        proxy_pass https://remote_upstream${upstreamPath}${upstreamSearch};
        proxy_redirect https://${upstreamHost}${upstreamPath}${upstreamSearch} ${upstreamPath};
        proxy_set_header Host ${upstreamHost};
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
${authHeaderLines ? '\n        # ── Credential auth headers (envsubst-resolved) ──\n' + authHeaderLines + '\n' : ''}${authorizationBlock}
        # SSE/streaming support
        proxy_buffering off;
        proxy_cache off;
        proxy_connect_timeout 10s;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        chunked_transfer_encoding on;

        # TLS to upstream
        proxy_ssl_verify on;
        proxy_ssl_server_name on;
        proxy_ssl_name ${upstreamHostname};
        proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
        # nginx defaults proxy_ssl_verify_depth to 1, which only admits a chain
        # with a single untrusted intermediate. CAs mid-root-rollover serve a
        # chain that reaches a trusted anchor through a cross-signed root, so the
        # leaf sits two intermediates below the trust store: Let's Encrypt via
        # "Root YE"/"Root YR" (cross-signed by ISRG Root X2/X1) and Microsoft via
        # "Microsoft TLS ECC Root G2" (cross-signed by MS ECC Root 2017). At depth
        # 1 nginx rejects those with "(20:unable to get local issuer certificate)"
        # even though the CA bundle is complete — it looks like a missing root but
        # is purely the depth cap. Raising the depth keeps verification fully on.
        proxy_ssl_verify_depth 3;
    }

    # Health check endpoint
    location /health {
        return 200 'ok';
        add_header Content-Type text/plain;
    }
}`

    const labels: Record<string, string> = {
      app: server.name,
      [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
      [MCPSERVER_LABEL]: server.name,
      'clerum.io/component': 'egress-proxy',
    }

    return {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: `${server.name}-nginx-conf`,
        namespace: server.namespace,
        labels,
        ...(server.uid && {
          ownerReferences: [
            {
              apiVersion: 'clerum.io/v1alpha1',
              kind: 'McpServer',
              name: server.name,
              uid: server.uid,
              controller: true,
              blockOwnerDeletion: true,
            },
          ],
        }),
      },
      data: {
        // Stored as .conf.template so Clerum's nginx egress proxy runs envsubst at
        // startup, resolving ${VAR} placeholders from env (sourced from envSecret).
        'default.conf.template': nginxConf,
      },
    }
  }

  /**
   * Ensure ConfigMap exists and is up to date (create or replace).
   */
  private async ensureConfigMap(
    server: McpServerCRD,
    isCurrent: () => boolean = () => true,
    onWriteAttempt?: () => void
  ): Promise<void> {
    const cm = this.buildNginxConfigMap(server)
    const name = `${server.name}-nginx-conf`
    const namespace = server.namespace
    await ensureResource({
      mutationAllowed: isCurrent,
      read: () =>
        observeExistenceRead('ConfigMap', () =>
          this.coreApi.readNamespacedConfigMap({ name, namespace })
        ),
      create: async () => {
        onWriteAttempt?.()
        await observeCreate('ConfigMap', () =>
          this.coreApi.createNamespacedConfigMap({ namespace, body: cm })
        )
        hccLogger.info('nginx ConfigMap created', {
          scope: '[Reconciler]',
          configMap: name,
          namespace,
        })
      },
      converge: read =>
        replaceWithConflictRetry({
          description: `nginx ConfigMap "${name}"`,
          logPrefix: '[Reconciler]',
          body: cm,
          mergeExisting: preserveObjectAnnotations,
          isUpToDate: configMapMatchesDesired,
          mutationAllowed: isCurrent,
          read,
          replace: body => {
            onWriteAttempt?.()
            return this.coreApi.replaceNamespacedConfigMap({ name, namespace, body })
          },
        }),
      onSkipped: () => createsTotal.inc({ kind: 'ConfigMap', outcome: 'skipped' }),
    })
  }

  /**
   * Build a Deployment manifest for an McpServer.
   */
  /**
   * Sanitize CRD spec fields to prevent developer-supplied CRDs from
   * influencing platform-controlled deployment behavior.
   *
   * Policy: the platform ALWAYS wins. CRD fields that could escalate
   * privileges, override security, or DoS the cluster are stripped or
   * overridden with platform defaults.
   */
  private sanitizeCrdSpec(server: McpServerCRD): void {
    // ── CRITICAL: imagePullPolicy — platform decides, not the CRD ──
    // Remove CRD-supplied value; buildDeployment uses config.mcpServerImagePullPolicy
    delete server.spec.imagePullPolicy

    // ── CRITICAL: prevent root execution ──
    if (server.spec.security) {
      if (server.spec.security.runAsUser !== undefined && server.spec.security.runAsUser < 1) {
        hccLogger.warn('McpServer: runAsUser rejected (must be >= 1)', {
          scope: '[Security]',
          name: server.name,
          runAsUser: server.spec.security.runAsUser,
        })
        server.spec.security.runAsUser = 1000
      }
      if (server.spec.security.runAsGroup !== undefined && server.spec.security.runAsGroup < 1) {
        hccLogger.warn('McpServer: runAsGroup rejected (must be >= 1)', {
          scope: '[Security]',
          name: server.name,
          runAsGroup: server.spec.security.runAsGroup,
        })
        server.spec.security.runAsGroup = 1000
      }
      if (server.spec.security.fsGroup !== undefined && server.spec.security.fsGroup < 1) {
        hccLogger.warn('McpServer: fsGroup rejected (must be >= 1)', {
          scope: '[Security]',
          name: server.name,
          fsGroup: server.spec.security.fsGroup,
        })
        server.spec.security.fsGroup = 1000
      }

      // ── CRITICAL: strip dangerous capabilities ──
      if (server.spec.security.addCapabilities) {
        const original = server.spec.security.addCapabilities
        server.spec.security.addCapabilities = original.filter(cap => {
          if (!isWorkflowRecipeDefaultAllowedCapability(cap)) {
            hccLogger.warn('McpServer: capability stripped (forbidden)', {
              scope: '[Security]',
              name: server.name,
              capability: cap,
            })
            return false
          }
          return true
        })
      }
    }

    // ── HIGH: sanitize env vars — block dangerous names ──
    if (server.spec.env) {
      server.spec.env = server.spec.env.filter(e => {
        if (FORBIDDEN_CONTAINER_ENV.has(e.name.toUpperCase())) {
          hccLogger.warn('McpServer: env stripped (forbidden)', {
            scope: '[Security]',
            name: server.name,
            envVar: e.name,
          })
          return false
        }
        return true
      })
    }

    // ── MEDIUM: clamp resources to platform limits ──
    if (server.spec.resources) {
      const MAX_CPU = '4000m'
      const MAX_MEM = '8Gi'
      if (server.spec.resources.limits) {
        if (server.spec.resources.limits.cpu && parseInt(server.spec.resources.limits.cpu) > 4000) {
          server.spec.resources.limits.cpu = MAX_CPU
        }
        if (
          server.spec.resources.limits.memory &&
          parseInt(server.spec.resources.limits.memory) > 8192
        ) {
          server.spec.resources.limits.memory = MAX_MEM
        }
      }
    }
  }

  private buildDeployment(server: McpServerCRD, credentialsRevision = ''): k8s.V1Deployment {
    // ── Platform hardening: sanitize an ephemeral copy before building PodSpec ──
    // The caller retains this object as the LIST -> WATCH desired-state cache.
    // Mutating it here makes a later status-only watch event look like a
    // user-driven spec revision, which invalidates the authoritative policy
    // revocation marker during startup. Sanitization remains mandatory for the
    // generated PodSpec, but must never rewrite the observed CRD inventory.
    server = structuredClone(server)
    this.sanitizeCrdSpec(server)

    const transportPort = server.spec.transport.port || 3000
    const isStdio = server.spec.transport.type === 'stdio'
    const isRemote = this.isRemote(server)
    const healthCheckPort = server.spec.healthCheck?.port

    // --- Env vars ---
    const env: k8s.V1EnvVar[] = []

    // Env vars derived from CRD fields via envMapping
    const mapping = server.spec.envMapping
    if (mapping) {
      if (mapping.transport) {
        env.push({ name: mapping.transport, value: 'http' })
      }
      if (mapping.httpHost) {
        env.push({ name: mapping.httpHost, value: '0.0.0.0' })
      }
      if (mapping.httpPort) {
        env.push({ name: mapping.httpPort, value: String(transportPort) })
      }
      if (mapping.healthCheckHost) {
        env.push({ name: mapping.healthCheckHost, value: '0.0.0.0' })
      }
      if (mapping.healthCheckPort && healthCheckPort) {
        env.push({ name: mapping.healthCheckPort, value: String(healthCheckPort) })
      }

      const sc = server.spec.serverConfig
      if (mapping.readOnly && sc?.readOnly !== undefined) {
        env.push({ name: mapping.readOnly, value: String(sc.readOnly) })
      }
      if (mapping.loggers && sc?.loggers) {
        env.push({ name: mapping.loggers, value: sc.loggers })
      }
      if (mapping.telemetry && sc?.telemetry) {
        env.push({ name: mapping.telemetry, value: sc.telemetry })
      }
    }

    // Additional plain env vars from CRD (server-specific extras)
    if (server.spec.env) {
      for (const e of server.spec.env) {
        env.push({ name: e.name, value: e.value })
      }
    }

    // Secret-backed env vars
    if (server.spec.envSecret) {
      for (const keyMapping of server.spec.envSecret.keys) {
        env.push({
          name: keyMapping.envVar,
          valueFrom: {
            secretKeyRef: {
              name: server.spec.envSecret.name,
              key: keyMapping.secretKey,
            },
          },
        })
      }
    }

    // Remote servers: ensure authHeaders ${VAR} placeholders have env vars
    // defined, even when credentials are optional and envSecret is absent.
    // Without this, nginx envsubst fails with "unknown variable" on startup.
    if (isRemote && server.spec.remote?.authHeaders) {
      const definedVars = new Set(env.map(e => e.name))
      for (const ah of server.spec.remote.authHeaders) {
        const matches = ah.valueTemplate.match(/\$\{(\w+)\}/g)
        if (!matches) continue
        for (const m of matches) {
          const varName = m.slice(2, -1)
          // A header dropped by sanitizeAuthHeader must not still add an entry
          // for a name the platform owns: a backfilled PATH='' would replace the
          // container PATH, and no CRD entry may claim a platform-owned name,
          // including an exact-case KUBERNETES_* service name. Only braced
          // references are scanned here; a bare $NAME gets no entry.
          // Distinct-case names are ordinary and do backfill: note a spec.env
          // `Path` entry was already stripped above by the uppercase strip,
          // so its backfilled empty value is what the header renders unless
          // envSecret declares `Path`.
          if (isPlatformOwnedTemplateName(varName)) continue
          if (!definedVars.has(varName)) {
            env.push({ name: varName, value: '' })
            definedVars.add(varName)
          }
        }
      }
    }

    if (isRemote) {
      env.push({ name: 'NGINX_ENTRYPOINT_LOCAL_RESOLVERS', value: '1' })
      // 20-envsubst-on-templates.sh substitutes only the names matching
      // NGINX_ENVSUBST_FILTER. A CRD- or Secret-supplied filter that excludes a
      // declared placeholder would leave ${NAME} in the rendered config, where
      // NGINX resolves it as one of its own variables. An empty filter means
      // every defined name, and appending it last wins over every env source.
      env.push({ name: 'NGINX_ENVSUBST_FILTER', value: '' })
    }

    // --- Ports ---
    const ports: k8s.V1ContainerPort[] = [
      { name: 'http', containerPort: transportPort, protocol: 'TCP' },
    ]
    if (healthCheckPort) {
      ports.push({ name: 'healthcheck', containerPort: healthCheckPort, protocol: 'TCP' })
    }

    // --- Probes ---
    const probePort = healthCheckPort ? 'healthcheck' : 'http'

    // --- Resources ---
    let resources: k8s.V1ResourceRequirements | undefined
    if (server.spec.resources) {
      resources = {}
      if (server.spec.resources.requests) {
        resources.requests = {}
        if (server.spec.resources.requests.memory)
          resources.requests['memory'] = server.spec.resources.requests.memory
        if (server.spec.resources.requests.cpu)
          resources.requests['cpu'] = server.spec.resources.requests.cpu
      }
      if (server.spec.resources.limits) {
        resources.limits = {}
        if (server.spec.resources.limits.memory)
          resources.limits['memory'] = server.spec.resources.limits.memory
        if (server.spec.resources.limits.cpu)
          resources.limits['cpu'] = server.spec.resources.limits.cpu
      }
    }

    // --- Labels ---
    const labels: Record<string, string> = {
      app: server.name,
      [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
      [MCPSERVER_LABEL]: server.name,
    }
    const runAsUser = server.spec.security?.runAsUser ?? 1000
    const runAsGroup = server.spec.security?.runAsGroup ?? runAsUser
    const hardenedContainerSecurityContext: k8s.V1SecurityContext = {
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      runAsUser,
      runAsGroup,
      capabilities: { drop: ['ALL'] },
      seccompProfile: { type: 'RuntimeDefault' },
    }

    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: server.name,
        namespace: server.namespace,
        labels,
        // G5: ownerRef to McpServer CRD for garbage collection
        ...(server.uid && {
          ownerReferences: [
            {
              apiVersion: 'clerum.io/v1alpha1',
              kind: 'McpServer',
              name: server.name,
              uid: server.uid,
              controller: true,
              blockOwnerDeletion: true,
            },
          ],
        }),
      },
      spec: {
        replicas: 1,
        selector: {
          matchLabels: { app: server.name },
        },
        template: {
          metadata: {
            labels,
            // Issue #223: rotating a credential changes this digest, which
            // changes the pod template, which is what makes Kubernetes roll the
            // pod. Omitted when there is no envSecret — an annotation with an
            // empty value would be one more field to drift on for connectors
            // that have no credentials at all.
            ...(credentialsRevision && {
              annotations: { [CREDENTIALS_REVISION_ANNOTATION]: credentialsRevision },
            }),
          },
          spec: {
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            // G1: Apply security context from McpServer CRD spec
            securityContext: {
              runAsNonRoot: true,
              runAsUser,
              runAsGroup,
              seccompProfile: { type: 'RuntimeDefault' },
              ...(server.spec.security?.fsGroup !== undefined && {
                fsGroup: server.spec.security.fsGroup,
              }),
            },
            // G6: Apply imagePullSecrets from McpServer CRD spec
            // Codex P2 fix (PR #101): CRD schema mandates [{name: string}] per K8s
            // LocalObjectReference; producers (mcpDelegation, registry install) now
            // normalize to objects, so we pass through directly without double-wrapping.
            ...(server.spec.imagePullSecrets?.length
              ? {
                  imagePullSecrets: server.spec.imagePullSecrets,
                }
              : {}),
            initContainers:
              isStdio && !isRemote
                ? [
                    {
                      name: 'copy-mcp-app',
                      image: server.spec.image,
                      imagePullPolicy: config.mcpServerImagePullPolicy,
                      command: [
                        'sh',
                        '-c',
                        'cp -r /app/* /mcp-bin/ 2>/dev/null; cp -r /mcp-app/* /mcp-bin/ 2>/dev/null; true',
                      ],
                      securityContext: hardenedContainerSecurityContext,
                      volumeMounts: [{ name: 'mcp-bin', mountPath: '/mcp-bin' }],
                    },
                  ]
                : undefined,
            containers: [
              // Remote egress proxy: nginx container with ConfigMap mount
              ...(isRemote
                ? [
                    {
                      name: 'egress-proxy',
                      image: config.egressProxyImage,
                      imagePullPolicy: 'IfNotPresent' as const,
                      ports: [
                        { name: 'http', containerPort: transportPort, protocol: 'TCP' as const },
                      ],
                      env: env.length > 0 ? env : undefined,
                      // Codex P1 fix (PR #101): mount as templates so the nginx proxy
                      // entrypoint runs envsubst at startup and resolves ${VAR}
                      // placeholders in auth headers using env from envSecret.
                      volumeMounts: [
                        { name: 'nginx-conf', mountPath: '/etc/nginx/templates', readOnly: true },
                      ],
                      livenessProbe: {
                        httpGet: { path: '/health', port: transportPort as unknown as IntOrString },
                        initialDelaySeconds: 5,
                        periodSeconds: 15,
                      },
                      readinessProbe: {
                        httpGet: { path: '/health', port: transportPort as unknown as IntOrString },
                        initialDelaySeconds: 3,
                        periodSeconds: 10,
                      },
                      resources: {
                        requests: { memory: '32Mi', cpu: '25m' },
                        limits: { memory: '64Mi', cpu: '100m' },
                      },
                      securityContext: {
                        runAsNonRoot: true,
                        runAsUser: 101,
                        runAsGroup: 101,
                        capabilities: { drop: ['ALL'] },
                        allowPrivilegeEscalation: false,
                        seccompProfile: { type: 'RuntimeDefault' },
                      },
                    },
                  ]
                : []),
              // Local HTTP server (not stdio, not remote)
              ...(isStdio || isRemote
                ? []
                : [
                    {
                      name: 'mcp-server',
                      image: server.spec.image,
                      imagePullPolicy: config.mcpServerImagePullPolicy,
                      command: server.spec.command || undefined,
                      args: server.spec.args || undefined,
                      ports,
                      env: env.length > 0 ? env : undefined,
                      // G1: Per-container security context — capabilities.add must be at container level
                      securityContext: {
                        allowPrivilegeEscalation: false,
                        runAsNonRoot: true,
                        runAsUser,
                        runAsGroup,
                        seccompProfile: { type: 'RuntimeDefault' },
                        capabilities: {
                          drop: ['ALL'],
                          ...(server.spec.security?.addCapabilities?.length
                            ? { add: server.spec.security.addCapabilities }
                            : {}),
                        },
                      },
                      livenessProbe: {
                        tcpSocket: { port: probePort as IntOrString },
                        initialDelaySeconds: 10,
                        periodSeconds: 15,
                      },
                      readinessProbe: {
                        tcpSocket: { port: probePort as IntOrString },
                        initialDelaySeconds: 5,
                        periodSeconds: 10,
                      },
                      resources,
                    },
                  ]),
              ...(isStdio
                ? [
                    {
                      name: 'stdio-bridge',
                      image: config.stdioBridgeImage, // G10: configurable bridge image
                      imagePullPolicy: config.mcpServerImagePullPolicy,
                      env: [
                        {
                          name: 'STDIO_COMMAND',
                          value: (server.spec.command || ['/mcp-bin/mcp-server'])[0],
                        },
                        {
                          name: 'STDIO_ARGS',
                          value: JSON.stringify(
                            server.spec.args || (server.spec.command || []).slice(1)
                          ),
                        },
                        { name: 'BRIDGE_PORT', value: String(transportPort) },
                        ...env,
                      ],
                      ports: [{ name: 'http', containerPort: transportPort, protocol: 'TCP' }],
                      securityContext: hardenedContainerSecurityContext,
                      livenessProbe: {
                        httpGet: { path: '/health', port: transportPort as unknown as IntOrString },
                        initialDelaySeconds: 15,
                        periodSeconds: 15,
                      },
                      readinessProbe: {
                        httpGet: { path: '/health', port: transportPort as unknown as IntOrString },
                        initialDelaySeconds: 10,
                        periodSeconds: 10,
                      },
                      volumeMounts: [{ name: 'mcp-bin', mountPath: '/mcp-bin' }],
                      // G4: Independent resource limits for stdio-bridge sidecar
                      resources: {
                        requests: config.stdioBridgeResources.requests,
                        limits: config.stdioBridgeResources.limits,
                      },
                    },
                  ]
                : []),
            ],
            volumes: (() => {
              const v: k8s.V1Volume[] = []
              if (isStdio) v.push({ name: 'mcp-bin', emptyDir: {} })
              if (isRemote)
                v.push({ name: 'nginx-conf', configMap: { name: `${server.name}-nginx-conf` } })
              return v.length > 0 ? v : undefined
            })(),
          },
        },
      },
    }
  }

  /**
   * Build a Service manifest for an McpServer.
   */
  private buildService(server: McpServerCRD): k8s.V1Service {
    const transportPort = server.spec.transport.port || 3000

    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: server.name,
        namespace: server.namespace,
        labels: {
          app: server.name,
          [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
          [MCPSERVER_LABEL]: server.name,
        },
        // G5: ownerRef to McpServer CRD for garbage collection
        ...(server.uid && {
          ownerReferences: [
            {
              apiVersion: 'clerum.io/v1alpha1',
              kind: 'McpServer',
              name: server.name,
              uid: server.uid,
              controller: true,
              blockOwnerDeletion: true,
            },
          ],
        }),
      },
      spec: {
        type: 'ClusterIP',
        ports: [
          {
            port: transportPort,
            targetPort: 'http' as IntOrString,
            protocol: 'TCP',
            name: 'http',
          },
        ],
        selector: { app: server.name },
      },
    }
  }

  // ─── Reconciliation Actions ─────────────────────────────────────────

  /**
   * Ensure a Deployment exists and is up to date.
   */
  private async ensureDeployment(
    server: McpServerCRD,
    credentialsRevision = '',
    isCurrent: () => boolean = () => true,
    onWriteAttempt?: () => void
  ): Promise<ResourceApplyResult> {
    const deployment = this.buildDeployment(server, credentialsRevision)

    return ensureResource({
      mutationAllowed: isCurrent,
      read: () =>
        observeExistenceRead('Deployment', () =>
          this.appsApi.readNamespacedDeployment({
            name: server.name,
            namespace: server.namespace,
          })
        ),
      create: async () => {
        onWriteAttempt?.()
        this.forgetRolloutVerdict(server.name)
        await observeCreate('Deployment', () =>
          this.appsApi.createNamespacedDeployment({
            namespace: server.namespace,
            body: deployment,
          })
        )
        hccLogger.info('Deployment created', {
          scope: '[Reconciler]',
          deployment: server.name,
          namespace: server.namespace,
        })
      },
      converge: read =>
        replaceWithConflictRetry({
          description: `Deployment "${server.name}"`,
          logPrefix: '[Reconciler]',
          body: deployment,
          mergeExisting: preserveDeploymentAnnotations,
          isUpToDate: deploymentMatchesDesired,
          read,
          replace: body => {
            onWriteAttempt?.()
            return this.appsApi.replaceNamespacedDeployment({
              name: server.name,
              namespace: server.namespace,
              body,
            })
          },
          mutationAllowed: isCurrent,
        }),
      onSkipped: () => createsTotal.inc({ kind: 'Deployment', outcome: 'skipped' }),
    })
  }

  /**
   * Ensure a Service exists and is up to date.
   */
  private async ensureService(
    server: McpServerCRD,
    isCurrent: () => boolean = () => true,
    onWriteAttempt?: () => void
  ): Promise<void> {
    const service = this.buildService(server)

    await ensureResource({
      mutationAllowed: isCurrent,
      read: () =>
        observeExistenceRead('Service', () =>
          this.coreApi.readNamespacedService({
            name: server.name,
            namespace: server.namespace,
          })
        ),
      create: () => {
        onWriteAttempt?.()
        return observeCreate('Service', () =>
          this.coreApi.createNamespacedService({
            namespace: server.namespace,
            body: service,
          })
        )
      },
      converge: read =>
        replaceWithConflictRetry({
          description: `Service "${server.name}"`,
          logPrefix: '[Reconciler]',
          body: service,
          mergeExisting: preserveServiceAssignedFields,
          isUpToDate: serviceMatchesDesired,
          read,
          replace: body => {
            onWriteAttempt?.()
            return this.coreApi.replaceNamespacedService({
              name: server.name,
              namespace: server.namespace,
              body,
            })
          },
          mutationAllowed: isCurrent,
        }),
      onSkipped: () => createsTotal.inc({ kind: 'Service', outcome: 'skipped' }),
    })
  }

  /**
   * Delete HCC-owned Deployment, Service, and remote ConfigMap for an McpServer.
   * Name matches are not enough: WRC-owned `managed:false` runtimes can share
   * names with McpServer CRDs, so every delete verifies HCC ownership labels.
   */
  private async deleteResources(
    name: string,
    namespace: string,
    deleteAllowed?: () => Promise<boolean>
  ): Promise<void> {
    const failures: unknown[] = []
    for (const cleanup of [
      () => this.deleteDeploymentIfHccOwned(name, namespace, deleteAllowed),
      () => this.deleteConfigMapIfHccOwned(`${name}-nginx-conf`, namespace, name, deleteAllowed),
      () => this.deleteServiceIfHccOwned(name, namespace, deleteAllowed),
    ]) {
      try {
        await cleanup()
      } catch (error) {
        failures.push(error)
      }
    }
    throwCleanupFailures(
      failures,
      `Failed to delete runtime Kubernetes resources for McpServer "${name}"`
    )
  }

  private isHccOwnedMcpResource(
    resource: { metadata?: { labels?: Record<string, string> } },
    serverName: string
  ): boolean {
    const labels = resource.metadata?.labels ?? {}
    return labels[MANAGED_BY_LABEL] === MANAGED_BY_VALUE && labels[MCPSERVER_LABEL] === serverName
  }

  private async deleteDeploymentIfHccOwned(
    name: string,
    namespace: string,
    deleteAllowed?: () => Promise<boolean>
  ): Promise<DeploymentDeleteOutcome> {
    let deployment: k8s.V1Deployment
    try {
      deployment = await this.appsApi.readNamespacedDeployment({ name, namespace })
    } catch (error: unknown) {
      if (getErrorCode(error) === 404) {
        hccLogger.info('Deployment already gone', { name })
        return 'gone'
      }
      hccLogger.error('Failed to read Deployment ownership', { name, err: error })
      throw error
    }

    if (!this.isHccOwnedMcpResource(deployment, name)) {
      hccLogger.warn('Skipping Deployment delete — not HCC-owned', { name })
      return 'foreign'
    }
    if (deleteAllowed && !(await deleteAllowed())) return 'denied'

    try {
      await this.appsApi.deleteNamespacedDeployment({ name, namespace })
      hccLogger.info('Deleted Deployment', { name })
      return 'gone'
    } catch (error: unknown) {
      if (getErrorCode(error) === 404) {
        hccLogger.info('Deployment already gone', { name })
        return 'gone'
      }
      hccLogger.error('Failed to delete Deployment', { name, err: error })
      throw error
    }
  }

  /**
   * Delete leftover HCC-owned ConfigMap and Service after the Deployment
   * outcome is known. Does not write status.
   */
  private async deleteHccOwnedRuntimeSiblings(
    name: string,
    namespace: string,
    deleteAllowed?: () => Promise<boolean>
  ): Promise<void> {
    const siblingFailures: unknown[] = []
    for (const cleanup of [
      () => this.deleteConfigMapIfHccOwned(`${name}-nginx-conf`, namespace, name, deleteAllowed),
      () => this.deleteServiceIfHccOwned(name, namespace, deleteAllowed),
    ]) {
      try {
        await cleanup()
      } catch (error) {
        siblingFailures.push(error)
      }
    }
    throwCleanupFailures(
      siblingFailures,
      `Failed to delete runtime Kubernetes resources for McpServer "${name}"`
    )
  }

  /**
   * Withdraw an HCC-owned runtime (#606): once the Deployment is confirmed
   * gone, retire the poll, persist DeploymentReady=False/RuntimeNotDesired,
   * then finish sibling deletes. Sibling failure does not roll back the
   * retract. Retire before the retract write so an in-flight tick cannot
   * republish True after the retract PATCH commits but before the epoch
   * bumps. A foreign (WRC-owned) Deployment retires the window without
   * writing RuntimeNotDesired.
   */
  private async retractManagedRuntime(
    server: McpServerCRD,
    kind: RuntimeWithdrawKind,
    isCurrent: () => boolean
  ): Promise<RetractManagedRuntimeResult> {
    const name = server.name
    const namespace = server.namespace
    const deleteAllowed = async (): Promise<boolean> => isCurrent()
    let cleanupComplete = true
    const gatedDeleteAllowed = async (): Promise<boolean> => {
      const allowed = await deleteAllowed()
      if (!allowed) cleanupComplete = false
      return allowed
    }

    let deploymentOutcome: DeploymentDeleteOutcome
    try {
      deploymentOutcome = await this.deleteDeploymentIfHccOwned(name, namespace, deleteAllowed)
    } catch (error) {
      const failures: unknown[] = [error]
      for (const cleanup of [
        () => this.deleteConfigMapIfHccOwned(`${name}-nginx-conf`, namespace, name, deleteAllowed),
        () => this.deleteServiceIfHccOwned(name, namespace, deleteAllowed),
      ]) {
        try {
          await cleanup()
        } catch (siblingError) {
          failures.push(siblingError)
        }
      }
      throwCleanupFailures(
        failures,
        `Failed to delete runtime Kubernetes resources for McpServer "${name}"`
      )
      throw new Error(`Failed to delete runtime Kubernetes resources for McpServer "${name}"`)
    }

    switch (deploymentOutcome) {
      case 'denied':
        return {
          retracted: false,
          cleanupComplete: false,
          foreignRuntime: false,
          runtimeGone: false,
        }
      case 'foreign':
        this.retireReadinessWindow(name)
        await this.deleteHccOwnedRuntimeSiblings(name, namespace, gatedDeleteAllowed)
        return {
          retracted: false,
          cleanupComplete: cleanupComplete && isCurrent(),
          foreignRuntime: true,
          runtimeGone: false,
        }
      case 'gone':
        break
      default: {
        const _exhaustive: never = deploymentOutcome
        return _exhaustive
      }
    }

    this.retireReadinessWindow(name)
    const retractWrite = await this.writeStatusCondition(
      server,
      {
        type: 'DeploymentReady',
        status: 'False',
        reason: 'RuntimeNotDesired',
        message: runtimeNotDesiredMessage(kind),
      },
      isCurrent
    )
    const epoch = this.readinessRetirements.get(name)
    if (retractWrite === 'declined') {
      hccLogger.warn('Retract write declined', { name, kind, epoch, outcome: retractWrite })
    } else {
      hccLogger.info('Retracted managed runtime', { name, kind, epoch, outcome: retractWrite })
    }

    await this.deleteHccOwnedRuntimeSiblings(name, namespace, gatedDeleteAllowed)
    if (retractWrite === 'declined') {
      return {
        retracted: false,
        cleanupComplete: false,
        foreignRuntime: false,
        runtimeGone: true,
      }
    }
    return {
      retracted: true,
      cleanupComplete: cleanupComplete && isCurrent(),
      foreignRuntime: false,
      runtimeGone: true,
    }
  }

  private async deleteConfigMapIfHccOwned(
    configMapName: string,
    namespace: string,
    serverName: string,
    deleteAllowed?: () => Promise<boolean>
  ): Promise<void> {
    let configMap: k8s.V1ConfigMap
    try {
      configMap = await this.coreApi.readNamespacedConfigMap({ name: configMapName, namespace })
    } catch (error: unknown) {
      if (getErrorCode(error) === 404) {
        hccLogger.info('ConfigMap already gone', { scope: '[Reconciler]', name: configMapName })
      } else {
        hccLogger.error('Failed to read ConfigMap ownership', {
          scope: '[Reconciler]',
          name: configMapName,
          err: error,
        })
        throw error
      }
      return
    }

    if (!this.isHccOwnedMcpResource(configMap, serverName)) {
      hccLogger.warn('Skipping ConfigMap delete — not HCC-owned', {
        scope: '[Reconciler]',
        name: configMapName,
      })
      return
    }
    if (deleteAllowed && !(await deleteAllowed())) return

    try {
      await this.coreApi.deleteNamespacedConfigMap({ name: configMapName, namespace })
      hccLogger.info('Deleted nginx ConfigMap', { scope: '[Reconciler]', name: configMapName })
    } catch (error: unknown) {
      if (getErrorCode(error) === 404) {
        hccLogger.info('ConfigMap already gone', { scope: '[Reconciler]', name: configMapName })
      } else {
        hccLogger.error('Failed to delete ConfigMap', {
          scope: '[Reconciler]',
          name: configMapName,
          err: error,
        })
        throw error
      }
    }
  }

  private async deleteServiceIfHccOwned(
    name: string,
    namespace: string,
    deleteAllowed?: () => Promise<boolean>
  ): Promise<void> {
    let service: k8s.V1Service
    try {
      service = await this.coreApi.readNamespacedService({ name, namespace })
    } catch (error: unknown) {
      if (getErrorCode(error) === 404) {
        hccLogger.info('Service already gone', { scope: '[Reconciler]', name })
      } else {
        hccLogger.error('Failed to read Service ownership', {
          scope: '[Reconciler]',
          name,
          err: error,
        })
        throw error
      }
      return
    }

    if (!this.isHccOwnedMcpResource(service, name)) {
      hccLogger.warn('Skipping Service delete — not HCC-owned', { scope: '[Reconciler]', name })
      return
    }
    if (deleteAllowed && !(await deleteAllowed())) return

    try {
      await this.coreApi.deleteNamespacedService({ name, namespace })
      hccLogger.info('Deleted Service', { scope: '[Reconciler]', name })
    } catch (error: unknown) {
      if (getErrorCode(error) === 404) {
        hccLogger.info('Service already gone', { scope: '[Reconciler]', name })
      } else {
        hccLogger.error('Failed to delete Service', { scope: '[Reconciler]', name, err: error })
        throw error
      }
    }
  }

  private async deleteRuntimeResources(
    name: string,
    namespace: string,
    deleteAllowed?: () => Promise<boolean>
  ): Promise<boolean> {
    // A guarded no-op is incomplete even if authority returns before the
    // outer call settles. Ownership-based skips remain legitimate outcomes.
    let complete = true
    await this.deleteResources(
      name,
      namespace,
      deleteAllowed
        ? async () => {
            const allowed = await deleteAllowed()
            if (!allowed) complete = false
            return allowed
          }
        : undefined
    )
    return complete
  }

  // ─── CRD Status & Annotation Patching ──────────────────────────────

  /**
   * G2: Set `clerum.io/network-ready: "true"` annotation on McpServer CRD.
   * Completes the pre-deploy handshake so WRC knows NetworkPolicies are applied.
   */
  private async setNetworkReadyAnnotation(
    server: McpServerCRD,
    isCurrent: () => boolean = () => true
  ): Promise<void> {
    // Use merge-patch (plain object body) instead of JSON Patch (array body).
    // JSON Patch op:"add" on /metadata/annotations/<key> requires /metadata/annotations
    // to already exist — it fails with 422 when the CRD was created without annotations.
    // Merge-patch creates the map if absent. Errors are re-thrown so the caller (reconcile)
    // knows the handshake was not completed — WRC will time out and fail rather than proceed
    // silently without NetworkPolicies in place.
    if (!isCurrent()) return
    await this.customApi.patchNamespacedCustomObject(
      {
        group: 'clerum.io',
        version: 'v1alpha1',
        namespace: server.namespace,
        plural: 'mcpservers',
        name: server.name,
        body: {
          metadata: {
            annotations: {
              [NETWORK_READY_ANNOTATION]: 'true',
              // Issue #408: stamp the acked generation so WRC's waitForNetworkReady
              // can reject a stale ack from a previous generation.
              ...(typeof server.generation === 'number'
                ? { [NETWORK_READY_GENERATION_ANNOTATION]: String(server.generation) }
                : {}),
            },
          },
        },
      },
      {
        middleware: [k8s.setHeaderMiddleware('Content-Type', 'application/merge-patch+json')],
      }
    )
  }

  /**
   * G11: Update DeploymentReady on the McpServer status subresource.
   * The condition describes Deployment rollout. WRC does not watch this type;
   * it reads the `clerum.io/network-ready` annotation.
   */
  private async updateStatusConditions(
    server: McpServerCRD,
    deploymentReady: boolean,
    /**
     * Rollout numbers from readDeploymentRollout, appended to the failure
     * message so a stuck rollout reports WHAT is stuck (issue #223). Callers
     * that only know the verdict omit it.
     */
    rolloutDetail?: string,
    isCurrent: () => boolean = () => true,
    onDecline: StatusWriteDeclineArg = () => 'record-obligation'
  ): Promise<void> {
    try {
      const deploymentWrote = await this.writeStatusCondition(
        server,
        {
          type: 'DeploymentReady',
          status: deploymentReady ? 'True' : 'False',
          reason: deploymentReady
            ? 'ReplicasAvailable'
            : rolloutDetail
              ? 'RolloutIncomplete'
              : 'WaitingForReplicas',
          message: rolloutDetail
            ? `Rollout did not converge — ${rolloutDetail}`
            : deploymentReady
              ? 'Deployment has ready replicas'
              : 'Waiting for pods to become ready',
        },
        isCurrent,
        onDecline
      )
      if (deploymentWrote === 'wrote') {
        hccLogger.info('Updated status conditions', {
          name: server.name,
          deploymentReady,
        })
      }
    } catch (error) {
      // Status subresource may not exist yet — log but don't fail reconciliation
      hccLogger.warn('Failed to update status conditions', { name: server.name, err: error })
    }
  }

  /**
   * Write (or merge) a single status condition on the McpServer CRD.
   *
   * Merge semantics:
   *   - Condition with same `type` and unchanged `status` → keep existing
   *     `lastTransitionTime`, refresh `reason` / `message`.
   *   - `DeploymentReady` with the same `status` but a new `reason` or
   *     `message` → bump `lastTransitionTime` so recovery after
   *     `RuntimeNotDesired` is visible to #223 consumers.
   *   - Condition with same `type` but different `status` → bump
   *     `lastTransitionTime` to now.
   *   - New type → append with fresh `lastTransitionTime`.
   *   - Any write also strips retired types (NetworkReady). If a retired
   *     type is still present, the patch is forced even when the requested
   *     condition is otherwise unchanged.
   *
   * Side-effect: updates the `clerum_hcc_mcpserver_missing_secret` gauge for
   * `SecretResolved` conditions (1 when False, 0 when True).
   *
   * `onDecline` is a factory evaluated at decline time. The default records
   * an incomplete-publication obligation. Poll ticks pass a factory that is
   * `'silent'` only while `retiredNow()` is true.
   *
   * Returns `'wrote'` after a successful patch, `'unchanged'` when the
   * requested condition already matches and no retired type remains, or
   * `'declined'` when the fence or a write error stops the update.
   *
   * Failure modes:
   *   - 404 (CRD deleted mid-reconcile) → log + `decline()`.
   *   - 409/422 (optimistic conflict) → re-read, re-merge, bounded retry.
   *   - Other errors or exhausted retries → log + `decline()`.
   */
  async writeStatusCondition(
    server: McpServerCRD,
    condition: Omit<McpServerCondition, 'lastTransitionTime'>,
    isCurrent: () => boolean = () => true,
    onDecline: StatusWriteDeclineArg = () => 'record-obligation'
  ): Promise<StatusWriteOutcome> {
    const decline = (): StatusWriteOutcome =>
      onDecline() === 'silent' ? 'declined' : this.recordIncompletePublication(server)
    if (!isCurrent()) return decline()
    const now = new Date().toISOString()

    // Update the missing-secret gauge for SecretResolved conditions.
    // Do this before any no-op short-circuit so the gauge stays current
    // across reconciles even when we skip the API patch.
    if (condition.type === 'SecretResolved' && server.spec.envSecret) {
      const labels = {
        namespace: server.namespace,
        name: server.name,
        secret_name: server.spec.envSecret.name,
      }
      mcpserverMissingSecret.set(labels, condition.status === 'False' ? 1 : 0)
    }

    // Optimistic-concurrency loop (M2). The patch REPLACES the whole
    // /status/conditions array with a value built from a snapshot read just
    // before. Without a version guard, a concurrent writer — the readiness poll
    // and a reconcile can both write status for the same server, and the poll
    // timer is NOT serialized through `inFlight` — would be silently clobbered
    // by whichever patch lands second, dropping the other's condition. A `test`
    // op on metadata.resourceVersion makes the API server reject the patch (422)
    // if anything changed since our read; we then re-read and retry, so no
    // writer's condition is lost.
    for (let attempt = 1; attempt <= STATUS_CONDITION_WRITE_MAX_ATTEMPTS; attempt += 1) {
      if (!isCurrent()) return decline()
      // Re-read on every optimistic-conflict retry. Merging against the
      // latest resourceVersion preserves conditions written by peer
      // controllers between our read and patch.
      let existingConditions: McpServerCondition[] = []
      let hasStatusObject = false
      let resourceVersion: string | undefined
      try {
        const current = (await this.customApi.getNamespacedCustomObjectStatus({
          group: 'clerum.io',
          version: 'v1alpha1',
          namespace: server.namespace,
          plural: 'mcpservers',
          name: server.name,
        })) as {
          metadata?: { resourceVersion?: string }
          status?: { conditions?: McpServerCondition[] }
        }
        hasStatusObject = typeof current.status === 'object' && current.status !== null
        existingConditions = current.status?.conditions ?? []
        resourceVersion = current.metadata?.resourceVersion
      } catch (error) {
        if (getErrorCode(error) === 404) {
          hccLogger.warn('McpServer deleted mid-reconcile — skipping status update', {
            scope: '[Reconciler]',
            name: server.name,
          })
          return decline()
        }
        hccLogger.warn(
          'Failed to read status — skipping status update for type to avoid clobbering other status fields',
          { scope: '[Reconciler]', name: server.name, type: condition.type, err: error }
        )
        return decline()
      }
      if (!isCurrent()) return decline()

      const prior = existingConditions.find(c => c.type === condition.type)
      const observedGeneration = condition.observedGeneration ?? server.generation
      const unchanged =
        prior !== undefined &&
        prior.status === condition.status &&
        prior.reason === condition.reason &&
        prior.message === condition.message &&
        prior.observedGeneration === observedGeneration &&
        !existingConditions.some(existing => isRetiredStatusConditionType(existing.type))

      // Skip the patch when the condition is identical to what's already on
      // the CRD. Without this, every reconcile bumps the McpServer's
      // resourceVersion, fires another watch event, triggers another
      // reconcile — a tight self-loop that also amplifies NetworkPolicy
      // optimistic-lock contention downstream.
      if (unchanged) {
        return 'unchanged'
      }

      const refreshDeploymentReadyTime =
        condition.type === 'DeploymentReady' &&
        prior !== undefined &&
        (prior.reason !== condition.reason || prior.message !== condition.message)
      const lastTransitionTime =
        prior && prior.status === condition.status && !refreshDeploymentReadyTime
          ? prior.lastTransitionTime
          : now

      const merged: McpServerCondition = {
        type: condition.type,
        status: condition.status,
        reason: condition.reason,
        message: condition.message,
        lastTransitionTime,
        ...(observedGeneration !== undefined && { observedGeneration }),
      }

      const nextConditions = [
        ...existingConditions.filter(
          existing =>
            existing.type !== condition.type && !isRetiredStatusConditionType(existing.type)
        ),
        merged,
      ]

      const writePreconditions = this.statusWritePreconditions(server, resourceVersion)
      const statusPatch = [
        ...writePreconditions,
        ...(hasStatusObject
          ? [{ op: 'add', path: '/status/conditions', value: nextConditions }]
          : [{ op: 'add', path: '/status', value: { conditions: nextConditions } }]),
      ]

      try {
        // The generated client prefers JSON Patch for this endpoint. Send an
        // actual patch document so status writes keep working across client
        // upgrades instead of relying on merge-patch object bodies.
        if (!isCurrent()) return decline()
        await this.customApi.patchNamespacedCustomObjectStatus({
          group: 'clerum.io',
          version: 'v1alpha1',
          namespace: server.namespace,
          plural: 'mcpservers',
          name: server.name,
          body: statusPatch,
        })
        return 'wrote'
      } catch (error) {
        const errorCode = getErrorCode(error)
        if (errorCode === 404) {
          hccLogger.warn('McpServer deleted mid-reconcile — status patch skipped', {
            scope: '[Reconciler]',
            name: server.name,
          })
          return decline()
        }
        // 409 (Conflict) or 422 (a `test` op failed) mean a concurrent writer
        // won the race. Re-read and retry rather than lose our condition. Any
        // other error, or the last attempt, falls through to the best-effort
        // log-and-swallow below.
        if (
          (errorCode === 409 || errorCode === 422) &&
          attempt < STATUS_CONDITION_WRITE_MAX_ATTEMPTS
        ) {
          continue
        }
        hccLogger.warn('Failed to write status condition', {
          scope: '[Reconciler]',
          name: server.name,
          type: condition.type,
          status: condition.status,
          attempt,
          maxAttempts: STATUS_CONDITION_WRITE_MAX_ATTEMPTS,
          err: error,
        })
        return decline()
      }
    }
    return decline()
  }

  /**
   * The `test` operations every McpServer status patch carries: the uid and
   * generation of the reconciled object and the resourceVersion just read.
   */
  private statusWritePreconditions(
    server: McpServerCRD,
    resourceVersion: string | undefined
  ): StatusWritePrecondition[] {
    const writePreconditions: StatusWritePrecondition[] = []
    if (server.uid !== undefined) {
      writePreconditions.push({
        op: 'test',
        path: '/metadata/uid',
        value: server.uid,
      })
    }
    if (server.generation !== undefined) {
      writePreconditions.push({
        op: 'test',
        path: '/metadata/generation',
        value: server.generation,
      })
    }
    if (resourceVersion !== undefined) {
      writePreconditions.push({
        op: 'test',
        path: '/metadata/resourceVersion',
        value: resourceVersion,
      })
    }
    return writePreconditions
  }

  /**
   * L1a: the Secret content revision the managed Deployment carries in its pod
   * template (`clerum.io/credentials-revision`), the revision HCC last synced
   * the runtime with. A restarted process reads it back until its first
   * completed Deployment sync of the server. Undefined when the Deployment is
   * absent (404) or carries no annotation; every other error is rethrown.
   */
  private async readCarriedCredentialsRevision(server: McpServerCRD): Promise<string | undefined> {
    let deployment: k8s.V1Deployment
    try {
      deployment = await this.appsApi.readNamespacedDeployment({
        name: server.name,
        namespace: server.namespace,
      })
    } catch (error) {
      if (getErrorCode(error) === 404) return undefined
      throw error
    }
    return deployment.spec?.template?.metadata?.annotations?.[CREDENTIALS_REVISION_ANNOTATION]
  }

  private recordIncompletePublication(server: McpServerCRD): 'declined' {
    // A declined or failed write replaces the obligation so an enclosing
    // reconcile cannot clear that failure on a later successful sibling write.
    this.pendingReconciliations.set(server.name, { namespace: server.namespace })
    return 'declined'
  }

  /**
   * #1338. A failed Secret read observed nothing about the runtime,
   * which the ReadError branch leaves running. Over an authoritative verdict
   * (same uid and generation in memory, or a generation-matched persisted
   * Ready) it may therefore publish nothing: no in-memory change and no
   * condition write, so consumers keep the verdict they had and
   * credentialRevision does not move. The rule, with P the published verdict
   * and E undischarged Secret-change evidence for this server, keeps iff
   * `P.authoritative && (!P.ready || (transient && !E))`:
   * - a ready verdict is kept only for a transient read failure and only
   *   while no Secret change is pending;
   * - a not-ready verdict, fail-closed included, is kept unconditionally, so a
   *   ReadError never overwrites SecretNotFound and the policy intent cannot
   *   flip.
   * The obligation stays pending; the McpServer lane retries.
   */
  private keepVerdictOverSecretReadError(
    server: McpServerCRD,
    transient: boolean,
    detail: string
  ): boolean {
    const published = this.getStatus(server)
    const keep =
      published.authoritative === true &&
      (!published.ready || (transient && !this.secretChangeObserved(server.name)))
    if (!keep) {
      countMcpServerVerdictCallFailure('secret_read', 'not_ready_published')
      return false
    }
    this.reportVerdictKept(server, 'secret_read', detail)
    return true
  }

  /**
   * #1338. The same rule for the other Kubernetes calls of a managed
   * reconcile (resource sync, pre-deploy handshake, rollout read): a call that
   * failed for a transport or server reason observed nothing about the
   * runtime, so an authoritative ready verdict is kept. The verdict is
   * published as today whenever the runtime is known to differ from it: this
   * reconcile attempted a ConfigMap, Service or Deployment write (the live
   * object differed from desired, or was absent), the Secret revision it read
   * differs from the one this process last applied (after a restart: from the
   * one the Deployment carries, until this process's first completed
   * Deployment sync), or this server has undischarged Secret-change evidence.
   * Not-ready verdicts, first deploys and new generations are published as
   * today. A ready verdict has no maximum age while reads keep failing: HCC
   * only knows of Secret changes it observed or read, and after a restart of
   * the revision the Deployment carries.
   * When a resource sync that attempted a write or read another Secret revision
   * fails, the reconcile also stops a live readiness poll, so the not-ready
   * verdict stands until the next completed reconcile publishes one.
   */
  private keepReadyVerdictOverTransientFailure(
    server: McpServerCRD,
    site: Exclude<VerdictCallSite, 'secret_read'>,
    error: unknown,
    runtime: { differs: boolean }
  ): boolean {
    const published = this.getStatus(server)
    const keep =
      isTransientKubernetesFailure(error) &&
      !runtime.differs &&
      !this.secretChangeObserved(server.name) &&
      published.authoritative === true &&
      published.ready
    if (!keep) {
      countMcpServerVerdictCallFailure(site, 'not_ready_published')
      return false
    }
    this.reportVerdictKept(server, site, error instanceof Error ? error.message : String(error))
    return true
  }

  private reportVerdictKept(server: McpServerCRD, site: VerdictCallSite, detail: string): void {
    countMcpServerVerdictCallFailure(site, 'verdict_kept')
    hccLogger.warn('[Reconciler] Kubernetes call failed; published McpServer verdict kept', {
      event: 'mcpserver-call-failed',
      serverName: server.name,
      site,
      outcome: 'verdict_kept',
      detail,
    })
  }

  // ─── Public API ─────────────────────────────────────────────────────

  /**
   * Reconcile a created or modified McpServer.
   *
   * Concurrent calls for the same server name are serialized through
   * `inFlight` so we never run two reconciles in parallel for one server.
   * A prior failure does not block the next call; the chain absorbs it so
   * the next reconcile still runs.
   */
  async reconcile(server: McpServerCRD, options: McpServerMutationOptions = {}): Promise<void> {
    const capturedAuthority = this.inventoryAuthority()
    const callerIsCurrent = options.isCurrent ?? (() => true)
    const fleetPassOwned =
      options.isCurrent !== undefined && this.fleetPassFences.has(options.isCurrent)
    const isCurrent = () => {
      if (!callerIsCurrent()) return false
      if (!this.inventoryAuthorityConfigured) return this.currentWhenUnconfigured()
      if (!this.authorityMatches(capturedAuthority)) return false
      const current = this.resolveCurrentServer?.(server.name)
      return current !== undefined && sameMcpServerDesiredRevision(server, current)
    }
    const key = server.name
    const obligation = { namespace: server.namespace }
    this.pendingReconciliations.set(key, obligation)
    const prev = this.inFlight.get(key) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (!isCurrent()) return
        // #1338: the watermark is taken where the reconcile
        // starts, before any branch, so every completed return discharges
        // only evidence recorded before this reconcile could observe it.
        const watermark = this.secretEvidenceSeq
        const completed = await this.performReconcile(server, isCurrent)
        if (completed) this.dischargeSecretChangeEvidence(key, watermark)
        if (completed && this.pendingReconciliations.get(key) === obligation) {
          this.pendingReconciliations.delete(key)
        }
      })
    this.inFlight.set(key, next)
    try {
      await next
    } finally {
      const latest = this.inFlight.get(key) === next
      if (latest) {
        this.inFlight.delete(key)
      }
      // #1338: fulfilled or rejected, an obligation this call leaves
      // has no timer unless a fleet pass issued the call. A queued successor
      // reports for itself, and superseded work belongs to the event that
      // superseded it.
      if (!fleetPassOwned && latest && this.pendingReconciliations.has(key) && isCurrent()) {
        this.notifyIncompleteReconciliation(key)
      }
    }
  }

  private async performReconcile(server: McpServerCRD, isCurrent: () => boolean): Promise<boolean> {
    if (!isCurrent()) return false
    this.beginStatusTracking(server)
    // A later branch re-adds the name when it publishes a verdict only an
    // external change can move. Until this reconcile completes, the obligation
    // reconcile() registered stays (a failed reconcile keeps it), so clearing
    // the name here loses no wake. A poll tick may re-add it during the awaits
    // below; the name is then in both maps, which costs a redundant reconcile.
    this.verdictsAwaitingExternalChange.delete(server.name)

    // G7: Enforce managed field immutability — once set, cannot change
    if (!isCurrent()) return false
    const currentManaged = server.spec.managed ?? true
    const previousManaged = this.managedSnapshot.get(server.name)
    if (previousManaged !== undefined && previousManaged !== currentManaged) {
      hccLogger.error(
        'McpServer: managed field changed. This is not allowed — delete and recreate the McpServer to change ownership.',
        { scope: '[Reconciler]', name: server.name, previousManaged, currentManaged }
      )
      if (!isCurrent()) return false
      this.setStatus(server.name, {
        deployed: false,
        ready: false,
        message: `managed field is immutable (was ${previousManaged}, attempted ${currentManaged})`,
      })
      return isCurrent()
    }
    if (!isCurrent()) return false
    this.managedSnapshot.set(server.name, currentManaged)

    // If disabled, respect ownership before any cleanup. managed:false means
    // WRC owns runtime resources; HCC only marks discovery status disabled.
    if (server.spec.enabled === false) {
      let cleanupComplete = true
      let retract: RetractManagedRuntimeResult | undefined
      if (currentManaged) {
        hccLogger.info('McpServer is disabled — removing HCC-owned resources', {
          scope: '[Reconciler]',
          name: server.name,
        })
        retract = await this.retractManagedRuntime(server, 'disabled', isCurrent)
        if (shouldStopAfterIncompleteRetract(retract, isCurrent)) return false
        cleanupComplete = retract.cleanupComplete
      } else {
        hccLogger.info('McpServer is disabled but WRC-owned; skipping runtime cleanup', {
          scope: '[Reconciler]',
          name: server.name,
        })
      }
      if (!isCurrent()) return false
      this.setStatus(server.name, { deployed: false, ready: false, message: 'Disabled' })
      await this.writeStatusCondition(
        server,
        {
          type: 'Ready',
          status: 'False',
          reason: 'Disabled',
          message: 'McpServer is disabled',
        },
        isCurrent
      )
      if (retract && !retract.retracted && !retract.foreignRuntime) return false
      return cleanupComplete && isCurrent()
    }

    if (!currentManaged) {
      return this.reconcileWrcOwnedServer(server, isCurrent)
    }

    // Validate secret before creating/updating
    const secretResult = await this.validateSecret(server)
    if (!isCurrent()) return false
    if (!secretResult.ok) {
      if (
        secretResult.reason === 'ReadError' &&
        this.keepVerdictOverSecretReadError(
          server,
          secretResult.transient === true,
          secretResult.message
        )
      ) {
        return false
      }
      hccLogger.error('Skipping deployment — secret validation failed', {
        scope: '[Reconciler]',
        name: server.name,
      })
      const withdrawRuntime = shouldFailClosedForSecretFailure(secretResult.reason)
      let cleanupComplete = true
      let retract: RetractManagedRuntimeResult | undefined
      // #1338, #1488: the Secret verdict is known here, whatever the retract
      // does. Publish it in memory and on the CRD before the retract's first
      // await: the retract can throw, be denied, or end with a declined write,
      // and each of those returns below. A persisted Ready=True left behind
      // would be trusted again after a restart. Retiring the poll first stops
      // an in-flight tick from republishing ready:true.
      if (withdrawRuntime) this.retireReadinessWindow(server.name)
      this.setStatus(server.name, {
        deployed: false,
        ready: false,
        message: secretResult.message,
      })
      await this.writeStatusCondition(
        server,
        {
          type: 'SecretResolved',
          status: 'False',
          reason: secretResult.reason,
          message: secretResult.message,
        },
        isCurrent
      )
      await this.writeStatusCondition(
        server,
        {
          type: 'Ready',
          status: 'False',
          reason: 'SecretValidationFailed',
          message: secretResult.message,
        },
        isCurrent
      )
      if (withdrawRuntime) {
        retract = await this.retractManagedRuntime(server, 'fail-closed', isCurrent)
        if (shouldStopAfterIncompleteRetract(retract, isCurrent)) return false
        cleanupComplete = retract.cleanupComplete
      } else {
        hccLogger.warn('Preserving existing runtime after a Secret read failure', {
          scope: '[Reconciler]',
          name: server.name,
          transient: secretResult.transient === true,
        })
      }
      if (!isCurrent()) return false
      if (retract && !retract.retracted && !retract.foreignRuntime) return false
      // A 401/403 is an answer about HCC's identity or authorization, not about
      // the Secret, so no Secret event follows when it recovers. The fail-closed
      // verdict stands, and the watcher's access probe re-enqueues the server.
      if (secretResult.reason === 'SecretAccessDenied') {
        this.verdictsAwaitingExternalChange.set(server.name, 'SecretAccessDenied')
      }
      return withdrawRuntime && cleanupComplete && isCurrent()
    }

    // Ensure resources exist and are up to date. A create or replace attempt, or
    // a Secret revision other than the one this process last applied, means the
    // live runtime differed from desired (or was absent), so a later transient
    // failure in this reconcile must not keep the published verdict (#1338).
    const knownRevision = this.appliedSecretRevisions.get(server.name)
    let runtimeDiffers = knownRevision !== undefined && knownRevision !== secretResult.revision
    const noteRuntimeWrite = (): void => {
      runtimeDiffers = true
    }
    // L1a: after a restart this process has no in-memory revision. Until its
    // first completed Deployment sync of a server whose persisted verdict is
    // ready (the only verdict a transient failure can keep), the reconcile
    // reads the revision the Deployment carries and compares it with the
    // Secret just read; a difference, or no Deployment, means the runtime
    // differs. A failed read reaches the catch below with nothing observed,
    // as any other failed call does. Returns false when the reconcile is no
    // longer current after the read. Each branch calls it before its first
    // runtime read, after the image allowlist decision of a local server.
    const published = this.getStatus(server)
    const checkCarriedRevision = async (): Promise<boolean> => {
      if (
        !(
          knownRevision === undefined &&
          secretResult.revision !== '' &&
          published.authoritative === true &&
          published.ready
        )
      ) {
        return true
      }
      const carried = await this.readCarriedCredentialsRevision(server)
      if (!isCurrent()) return false
      if (carried !== secretResult.revision) runtimeDiffers = true
      return true
    }
    let deploymentApply: ResourceApplyResult | undefined
    try {
      // Remote egress proxy: create nginx ConfigMap before Deployment
      if (this.isRemote(server)) {
        // The CRD image remains desired-state input owned by its author. Remote
        // workloads use the platform-owned proxy image selected in
        // buildDeployment(); rewriting spec.image here would bump generation
        // and retire this reconcile before it can create the runtime resources.
        if (!(await checkCarriedRevision())) return false
        await this.ensureConfigMap(server, isCurrent, noteRuntimeWrite)
      } else {
        // Phase 2.3: plugin image-host allowlist. Audit mode (default) logs a
        // would-be denial and still builds; enforce mode blocks the workload.
        const decision = classifyPluginImage(server.spec.image, {
          allowedPrefixes: config.allowedPluginImagePrefixes,
          rejectLatest: false,
        })
        if (!decision.ok) {
          const message = `Image "${server.spec.image}" is not permitted by the plugin image allowlist (${decision.reason})`
          if (config.enforcePluginImageAllowlist) {
            hccLogger.warn(
              'Image is not permitted by the plugin image allowlist — blocking (enforce mode)',
              {
                scope: '[Reconciler]',
                image: server.spec.image,
                reason: decision.reason,
                name: server.name,
              }
            )
            await this.writeStatusCondition(
              server,
              {
                type: 'Ready',
                status: 'False',
                reason: 'ImageNotAllowed',
                message,
              },
              isCurrent
            )
            if (!isCurrent()) return false
            this.setStatus(server.name, { deployed: false, ready: false, message })
            return isCurrent()
          }
          hccLogger.warn(
            'Image is not permitted by the plugin image allowlist — audit mode, allowing (set CONTEXT_MAPPER_ENFORCE_IMAGE_ALLOWLIST=true to block)',
            {
              scope: '[Reconciler]',
              image: server.spec.image,
              reason: decision.reason,
              name: server.name,
            }
          )
        }
        if (!(await checkCarriedRevision())) return false
      }
      if (!isCurrent()) return false
      await this.ensureService(server, isCurrent, noteRuntimeWrite)
      if (!isCurrent()) return false
      deploymentApply = await this.ensureDeployment(
        server,
        secretResult.revision,
        isCurrent,
        noteRuntimeWrite
      )
      if (
        deploymentApply === 'created' ||
        deploymentApply === 'replaced' ||
        deploymentApply === 'up_to_date'
      ) {
        this.appliedSecretRevisions.set(server.name, secretResult.revision)
      }
    } catch (err) {
      if (!isCurrent()) return false
      if (
        this.keepReadyVerdictOverTransientFailure(server, 'resource_sync', err, {
          differs: runtimeDiffers,
        })
      ) {
        return false
      }
      // R1-H1 V3: this reconcile attempted a write that did not complete, or read
      // another Secret revision, so a rollout read alone no longer proves the
      // desired runtime. Stop a live readiness window, as the fail-closed branch
      // does, so its tick cannot republish ready; the not-ready verdict below is
      // then the record, and the next completed reconcile publishes. An
      // exhausted window holds the terminal verdict and is left alone.
      const poll = this.readinessPolls.get(server.name)
      if (runtimeDiffers && poll !== undefined && (poll.timer !== undefined || poll.ticking)) {
        this.retireReadinessWindow(server.name)
      }
      this.setStatus(server.name, {
        deployed: false,
        ready: false,
        message: `Resource sync failed: ${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }

    // G2: Complete pre-deploy handshake — set network-ready annotation
    // after Deployment + Service are created, signaling WRC that
    // NetworkPolicies are in place and workload can proceed.
    if (
      server.annotations?.[PRE_DEPLOY_ANNOTATION] === 'true' &&
      (server.annotations?.[NETWORK_READY_ANNOTATION] !== 'true' ||
        // Issue #408: re-ack when the stamped generation is stale (spec changed since
        // the last ack). A non-numeric generation keeps the legacy behavior.
        (typeof server.generation === 'number' &&
          server.annotations?.[NETWORK_READY_GENERATION_ANNOTATION] !== String(server.generation)))
    ) {
      try {
        await this.setNetworkReadyAnnotation(server, isCurrent)
      } catch (err) {
        if (!isCurrent()) return false
        if (
          this.keepReadyVerdictOverTransientFailure(server, 'pre_deploy_handshake', err, {
            differs: runtimeDiffers,
          })
        ) {
          return false
        }
        this.setStatus(server.name, {
          deployed: false,
          ready: false,
          message: `Pre-deploy handshake failed: ${err instanceof Error ? err.message : String(err)}`,
        })
        return false
      }
    }

    // Check readiness after reconciliation
    const rollout = await this.readDeploymentRollout(server.name, server.namespace)
    if (!isCurrent()) return false
    const pollState = this.readinessPolls.get(server.name)
    const pollLive = (): boolean =>
      pollState !== undefined &&
      this.readinessPolls.get(server.name) === pollState &&
      (pollState.timer !== undefined || pollState.ticking)
    // A transient read failure says nothing about a rollout that already has a
    // terminal verdict, so it must not overwrite that verdict. The obligation
    // stays, and the lane re-reads.
    if (
      'readFailure' in rollout &&
      pollState?.exhausted === true &&
      !pollLive() &&
      !runtimeDiffers &&
      isTransientKubernetesFailure(rollout.readFailure)
    ) {
      this.reportVerdictKept(server, 'rollout_read', rollout.detail)
      return false
    }
    if (
      'readFailure' in rollout &&
      this.keepReadyVerdictOverTransientFailure(server, 'rollout_read', rollout.readFailure, {
        differs: runtimeDiffers,
      })
    ) {
      return false
    }
    const ready = rollout.ready
    this.setStatus(server.name, {
      deployed: true,
      ready,
      message: ready ? 'Running' : 'Deployment created, waiting for pods to become ready',
    })

    // G11: Update status conditions on McpServer CRD. If the readiness poll
    // already exhausted its budget for THIS Deployment generation, keep the
    // terminal RolloutIncomplete verdict sticky: a later reconcile of the same
    // Deployment generation (a Secret event, a desired-state change, a
    // NetworkPolicy pass, a retry) reaches this code path while the rollout is
    // still not ready, and writing a bare "waiting" condition here would
    // downgrade the published rollout failure before the operator (or the E2
    // scenario) could observe it. A NEW rollout (different generation) or a
    // Deployment this reconcile created drops the stickiness and reports fresh.
    // So does a Deployment HCC posted in this or an earlier reconcile, whatever
    // that POST returned (a 409 here converges to replaced or up_to_date): the
    // create callback cleared the verdict
    // (forgetRolloutVerdict()), so `exhausted` stays false until the recreated
    // Deployment's own window spends its budget.
    const exhaustedDetail =
      !ready &&
      deploymentApply !== 'created' &&
      pollState?.exhausted === true &&
      rollout.generation !== null &&
      pollState.generation === rollout.generation
        ? rollout.detail
        : undefined
    // Registered before the status writes, which await API calls, so a
    // Deployment event during them queues a reconcile. An event that lands
    // after this reconcile cleared the name at its start and before this line
    // (the rollout read above included) is dropped; the watcher's 60 s re-read
    // of awaiting rollouts corrects a verdict that event would have moved.
    if (exhaustedDetail !== undefined && !pollLive()) {
      this.verdictsAwaitingExternalChange.set(server.name, 'RolloutIncomplete')
      hccLogger.warn('McpServer rollout still incomplete', {
        name: server.name,
        detail: exhaustedDetail,
      })
    }
    if (ready && pollState?.exhausted === true && !pollLive()) {
      this.readinessPolls.delete(server.name)
    }
    await this.updateStatusConditions(server, ready, exhaustedDetail, isCurrent)

    // PR-B B1: record SecretResolved=True + Ready=True after a successful
    // reconcile. This is additive to updateStatusConditions (DeploymentReady);
    // the merge logic in writeStatusCondition preserves the existing
    // conditions by type.
    if (server.spec.envSecret) {
      await this.writeStatusCondition(
        server,
        {
          type: 'SecretResolved',
          status: 'True',
          reason: 'SecretFound',
          message: 'Secret resolved and validated',
        },
        isCurrent
      )
    }
    await this.writeStatusCondition(
      server,
      {
        type: 'Ready',
        status: ready ? 'True' : 'Unknown',
        reason: ready ? 'ReconcileSuccess' : 'WaitingForReplicas',
        message: ready
          ? 'Deployment created'
          : 'Deployment created, waiting for pods to become ready',
      },
      isCurrent
    )

    // If not ready yet, poll until it becomes ready. With generation-aware
    // readiness this is the normal path right after any Deployment write —
    // including a credential rotation — so the poll owns the terminal verdict
    // on the CRD. An idle terminal verdict opens no window: the Deployment
    // informer, or the watcher's 60 s re-read, re-enqueues the server when its
    // rollout moves. pollLive() is
    // read again because a live tick can end during the writes above; a tick
    // that ended terminal keeps its entry, and one that ended ready removed it,
    // so this write may have overwritten its verdict and a window must correct it.
    if (
      !ready &&
      isCurrent() &&
      (exhaustedDetail === undefined ||
        pollLive() ||
        this.readinessPolls.get(server.name) !== pollState)
    ) {
      this.pollReadiness(server, 5000, 24, isCurrent)
    }
    return isCurrent()
  }

  private async reconcileWrcOwnedServer(
    server: McpServerCRD,
    isCurrent: () => boolean
  ): Promise<boolean> {
    if (!isCurrent()) return false
    hccLogger.info(
      'McpServer is WRC-owned (managed:false); skipping HCC runtime creation/deletion and updating discovery status.',
      { scope: '[Reconciler]', name: server.name }
    )

    const secretResult = await this.validateSecret(server)
    if (!isCurrent()) return false
    if (!secretResult.ok) {
      if (
        secretResult.reason === 'ReadError' &&
        this.keepVerdictOverSecretReadError(
          server,
          secretResult.transient === true,
          secretResult.message
        )
      ) {
        return false
      }
      this.setStatus(server.name, {
        deployed: true,
        ready: false,
        message: secretResult.message,
      })
      if (server.spec.envSecret) {
        await this.writeStatusCondition(
          server,
          {
            type: 'SecretResolved',
            status: 'False',
            reason: secretResult.reason,
            message: secretResult.message,
          },
          isCurrent
        )
      }
      await this.writeStatusCondition(
        server,
        {
          type: 'Ready',
          status: 'False',
          reason: 'SecretValidationFailed',
          message: secretResult.message,
        },
        isCurrent
      )
      // As in the managed branch, the access probe re-enqueues a denied server.
      if (secretResult.reason === 'SecretAccessDenied') {
        this.verdictsAwaitingExternalChange.set(server.name, 'SecretAccessDenied')
      }
      return shouldFailClosedForSecretFailure(secretResult.reason) && isCurrent()
    }

    if (!isCurrent()) return false
    this.setStatus(server.name, {
      deployed: true,
      ready: true,
      message: 'WRC-owned runtime registered',
    })
    if (server.spec.envSecret) {
      await this.writeStatusCondition(
        server,
        {
          type: 'SecretResolved',
          status: 'True',
          reason: 'SecretFound',
          message: 'Secret resolved and validated',
        },
        isCurrent
      )
    }
    await this.writeStatusCondition(
      server,
      {
        type: 'Ready',
        status: 'True',
        reason: WRC_OWNED_RUNTIME_READY_REASON,
        message: 'WRC-owned runtime registered for HCC discovery',
      },
      isCurrent
    )
    return isCurrent()
  }

  /**
   * Reconcile a deleted McpServer.
   */
  async reconcileDelete(name: string, namespace: string): Promise<void> {
    await this.deleteMcpServerRuntime(name, namespace, { fleetPassOwned: false })
  }

  private async deleteMcpServerRuntime(
    name: string,
    namespace: string,
    owner: { fleetPassOwned: boolean }
  ): Promise<void> {
    hccLogger.info('McpServer deleted — cleaning up resources', { scope: '[Reconciler]', name })
    const capturedAuthority = this.inventoryAuthority()
    const obligation = { namespace }
    this.pendingReconciliations.set(name, obligation)
    try {
      const complete = await this.deleteRuntimeResources(name, namespace, () =>
        this.orphanDeleteAllowed(name, namespace, capturedAuthority)
      )
      // #1338: a completed delete clears Secret-change evidence on both
      // delete paths (a watch DELETED and a fleet-pass orphan cleanup).
      if (complete) this.secretChangeEvidence.delete(name)
      if (complete && this.pendingReconciliations.get(name) === obligation) {
        this.pendingReconciliations.delete(name)
        this.clearStatus(name)
      }
    } finally {
      // #1338: an orphan delete issued by fullReconcile reports
      // through the pass end; any other delete owns its obligation here.
      if (!owner.fleetPassOwned && this.pendingReconciliations.has(name)) {
        this.notifyIncompleteReconciliation(name)
      }
    }
  }

  private authorityMatches(captured: McpServerInventoryAuthoritySnapshot): boolean {
    const current = this.inventoryAuthority()
    return captured.known && current.known && captured.generation === current.generation
  }

  /**
   * A cache miss is not proof of absence: the API watch may have accepted an
   * ADDED event that has not reached this process yet. Confirm a 404 from the
   * API and then recheck both cache membership and LIST→WATCH authority
   * immediately before every destructive delete.
   */
  private async orphanDeleteAllowed(
    name: string,
    namespace: string,
    capturedAuthority: McpServerInventoryAuthoritySnapshot
  ): Promise<boolean> {
    return confirmAuthoritativeMcpServerAbsence({
      inventoryAuthoritative: () => this.authorityMatches(capturedAuthority),
      resolveCurrent: () => this.resolveCurrentServer?.(name),
      readCurrent: () =>
        this.customApi.getNamespacedCustomObject({
          group: 'clerum.io',
          version: 'v1alpha1',
          namespace,
          plural: 'mcpservers',
          name,
        }),
    })
  }

  /**
   * Full reconciliation pass — sync desired state with actual state.
   * Called on startup to handle CRDs that were created while the skill-mapper was down.
   */
  async fullReconcile(
    desiredServers: McpServerCRD[],
    options: McpServerFullReconcileOptions = {}
  ): Promise<void> {
    hccLogger.info('Running full reconciliation for McpServer(s)', {
      scope: '[Reconciler]',
      count: desiredServers.length,
    })
    const capturedAuthority = this.inventoryAuthority()

    // Get all deployments managed by skill-mapper
    const existingDeployments = await this.listManagedDeployments()
    const desiredNames = new Set(
      desiredServers
        .filter(s => s.spec.enabled !== false && (s.spec.managed ?? true))
        .map(s => s.name)
    )

    const runEffect =
      options.runEffect ?? ((_serverName: string, work: () => Promise<void>) => work())
    const maxConcurrency = options.maxConcurrency ?? DEFAULT_FULL_RECONCILE_MAX_CONCURRENCY
    const inScope = (name: string) => options.scope === undefined || options.scope.has(name)

    // Create or update desired servers independently. runEffect owns each
    // per-server lane, so a slow fleet member cannot become a process-wide
    // startup barrier. The finite worker pool admits no more than the configured
    // number of effects at once, while still waiting for every desired result
    // before reporting aggregated failures or moving to orphan cleanup.
    const scopedServers = desiredServers.filter(server => inScope(server.name))
    const desiredResults = await mapSettledWithConcurrency(scopedServers, maxConcurrency, server =>
      runEffect(server.name, async () => {
        const current = this.resolveCurrentServer ? this.resolveCurrentServer(server.name) : server
        // Cache mutation happens synchronously before its keyed watch effect is
        // queued. If this startup item was superseded, skip it and let the
        // newer queued event perform external-egress-before-runtime using its
        // own spec; reconciling the newer runtime here could otherwise race
        // ahead of that safety policy.
        if (!current || !sameMcpServerDesiredRevision(server, current)) return
        const isCurrent = () => {
          if (!this.inventoryAuthorityConfigured) {
            if (!this.currentWhenUnconfigured()) return false
          } else if (!this.authorityMatches(capturedAuthority)) {
            return false
          }
          const latest = this.resolveCurrentServer?.(current.name)
          return latest
            ? sameMcpServerDesiredRevision(current, latest)
            : this.resolveCurrentServer === undefined && this.currentWhenUnconfigured()
        }
        this.fleetPassFences.add(isCurrent)
        await this.reconcile(current, { isCurrent })
      })
    )
    throwCleanupFailures(
      desiredResults
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map(result => result.reason),
      'Failed to reconcile desired McpServers'
    )

    // Delete orphaned deployments (managed by us but no longer desired)
    const cleanupTargets = new Map(
      existingDeployments.map(deployment => [
        deployment.metadata?.name || '',
        deployment.metadata?.namespace || config.namespace,
      ])
    )
    const presentNames = new Set(desiredServers.map(server => server.name))
    for (const [name, pending] of this.pendingReconciliations) {
      if (!presentNames.has(name)) cleanupTargets.set(name, pending.namespace)
    }
    for (const [name, namespace] of cleanupTargets) {
      if (!desiredNames.has(name) && inScope(name)) {
        if (!presentNames.has(name)) this.pendingReconciliations.set(name, { namespace })
        await runEffect(name, async () => {
          if (!(await this.orphanDeleteAllowed(name, namespace, capturedAuthority))) {
            hccLogger.warn(
              'Deferring orphan cleanup: McpServer exists or inventory authority is unknown or changed',
              { scope: '[Reconciler]', name }
            )
            return
          }
          hccLogger.info('Removing orphaned resources', { scope: '[Reconciler]', name })
          await this.deleteMcpServerRuntime(name, namespace, { fleetPassOwned: true })
        })
      }
    }

    hccLogger.info('Full reconciliation complete', { scope: '[Reconciler]' })
  }

  /**
   * List all Deployments managed by skill-mapper (by label selector).
   */
  private async listManagedDeployments(): Promise<k8s.V1Deployment[]> {
    try {
      const response = await this.appsApi.listNamespacedDeployment({
        namespace: config.namespace,
        labelSelector: `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`,
      })
      return response.items || []
    } catch (error) {
      hccLogger.error('Failed to list managed deployments', { scope: '[Reconciler]', err: error })
      throw error
    }
  }
}
