import type { FileReferenceV1, LocationReferenceV1 } from '@clerum/gfs-interaction-policy'
import type {
  HiddenItemV1,
  HideRejectionCode,
  SessionCatalogItemV1,
} from '@clerum/session-catalog-contract'
// Type-only cycle, erased at compile time: browserSignInModel.ts imports its types from here.
import type { DesktopLoginRefusalReason } from './browserSignInModel.js'
import type { EditorServiceBinding } from './gfs/editorAuthority.js'
import type { ImageInputDecision } from './imageInputDecision'

export type Role = 'admin' | 'inviter' | 'member'
export type RpcScope =
  | 'mcp:servers:list'
  | 'mcp:server:invoke'
  | 'host:health:read'
  | 'host:status:read'
  | 'host:activity:read'
  | 'host:message:invoke'
  | 'host:wake:write'
  | 'host:task:read'
  | 'host:approval:write'
  | 'host:session:read'
  | 'host:session:write'
  | 'host:model:write'
  | 'desktop:view'
  | 'sandbox:ui:view'
export type RpcAccessScope = 'team' | 'user'

export type DeepLinkAcknowledgmentAuthority = {
  sessionGeneration: number
  userNavigationGeneration: number
}

export type SandboxUiApp = {
  appRef: string
  title?: string
  description?: string
  icon?: string
  defaultPath: string
  ready: boolean
  phase: string | null
  updatedAt: string | null
}

export type { SandboxUiDeepLinkEnvelope } from '@clerum/desktop-app-links'
export type { GfsResourceDeepLinkEnvelope } from '@clerum/desktop-app-links'

/**
 * Why a sandbox-ui view died. `crashed` never carries a location: handing the
 * route back would relaunch straight into whatever crashed it. `open_failed`
 * is a view torn down by the open that mounted it, which then rejects: the
 * failure is that rejection, so the renderer must wait for it.
 */
export type SandboxUiReleaseReason =
  | 'replaced'
  | 'closed'
  | 'open_failed'
  | 'crashed'
  | 'parent_closed'
  | 'session'
  | 'renderer_replaced'

/** `{}` is the app's default route, `{ routePath }` a specific one. */
export type SandboxUiRoute = { routePath?: string }

/**
 * Sent once per sandbox-ui view main tears down, to the window it was mounted
 * in. `location: null` means the route could not be read: keep the last known
 * one.
 */
export type SandboxUiReleasedEvent = {
  launchId: string
  reason: SandboxUiReleaseReason
  location: SandboxUiRoute | null
}

export type SessionMe = {
  id: string
  email: string
  name: string | null
  picture: string | null
  teamId: string | null
  teamName: string | null
  role: Role | null
}

export type LoginResult = {
  token: string
  me: SessionMe
}

export type InvitationFlowProfileLookup = {
  valid: true
  email: string
  appName: string
  profileUiBaseUrl: string
}

export type DesktopSetupCompletion = {
  valid: true
  email: string
  appName: string
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl?: string
}

export type DesktopEnvironmentDiscovery = {
  appName: string
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl: string
  /**
   * Profile UI origin the server publishes. `null` means a server that knows the field but has no
   * value; an absent key means a server that predates the field.
   */
  profileUiBaseUrl?: string | null
}

export type DesktopReleasePolicy = {
  releaseId: string
  externalRestApiVersion?: string
  rpcProxyVersion?: string
  desktopVersion: string
  minimumDesktopVersion: string
  releaseTag: string
  releaseUrl: string
}

export type DesktopAppInfo = {
  appName: string
  version: string
  isPackaged: boolean
}

export type DesktopReleaseStatus = {
  checked: boolean
  currentVersion: string
  latestVersion: string
  minimumVersion: string
  updateRequired: boolean
  releaseUrl: string
  releaseId?: string
  releaseTag?: string
  externalRestApiVersion?: string
  rpcProxyVersion?: string
  reason?: string
}

export type PendingWorkflowApproval = {
  id: string
  recipeNamespace: string
  recipeName: string
  requestedAt: string
  expiresAt: string
  payload: {
    message: string
    options?: string[]
    metadata?: unknown
  }
  correlation: {
    taskId?: string
    stepId?: string
  } | null
  target: {
    userId: string | null
    teamId: string | null
    teamName: string | null
  }
}

export type SdkNotificationSummary = {
  notificationId: string
  origin: 'plugin_workload_sdk'
  recipeNamespace: string
  recipeName: string
  callerRef: string
  eventType: string
  title: string
  body: string
  data: Record<string, unknown>
  actionRef: { type: string; id: string; urlRef?: string } | null
  deliveryPolicyRef: string | null
}

/** A medium the notification preferences can name: the media control-api accepts. */
export type NotificationPreferenceMedium = 'telegram' | 'slack' | 'teams'

export type UserNotificationPreferences = {
  preferredMedium: NotificationPreferenceMedium | null
  channelFallbackEnabled: boolean
  verifiedMedia: NotificationPreferenceMedium[]
}

/**
 * Body of `PUT /api/v1/me/notification-preferences`. A field that is absent
 * keeps its stored value, so a Save names only the fields the user changed.
 * `channelFallbackOptIn: true` is present only when the user turned the channel
 * fallback on; the server refuses `channelFallbackEnabled: true` without it
 * unless the stored value is already `true`.
 */
export type UpdateNotificationPreferencesInput = {
  preferredMedium?: NotificationPreferenceMedium | null
  channelFallbackEnabled?: boolean
  channelFallbackOptIn?: true
}

export type ExternalChannelTarget = {
  id: string
  medium: string
  agentName: string
  channelName: string
  botLabel: string
  botUsername: string | null
  status: 'ready'
}

export type ExternalChannelAccount = {
  id: string
  medium: string
  disabledAt?: string | null
  targets?: Array<{ id: string }>
}

export type ExternalChannelsSummary = {
  targets: ExternalChannelTarget[]
  accounts: ExternalChannelAccount[]
}

export type ProfileSettingsOpenOptions = {
  section?: 'profile' | 'social'
  network?: string
  action?: 'password'
}

export type WorkflowRunCompletedNotification = {
  workflowRunId: string
  approvalRequestId: string
  recipeNamespace: string
  recipeName: string
  phase: 'Succeeded' | 'Failed' | 'Canceled'
  completedAt: string
  message?: string | null
  target: {
    userId: string | null
    teamId: string | null
    teamName: string | null
  }
}

export type WorkflowNotificationStreamEvent =
  | {
      type: 'open'
    }
  | {
      type: 'notification.snapshot'
      items: PendingWorkflowApproval[]
      cursor: string | null
      observedAt: string
    }
  | {
      type: 'approval.requested'
      id: string
      cursor: string
      approval: PendingWorkflowApproval
      observedAt: string
    }
  | {
      type: 'approval.updated'
      id: string
      cursor: string
      approvalRequestId: string
      status: 'approved' | 'denied' | 'cancelled' | 'expired' | 'consumed'
      observedAt: string
    }
  | {
      type: 'workflow.run.completed'
      id: string
      cursor: string
      workflowRun: WorkflowRunCompletedNotification
      observedAt: string
    }
  | {
      type: 'sdk.notification'
      id: string
      cursor: string
      notification: SdkNotificationSummary
      observedAt: string
    }
  | {
      type: 'heartbeat'
      observedAt: string
    }
  | {
      type: 'stream.closing'
      reason: string
      observedAt: string
    }
  | {
      type: 'error'
      message: string
    }
  | {
      type: 'closed'
    }

/** An event of the GFS watch, pushed by main to every subscribed window on `gfsWatch:event`. */
export type GfsWatchEvent =
  | { type: 'changed'; keys: string[] }
  | { type: 'resync'; keys: string[] }
  | { type: 'rejected'; keys: string[] }
  | { type: 'accessChanged' }
  | { type: 'accessChangedRoots' }
  | { type: 'sessionExpired' }

/**
 * A window's GFS watch list. `keys` is ordered by priority; `userId` is the id
 * of the user the list was derived for (`me.id`), so a list built for a
 * previous session is dropped instead of being watched for the next one.
 */
export type GfsWatchSubscriptionRequest = { keys: string[]; userId: string | null }

export type GfsWatchSubscriptionResult = { sessionExpired: boolean }

export type WorkflowInputContractProperty = {
  type: 'string' | 'integer' | 'number' | 'boolean'
  default?: string | number | boolean
  description?: string
  enum?: string[]
}

export type WorkflowInputContractSchema = {
  properties?: Record<string, WorkflowInputContractProperty>
  required?: string[]
}

export type WorkflowInputValues = Record<string, string | number | boolean>

export type PluginWorkloadSdkCapabilityStatus = {
  state: 'validated' | 'awaiting_policy' | 'disabled' | 'degraded'
  promptBridge: boolean
  clientNotifications: boolean
  message?: string
  validatedAt?: string | null
}

export type WorkflowRecipeResource = Record<string, unknown> & {
  metadata?: {
    namespace?: string
    name?: string
    creationTimestamp?: string
  }
  spec?: {
    inputContract?: WorkflowInputContractSchema
    [key: string]: unknown
  }
  status?: {
    phase?: string
    pluginWorkloadSdk?: PluginWorkloadSdkCapabilityStatus
  }
}

export type WorkflowRecipeListResult = {
  items: WorkflowRecipeResource[]
  count: number
}

export type WorkflowRunActor = {
  type: string
  userId?: string
  hostRef?: string
}

export type WorkflowRunExecutionRef = {
  namespace: string
  name: string
}

export type WorkflowRunArtifact = {
  name: string
  format: string
  sizeBytes: number
  createdAt: string
}

export type WorkflowRunListItem = {
  id: string
  source: 'live' | 'audit'
  phase: string
  triggeredAt: string | null
  startedAt: string | null
  completedAt: string | null
  message: string | null
  actor: WorkflowRunActor | null
  executionRef: WorkflowRunExecutionRef | null
  artifacts?: WorkflowRunArtifact[]
}

export type WorkflowRunsResult = {
  items: WorkflowRunListItem[]
  count: number
}

export type WorkflowApprovalDecisionResult = {
  ok: boolean
  run?: WorkflowRunListItem
}

export type WorkflowRunArtifactsResult = {
  artifacts: WorkflowRunArtifact[]
}

export type TeamSummary = {
  id: string
  name: string
  role: Role
}

export type TeamMember = {
  id: string
  email: string
  name: string | null
  role: Role
  status: string
}

export type TeamDirectoryEntry = {
  team: TeamSummary
  members: TeamMember[]
  contextIds: string[]
  agentNames: string[]
}

export type TeamDirectoryResult = {
  currentTeamId: string
  truncated?: boolean
  items: TeamDirectoryEntry[]
  /**
   * Populated when the best-effort attempt to restore the session to the
   * originally selected team fails. The server-side session has already
   * advanced to `currentTeamId` (which differs from `attemptedTeamId`) and
   * the in-memory session token has been updated accordingly, but callers
   * should prompt the user to re-authenticate to recover cleanly.
   */
  restoreFailed?: {
    message: string
    attemptedTeamId: string
    currentTeamId: string
  }
}

export type UserContexts = {
  userId: string
  contextIds: string[]
}

/**
 * Per-agent MCP server list as returned by the session catalog
 * (control-api → external-rest-api). Names only — no URLs or credentials
 * per spec §3.1, §4.1.
 */
export type AgentWithMcpServers = {
  name: string
  /**
   * Human-visible name for the agent (Agent CRD `spec.host`), surfaced by
   * control-api's agent directory (accessReconciliation.buildAgentDirectoryEntry)
   * and threaded through external-rest-api. `spec.host` is required in the CRD,
   * so this is expected to always be present for a real agent; it is optional on
   * the wire only to stay compatible with pre-display API builds.
   */
  displayName?: string
  contextRef: string | null
  provider?: string | null
  mcpServers: Array<{ name: string }>
  /**
   * Canonical GFS grant target for this agent (`1st:<ns>/<name>`), built by
   * control-api's agent directory (accessReconciliation.buildAgentDirectoryEntry).
   * Optional on the wire: servers predating per-agent GFS access omit it, and
   * the Manage modal must skip such agents as grant targets.
   */
  gfsSubject?: { type: 'host'; id: string }
}

export type UserAgents = {
  userId: string
  agentNames: string[]
  agents?: AgentWithMcpServers[]
}

export type TeamContexts = {
  teamId: string
  contextIds: string[]
}

export type TeamAgents = {
  teamId: string
  agentNames: string[]
  agents?: AgentWithMcpServers[]
}

export type AccessCatalogMcpServerEntry =
  | string
  | {
      name?: string
      url?: string
    }

export type AccessCatalog = {
  userId: string
  teamId: string | null
  userContextIds: string[]
  userAgentNames: string[]
  teamContextIds: string[]
  teamAgentNames: string[]
  contextIds: string[]
  agentNames: string[]
  /**
   * Optional scoped MCP map keyed by agent/host ref.
   * Not currently returned by external-rest-api in all environments.
   */
  agentMcpServers?: Record<string, AccessCatalogMcpServerEntry[]>
  /**
   * Optional scoped MCP map keyed by context id.
   * Not currently returned by external-rest-api in all environments.
   */
  contextMcpServers?: Record<string, AccessCatalogMcpServerEntry[]>
  /**
   * Per-agent invocable MCP server names, merged from the user and team
   * catalogs (spec §3.1, §5). Keys are agent names from `agentNames`;
   * missing keys mean the upstream API did not return an
   * agents[] enrichment (older build or K8s listing failure).
   */
  mcpServersByAgent: Record<string, string[]>
  /**
   * Scoped map keyed by agent/host ref to the source context id.
   * Null means the agent was returned without a contextRef.
   */
  agentContextByName: Record<string, string | null>
  /**
   * Optional LLM provider keyed by agent name when the catalog includes it.
   * Older API builds omit provider details, so UI must treat missing values
   * as unknown.
   */
  agentProviderByName?: Record<string, string | null>
  /**
   * Visible name (Agent CRD `spec.host`) keyed by agent `metadata.name`. Built
   * once at this producer boundary from the wire `displayName` (mirroring
   * control-api's `configuredDisplayName || name` guard), so renderer consumers
   * read `agentDisplayByName[name]` directly WITHOUT re-adding a `|| name`
   * fallback (spec Decision #6: the guard lives at the producer, not sprinkled
   * across consumers). Present when the catalog carried any agent display.
   */
  agentDisplayByName?: Record<string, string>
  /**
   * Visible name (Context CRD `spec.displayName`) keyed by context id. Optional
   * field with no dedicated producer on the session path yet (external context
   * display endpoint undecided — spec §8 / UT-7b), so consumers apply the single
   * sanctioned fallback `contextDisplayById[id] ?? id`.
   */
  contextDisplayById?: Record<string, string>
}

export type RpcMcpServer = {
  name: string
  url?: string | null
}

export type RpcAllowedServersResult = {
  userId: string
  contextIds: string[]
  servers: RpcMcpServer[]
}

/**
 * Proactive connectors read-model (spec 11 U2), projected verbatim from
 * rpc-proxy's `GET /api/v1/rpc/connectors` (U1). NON-SECRET policy only —
 * `authKind`/`provider`/`grantScope` — never `auth`/`secretRef`/tokens.
 * The tri-state `status` is derived server-side from the authoritative grant
 * store (`oauthGrantExists`, D4); the desktop never recomputes "connected".
 */
export type RpcConnector = {
  name: string
  provider?: string
  authKind?: 'static' | 'oauth-user' | 'oauth-context'
  grantScope?: 'user' | 'context'
  status: 'authorized' | 'requires_setup' | 'no_oauth'
}

export type RpcAgentConnectors = {
  name: string
  contextRef: string | null
  connectors: RpcConnector[]
}

export type RpcConnectorsResult = {
  userId: string
  agents: RpcAgentConnectors[]
}

export type RpcTokenResult = {
  token: string
  accessScope: RpcAccessScope
  teamId: string | null
  scopes: RpcScope[]
  hostRefs: string[]
  expiresInSeconds: number
}

/** A Mermaid diagram from an agent reply, to draw off the UI renderer. */
export type DiagramDrawRequest = {
  code: string
  theme: 'dark' | 'light'
  fontFamily: string
  /** Width the diagram is laid out for; charts such as Gantt fill it. */
  width: number
}

export type DiagramImage = {
  /** `data:image/svg+xml` URL of the drawn diagram. */
  src: string
  width: number
  height: number
  /** Text alternative: the diagram's own accessible title and description, or a generic one. */
  label: string
}

export type DiagramDrawResult =
  | { ok: true; image: DiagramImage }
  /** `retryable`: the renderer failed, not the code; the same code may draw later. */
  | { ok: false; reason: string; retryable?: boolean }

export type ApprovalMode = 'manual' | 'auto' | 'allow_all'

export type ShellAction = 'once' | 'command' | 'shell'

/** One flag per surface. Desktop may offer "Allow this command" only when its flag is true. */
export interface ShellCardDescriptor {
  channelCommandOffered: boolean
  desktopCommandOffered: boolean
}

/** PATCH approval-mode response. The ceiling may clamp `effectiveApprovalMode` below the stored choice. */
export interface ApprovalModeResult {
  approvalMode: ApprovalMode
  modeCeiling: ApprovalMode
  channelCap: ApprovalMode
  effectiveApprovalMode: ApprovalMode
}

export type HostMessageRequest = {
  content: string
  channelType?: string
  sender?: string
  hostRef?: string
  threadId?: string
  attachments?: HostMessageAttachment[]
  /**
   * Held approval mode for a chat that has no server session yet. The server
   * honors it only on that first create. Omitted when the hold is `manual`.
   */
  approvalMode?: ApprovalMode
  /**
   * Optional per-session model selection piggybacked onto the send (R2 "Option
   * A"). Present only when the user changed the model while the host was
   * suspended, so the `POST /model` write couldn't persist it — mcp-host
   * validates + persists this session selection before running the task.
   */
  model?: string
  /** CAS base captured with a visual message's explicit model choice. */
  modelSelectionRevision?: number
  /**
   * Issue #666 — Global Files selected in the composer, as structured
   * references. mcp-host re-authorizes each one before the task exists.
   */
  fileReferences?: FileReferenceV1[]
  /**
   * The Global Files folder the message is about, as the place to work in.
   * mcp-host re-authorizes it with its own principal before the task exists.
   */
  locationReferences?: LocationReferenceV1[]
  /** What this build draws in a reply (`DESKTOP_DISPLAY_CAPABILITIES`). */
  displayCapabilities?: string[]
  [key: string]: unknown
}

export type HostImageAttachment = {
  id: string
  kind: 'image'
  mimeType: 'image/jpeg' | 'image/png'
  encoding: 'base64'
  dataBase64: string
  filename?: string
}

/**
 * #678 — a document of any type sent inline. `sizeBytes` is the decoded length
 * and `digest.hex` the sha256 of those bytes; mcp-host recomputes both and
 * classifies the bytes itself, so `detectedMediaType` is the renderer's claim.
 */
export type HostFileAttachment = {
  id: string
  kind: 'file'
  filename: string
  /** Media type the OS or browser reported; empty when it reported none. */
  mimeType: string
  detectedMediaType: string
  encoding: 'base64'
  dataBase64: string
  sizeBytes: number
  digest: { algorithm: 'sha256'; hex: string }
}

export type HostMessageAttachment = HostImageAttachment | HostFileAttachment

/**
 * Structured error returned by mcp-host when an LLM call fails.
 * Mirrors the TaskError shape from mcp-host/src/queue/types.ts.
 */
export interface TaskError {
  code: string
  message: string
  retryable: boolean
  provider: string
}

export type HostMessageResponse = {
  success?: boolean
  status?: 'completed' | 'waiting_approval' | 'pending' | 'cancelled' | 'failed' | 'processing'
  response?: string
  error?: TaskError | string
  /**
   * #654 — the model-selection revision the Host holds after this send.
   * Present on a success when the request carried a `model`: the current
   * revision, bumped only when that model differed from the session's effective
   * model and was written (a send on the model the session already runs on,
   * such as the Host default, reports it unchanged). Present on an
   * `LLM_MODEL_SELECTION_CONFLICT` failure as the winning revision to retry on.
   * Absent on an image send refused for its model (`LLM_IMAGE_INPUT_*`), which
   * writes nothing. Its ABSENCE on a success after a piggyback means the Host
   * ignored the selection.
   */
  modelSelectionRevision?: number
  /**
   * #666 — the attachment ids the Host admitted with this message. Absent when
   * the Host predates the field or the send carried no attachments.
   */
  acceptedAttachmentIds?: readonly string[]
  /**
   * #666 — the FileReference ids the Host admitted with this message. A sent
   * reference whose id is missing here did not reach the Host; the message was
   * delivered without it.
   */
  acceptedFileReferenceIds?: readonly string[]
  /**
   * The LocationReference ids the Host admitted with this message. A sent
   * folder whose id is missing here did not reach the Host.
   */
  acceptedLocationReferenceIds?: readonly string[]
  approval?: {
    taskId: string
    requestId: string
    userId?: string
    notification?: string
  }
  [key: string]: unknown
}

export type SessionState = {
  authenticated: boolean
  me: SessionMe | null
  /** Main-process authentication epoch captured with this identity snapshot. */
  sessionGeneration?: number
  /** The authenticated lifetime and service fence for editor work. */
  sandboxUiSessionEpoch?: number
  editorService?: EditorServiceBinding | null
}

/** Why a browser sign-in ended as `failed`, when main knows. */
export type BrowserSignInFailureReason =
  | 'different_environment'
  | 'unavailable'
  | 'no_longer_available'
  | 'environment_changed'

/** The one end state an attempt reaches. A refusal carries a reason from PR 2's closed set. */
export type BrowserSignInEnd =
  | { outcome: 'signed_in' | 'cancelled' | 'timed_out' | 'replaced' }
  | { outcome: 'refused'; reason: DesktopLoginRefusalReason }
  | { outcome: 'failed'; reason?: BrowserSignInFailureReason }

/**
 * What `auth:browserSignInResult` carries and `auth:getBrowserSignInState` returns. The renderer
 * keeps the newer of two snapshots (`newerBrowserSignInSnapshot`).
 */
export type BrowserSignInSnapshot =
  | { attemptId: number | null; phase: 'idle' }
  | { attemptId: number; phase: 'waiting' | 'redeeming' }
  | ({ attemptId: number; phase: 'ended' } & BrowserSignInEnd)

/**
 * What the login screen offers, built by `buildLoginMethodsModel` in main. A `methods` model
 * always has a provider, the password form, or both.
 */
export type LoginMethodsModel =
  | { kind: 'methods'; provider: { label: string } | null; password: boolean }
  | { kind: 'misconfigured' }
  | { kind: 'unreachable' }

/** The model with the generation of the binding it was read for. */
export type LoginMethodsAnswer = { model: LoginMethodsModel; generation: number }

export type BrowserSignInStartResult = { attemptId: number }

export type PasswordLoginResult = SessionState

/**
 * Actionable diagnosis returned after a login failure when the app is pointed at
 * a backend that isn't answering but a local Evenfire (minikube) IS reachable.
 * Surfaced as a one-click "switch to Localhost and retry" affordance so a
 * connection failure against the wrong runtime profile stops reading as a bare
 * "login failed". Computed by `AppService.diagnoseLoginBackend`.
 */
export type LoginBackendHint = {
  /** Runtime-config option to switch to (the localhost option's id). */
  targetOptionId: string
  /** Human label for the switch target, e.g. "Localhost". */
  targetLabel: string
  /** Human label for the backend the user is currently pointed at. */
  activeLabel: string
}

export type InvitationPreview = {
  id: string
  teamId: string
  teamName: string
  email: string
  role: Role
  status: 'pending' | 'accepted' | 'revoked'
  expiresAt: string
  acceptedAt: string | null
  userId: string | null
  passwordPending: boolean
}

export type DesktopRuntimeConfig = {
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl?: string
  appName?: string
}

export type DesktopRuntimeConfigOption = {
  id: string
  label: string
  source: 'file' | 'localhost'
  configPath: string | null
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl: string
  appName: string
}

export type DesktopRuntimeConfigState = {
  configured: boolean
  isLocalhost: boolean
  selectorVisible: boolean
  activeOptionId: string | null
  currentConfig?: DesktopRuntimeConfig
  /**
   * Stable, filesystem-safe namespacing key for the ACTIVE environment (spec
   * §5.1). Derived from `new URL(externalRestApiBaseUrl).origin`; every local
   * cache surface (chat store path, session-token keychain slot, gfs session
   * scope, sandbox partitions) is scoped by this so switching clusters never
   * shows or reconciles another environment's data.
   */
  envKey: string
  storagePath: string
  options: DesktopRuntimeConfigOption[]
}

export type DesktopRuntimeConfigHandoffSelection = {
  runtimeConfigState: DesktopRuntimeConfigState
  sessionGeneration: number
}

export type TokenMetadata = {
  hasSession: boolean
  rpcTokenExpiresAtMs: number | null
  rpcScopes: RpcScope[]
  rpcHostRefs: string[]
}

/**
 * Per-MCP-server health row forwarded from mcp-host through rpc-proxy.
 * Mirror of the server-side type (spec §4.2). Keep in sync with:
 *   mcp-host/src/mcp/serverStatus.ts
 *   rpc-proxy/src/services/mcpHostRestService.ts
 */
export type McpServerState = 'connected' | 'connecting' | 'failed' | 'disabled' | 'unknown'

export type McpServerFailureReason =
  | 'auth_failed'
  | 'upstream_4xx'
  | 'upstream_5xx'
  | 'network'
  | 'handshake'
  | 'timeout'
  | 'not_ready'
  | 'unknown'

export type McpServerHealthRow = {
  name: string
  state: McpServerState
  expected: boolean
  toolCount: number
  reason: McpServerFailureReason | null
  message: string | null
  observedAt: string
}

export type HostRuntimeStatus = {
  hostRef: string
  agent: {
    state: string
    currentTaskId: string | null
    tasksProcessed: number
    tasksSucceeded: number
    tasksFailed: number
    uptime: number
  }
  queue: {
    pending: number
    processing: number
    completed: number
    failed: number
  }
  cronJobs: number
  pendingApprovalsCount: number
  /**
   * Per-MCP-server health. Undefined when the upstream mcp-host is an older
   * build that doesn't emit this field. Desktop merge treats absence as
   * "unknown for every server" (spec §5).
   */
  mcpServers?: McpServerHealthRow[]
  /**
   * When non-null, the Host is refusing new tasks. Today the only value is
   * `llm_key_missing`. UI renders a banner with the message and links the
   * operator to the LLM Secrets tab to fix the underlying Secret.
   * Recovers within ~1 s of the Secret being repaired (no pod restart).
   */
  degraded?: {
    reason: 'llm_key_missing'
    message: string
  } | null
  /**
   * R5 — the provider/model pair currently SERVING this Host. Present only when
   * a fallback policy (`spec.llmPolicy`) is configured on the Host; `fallback:
   * true` means a configured fallback entry is serving (the chat shows a
   * "Running on fallback" badge). On lazy recovery the engine flips `fallback`
   * back to false. Optional for forward/backward compat: older mcp-host builds
   * and Hosts with no policy omit it entirely, and the UI treats absence as "no
   * fallback active" (renders nothing). Mirrors mcp-host StatusResponse.servedBy.
   */
  servedBy?: {
    provider: string
    name: string
    fallback: boolean
  } | null
  observedAt: string
}

export type HostRuntimeHealth = {
  hostRef: string
  status: string
  observedAt: string
}

/**
 * Why a host wake gave no answer about the host. None of these proves or
 * disproves access: the renderer keeps any hold it has and lets the next
 * reconcile classify the host.
 *  - `timeout`: token issuance, the wake request and its token refresh did not
 *    finish inside the wake deadline.
 *  - `auth-transition`: the signed-in owner is changing; no request was sent.
 *  - `token-rate-limited`: issuing the RPC token hit a 429, before the wake route.
 *  - `rate-limited-admission`: a 429 on the wake URL that the wake handler did
 *    not write (an admission layer in front of it).
 *  - `token-failed`: the RPC token (or the team it is issued for) could not be
 *    obtained.
 *  - `http-error`: any other non-2xx answer (404 unknown host, 5xx, a contract
 *    violation).
 *  - `network-error`: the request did not reach rpc-proxy or the body was lost.
 */
export type WakeUnavailableReason =
  | 'timeout'
  | 'auth-transition'
  | 'token-rate-limited'
  | 'rate-limited-admission'
  | 'token-failed'
  | 'http-error'
  | 'network-error'

/**
 * Answer of `rpc:wakeHost`. `ageMs` is the monotonic time from the emission of
 * the request that produced the answer until main returned it, so a cached or
 * shared answer carries its age and the renderer can place the emission on its
 * own clock. 401/403 are not results: they are thrown with the host-access
 * message, like any other host RPC.
 */
export type WakeHostResult =
  | { status: 'active' | 'wake-requested' | 'not-stateless'; ageMs: number }
  | { status: 'rate-limited'; ageMs: number; retryAfterMs: number }
  | { status: 'unavailable'; ageMs: number; reason: WakeUnavailableReason }

export type WakeHostStatus = WakeHostResult['status']

export type HostStatusStreamEvent =
  | { type: 'open'; hostRef: string; observedAt: string }
  | { type: 'status'; status: HostRuntimeStatus }
  | { type: 'error'; message: string }
  | { type: 'closed' }

export type HostActivitySeverity = 'info' | 'warn' | 'error'
export type HostActivityType =
  | 'task.queued'
  | 'task.started'
  | 'task.completed'
  | 'task.failed'
  | 'llm.requested'
  | 'llm.responded'
  | 'llm.failed'
  | 'tool.call.started'
  | 'tool.call.completed'
  | 'tool.call.failed'
  | 'approval.requested'
  | 'approval.approved'
  | 'approval.denied'
  | 'safety.input_blocked'
  | 'safety.output_sanitized'
  | 'queue.depth.changed'
  | 'agent.state.changed'
export type HostActivityEvent = {
  version: '1.0'
  eventId: string
  hostRef: string
  ts: string
  taskId?: string
  type: HostActivityType
  title: string
  severity: HostActivitySeverity
  meta: Record<string, unknown>
  redactions: string[]
}
export type HostActivitySnapshot = {
  hostRef: string
  version: '1.0'
  items: HostActivityEvent[]
  nextCursor: string | null
}
export type HostActivityStreamEvent =
  | { type: 'open'; hostRef: string; observedAt: string }
  | { type: 'activity'; activity: HostActivityEvent }
  | { type: 'error'; message: string }
  | { type: 'closed' }

export type DependencyHealth = {
  externalRestApi: { ok: boolean; detail?: string }
  rpcProxy: { ok: boolean; detail?: string }
}

export type TaskProgressStreamEvent =
  // De-collapsed from `open` (spec-v2 §4.5-1, R6): the connection is established
  // and the server acknowledged the subscription, but the reporter is NOT live
  // yet — the task may be queued behind another (FIFO per session) for up to the
  // server's reporter-wait budget. A `waiting` does NOT prove task liveness, so
  // the renderer must not reset its re-rejoin budget on it (B2b).
  | { type: 'waiting'; taskId: string; hostRef: string }
  | { type: 'open'; taskId: string; hostRef: string }
  | { type: 'tool_start'; data: unknown }
  | { type: 'tool_complete'; data: unknown }
  | { type: 'tool_progress'; data: unknown }
  | { type: 'llm_in_progress'; data: unknown }
  | {
      // Periodic keepalive emitted by mcp-host while waiting on a long
      // LLM completion or silent tool. The TaskTracker watchdog resets on
      // any event, so heartbeats prevent spurious 30s timeouts when a
      // single completion exceeds the threshold.
      type: 'heartbeat'
      data: { taskId: string; iteration: number; elapsedMs: number }
    }
  | {
      type: 'suspended'
      // P1-1: approval event carries only the server-derived displayName, never
      // the raw tool_name (mirrors the REST pendingApproval wire shape).
      data: {
        taskId: string
        requestId: string
        displayName: string
        reason: string
        // U5 (mcp-oauth reactive consent): present ONLY when
        // `reason === 'connect_required'` — the mcp-host emitter attaches this so
        // the desktop renders a "Connect <server>" prompt (not the generic
        // approval prompt) and correlates the later deep-link completion back to
        // this suspension by `mcpServerName`. Absent for `approval_required`.
        mcpServerName?: string
        // `false` when the host refuses to allowlist this call ("Always approve"
        // is hidden). Absent means allowed.
        alwaysApproveAllowed?: false
        /** Present only for an auto shell card. Absent means today's buttons. */
        shellCard?: ShellCardDescriptor
      }
    }
  | { type: 'cancelled'; data: { taskId: string; reason: string } }
  | { type: 'done'; data: unknown }
  | {
      // Phase D unified terminal event — replaces cancelled|error|done
      type: 'terminal'
      data: {
        taskId: string
        status: 'completed' | 'failed' | 'cancelled'
        reason?: string
        error?: { message?: string; code?: string; provider?: string }
      }
    }
  | {
      type: 'error'
      message: string // REQUIRED — every error event carries a human-readable messageP
      data?: {
        // OPTIONAL — present iff this is a structured LLM errorP
        taskId: string
        code: string
        message: string
        retryable: boolean
        provider: string
      }
    }
  // Structured transport give-up (spec-v2 §4.5-2, R6): the main-process bridge
  // exhausted its bounded reconnect (or hit `task_not_found_or_expired`). NOT a
  // task failure — the task is durable server-side; the renderer treats it as a
  // definitive stream-loss and reconciles (re-attach if non-idle, else settle),
  // never as a blind re-attach.
  | { type: 'gone'; reason: string }
  | { type: 'closed' }

// ─── Chat persistence types ───

export interface ChatMetadata {
  id: string // UUID — also used as threadId for backend routing
  title: string // auto-generated or user-edited
  createdAt: string // ISO 8601
  updatedAt: string // ISO 8601
  messageCount: number
  /** Persisted activity aggregates keep dashboards from opening complete chat files. */
  errorCount?: number
  toolCallCount?: number
  /** D.5: a task terminated while this chat was NOT the active view. Drives the
   * sidebar "completed_unread" badge; persisted so it survives an app restart. */
  unreadTerminal?: boolean
  /** ISO 8601 timestamp of the last terminal that set unreadTerminal. */
  lastTerminalAt?: string
  /**
   * The chat was started on this device (New chat or the first send), not
   * opened from a server session. Entries written before this field existed
   * do not have it.
   */
  origin?: 'local'
  /**
   * `updatedAt` is the server's activity, written when a server session was
   * opened here; it is not activity of this device. The first local write that
   * moves `updatedAt` removes it. Only main sets it.
   */
  updatedAtFromServer?: true
  /**
   * The server took a turn of this chat: a stored message carries the task the
   * server created or the server's turn number. A chat started here without it
   * (a first send that failed or was withdrawn) has nothing on the server to
   * list it, so the lists keep it as a local draft. Set by main and never
   * cleared.
   */
  serverAcknowledged?: true
}

/** Fields a new index entry starts with; ignored when the entry already exists. */
export interface ChatCreateOptions {
  title?: string
  /** ISO 8601. Defaults to now. */
  updatedAt?: string
  origin?: 'local'
}

/** The authority identity that owns a local chat deletion. */
export interface ChatAuthorityScope {
  environmentKey: string
  userId: string
  teamId: string | null
}

/** Main-issued fence captured when a delete is queued and rechecked on confirm. */
export interface ChatDeleteFence {
  version: 1
  authorityScope: ChatAuthorityScope
  bindingGeneration: number
  sessionGeneration: number
}

/** Durable tombstone and cleanup identity for one scoped local deletion. */
export interface ChatDeleteTombstone {
  chatId: string
  authorityScope: ChatAuthorityScope
  /**
   * ISO time the hide was settled: hidden by the catalog or rejected, including
   * an `invalid_item` main refused before sending. Absent while it is owed.
   */
  serverHiddenAt?: string
  /** Rejection code the catalog (or main's pre-check) returned for this hide. */
  serverHideRejected?: CatalogHideRejectionCode
}

/** A deleted chat as the session catalog names it. */
export interface ChatTombstoneKey {
  agent: string
  chatId: string
}

/**
 * Tombstones of the bound env + user across every local agent. An agent whose
 * index cannot be read is listed in `failedAgents` instead of failing the call.
 */
export interface ChatTombstoneListing {
  tombstones: ChatTombstoneKey[]
  failedAgents: string[]
}

/**
 * A chat the session catalog listed with messages: the server took a turn of
 * it. The index records it as `serverAcknowledged` when no stored message says so.
 */
export interface ChatServerAcknowledgement {
  agent: string
  chatId: string
}

export interface ChatTombstoneAck extends ChatTombstoneKey {
  /** Set when the hide was rejected; the tombstone is acknowledged either way. */
  rejectedCode?: CatalogHideRejectionCode
}

export interface ChatIndex {
  /** v2 remains readable by pre-paging builds; v3 is accepted and normalized for compatibility. */
  version: 1 | 2 | 3
  lastActiveChatId: string | null
  onboardingDismissed: boolean
  chats: ChatMetadata[]
  /** New deletions are isolated to their complete authority identity. */
  deletedChatTombstones?: ChatDeleteTombstone[]
  /** Durable artifact-cleanup work, retried only in the owning authority scope. */
  pendingChatCleanup?: ChatDeleteTombstone[]
}

export interface ChatDeleteResult {
  cleanupPending: boolean
}

/** Server-reported session lifecycle (D.1). `idle` once no task is in flight. */
export type SessionLifecycleState = 'idle' | 'processing' | 'awaiting_approval'

/** Pending tool-approval descriptor surfaced by the server (D.1). P1-1: the REST
 *  wire is `{requestId, displayName}` — never the raw tool_name. */
export interface PendingApprovalLite {
  requestId: string
  displayName: string
  // U5 (mcp-oauth reactive consent): additive. `reason === 'connect_required'`
  // marks a suspension that needs an OAuth "Connect <server>" flow rather than a
  // generic tool approval; `mcpServerName` identifies the server to connect and
  // correlates the deep-link completion back to this suspension.
  // Absent on ordinary `approval_required` suspensions (byte-identical there).
  reason?: string
  mcpServerName?: string
  // `false` when the host refuses to allowlist this call ("Always approve" is
  // hidden). Absent means allowed.
  alwaysApproveAllowed?: false
  /** Auto shell card. Absent on a restarted card and on every non-shell card. */
  shellCard?: ShellCardDescriptor
  /** Desktop command preview. Absent means the command was not shown. */
  inputPreview?: { text: string; truncated: boolean }
}

/**
 * Result of an approve/deny RPC (spec-v2 §4.7.4 client-contract prerequisite).
 * mcp-host answers HTTP 200 with `{success:false, error:'<string>'}` for an
 * already-decided request ("No pending approval for request …" / "Task is no
 * longer awaiting approval") — the old client discarded the body and reported a
 * FALSE success. approve/deny now parse the body and surface this structured
 * result end-to-end (rpcProxyClient → appService → ipc → preload → renderer) so
 * the renderer can distinguish `already_decided` (converge, no revert) from a
 * genuine failure. A non-ok HTTP / network error still throws.
 */
export interface ApprovalDecisionResult {
  success: boolean
  error?: string
  // Structured failure code. `denial_not_saved`: the host cancelled the call and
  // consumed the approval, but could not durably record the denial.
  code?: string
}

/**
 * Result of `GET /api/v1/rpc/hosts/:hostRef/sessions/:agent/:chatId/messages`.
 * F5: this is the single source of truth for the loadSessionMessages wire shape,
 * shared by `rpcProxyClient` and `appService` and mirrored by `renderer.d.ts`. It
 * MUST carry the recovery fields (`state`/`activeTaskId`/`pendingApproval`) and
 * per-turn `tool_steps` the server returns — the renderer's stream-loss reconcile
 * (P1 seed + P2 rejoin) reads them, so dropping them from the declared type was a
 * latent refactor hazard.
 */
export interface SessionMessagesResult {
  agent: string
  chatId: string
  totalTurns?: number
  oldestTurnNumber?: number
  latestTurnNumber?: number
  /** True only when older turns exist before the returned non-empty window. */
  hasMoreBefore?: boolean
  /** True only when newer turns exist after the returned non-empty window. */
  hasMoreAfter?: boolean
  state?: SessionLifecycleState
  activeTaskId?: string
  pendingApproval?: PendingApprovalLite
  tokens?: SessionTokensLite
  approvalMode?: ApprovalMode
  modeCeiling?: ApprovalMode
  channelCap?: ApprovalMode
  effectiveApprovalMode?: ApprovalMode
  shellClassifierAvailable?: boolean
  turns: Array<{
    number: number
    user_input: string
    response?: string
    started_at: string
    completed_at?: string
    tokens?: SessionTokensLite
    tool_steps?: MessageToolStep[]
  }>
}

export interface SessionMessagesQuery {
  limit?: number
  beforeTurn?: number
  afterTurn?: number
}

export interface SessionsListQuery {
  agent?: string
  limit?: number
  cursor?: string
}

export interface CatalogSessionsQuery {
  agent?: string
  limit?: number
  cursor?: string
}

export type CatalogSessionItem = SessionCatalogItemV1

export type CatalogHideItem = HiddenItemV1

export interface CatalogSessionsPage {
  items: CatalogSessionItem[]
  nextCursor?: string
}

export type CatalogHideRejectionCode = HideRejectionCode

export type CatalogHideResult =
  | {
      status: 'ok'
      hidden: number
      /** `index` is the position in the batch the renderer sent. */
      rejected: Array<{ index: number; code: CatalogHideRejectionCode }>
    }
  | { status: 'scope_changed' }

export interface SessionsListResult {
  items: Array<{
    agent: string
    chatId: string
    turnCount: number
    messageCount?: number
    /**
     * Server-authoritative session title (spec 15 §2.1). Absent when the host
     * predates the feature or the session has no materialized title yet — the
     * client then falls back to the local cache or a placeholder (§2.2 cases
     * B/D). Sanitized on read in `parseSessionsListResult` (the client never
     * trusts a title minted by another device or an older host).
     */
    title?: string
    lastActivityAt: string
    state?: SessionLifecycleState
    activeTaskId?: string
    pendingApproval?: PendingApprovalLite
    tokens?: SessionTokensLite
    approvalMode?: ApprovalMode
    modeCeiling?: ApprovalMode
    channelCap?: ApprovalMode
    effectiveApprovalMode?: ApprovalMode
    shellClassifierAvailable?: boolean
  }>
  nextCursor?: string
  /**
   * Number of wire items the parser dropped as malformed (R1-H1). Present only
   * when > 0. A session catalog is parsed tolerantly — one corrupt entry must not
   * blank the whole sidebar — but the drop must stay observable: this count lets a
   * consumer see that the returned `items` is shorter than what the server sent,
   * instead of a chat vanishing with no trace.
   */
  droppedItemCount?: number
}

// F5 compile-time guard: `SessionMessagesResult` MUST keep carrying the recovery
// fields the renderer's stream-loss reconcile depends on (P1 seed + P2 rejoin).
// This lives in `src/**` so `build:main` (tsc -p tsconfig.json) enforces it — the
// runtime test in `test/` is NOT typechecked by any project script, so it can't.
// Removing/renaming any field below collapses `_RecoveryFields` to `never` and
// fails the build.
type _RecoveryFields = SessionMessagesResult extends {
  state?: SessionLifecycleState
  activeTaskId?: string
  pendingApproval?: PendingApprovalLite
}
  ? true
  : never
const _sessionMessagesResultCarriesRecoveryFields: _RecoveryFields = true
void _sessionMessagesResultCarriesRecoveryFields

/** Lifetime token totals for a session, surfaced by the server. `cacheRead`/
 *  `cacheWrite` are present only when the model reports cache info (Anthropic);
 *  absent for providers that don't (OpenAI / zai / bailian). Omitted entirely
 *  until the session has had its first LLM call. */
export interface SessionTokensLite {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

/**
 * Snapshot of the composition of the prompt sent in the last turn — a per-bucket
 * breakdown of the CURRENT context window (not lifetime totals; that's
 * {@link SessionTokensLite}). Surfaced on-demand by
 * `GET /api/v1/rpc/hosts/:hostRef/sessions/:agent/:chatId/context-breakdown`.
 *
 * `buckets` are raw local token counts used as PROPORTIONS; absolute per-bucket
 * tokens are derived in the UI by scaling to `totalInputTokens`
 * (`round(bucket / Σbuckets × totalInputTokens)`). `cacheHitRate` is present ONLY
 * when the model reports cache info (Anthropic); absent otherwise.
 *
 * `…Lite` is the renderer-facing alias of the server `ContextBreakdownWire`,
 * mirroring `SessionTokensLite` ↔ `SessionTokensWire`. This is the single source
 * of truth shared by `rpcProxyClient`, `appService`, and `renderer.d.ts`.
 */
export interface ContextBreakdownLite {
  buckets: {
    messages: number
    systemTools: number
    metaContext: number
    systemPrompt: number
  }
  totalInputTokens: number
  maxTokens: number
  /** totalInputTokens / maxTokens (0 when maxTokens is 0). */
  fillRatio: number
  /** cache_read / (cache_read + input); only when the model reports cache (#11). */
  cacheHitRate?: number
  capturedAtTurn: number
}

/** Wire alias kept identical to the server `ContextBreakdownWire` projection. */
export type ContextBreakdownWire = ContextBreakdownLite

/**
 * Result of `GET …/sessions/:agent/:chatId/context-breakdown`. `breakdown` is
 * `null` when the session has no snapshot yet (cold-load / fresh session) — the
 * server returns the same anti-enumeration 404 when the session doesn't exist
 * for the caller, which the bridge surfaces as `{ breakdown: null }`.
 */
export interface ContextBreakdownResult {
  breakdown: ContextBreakdownLite | null
}

/**
 * One selectable model for a host's active provider (R2 model selector). The
 * allowlist is operator-declared (R3); `displayName`/`contextWindowTokens` are
 * optional operator metadata. Mirrors the rpc-proxy wire shape 1:1.
 */
export interface HostModelOption {
  name: string
  displayName?: string
  contextWindowTokens?: number
  /**
   * Image-input capability projected by the host for this model (issue #654).
   * Optional and additive: a host that predates the projection omits it, which
   * normalizes to `unknown` — text stays allowed and image attachments are
   * blocked with an explicit reason. Never inferred from provider/model name.
   */
  imageInput?: ImageInputDecision
  /** Last-known catalog row; hidden from new picks unless it is already selected. */
  stale?: boolean
  /** Operator-disabled catalog row; hidden from new picks unless it is already selected. */
  disabled?: boolean
}

/**
 * Result of `GET …/hosts/:hostRef/models?chatId=…` (scope `host:session:read`).
 * `sessionModel` is the per-session selection (null → use `hostDefault`).
 * `sessionModelBlocked` names a previously-selected model that fell out of the
 * allowlist (the runtime reverted it to the default, R2.2). `degraded` means the
 * allowlist ConfigMap is unavailable, so only the default may be used (R3.5).
 *
 * The bridge returns `null` (not this shape) when the host predates the endpoint
 * (404/501) — the selector then hides entirely (compat, like `mcpServers?`).
 */
export interface HostModelsResult {
  provider: string
  hostDefault: string
  sessionModel: string | null
  sessionModelBlocked?: string
  degraded: boolean
  models: HostModelOption[]
  /**
   * Revision of the session selection this projection was read at (issue #654
   * CAS). Optional: when the host does not project it, the renderer never sends
   * `expectedRevision`, so selection writes stay backwards compatible.
   */
  modelSelectionRevision?: number
}

/**
 * Result of `POST …/hosts/:hostRef/model` (scope `host:model:write`). The swap
 * applies to the NEXT task only — in-flight tasks finish on their captured model
 * (R2.5), which the UI surfaces as "applies to your next message". A rejected
 * model (not in the allowlist) is a 403 `{error:'model_not_allowed'}`, surfaced
 * as a thrown error the caller detects — never this shape.
 */
export interface SetHostModelResult {
  effective: 'next-task'
  provider: string
  model: string
  /** Revision after this accepted write; feeds the next CAS attempt. */
  modelSelectionRevision?: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  /** Authoritative server turn ordinal used for delta reconciliation and paging. */
  serverTurnNumber?: number
  /** mcp-host task that produced/owns this message — used to rejoin after reload (D.3, v2). */
  task_id?: string
  attachments?: ChatMessageAttachment[]
  /** True when this message represents a structured error returned by mcp-host. */
  isError?: boolean
  /** Local-only durable message that must not be evicted by server window reconciliation. */
  preserveLocal?: boolean
  /** LLM error code, e.g. "LLM_AUTHENTICATION_FAILED". Present when isError is true. */
  errorCode?: string
  /** LLM provider name, e.g. "zai". Present when isError is true. */
  errorProvider?: string
  /** Per-turn token usage for the assistant message of this turn (from /messages).
   *  Absent on user messages and on turns with no recorded usage. */
  tokens?: SessionTokensLite
  /** Tools used in the turn that produced this assistant message — persisted so
   *  the progress stepper's "N tools" list survives a reload / cold-load (the live
   *  SSE steps are renderer-only). Minimal, serializable shape (no raw args/output).
   *  Absent on user messages and on turns with no tool calls. */
  toolSteps?: MessageToolStep[]
}

/**
 * Controls how an authoritative server page is persisted locally.
 *
 * `activeTaskIds` lets the main process protect the same optimistic slots as
 * the renderer while merging the authoritative window into local history.
 */
export interface ReplaceChatMessagesOptions {
  activeTaskIds?: string[]
}

/**
 * The minimal, serializable subset of a tool call needed to render the desktop
 * progress stepper's collapsed "N tools" / "More details" view after a reload.
 * Mirrors the server `TurnToolStepWire` and the live `ProgressStep` (downsampled).
 * Deliberately omits raw arguments and tool output.
 */
export interface MessageToolStep {
  toolName: string
  displayName: string
  state: 'completed' | 'error'
  durationMs?: number
  errorSummary?: string
}

export interface ChatMessageAttachment {
  id: string
  type:
    | 'plugin'
    | 'connector'
    | 'agent_file'
    | 'global_file'
    | 'global_folder'
    | 'uploaded_file'
    | 'response_file'
  label: string
  tooltip?: string
  addedOrder?: number
  filename?: string
  mimeType?: string
  encoding?: 'base64'
  dataBase64?: string
  sizeBytes?: number
  /** Reference identity survives server-turn display parsing for Resend. */
  filesystemName?: string
  path?: string
  drive?: string
  resourceId?: string
  gfsUri?: string
  /** Listed GFS identity required to resend a structured global-file reference. */
  version?: number
  bytes?: number
}

export interface ChatFile {
  /** v1 had no per-message task_id; v2 persists it. loadMessages reads both. */
  version: 1 | 2
  chatId: string
  messages: ChatMessage[]
}
