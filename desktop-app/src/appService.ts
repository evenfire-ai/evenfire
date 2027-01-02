import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseSessionCatalogPage } from '@clerum/session-catalog-contract'
import { AuthClient } from './authClient.js'
import {
  type BrowserSignInAttempt,
  BrowserSignInAttempts,
  type BrowserSignInClock,
  createBrowserSignInSecrets,
  mapDesktopLoginErrorLink,
  mapRedeemAnswer,
  parseRedeemResult,
} from './browserSignIn.js'
import {
  type DesktopLoginLink,
  type RedeemHttpAnswer,
  buildDesktopLoginPageUrl,
  buildLoginMethodsModel,
  parseDesktopLoginLink,
  readUsableOidc,
} from './browserSignInModel.js'
import { sameChatDeletionIdentity } from './chatStore.js'
import { bindChatStoreForUser, unbindChatStore } from './chatStoreBinding.js'
import {
  clearDesktopRuntimeConfigSelection,
  config,
  deleteDesktopRuntimeConfigOption,
  describeDesktopEnvironment,
  getActiveDeploymentProfileUiBaseUrl,
  getActiveEnvKey,
  getActiveLegacyEnvKeys,
  getActiveRuntimeConfigOptionId,
  getDesktopRuntimeConfigState,
  getKnownDesktopRestEndpoints,
  hydrateDesktopRuntimeConfig,
  isDesktopRuntimeConfigured,
  resolveEnvKey,
  saveDesktopRuntimeConfig,
  selectDesktopRuntimeConfigOption,
  validateRpcProxyBaseUrl,
} from './config.js'
import {
  canonicalizeDesktopRestEndpoint,
  sameDesktopRestEndpoint,
} from './desktopEnvironmentUrl.js'
import { fetchBoundedBytes, streamBoundedBytes } from './gfs/boundedDownload.js'
import { type DelegationAffordances, delegationAffordances } from './gfs/delegation.js'
import {
  type EditorCandidateInput,
  type EditorInvocation,
  type EditorReadInput,
  type EditorRequestReceipt,
  type EditorWorkspaceFence,
  editorDeadlineAtReceipt,
  editorRouteUrl,
  editorServiceBinding,
  isEditorIfMatch,
  sameEditorService,
} from './gfs/editorAuthority.js'
import {
  type EditorReadFailure,
  type EditorSaveOutcome,
  classifyEditorReadFailure,
  classifyEditorSave,
} from './gfs/editorOutcome.js'
import { MAX_EDITOR_BYTES, isEditorSupportedName } from './gfs/editorPolicy.js'
import {
  type EditorTextCodec,
  EditorTextError,
  decodeEditorText,
  encodeEditorText,
} from './gfs/editorTextCodec.js'
import {
  EditorContentError,
  fetchEditorContent,
  resolveEditorResource,
} from './gfs/editorTransport.js'
import {
  DesktopGfsUploadJob,
  DesktopUploadCapabilityError,
  type DesktopUploadInput,
  type DesktopUploadSession,
  type DesktopUploadTransport,
  formatGfsUploadLimit,
} from './gfs/upload.js'
import {
  GfsClient,
  type GfsResourceView,
  GfsUriError,
  type ResolvedGfsResource,
  parseGfsUri,
  parseSubjectKey,
} from './gfs/uriHandler.js'
import {
  type GfsWatchClient,
  type GfsWatchClientDeps,
  type GfsWatchSessionVerdict,
  createGfsWatchClient,
} from './gfs/watchClient.js'
import { bindingOf } from './gfs/watchProtocol.js'
import {
  ApiError,
  type SessionSend,
  type SessionSendOptions,
  encodedBodyBytes,
  requestJson,
  retryTransientOnce,
  withTimeout,
} from './httpClient.js'
import { MemberRegistrationServiceClient } from './memberRegistrationServiceClient.js'
import { tryGetPluginSdkRuntime } from './pluginSdkRuntime.js'
import { type PinnedPluginSurface, resolvePluginSurface } from './pluginSurfaceRegistry.js'
import {
  getDiscoveredProfileUiOrigin,
  refreshProfileOrigin,
  retainProfileOriginsForRestUrls,
} from './profileOriginDiscovery.js'
import { RpcProxyClient } from './rpcProxyClient.js'
import { RpcTokenManager } from './rpcTokenManager.js'
import {
  SessionCore,
  type SessionCoreEvent,
  type SessionEnvironment,
  SessionUnavailableError,
  type SessionVerdict,
} from './session/sessionCore.js'
import {
  type SessionCredential,
  isProfileOf,
  readSessionCredential,
} from './session/sessionCredential.js'
import { type SessionClock, answerWithin } from './session/sessionRenewal.js'
import { mapHideBatchResponse, prepareHideBatch } from './sessionCatalogHideBatch.js'
import type { SessionExit, SessionExitInProgress, SessionExitReason } from './sessionExit.js'
import { SESSION_UNCONFIRMED_REASON, SessionUnconfirmedError } from './sessionUnconfirmed.js'
import {
  ContextSharedFilesystemSummary,
  SharedFileListResult,
  SharedFilesClient,
} from './sharedFilesClient.js'
import { TokenStore } from './tokenStore.js'
import {
  AccessCatalog,
  AgentWithMcpServers,
  ApprovalDecisionResult,
  ApprovalMode,
  ApprovalModeResult,
  BrowserSignInSnapshot,
  BrowserSignInStartResult,
  CatalogHideItem,
  CatalogHideRejectionCode,
  CatalogHideResult,
  CatalogSessionsPage,
  CatalogSessionsQuery,
  ChatAuthorityScope,
  ContextBreakdownResult,
  DependencyHealth,
  DesktopAppInfo,
  DesktopReleaseStatus,
  DesktopRuntimeConfig,
  DesktopRuntimeConfigHandoffSelection,
  ExternalChannelsSummary,
  HostActivitySnapshot,
  HostActivityStreamEvent,
  HostMessageRequest,
  HostMessageResponse,
  HostModelsResult,
  HostRuntimeStatus,
  HostStatusStreamEvent,
  LoginBackendHint,
  LoginMethodsAnswer,
  LoginResult,
  LogoutResult,
  PasswordLoginResult,
  PendingWorkflowApproval,
  ProfileSettingsOpenOptions,
  RpcAllowedServersResult,
  RpcConnectorsResult,
  RpcScope,
  SessionMe,
  SessionMessagesQuery,
  SessionMessagesResult,
  SessionRenewalState,
  SessionState,
  SessionsListQuery,
  SessionsListResult,
  SetHostModelResult,
  ShellAction,
  TaskProgressStreamEvent,
  TeamDirectoryResult,
  TeamSummary,
  TokenMetadata,
  UpdateNotificationPreferencesInput,
  UserNotificationPreferences,
  WakeHostResult,
  WakeUnavailableReason,
  WorkflowApprovalDecisionResult,
  WorkflowNotificationStreamEvent,
  WorkflowRecipeListResult,
  WorkflowRunArtifactsResult,
} from './types.js'

// The single wake scope. A finite (non-streaming) Host operation carries this
// IN ADDITION to its functional scope so a suspended stateless Host wakes
// bounded-and-once for that operation (issue #791). control-api intersects the
// requested scopes against the caller's grants before issuance, so requesting
// the wake scope never widens a caller who was not granted it.
// Upper bound for a single backend-reachability probe used by
// `diagnoseLoginBackend`. Kept short so a post-login-failure diagnosis never
// makes the failure feel slower than it already did.
const BACKEND_PROBE_TIMEOUT_MS = 1500

const HOST_WAKE_SCOPE: RpcScope = 'host:wake:write'
const PROFILE_UI_BASE_URL_ORIGIN_ERROR =
  'PROFILE_UI_BASE_URL must be an origin URL with a root pathname and no search parameters'

type RuntimeConfigDiscovery = {
  profileId: string | null
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl: string
  appName: string
}

function normalizeExplicitProfileUiBaseUrl(rawValue: string): string | null {
  const value = rawValue.trim()
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return null
  }
  if (url.pathname !== '/' || url.search) return null
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

function requireProfileUiBaseUrlForBrowserAction(): string {
  if (!config.desktopProfileUiBaseUrlExplicit) {
    return getDiscoveredProfileUiOrigin() ?? config.desktopProfileUiBaseUrl
  }
  const explicitBaseUrl = normalizeExplicitProfileUiBaseUrl(config.desktopProfileUiBaseUrl)
  if (!explicitBaseUrl) {
    throw new Error(PROFILE_UI_BASE_URL_ORIGIN_ERROR)
  }
  return explicitBaseUrl
}

/**
 * Guarded wrapper around `shell.openExternal` for URLs that originate in data
 * (server responses, config, deep-links) rather than fixed constants. Electron
 * hands a non-web scheme (`file:`, `javascript:`, `data:`, a custom protocol
 * such as `clerum://`) straight to the OS protocol handler, so every
 * data-derived URL is scheme-checked before it can reach the browser.
 *
 * `requireHttps` pins OAuth authorize URLs to `https:` — real providers never
 * issue a plaintext authorize endpoint. The default also permits `http:` for
 * profile-ui links, which legitimately run on `http://localhost` in local dev
 * (see `normalizeExplicitProfileUiBaseUrl`, which accepts both schemes).
 *
 * On rejection only the offending scheme is surfaced — never the full URL,
 * whose query string may carry tokens or other secrets.
 */
async function openExternalDataUrl(
  rawUrl: string,
  options: { requireHttps?: boolean } = {}
): Promise<void> {
  const value = String(rawUrl ?? '')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Refusing to open a malformed external URL')
  }
  const allowedProtocols = options.requireHttps ? ['https:'] : ['https:', 'http:']
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`Refusing to open external URL with unsupported scheme "${parsed.protocol}"`)
  }
  const { shell } = await import('electron')
  await shell.openExternal(value)
}

/**
 * Finite-operation scope matrix — the single source of truth for the exact
 * scope array each finite (single request/response) Host RPC operation requests,
 * keyed by operation family (plan §11.4). EVERY entry carries HOST_WAKE_SCOPE:
 * these are the on-demand, user-driven operations that may legitimately wake a
 * suspended stateless Host. rpc-proxy still enforces each route's own functional
 * `requireScope`; the wake scope here only lets that same operation pull a
 * suspended Host back up.
 *
 * Streams and observability reads are DELIBERATELY absent (see
 * HOST_OBSERVABILITY_SCOPES): they keep narrow read scopes with NO wake scope so
 * background polling and SSE streams can never defeat scale-to-zero. Adding a
 * family here is the ONLY place the wake grant is requested — never append
 * HOST_WAKE_SCOPE at a call site.
 *   - `model`: writing the per-session selection (POST /model) is gated by the
 *     dedicated write scope (the swap's blast radius is the caller's own
 *     session); wake is added so selecting a model on a suspended Host brings it
 *     up. Reading the model list (GET /models) of a chat rides the `session`
 *     family; without a chat it rides the observability `models` entry instead.
 *   - `approval`: the tool-call surface only (approveToolCall/denyToolCall).
 *     `decideWorkflowApproval` (`host:workflow-approval:decide`) is a separate
 *     surface and is intentionally NOT in this matrix.
 */
const HOST_FINITE_OPERATION_SCOPES: Record<
  'message' | 'session' | 'model' | 'artifact' | 'approval',
  RpcScope[]
> = {
  message: ['host:message:invoke', 'host:task:read', HOST_WAKE_SCOPE],
  session: ['host:session:read', HOST_WAKE_SCOPE],
  model: ['host:model:write', HOST_WAKE_SCOPE],
  artifact: ['host:activity:read', 'host:task:read', HOST_WAKE_SCOPE],
  approval: ['host:approval:write', HOST_WAKE_SCOPE],
}

/**
 * Observability scope matrix — status/activity reads plus every SSE stream.
 * DELIBERATELY never contains HOST_WAKE_SCOPE: a suspended stateless Host must
 * stay suspended under polling/streaming, or observability would defeat
 * scale-to-zero. The negative scope tests assert no entry here carries wake.
 */
const HOST_OBSERVABILITY_SCOPES: Record<'status' | 'activity' | 'models', RpcScope[]> = {
  status: ['host:status:read'],
  activity: ['host:activity:read'],
  // The model list read with no chat: the composer of an agent without a chat
  // loads it on mount and on every window focus, neither of which is a user
  // gesture that may wake the host. A suspended host answers it with an error.
  models: ['host:session:read'],
}

// Named views onto the matrices so existing call sites stay byte-identical.
const HOST_WAKEABLE_OPERATION_SCOPES: RpcScope[] = HOST_FINITE_OPERATION_SCOPES.message
const HOST_STATUS_SCOPES: RpcScope[] = HOST_OBSERVABILITY_SCOPES.status
const HOST_ACTIVITY_SCOPES: RpcScope[] = HOST_OBSERVABILITY_SCOPES.activity
const HOST_SESSION_SCOPES: RpcScope[] = HOST_FINITE_OPERATION_SCOPES.session
const HOST_MODEL_SCOPES: RpcScope[] = HOST_FINITE_OPERATION_SCOPES.model
// Spec 15 Fase B — explicit user rename. A dedicated WRITE scope, distinct from
// `host:session:read` (so a read/navigation token can never rename), and
// DELIBERATELY NOT wake-eligible: it carries no HOST_WAKE_SCOPE. Rename is
// optimistic local-first and reconciles on the next session catalog read, and
// rpc-proxy's PATCH route is non-wake too — granting wake here would turn a
// rename into a cheap "wake my pod" primitive. Kept OUT of
// HOST_FINITE_OPERATION_SCOPES (whose every entry carries wake, asserted by
// appService.wakeScopeMatrix.issue791.test.ts) for exactly that reason.
const HOST_SESSION_TITLE_SCOPES: RpcScope[] = ['host:session:write']
// Mode changes use the approve route's scope and copy its wake-and-hold, so
// this call asks for host:approval:write and host:wake:write. Rename stays
// non-wake on HOST_SESSION_TITLE_SCOPES.
const HOST_APPROVAL_MODE_SCOPES: RpcScope[] = ['host:approval:write', 'host:wake:write']
const HOST_ARTIFACT_SCOPES: RpcScope[] = HOST_FINITE_OPERATION_SCOPES.artifact
const HOST_APPROVAL_SCOPES: RpcScope[] = HOST_FINITE_OPERATION_SCOPES.approval
const MCP_SERVERS_LIST_SCOPES: RpcScope[] = ['mcp:servers:list']
// U5 (mcp-oauth reactive consent): "Connect <server>" reuses the SAME capability
// the desktop already holds to invoke mcp tools — connecting is a precondition of
// invoking, so rpc-proxy gates the authorize-url route on this scope (no new
// scope is minted). The token is host-bound to the suspended conversation's
// hostRef, which the user demonstrably has access to.
const MCP_SERVER_INVOKE_SCOPES: RpcScope[] = ['mcp:server:invoke']
const SANDBOX_UI_VIEW_SCOPES: RpcScope[] = ['sandbox:ui:view']
// hostRefs is required by control-api's RPC token issuance (see
// `issueRpcAccessToken` — it returns null for empty hostRefs). The
// `sandbox:ui:view` scope is recipe-bound, not host-bound, so we pass a
// sentinel that doesn't collide with any real host. rpc-proxy's view/*
// path doesn't read hostRefs; the cookie + path pair is the per-recipe gate.
const SANDBOX_UI_HOST_REF_SENTINEL = 'sandbox-ui'

// Wake cache: one wake HTTP per host per window, for answers and failures alike.
// A failure is cached too, so a host that keeps failing is not re-asked by every
// chat the user opens inside the window. `fresh` callers skip it.
const WAKE_CACHE_TTL_MS = 60_000
// Bounded map: evict the oldest entry past this many distinct hosts.
const WAKE_CACHE_MAX_HOSTS = 256
// Bounds the whole wake (token issuance, the POST and its token refresh). The
// wake route answers without holding, so 10s only cuts a half-open connection
// or a stuck token queue, which would otherwise wait out undici's 300s.
export const WAKE_REQUEST_TIMEOUT_MS = 10_000
// A `fresh` wake younger than this returns the answer already in hand when it
// is a host answer (200/202/409/rate-limited), so a renderer clicking Retry in a
// loop cannot turn into one wake POST per click. Failures are always re-asked.
// Well under the store's 45s re-emission, which therefore always asks again.
export const WAKE_FRESH_MIN_INTERVAL_MS = 5_000

type WakeAnswer =
  | {
      status: 'active' | 'wake-requested' | 'not-stateless'
      retryAfterMs?: undefined
      reason?: undefined
    }
  | { status: 'rate-limited'; retryAfterMs: number; reason?: undefined }
  | { status: 'unavailable'; reason: WakeUnavailableReason; retryAfterMs?: undefined }

/** A wake answer without its age, or the 401/403 to re-throw to every caller. */
type WakeOutcome = { kind: 'result'; result: WakeAnswer } | { kind: 'access-error'; error: unknown }

type WakeCacheEntry = {
  authEpoch: number
  /** `wakeClock()` at the emission of the request that produced the outcome. */
  issuedAt: number
  expiresAt: number
  outcome: WakeOutcome
}

type WakeInFlight = { authEpoch: number; issuedAt: number; promise: Promise<WakeOutcome> }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runs `operation` against a deadline that covers all of it. On expiry the
 * operation's signal is aborted and `onTimeout` decides the outcome (return a
 * value or throw); a late settlement of the operation is ignored.
 */
function raceWithDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  onTimeout: () => T
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      try {
        resolve(onTimeout())
      } catch (error) {
        reject(error)
      }
    }, timeoutMs)
  })
  const run = operation(controller.signal)
  // The loser of the race must not surface as an unhandled rejection.
  run.catch(() => undefined)
  return Promise.race([run, deadline]).finally(() => clearTimeout(timer))
}

/** 200/202/409 or the wake handler's own 429: not a failure to reach the host. */
function isWakeAnswerFromHost(outcome: WakeOutcome): boolean {
  return outcome.kind === 'result' && outcome.result.status !== 'unavailable'
}

function classifyWakeFailure(hostRef: string, error: unknown): WakeOutcome {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
    return { kind: 'access-error', error }
  }
  console.warn(`[AppService] wakeHost failed host=${hostRef}: ${errorText(error)}`)
  if (error instanceof ApiError) {
    const reason: WakeUnavailableReason =
      error.status === 429 ? 'rate-limited-admission' : 'http-error'
    return { kind: 'result', result: { status: 'unavailable', reason } }
  }
  return { kind: 'result', result: { status: 'unavailable', reason: 'network-error' } }
}

function retryAfterDelayMs(error: unknown): number {
  if (!(error instanceof ApiError) || error.status !== 429 || !error.retryAfter) return 0
  if (!/^\d+$/.test(error.retryAfter.trim())) return 0
  const seconds = Number(error.retryAfter)
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0
}

function compareSemverLike(left: string, right: string): number {
  const parse = (value: string) =>
    value
      .split(/[.-]/)
      .slice(0, 3)
      .map(part => Number.parseInt(part.replace(/\D.*/, ''), 10))
      .map(part => (Number.isFinite(part) ? part : 0))
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0)
    if (delta !== 0) return delta > 0 ? 1 : -1
  }
  return 0
}

function normalizeVersion(value: unknown): string | null {
  const version = String(value || '').trim()
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? version : null
}

function readDesktopPackageVersion(): string | null {
  const envVersion = normalizeVersion(process.env.npm_package_version)
  if (envVersion) return envVersion

  const candidates = [
    path.join(__dirname, '..', 'package.json'),
    path.join(process.cwd(), 'package.json'),
  ]
  for (const candidate of candidates) {
    try {
      const packageJson = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown }
      const packageVersion = normalizeVersion(packageJson.version)
      if (packageVersion) return packageVersion
    } catch {
      // Keep the release check best-effort in dev mode.
    }
  }
  return null
}

function resolveDesktopAppVersion(desktopApp: { isPackaged: boolean; getVersion: () => string }) {
  return desktopApp.isPackaged
    ? desktopApp.getVersion()
    : readDesktopPackageVersion() || desktopApp.getVersion()
}

/** Known progress event types forwarded from host SSE to desktop consumers. */
const KNOWN_PROGRESS_EVENTS = new Set([
  'tool_start',
  'tool_complete',
  'tool_progress',
  'llm_in_progress',
  'suspended',
  // Keepalive surfaced by the SSE parser — forwarded so the renderer's task
  // watchdog resets on it (the tracker bumps lastEventAt on every event).
  'heartbeat',
])

// stream-recovery (A): bounded reconnect of a dropped progress stream before
// surfacing an error. Total worst-case (~3 attempts + backoff + per-attempt
// timeout) stays under the renderer's 30s watchdog so B backstops either way.
const MAX_RECONNECT_ATTEMPTS = 3
const RECONNECT_BASE_DELAY_MS = 500
const RECONNECT_MAX_DELAY_MS = 2000
// F3: the 8s bound guards CONNECTION ESTABLISHMENT only — the window between
// opening the HTTP request and receiving the first server bytes. mcp-host emits
// `waiting` immediately on flushing the SSE headers (`routes.ts` handleProgress
// StreamRoute), so a `waiting` proves the connection is established and clears
// this timer.
const RECONNECT_ATTEMPT_TIMEOUT_MS = 8000
// F3: after `waiting`, mcp-host blocks in `progressReporterRegistry.waitFor(taskId,
// 180_000)` (main.ts) before it can send `open` — and sends NO keepalive until
// after `open` (same route handler). So the legitimate pre-`open` wait can be up to
// 180s; the 8s establishment bound must NOT police it (that synthesized a false
// stream-loss terminal while the task was alive → false reconcile → P1/P2). This
// longer bound matches the server's reporter-wait budget plus margin: the server
// itself ends the stream with `task_not_found_or_expired` at 180s if no reporter
// appears, so this is a backstop for a connection that received `waiting` but
// then went silent without the server's own error. A genuinely dead/hung
// post-`waiting` connection is still caught here (and by the renderer's 30s
// watchdog).
const RECONNECT_WAITING_FOR_OPEN_TIMEOUT_MS = 195_000
const SAVED_SESSION_RESTORE_RETRY_DELAY_MS = 5_000

const gfsUploadTransport: DesktopUploadTransport = {
  requestJson,
  requestPart: async (url, token, headers, body, timeoutMs, signal) => {
    const response = await fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, ...headers },
      body: body as unknown as BodyInit,
      // Node's fetch requires this opt-in for a streaming request body.
      duplex: 'half',
      signal: withTimeout(signal, timeoutMs),
    } as RequestInit & { duplex: 'half' })
    const text = await response.text()
    return {
      status: response.status,
      text,
      retryAfter: response.headers.get('retry-after') ?? undefined,
    }
  },
}

const LEGACY_GFS_MAX_FILE_BYTES = 16 * 1024 * 1024
const LEGACY_GFS_READ_BUFFER_BYTES = 1024 * 1024

async function readBoundedLegacyFile(handle: fs.promises.FileHandle): Promise<Buffer> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  for (;;) {
    const remaining = LEGACY_GFS_MAX_FILE_BYTES + 1 - totalBytes
    const chunk = Buffer.allocUnsafe(Math.min(LEGACY_GFS_READ_BUFFER_BYTES, remaining))
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null)
    if (bytesRead === 0) break
    totalBytes += bytesRead
    if (totalBytes > LEGACY_GFS_MAX_FILE_BYTES) {
      throw new Error(
        `This writer does not advertise resumable uploads; legacy GFS is limited to ${formatGfsUploadLimit(LEGACY_GFS_MAX_FILE_BYTES)}.`
      )
    }
    chunks.push(chunk.subarray(0, bytesRead))
  }
  return Buffer.concat(chunks, totalBytes)
}

export async function legacyEncodedFile(filePath: string): Promise<string> {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | noFollow)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new Error('selected upload path must not be a symbolic link')
    }
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('selected upload path is not a regular file')
    if (info.size > LEGACY_GFS_MAX_FILE_BYTES) {
      throw new Error(
        `This writer does not advertise resumable uploads; legacy GFS is limited to ${formatGfsUploadLimit(LEGACY_GFS_MAX_FILE_BYTES)}.`
      )
    }

    // O_NOFOLLOW is not available on every Electron target. The post-open
    // lstat/object-identity check is the portable equivalent: a symlink is
    // rejected and a pathname swap cannot make the already-open descriptor
    // point at different bytes.
    const pathInfo = await fs.promises.lstat(filePath)
    if (pathInfo.isSymbolicLink())
      throw new Error('selected upload path must not be a symbolic link')
    if (
      typeof info.dev === 'number' &&
      typeof info.ino === 'number' &&
      typeof pathInfo.dev === 'number' &&
      typeof pathInfo.ino === 'number' &&
      (info.dev !== pathInfo.dev || info.ino !== pathInfo.ino)
    ) {
      throw new Error('selected upload path changed while it was being opened')
    }
    const bytes = await readBoundedLegacyFile(handle)
    const finalInfo = await handle.stat()
    if (
      finalInfo.size !== info.size ||
      finalInfo.mtimeMs !== info.mtimeMs ||
      finalInfo.ctimeMs !== info.ctimeMs ||
      bytes.byteLength !== info.size
    ) {
      throw new Error('selected upload file changed while it was being read')
    }
    return bytes.toString('base64')
  } finally {
    await handle.close()
  }
}

function legacyReceipt(
  resource: GfsResourceView,
  operation: 'create' | 'replace'
): DesktopUploadSession {
  return {
    uploadId: resource.resourceId,
    drive: resource.drive,
    operation,
    expectedBytes: resource.bytes,
    partBytes: resource.bytes || 1,
    partCount: resource.bytes === 0 ? 0 : 1,
    state: 'completed',
    contiguousBytes: resource.bytes,
    committedBytes: resource.bytes,
    committedPartCount: resource.bytes === 0 ? 0 : 1,
    activePartCount: 0,
    expiresAt: new Date(Date.now()).toISOString(),
    resultResourceId: resource.resourceId,
    resultVersion: resource.version,
  }
}

const DESKTOP_GFS_UPLOAD_STATE_VERSION = 2 as const

type DesktopGfsUploadPersistenceStatus = 'active' | 'paused' | 'failed' | 'suspended_auth'

interface DesktopGfsUploadScope {
  ownerId: string
  teamId: string | null
  environmentKey: string
  baseUrl: string
  drive: string
  authEpoch: number
}

type DesktopGfsUploadIdentity = Omit<DesktopGfsUploadScope, 'drive' | 'authEpoch'>

interface PersistedDesktopGfsUpload {
  version: typeof DESKTOP_GFS_UPLOAD_STATE_VERSION
  uploadId: string
  filePath: string
  fileName: string
  fileSize: number
  target: {
    operation: 'create' | 'replace'
    parentRid?: string
    resourceRid?: string
    ifMatch?: number
  }
  name: string
  session: DesktopUploadSession
  scope: DesktopGfsUploadScope
  status: DesktopGfsUploadPersistenceStatus
  updatedAt: string
}

interface LegacyPersistedDesktopGfsUpload {
  uploadId: string
  filePath: string
  fileName: string
  fileSize: number
  target: PersistedDesktopGfsUpload['target']
  name: string
  session: DesktopUploadSession
}

interface QuarantinedDesktopGfsUpload {
  uploadId: string
  reason: 'legacy_unscoped' | 'invalid_scope' | 'unsupported_version'
  quarantinedAt: string
}

interface DesktopGfsUploadStateFile {
  version: typeof DESKTOP_GFS_UPLOAD_STATE_VERSION
  records: PersistedDesktopGfsUpload[]
  quarantined: QuarantinedDesktopGfsUpload[]
}

interface DesktopGfsUploadSummary {
  uploadId: string
  fileName: string
  fileSize: number
  target: PersistedDesktopGfsUpload['target']
  name: string
  drive: string
  status: DesktopGfsUploadPersistenceStatus
}

const DESKTOP_GFS_UPLOAD_STATE_FILE = 'gfs-upload-sessions.json'

function normalizeDesktopUploadBaseUrl(value: string): string {
  const url = new URL(String(value || '').trim())
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('GFS upload base URL must use http(s)')
  }
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

/** Null when the active environment has an address that cannot be used, which equals no other. */
function activeRestBaseUrl(): string | null {
  try {
    return normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl)
  } catch {
    return null
  }
}

/** Whose session an operation started in. */
type SessionOwner = {
  userId: string
  environment: SessionEnvironment
}

/** How `sendWithSession` and `sendInCommit` send a request. */
type SessionRequestOptions = SessionSendOptions & {
  /** The request is `/me`, which also refuses a token with a 403 or a 410. */
  asksMe?: boolean
}

/**
 * True when `/me` answered 401, 403 or 410. The token may just have expired: only the session core
 * can tell whether the session is over. Any other failure (an outage, a 5xx) says nothing about it.
 */
function isTokenRefusedByMe(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403 || error.status === 410)
  )
}

/**
 * Whether the server refused the session token. The clients that word an error for the user keep
 * the transport's own as its cause.
 */
function isTokenRefusal(error: unknown, { asksMe }: SessionRequestOptions): boolean {
  if (asksMe && isTokenRefusedByMe(error)) return true
  return refusedWith401(error)
}

function refusedWith401(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if ((error as { status?: unknown }).status === 401) return true
  if (error instanceof EditorReadStageError) return refusedWith401(error.original)
  return error.cause instanceof ApiError && error.cause.status === 401
}

/** What the caller gets for a refused token while nothing says that the session is over. */
const unconfirmedRefusal = (error: unknown): unknown =>
  refusedWith401(error) ? new SessionUnconfirmedError() : error

/**
 * A server without this kind of session ignores what the sign-in asked for. The sign-in screen
 * knows the error by its last word, because only the message crosses IPC.
 */
class UnsupportedSessionError extends Error {
  constructor() {
    super('The server issued a session that this app cannot use signInSession=unsupported')
    this.name = 'UnsupportedSessionError'
  }
}

/** The whole answer of a sign-in, or an error. Nothing of it is used before all of it is good. */
function readSignInAnswer(answer: LoginResult): LoginResult {
  const { token, me } = (answer ?? {}) as Partial<LoginResult>
  const credential = readSessionCredential(token)
  if (!credential && typeof token === 'string' && token) throw new UnsupportedSessionError()
  if (!credential || !isProfileOf(credential, me))
    throw new Error('The server answered the sign-in with no usable session')
  return { token: credential.token, me }
}

const OTHER_ENVIRONMENT_MESSAGE =
  'stale_auth_epoch: the active environment is not the one of the session'

/** `error`, or the one that says why the session core did not send the request. */
function notSentError(error: unknown): unknown {
  if (!(error instanceof SessionUnavailableError)) return error
  switch (error.reason) {
    case 'suspended':
      return new SessionUnconfirmedError()
    case 'ended':
      return new Error('Not authenticated')
    case 'other-session':
      return new Error('stale_auth_epoch: the session changed before the request was sent')
    case 'other-environment':
      return new Error(OTHER_ENVIRONMENT_MESSAGE)
  }
}

/**
 * A replaced token gets no answer of its own: the watch hears of its successor by `onSession`, and
 * asks again if it did not.
 */
const watchVerdict = (verdict: SessionVerdict): GfsWatchSessionVerdict =>
  verdict === 'superseded' ? 'inconclusive' : verdict

const realSessionClock: SessionClock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    // A renewal that is not due yet must not keep the process alive. A DOM timer has no `unref`.
    if (typeof timer === 'object') timer.unref()
    return timer
  },
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** A logout waits this long for the server at most, with the commit queue held. */
const REVOCATION_TIMEOUT_MS = 4_000

function reportSessionCoreEvent(event: SessionCoreEvent): void {
  if (event.type === 'renewal' && event.outcome === 'renewed' && !event.overLargeBody) return
  console.warn('[AppService] Session renewal:', event)
}

function activeSessionEnvironment(): SessionEnvironment {
  return { envKey: getActiveEnvKey(), restBaseUrl: config.externalRestApiBaseUrl }
}

/** The comparison that decides, on an environment change, whether the session is cleared. */
function sameSessionEnvironment(left: SessionEnvironment, right: SessionEnvironment): boolean {
  return (
    left.envKey === right.envKey &&
    (left.restBaseUrl === right.restBaseUrl ||
      normalizeDesktopUploadBaseUrl(left.restBaseUrl) ===
        normalizeDesktopUploadBaseUrl(right.restBaseUrl))
  )
}

function desktopGfsUploadIdentity(me: SessionMe): DesktopGfsUploadIdentity {
  return {
    ownerId: me.id,
    teamId: me.teamId ? String(me.teamId).trim() : null,
    environmentKey: getActiveEnvKey(),
    baseUrl: normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl),
  }
}

function normalizeDesktopUploadDrive(value: string | undefined): string {
  const drive = String(value ?? 'main').trim()
  if (!drive) throw new Error('drive_required: GFS uploads require a canonical drive')
  return drive
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isDesktopGfsUploadTarget(value: unknown): value is PersistedDesktopGfsUpload['target'] {
  if (!value || typeof value !== 'object') return false
  const target = value as Partial<PersistedDesktopGfsUpload['target']>
  if (target.operation !== 'create' && target.operation !== 'replace') return false
  if (
    target.parentRid !== undefined &&
    (typeof target.parentRid !== 'string' || !target.parentRid.trim())
  )
    return false
  if (
    target.resourceRid !== undefined &&
    (typeof target.resourceRid !== 'string' || !target.resourceRid.trim())
  )
    return false
  if (target.ifMatch !== undefined && !isNonNegativeSafeInteger(target.ifMatch)) return false
  return target.operation === 'create' ? Boolean(target.parentRid) : Boolean(target.resourceRid)
}

function isDesktopUploadSession(value: unknown): value is DesktopUploadSession {
  if (!value || typeof value !== 'object') return false
  const session = value as Partial<DesktopUploadSession>
  return (
    typeof session.uploadId === 'string' &&
    Boolean(session.uploadId.trim()) &&
    typeof session.drive === 'string' &&
    session.drive === session.drive.trim() &&
    Boolean(session.drive) &&
    (session.operation === 'create' || session.operation === 'replace') &&
    isNonNegativeSafeInteger(session.expectedBytes) &&
    isNonNegativeSafeInteger(session.partBytes) &&
    session.partBytes > 0 &&
    isNonNegativeSafeInteger(session.partCount) &&
    typeof session.state === 'string' &&
    Boolean(session.state) &&
    isNonNegativeSafeInteger(session.contiguousBytes) &&
    isNonNegativeSafeInteger(session.committedBytes) &&
    isNonNegativeSafeInteger(session.committedPartCount) &&
    isNonNegativeSafeInteger(session.activePartCount) &&
    typeof session.expiresAt === 'string' &&
    Boolean(session.expiresAt) &&
    (session.resultResourceId === undefined || typeof session.resultResourceId === 'string') &&
    (session.resultVersion === undefined || isNonNegativeSafeInteger(session.resultVersion)) &&
    (session.resultSha256 === undefined || typeof session.resultSha256 === 'string')
  )
}

function canonicalDesktopUploadSession(session: DesktopUploadSession): DesktopUploadSession {
  return {
    uploadId: session.uploadId,
    drive: session.drive,
    operation: session.operation,
    expectedBytes: session.expectedBytes,
    partBytes: session.partBytes,
    partCount: session.partCount,
    state: session.state,
    contiguousBytes: session.contiguousBytes,
    committedBytes: session.committedBytes,
    committedPartCount: session.committedPartCount,
    activePartCount: session.activePartCount,
    expiresAt: session.expiresAt,
    ...(session.resultResourceId === undefined
      ? {}
      : { resultResourceId: session.resultResourceId }),
    ...(session.resultVersion === undefined ? {} : { resultVersion: session.resultVersion }),
    ...(session.resultSha256 === undefined ? {} : { resultSha256: session.resultSha256 }),
  }
}

function isLegacyPersistedDesktopGfsUpload(
  value: unknown
): value is LegacyPersistedDesktopGfsUpload {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<LegacyPersistedDesktopGfsUpload>
  return (
    typeof item.uploadId === 'string' &&
    typeof item.filePath === 'string' &&
    typeof item.fileName === 'string' &&
    isNonNegativeSafeInteger(item.fileSize) &&
    typeof item.name === 'string' &&
    isDesktopGfsUploadTarget(item.target) &&
    isDesktopUploadSession(item.session)
  )
}

function isDesktopGfsUploadScope(value: unknown): value is DesktopGfsUploadScope {
  if (!value || typeof value !== 'object') return false
  const scope = value as Partial<DesktopGfsUploadScope>
  if (
    typeof scope.ownerId !== 'string' ||
    scope.ownerId !== scope.ownerId.trim() ||
    !scope.ownerId ||
    (scope.teamId !== null &&
      (typeof scope.teamId !== 'string' ||
        scope.teamId !== scope.teamId.trim() ||
        !scope.teamId)) ||
    typeof scope.environmentKey !== 'string' ||
    scope.environmentKey !== scope.environmentKey.trim() ||
    !scope.environmentKey ||
    typeof scope.baseUrl !== 'string' ||
    typeof scope.drive !== 'string' ||
    scope.drive !== scope.drive.trim() ||
    !scope.drive ||
    !Number.isSafeInteger(scope.authEpoch) ||
    Number(scope.authEpoch) < 0
  ) {
    return false
  }
  try {
    return normalizeDesktopUploadBaseUrl(scope.baseUrl) === scope.baseUrl
  } catch {
    return false
  }
}

function isPersistedDesktopGfsUpload(value: unknown): value is PersistedDesktopGfsUpload {
  if (!isLegacyPersistedDesktopGfsUpload(value)) return false
  const item = value as Partial<PersistedDesktopGfsUpload>
  return (
    item.version === DESKTOP_GFS_UPLOAD_STATE_VERSION &&
    isDesktopGfsUploadScope(item.scope) &&
    item.uploadId === item.session?.uploadId &&
    item.fileSize === item.session?.expectedBytes &&
    item.target?.operation === item.session?.operation &&
    item.session?.drive === item.scope.drive &&
    ['active', 'paused', 'failed', 'suspended_auth'].includes(String(item.status)) &&
    typeof item.updatedAt === 'string'
  )
}

function canonicalPersistedDesktopGfsUpload(
  record: PersistedDesktopGfsUpload
): PersistedDesktopGfsUpload {
  return {
    version: DESKTOP_GFS_UPLOAD_STATE_VERSION,
    uploadId: record.uploadId,
    filePath: record.filePath,
    fileName: record.fileName,
    fileSize: record.fileSize,
    target: {
      operation: record.target.operation,
      ...(record.target.parentRid === undefined ? {} : { parentRid: record.target.parentRid }),
      ...(record.target.resourceRid === undefined
        ? {}
        : { resourceRid: record.target.resourceRid }),
      ...(record.target.ifMatch === undefined ? {} : { ifMatch: record.target.ifMatch }),
    },
    name: record.name,
    session: canonicalDesktopUploadSession(record.session),
    scope: {
      ownerId: record.scope.ownerId,
      teamId: record.scope.teamId,
      environmentKey: record.scope.environmentKey,
      baseUrl: record.scope.baseUrl,
      drive: record.scope.drive,
      authEpoch: record.scope.authEpoch,
    },
    status: record.status,
    updatedAt: record.updatedAt,
  }
}

function canonicalQuarantinedDesktopGfsUpload(value: unknown): QuarantinedDesktopGfsUpload | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Partial<QuarantinedDesktopGfsUpload>
  if (
    typeof record.uploadId !== 'string' ||
    !record.uploadId ||
    !['legacy_unscoped', 'invalid_scope', 'unsupported_version'].includes(String(record.reason)) ||
    typeof record.quarantinedAt !== 'string' ||
    !record.quarantinedAt
  )
    return null
  return {
    uploadId: record.uploadId,
    reason: record.reason as QuarantinedDesktopGfsUpload['reason'],
    quarantinedAt: record.quarantinedAt,
  }
}

function serializedStateValueChanged(raw: unknown, canonical: unknown): boolean {
  try {
    return JSON.stringify(raw) !== JSON.stringify(canonical)
  } catch {
    return true
  }
}

function sameDesktopGfsUploadScope(
  left: DesktopGfsUploadScope,
  right: DesktopGfsUploadScope,
  options: { includeAuthEpoch?: boolean } = {}
): boolean {
  return (
    left.ownerId === right.ownerId &&
    left.teamId === right.teamId &&
    left.environmentKey === right.environmentKey &&
    left.baseUrl === right.baseUrl &&
    left.drive === right.drive &&
    (options.includeAuthEpoch === false || left.authEpoch === right.authEpoch)
  )
}

export function migrateDesktopGfsUploadState(value: unknown): {
  state: DesktopGfsUploadStateFile
  migrated: boolean
} {
  const now = new Date().toISOString()
  if (Array.isArray(value)) {
    const quarantined = value
      .filter(isLegacyPersistedDesktopGfsUpload)
      .slice(-100)
      .map(record => ({
        uploadId: record.uploadId,
        reason: 'legacy_unscoped' as const,
        quarantinedAt: now,
      }))
    return {
      state: { version: DESKTOP_GFS_UPLOAD_STATE_VERSION, records: [], quarantined },
      migrated: true,
    }
  }
  if (!value || typeof value !== 'object') {
    return {
      state: { version: DESKTOP_GFS_UPLOAD_STATE_VERSION, records: [], quarantined: [] },
      migrated: value !== undefined && value !== null,
    }
  }
  const candidate = value as {
    version?: unknown
    records?: unknown
    quarantined?: unknown
  }
  if (candidate.version !== DESKTOP_GFS_UPLOAD_STATE_VERSION) {
    return {
      state: {
        version: DESKTOP_GFS_UPLOAD_STATE_VERSION,
        records: [],
        quarantined: [
          {
            uploadId: 'unknown',
            reason: 'unsupported_version',
            quarantinedAt: now,
          },
        ],
      },
      migrated: true,
    }
  }
  const rawRecords = Array.isArray(candidate.records) ? candidate.records : []
  const records = rawRecords
    .filter(isPersistedDesktopGfsUpload)
    .map(canonicalPersistedDesktopGfsUpload)
    .slice(-100)
  const invalid = rawRecords
    .filter(record => !isPersistedDesktopGfsUpload(record))
    .slice(-100)
    .map(record => ({
      uploadId:
        record &&
        typeof record === 'object' &&
        typeof (record as { uploadId?: unknown }).uploadId === 'string'
          ? String((record as { uploadId: string }).uploadId)
          : 'unknown',
      reason: 'invalid_scope' as const,
      quarantinedAt: now,
    }))
  const rawQuarantined = Array.isArray(candidate.quarantined) ? candidate.quarantined : []
  const quarantined = rawQuarantined
    .map(canonicalQuarantinedDesktopGfsUpload)
    .filter((record): record is QuarantinedDesktopGfsUpload => record !== null)
    .slice(-100)
  const recordsChanged =
    records.length !== rawRecords.length ||
    records.some((record, index) => serializedStateValueChanged(rawRecords[index], record))
  const quarantineChanged =
    !Array.isArray(candidate.quarantined) ||
    quarantined.length !== rawQuarantined.length ||
    quarantined.some((record, index) => serializedStateValueChanged(rawQuarantined[index], record))
  return {
    state: {
      version: DESKTOP_GFS_UPLOAD_STATE_VERSION,
      records,
      quarantined: [...quarantined, ...invalid].slice(-100),
    },
    migrated: recordsChanged || quarantineChanged,
  }
}

const NOBODY_WAITS_FOR_THE_EXIT: SessionExitInProgress = { ended() {}, calledOff() {} }

/** What an exit tells of the session, read before the session is cleared. */
type LeavingSession = Pick<SessionExit, 'email' | 'environment'> & { envKeys: string[] }

export interface AppServiceOptions {
  tokenStore?: TokenStore
  /**
   * The links that wait belong to a session or an environment that is gone. With `setupToken` the
   * environment changed because of the desktop-setup link that carried it, and those that came
   * after that link stay.
   */
  onSandboxUiSessionInvalidated?: (cause?: { setupToken: string }) => void
  /**
   * An exit from the session was asked for, or this change may turn out to be one. Called before it
   * waits for anything, and `ended` is its last step.
   */
  beginSessionExit?: () => SessionExitInProgress
  /**
   * The document of the window is about to go: no session may begin for it, because the next one asks
   * for itself.
   */
  isWindowBeingReplaced?: () => boolean
  /** Whether the session can be renewed, each time that changes. `getSessionState` carries it too. */
  onSessionRenewalChanged?: (state: SessionRenewalState) => void
  /** Each browser sign-in snapshot change, pushed after the change (D6, D13). */
  onBrowserSignInChanged?: (snapshot: BrowserSignInSnapshot) => void
  /** Whether this build receives browser sign-in links. Defaults to false (decision 2). */
  browserSignInLinksAvailable?: boolean
  /**
   * Test-only. Called synchronously after each generation advance, inside its own guard.
   * main.ts never passes it.
   */
  onSessionGenerationAdvanced?: (value: number) => void
  /** Test-only clock for the browser sign-in deadline. main.ts never passes it. */
  browserSignInClock?: BrowserSignInClock
  /** Test-only clock for the renewals of the session. main.ts never passes it. */
  sessionClock?: SessionClock
  /** Transport, clock and logging seams of the GFS watch client; tests only. */
  gfsWatch?: Pick<GfsWatchClientDeps, 'fetch' | 'requestJson' | 'clock' | 'random' | 'log'>
}

export type GfsNavigationResolution =
  | { status: 'resolved'; resource: ResolvedGfsResource }
  | { status: 'superseded' }
  | { status: 'unavailable' }
  | { status: 'session_unconfirmed' }

// Only thrown before the editor transport is invoked.
class EditorPreDispatchExpiry extends Error {}
class EditorReadStageError extends Error {
  constructor(
    readonly stage: 'resolve' | 'content',
    readonly original: unknown
  ) {
    super('editor_read_failure')
  }
}

type TeamContextOptions = {
  mutation?: boolean
  /** Sends the operation once more after a transient network failure. */
  retryTransientOnce?: boolean
}

export class AppService {
  private readonly authClient = new AuthClient()
  private readonly memberRegistrationServiceClient = new MemberRegistrationServiceClient()
  private readonly rpcClient = new RpcProxyClient(() => this.getEffectiveRpcProxyBaseUrl())
  private readonly sharedFilesClient = new SharedFilesClient()
  private readonly gfsClient = new GfsClient({
    get baseUrl() {
      return config.externalRestApiBaseUrl
    },
    requestJson,
    fetchBytes: (url, token, opts) => fetchBoundedBytes(url, token, opts),
    fetchByteStream: (url, token, opts, onChunk) => streamBoundedBytes(url, token, opts, onChunk),
  })
  private readonly tokenStore: TokenStore
  private readonly onSandboxUiSessionInvalidated?: AppServiceOptions['onSandboxUiSessionInvalidated']
  private readonly beginSessionExit: () => SessionExitInProgress
  private readonly isWindowBeingReplaced: () => boolean
  private readonly onSessionRenewalChanged?: (state: SessionRenewalState) => void
  private readonly onBrowserSignInChanged?: (snapshot: BrowserSignInSnapshot) => void
  private readonly onSessionGenerationAdvanced?: (value: number) => void
  private readonly browserSignInLinksAvailable: boolean
  private readonly browserSignIn: BrowserSignInAttempts
  private readonly rpcTokenManager = new RpcTokenManager(this.authClient)
  // Owns the session token and decides when the session is over.
  private readonly sessionCore: SessionCore
  private readonly sessionClock: SessionClock
  // Read through `sessionToken`; written only by its setter and by a renewal.
  private sessionTokenValue: string | null = null
  private sessionEnvironment: SessionEnvironment | null = null
  private me: SessionMe | null = null
  private profileUiBaseUrlCache: { key: string; value: string } | null = null
  private accessCatalog: AccessCatalog | null = null
  private teamDirectoryCache: TeamDirectoryResult | null = null
  private teamContextQueue: Promise<void> = Promise.resolve()
  private restoreSavedSessionInFlight: Promise<SessionState> | null = null
  private restoreSavedSessionReservationStarted = false
  private runtimeConfigResolutionInFlight = new Map<string, { promise: Promise<void> }>()
  private effectiveRuntimeRpcEndpoint: RuntimeConfigDiscovery | null = null
  private pendingRuntimeConfigDiscovery: RuntimeConfigDiscovery | null = null
  private savedSessionRestoreAttemptedEnvKey: string | null = null
  private savedSessionRestoreAttemptedAtMs = 0
  /**
   * The environments that a session of this process left, by every name their token may be saved
   * under. A token that could not be removed must not sign that user in again. Only a login lifts it.
   */
  private readonly exitedEnvKeys = new Set<string>()
  private interactiveLoginAttempts = 0
  private nativeAuthEnvironmentCommitQueue: Promise<void> = Promise.resolve()
  private gfsAuthEpoch = 0
  private gfsDispatchBlocked = true
  // A transient runWithTeamContext hop temporarily gives the session another
  // team; its token stays the same. Existing GFS jobs keep their scope and go
  // on, but no new GFS upload starts then.
  // Exempt: the click-navigation read (resolveGfsUriForNavigation) may run
  // inside a hop and is deliberately not gated on this depth. GFS authority is
  // per user, not per team: the server resolves across every active membership,
  // so it reads the same there, and blocking would drop real clicks.
  private gfsTransientTeamHopDepth = 0
  private gfsOwnedTeamTransitionDepth = 0
  // While a `runWithTeamContext` hop that will restore the original team is in
  // flight, `me.teamId` holds the borrowed team. The chat store (and the delete
  // fence derived from it) stays on the original team: rebinding it for the hop
  // and back would expose the deliberate team's chats to the borrowed scope for
  // the length of an RPC.
  private chatStoreHomeTeamId: string | null = null
  // A finite RPC may temporarily borrow another team session. Keep the
  // deliberate user-owned GFS scope stable across that hop so in-flight jobs
  // are not invalidated by the transient `me` value.
  private gfsScopeIdentity: DesktopGfsUploadIdentity | null = null
  private gfsUploadStateQueue: Promise<void> = Promise.resolve()
  private readonly gfsUploadJobs = new Map<
    string,
    {
      job: DesktopGfsUploadJob
      promise: Promise<DesktopUploadSession>
      scope: DesktopGfsUploadScope
    }
  >()
  private readonly gfsPendingUploadJobs = new Set<{
    job: DesktopGfsUploadJob
    promise: Promise<DesktopUploadSession>
    scope: DesktopGfsUploadScope
  }>()
  private readonly gfsPendingLegacyUploads = new Set<{
    controller: AbortController
    promise: Promise<unknown>
  }>()
  // V1. Read and written only through the `sessionGeneration` accessor pair (D6).
  private sessionGenerationValue = 0
  private sandboxUiLifecycleQueue: Promise<void> = Promise.resolve()
  private workflowTeamByKey = new Map<string, string>()
  private readonly wakeCacheByHostRef = new Map<string, WakeCacheEntry>()
  private readonly wakeInFlightByHostRef = new Map<string, WakeInFlight>()
  private readonly wakeInvalidatedAtByHostRef = new Map<string, number>()
  private wakeAuthEpoch = 0
  private wakeAuthTransitionCount = 0
  /** Monotonic clock for wake ages; injectable so tests stay deterministic. */
  private wakeClock: () => number = () => performance.now()
  private hostStatusStreams = new Map<
    string,
    {
      ownerId: number
      stop: (opts?: { silent?: boolean }) => void
    }
  >()
  private hostActivityStreams = new Map<
    string,
    {
      ownerId: number
      stop: (opts?: { silent?: boolean }) => void
    }
  >()
  private notificationStreams = new Map<
    string,
    {
      ownerId: number
      state: 'connecting' | 'open' | 'error'
      approvalRequested: number
      snapshot: number
      updated: number
      completed: number
      stop: (opts?: { silent?: boolean }) => void
    }
  >()
  private progressStreams = new Map<
    string,
    { ownerId: number; stop: (opts?: { silent?: boolean }) => void }
  >()
  // Built here rather than by the IPC layer so it sees every session token
  // published from the first one on, whatever order startup runs in.
  readonly gfsWatch: GfsWatchClient

  constructor(options: AppServiceOptions = {}) {
    this.tokenStore = options.tokenStore ?? new TokenStore()
    this.onSandboxUiSessionInvalidated = options.onSandboxUiSessionInvalidated
    this.beginSessionExit = options.beginSessionExit ?? (() => NOBODY_WAITS_FOR_THE_EXIT)
    this.isWindowBeingReplaced = options.isWindowBeingReplaced ?? (() => false)
    this.onSessionRenewalChanged = options.onSessionRenewalChanged
    this.onBrowserSignInChanged = options.onBrowserSignInChanged
    this.onSessionGenerationAdvanced = options.onSessionGenerationAdvanced
    this.browserSignInLinksAvailable = options.browserSignInLinksAvailable ?? false
    this.browserSignIn = new BrowserSignInAttempts({
      push: snapshot => this.onBrowserSignInChanged?.(snapshot),
      // Read at each call, so a console spy set up after construction still sees the line. The
      // store hands over the error's class only (D18).
      warn: (message, errorClass) => console.warn(message, errorClass),
      clock: options.browserSignInClock ?? {
        now: Date.now,
        setTimer: setTimeout,
        clearTimer: clearTimeout,
      },
    })
    this.sessionClock = options.sessionClock ?? realSessionClock
    this.sessionCore = new SessionCore({
      clock: this.sessionClock,
      runInCommit: operation => this.withNativeAuthEnvironmentCommit(operation),
      activeEnvironment: activeSessionEnvironment,
      sameEnvironment: sameSessionEnvironment,
      requestRenewal: (token, restBaseUrl, signal) =>
        this.authClient.renewSession(token, restBaseUrl, signal),
      requestMe: async (token, restBaseUrl, signal) => {
        try {
          await this.authClient.getMe(token, restBaseUrl, signal)
          return { status: 200 }
        } catch (error) {
          if (error instanceof ApiError) return { status: error.status }
          throw error
        }
      },
      persist: ({ token }, { envKey }) => this.tokenStore.setSessionToken(token, envKey),
      endSession: () => this.endRejectedSession(),
      onRenewed: ({ token }) => this.publishSessionToken(token),
      onRenewalState: state => this.onSessionRenewalChanged?.(state),
      onEvent: reportSessionCoreEvent,
    })
    this.gfsWatch = createGfsWatchClient({
      ...options.gfsWatch,
      baseUrl: () => config.externalRestApiBaseUrl,
      sendWithSession: (request, { signal }) =>
        this.sessionCore.send(({ token }) => request(token), { signal }),
      readHopDepth: () => this.gfsTransientTeamHopDepth,
      onRefused: token => this.sessionCore.onRefused(token).then(watchVerdict),
      checkSession: () => this.sessionCore.checkSession().then(watchVerdict),
    })
  }

  private get sessionToken(): string | null {
    return this.sessionTokenValue
  }

  /**
   * Every writer installs a token while its own environment is the active one, so the environment
   * is recorded here and no writer can leave it out. The session core and the GFS watch learn of
   * the change here for the same reason.
   */
  private set sessionToken(value: string | null) {
    const environment = activeSessionEnvironment()
    // A team switch may answer with the token in use, and that is not a new session.
    const isNew = value !== this.sessionTokenValue
    if (isNew && value === null) this.sessionCore.clear()
    if (isNew && value !== null && !this.sessionCore.install(value, environment))
      throw new UnsupportedSessionError()
    this.sessionEnvironment = value === null ? null : environment
    if (isNew) this.publishSessionToken(value)
  }

  /** The GFS watch may open its stream at once, so it is told last. */
  private publishSessionToken(value: string | null): void {
    this.sessionTokenValue = value
    this.gfsWatch.onSession(value === null ? null : { binding: bindingOf(value) })
  }

  /** The saved token belongs to the environment of the session, whichever one is active. */
  private sessionEnvKey(): string {
    return this.sessionEnvironment?.envKey ?? getActiveEnvKey()
  }

  /** V1, the session generation. */
  private get sessionGeneration(): number {
    return this.sessionGenerationValue
  }

  /**
   * Every generation advance comes through here, so none can skip the browser sign-in hook (D6).
   * It writes V1, then ends a waiting attempt `replaced`, then tells the test-only observer. The
   * hook never throws and pushes nothing before it returns; a throw from the observer is logged
   * and never reaches the bump site, which may be the first statement of a logout.
   */
  private set sessionGeneration(value: number) {
    this.sessionGenerationValue = value
    this.browserSignIn.onGenerationAdvanced()
    const observe = this.onSessionGenerationAdvanced
    if (!observe) return
    try {
      observe(value)
    } catch (error) {
      // Only the error's class: a message may carry a URL (D18).
      console.warn(
        '[AppService] The session generation observer failed:',
        error instanceof Error ? error.name : typeof error
      )
    }
  }

  private static dedupe(values: string[]): string[] {
    return Array.from(new Set(values.map(value => String(value || '').trim()).filter(Boolean)))
  }

  private static shouldRefreshRpcToken(error: unknown): boolean {
    if (!(error instanceof ApiError)) return false
    if (error.status === 401) return true
    if (error.status !== 403) return false
    const body = String(error.bodyText || '').toLowerCase()
    const message = String(error.message || '').toLowerCase()
    return body.includes('missing scope') || message.includes('missing scope')
  }

  private static isForbiddenSharedFilesListError(error: unknown): boolean {
    if (!(error instanceof ApiError)) return false
    if (error.status === 403) return true
    if (error.status !== 500) return false
    const details = `${error.message || ''} ${error.bodyText || ''}`.toLowerCase()
    return (
      details.includes('shared-filesystems') &&
      details.includes('(403)') &&
      details.includes('forbidden')
    )
  }

  /**
   * Maps rpc-proxy's structured host-availability 503s ({code:'host_waking'}
   * from the wake-and-hold subsystem, {code:'host_draining'} from the mcp-host
   * DRAINING fence) to a stable Error. Electron IPC serializes errors down to
   * their message string, so the renderer keys its "waking" presentation off
   * the code token carried in this message.
   */
  private static toHostAvailabilityError(hostRef: string, error: unknown): Error | null {
    if (!(error instanceof ApiError) || error.status !== 503) return null
    const body = String(error.bodyText || '')
    if (body.includes('"host_waking"')) {
      return new Error(`host_waking: agent host "${hostRef}" is waking up — retry shortly`)
    }
    if (body.includes('"host_draining"')) {
      return new Error(`host_draining: agent host "${hostRef}" is draining — retry shortly`)
    }
    return null
  }

  private workflowKey(ns: string, name: string): string {
    return `${String(ns || '').trim()}/${String(name || '').trim()}`
  }

  private updateCachedCurrentTeam(teamId: string | null | undefined): void {
    if (!this.teamDirectoryCache) return
    this.teamDirectoryCache = {
      ...this.teamDirectoryCache,
      currentTeamId: String(teamId || ''),
    }
  }

  /** The team the chat store and the delete fence are scoped to (see chatStoreHomeTeamId). */
  private chatStoreTeamId(): string | null {
    if (this.chatStoreHomeTeamId !== null) return this.chatStoreHomeTeamId
    return this.me?.teamId ?? null
  }

  private async bindCurrentChatStore(userId: string): Promise<void> {
    await bindChatStoreForUser(userId, getActiveEnvKey(), {
      legacyEnvKeys: getActiveLegacyEnvKeys(),
      teamId: this.me?.id === userId ? this.chatStoreTeamId() : null,
    })
  }

  /**
   * Serialize native operations that publish runtime configuration, session,
   * token-store, or GFS authorization state. The queue recovers after either
   * success or failure so one rejected transition cannot strand later work.
   */
  private withNativeAuthEnvironmentCommit<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.nativeAuthEnvironmentCommitQueue.then(operation, operation)
    this.nativeAuthEnvironmentCommitQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private captureAuthEnvironmentBinding(): {
    environmentKey: string
    profileId: string | null
    restBaseUrl: string
  } {
    return {
      environmentKey: getActiveEnvKey(),
      profileId: getActiveRuntimeConfigOptionId(),
      restBaseUrl: canonicalizeDesktopRestEndpoint(config.externalRestApiBaseUrl),
    }
  }

  /**
   * Whether `binding` is still the active environment: the same profile id and the same REST
   * endpoint. A throw from capturing the active binding is not caught here.
   */
  private authEnvironmentBindingMatches(binding: {
    environmentKey: string
    profileId: string | null
    restBaseUrl: string
  }): boolean {
    const current = this.captureAuthEnvironmentBinding()
    return (
      current.profileId === binding.profileId &&
      sameDesktopRestEndpoint(current.restBaseUrl, binding.restBaseUrl)
    )
  }

  private assertAuthEnvironmentBinding(binding: {
    environmentKey: string
    profileId: string | null
    restBaseUrl: string
  }): void {
    if (!this.authEnvironmentBindingMatches(binding)) throw new Error('stale_runtime_environment')
  }

  private runtimeConfigDiscoveryMatchesCurrentBinding(discovery: RuntimeConfigDiscovery): boolean {
    const currentBinding = this.captureAuthEnvironmentBinding()
    return (
      currentBinding.profileId === discovery.profileId &&
      sameDesktopRestEndpoint(currentBinding.restBaseUrl, discovery.externalRestApiBaseUrl)
    )
  }

  private getEffectiveRpcProxyBaseUrl(): string {
    const effectiveEndpoint = this.effectiveRuntimeRpcEndpoint
    if (effectiveEndpoint && this.runtimeConfigDiscoveryMatchesCurrentBinding(effectiveEndpoint)) {
      return effectiveEndpoint.rpcProxyBaseUrl
    }
    return config.rpcProxyBaseUrl
  }

  /** Caller must hold the native auth/environment commit owner. */
  private setEffectiveRuntimeRpcEndpoint(discovery: RuntimeConfigDiscovery): void {
    const previousEndpoint = this.getEffectiveRpcProxyBaseUrl()
    this.effectiveRuntimeRpcEndpoint = discovery
    if (previousEndpoint !== discovery.rpcProxyBaseUrl) this.rpcTokenManager.clear()
  }

  /** Caller must hold the native auth/environment commit owner. */
  private clearEffectiveRuntimeRpcEndpoint(): void {
    const effectiveEndpoint = this.effectiveRuntimeRpcEndpoint
    if (!effectiveEndpoint) return
    this.effectiveRuntimeRpcEndpoint = null
    if (effectiveEndpoint.rpcProxyBaseUrl !== config.rpcProxyBaseUrl) this.rpcTokenManager.clear()
  }

  /** Caller must hold the native auth/environment commit owner. */
  private discardRuntimeConfigDiscoveryOutsideCurrentBinding(): void {
    if (
      this.pendingRuntimeConfigDiscovery &&
      !this.runtimeConfigDiscoveryMatchesCurrentBinding(this.pendingRuntimeConfigDiscovery)
    ) {
      this.pendingRuntimeConfigDiscovery = null
    }
    if (
      this.effectiveRuntimeRpcEndpoint &&
      !this.runtimeConfigDiscoveryMatchesCurrentBinding(this.effectiveRuntimeRpcEndpoint)
    ) {
      this.clearEffectiveRuntimeRpcEndpoint()
    }
    if (config.rpcProxyBaseUrl?.trim()) {
      this.pendingRuntimeConfigDiscovery = null
      this.clearEffectiveRuntimeRpcEndpoint()
    }
  }

  getChatDeletionFenceAuthority(): {
    authorityScope: ChatAuthorityScope
    sessionGeneration: number
  } {
    this.assertSession()
    if (!this.me) throw new Error('Not authenticated')
    return {
      authorityScope: {
        environmentKey: getActiveEnvKey(),
        userId: this.me.id,
        teamId: String(this.chatStoreTeamId() || '').trim() || null,
      },
      sessionGeneration: this.sessionGeneration,
    }
  }

  private async commitSessionToken(
    token: string,
    options: { advanceSessionGeneration?: boolean; refreshMe?: boolean } = {}
  ): Promise<void> {
    const tokenChanged = token !== this.sessionToken
    if (tokenChanged && options.advanceSessionGeneration !== false) {
      this.sessionGeneration += 1
    }
    this.sessionToken = token
    if (tokenChanged) {
      this.rpcTokenManager.clear()
      this.profileUiBaseUrlCache = null
      this.accessCatalog = null
      await this.tokenStore.setSessionToken(token, getActiveEnvKey())
    }
    if (options.refreshMe) {
      try {
        this.me = await this.sendInCommit(current => this.authClient.getMe(current))
      } catch (error) {
        unbindChatStore()
        throw error
      }
      await this.bindCurrentChatStore(this.me.id)
      this.updateCachedCurrentTeam(this.me.teamId)
    }
  }

  /** Caller must hold the native auth/environment commit owner. */
  private async switchSessionToTeam(
    teamId: string,
    token: string,
    options: { advanceSessionGeneration?: boolean } = {}
  ) {
    const releaseTransientHop = this.enterOwnedGfsTeamTransition()
    const targetTeamId = String(teamId || '').trim()
    try {
      if (!targetTeamId) throw new Error('teamId is required')
      const switchGeneration = this.sessionGeneration
      if (this.sessionToken !== token || !this.me) {
        throw new Error('stale_auth_epoch: authenticated team scope changed before switch dispatch')
      }
      const previousIdentity =
        this.gfsScopeIdentity ?? (this.me ? desktopGfsUploadIdentity(this.me) : undefined)
      let switchedToken: string | null = null
      try {
        const switched = await this.sendInCommit(current =>
          this.authClient.switchTeam(current, targetTeamId)
        )
        switchedToken = switched.token
        if (this.sessionGeneration !== switchGeneration || this.sessionToken !== token) {
          throw new Error('stale_auth_epoch: authenticated team scope changed during switch')
        }
        await this.commitSessionToken(switched.token, {
          advanceSessionGeneration: options.advanceSessionGeneration,
          refreshMe: true,
        })
        if (!this.me) throw new Error('Team switch ended without an authenticated session')
        return switched.token
      } catch (error) {
        if (!switchedToken && this.sessionToken === token && this.me) {
          // A failed transient hop leaves the deliberate GFS scope untouched.
        } else {
          // Once the auth service has issued a replacement token, the previous
          // authenticated scope is no longer safe to continue. Fence and
          // persist its uploads before clearing the partially switched session;
          // otherwise a failed refresh/restore could leave a job running with a
          // token whose team ownership is unknown. The fence is best effort:
          // clearing the in-memory scope and revoking the persisted token must
          // still happen when its state write is unavailable.
          const exit = this.beginSessionExit()
          try {
            await this.suspendDesktopGfsUploadsForAuthBoundary(previousIdentity)
          } catch (fenceError) {
            console.warn(
              '[AppService] Failed to persist the GFS authentication fence during team switch:',
              fenceError
            )
          }
          await this.endCommittedSession(exit)
        }
        throw error
      }
    } finally {
      releaseTransientHop()
    }
  }

  private enterGfsTransientTeamHop(): () => void {
    this.gfsTransientTeamHopDepth += 1
    this.gfsWatch.onHopEnter()
    let released = false
    return () => {
      if (released) return
      released = true
      this.gfsTransientTeamHopDepth = Math.max(0, this.gfsTransientTeamHopDepth - 1)
      this.gfsWatch.onHopRelease()
    }
  }

  /** Distinguish an active owner-held transition from a switch merely queued behind the owner. */
  private markOwnedGfsTeamTransition(): () => void {
    this.gfsOwnedTeamTransitionDepth += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.gfsOwnedTeamTransitionDepth -= 1
    }
  }

  private enterOwnedGfsTeamTransition(): () => void {
    const releaseHop = this.enterGfsTransientTeamHop()
    const releaseOwned = this.markOwnedGfsTeamTransition()
    return () => {
      releaseOwned()
      releaseHop()
    }
  }

  private assertGfsDispatchAllowed(): void {
    if (this.gfsTransientTeamHopDepth > 0) {
      throw new Error('GFS upload dispatch is unavailable during a transient team hop')
    }
  }

  private runWithTeamContext<T>(
    teamId: string | null | undefined,
    operation: (sessionToken: string) => Promise<T>,
    options: TeamContextOptions = {}
  ): Promise<T> {
    const targetTeamId = String(teamId || '').trim()
    const run = () => this.runWithTeamContextInTeamQueue(targetTeamId, operation, options)
    return run()
  }

  private async runWithTeamContextInTeamQueue<T>(
    targetTeamId: string,
    operation: (sessionToken: string) => Promise<T>,
    options: TeamContextOptions = {}
  ): Promise<T> {
    const owner = this.sessionOwner()
    const attempt = (send: () => Promise<T>) =>
      options.retryTransientOnce ? retryTransientOnce(send) : send()

    if (!targetTeamId) {
      if (options.mutation) {
        await this.teamContextQueue.catch(() => undefined)
        const ready = this.waitForToken(owner)
        if (ready) await ready
        return this.withNativeAuthEnvironmentCommit(() =>
          attempt(() => this.sendInCommit(operation, owner))
        )
      }
      return attempt(async () => {
        await this.teamContextQueue.catch(() => undefined)
        return this.sendWithSession(operation, owner)
      })
    }

    const previousQueue = this.teamContextQueue
    let releaseQueue!: () => void
    this.teamContextQueue = previousQueue
      .catch(() => undefined)
      .then(
        () =>
          new Promise<void>(resolve => {
            releaseQueue = resolve
          })
      )

    await previousQueue.catch(() => undefined)

    try {
      const ready = this.waitForToken(owner)
      if (ready) await ready
      const session = await this.withNativeAuthEnvironmentCommit(async () => {
        const sessionToken = this.sessionToken
        if (!sessionToken) throw new Error('Not authenticated')
        return {
          sessionToken,
          teamId: String(this.me?.teamId || '').trim(),
          sessionGeneration: this.sessionGeneration,
          environmentBinding: this.captureAuthEnvironmentBinding(),
        }
      })

      let context = session
      if (!context.teamId) {
        const me = await this.sendWithSession(token => this.authClient.getMe(token), owner, {
          asksMe: true,
        })
        context = await this.withNativeAuthEnvironmentCommit(async () => {
          this.assertSessionGeneration(session.sessionGeneration)
          if (this.sessionToken !== session.sessionToken) {
            throw new Error('stale_auth_epoch: authenticated team scope changed during discovery')
          }
          this.assertAuthEnvironmentBinding(session.environmentBinding)
          this.me = me
          await this.bindCurrentChatStore(me.id)
          this.updateCachedCurrentTeam(me.teamId)
          return { ...session, teamId: String(me.teamId || '').trim() }
        })
      }

      const assertContextIsCurrent = () => {
        this.assertSessionGeneration(context.sessionGeneration)
        const currentTeamId = String(this.me?.teamId || '').trim()
        if (this.sessionToken !== context.sessionToken || currentTeamId !== context.teamId) {
          throw new Error('stale_auth_epoch: authenticated team scope changed during operation')
        }
        this.assertAuthEnvironmentBinding(context.environmentBinding)
      }

      if (context.teamId === targetTeamId) {
        if (options.mutation) {
          return this.withNativeAuthEnvironmentCommit(async () => {
            assertContextIsCurrent()
            const result = await attempt(() => this.sendInCommit(operation, owner))
            return result
          })
        }
        const { request } = await this.withNativeAuthEnvironmentCommit(async () => {
          assertContextIsCurrent()
          // Only the first send happens inside the owner; a retry comes after its release.
          let send = async () => {
            send = () => this.sendWithSession(operation, owner)
            return this.sendInCommit(operation, owner)
          }
          return { request: attempt(() => send()) }
        })
        const result = await request
        return this.withNativeAuthEnvironmentCommit(async () => {
          assertContextIsCurrent()
          return result
        })
      }

      return await this.withNativeAuthEnvironmentCommit(async () => {
        assertContextIsCurrent()
        const originalToken = context.sessionToken
        const originalTeamId = context.teamId
        const shouldRestore = Boolean(originalTeamId)
        let restoredOriginalTeam = false
        let operationFailed = false
        let restoreFailed = false
        let restoreFailure: unknown
        let hopSessionToken: string | null = null
        const releaseTransientHop = this.enterOwnedGfsTeamTransition()
        if (shouldRestore) this.chatStoreHomeTeamId = originalTeamId

        try {
          const activeToken = await this.switchSessionToTeam(targetTeamId, originalToken, {
            advanceSessionGeneration: false,
          })
          hopSessionToken = activeToken

          try {
            return await attempt(() => this.sendInCommit(operation, owner))
          } catch (error) {
            operationFailed = true
            throw error
          } finally {
            if (shouldRestore) {
              try {
                await this.switchSessionToTeam(originalTeamId, activeToken, {
                  advanceSessionGeneration: false,
                })
                restoredOriginalTeam = true
              } catch (restoreError) {
                restoreFailed = true
                restoreFailure = restoreError
                if (operationFailed) {
                  console.warn(
                    '[AppService] Failed to restore team context after operation:',
                    restoreError
                  )
                }
              }
            }
            if (
              !restoredOriginalTeam &&
              shouldRestore &&
              hopSessionToken &&
              this.sessionToken === hopSessionToken &&
              this.me &&
              String(this.me.teamId || '').trim() !== originalTeamId
            ) {
              // A failed restore leaves the hop team as the actual committed
              // session. Mark it as a new session before releasing the owner.
              this.sessionGeneration += 1
              // The wake cache belongs to the outgoing team's session.
              this.resetWakeCache()
            }
            if (restoreFailed && !operationFailed) throw restoreFailure
          }
        } finally {
          if (shouldRestore) {
            this.chatStoreHomeTeamId = null
            // A failed switch back leaves the session on the hop team while the
            // store is still bound to the pinned home team. Rebind so the store
            // scope and delete-fence authority agree again. A rebind failure is
            // logged and never replaces the operation or restore error.
            const sessionUserId = this.me?.id
            if (sessionUserId && this.me?.teamId !== originalTeamId) {
              try {
                await this.bindCurrentChatStore(sessionUserId)
              } catch (rebindError) {
                console.error(
                  '[AppService] Failed to rebind the chat store after a failed team restore:',
                  rebindError
                )
              }
            }
          }
          releaseTransientHop()
        }
      })
    } finally {
      releaseQueue()
    }
  }

  private async resolveTeamForHostRefs(hostRefs: string[]): Promise<string | null> {
    const refs = AppService.dedupe(hostRefs)
    if (!refs.length) return null

    const currentSessionTeamId = String(this.me?.teamId || '').trim()
    const cachedCatalogTeamId = String(this.accessCatalog?.teamId || '').trim()
    const directory = this.teamDirectoryCache
    const currentTeamId = directory?.currentTeamId || currentSessionTeamId || cachedCatalogTeamId

    if (
      this.accessCatalog?.userAgentNames.length &&
      refs.every(ref => this.accessCatalog?.userAgentNames.includes(ref))
    ) {
      if (currentSessionTeamId || cachedCatalogTeamId) return null
      if (currentTeamId) return currentTeamId
    }

    if (!directory) return this.accessCatalog?.teamId ?? null

    const teamHasRefs = (entry: TeamDirectoryResult['items'][number]) =>
      refs.every(ref => entry.agentNames.includes(ref))

    if (currentTeamId) {
      const currentEntry = directory.items.find(entry => entry.team.id === currentTeamId)
      if (currentEntry && teamHasRefs(currentEntry)) return currentTeamId
    }

    const matchingEntry = directory.items.find(teamHasRefs)
    return matchingEntry?.team.id ?? this.accessCatalog?.teamId ?? null
  }

  /**
   * Monotonic per sandbox-ui mount. Carried into the SDK surface pin so a
   * request from a superseded embed can be told apart from the live one
   *, mirroring the driver's own `mountGeneration` guard.
   */
  private sandboxUiGeneration = 0

  /**
   * Advanced only when the signed-in user goes away: the session is cleared, or
   * a login replaces it without a logout. Sandbox-ui work
   * that awaits the network (open mint, OAuth authorize-url fetch) captures it
   * first and drops its effects if it moved. `sessionGeneration` cannot serve:
   * it also advances while the same user stays signed in, for example on a
   * deliberate team switch or a runtime config selection that keeps the same
   * environment.
   * `listWorkflows` captures it too, so a listing never mixes two sessions.
   */
  private sandboxUiSessionEpoch = 0

  private editorSessionFields() {
    return {
      sandboxUiSessionEpoch: this.sandboxUiSessionEpoch,
      editorService: editorServiceBinding(
        getActiveEnvKey(),
        config.externalRestApiBaseUrl,
        config.rpcProxyBaseUrl
      ),
    }
  }

  /** Capture Main authority at trusted IPC receipt without borrowing a transient team token. */
  captureEditorReceipt(
    workspace: EditorWorkspaceFence,
    isDocumentCurrent: () => boolean,
    allowQueuedPreviewMarker = false
  ): EditorRequestReceipt | null {
    if (!isDocumentCurrent() || !this.sessionToken || !this.me) return null
    if (
      !workspace ||
      typeof workspace !== 'object' ||
      typeof workspace.rendererDocumentId !== 'string' ||
      !workspace.rendererDocumentId ||
      typeof workspace.workspaceIncarnation !== 'string' ||
      !workspace.workspaceIncarnation ||
      typeof workspace.accountId !== 'string' ||
      workspace.accountId !== this.me.id ||
      !Number.isSafeInteger(workspace.sandboxUiSessionEpoch) ||
      workspace.sandboxUiSessionEpoch !== this.sandboxUiSessionEpoch ||
      !Number.isSafeInteger(workspace.birthSessionGeneration) ||
      workspace.birthSessionGeneration < 0 ||
      !workspace.editorService ||
      typeof workspace.editorService !== 'object'
    )
      return null
    const currentService = this.editorSessionFields().editorService
    if (!currentService || !sameEditorService(currentService, workspace.editorService)) return null
    // Ordinary preview dispatches independently; only its evidence projection may
    // identify a queued marker before any owner-held team transition has begun.
    if (
      this.gfsTransientTeamHopDepth > 0 &&
      this.chatStoreHomeTeamId === null &&
      !(allowQueuedPreviewMarker && this.gfsOwnedTeamTransitionDepth === 0)
    )
      return null
    return {
      workspace: { ...workspace, editorService: { ...workspace.editorService } },
      profileId: getActiveRuntimeConfigOptionId(),
      committedTeamId:
        this.gfsTransientTeamHopDepth > 0 && this.chatStoreHomeTeamId !== null
          ? this.chatStoreHomeTeamId
          : (this.me.teamId ?? null),
      sessionGeneration: this.sessionGeneration,
      isDocumentCurrent,
    }
  }

  /** Stable lifetime/service fence used to attribute an already-dispatched Save. */
  private editorReceiptLifetimeMatches(receipt: EditorRequestReceipt): boolean {
    if (!receipt.isDocumentCurrent() || !this.sessionToken || !this.me) return false
    const currentService = this.editorSessionFields().editorService
    return Boolean(
      currentService &&
      sameEditorService(currentService, receipt.workspace.editorService) &&
      this.me.id === receipt.workspace.accountId &&
      this.sandboxUiSessionEpoch === receipt.workspace.sandboxUiSessionEpoch
    )
  }

  /** Called only on an auth/environment owner turn, including read classification. */
  private editorReceiptMatches(receipt: EditorRequestReceipt): boolean {
    return (
      this.editorReceiptLifetimeMatches(receipt) &&
      getActiveRuntimeConfigOptionId() === receipt.profileId &&
      (this.me?.teamId ?? null) === receipt.committedTeamId &&
      this.sessionGeneration === receipt.sessionGeneration
    )
  }

  private runEditorRead<T>(
    receipt: EditorRequestReceipt,
    deadline: number,
    operation: (token: string, signal: AbortSignal) => Promise<T>
  ) {
    return this.runEditorOperation('read', receipt, deadline, operation)
  }

  private runEditorSave<T>(
    receipt: EditorRequestReceipt,
    deadline: number,
    operation: (token: string, signal: AbortSignal) => Promise<T>,
    bodyBytes: number
  ) {
    return this.runEditorOperation('save', receipt, deadline, operation, bodyBytes)
  }

  /** Start once under the owner; never retain the owner while the transport settles. */
  private async runEditorOperation<T>(
    kind: 'read' | 'save',
    receipt: EditorRequestReceipt,
    deadline: number,
    operation: (token: string, signal: AbortSignal) => Promise<T>,
    bodyBytes?: number
  ): Promise<
    | { kind: 'no_launch' | 'no_token' | 'expired' | 'unknown' | 'stale' }
    | { kind: 'settled'; outcome: PromiseSettledResult<T>; authorityTupleCurrent?: boolean }
  > {
    let abandoned = false
    const waitWithinDeadline = async <U>(work: Promise<U>): Promise<{ value: U } | null> => {
      // Its rejection is reported only if it comes within the deadline.
      work.catch(() => undefined)
      if (!Number.isFinite(deadline) || performance.now() >= deadline) return null
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          work.then(value => ({ value })),
          new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), Math.max(0, deadline - performance.now()))
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    const owner = this.sessionOwner()
    const ready = this.waitForToken(owner)
    if (ready) {
      try {
        if (!(await waitWithinDeadline(ready))) return { kind: 'no_launch' }
      } catch (error) {
        return { kind: error instanceof SessionUnconfirmedError ? 'no_token' : 'no_launch' }
      }
    }
    const startWait = await waitWithinDeadline(
      this.withNativeAuthEnvironmentCommit(async () => {
        if (
          abandoned ||
          !this.editorReceiptMatches(receipt) ||
          !Number.isFinite(deadline) ||
          performance.now() >= deadline
        )
          return null
        const controller = new AbortController()
        let expiredBeforeDispatch = false
        const dispatch = (token: string) => {
          try {
            return operation(token, controller.signal)
          } catch (error) {
            expiredBeforeDispatch = error instanceof EditorPreDispatchExpiry
            throw error
          }
        }
        let work: Promise<T>
        try {
          work = this.sendInCommit(dispatch, owner, { bodyBytes })
        } catch (error) {
          work = Promise.reject(error)
        }
        // The wrapper prevents thenable assimilation from holding the owner across the transport.
        const settled: Promise<PromiseSettledResult<T>> = work.then(
          value => ({ status: 'fulfilled', value }),
          reason => ({ status: 'rejected', reason })
        )
        if (expiredBeforeDispatch) return null
        return { controller, settled }
      })
    )
    if (!startWait) {
      abandoned = true
      return { kind: 'no_launch' }
    }
    const started = startWait.value
    if (!started) return { kind: 'no_launch' }
    const remaining = Math.max(0, deadline - performance.now())
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<{ kind: 'expired' | 'unknown' }>(resolve => {
      timer = setTimeout(() => {
        started.controller.abort()
        resolve({ kind: kind === 'save' ? 'unknown' : 'expired' })
      }, remaining)
    })
    const result = await Promise.race([
      started.settled.then(outcome => ({ kind: 'settled' as const, outcome })),
      expired,
    ])
    if (timer) clearTimeout(timer)
    if (result.kind !== 'settled') return result
    const classified = await waitWithinDeadline(
      this.withNativeAuthEnvironmentCommit(async () => {
        if (performance.now() >= deadline)
          return { kind: kind === 'save' ? ('unknown' as const) : ('expired' as const) }
        const matches =
          kind === 'save'
            ? this.editorReceiptLifetimeMatches(receipt)
            : this.editorReceiptMatches(receipt)
        if (!matches) return { kind: 'stale' as const }
        return kind === 'save'
          ? { ...result, authorityTupleCurrent: this.editorReceiptMatches(receipt) }
          : result
      })
    )
    return classified?.value ?? { kind: kind === 'save' ? 'unknown' : 'expired' }
  }

  /** One conditional editor write. Receipt is captured synchronously before any queue wait. */
  saveEditorFile(
    input: EditorInvocation & { text: string; codec: EditorTextCodec; ifMatch: unknown },
    isDocumentCurrent: () => boolean
  ): Promise<EditorSaveOutcome | { kind: 'no_launch'; reason?: string } | { kind: 'stale' }> {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.entryIncarnation !== 'string' ||
      !input.entryIncarnation ||
      typeof input.requestId !== 'string' ||
      !input.requestId ||
      typeof input.drive !== 'string' ||
      !input.drive ||
      input.drive !== input.drive.trim() ||
      input.drive.includes('/') ||
      typeof input.resourceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.resourceId) ||
      !isEditorIfMatch(input.ifMatch)
    )
      return Promise.resolve({ kind: 'no_launch' })
    const deadline = editorDeadlineAtReceipt(
      input.remainingMs,
      input.wallCutoffMs,
      Date.now(),
      performance.now(),
      config.gfsUploadTimeoutMs
    )
    if (deadline === null) return Promise.resolve({ kind: 'no_launch' })
    const receipt = this.captureEditorReceipt(input.workspace, isDocumentCurrent)
    if (!receipt) return Promise.resolve({ kind: 'no_launch' })
    let bytes: Uint8Array
    try {
      bytes = encodeEditorText(input.text, input.codec)
      const query = new URLSearchParams({ drive: input.drive })
      editorRouteUrl(
        receipt.workspace.editorService.restRouteBase,
        `/api/v1/me/gfs/resources/${encodeURIComponent(input.resourceId)}/content?${query}`
      )
    } catch (error) {
      // Validation and route construction happen before transport, so this invocation cannot launch.
      if (error instanceof EditorTextError)
        return Promise.resolve({ kind: 'no_launch', reason: error.code })
      if (error instanceof Error && error.message === 'invalid_editor_route')
        return Promise.resolve({ kind: 'no_launch', reason: 'invalid_editor_route' })
      throw error
    }
    const condition = input.ifMatch
    const target = {
      resourceId: input.resourceId,
      drive: input.drive,
      ifMatch: condition,
      bytes: bytes.byteLength,
    }
    let responseRouteVerified = false
    let responseStatus: number | null = null
    const client = new GfsClient({
      baseUrl: receipt.workspace.editorService.restRouteBase,
      requestJson,
      fetchBytes: (url, token, opts) => fetchBoundedBytes(url, token, opts),
    })
    const encodedData = Buffer.from(bytes).toString('base64')
    const save = (token: string, signal: AbortSignal) => {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) throw new EditorPreDispatchExpiry()
      return client.replaceEditorFile(
        {
          resourceId: target.resourceId,
          drive: target.drive,
          encodedData,
          ifMatch: condition,
        },
        token,
        signal,
        remaining,
        (originalRoute, status) => {
          responseRouteVerified = originalRoute
          responseStatus = status
        }
      )
    }
    return this.runEditorSave(receipt, deadline, save, encodedBodyBytes(encodedData)).then(
      result => {
        if (result.kind === 'settled') {
          if (result.outcome.status === 'fulfilled' && responseStatus !== 200)
            return { kind: 'unknown' as const }
          const classified = classifyEditorSave(result.outcome, target, responseRouteVerified)
          return classified.kind === 'saved'
            ? { ...classified, authorityTupleCurrent: result.authorityTupleCurrent === true }
            : classified
        }
        if (result.kind === 'no_token')
          return { kind: 'no_launch' as const, reason: SESSION_UNCONFIRMED_REASON }
        if (result.kind === 'no_launch') return { kind: 'no_launch' as const }
        if (result.kind === 'stale') return { kind: 'stale' as const }
        return { kind: 'unknown' as const }
      }
    )
  }

  /** A candidate resolve precedes entry admission and has its own existing JSON budget. */
  resolveEditorCandidate(
    input: EditorCandidateInput,
    isDocumentCurrent: () => boolean
  ): Promise<
    | { kind: 'no_launch' | 'expired' | 'stale' }
    | { kind: 'failure'; reason: EditorReadFailure }
    | { kind: 'resolved'; resource: ResolvedGfsResource }
  > {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.requestId !== 'string' ||
      !input.requestId ||
      typeof input.uri !== 'string'
    )
      return Promise.resolve({ kind: 'no_launch' })
    const deadline = editorDeadlineAtReceipt(
      input.remainingMs,
      input.wallCutoffMs,
      Date.now(),
      performance.now(),
      config.requestTimeoutMs
    )
    if (deadline === null) return Promise.resolve({ kind: 'no_launch' })
    const receipt = this.captureEditorReceipt(input.workspace, isDocumentCurrent)
    if (!receipt) return Promise.resolve({ kind: 'no_launch' })
    const base = receipt.workspace.editorService.restRouteBase
    try {
      parseGfsUri(input.uri)
      editorRouteUrl(base, `/api/v1/me/gfs/resolve?uri=${encodeURIComponent(input.uri)}`)
    } catch (error) {
      if (
        error instanceof GfsUriError ||
        (error instanceof Error && error.message === 'invalid_editor_route')
      )
        return Promise.resolve({ kind: 'no_launch' })
      throw error
    }
    return this.runEditorRead(receipt, deadline, (token, signal) =>
      resolveEditorResource(base, input.uri, token, signal)
    ).then(result => {
      if (result.kind === 'settled') {
        if (result.outcome.status === 'fulfilled')
          return { kind: 'resolved' as const, resource: result.outcome.value }
        return {
          kind: 'failure' as const,
          reason: classifyEditorReadFailure(result.outcome.reason, 'resolve'),
        }
      }
      if (result.kind === 'no_token')
        return { kind: 'failure' as const, reason: 'retryable' as const }
      if (result.kind === 'no_launch') return { kind: 'no_launch' as const }
      if (result.kind === 'expired') return { kind: 'expired' as const }
      return { kind: 'stale' as const }
    })
  }

  /** Resolve again, then start at most one version-bound GET under the same receipt. */
  readEditorFile(
    input: EditorReadInput,
    isDocumentCurrent: () => boolean
  ): Promise<
    | { kind: 'no_launch' | 'expired' | 'stale' }
    | { kind: 'failure'; reason: EditorReadFailure }
    | {
        kind: 'content'
        resource: ResolvedGfsResource
        version: number
        bytes: Uint8Array
        text: string
        codec: EditorTextCodec
      }
  > {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.entryIncarnation !== 'string' ||
      !input.entryIncarnation ||
      typeof input.requestId !== 'string' ||
      !input.requestId ||
      typeof input.drive !== 'string' ||
      !input.drive ||
      input.drive !== input.drive.trim() ||
      input.drive.includes('/') ||
      typeof input.resourceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.resourceId) ||
      input.uri !== `gfs://${input.drive}/${input.resourceId.replace(/-/g, '').toLowerCase()}`
    )
      return Promise.resolve({ kind: 'no_launch' })
    const deadline = editorDeadlineAtReceipt(
      input.remainingMs,
      input.wallCutoffMs,
      Date.now(),
      performance.now(),
      300_000
    )
    if (deadline === null) return Promise.resolve({ kind: 'no_launch' })
    const receipt = this.captureEditorReceipt(input.workspace, isDocumentCurrent)
    if (!receipt) return Promise.resolve({ kind: 'no_launch' })
    const base = receipt.workspace.editorService.restRouteBase
    try {
      editorRouteUrl(base, `/api/v1/me/gfs/resolve?uri=${encodeURIComponent(input.uri)}`)
      editorRouteUrl(
        base,
        `/api/v1/me/gfs/proxy/${encodeURIComponent(input.resourceId)}?${new URLSearchParams({ drive: input.drive })}`
      )
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid_editor_route')
        return Promise.resolve({ kind: 'no_launch' })
      throw error
    }
    const owner = this.sessionOwner()
    return this.runEditorRead(receipt, deadline, async (token, signal) => {
      let resource: ResolvedGfsResource
      try {
        resource = await resolveEditorResource(
          base,
          input.uri,
          token,
          withTimeout(signal, config.requestTimeoutMs)
        )
      } catch (error) {
        throw new EditorReadStageError('resolve', error)
      }
      if (
        resource.drive !== input.drive ||
        resource.resourceId.replace(/-/g, '').toLowerCase() !==
          input.resourceId.replace(/-/g, '').toLowerCase()
      ) {
        throw new EditorReadStageError('resolve', new Error('invalid_editor_resolve'))
      }
      if (resource.kind !== 'file' || !isEditorSupportedName(resource.name))
        throw new EditorReadStageError('content', new Error('unsupported_editor_type'))
      if (typeof resource.bytes === 'number' && resource.bytes > MAX_EDITOR_BYTES)
        throw new EditorReadStageError('content', new EditorContentError('content_too_large'))
      try {
        const ready = this.waitForToken(owner, signal)
        if (ready) await ready
      } catch (error) {
        throw new EditorReadStageError('content', error)
      }
      const start = await this.withNativeAuthEnvironmentCommit(async () => {
        if (!this.editorReceiptMatches(receipt) || signal.aborted || performance.now() >= deadline)
          return null
        const route = `/api/v1/me/gfs/proxy/${encodeURIComponent(resource.resourceId)}?${new URLSearchParams({ drive: resource.drive })}`
        return {
          request: this.sendInCommit(token =>
            fetchEditorContent(editorRouteUrl(base, route), token, signal)
          ),
        }
      })
      if (!start) throw new EditorReadStageError('content', new Error('stale_editor_authority'))
      try {
        const content = await start.request
        const decoded = decodeEditorText(content.bytes)
        return { resource, ...content, ...decoded }
      } catch (error) {
        throw new EditorReadStageError('content', error)
      }
    }).then(result => {
      if (result.kind === 'settled') {
        if (result.outcome.status === 'fulfilled')
          return { kind: 'content' as const, ...result.outcome.value }
        const error = result.outcome.reason
        if (error instanceof EditorReadStageError) {
          if (
            error.original instanceof Error &&
            error.original.message === 'unsupported_editor_type'
          )
            return { kind: 'failure' as const, reason: 'unsupported_type' as const }
          return {
            kind: 'failure' as const,
            reason: classifyEditorReadFailure(error.original, error.stage),
          }
        }
        return {
          kind: 'failure' as const,
          reason:
            error instanceof SessionUnconfirmedError
              ? ('retryable' as const)
              : ('inconclusive' as const),
        }
      }
      if (result.kind === 'no_token')
        return { kind: 'failure' as const, reason: 'retryable' as const }
      if (result.kind === 'no_launch') return { kind: 'no_launch' as const }
      if (result.kind === 'expired') return { kind: 'expired' as const }
      return { kind: 'stale' as const }
    })
  }

  private assertSandboxUiSessionEpoch(epoch: number): void {
    if (this.sandboxUiSessionEpoch !== epoch) {
      throw new Error('The session changed while this app request was in flight')
    }
  }

  private enqueueSandboxUiLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.sandboxUiLifecycleQueue.then(operation)
    this.sandboxUiLifecycleQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private async issueRpcTokenForHostRefs(
    scopes: RpcScope[],
    hostRefs: string[],
    options: { teamId?: string | null } = {}
  ) {
    const targetTeamId =
      String(options.teamId || '').trim() || (await this.resolveTeamForHostRefs(hostRefs))
    return this.runWithTeamContext(targetTeamId, token =>
      this.rpcTokenManager.getOrIssue(token, scopes, hostRefs)
    )
  }

  /** `keepUnclaimedLinks`: with nobody signed in, the links that wait belong to whoever signs in next. */
  private clearAuthenticatedSessionState({ keepUnclaimedLinks = false } = {}): void {
    const hadSession = this.sessionToken !== null || this.me !== null
    this.sessionGeneration += 1
    this.sessionToken = null
    this.gfsAuthEpoch += 1
    this.gfsDispatchBlocked = true
    this.gfsScopeIdentity = null
    this.resetWakeCache()
    this.stopAllStreams()
    this.me = null
    this.clearEffectiveRuntimeRpcEndpoint()
    this.profileUiBaseUrlCache = null
    this.accessCatalog = null
    this.teamDirectoryCache = null
    this.workflowTeamByKey.clear()
    this.rpcTokenManager.clear()
    unbindChatStore()
    this.invalidateSandboxUiSession({ keepLinks: keepUnclaimedLinks && !hadSession })
  }

  /**
   * Ends the committed session: clears in-memory state and removes the saved token. The exit
   * finishes even when the saved token could not be removed, because the in-memory session is gone.
   */
  private async endCommittedSession(exit: SessionExitInProgress): Promise<void> {
    const left = this.leavingSession()
    const [envKey, ...legacyEnvKeys] = left.envKeys as [string, ...string[]]
    let savedTokenLeft = true
    try {
      this.clearAuthenticatedSessionState()
      savedTokenLeft = (await this.tokenStore.clearSessionToken(envKey, { legacyEnvKeys }))
        .tokenLeft
    } catch (clearError) {
      console.warn('[AppService] Failed to clear the saved session token:', clearError)
    } finally {
      this.finishSessionExit(exit, left, { reason: 'expired', savedTokenLeft })
    }
  }

  /** The active environment and the older names that its token may be saved under. */
  private activeEnvKeys(): string[] {
    return [getActiveEnvKey(), ...getActiveLegacyEnvKeys()]
  }

  /** The names of its environment, starting with the one that its token is saved under. */
  private leavingSession(): LeavingSession {
    const envKey = this.sessionEnvKey()
    const restBaseUrl = this.sessionEnvironment?.restBaseUrl ?? config.externalRestApiBaseUrl
    return {
      email: this.me?.email ?? null,
      environment: describeDesktopEnvironment(restBaseUrl),
      envKeys: envKey === getActiveEnvKey() ? this.activeEnvKeys() : [envKey],
    }
  }

  /** The last step of every exit from a session. */
  private finishSessionExit(
    exit: SessionExitInProgress,
    { email, environment, envKeys }: LeavingSession,
    { reason, savedTokenLeft }: Pick<SessionExit, 'reason' | 'savedTokenLeft'>
  ): void {
    for (const key of envKeys) this.exitedEnvKeys.add(key)
    try {
      // The next document would announce an outcome that this one did not acknowledge.
      const signIn = this.browserSignIn.snapshot()
      if (signIn.phase === 'ended') this.browserSignIn.acknowledge(signIn.attemptId)
      // Grants survive an exit (they are keyed by userId), but every cached SDK result must not:
      // the next user of this machine gets nothing of this one's.
      tryGetPluginSdkRuntime()?.notifySessionChanged(false)
    } catch (error) {
      console.warn('[AppService] Could not retire what a session left behind:', error)
    } finally {
      exit.ended({ reason, email, environment, savedTokenLeft }, envKeys)
    }
  }

  /** Ends the session because of the server. Caller must hold the native auth/environment commit owner. */
  private async endRejectedSession(): Promise<void> {
    const exit = this.beginSessionExit()
    const identity =
      this.gfsScopeIdentity ?? (this.me ? desktopGfsUploadIdentity(this.me) : undefined)
    try {
      await this.suspendDesktopGfsUploadsForAuthBoundary(identity)
    } catch (fenceError) {
      console.warn('[AppService] Failed to fence GFS uploads for a rejected session:', fenceError)
    }
    await this.endCommittedSession(exit)
  }

  /** Retires the sandbox-ui work of a session that is being cleared or replaced. */
  private invalidateSandboxUiSession({
    cause,
    keepLinks = false,
  }: { cause?: { setupToken: string }; keepLinks?: boolean } = {}): void {
    this.sandboxUiSessionEpoch += 1
    try {
      if (!keepLinks) this.onSandboxUiSessionInvalidated?.(cause)
    } catch (error) {
      console.warn('[AppService] Could not tell the window to drop the apps of a session:', error)
    }
    // The embed and its refresh loop run on the outgoing session. Queued rather
    // than awaited: callers must not wait on a pending open's mint; the serial
    // queue still tears down whatever that open mounts.
    void this.closeSandboxUi({ reason: 'session' }).catch(error => {
      console.error('[SandboxUI] Could not close the embed on session change:', error)
    })
  }

  private activateGfsAuthScope(identityOverride?: DesktopGfsUploadIdentity): void {
    this.gfsAuthEpoch += 1
    this.gfsDispatchBlocked = false
    this.gfsScopeIdentity = identityOverride ?? (this.me ? desktopGfsUploadIdentity(this.me) : null)
  }

  private resetWakeCache(): void {
    this.wakeAuthEpoch += 1
    this.wakeCacheByHostRef.clear()
    this.wakeInFlightByHostRef.clear()
    this.wakeInvalidatedAtByHostRef.clear()
  }

  private beginWakeAuthTransition(): () => void {
    this.wakeAuthTransitionCount += 1
    this.resetWakeCache()
    let released = false
    return () => {
      if (released) return
      released = true
      this.resetWakeCache()
      this.wakeAuthTransitionCount -= 1
    }
  }

  private currentDesktopGfsUploadScope(
    driveValue: string | undefined,
    options: { allowTransientTeamHop?: boolean } = {}
  ): DesktopGfsUploadScope {
    if (this.gfsDispatchBlocked || !this.sessionToken || !this.me) {
      throw new Error('GFS upload dispatch is unavailable without an active authenticated scope')
    }
    if (!options.allowTransientTeamHop) this.assertGfsDispatchAllowed()
    const identity = this.gfsScopeIdentity
    if (!identity) {
      throw new Error('GFS upload dispatch is unavailable before scope activation')
    }
    return {
      ...identity,
      drive: normalizeDesktopUploadDrive(driveValue),
      authEpoch: this.gfsAuthEpoch,
    }
  }

  private assertCurrentDesktopGfsUploadScope(scope: DesktopGfsUploadScope): void {
    // Existing jobs retain their original scope while a finite RPC
    // borrows another team session. Only new user-facing dispatches are gated.
    const current = this.currentDesktopGfsUploadScope(scope.drive, { allowTransientTeamHop: true })
    if (!sameDesktopGfsUploadScope(scope, current)) {
      throw new Error('stale_auth_epoch: GFS upload no longer belongs to the active scope')
    }
  }

  private async suspendDesktopGfsUploadsForAuthBoundary(identityOverride?: {
    ownerId: string
    teamId: string | null
    environmentKey: string
    baseUrl: string
  }): Promise<void> {
    const oldIdentity =
      identityOverride ??
      (this.me
        ? {
            ownerId: this.me.id,
            teamId: this.me.teamId ? String(this.me.teamId).trim() : null,
            environmentKey: getActiveEnvKey(),
            baseUrl: normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl),
          }
        : null)
    this.gfsDispatchBlocked = true
    this.gfsAuthEpoch += 1
    const jobs = new Set([
      ...[...this.gfsUploadJobs.values()].map(entry => entry.job),
      ...[...this.gfsPendingUploadJobs].map(entry => entry.job),
    ])
    const jobSuspensions = [...jobs].map(job => job.suspendForAuth())
    const legacyUploads = [...this.gfsPendingLegacyUploads]
    for (const upload of legacyUploads) {
      upload.controller.abort(new Error('GFS legacy upload suspended by authentication fence'))
    }
    await Promise.all([
      ...jobSuspensions,
      ...legacyUploads.map(upload => upload.promise.catch(() => undefined)),
    ])
    this.gfsUploadJobs.clear()
    this.gfsPendingUploadJobs.clear()
    this.gfsPendingLegacyUploads.clear()
    if (!oldIdentity) return
    await this.updateDesktopGfsUploadState(state => {
      const updatedAt = new Date().toISOString()
      return {
        ...state,
        records: state.records.map(record =>
          record.scope.ownerId === oldIdentity.ownerId &&
          record.scope.teamId === oldIdentity.teamId &&
          record.scope.environmentKey === oldIdentity.environmentKey &&
          record.scope.baseUrl === oldIdentity.baseUrl
            ? { ...record, status: 'suspended_auth' as const, updatedAt }
            : record
        ),
      }
    })
  }

  /** Somebody left this environment, and their token may still be saved. */
  private isRestoreBarred(): boolean {
    return this.activeEnvKeys().some(key => this.exitedEnvKeys.has(key))
  }

  private async restoreSavedSession(
    options: { runLaunchMaintenance?: boolean } = {}
  ): Promise<SessionState> {
    // Before anything that waits for the network. The reservation looks again, in its own turn.
    if (!this.sessionToken && (this.isWindowBeingReplaced() || this.isRestoreBarred())) {
      return { authenticated: false, me: null, sessionGeneration: this.sessionGeneration }
    }
    if (this.restoreSavedSessionInFlight) {
      return await this.restoreSavedSessionInFlight
    }
    const restore = (async () => {
      this.restoreSavedSessionReservationStarted = false
      await this.resolveRuntimeConfigIfNeeded().catch(() => undefined)
      return this.restoreSavedSessionOnce(options)
    })()
    this.restoreSavedSessionInFlight = restore
    try {
      return await restore
    } finally {
      // A restore that was denied has left the slot already, perhaps to a newer one.
      if (this.restoreSavedSessionInFlight === restore) {
        this.restoreSavedSessionInFlight = null
        this.restoreSavedSessionReservationStarted = false
      }
      if (this.interactiveLoginAttempts === 0) {
        await this.withNativeAuthEnvironmentCommit(async () => {
          await this.commitPendingRuntimeConfigDiscoveryIfSafe().catch(() => undefined)
        })
      }
    }
  }

  /**
   * The saved session of `envKey`, if this version can use it. A token of the kind the app had
   * before is forgotten: it cannot be renewed, so the user signs in again. Caller must hold the
   * commit owner: the read may move a token from an older slot.
   */
  private async readSavedSession(
    envKey: string,
    legacyEnvKeys: string[]
  ): Promise<SessionCredential | null> {
    try {
      const token = await this.tokenStore.getSessionToken(envKey, { legacyEnvKeys })
      if (!token) return null
      const saved = readSessionCredential(token)
      if (!saved) await this.tokenStore.clearSessionToken(envKey, { legacyEnvKeys })
      return saved
    } catch (error) {
      const reason = error instanceof Error ? error.name : typeof error
      console.warn('[AppService] The saved session could not be read:', reason)
      return null
    }
  }

  private async restoreSavedSessionOnce(options: { runLaunchMaintenance?: boolean } = {}) {
    const currentSession = (): SessionState => ({
      authenticated: Boolean(this.sessionToken && this.me),
      me: this.me,
      sessionGeneration: this.sessionGeneration,
      ...(this.sessionToken && this.me ? this.editorSessionFields() : {}),
    })
    const reservation = await this.withNativeAuthEnvironmentCommit(async () => {
      this.restoreSavedSessionReservationStarted = true
      if (this.interactiveLoginAttempts > 0) return null
      hydrateDesktopRuntimeConfig()
      if (this.isWindowBeingReplaced()) {
        // The next window may ask before this settles, and it has to try for itself.
        this.restoreSavedSessionInFlight = null
        return null
      }
      if (this.isRestoreBarred()) return null
      const binding = this.captureAuthEnvironmentBinding()
      const legacyEnvKeys = getActiveLegacyEnvKeys()
      this.savedSessionRestoreAttemptedEnvKey = binding.environmentKey
      this.savedSessionRestoreAttemptedAtMs = this.sessionClock.monotonic()
      return {
        sessionGeneration: this.sessionGeneration,
        binding,
        environment: activeSessionEnvironment(),
        legacyEnvKeys,
        saved: await this.readSavedSession(binding.environmentKey, legacyEnvKeys),
      }
    })
    if (!reservation) return this.withNativeAuthEnvironmentCommit(async () => currentSession())
    const { binding, environment, legacyEnvKeys, saved } = reservation

    const ownsRestore = () =>
      this.sessionGeneration === reservation.sessionGeneration &&
      this.interactiveLoginAttempts === 0 &&
      (() => {
        try {
          this.assertAuthEnvironmentBinding(binding)
          return true
        } catch {
          return false
        }
      })()
    const signedOut = () =>
      this.withNativeAuthEnvironmentCommit(async () => {
        if (!ownsRestore()) return currentSession()
        if (this.sessionToken !== null || this.me !== null) this.clearAuthenticatedSessionState()
        return currentSession()
      })
    if (!saved) return signedOut()

    // Sent with the owner held and awaited without it, so that a sign-in does not wait for this
    // answer. It does wait for a renewal below, with its own `/me`: `recoverInCommit` bounds both.
    const askMe = async (token: string): Promise<SessionMe | 'refused' | 'unknown'> => {
      const sent = await this.withNativeAuthEnvironmentCommit(async () =>
        ownsRestore() ? { answer: this.authClient.getMe(token) } : null
      )
      try {
        return sent ? await sent.answer : 'unknown'
      } catch (error) {
        return isTokenRefusedByMe(error) ? 'refused' : 'unknown'
      }
    }

    let token = saved.token
    let me = this.sessionCore.isLocallyExpired(saved) ? 'expired' : await askMe(token)
    if (me === 'expired' || me === 'refused') {
      const refusedByMe = me === 'refused'
      // The check and the renewal in one turn of the owner. Whoever took the session over since the
      // read has written its own token, or removed this one, and neither may be undone.
      const recovery = await this.withNativeAuthEnvironmentCommit(async () => {
        if (!ownsRestore()) return null
        const result = await this.sessionCore.recoverInCommit(saved, environment, refusedByMe)
        if (result.kind === 'ended')
          await this.tokenStore.clearSessionToken(environment.envKey, { legacyEnvKeys })
        return result
      })
      // Without an answer about the session the saved token stays for the next attempt.
      if (recovery?.kind !== 'renewed') return signedOut()
      token = recovery.token
      me = await askMe(token)
    }
    if (typeof me === 'string') return signedOut()
    if (!isProfileOf(saved, me)) {
      // The server neither refused the token nor renewed it, so this is no verdict on the session,
      // and the token stays for the next attempt.
      console.warn('[AppService] `/me` did not answer with the user of the saved session')
      return signedOut()
    }
    const restoredMe = me

    try {
      const session = await this.withNativeAuthEnvironmentCommit(async () => {
        if (!ownsRestore()) return currentSession()
        const { environmentKey } = binding
        await bindChatStoreForUser(restoredMe.id, environmentKey, {
          legacyEnvKeys,
          teamId: restoredMe.teamId,
        })
        // The principal first: the GFS watch opens its stream as soon as the token is installed.
        this.me = restoredMe
        this.sessionToken = token
        this.savedSessionRestoreAttemptedEnvKey = environmentKey
        this.accessCatalog = null
        this.teamDirectoryCache = null
        this.workflowTeamByKey.clear()
        // Persisted uploads are never auto-resumed. The active owner/team/env can
        // list only its own scoped records and must explicitly resume one, at
        // which point the record is rebound to this newly activated auth epoch.
        const restoredGfsIdentity: DesktopGfsUploadIdentity = {
          ownerId: restoredMe.id,
          teamId: restoredMe.teamId ? String(restoredMe.teamId).trim() : null,
          environmentKey,
          baseUrl: normalizeDesktopUploadBaseUrl(binding.restBaseUrl),
        }
        this.activateGfsAuthScope(restoredGfsIdentity)
        await this.migrateLegacyDesktopGfsUploadScopes(restoredGfsIdentity, legacyEnvKeys).catch(
          () => undefined
        )
        // A successful restore publishes a new auth owner. Invalidate pending
        // setup and other work prepared against the signed-out generation only
        // after the restored session and its GFS scope are coherent.
        this.sessionGeneration += 1
        return currentSession()
      })
      if (session.authenticated && options.runLaunchMaintenance) {
        // Launch-time sandbox-ui partition GC is best-effort and must not delay
        // publishing the saved session.
        void this.runSandboxUiPartitionGcSafely()
      }
      return session
    } catch {
      return signedOut()
    }
  }

  async initialize(): Promise<SessionState> {
    hydrateDesktopRuntimeConfig()
    this.refreshActiveProfileOrigin({ retain: true })
    return this.restoreSavedSession({ runLaunchMaintenance: true })
  }

  /**
   * Asks the active REST, as it stands after the caller's commit, for its Profile UI origin. Not
   * awaited: login and restore must not wait for it, and it never throws.
   */
  private refreshActiveProfileOrigin(options: { retain?: boolean } = {}): void {
    try {
      if (options.retain) {
        // A partial read lists fewer environments than exist, and retain would delete the
        // origins of the ones it missed.
        const known = getKnownDesktopRestEndpoints()
        if (known.complete) retainProfileOriginsForRestUrls(known.restUrls)
        else console.debug('[profile-origin] saved profiles were not fully read; retain skipped')
      }
    } catch (error) {
      console.warn('[profile-origin] could not list known environments', {
        reason: error instanceof Error ? error.name : 'unknown',
      })
    }
    void refreshProfileOrigin(config.externalRestApiBaseUrl, { client: this.authClient })
  }

  private async runSandboxUiPartitionGcSafely(): Promise<void> {
    try {
      const { app } = await import('electron')
      const { runSandboxUiPartitionGc } = await import('./sandboxUiPartitionGc.js')
      const result = await runSandboxUiPartitionGc({
        userDataDir: app.getPath('userData'),
        envKey: getActiveEnvKey(),
        listAccessibleApps: () => this.listSandboxUiApps(),
      })
      if (result.wiped.length || result.evicted.length) {
        console.info(
          `[SandboxUI] partition GC complete: wiped=${result.wiped.length}, ` +
            `evicted=${result.evicted.length}`
        )
      }
    } catch (err) {
      console.warn('[SandboxUI] partition GC failed:', err)
    }
  }

  private async installAuthenticatedLogin(
    answer: LoginResult,
    expectedSessionGeneration: number
  ): Promise<SessionState> {
    this.assertSessionGeneration(expectedSessionGeneration)
    // Before anything of the outgoing session is touched.
    const result = readSignInAnswer(answer)
    const releaseWake = this.beginWakeAuthTransition()
    try {
      const previousUserId = this.sessionToken ? this.me?.id : undefined
      const previousGeneration = this.sessionGeneration
      const hadAuthenticatedScope = Boolean(previousUserId)
      // The user is compared and not the token, which a renewal replaces in the same session.
      const previousSessionIsCurrent = () =>
        this.sessionGeneration === previousGeneration &&
        this.sessionToken !== null &&
        this.me?.id === previousUserId
      if (hadAuthenticatedScope) {
        try {
          await this.suspendDesktopGfsUploadsForAuthBoundary()
        } catch (error) {
          if (previousSessionIsCurrent()) this.activateGfsAuthScope()
          throw error
        }
        this.assertSessionGeneration(expectedSessionGeneration)
        if (!previousSessionIsCurrent()) {
          throw new Error('stale_auth_epoch: authenticated scope changed during login replacement')
        }
      }
      this.sessionGeneration += 1
      // A login over a live session replaces it without a logout, so nothing
      // else retires the outgoing user's embed, refresh loop or in-flight open.
      if (hadAuthenticatedScope) this.invalidateSandboxUiSession()
      // The principal first: the GFS watch opens its stream as soon as the token is installed.
      this.me = result.me
      this.sessionToken = result.token
      for (const key of this.activeEnvKeys()) this.exitedEnvKeys.delete(key)
      await this.bindCurrentChatStore(result.me.id)
      this.accessCatalog = null
      this.teamDirectoryCache = null
      this.workflowTeamByKey.clear()
      this.rpcTokenManager.clear()
      await this.tokenStore.setSessionToken(result.token, getActiveEnvKey())
      this.activateGfsAuthScope()
      if (this.gfsScopeIdentity) {
        await this.migrateLegacyDesktopGfsUploadScopes(
          this.gfsScopeIdentity,
          getActiveLegacyEnvKeys()
        ).catch(() => undefined)
      }
      return {
        authenticated: true,
        me: result.me,
        sessionGeneration: this.sessionGeneration,
        ...this.editorSessionFields(),
      }
    } finally {
      releaseWake()
    }
  }

  private async completePasswordLogin(
    email: string,
    password: string,
    expectedSessionGeneration: number
  ): Promise<SessionState> {
    let loginRequest: ReturnType<AuthClient['passwordLogin']> | undefined
    const binding = await this.withNativeAuthEnvironmentCommit(async () => {
      this.assertSessionGeneration(expectedSessionGeneration)
      const currentBinding = this.captureAuthEnvironmentBinding()
      loginRequest = this.authClient.passwordLogin(email, password)
      return currentBinding
    })
    if (!loginRequest) throw new Error('password login request was not dispatched')
    const result = await loginRequest
    return this.withNativeAuthEnvironmentCommit(async () => {
      try {
        this.assertSessionGeneration(expectedSessionGeneration)
        this.assertAuthEnvironmentBinding(binding)
        const session = await this.installAuthenticatedLogin(result, expectedSessionGeneration)
        this.refreshActiveProfileOrigin()
        return session
      } finally {
        this.revokeUnlessInstalled(result, binding.restBaseUrl)
      }
    })
  }

  /**
   * The end of a sign-in that the server answered with a session. If the app did not take it,
   * nobody else has its token, so the server is asked to end it: the server where that sign-in
   * began, whichever environment is active by now. Nobody waits for the answer. Once it is
   * installed the session is the app's, also if the sign-in failed after that. Call with the commit
   * owner held, before anybody else can change the session.
   */
  private revokeUnlessInstalled(answer: LoginResult, restBaseUrl: string): void {
    let token: string
    try {
      token = readSignInAnswer(answer).token
    } catch {
      return // It named no session that this app can trust.
    }
    // By session and not by token: any token of the one in use would end it.
    if (readSessionCredential(token)?.sid === this.sessionCore.credential?.sid) return
    void this.revokeOnServer(token, restBaseUrl)
  }

  /** Asks once, and never rejects. The token may have expired: the server ends its session too. */
  private async revokeOnServer(token: string, restBaseUrl: string): Promise<void> {
    const answer = await answerWithin(this.sessionClock, REVOCATION_TIMEOUT_MS, signal =>
      this.authClient.logoutAt(token, restBaseUrl, signal)
    )
    if (answer !== 200)
      console.warn('[AppService] The server may not have ended a session:', answer)
  }

  async getDependenciesHealth(): Promise<DependencyHealth> {
    await this.resolveRuntimeConfigIfNeeded().catch(() => undefined)
    const [externalHealth, rpcHealth] = await Promise.allSettled([
      this.authClient.health(),
      this.rpcClient.health(),
    ])
    return {
      externalRestApi:
        externalHealth.status === 'fulfilled'
          ? { ok: externalHealth.value.status === 'ok' }
          : {
              ok: false,
              detail:
                externalHealth.reason instanceof Error
                  ? externalHealth.reason.message
                  : String(externalHealth.reason),
            },
      rpcProxy:
        rpcHealth.status === 'fulfilled'
          ? { ok: rpcHealth.value.status === 'ok' }
          : {
              ok: false,
              detail:
                rpcHealth.reason instanceof Error
                  ? rpcHealth.reason.message
                  : String(rpcHealth.reason),
            },
    }
  }

  getRuntimeConfigState() {
    return getDesktopRuntimeConfigState()
  }

  getSessionGeneration(): number {
    return this.sessionGeneration
  }

  /**
   * Test seam (state model §7.3, seam 2); not exposed over IPC. Whether a session token and a
   * principal are set, read with no side effect. Unlike `getSessionState`, it never runs a
   * restore, and unlike `getCachedUserId`, it shows a half-written session.
   */
  getSessionPresence(): { hasToken: boolean; hasMe: boolean } {
    return { hasToken: this.sessionToken !== null, hasMe: this.me !== null }
  }

  /**
   * Test seam; not exposed over IPC. Resolves once the auth owner queue is idle: it awaits the
   * queue's tail again while ops were queued during the wait. The tail never rejects
   * (`withNativeAuthEnvironmentCommit`).
   */
  async whenAuthCommitsSettled(): Promise<void> {
    for (;;) {
      const tail = this.nativeAuthEnvironmentCommitQueue
      await tail
      if (this.nativeAuthEnvironmentCommitQueue === tail) return
    }
  }

  private assertSessionGeneration(expectedSessionGeneration: number): void {
    if (this.sessionGeneration !== expectedSessionGeneration) {
      throw new Error('stale_session_generation')
    }
  }

  private assertProfileHandoffSessionIsSignedOut(): void {
    if (this.interactiveLoginAttempts > 0) {
      throw new Error('auth_transition_in_progress')
    }
    if (this.sessionToken || this.me) {
      throw new Error('desktop_setup_requires_signout')
    }
  }

  private async applyRuntimeEnvironmentChange(
    operation: () => Promise<void>,
    expectedSessionGeneration?: number
  ): Promise<number> {
    if (expectedSessionGeneration !== undefined) {
      this.assertSessionGeneration(expectedSessionGeneration)
    }
    const oldEnvKey = getActiveEnvKey()
    const oldBaseUrl = normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl)
    const oldLegacyEnvKeys = getActiveLegacyEnvKeys()
    const oldUserId = this.me?.id
    const hadAuthenticatedScope = Boolean(this.sessionToken && this.me)
    const left = this.leavingSession()
    const exit = hadAuthenticatedScope ? this.beginSessionExit() : NOBODY_WAITS_FOR_THE_EXIT
    /** Clears the session of the environment that is no longer active, if there was one. */
    const leaveOldEnvironment = async () => {
      let savedTokenLeft = true
      try {
        this.clearAuthenticatedSessionState()
        const removal = await this.tokenStore.clearSessionToken(oldEnvKey, {
          legacyEnvKeys: oldLegacyEnvKeys,
        })
        savedTokenLeft = removal.tokenLeft
      } finally {
        if (hadAuthenticatedScope)
          this.finishSessionExit(exit, left, { reason: 'environment_switch', savedTokenLeft })
      }
    }
    const releaseWake = this.beginWakeAuthTransition()
    try {
      this.gfsWatch.onEnvSwitchStart()
      // Invalidate a restore that may still be awaiting keychain/getMe before it
      // can bind an old-environment token to the newly selected runtime.
      this.sessionGeneration += 1
      const transitionGeneration = this.sessionGeneration
      if (hadAuthenticatedScope) await this.suspendDesktopGfsUploadsForAuthBoundary()
      this.assertSessionGeneration(transitionGeneration)
      try {
        await operation()
        this.assertSessionGeneration(transitionGeneration)
        this.discardRuntimeConfigDiscoveryOutsideCurrentBinding()
      } catch (error) {
        const environmentUnchanged =
          getActiveEnvKey() === oldEnvKey &&
          normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl) === oldBaseUrl
        if (!environmentUnchanged) {
          this.discardRuntimeConfigDiscoveryOutsideCurrentBinding()
          await leaveOldEnvironment().catch(() => undefined)
        } else if (hadAuthenticatedScope && this.sessionToken && this.me?.id === oldUserId) {
          this.activateGfsAuthScope()
        }
        throw error
      }
      const boundaryChanged =
        getActiveEnvKey() !== oldEnvKey ||
        normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl) !== oldBaseUrl
      if (boundaryChanged) {
        await leaveOldEnvironment()
      } else if (hadAuthenticatedScope && this.sessionToken && this.me) {
        this.activateGfsAuthScope()
        this.sessionGeneration += 1
      } else {
        this.sessionGeneration += 1
      }
      return this.sessionGeneration
    } finally {
      const environmentUnchanged =
        getActiveEnvKey() === oldEnvKey &&
        normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl) === oldBaseUrl
      // Same predicate as the session clearing above: reporting a change here
      // that did not clear the session would drop a session that is still valid.
      // First, so that nothing thrown below leaves the watch switching for good.
      this.gfsWatch.onEnvSwitchEnd(!environmentUnchanged)
      releaseWake()
      exit.calledOff()
    }
  }

  async selectRuntimeConfig(optionId: string) {
    return (await this.selectRuntimeConfigWithGeneration(optionId)).runtimeConfigState
  }

  /**
   * `onSettled`: the environment is the one it will be, also after a failure. Not called if the
   * session has moved meanwhile, because then nothing begins.
   */
  async selectRuntimeConfigForHandoff(
    optionId: string,
    expectedSessionGeneration: number,
    onSettled?: () => void
  ): Promise<DesktopRuntimeConfigHandoffSelection> {
    if (!Number.isSafeInteger(expectedSessionGeneration) || expectedSessionGeneration < 0) {
      throw new Error('invalid_session_generation')
    }
    return this.selectRuntimeConfigWithGeneration(optionId, expectedSessionGeneration, onSettled)
  }

  private async selectRuntimeConfigWithGeneration(
    optionId: string,
    expectedSessionGeneration?: number,
    onSettled?: () => void
  ): Promise<DesktopRuntimeConfigHandoffSelection> {
    let begun = false
    return this.withNativeAuthEnvironmentCommit(async () => {
      if (expectedSessionGeneration !== undefined) {
        this.assertSessionGeneration(expectedSessionGeneration)
        this.assertProfileHandoffSessionIsSignedOut()
      }
      begun = true
      const state = getDesktopRuntimeConfigState()
      const selected = state.options.find(option => option.id === String(optionId || '').trim())
      const nextEnvKey = selected
        ? resolveEnvKey(selected.externalRestApiBaseUrl, selected.rpcProxyBaseUrl)
        : null
      const sameUploadBoundary =
        nextEnvKey === state.envKey &&
        selected !== undefined &&
        normalizeDesktopUploadBaseUrl(selected.externalRestApiBaseUrl) ===
          normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl)
      if (sameUploadBoundary) {
        this.sessionGeneration += 1
        const transitionGeneration = this.sessionGeneration
        await selectDesktopRuntimeConfigOption(optionId)
        this.assertSessionGeneration(transitionGeneration)
        this.discardRuntimeConfigDiscoveryOutsideCurrentBinding()
        this.sessionGeneration += 1
      } else {
        await this.applyRuntimeEnvironmentChange(
          () => selectDesktopRuntimeConfigOption(optionId),
          expectedSessionGeneration
        )
      }
      this.refreshActiveProfileOrigin()
      return {
        runtimeConfigState: getDesktopRuntimeConfigState(),
        sessionGeneration: this.sessionGeneration,
      }
    }).finally(() => begun && onSettled?.())
  }

  async clearRuntimeConfigSelection() {
    return this.withNativeAuthEnvironmentCommit(async () => {
      await this.applyRuntimeEnvironmentChange(clearDesktopRuntimeConfigSelection)
      return getDesktopRuntimeConfigState()
    })
  }

  /** `onSettled`: as in `selectRuntimeConfigForHandoff`. What follows it only waits for the server. */
  async saveRuntimeConfig(
    next: DesktopRuntimeConfig,
    expectedSessionGeneration?: number,
    onSettled?: () => void
  ) {
    let begun = false
    await this.withNativeAuthEnvironmentCommit(async () => {
      if (expectedSessionGeneration !== undefined) {
        if (!Number.isSafeInteger(expectedSessionGeneration) || expectedSessionGeneration < 0) {
          throw new Error('invalid_session_generation')
        }
        this.assertSessionGeneration(expectedSessionGeneration)
        this.assertProfileHandoffSessionIsSignedOut()
      }
      begun = true
      const nextEnvKey = resolveEnvKey(next.externalRestApiBaseUrl, next.rpcProxyBaseUrl || '')
      const sameUploadBoundary =
        nextEnvKey === getActiveEnvKey() &&
        normalizeDesktopUploadBaseUrl(next.externalRestApiBaseUrl) ===
          normalizeDesktopUploadBaseUrl(config.externalRestApiBaseUrl)
      if (sameUploadBoundary) {
        await saveDesktopRuntimeConfig(next)
        this.discardRuntimeConfigDiscoveryOutsideCurrentBinding()
      } else await this.applyRuntimeEnvironmentChange(() => saveDesktopRuntimeConfig(next))
      this.refreshActiveProfileOrigin()
    }).finally(() => begun && onSettled?.())
    await this.resolveRuntimeConfigIfNeeded().catch(() => undefined)
    return getDesktopRuntimeConfigState()
  }

  async deleteRuntimeConfig(optionId: string) {
    return this.withNativeAuthEnvironmentCommit(async () => {
      const state = getDesktopRuntimeConfigState()
      if (state.activeOptionId === String(optionId || '').trim())
        await this.applyRuntimeEnvironmentChange(() => deleteDesktopRuntimeConfigOption(optionId))
      else await deleteDesktopRuntimeConfigOption(optionId)
      this.refreshActiveProfileOrigin({ retain: true })
      return getDesktopRuntimeConfigState()
    })
  }

  /**
   * The settle step of an interactive login (D11). Its caller runs it inside an owner op, once
   * per registered attempt. The last attempt to settle while signed out commits a pending
   * discovery, and the session core ends a session that was found over while logins ran.
   */
  private async settleInteractiveLoginAttempt(): Promise<void> {
    this.interactiveLoginAttempts = Math.max(0, this.interactiveLoginAttempts - 1)
    this.sessionCore.loginSettled()
    if (this.interactiveLoginAttempts === 0 && !this.sessionToken && !this.me) {
      // Dropping this error is correct: a discovery whose save fails stays pending
      // (`applyRuntimeConfigDiscovery` clears it only after the save), so the next signed-out
      // commit site retries it. Rethrowing from the login's `finally` would replace the
      // login's own result or error.
      await this.commitPendingRuntimeConfigDiscoveryIfSafe().catch(() => undefined)
    }
  }

  private async openProfileDesktopSetup(email: string): Promise<{
    profileUiUrl: string
    appName: string
  }> {
    try {
      const activation = await this.memberRegistrationServiceClient.getInvitationProfile(email)
      if (activation.email.trim().toLowerCase() !== email.trim().toLowerCase()) {
        throw new Error('invitation configuration mismatch')
      }

      const profileUiUrl = new URL(
        '/desktop-setup',
        `${activation.profileUiBaseUrl.replace(/\/+$/, '')}/`
      )
      profileUiUrl.searchParams.set('email', activation.email)
      await openExternalDataUrl(profileUiUrl.toString())
      return {
        profileUiUrl: profileUiUrl.toString(),
        appName: activation.appName,
      }
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 404) {
          throw new Error('invitation_config_not_found')
        }
      }
      throw error
    }
  }

  async startDesktopSetup(email: string): Promise<{
    profileUiUrl: string
    appName: string
  }> {
    const normalizedEmail = email.trim().toLowerCase()
    if (!normalizedEmail) throw new Error('email is required')
    return this.openProfileDesktopSetup(normalizedEmail)
  }

  async openForgotPassword(email: string): Promise<{ profileUiUrl: string }> {
    const normalizedEmail = email.trim().toLowerCase()
    const profileUiBaseUrl = requireProfileUiBaseUrlForBrowserAction()
    const profileUiUrl = new URL('/forgot-password', `${profileUiBaseUrl.replace(/\/+$/, '')}/`)
    if (normalizedEmail) profileUiUrl.searchParams.set('email', normalizedEmail)
    await openExternalDataUrl(profileUiUrl.toString())
    return { profileUiUrl: profileUiUrl.toString() }
  }

  async openProfileSettings(
    email: string,
    options: ProfileSettingsOpenOptions = {}
  ): Promise<{ profileUiUrl: string }> {
    const normalizedEmail = email.trim().toLowerCase()
    const profileUiBaseUrl = await this.resolveProfileUiBaseUrl(normalizedEmail)

    const network = String(options.network || '')
      .trim()
      .toLowerCase()
    const socialPath =
      options.section === 'social' && /^[a-z0-9-]+$/.test(network)
        ? `/channels/${network}`
        : '/settings/profile'
    const profileUiUrl = new URL(socialPath, `${profileUiBaseUrl.replace(/\/+$/, '')}/`)
    if (options.action === 'password') profileUiUrl.searchParams.set('action', 'password')
    await openExternalDataUrl(profileUiUrl.toString())
    return { profileUiUrl: profileUiUrl.toString() }
  }

  private async resolveProfileUiBaseUrl(
    email?: string,
    options: { fallbackOnLookupError?: boolean } = {}
  ): Promise<string> {
    const { fallbackOnLookupError = true } = options
    if (config.desktopProfileUiBaseUrlExplicit) {
      const explicitBaseUrl = normalizeExplicitProfileUiBaseUrl(config.desktopProfileUiBaseUrl)
      if (!explicitBaseUrl) {
        throw new Error(PROFILE_UI_BASE_URL_ORIGIN_ERROR)
      }
      return explicitBaseUrl
    }
    // The active server is the authority for its own Profile UI, so its answer goes before the
    // invitation hub, and before the no-email exit so that no hub request is made at all.
    const discoveredBaseUrl = getDiscoveredProfileUiOrigin()
    if (discoveredBaseUrl) return discoveredBaseUrl
    const normalizedEmail = String(email || this.me?.email || '')
      .trim()
      .toLowerCase()
    if (!normalizedEmail) {
      if (fallbackOnLookupError) return config.desktopProfileUiBaseUrl
      throw new Error('Cannot resolve the Profile UI for this desktop session')
    }
    const cacheKey = `${getActiveEnvKey()}:${this.me?.id || ''}:${normalizedEmail}`
    if (this.profileUiBaseUrlCache?.key === cacheKey) {
      return this.profileUiBaseUrlCache.value
    }
    try {
      const activation =
        await this.memberRegistrationServiceClient.getInvitationProfile(normalizedEmail)
      const profileUiBaseUrl = String(activation.profileUiBaseUrl || '').trim()
      if (!profileUiBaseUrl) {
        if (!fallbackOnLookupError) {
          throw new Error('the invitation profile did not provide a Profile UI URL')
        }
        return config.desktopProfileUiBaseUrl
      }
      this.profileUiBaseUrlCache = { key: cacheKey, value: profileUiBaseUrl }
      return profileUiBaseUrl
    } catch (error) {
      if (fallbackOnLookupError) return config.desktopProfileUiBaseUrl
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Cannot resolve a shareable Profile UI link: ${message}`)
    }
  }

  /** `onSettled`: as in `selectRuntimeConfigForHandoff`. */
  async completeDesktopSetup(email: string, authorizationToken: string, onSettled?: () => void) {
    const normalizedEmail = email.trim().toLowerCase()
    if (!normalizedEmail || !authorizationToken.trim()) {
      throw new Error('email and authorization token are required')
    }
    const setupGeneration = await this.withNativeAuthEnvironmentCommit(async () => {
      this.assertProfileHandoffSessionIsSignedOut()
      return ++this.sessionGeneration
    })
    let setupRequest:
      | ReturnType<MemberRegistrationServiceClient['completeDesktopSetup']>
      | undefined
    await this.withNativeAuthEnvironmentCommit(async () => {
      this.assertSessionGeneration(setupGeneration)
      setupRequest = this.memberRegistrationServiceClient.completeDesktopSetup(
        normalizedEmail,
        authorizationToken
      )
    })
    if (!setupRequest) throw new Error('desktop setup request was not dispatched')

    try {
      const activation = await setupRequest
      if (activation.email.trim().toLowerCase() !== normalizedEmail) {
        throw new Error('desktop setup configuration mismatch')
      }

      let begun = false
      const committedGeneration = await this.withNativeAuthEnvironmentCommit(async () => {
        this.assertSessionGeneration(setupGeneration)
        begun = true
        // Links that came before any environment was set up are for this one.
        const hadEnvironment = isDesktopRuntimeConfigured()
        const previousBaseUrl = activeRestBaseUrl()
        try {
          await saveDesktopRuntimeConfig({
            externalRestApiBaseUrl: activation.externalRestApiBaseUrl,
            rpcProxyBaseUrl: '',
            appName: activation.appName,
          })
          this.discardRuntimeConfigDiscoveryOutsideCurrentBinding()
          this.assertSessionGeneration(setupGeneration)
          this.sessionGeneration += 1
        } finally {
          // The links that wait are for the environment that was active when they came. A save that
          // fails may still have moved it.
          if (hadEnvironment && activeRestBaseUrl() !== previousBaseUrl)
            this.invalidateSandboxUiSession({ cause: { setupToken: authorizationToken } })
        }
        this.refreshActiveProfileOrigin()
        return this.sessionGeneration
      }).finally(() => begun && onSettled?.())
      const shouldResolve = await this.withNativeAuthEnvironmentCommit(
        async () => this.sessionGeneration === committedGeneration
      )
      if (shouldResolve) await this.resolveRuntimeConfigIfNeeded().catch(() => undefined)
      return getDesktopRuntimeConfigState()
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        throw new Error('desktop_setup_not_found')
      }
      throw error
    }
  }

  /** Main would sign in with a window that does not know, or over the session that the next one shows. */
  private assertWindowStays(): void {
    if (this.isWindowBeingReplaced()) throw new Error('document_replaced')
  }

  async passwordLogin(email: string, password: string): Promise<PasswordLoginResult> {
    this.assertWindowStays()
    let registered = false
    try {
      const loginGeneration = await this.withNativeAuthEnvironmentCommit(async () => {
        // An exit may have been asked for while this waited, and nothing has been sent yet.
        this.assertWindowStays()
        const generation = ++this.sessionGeneration
        hydrateDesktopRuntimeConfig()
        if (!isDesktopRuntimeConfigured()) {
          throw new Error('desktop_setup_required')
        }
        this.interactiveLoginAttempts += 1
        this.sessionCore.loginStarted()
        registered = true
        return generation
      })
      await this.withNativeAuthEnvironmentCommit(async () => {
        this.assertSessionGeneration(loginGeneration)
      })
      await this.resolveRuntimeConfigIfNeeded().catch(() => undefined)
      this.assertSessionGeneration(loginGeneration)
      const normalizedEmail = email.trim().toLowerCase()
      return await this.completePasswordLogin(normalizedEmail, password, loginGeneration)
    } finally {
      if (registered) {
        await this.withNativeAuthEnvironmentCommit(() => this.settleInteractiveLoginAttempt())
      }
    }
  }

  /**
   * The login screen's model for the active environment (E12; design §10.1). One owner op
   * captures the generation and the binding and dispatches the methods read to the binding's REST
   * URL; the read is awaited outside the owner. The answer carries the generation captured at
   * dispatch, so the renderer drops a model read for an older binding. With no environment
   * configured it refuses `desktop_setup_required` without fetching, so it never reads the
   * fallback REST URL.
   */
  async getLoginMethods(): Promise<LoginMethodsAnswer> {
    const dispatch = await this.withNativeAuthEnvironmentCommit(async () => {
      hydrateDesktopRuntimeConfig()
      if (!isDesktopRuntimeConfigured()) throw new Error('desktop_setup_required')
      const binding = this.captureAuthEnvironmentBinding()
      return {
        generation: this.sessionGeneration,
        read: this.authClient.getLoginMethodsAt(binding.restBaseUrl),
      }
    })
    const answer = await dispatch.read
    return {
      model: buildLoginMethodsModel(answer, { linksAvailable: this.browserSignInLinksAvailable }),
      generation: dispatch.generation,
    }
  }

  /**
   * Starts a browser sign-in (D3, D4, D5, D16). Refusals are thrown as `Error('<code>')`.
   * - Op 1, in the owner: refuses `desktop_setup_required` with no environment configured,
   *   `browser_sign_in_requires_signout` while signed in, `browser_sign_in_unavailable_here`
   *   where links cannot arrive, and `browser_sign_in_finishing` while an attempt redeems. Then
   *   it advances the generation, which ends a waiting predecessor `replaced` (D3, D6), captures
   *   the binding and dispatches its own methods read to the binding's REST URL. It never takes
   *   `signInUrl` from the renderer or from an earlier read.
   * - The read is awaited outside the owner.
   * - Op 2, in the owner: refuses `stale_session_generation` or `stale_runtime_environment` when
   *   the read crossed a generation advance or a binding change, `methods_unavailable` when the
   *   environment could not be read, and `browser_sign_in_not_offered` when its answer has no
   *   usable `oidc`. Desktop checks the `signInUrl` shape (PR 2's parser), never its origin: the
   *   page is served on another origin than the REST URL. Then it records the attempt.
   * - The browser opens outside the owner, once. If it cannot, that attempt, by its id, ends
   *   `failed` if it still waits (A3-66), and start refuses `browser_open_failed`.
   */
  async startBrowserSignIn(): Promise<BrowserSignInStartResult> {
    this.assertWindowStays()
    const dispatch = await this.withNativeAuthEnvironmentCommit(async () => {
      this.assertWindowStays()
      hydrateDesktopRuntimeConfig()
      if (!isDesktopRuntimeConfigured()) throw new Error('desktop_setup_required')
      if (this.sessionToken !== null || this.me !== null) {
        throw new Error('browser_sign_in_requires_signout')
      }
      if (!this.browserSignInLinksAvailable) throw new Error('browser_sign_in_unavailable_here')
      if (this.browserSignIn.current()?.phase === 'redeeming') {
        throw new Error('browser_sign_in_finishing')
      }
      const generation = ++this.sessionGeneration
      const binding = this.captureAuthEnvironmentBinding()
      return { generation, binding, read: this.authClient.getLoginMethodsAt(binding.restBaseUrl) }
    })
    const answer = await dispatch.read
    const opening = await this.withNativeAuthEnvironmentCommit(async () => {
      this.assertSessionGeneration(dispatch.generation)
      this.assertAuthEnvironmentBinding(dispatch.binding)
      // `readUsableOidc` is null for `unreachable` too, so this test comes first.
      if (answer.status === 'unreachable') throw new Error('methods_unavailable')
      const oidc = readUsableOidc(answer, { linksAvailable: this.browserSignInLinksAvailable })
      if (oidc === null) throw new Error('browser_sign_in_not_offered')
      const { verifier, state, challenge } = createBrowserSignInSecrets()
      // Built before the record: PR 2's builder throws on a value of a bad shape, and a throw
      // here must leave no attempt waiting for a page that never opens.
      const pageUrl = buildDesktopLoginPageUrl(oidc.signInUrl, { challenge, state })
      const attemptId = this.browserSignIn.record({
        state,
        verifier,
        binding: dispatch.binding,
        generation: dispatch.generation,
      })
      return { attemptId, pageUrl }
    })
    try {
      await openExternalDataUrl(opening.pageUrl, { requireHttps: true })
    } catch {
      // The error is neither logged nor passed on: Electron's rejection may echo the page URL,
      // whose fragment carries the state (D18). The fixed code tells the renderer what happened.
      this.browserSignIn.endIfWaiting(opening.attemptId, { outcome: 'failed' })
      console.warn('[AppService] Browser sign-in could not open the browser')
      throw new Error('browser_open_failed')
    }
    return { attemptId: opening.attemptId }
  }

  /**
   * Cancel (D10): a waiting attempt ends `cancelled`; a redeeming one is left to finish. Returns
   * the snapshot.
   */
  cancelBrowserSignIn(): BrowserSignInSnapshot {
    return this.browserSignIn.cancel()
  }

  /**
   * The snapshot (V14), once the deadline is applied (D12, A3-67): a waiting attempt past its
   * wall-clock deadline ends `timed_out` here, and that end is pushed as any other is (D6). An
   * `ended` outcome stays until the renderer acknowledges it, however often it is read (D13). The
   * snapshot carries the attempt id, the phase and the closed outcome and reason, nothing else
   * (D18).
   */
  getBrowserSignInState(): BrowserSignInSnapshot {
    return this.browserSignIn.snapshot()
  }

  /**
   * The renderer's acknowledgement of an outcome it has shown (D13): `ended` for `attemptId`
   * becomes `idle` for it, which is pushed. An acknowledgement for any other id, such as an older
   * attempt's, is ignored (A3-54). It does not apply the deadline (A3-67). Returns the snapshot.
   */
  acknowledgeBrowserSignInResult(attemptId: number): BrowserSignInSnapshot {
    return this.browserSignIn.acknowledge(attemptId)
  }

  /**
   * The deadline check for a resume or an unlock-screen (D12), where a sleep may have kept the
   * deadline timer from firing: a waiting attempt past its wall-clock deadline ends `timed_out`,
   * and that end is pushed (deferred, D6), so a renderer that reads nothing still learns of it
   * (A3-26). `main.ts`'s power monitor calls it on `resume` and `unlock-screen`.
   */
  checkBrowserSignInDeadline(): void {
    this.browserSignIn.checkDeadline()
  }

  /**
   * A `desktop-login` link from main's handler (D8, D9). The sync pre-match parses it with PR 2's
   * parser and matches its state against the waiting attempt, with the deadline applied; any
   * other link is dropped with no log, push or window. A match queues the acceptance op in the
   * auth owner before this returns `true`, so the op runs ahead of any restore that a new
   * window's boot starts (A3-33). `true` raises the window.
   *
   * It never throws to the router: an unexpected error is logged with fixed text and the error's
   * class, never the link, and the link is dropped.
   */
  acceptDesktopLoginLink(rawUrl: string): boolean {
    try {
      const link = parseDesktopLoginLink(rawUrl)
      if (link === null) return false
      const attempt = this.browserSignIn.matchWaiting(link.state)
      if (attempt === null) return false
      const attemptId = attempt.id
      void this.completeDesktopLogin(attemptId, link).catch((error: unknown) => {
        // R-4, R-25: the window is raised. An attempt left `redeeming` would never end (L1), and
        // one still `waiting`, because the acceptance op threw before the redeem, would wait for
        // its deadline. One more owner op ends it `failed`; `end` does nothing to an attempt that
        // has ended or been replaced. A counted redeem has already settled its count in
        // `completeDesktopLogin`'s `finally` (D11). The op cannot reject: `end` only writes memory
        // and defers its push (D6). Only the error's class is logged: a message can carry a URL
        // or a server body (D18).
        void this.withNativeAuthEnvironmentCommit(async () => {
          this.browserSignIn.end(attemptId, { outcome: 'failed' })
        })
        console.warn(
          '[AppService] Browser sign-in link handling failed:',
          error instanceof Error ? error.name : typeof error
        )
      })
      return true
    } catch (error) {
      // The router must not see a throw (D8); the link is dropped and the attempt, if one waits,
      // keeps waiting. Only the error's class is logged, never the link (D18).
      console.warn(
        '[AppService] Browser sign-in link acceptance failed:',
        error instanceof Error ? error.name : typeof error
      )
      return false
    }
  }

  /**
   * D9 for attempt `attemptId` after its pre-match: the acceptance op, the redeem awaited outside
   * the owner, then the install op. The code lives only in `link` and the request body (D18).
   * The first owner op is queued before the first `await`, so the caller's `true` follows it.
   *
   * D11: the acceptance op counts the redeem as an interactive login when it begins it, so setup,
   * the handoff and a restore wait for it as they wait for a password login. Once the install op
   * has run, or the redeem has failed, the `finally` settles the count in its own owner op, as
   * password login does. A link that redeems nothing is never counted or settled.
   */
  private async completeDesktopLogin(attemptId: number, link: DesktopLoginLink): Promise<void> {
    const login = { counted: false }
    try {
      const dispatch = await this.withNativeAuthEnvironmentCommit(async () =>
        this.acceptDesktopLogin(attemptId, link, login)
      )
      if (dispatch === null) return
      const answer = await dispatch.redeem
      // The redeem 200 is the one arm with a body; its status alone overlaps the other HTTP arm.
      const session = 'body' in answer ? AppService.readRedeemedSession(answer.body) : null
      const install = async () => {
        const attempt = this.browserSignIn.current()
        if (attempt === null || attempt.id !== attemptId || attempt.phase !== 'redeeming') return
        // A generation advance during the redeem (D2), or a binding change (D7): the answer is
        // discarded, whatever it was.
        const found = this.isBrowserSignInAttemptCurrent(attempt)
        if (found !== 'current') {
          this.endStaleBrowserSignIn(attemptId, found)
          return
        }
        if (!('body' in answer)) {
          this.browserSignIn.end(attemptId, mapRedeemAnswer(answer))
          return
        }
        if (session === null) {
          this.browserSignIn.end(attemptId, { outcome: 'failed' })
          return
        }
        try {
          // `installAuthenticatedLogin` asserts the attempt's generation again first.
          await this.installAuthenticatedLogin(session, attempt.generation)
        } catch (error) {
          // X1: the attempt ends `failed` whatever the install left behind. The error goes on,
          // after the settle step below, to the chain's last catch, which logs its class.
          this.browserSignIn.end(
            attemptId,
            error instanceof UnsupportedSessionError
              ? { outcome: 'failed', reason: 'unsupported_server' }
              : { outcome: 'failed' }
          )
          throw error
        }
        this.browserSignIn.end(attemptId, { outcome: 'signed_in' })
      }
      await this.withNativeAuthEnvironmentCommit(async () => {
        try {
          await install()
        } finally {
          if (session) this.revokeUnlessInstalled(session, dispatch.restBaseUrl)
        }
      })
    } finally {
      if (login.counted) {
        await this.withNativeAuthEnvironmentCommit(() => this.settleInteractiveLoginAttempt())
      }
    }
  }

  /**
   * The acceptance op (D9), run inside the owner. It re-checks the attempt (waiting, its state
   * and the deadline, through `matchWaiting`) and that it is current (D7). An `error` link ends
   * it (D17); a code for another environment ends it `failed(different_environment)` with
   * nothing redeemed. Otherwise the attempt moves to `redeeming`, the redeem is counted as an
   * interactive login and marked in `login` for the caller to settle (D11), and the one redeem
   * goes to its bound REST URL, never retried. Returns that request, wrapped so the owner does
   * not await it, or null when nothing was sent.
   */
  private acceptDesktopLogin(
    attemptId: number,
    link: DesktopLoginLink,
    login: { counted: boolean }
  ): { redeem: Promise<RedeemHttpAnswer>; restBaseUrl: string } | null {
    const attempt = this.browserSignIn.matchWaiting(link.state)
    if (attempt === null || attempt.id !== attemptId) return null
    const found = this.isBrowserSignInAttemptCurrent(attempt)
    if (found !== 'current') {
      this.endStaleBrowserSignIn(attemptId, found)
      return null
    }
    switch (link.kind) {
      case 'error':
        this.browserSignIn.end(attemptId, mapDesktopLoginErrorLink(link))
        return null
      case 'code':
        // C1, A3-30: the same endpoint as the attempt's, compared as discovery compares it (host
        // case, one root dot and trailing slashes aside), never by prefix. This stops another
        // environment from relaying a code (design §13).
        if (!sameDesktopRestEndpoint(link.environment, attempt.binding.restBaseUrl)) {
          this.browserSignIn.end(attemptId, { outcome: 'failed', reason: 'different_environment' })
          return null
        }
        if (!this.browserSignIn.beginRedeem(attemptId)) return null
        // D11, in the op that began the redeem. The mark comes before the dispatch, so whatever
        // happens from here, the caller's `finally` settles this count once.
        this.interactiveLoginAttempts += 1
        login.counted = true
        this.sessionCore.loginStarted()
        const { restBaseUrl } = attempt.binding
        return {
          redeem: this.authClient.redeemDesktopSignInAt(restBaseUrl, {
            code: link.code,
            codeVerifier: attempt.verifier,
          }),
          restBaseUrl,
        }
      default: {
        // R-7: a new link kind in PR 2's type fails to compile here. At run time the parser
        // returns only the two kinds above; anything else would still end the attempt once.
        const unhandled: never = link
        void unhandled
        this.browserSignIn.end(attemptId, { outcome: 'failed' })
        return null
      }
    }
  }

  /**
   * D7: whether `attempt` still belongs to this session and environment. A moved generation is
   * `replaced` (D2); the same generation with another binding (profile id or REST endpoint) is
   * `environment_changed`. A throw from capturing the active binding goes on to the link
   * chain's last catch.
   */
  private isBrowserSignInAttemptCurrent(
    attempt: BrowserSignInAttempt
  ): 'current' | 'replaced' | 'environment_changed' {
    if (attempt.generation !== this.sessionGeneration) return 'replaced'
    return this.authEnvironmentBindingMatches(attempt.binding) ? 'current' : 'environment_changed'
  }

  /** Ends attempt `attemptId` as D7 found it: `replaced`, or `failed(environment_changed)`. */
  private endStaleBrowserSignIn(attemptId: number, found: 'replaced' | 'environment_changed') {
    this.browserSignIn.end(
      attemptId,
      found === 'replaced'
        ? { outcome: 'replaced' }
        : { outcome: 'failed', reason: 'environment_changed' }
    )
  }

  /** A redeem 200's session, or null when Desktop cannot install it (R-4, Review Focus 4). */
  private static readRedeemedSession(body: unknown): LoginResult | null {
    try {
      return parseRedeemResult(body)
    } catch {
      // Not rethrown: an unusable 200 is an end state, `failed`, which the install op writes
      // after its current checks (R-4). The body is the server's and is not logged (D18).
      console.warn('[AppService] Browser sign-in answer is not a usable session')
      return null
    }
  }

  /**
   * After a login failure, decide whether to offer a one-click "switch to
   * Localhost and retry". Returns a hint ONLY when all hold:
   *   - the active runtime profile is NOT already localhost,
   *   - a local Evenfire external-rest-api answers `/health`, and
   *   - the active backend does NOT answer `/health` (i.e. the failure looks
   *     like "pointed at the wrong/dead backend", not a bad password against a
   *     healthy one).
   * Self-contained (reads current runtime state + probes reachability), so it
   * never second-guesses a reachable backend and needs no detail from the
   * thrown login error. Best-effort and time-bounded — a slow network yields
   * `null`, never a slower login.
   */
  async diagnoseLoginBackend(): Promise<LoginBackendHint | null> {
    hydrateDesktopRuntimeConfig()
    const state = getDesktopRuntimeConfigState()
    if (state.isLocalhost) return null

    const localhostOption = state.options.find(option => option.source === 'localhost')
    if (!localhostOption?.externalRestApiBaseUrl) return null

    const activeOption = state.options.find(option => option.id === state.activeOptionId) ?? null
    const activeBaseUrl = activeOption?.externalRestApiBaseUrl || config.externalRestApiBaseUrl
    // Nothing to switch to if we're already pointed at the localhost origin.
    if (activeBaseUrl === localhostOption.externalRestApiBaseUrl) return null

    const [localhostReachable, activeReachable] = await Promise.all([
      this.probeBackendHealthy(localhostOption.externalRestApiBaseUrl),
      this.probeBackendHealthy(activeBaseUrl),
    ])
    if (!localhostReachable || activeReachable) return null

    return {
      targetOptionId: localhostOption.id,
      targetLabel: localhostOption.label,
      activeLabel: activeOption?.label || config.appName || activeBaseUrl,
    }
  }

  /**
   * Onboarding's local-cluster hint: is a local Evenfire answering?
   *
   * Takes **no argument** on purpose. The renderer cannot name a URL for the
   * main process to fetch — it can only ask about the built-in Localhost
   * option, whose address is a constant in config. Best-effort and
   * time-bounded, like every other use of `probeBackendHealthy`; a negative
   * result means "show no hint", never an error.
   */
  async probeLocalhostReachable(): Promise<boolean> {
    hydrateDesktopRuntimeConfig()
    const state = getDesktopRuntimeConfigState()
    const localhostOption = state.options.find(option => option.source === 'localhost')
    if (!localhostOption?.externalRestApiBaseUrl) return false
    return this.probeBackendHealthy(localhostOption.externalRestApiBaseUrl)
  }

  /**
   * Open the deployment documentation for onboarding's self-hosted answer
   *. The URL is a build-time constant, not a renderer argument.
   */
  async openDeploymentDocs(): Promise<{ opened: true }> {
    const { shell } = await import('electron')
    await shell.openExternal(config.deploymentDocsUrl)
    return { opened: true }
  }

  /**
   * Open the hosted Evenfire site for onboarding's hosted answer.
   * Also a build-time constant. No credentials, no tenant name and no nonce
   * cross this boundary — the app only opens a page.
   */
  async openHostedSignup(): Promise<{ opened: true }> {
    const { shell } = await import('electron')
    await shell.openExternal(config.hostedSignupUrl)
    return { opened: true }
  }

  /** True iff `<baseUrl>/health` returns `{ status: 'ok' }` within the probe bound. */
  private async probeBackendHealthy(baseUrl: string): Promise<boolean> {
    if (!baseUrl?.trim()) return false
    try {
      const result = await this.authClient.healthAt(
        baseUrl,
        AbortSignal.timeout(BACKEND_PROBE_TIMEOUT_MS)
      )
      return result?.status === 'ok'
    } catch {
      return false
    }
  }

  private async resolveRuntimeConfigIfNeeded(): Promise<void> {
    const request = await this.withNativeAuthEnvironmentCommit(async () => {
      hydrateDesktopRuntimeConfig()
      if (!isDesktopRuntimeConfigured() || config.rpcProxyBaseUrl?.trim()) return null
      if (
        this.pendingRuntimeConfigDiscovery &&
        this.interactiveLoginAttempts > 0 &&
        !this.sessionToken &&
        !this.me
      ) {
        await this.applyRuntimeConfigDiscovery(this.pendingRuntimeConfigDiscovery)
      }
      if (config.rpcProxyBaseUrl?.trim()) return null
      if (
        this.effectiveRuntimeRpcEndpoint &&
        this.runtimeConfigDiscoveryMatchesCurrentBinding(this.effectiveRuntimeRpcEndpoint)
      ) {
        return null
      }
      return {
        externalRestApiBaseUrl: canonicalizeDesktopRestEndpoint(config.externalRestApiBaseUrl),
        appName: config.appName,
        environmentBinding: this.captureAuthEnvironmentBinding(),
      }
    })
    if (!request) return

    const resolutionKey = JSON.stringify([
      request.environmentBinding.profileId,
      request.externalRestApiBaseUrl,
    ])
    const inFlight = this.runtimeConfigResolutionInFlight.get(resolutionKey)
    if (inFlight) {
      await inFlight.promise
      return
    }

    const resolution = { promise: this.resolveRuntimeConfigRequest(request) }
    this.runtimeConfigResolutionInFlight.set(resolutionKey, resolution)
    try {
      await resolution.promise
    } finally {
      if (this.runtimeConfigResolutionInFlight.get(resolutionKey) === resolution) {
        this.runtimeConfigResolutionInFlight.delete(resolutionKey)
      }
    }
  }

  private async resolveRuntimeConfigRequest(request: {
    externalRestApiBaseUrl: string
    appName: string
    environmentBinding: {
      environmentKey: string
      profileId: string | null
      restBaseUrl: string
    }
  }): Promise<void> {
    const discovered = await this.authClient.getDesktopEnvironment()
    const rpcProxyBaseUrl = validateRpcProxyBaseUrl(discovered.rpcProxyBaseUrl)
    if (
      !sameDesktopRestEndpoint(discovered.externalRestApiBaseUrl, request.externalRestApiBaseUrl)
    ) {
      throw new Error('Desktop environment discovery returned a different REST endpoint')
    }
    await this.withNativeAuthEnvironmentCommit(async () => {
      this.assertAuthEnvironmentBinding(request.environmentBinding)
      await this.applyRuntimeConfigDiscovery({
        profileId: request.environmentBinding.profileId,
        externalRestApiBaseUrl: request.externalRestApiBaseUrl,
        rpcProxyBaseUrl,
        appName: discovered.appName || request.appName,
      })
    })
  }

  /** Caller must hold the native auth/environment commit owner. */
  private async applyRuntimeConfigDiscovery(discovery: RuntimeConfigDiscovery): Promise<void> {
    this.pendingRuntimeConfigDiscovery = discovery
    hydrateDesktopRuntimeConfig()
    if (!this.runtimeConfigDiscoveryMatchesCurrentBinding(discovery)) {
      if (this.pendingRuntimeConfigDiscovery === discovery) {
        this.pendingRuntimeConfigDiscovery = null
      }
      return
    }
    if (!isDesktopRuntimeConfigured() || config.rpcProxyBaseUrl?.trim()) {
      if (this.pendingRuntimeConfigDiscovery === discovery) {
        this.pendingRuntimeConfigDiscovery = null
      }
      this.clearEffectiveRuntimeRpcEndpoint()
      return
    }

    const restoreHasReservedEnvironment =
      this.restoreSavedSessionInFlight !== null && this.restoreSavedSessionReservationStarted
    if (this.sessionToken || this.me) {
      this.setEffectiveRuntimeRpcEndpoint(discovery)
      return
    }
    if (restoreHasReservedEnvironment && this.interactiveLoginAttempts === 0) {
      return
    }

    const previousEnvKey = getActiveEnvKey()
    await saveDesktopRuntimeConfig({
      // Discovery only enriches the selected profile. Commit it while signed
      // out so the next auth boundary owns token and chat migration.
      externalRestApiBaseUrl: discovery.externalRestApiBaseUrl,
      rpcProxyBaseUrl: discovery.rpcProxyBaseUrl,
      appName: discovery.appName,
    })
    if (getActiveEnvKey() !== previousEnvKey) this.rpcTokenManager.clear()
    if (this.pendingRuntimeConfigDiscovery === discovery) {
      this.pendingRuntimeConfigDiscovery = null
    }
    this.clearEffectiveRuntimeRpcEndpoint()
  }

  /** Caller must hold the native auth/environment commit owner. */
  private async commitPendingRuntimeConfigDiscoveryIfSafe(): Promise<void> {
    const pending = this.pendingRuntimeConfigDiscovery
    if (pending) await this.applyRuntimeConfigDiscovery(pending)
  }

  async getDesktopReleaseStatus(): Promise<DesktopReleaseStatus> {
    const { app } = await import('electron')
    const currentVersion = resolveDesktopAppVersion(app)
    const policy = await this.sendWithSession(token =>
      this.authClient.getDesktopReleasePolicy(token)
    )
    const updateRequired = compareSemverLike(currentVersion, policy.minimumDesktopVersion) < 0
    return {
      checked: true,
      currentVersion,
      latestVersion: policy.desktopVersion,
      minimumVersion: policy.minimumDesktopVersion,
      updateRequired,
      releaseUrl: policy.releaseUrl,
      releaseId: policy.releaseId,
      releaseTag: policy.releaseTag,
      externalRestApiVersion: policy.externalRestApiVersion,
      rpcProxyVersion: policy.rpcProxyVersion,
    }
  }

  async getDesktopAppInfo(): Promise<DesktopAppInfo> {
    const { app } = await import('electron')
    return {
      appName: config.appName || 'Evenfire',
      version: resolveDesktopAppVersion(app),
      isPackaged: Boolean(app.isPackaged),
    }
  }

  async openDesktopRelease(releaseUrl: string): Promise<{ opened: true }> {
    const target = String(releaseUrl || '').trim()
    if (!/^https?:\/\//i.test(target)) throw new Error('releaseUrl must be http(s)')
    const { shell } = await import('electron')
    await shell.openExternal(target)
    return { opened: true }
  }

  /**
   * Ends the session here and on the server. Whatever fails on the way, the app ends signed out:
   * a user who asked to leave must not stay in because of the keychain, an upload or the network.
   */
  async logout(reason: SessionExitReason = 'logout'): Promise<LogoutResult> {
    // Before its turn, which a renewal ahead in the queue may delay for seconds.
    const exit = this.beginSessionExit()
    return this.withNativeAuthEnvironmentCommit(async () => {
      this.sessionGeneration += 1
      const token = this.sessionToken
      const environment = this.sessionEnvironment
      const left = this.leavingSession()
      const envKeys = AppService.dedupe([...left.envKeys, ...this.activeEnvKeys()])
      const releaseWake = this.beginWakeAuthTransition()
      let savedTokenLeft = true
      try {
        // Both begin in this very step: no part of an upload leaves after the logout, and a quit
        // from here on finds the removal under way. Only on macOS does it wait for it: elsewhere the
        // removal may be cut half way, and the next start may sign the user in again.
        const uploadsStopped = this.suspendDesktopGfsUploadsForAuthBoundary().catch(error => {
          console.warn('[AppService] Failed to suspend GFS uploads at a logout:', error)
        })
        savedTokenLeft = await this.forgetSavedSession()
        // Only now that the disk is empty: if the app ends here, no start brings the session back.
        // The token goes as it is. It cannot be renewed meanwhile, because a renewal needs the queue.
        if (token !== null && environment) await this.revokeOnServer(token, environment.restBaseUrl)
        // Without a limit and with the queue held: ending later, it would take the uploads of the
        // next session off the registry.
        await uploadsStopped
        this.clearAuthenticatedSessionState({ keepUnclaimedLinks: true })
        await this.commitPendingRuntimeConfigDiscoveryIfSafe().catch(() => undefined)
        return { sessionGeneration: this.sessionGeneration, savedTokenLeft }
      } finally {
        releaseWake()
        this.finishSessionExit(exit, { ...left, envKeys }, { reason, savedTokenLeft })
      }
    }).finally(() => exit.calledOff()) // Only if it failed before it could end the session.
  }

  /** Removes the saved token of the active environment. Answers whether it may still be there. */
  private async forgetSavedSession(): Promise<boolean> {
    try {
      const { tokenLeft } = await this.tokenStore.clearSessionToken(getActiveEnvKey(), {
        legacyEnvKeys: getActiveLegacyEnvKeys(),
      })
      return tokenLeft
    } catch (error) {
      console.warn('[AppService] Failed to remove the saved session at a logout:', error)
      return true
    }
  }

  /** Resolve a gfs:// URI to its current resource via the API (no local mirror). */
  async resolveGfsUri(uri: string) {
    return this.sendWithSession(token => this.gfsClient.resolveUri(uri, token))
  }

  /** Preserve the legacy resolve result while independently projecting trusted editor evidence. */
  async resolveGfsUriWithEditorEvidence(
    uri: string,
    workspace: EditorWorkspaceFence,
    isDocumentCurrent: () => boolean
  ): Promise<{
    legacy: { kind: 'resolved'; resource: ResolvedGfsResource } | { kind: 'error'; message: string }
    editorEvidence: 'session_expired' | null
  }> {
    const receipt = this.captureEditorReceipt(workspace, isDocumentCurrent, true)
    // The legacy request starts immediately; but not as editor authority inside a team hop.
    const committedAtStart = Boolean(
      receipt && this.gfsOwnedTeamTransitionDepth === 0 && this.editorReceiptMatches(receipt)
    )
    let routeValid = false
    if (receipt) {
      try {
        editorRouteUrl(
          receipt.workspace.editorService.restRouteBase,
          `/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`
        )
        routeValid = true
      } catch {
        // An invalid route only withholds editor evidence; the legacy request remains unchanged.
      }
    }
    let originalRoute = false
    try {
      const resource = await this.sendWithSession(token =>
        this.gfsClient.resolveUri(uri, token, undefined, value => {
          originalRoute = value
        })
      )
      return { legacy: { kind: 'resolved', resource }, editorEvidence: null }
    } catch (error) {
      const original =
        error instanceof Error && error.cause instanceof ApiError ? error.cause : error
      const editorEvidence =
        receipt &&
        committedAtStart &&
        routeValid &&
        originalRoute &&
        this.gfsOwnedTeamTransitionDepth === 0 &&
        this.editorReceiptMatches(receipt) &&
        classifyEditorReadFailure(original, 'resolve') === 'session_expired'
          ? 'session_expired'
          : null
      return {
        legacy: { kind: 'error', message: error instanceof Error ? error.message : String(error) },
        editorEvidence,
      }
    }
  }

  /**
   * Resolve for a user click that will route the UI. Unlike `resolveGfsUri`
   * this never throws: the caller needs to tell "the session this click
   * belonged to is gone" (drop silently) from "nothing to open" (tell the user).
   *
   * Authority is `(gfsAuthEpoch, me.id)`, not the token: a renewal replaces the
   * token of the same session, so comparing tokens would drop legitimate clicks.
   */
  async resolveGfsUriForNavigation(uri: string): Promise<GfsNavigationResolution> {
    const userId = this.me?.id
    const epoch = this.gfsAuthEpoch
    if (!this.sessionToken || !userId || this.gfsDispatchBlocked) return { status: 'superseded' }
    const stillCurrent = () =>
      Boolean(this.sessionToken) && this.me?.id === userId && this.gfsAuthEpoch === epoch
    let resource: ResolvedGfsResource
    try {
      resource = await this.sendWithSession(token => this.gfsClient.resolveUri(uri, token))
    } catch (error) {
      if (!stillCurrent()) return { status: 'superseded' }
      // It says nothing about the location, which may open in a moment.
      if (error instanceof SessionUnconfirmedError) return { status: 'session_unconfirmed' }
      // The renderer shows one generic message for every other failure. Only
      // the error class is logged: GfsUriError messages embed the URI the
      // renderer sent, and a CR/LF in it would forge log lines.
      console.warn(
        '[AppService] GFS navigation resolve failed:',
        error instanceof Error ? error.name : typeof error
      )
      return { status: 'unavailable' }
    }
    if (!stillCurrent()) return { status: 'superseded' }
    return { status: 'resolved', resource }
  }

  /**
   * Resolve then download a gfs:// resource's bytes through the brokered proxy.
   * `maxBytes` bounds the download for the preview path (rejected before an
   * oversized payload materializes); omitting it (save-to-disk, plugin SDK)
   * reads the full body.
   */
  async downloadGfsUri(uri: string, maxBytes?: number, signal?: AbortSignal) {
    return this.gfsClient.download(
      uri,
      this.sessionSender(),
      maxBytes !== undefined || signal !== undefined ? { maxBytes, signal } : undefined
    )
  }

  /**
   * Resolve then STREAM a gfs:// resource's bytes into `onChunk` (R1-H2).
   *
   * The folder-zip walk uses this instead of `downloadGfsUri`: the payload is
   * written straight into the ZIP temp file chunk by chunk, so neither the
   * main process nor the renderer ever holds a whole file in memory. The
   * ceiling is enforced producer-side, mid-stream.
   */
  async downloadGfsUriInto(
    uri: string,
    maxBytes: number,
    signal: AbortSignal | undefined,
    onChunk: (chunk: Uint8Array) => Promise<void>
  ) {
    return this.gfsClient.downloadInto(
      uri,
      this.sessionSender(),
      signal ? { maxBytes, signal } : { maxBytes },
      onChunk
    )
  }

  /** List a gfs directory's children (deny-by-default: only what the user is granted). */
  async listGfsChildren(resourceId: string, drive?: string, cursor?: string, signal?: AbortSignal) {
    return this.sendWithSession(
      token =>
        this.gfsClient.listChildren(resourceId, token, {
          drive,
          cursor,
          signal,
        }),
      this.sessionOwner(),
      { signal }
    )
  }

  /** List explicit gfs resources the current user can read through grants or shares. */
  async listAccessibleGfsResources(drive?: string, cursor?: string) {
    return this.sendWithSession(token => this.gfsClient.listAccessible(token, { drive, cursor }))
  }

  /**
   * Compute the delegation affordances the renderer should SHOW on a resource.
   * The held bits come from the server (the authority); `delegationAffordances`
   * (the existing pure lib) maps them to {canDelegate, grantableBits,
   * canCreateShare}. Enforcement is always server-side — this only hides controls.
   */
  async gfsAffordances(resourceId: string, drive?: string): Promise<DelegationAffordances> {
    const { held, isOperator } = await this.sendWithSession(token =>
      this.gfsClient.affordances(resourceId, token, drive)
    )
    return delegationAffordances(new Set(held), isOperator)
  }

  /**
   * Delegate a grant to one or more subjects (each subjectKey → structured
   * subject) in a single atomic bulk PUT. No-escalation is server-side.
   * `inherit` is renderer-driven; omitting it defaults the wire body to
   * `true` so a folder grant always covers the folder's contents (the
   * historical `false` default is what produced unreadable children).
   */
  async grantGfs(
    resourceId: string,
    subjectKeys: string[],
    bits: string[],
    drive?: string,
    inherit?: boolean
  ) {
    // One atomic bulk PUT for every selected subject (server caps at 100). Each
    // key is parsed to its structured subject up front, so a single malformed
    // key fails the whole call before any round-trip — never a partial write.
    await this.sendWithSession(token =>
      this.gfsClient.grant(
        {
          resourceId,
          drive,
          subjects: subjectKeys.map(parseSubjectKey),
          permissions: bits,
          inherit,
        },
        token
      )
    )
  }

  /**
   * List a resource's ACL rows for the Manage modal. The row `id` is the revoke
   * handle (the grant PUT response carries no ids). View-ACL = manage-ACL is
   * enforced server-side; a caller without manage_acl gets the API's 403.
   */
  async listGfsGrants(resourceId: string, drive?: string) {
    return this.sendWithSession(token => this.gfsClient.listGrants({ resourceId, drive }, token))
  }

  /** Revoke an ACL row by id (id learned from listGfsGrants). */
  async revokeGfsGrant(grantId: string) {
    await this.sendWithSession(token => this.gfsClient.revokeGrant(grantId, token))
  }

  /** List direct URI shares on a resource for the combined access-management view. */
  async listGfsShares(resourceId: string, drive?: string) {
    return this.sendWithSession(token => this.gfsClient.listShares({ resourceId, drive }, token))
  }

  /** Revoke a direct URI share by its server-issued row id. */
  async revokeGfsShare(shareId: string) {
    await this.sendWithSession(token => this.gfsClient.revokeShare(shareId, token))
  }

  /**
   * The caller's own agents with their canonical GFS host subjects — the grant
   * targets for per-agent delegation. Served fresh from external-rest-api
   * GET /me/agents on every call, NOT from the cached name-based AccessCatalog
   * (which has no gfsSubject and would go stale across reconciliations).
   */
  async listMyAgents(): Promise<AgentWithMcpServers[]> {
    const result = await this.sendWithSession(token => this.authClient.getMyAgents(token))
    return Array.isArray(result.agents) ? result.agents : []
  }

  /**
   * One page of the cross-agent session catalog, read with the session token so
   * listing never wakes a Host. Items the contract rejects (an agent that is not
   * a valid Host reference included) are dropped from the page, not the page.
   */
  async listCatalogSessions(query: CatalogSessionsQuery): Promise<CatalogSessionsPage> {
    // The page holds the user's sessions with the agents of every team, and a
    // cursor goes on in any of them, so no team is named: naming one would turn
    // the read into a team hop. It still takes its turn behind the hops already
    // queued, like every other read of a team.
    const raw = await this.runWithTeamContext(null, token =>
      this.authClient.listMySessions(token, query)
    )
    const parsed = parseSessionCatalogPage(raw)
    if (!parsed.ok) throw new Error(`Invalid session catalog page (${parsed.reason})`)
    return parsed.nextCursor === undefined
      ? { items: parsed.items }
      : { items: parsed.items, nextCursor: parsed.nextCursor }
  }

  /**
   * Hides one batch of deleted chats in the session catalog. The POST runs with
   * the current session token, so the batch is refused without a request unless
   * it was built for the bound env + user: otherwise a batch queued before a
   * logout would write the previous user's keys into the next user's catalog.
   * Items the contract rejects are returned as `invalid_item` without being sent.
   */
  async hideCatalogSessions(
    scope: ChatAuthorityScope,
    items: readonly unknown[]
  ): Promise<CatalogHideResult> {
    const prepared = prepareHideBatch(items)
    let current: ChatAuthorityScope
    try {
      current = this.getChatDeletionFenceAuthority().authorityScope
    } catch {
      return { status: 'scope_changed' }
    }
    if (!sameChatDeletionIdentity(scope, current)) return { status: 'scope_changed' }
    if (prepared.sent.length === 0) return { status: 'ok', hidden: 0, rejected: prepared.rejected }

    const raw = await this.sendWithSession(token =>
      this.authClient.hideMySessions(token, prepared.sent)
    )
    return mapHideBatchResponse(raw, prepared)
  }

  /**
   * Create a read share for a subject. A "share" grants read access (the minimal
   * shared capability); the no-escalation engine still requires the caller hold
   * read + share. includeDescendants so a folder share covers its subtree.
   */
  async createGfsShare(resourceId: string, subjectKeys: string[], drive?: string) {
    await this.sendWithSession(token =>
      this.gfsClient.createShare(
        {
          resourceId,
          drive,
          subjects: subjectKeys.map(parseSubjectKey),
          permissions: ['read'],
          includeDescendants: true,
        },
        token
      )
    )
  }

  async createGfsFolder(parentResourceId: string, name: string, drive?: string) {
    return this.sendWithSession(token =>
      this.gfsClient.createResource({ parentResourceId, drive, name, kind: 'directory' }, token)
    )
  }

  async createGfsFile(parentResourceId: string, name: string, encodedData: string, drive?: string) {
    return this.sendWithSession(
      token =>
        this.gfsClient.createResource(
          { parentResourceId, drive, name, kind: 'file', encodedData },
          token
        ),
      this.sessionOwner(),
      { bodyBytes: encodedBodyBytes(encodedData) }
    )
  }

  private async desktopGfsUploadStatePath(): Promise<string> {
    const { app } = await import('electron')
    return path.join(app.getPath('userData'), DESKTOP_GFS_UPLOAD_STATE_FILE)
  }

  private enqueueDesktopGfsUploadState<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.gfsUploadStateQueue.then(operation, operation)
    this.gfsUploadStateQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private async loadDesktopGfsUploadState(): Promise<{
    state: DesktopGfsUploadStateFile
    migrated: boolean
  }> {
    try {
      const raw = await fs.promises.readFile(await this.desktopGfsUploadStatePath(), 'utf8')
      const parsed = JSON.parse(raw) as unknown
      return migrateDesktopGfsUploadState(parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {
          state: { version: DESKTOP_GFS_UPLOAD_STATE_VERSION, records: [], quarantined: [] },
          migrated: false,
        }
      }
      console.warn('[AppService] Could not read GFS upload state:', error)
      return {
        state: { version: DESKTOP_GFS_UPLOAD_STATE_VERSION, records: [], quarantined: [] },
        migrated: false,
      }
    }
  }

  private async writeDesktopGfsUploadState(state: DesktopGfsUploadStateFile): Promise<void> {
    const filePath = await this.desktopGfsUploadStatePath()
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`
    const records = state.records
      .filter(isPersistedDesktopGfsUpload)
      .map(canonicalPersistedDesktopGfsUpload)
      .slice(-100)
    const quarantined = state.quarantined
      .map(canonicalQuarantinedDesktopGfsUpload)
      .filter((record): record is QuarantinedDesktopGfsUpload => record !== null)
      .slice(-100)
    await fs.promises.writeFile(
      temporaryPath,
      JSON.stringify({
        version: DESKTOP_GFS_UPLOAD_STATE_VERSION,
        records,
        quarantined,
      }),
      { mode: 0o600 }
    )
    await fs.promises.rename(temporaryPath, filePath)
  }

  private hasLiveDesktopGfsUpload(record: PersistedDesktopGfsUpload): boolean {
    const active = this.gfsUploadJobs.get(record.uploadId)
    if (active && sameDesktopGfsUploadScope(active.scope, record.scope)) return true
    return [...this.gfsPendingUploadJobs].some(entry => {
      const pendingSession = entry.job.snapshot().session
      return (
        pendingSession?.uploadId === record.uploadId &&
        sameDesktopGfsUploadScope(entry.scope, record.scope)
      )
    })
  }

  private async readDesktopGfsUploadState(): Promise<DesktopGfsUploadStateFile> {
    return this.enqueueDesktopGfsUploadState(async () => {
      const loaded = await this.loadDesktopGfsUploadState()
      let suspendedOrphanedActive = false
      const updatedAt = new Date().toISOString()
      const state = {
        ...loaded.state,
        records: loaded.state.records.map(record => {
          if (record.status !== 'active' || this.hasLiveDesktopGfsUpload(record)) return record
          suspendedOrphanedActive = true
          return { ...record, status: 'suspended_auth' as const, updatedAt }
        }),
      }
      if (loaded.migrated || suspendedOrphanedActive) {
        await this.writeDesktopGfsUploadState(state)
      }
      return state
    })
  }

  private async updateDesktopGfsUploadState(
    update: (state: DesktopGfsUploadStateFile) => DesktopGfsUploadStateFile
  ): Promise<void> {
    await this.enqueueDesktopGfsUploadState(async () => {
      const loaded = await this.loadDesktopGfsUploadState()
      await this.writeDesktopGfsUploadState(update(loaded.state))
    })
  }

  private async migrateLegacyDesktopGfsUploadScopes(
    identity: DesktopGfsUploadIdentity,
    legacyEnvKeys: readonly string[]
  ): Promise<void> {
    const sourceEnvKeys = new Set(
      legacyEnvKeys
        .map(key => String(key || '').trim())
        .filter(key => key && key !== identity.environmentKey)
    )
    if (!sourceEnvKeys.size) return

    await this.enqueueDesktopGfsUploadState(async () => {
      const loaded = await this.loadDesktopGfsUploadState()
      const updatedAt = new Date().toISOString()
      let changed = false
      const records = loaded.state.records.map(record => {
        if (
          !sourceEnvKeys.has(record.scope.environmentKey) ||
          record.scope.ownerId !== identity.ownerId ||
          record.scope.teamId !== identity.teamId ||
          record.scope.baseUrl !== identity.baseUrl ||
          this.hasLiveDesktopGfsUpload(record)
        ) {
          return record
        }
        changed = true
        return {
          ...record,
          scope: {
            ...record.scope,
            environmentKey: identity.environmentKey,
            authEpoch: this.gfsAuthEpoch,
          },
          status: record.status === 'active' ? ('suspended_auth' as const) : record.status,
          updatedAt,
        }
      })
      if (changed || loaded.migrated) {
        await this.writeDesktopGfsUploadState({ ...loaded.state, records })
      }
    })
  }

  private async persistDesktopGfsUpload(record: PersistedDesktopGfsUpload): Promise<void> {
    if (!isPersistedDesktopGfsUpload(record)) {
      throw new Error('Refusing to persist an invalid GFS upload record')
    }
    const canonicalRecord = canonicalPersistedDesktopGfsUpload(record)
    await this.updateDesktopGfsUploadState(state => ({
      ...state,
      records: [
        ...state.records.filter(item => item.uploadId !== canonicalRecord.uploadId),
        canonicalRecord,
      ].slice(-100),
    }))
  }

  private async clearDesktopGfsUpload(uploadId: string): Promise<void> {
    await this.updateDesktopGfsUploadState(state => ({
      ...state,
      records: state.records.filter(item => item.uploadId !== uploadId),
    }))
  }

  private async runScopedLegacyGfsUpload<T>(
    scope: DesktopGfsUploadScope,
    operation: (send: SessionSend, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController()
    const pending = { controller, promise: Promise.resolve() as Promise<unknown> }
    this.gfsPendingLegacyUploads.add(pending)
    const { signal } = controller
    const promise = (async () => {
      this.assertCurrentDesktopGfsUploadScope(scope)
      const sendInSession = this.sessionSender()
      const send: SessionSend = (request, options) =>
        sendInSession(
          token => {
            // The send may have waited, and the scope may have ended meanwhile.
            this.assertCurrentDesktopGfsUploadScope(scope)
            return request(token)
          },
          { ...options, signal }
        )
      const result = await operation(send, signal)
      this.assertCurrentDesktopGfsUploadScope(scope)
      return result
    })()
    pending.promise = promise
    try {
      return await promise
    } finally {
      this.gfsPendingLegacyUploads.delete(pending)
    }
  }

  private async startDesktopGfsUpload(
    input: Omit<
      DesktopUploadInput,
      'transport' | 'send' | 'baseUrl' | 'onPersist' | 'onClearPersisted' | 'assertAuthEpoch'
    > & { resumeUploadId?: string }
  ): Promise<DesktopUploadSession> {
    const scope = this.currentDesktopGfsUploadScope(input.drive)
    const send = this.sessionSender()
    let scopedInput = { ...input, drive: scope.drive }
    if (input.resumeUploadId) {
      const state = await this.readDesktopGfsUploadState()
      const record = state.records.find(item => item.uploadId === input.resumeUploadId)
      if (!record || !sameDesktopGfsUploadScope(record.scope, scope, { includeAuthEpoch: false })) {
        throw new Error('GFS upload session is not available in the active security scope')
      }
      if (
        record.filePath !== input.filePath ||
        record.name !== input.name ||
        record.target.operation !== input.operation ||
        record.target.parentRid !== input.parentRid ||
        record.target.resourceRid !== input.resourceRid ||
        record.target.ifMatch !== input.ifMatch ||
        record.session.drive !== scope.drive
      ) {
        throw new Error('GFS upload resume metadata does not match the persisted scoped record')
      }
      scopedInput = {
        ...scopedInput,
        filePath: record.filePath,
        name: record.name,
        operation: record.target.operation,
        parentRid: record.target.parentRid,
        resourceRid: record.target.resourceRid,
        ifMatch: record.target.ifMatch,
      }
    }
    const job = new DesktopGfsUploadJob({
      ...scopedInput,
      baseUrl: scope.baseUrl,
      send,
      transport: gfsUploadTransport,
      assertAuthEpoch: () => this.assertCurrentDesktopGfsUploadScope(scope),
      onPersist: record =>
        this.persistDesktopGfsUpload({
          ...record,
          version: DESKTOP_GFS_UPLOAD_STATE_VERSION,
          scope,
          status: record.session.state === 'paused' ? 'paused' : 'active',
          updatedAt: new Date().toISOString(),
        }),
      onClearPersisted: uploadId => this.clearDesktopGfsUpload(uploadId),
    })
    const promise = job.start()
    // Capability/auth failures can reject before a resumable session exists.
    // Observe that early rejection immediately; once a session exists, the
    // lifecycle observer below records the durable failed state as usual.
    void promise.catch(() => undefined)
    const pending = { job, promise, scope }
    this.gfsPendingUploadJobs.add(pending)
    let session: DesktopUploadSession
    try {
      session = await job.waitForSession()
    } finally {
      this.gfsPendingUploadJobs.delete(pending)
    }
    this.assertCurrentDesktopGfsUploadScope(scope)
    if (session.drive !== scope.drive)
      throw new Error('upload_drive_mismatch: session does not match the active drive')
    this.gfsUploadJobs.set(session.uploadId, { job, promise, scope })
    void promise
      .then(
        () => undefined,
        async error => {
          const message = String(error instanceof Error ? error.message : error)
          if (!message.startsWith('stale_auth_epoch:')) {
            await this.updateDesktopGfsUploadState(state => ({
              ...state,
              records: state.records.map(record =>
                record.uploadId === session.uploadId &&
                sameDesktopGfsUploadScope(record.scope, scope)
                  ? { ...record, status: 'failed' as const, updatedAt: new Date().toISOString() }
                  : record
              ),
            }))
            console.warn('[AppService] GFS upload job failed:', error)
          }
          if (this.gfsUploadJobs.get(session.uploadId)?.job === job) {
            this.gfsUploadJobs.delete(session.uploadId)
          }
        }
      )
      .catch(error => console.warn('[AppService] Could not persist GFS upload failure:', error))
    return session
  }

  async startGfsFileUpload(
    parentResourceId: string,
    name: string,
    filePath: string,
    drive?: string,
    resumeUploadId?: string
  ): Promise<DesktopUploadSession> {
    const canonicalDrive = normalizeDesktopUploadDrive(drive)
    const scope = this.currentDesktopGfsUploadScope(canonicalDrive)
    try {
      return await this.startDesktopGfsUpload({
        filePath,
        name,
        drive: canonicalDrive,
        operation: 'create',
        parentRid: parentResourceId,
        resumeUploadId,
      })
    } catch (error) {
      // A legacy fallback is valid only for a fresh upload. An explicit resume
      // must remain a v2 operation so a missing capability cannot silently turn
      // a persisted session into a second non-resumable resource.
      if (
        !(error instanceof DesktopUploadCapabilityError) ||
        !error.allowLegacyFallback ||
        resumeUploadId
      )
        throw error
      const resource = await this.runScopedLegacyGfsUpload(scope, async (send, signal) => {
        const encodedData = await legacyEncodedFile(filePath)
        this.assertCurrentDesktopGfsUploadScope(scope)
        return send(
          token =>
            this.gfsClient.createResource(
              { parentResourceId, drive: canonicalDrive, name, kind: 'file', encodedData },
              token,
              signal
            ),
          { bodyBytes: encodedBodyBytes(encodedData) }
        )
      })
      return legacyReceipt(resource, 'create')
    }
  }

  async startGfsFileReplace(
    resourceId: string,
    filePath: string,
    drive?: string,
    ifMatch?: number,
    resumeUploadId?: string
  ): Promise<DesktopUploadSession> {
    const canonicalDrive = normalizeDesktopUploadDrive(drive)
    const scope = this.currentDesktopGfsUploadScope(canonicalDrive)
    try {
      return await this.startDesktopGfsUpload({
        filePath,
        name: resourceId,
        drive: canonicalDrive,
        operation: 'replace',
        resourceRid: resourceId,
        ifMatch,
        resumeUploadId,
      })
    } catch (error) {
      if (
        !(error instanceof DesktopUploadCapabilityError) ||
        !error.allowLegacyFallback ||
        resumeUploadId
      )
        throw error
      const resource = await this.runScopedLegacyGfsUpload(scope, async (send, signal) => {
        const encodedData = await legacyEncodedFile(filePath)
        this.assertCurrentDesktopGfsUploadScope(scope)
        return send(
          token =>
            this.gfsClient.replaceFile(
              { resourceId, drive: canonicalDrive, ifMatch, encodedData },
              token,
              signal
            ),
          { bodyBytes: encodedBodyBytes(encodedData) }
        )
      })
      return legacyReceipt(resource, 'replace')
    }
  }

  async getGfsUploadSnapshot(uploadId: string, drive?: string) {
    const entry = this.gfsUploadJobs.get(uploadId)
    // Snapshot is read-only and an existing job already owns its captured
    // scope. It must remain observable during a finite internal team hop;
    // only a brand-new user-facing dispatch is fenced by that hop.
    const scope = this.currentDesktopGfsUploadScope(drive, { allowTransientTeamHop: true })
    if (entry && sameDesktopGfsUploadScope(entry.scope, scope)) return entry.job.snapshot()
    const state = await this.readDesktopGfsUploadState()
    const record = state.records.find(
      item =>
        item.uploadId === uploadId &&
        sameDesktopGfsUploadScope(item.scope, scope, { includeAuthEpoch: false })
    )
    if (!record) return null
    return {
      // `active` is the persistence marker for a process-owned upload. The
      // renderer contract describes the same resumable state as `uploading`;
      // never leak the storage-only marker across the IPC boundary after a
      // restart.
      state: record.status === 'active' ? 'uploading' : record.status,
      session: record.session,
      uploadedBytes: record.session.committedBytes,
      totalBytes: record.fileSize,
    }
  }

  async pauseGfsUpload(uploadId: string, drive?: string): Promise<DesktopUploadSession> {
    const entry = this.gfsUploadJobs.get(uploadId)
    const scope = this.currentDesktopGfsUploadScope(drive, {
      allowTransientTeamHop: Boolean(entry),
    })
    if (!entry || !sameDesktopGfsUploadScope(entry.scope, scope))
      throw new Error('GFS upload is not active in the current security scope')
    const session = await entry.job.pause()
    await this.updateDesktopGfsUploadState(state => ({
      ...state,
      records: state.records.map(record =>
        record.uploadId === uploadId && sameDesktopGfsUploadScope(record.scope, scope)
          ? { ...record, session, status: 'paused' as const, updatedAt: new Date().toISOString() }
          : record
      ),
    }))
    return session
  }

  async resumeGfsUpload(uploadId: string, drive?: string): Promise<DesktopUploadSession> {
    const entry = this.gfsUploadJobs.get(uploadId)
    const scope = this.currentDesktopGfsUploadScope(drive, {
      allowTransientTeamHop: Boolean(entry),
    })
    if (entry) {
      if (!sameDesktopGfsUploadScope(entry.scope, scope))
        throw new Error('GFS upload is not active in the current security scope')
      return entry.job.resume()
    }
    const state = await this.readDesktopGfsUploadState()
    const record = state.records.find(
      item =>
        item.uploadId === uploadId &&
        sameDesktopGfsUploadScope(item.scope, scope, { includeAuthEpoch: false })
    )
    if (!record) throw new Error('GFS upload session is not available in the active security scope')
    if (!['suspended_auth', 'paused', 'failed'].includes(record.status)) {
      throw new Error(`GFS upload cannot be explicitly resumed from ${record.status}`)
    }
    return this.startDesktopGfsUpload({
      filePath: record.filePath,
      name: record.name,
      drive: record.scope.drive,
      operation: record.target.operation,
      parentRid: record.target.parentRid,
      resourceRid: record.target.resourceRid,
      ifMatch: record.target.ifMatch,
      resumeUploadId: record.uploadId,
    })
  }

  async cancelGfsUpload(uploadId: string, drive?: string): Promise<void> {
    const entry = this.gfsUploadJobs.get(uploadId)
    const scope = this.currentDesktopGfsUploadScope(drive, {
      allowTransientTeamHop: Boolean(entry),
    })
    if (entry) {
      if (!sameDesktopGfsUploadScope(entry.scope, scope))
        throw new Error('GFS upload is not active in the current security scope')
      await entry.job.cancel()
      this.gfsUploadJobs.delete(uploadId)
      return
    }
    const state = await this.readDesktopGfsUploadState()
    const record = state.records.find(
      item =>
        item.uploadId === uploadId &&
        sameDesktopGfsUploadScope(item.scope, scope, { includeAuthEpoch: false })
    )
    if (!record) throw new Error('GFS upload session is not available in the active security scope')
    const url = new URL(
      `/api/v1/me/gfs/uploads/${encodeURIComponent(uploadId)}`,
      `${scope.baseUrl}/`
    )
    url.searchParams.set('drive', scope.drive)
    // The state file was read since the scope was: `url` may no longer be the session's server.
    this.assertCurrentDesktopGfsUploadScope(scope)
    await this.sendWithSession(token => {
      // Again, because the send may have waited too.
      this.assertCurrentDesktopGfsUploadScope(scope)
      return gfsUploadTransport.requestJson('DELETE', url.toString(), {
        token,
        timeoutMs: 10 * 60 * 1000,
      })
    })
    this.assertCurrentDesktopGfsUploadScope(scope)
    await this.clearDesktopGfsUpload(uploadId)
  }

  async listGfsUploadSessions(drive?: string): Promise<DesktopGfsUploadSummary[]> {
    // Listing persisted state is read-only and must remain available while a
    // finite internal team hop temporarily borrows another team.
    const scope = this.currentDesktopGfsUploadScope(drive, { allowTransientTeamHop: true })
    const state = await this.readDesktopGfsUploadState()
    return state.records
      .filter(record => sameDesktopGfsUploadScope(record.scope, scope, { includeAuthEpoch: false }))
      .map(record => ({
        uploadId: record.uploadId,
        fileName: record.fileName,
        fileSize: record.fileSize,
        target: record.target,
        name: record.name,
        drive: record.scope.drive,
        status: record.status,
      }))
  }

  async createGfsFileFromPath(
    parentResourceId: string,
    name: string,
    filePath: string,
    drive?: string
  ): Promise<DesktopUploadSession> {
    const canonicalDrive = normalizeDesktopUploadDrive(drive)
    const scope = this.currentDesktopGfsUploadScope(canonicalDrive)
    try {
      const session = await this.startDesktopGfsUpload({
        filePath,
        name,
        drive: canonicalDrive,
        operation: 'create',
        parentRid: parentResourceId,
      })
      this.assertCurrentDesktopGfsUploadScope(scope)
      const entry = this.gfsUploadJobs.get(session.uploadId)
      if (!entry || !sameDesktopGfsUploadScope(entry.scope, scope)) {
        throw new Error('stale_auth_epoch: GFS upload left the active security scope')
      }
      return await entry.promise
    } catch (error) {
      if (!(error instanceof DesktopUploadCapabilityError) || !error.allowLegacyFallback)
        throw error
      const resource = await this.runScopedLegacyGfsUpload(scope, async (send, signal) => {
        const encodedData = await legacyEncodedFile(filePath)
        this.assertCurrentDesktopGfsUploadScope(scope)
        return send(
          token =>
            this.gfsClient.createResource(
              { parentResourceId, drive: canonicalDrive, name, kind: 'file', encodedData },
              token,
              signal
            ),
          { bodyBytes: encodedBodyBytes(encodedData) }
        )
      })
      return legacyReceipt(resource, 'create')
    }
  }

  async replaceGfsFile(resourceId: string, encodedData: string, drive?: string, ifMatch?: number) {
    return this.sendWithSession(
      token => this.gfsClient.replaceFile({ resourceId, drive, encodedData, ifMatch }, token),
      this.sessionOwner(),
      { bodyBytes: encodedBodyBytes(encodedData) }
    )
  }

  async replaceGfsFileFromPath(
    resourceId: string,
    filePath: string,
    drive?: string,
    ifMatch?: number
  ): Promise<DesktopUploadSession> {
    const canonicalDrive = normalizeDesktopUploadDrive(drive)
    const scope = this.currentDesktopGfsUploadScope(canonicalDrive)
    try {
      const session = await this.startDesktopGfsUpload({
        filePath,
        name: resourceId,
        drive: canonicalDrive,
        operation: 'replace',
        resourceRid: resourceId,
        ifMatch,
      })
      this.assertCurrentDesktopGfsUploadScope(scope)
      const entry = this.gfsUploadJobs.get(session.uploadId)
      if (!entry || !sameDesktopGfsUploadScope(entry.scope, scope)) {
        throw new Error('stale_auth_epoch: GFS upload left the active security scope')
      }
      return await entry.promise
    } catch (error) {
      if (!(error instanceof DesktopUploadCapabilityError) || !error.allowLegacyFallback)
        throw error
      const resource = await this.runScopedLegacyGfsUpload(scope, async (send, signal) => {
        const encodedData = await legacyEncodedFile(filePath)
        this.assertCurrentDesktopGfsUploadScope(scope)
        return send(
          token =>
            this.gfsClient.replaceFile(
              { resourceId, drive: canonicalDrive, ifMatch, encodedData },
              token,
              signal
            ),
          { bodyBytes: encodedBodyBytes(encodedData) }
        )
      })
      return legacyReceipt(resource, 'replace')
    }
  }

  async renameGfsResource(resourceId: string, newName: string, drive?: string, ifMatch?: number) {
    return this.sendWithSession(token =>
      this.gfsClient.renameResource({ resourceId, drive, newName, ifMatch }, token)
    )
  }

  /**
   * Move a resource into a destination folder (PATCH newParentId). Move
   * authority is parent-relative (write+delete on the old parent, write on the
   * destination) and is enforced server-side; ifMatch pins the resource version.
   * An optional newName performs a combined rename+move in the same PATCH.
   */
  async moveGfsResource(
    resourceId: string,
    destinationId: string,
    expectedSessionGeneration: number,
    drive?: string,
    ifMatch?: number,
    newName?: string
  ) {
    if (!Number.isSafeInteger(expectedSessionGeneration) || expectedSessionGeneration < 0) {
      throw new Error('invalid_session_generation')
    }
    this.assertSessionGeneration(expectedSessionGeneration)
    try {
      const receipt = await this.sendWithSession(token => {
        // The send may have waited, and the user's gesture belongs to that generation.
        this.assertSessionGeneration(expectedSessionGeneration)
        return this.gfsClient.moveResource(
          {
            resourceId,
            drive,
            destinationId,
            ifMatch,
            ...(newName !== undefined ? { newName } : {}),
          },
          token
        )
      })
      this.assertSessionGeneration(expectedSessionGeneration)
      return receipt
    } catch (error) {
      this.assertSessionGeneration(expectedSessionGeneration)
      throw error
    }
  }

  async deleteGfsResource(resourceId: string, drive?: string, ifMatch?: number) {
    return this.sendWithSession(token =>
      this.gfsClient.deleteResource({ resourceId, drive, ifMatch }, token)
    )
  }

  private assertSession(): void {
    if (!this.sessionToken) {
      throw new Error('Not authenticated')
    }
  }

  private sessionOwner(): SessionOwner {
    const { credential } = this.sessionCore
    if (!credential || !this.sessionEnvironment) throw new Error('Not authenticated')
    return { userId: credential.userId, environment: this.sessionEnvironment }
  }

  /** The user, and neither the token nor the generation: the requests of a user outlive both. */
  private isSessionOwner(owner: SessionOwner): boolean {
    const current = this.sessionOwner()
    return (
      sameSessionEnvironment(owner.environment, current.environment) &&
      owner.userId === current.userId
    )
  }

  private assertSessionOwner(owner: SessionOwner): void {
    if (!this.isSessionOwner(owner)) {
      throw new Error('stale_auth_epoch: the session changed before the request was sent')
    }
  }

  /**
   * Sends one request with the session token. It is the only way to that token for a request made
   * outside the commit owner; `sendInCommit` is the one for a request made inside it.
   *
   * `request` runs in the same step that reads the token, and it must build its URL and call
   * `fetch` before its first `await`. The token and the URL then belong to the same instant: a
   * request can neither present a token that was replaced since, nor take a token to the server of
   * another environment. An operation that makes several requests calls this once for each, with
   * the `owner` it started with, so none of them goes out in the session of another user.
   *
   * It waits twice for work that needs the commit owner: before the request, for a renewal, and
   * after a 401, to find out whether the session is over. So nobody may await it with the owner
   * held, directly or not. The code that suspends uploads does hold it until they settle: an
   * upload passes its `signal`, which ends both waits.
   */
  private async sendWithSession<T>(
    request: (sessionToken: string) => Promise<T>,
    owner: SessionOwner = this.sessionOwner(),
    options: SessionRequestOptions = {}
  ): Promise<T> {
    this.assertSessionOwner(owner)
    const { bodyBytes, signal } = options
    const sent = { token: null as string | null }
    try {
      return await this.sessionCore.send(
        ({ token }) => {
          sent.token = token
          return request(token)
        },
        { userId: owner.userId, bodyBytes, signal }
      )
    } catch (error) {
      if (sent.token === null || !isTokenRefusal(error, options)) throw notSentError(error)
      const verdict = await this.sessionCore.onRefused(sent.token, signal)
      throw verdict === 'ended' ? error : unconfirmedRefusal(error)
    }
  }

  /** `sendWithSession` bound to the session of this instant, for code outside this class. */
  private sessionSender(): <T>(
    request: (sessionToken: string) => Promise<T>,
    options?: SessionRequestOptions
  ) => Promise<T> {
    const owner = this.sessionOwner()
    return (request, options) => this.sendWithSession(request, owner, options)
  }

  /**
   * Waits until a request can be sent, for a flow that takes the commit owner and sends inside it.
   * Null when there is nothing to wait for: the flow then takes its turn in the owner in this very
   * step, ahead of a logout or a sign-in that the user asks for next.
   */
  private waitForToken(owner?: SessionOwner, signal?: AbortSignal): Promise<void> | null {
    if (!this.sessionCore.credential || this.sessionCore.isReady) return null
    if (owner) this.assertSessionOwner(owner)
    return this.sessionCore.ready({ userId: owner?.userId ?? undefined, signal }).then(
      () => undefined,
      error => {
        throw notSentError(error)
      }
    )
  }

  /**
   * `sendWithSession` for a caller that holds the commit owner. The token cannot change under it,
   * and nothing may wait here for work that needs the owner: neither would ever finish. So the
   * caller waits with `waitForToken` before it takes the owner, and a 401 fails at once while the
   * session is looked into behind it.
   */
  private sendInCommit<T>(
    request: (sessionToken: string) => Promise<T>,
    owner: SessionOwner = this.sessionOwner(),
    options: SessionRequestOptions = {}
  ): Promise<T> {
    this.assertSessionOwner(owner)
    const sent = { token: null as string | null }
    return this.sessionCore
      .sendInCommit(
        ({ token }) => {
          sent.token = token
          return request(token)
        },
        { userId: owner.userId, bodyBytes: options.bodyBytes }
      )
      .catch(error => {
        if (sent.token === null || !isTokenRefusal(error, options)) throw notSentError(error)
        void this.sessionCore.onRefused(sent.token)
        throw unconfirmedRefusal(error)
      })
  }

  /** The machine woke up, and the token may have expired meanwhile. */
  onWake(): void {
    this.sessionCore.onWake()
  }

  /**
   * With nobody inside it brings back the saved session, unless `restore` is false: that is for
   * whoever only needs to know and would not show the session that came back.
   */
  async getSessionState({ restore = true } = {}): Promise<SessionState> {
    // Read at each answer, after the last wait: it may change during a restore.
    const answer = (state: SessionState) => ({
      ...state,
      sessionRenewal: this.sessionCore.renewalState,
    })
    if (!this.sessionToken || !this.me) {
      if (!restore) {
        return answer({
          authenticated: false,
          me: null,
          sessionGeneration: this.sessionGeneration,
        })
      }
      if (this.restoreSavedSessionInFlight) {
        return answer(await this.restoreSavedSession())
      }
      // createWindow() already performs the saved-token restore before showing
      // the renderer. Do not immediately repeat a failed 60-second network
      // attempt from the renderer bootstrap; a new app launch or environment
      // selection gets a fresh attempt because its service/env key is new.
      if (
        this.savedSessionRestoreAttemptedEnvKey === getActiveEnvKey() &&
        this.sessionClock.monotonic() - this.savedSessionRestoreAttemptedAtMs <
          SAVED_SESSION_RESTORE_RETRY_DELAY_MS
      ) {
        return answer({
          authenticated: false,
          me: null,
          sessionGeneration: this.sessionGeneration,
        })
      }
      return answer(await this.restoreSavedSession())
    }
    return answer({
      authenticated: true,
      me: this.me,
      sessionGeneration: this.sessionGeneration,
      ...this.editorSessionFields(),
    })
  }

  /**
   * Synchronous read of the cached session user id. The plugin SDK broker needs
   * the current user to key grants and audit lines on every request, and it
   * cannot await mid-decision without opening a window where a logout races the
   * consent check. Returns null whenever there is no live session.
   */
  getCachedUserId(): string | null {
    if (!this.sessionToken || !this.me) return null
    return this.me.id
  }

  /**
   * Answers later whether the user who is inside now still is, in the same environment: what they
   * asked for is for nobody else. A renewal changes the token and not the user.
   */
  watchSession(): () => boolean {
    const askedBy = this.getCachedUserId()
    const askedIn = getActiveEnvKey()
    return () =>
      askedBy !== null && this.getCachedUserId() === askedBy && getActiveEnvKey() === askedIn
  }

  /**
   * control-api lists these by user, whatever the session's team, so one call
   * covers every team.
   *
   * The answer belongs to the user who asked. If the session's user changed while
   * the request was in flight, this rejects instead of returning an empty list,
   * which the renderer would show in place of the new session's approvals. Only
   * the user id is compared: a team hop, a team switch or another profile of the
   * same backend changes the token or the session generation, and the answer
   * still holds.
   */
  async listPendingWorkflowApprovals(limit = 20): Promise<PendingWorkflowApproval[]> {
    this.assertSession()
    const userId = this.me?.id
    if (!userId) {
      throw new Error('stale_auth_epoch: no committed principal for the approvals listing')
    }
    const assertSameUser = () => {
      if (this.me?.id !== userId) {
        throw new Error('stale_auth_epoch: the session changed during the approvals listing')
      }
    }
    let result: Awaited<ReturnType<AuthClient['listPendingWorkflowApprovals']>>
    try {
      result = await this.sendWithSession(token =>
        this.authClient.listPendingWorkflowApprovals(token, limit)
      )
    } catch (error) {
      // An error of the previous user's request is not a failure of this session.
      assertSameUser()
      throw error
    }
    assertSameUser()
    return Array.isArray(result.items) ? result.items : []
  }

  async acknowledgeNotificationDelivery(
    notificationId: string
  ): Promise<{ ok: boolean; status: string }> {
    return this.sendWithSession(token =>
      this.authClient.acknowledgeNotificationDelivery(token, notificationId)
    )
  }

  async getNotificationPreferences(): Promise<UserNotificationPreferences> {
    return this.sendWithSession(token => this.authClient.getNotificationPreferences(token))
  }

  async getExternalChannelsSummary(): Promise<ExternalChannelsSummary> {
    const [targetsResponse, accountsResponse] = await Promise.all([
      this.sendWithSession(token => this.authClient.listExternalChannelTargets(token)),
      this.sendWithSession(token => this.authClient.listExternalChannelAccounts(token)),
    ])
    return {
      targets: Array.isArray(targetsResponse.items) ? targetsResponse.items : [],
      accounts: Array.isArray(accountsResponse.items) ? accountsResponse.items : [],
    }
  }

  async updateNotificationPreferences(
    body: UpdateNotificationPreferencesInput
  ): Promise<UserNotificationPreferences> {
    return this.sendWithSession(token => this.authClient.updateNotificationPreferences(token, body))
  }

  /**
   * control-api authorizes a decision by the approval's own target, so it needs no
   * team hop. It takes the auth owner in the call itself and does not wait for the
   * team queue: a logout can finish while that queue is held, and a decision the
   * user had already made would then be rejected.
   */
  async decideWorkflowApproval(
    approvalId: string,
    decision: 'approve' | 'deny',
    note?: string
  ): Promise<WorkflowApprovalDecisionResult> {
    this.assertSession()
    const userId = this.me?.id
    if (!userId) throw new Error('stale_auth_epoch: no committed principal for the decision')
    const ready = this.waitForToken()
    if (ready) await ready
    return this.withNativeAuthEnvironmentCommit(async () => {
      // A login that was already waiting for the owner may have replaced the user.
      if (this.me?.id !== userId) {
        throw new Error('stale_auth_epoch: the session changed before the decision')
      }
      return this.sendInCommit(token =>
        this.authClient.decideWorkflowApproval(token, approvalId, decision, note)
      )
    })
  }

  startWorkflowNotificationStream(
    streamId: string,
    ownerId: number,
    onEvent: (event: WorkflowNotificationStreamEvent) => void
  ): void {
    const owner = this.sessionOwner()

    let closed = false
    let abortController: AbortController | null = null
    let retryTimer: NodeJS.Timeout | null = null
    let backoffMs = 1000

    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
    }

    const stop = (opts?: { silent?: boolean }) => {
      if (closed) return
      closed = true
      clearRetry()
      if (abortController) abortController.abort()
      this.notificationStreams.delete(streamId)
      // `silent` (bulk teardown on logout/team-switch) aborts without emitting the
      // final `closed`: the renderer's own `releaseAll()`/reset tears its trackers
      // down, so a fabricated `closed` here would only fire a spurious stream-loss
      // terminal against a still-live tracker (R-F13). See `stopAllStreams`.
      if (!opts?.silent) onEvent({ type: 'closed' })
    }

    this.notificationStreams.set(streamId, {
      ownerId,
      state: 'connecting',
      approvalRequested: 0,
      snapshot: 0,
      updated: 0,
      completed: 0,
      stop,
    })

    const connect = async () => {
      if (closed) return
      // A sign-in over a live session does not stop its streams. This one belongs to the user who
      // opened it, so it ends here. The renderer opens another only when it goes from signed out to
      // signed in, which it does here because its sign-in form exists only while signed out.
      if (this.sessionToken && !this.isSessionOwner(owner)) {
        stop()
        return
      }
      let gracefulStreamClosing = false
      abortController = new AbortController()
      const entry = this.notificationStreams.get(streamId)
      if (entry) entry.state = 'connecting'
      try {
        const { signal } = abortController
        await this.sendWithSession(
          token =>
            this.authClient.openWorkflowNotificationStream(
              token,
              event => {
                if (closed) return
                if (event.type === 'open') {
                  backoffMs = 1000
                  const current = this.notificationStreams.get(streamId)
                  if (current) current.state = 'open'
                }
                if (event.type === 'stream.closing') {
                  gracefulStreamClosing = true
                  const current = this.notificationStreams.get(streamId)
                  if (current) current.state = 'connecting'
                }
                const current = this.notificationStreams.get(streamId)
                if (current && event.type === 'approval.requested') current.approvalRequested += 1
                if (current && event.type === 'notification.snapshot') current.snapshot += 1
                const eventType = (event as { type?: string }).type
                if (current && event.type === 'approval.updated') current.updated += 1
                if (current && eventType === 'workflow.run.completed') current.completed += 1
                onEvent(event)
              },
              signal
            ),
          owner,
          { signal }
        )
        if (!closed) {
          const current = this.notificationStreams.get(streamId)
          if (gracefulStreamClosing) {
            if (current) current.state = 'connecting'
          } else {
            if (current) current.state = 'error'
            onEvent({ type: 'error', message: 'Notification stream disconnected; reconnecting' })
          }
        }
      } catch (error) {
        if (closed) return
        const current = this.notificationStreams.get(streamId)
        if (current) current.state = 'error'
        onEvent({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        if (closed) return
        clearRetry()
        retryTimer = setTimeout(() => {
          backoffMs = Math.min(backoffMs * 2, 15000)
          void connect()
        }, backoffMs)
      }
    }

    void connect()
  }

  stopWorkflowNotificationStream(streamId: string, requesterOwnerId?: number): boolean {
    const entry = this.notificationStreams.get(streamId)
    if (!entry) return true
    if (requesterOwnerId !== undefined && entry.ownerId !== requesterOwnerId) {
      return false
    }
    entry.stop()
    return true
  }

  /** Every stream of a window whose document is gone. Nobody is left to hear a final `closed`. */
  stopStreamsForOwner(ownerId: number): void {
    for (const streams of [
      this.progressStreams,
      this.hostActivityStreams,
      this.hostStatusStreams,
      this.notificationStreams,
    ]) {
      for (const entry of [...streams.values()]) {
        if (entry.ownerId === ownerId) entry.stop({ silent: true })
      }
    }
  }

  /**
   * Close EVERY live upstream SSE the app owns — progress (per task), activity
   * (per agent), host status, and workflow notification streams — regardless of
   * owner. Called on `logout()` and on a deliberate `switchTeam()` (spec-v2
   * §4.5-3, R-F13 / GAP-N4 main half): the session/team those streams belong to
   * is going away, so no late terminal/activity event may fire against a torn-down
   * auth or team context, and no reconnect may re-mint a token for the old team.
   * Uses the SILENT stop: each entry aborts its socket and deletes its map entry
   * but does NOT emit the final `closed`. The renderer half (`releaseAll()` /
   * `fsm.reset()`) tears its own trackers down; a fabricated `closed`
   * here would instead fire a spurious `source:'stream'` terminal against a
   * still-live tracker (its release runs AFTER the `team.switch` IPC resolves),
   * running post-teardown side effects — exactly the R-F13 bug this closes.
   */
  private stopAllStreams(): void {
    for (const entry of Array.from(this.progressStreams.values())) entry.stop({ silent: true })
    for (const entry of Array.from(this.hostActivityStreams.values())) entry.stop({ silent: true })
    for (const entry of Array.from(this.hostStatusStreams.values())) entry.stop({ silent: true })
    for (const entry of Array.from(this.notificationStreams.values())) entry.stop({ silent: true })
    this.gfsWatch.onStopAllStreams()
  }

  getWorkflowNotificationStreamStatus(): {
    active: number
    open: number
    connecting: number
    error: number
    approvalRequested: number
    snapshot: number
    updated: number
    completed: number
  } {
    let open = 0
    let connecting = 0
    let error = 0
    let approvalRequested = 0
    let snapshot = 0
    let updated = 0
    let completed = 0
    for (const stream of this.notificationStreams.values()) {
      if (stream.state === 'open') open += 1
      else if (stream.state === 'connecting') connecting += 1
      else error += 1
      approvalRequested += stream.approvalRequested
      snapshot += stream.snapshot
      updated += stream.updated
      completed += stream.completed
    }
    return {
      active: this.notificationStreams.size,
      open,
      connecting,
      error,
      approvalRequested,
      snapshot,
      updated,
      completed,
    }
  }

  async listWorkflows(): Promise<WorkflowRecipeListResult> {
    const send = this.sessionSender()
    // The listing belongs to the signed-in session that started it. If that
    // session ends (or a login replaces it) while teams are being listed, no
    // list is returned and no team map is published.
    const sessionEpoch = this.sandboxUiSessionEpoch
    const sessionChanged = () => this.sandboxUiSessionEpoch !== sessionEpoch
    const assertSameSession = () => {
      if (sessionChanged())
        throw new Error('stale_auth_epoch: the session changed during the workflow listing')
    }
    // Without a team list, only the session's current team is listed.
    const listWithoutTeams = async () => {
      assertSameSession()
      this.workflowTeamByKey.clear()
      const result = await retryTransientOnce(() =>
        send(token => this.authClient.listWorkflows(token))
      )
      assertSameSession()
      return result
    }
    let listed: { currentTeamId: string; items: TeamSummary[] }
    try {
      listed = await send(token => this.authClient.listTeams(token))
    } catch (error) {
      if (error instanceof SessionUnconfirmedError) throw error
      return listWithoutTeams()
    }
    const teams = Array.isArray(listed.items) ? listed.items : []
    if (!teams.length) return listWithoutTeams()

    const orderedTeams = [
      ...teams.filter(team => team.id === listed.currentTeamId),
      ...teams.filter(team => team.id !== listed.currentTeamId),
    ]
    const items: WorkflowRecipeListResult['items'] = []
    const seen = new Set<string>()
    const nextWorkflowTeamByKey = new Map<string, string>()

    for (const team of orderedTeams) {
      const teamId = String(team.id || '').trim()
      if (!teamId) continue
      try {
        const result = await this.runWithTeamContext(
          teamId,
          teamToken => this.authClient.listWorkflows(teamToken),
          { retryTransientOnce: true }
        )
        const teamItems = Array.isArray(result.items) ? result.items : []
        for (const item of teamItems) {
          const namespace = String(item.metadata?.namespace || '').trim()
          const name = String(item.metadata?.name || '').trim()
          if (!namespace || !name) continue
          const key = this.workflowKey(namespace, name)
          if (seen.has(key)) continue
          seen.add(key)
          nextWorkflowTeamByKey.set(key, teamId)
          items.push(item)
        }
      } catch (error) {
        // The session ended while this listing ran, or a team call was rejected:
        // no list is returned. Any other team failure skips that team.
        if (
          sessionChanged() ||
          error instanceof SessionUnconfirmedError ||
          (error instanceof ApiError && error.status === 401)
        ) {
          throw error
        }
        console.warn(`[AppService] Failed loading workflows for team ${teamId}:`, error)
      }
    }
    assertSameSession()

    this.workflowTeamByKey.clear()
    for (const [key, teamId] of nextWorkflowTeamByKey) {
      this.workflowTeamByKey.set(key, teamId)
    }
    return { items, count: items.length }
  }

  async readWorkflow(ns: string, name: string): Promise<unknown> {
    const teamId = this.workflowTeamByKey.get(this.workflowKey(ns, name)) || null
    return this.runWithTeamContext(teamId, token => this.authClient.readWorkflow(token, ns, name), {
      retryTransientOnce: true,
    })
  }

  async getWorkflowHealth(ns: string, name: string): Promise<unknown> {
    const teamId = this.workflowTeamByKey.get(this.workflowKey(ns, name)) || null
    return this.runWithTeamContext(
      teamId,
      token => this.authClient.getWorkflowHealth(token, ns, name),
      { retryTransientOnce: true }
    )
  }

  async triggerWorkflow(
    ns: string,
    name: string,
    inputs?: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<unknown> {
    const body: Record<string, unknown> = {}
    if (inputs) body.inputs = inputs
    const teamId = this.workflowTeamByKey.get(this.workflowKey(ns, name)) || null
    return this.runWithTeamContext(
      teamId,
      token => this.authClient.triggerWorkflow(token, ns, name, body, idempotencyKey),
      // Without a key the server could not tell the second request from a new run.
      { mutation: true, retryTransientOnce: Boolean(idempotencyKey) }
    )
  }

  async listWorkflowRuns(ns: string, name: string, limit?: number): Promise<unknown> {
    const teamId = this.workflowTeamByKey.get(this.workflowKey(ns, name)) || null
    return this.runWithTeamContext(
      teamId,
      token => this.authClient.listWorkflowRuns(token, ns, name, limit),
      { retryTransientOnce: true }
    )
  }

  async getInitialTeamsDirectory(): Promise<TeamDirectoryResult> {
    const result = await this.sendWithSession(token =>
      this.authClient.getInitialTeamDirectory(token)
    )
    this.teamDirectoryCache = result
    return result
  }

  async listWorkflowRunArtifacts(
    ns: string,
    name: string,
    runId: string
  ): Promise<WorkflowRunArtifactsResult> {
    const teamId = this.workflowTeamByKey.get(this.workflowKey(ns, name)) || null
    return this.runWithTeamContext(
      teamId,
      token => this.authClient.listWorkflowRunArtifacts(token, ns, name, runId),
      { retryTransientOnce: true }
    )
  }

  async downloadWorkflowRunArtifact(
    ns: string,
    name: string,
    runId: string,
    artifactName: string
  ): Promise<Buffer> {
    const teamId = this.workflowTeamByKey.get(this.workflowKey(ns, name)) || null
    return this.runWithTeamContext(teamId, token =>
      this.authClient.downloadWorkflowRunArtifact(token, ns, name, runId, artifactName)
    )
  }

  async switchTeam(teamId: string): Promise<SessionState> {
    const targetTeamId = String(teamId || '').trim()
    if (!targetTeamId) throw new Error('teamId is required')
    // Explicit team changes fence opportunistic wake immediately. A failed
    // switch can safely leave the wake cache cleared; the message path remains live.
    const releaseWake = this.beginWakeAuthTransition()
    // Keep the new team token fenced until the old GFS jobs have been
    // suspended. The native owner spans the entire deliberate transition so
    // another team-context operation cannot commit between token installation
    // and GFS activation.
    const releaseTransientHop = this.enterGfsTransientTeamHop()
    try {
      const ready = this.waitForToken()
      if (ready) await ready
      return await this.withNativeAuthEnvironmentCommit(async () => {
        const releaseOwnedTransition = this.markOwnedGfsTeamTransition()
        try {
          const previousIdentity =
            this.gfsScopeIdentity ?? (this.me ? desktopGfsUploadIdentity(this.me) : undefined)
          // §4.5-3 (GAP-N4 main half): a deliberate team switch tears down every
          // live stream — the old team's progress/activity/status/notification
          // sockets must not survive it. The transition owns the commit slot until
          // GFS activation and stream/cache publication complete. Transient
          // runWithTeamContext hops continue to reuse their existing owner and do
          // not suspend uploads or stop streams.
          const { sessionToken } = this
          if (!sessionToken) throw new Error('Not authenticated')
          const switchedToken = await this.switchSessionToTeam(targetTeamId, sessionToken)
          const switchedMe = this.me
          if (this.sessionToken !== switchedToken || !switchedMe) {
            throw new Error('stale_auth_epoch: authenticated team scope changed before activation')
          }
          // A deliberate user switch is the only team-context boundary that fences
          // in-flight uploads. Transient runWithTeamContext hops intentionally use
          // switchSessionToTeam directly and must leave those jobs untouched.
          try {
            await this.suspendDesktopGfsUploadsForAuthBoundary(previousIdentity)
          } catch (error) {
            // The replacement session is already installed at this point. If the
            // auth-boundary state write fails, do not leave that token/me paired
            // with a blocked or stale GFS scope. Cleanup remains inside the outer
            // transient-hop gate, and the original persistence error is preserved.
            // The window is told the session ended so it does not keep showing it.
            await this.endCommittedSession(this.beginSessionExit())
            throw error
          }
          this.activateGfsAuthScope()
          this.stopAllStreams()
          // Grants are keyed by userId, not by team, so they carry over — but every
          // cached org/agents/contexts answer is now about the wrong team. Drop the
          // cache and tell mounted plugins to refetch.
          tryGetPluginSdkRuntime()?.notifySessionChanged(true)
          return {
            authenticated: true,
            me: this.me,
            sessionGeneration: this.sessionGeneration,
            ...this.editorSessionFields(),
          }
        } finally {
          releaseOwnedTransition()
        }
      })
    } finally {
      releaseWake()
      releaseTransientHop()
    }
  }

  async refreshAccessCatalog(): Promise<AccessCatalog> {
    this.rpcTokenManager.clear()
    // The catalog is stamped with the session's team. Team hops, switches and
    // renewals change the session while they hold the commit owner, so it is
    // read, asked with and published under that owner. The answers are awaited
    // outside it: nothing else waits for a catalog build.
    for (let build = 1; build <= 2; build += 1) {
      const ready = this.waitForToken()
      if (ready) await ready
      const session = await this.withNativeAuthEnvironmentCommit(async () => {
        this.assertSession()
        const me =
          this.me ??
          (await this.sendInCommit(token => this.authClient.getMe(token), this.sessionOwner(), {
            asksMe: true,
          }))
        this.me = me
        await this.bindCurrentChatStore(me.id)
        return {
          me,
          sessionGeneration: this.sessionGeneration,
          build: this.buildAccessCatalogInCommit(me),
        }
      })
      const catalog = await session.build
      const published = await this.withNativeAuthEnvironmentCommit(async () => {
        if (this.me?.id !== session.me.id) {
          throw new Error(
            'stale_auth_epoch: the session ended while the access catalog was being built'
          )
        }
        // The token is not compared: a renewal replaces it and the session goes
        // on. A transient team hop restores the same principal without advancing
        // the generation, so a catalog built across one still belongs here.
        if (
          this.sessionGeneration !== session.sessionGeneration ||
          this.me.teamId !== session.me.teamId
        ) {
          return false
        }
        this.accessCatalog = catalog
        return true
      })
      if (published) return catalog
      // The same user's session was replaced during the build, for example by
      // a team switch. The catalog is discarded and the request is answered
      // once from the session that replaced it.
    }
    throw new Error(
      'stale_auth_epoch: the session changed again while the access catalog was being rebuilt'
    )
  }

  /**
   * The catalog of the committed session, whose principal is `me`. The caller holds the commit
   * owner during the call, but not while the result is pending: every request is sent before this
   * method first waits, and nothing after that reads the session.
   */
  private async buildAccessCatalogInCommit(me: SessionMe): Promise<AccessCatalog> {
    const currentTeamId = String(me.teamId || '').trim()

    const [userContexts, userAgents, teamContexts, teamAgents] = await Promise.all([
      this.sendInCommit(token => this.authClient.getMyContexts(token)),
      this.sendInCommit(token => this.authClient.getMyAgents(token)),
      currentTeamId
        ? this.sendInCommit(token => this.authClient.getTeamContexts(token))
        : Promise.resolve({ teamId: '', contextIds: [] }),
      currentTeamId
        ? this.sendInCommit(token => this.authClient.getTeamAgents(token))
        : Promise.resolve({ teamId: '', agentNames: [], agents: [] }),
    ])

    const userContextIds = AppService.dedupe(userContexts.contextIds)
    const teamContextIds = AppService.dedupe(teamContexts.contextIds)
    const contextIds = AppService.dedupe([...userContextIds, ...teamContextIds])

    const rawUserAgentNames = AppService.dedupe(userAgents.agentNames)
    const rawTeamAgentNames = AppService.dedupe(teamAgents.agentNames)
    const agentNames = AppService.dedupe([...rawUserAgentNames, ...rawTeamAgentNames])
    const activeAgentNameSet = new Set(agentNames)
    const userAgentNames = rawUserAgentNames.filter(agentName => activeAgentNameSet.has(agentName))
    const teamAgentNames = rawTeamAgentNames.filter(agentName => activeAgentNameSet.has(agentName))

    // Merge the optional per-agent MCP server lists from user + team responses.
    // The agent→servers map is intentionally a narrow interface (names only) —
    // no URLs or credentials are exposed on the session path.
    const mcpServersByAgent: Record<string, string[]> = {}
    const agentMcpServers: Record<string, Array<{ name: string }>> = {}
    const contextMcpServers: Record<string, Array<{ name: string }>> = {}
    const agentContextByName: Record<string, string | null> = {}
    const agentProviderByName: Record<string, string | null> = {}
    // Visible agent name (Agent CRD `spec.host`, arriving as the wire
    // `displayName`) keyed by `metadata.name`. This is the single producer
    // boundary for the desktop catalog: the `|| name` guard lives here only
    // (mirroring control-api's accessReconciliation `configuredDisplayName ||
    // name`), so renderer consumers read `agentDisplayByName[name]` directly
    // without sprinkling `|| name`. Filled total over
    // `agentNames` below so a lookup is never undefined.
    const agentDisplayByName: Record<string, string> = {}
    const upsertScopedServers = (
      target: Record<string, Array<{ name: string }>>,
      key: string,
      names: string[]
    ) => {
      const existing = target[key] ?? []
      const mergedNames = AppService.dedupe([
        ...existing.map(entry => String(entry?.name || '').trim()),
        ...names,
      ])
      target[key] = mergedNames.map(name => ({ name }))
    }
    const collectAgents = (
      agents?: Array<{
        name: string
        displayName?: string | null
        contextRef?: string | null
        provider?: string | null
        model?: { provider?: string | null } | null
        mcpServers?: Array<{ name: string }>
      }>
    ) => {
      if (!Array.isArray(agents)) return
      for (const a of agents) {
        const agentName = String(a?.name || '').trim()
        if (!agentName) continue
        const displayNameCandidate = typeof a?.displayName === 'string' ? a.displayName.trim() : ''
        if (
          displayNameCandidate &&
          !Object.prototype.hasOwnProperty.call(agentDisplayByName, agentName)
        ) {
          agentDisplayByName[agentName] = displayNameCandidate
        }
        const contextRef =
          typeof a?.contextRef === 'string' && a.contextRef.trim().length > 0
            ? a.contextRef.trim()
            : null
        if (
          !Object.prototype.hasOwnProperty.call(agentContextByName, agentName) ||
          agentContextByName[agentName] == null
        ) {
          agentContextByName[agentName] = contextRef
        }
        const providerCandidate =
          typeof a?.provider === 'string'
            ? a.provider.trim()
            : typeof a?.model?.provider === 'string'
              ? a.model.provider.trim()
              : ''
        if (
          providerCandidate &&
          (!Object.prototype.hasOwnProperty.call(agentProviderByName, agentName) ||
            agentProviderByName[agentName] == null)
        ) {
          agentProviderByName[agentName] = providerCandidate
        }
        const existing = mcpServersByAgent[agentName] ?? []
        const incoming = Array.isArray(a.mcpServers)
          ? a.mcpServers.map(s => String(s?.name || '').trim()).filter(Boolean)
          : []
        const merged = AppService.dedupe([...existing, ...incoming])
        mcpServersByAgent[agentName] = merged
        if (!merged.length) continue
        upsertScopedServers(agentMcpServers, agentName, merged)
        if (contextRef) {
          upsertScopedServers(contextMcpServers, contextRef, merged)
        }
      }
    }
    const filterAgentDetails = (
      agents?: Array<{
        name: string
        displayName?: string | null
        contextRef?: string | null
        provider?: string | null
        model?: { provider?: string | null } | null
        mcpServers?: Array<{ name: string }>
      }>
    ) =>
      Array.isArray(agents)
        ? agents.filter(agent => activeAgentNameSet.has(String(agent?.name || '').trim()))
        : []

    collectAgents(filterAgentDetails(userAgents.agents))
    collectAgents(filterAgentDetails(teamAgents.agents))
    for (const agentName of agentNames) {
      if (!Object.prototype.hasOwnProperty.call(agentContextByName, agentName)) {
        agentContextByName[agentName] = null
      }
      if (!Object.prototype.hasOwnProperty.call(agentProviderByName, agentName)) {
        agentProviderByName[agentName] = null
      }
      // Producer-side `|| name` guard (the only one — see Decision #6): an agent
      // whose wire entry carried no `displayName` (pre-display API build) falls
      // back to its identifier here so consumers never render an empty label.
      if (!Object.prototype.hasOwnProperty.call(agentDisplayByName, agentName)) {
        agentDisplayByName[agentName] = agentName
      }
    }

    const hasAgentScopedMcp = Object.keys(agentMcpServers).length > 0
    const hasContextScopedMcp = Object.keys(contextMcpServers).length > 0

    return {
      userId: me.id,
      teamId: currentTeamId || null,
      userContextIds,
      userAgentNames,
      teamContextIds,
      teamAgentNames,
      contextIds,
      agentNames,
      mcpServersByAgent,
      ...(hasAgentScopedMcp ? { agentMcpServers } : {}),
      ...(hasContextScopedMcp ? { contextMcpServers } : {}),
      agentContextByName,
      agentProviderByName,
      agentDisplayByName,
    }
  }

  async listAccessibleMcpServers(hostRefs?: string[]): Promise<RpcAllowedServersResult> {
    this.assertSession()
    const effectiveHostRefs = AppService.dedupe(Array.isArray(hostRefs) ? hostRefs : [])
    if (!effectiveHostRefs.length) {
      const me =
        this.me ??
        (await this.sendWithSession(token => this.authClient.getMe(token), this.sessionOwner(), {
          asksMe: true,
        }))
      this.me = me
      return { userId: me.id, contextIds: [], servers: [] }
    }
    const rpc = await this.issueRpcTokenForHostRefs(MCP_SERVERS_LIST_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.listServers(rpc.token)
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(
          MCP_SERVERS_LIST_SCOPES,
          effectiveHostRefs
        )
        return this.rpcClient.listServers(retried.token)
      }
      throw error
    }
  }

  async getAccessCatalog(): Promise<AccessCatalog> {
    // Access grants are mutable from Control UI. Always read the current
    // external catalog so the desktop never serves removed agents/contexts from
    // the main-process cache.
    return this.refreshAccessCatalog()
  }

  async invokeHostMessage(
    hostRef: string,
    request: HostMessageRequest,
    hostRefs?: string[],
    options?: { async?: boolean }
  ): Promise<HostMessageResponse> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    // A malformed request is rejected before any token is issued for it.
    if (request.attachments != null && !Array.isArray(request.attachments)) {
      throw new Error('Attachments must be a list.')
    }
    if (request.fileReferences !== undefined && !Array.isArray(request.fileReferences)) {
      throw new Error('File references must be a list.')
    }
    if (request.locationReferences !== undefined && !Array.isArray(request.locationReferences)) {
      throw new Error('Location references must be a list.')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    // A non-manual hold is stored on the first message, which rpc-proxy accepts
    // only when the token also has host:approval:write. manual stays on the
    // usual three message scopes and the field is not forwarded.
    const heldApprovalMode =
      request.approvalMode === 'auto' || request.approvalMode === 'allow_all'
        ? request.approvalMode
        : undefined
    const messageScopes: RpcScope[] = heldApprovalMode
      ? [...HOST_WAKEABLE_OPERATION_SCOPES, 'host:approval:write']
      : HOST_WAKEABLE_OPERATION_SCOPES
    const rpc = await this.issueRpcTokenForHostRefs(messageScopes, effectiveHostRefs)
    const outgoingAttachmentCount = Array.isArray(request.attachments)
      ? request.attachments.length
      : 0
    if (outgoingAttachmentCount > 0) {
      console.info(
        `[AppService] invokeHostMessage host=${targetHostRef} attachments=${outgoingAttachmentCount}`
      )
    }
    const contextualRequest: HostMessageRequest = {
      content: request.content,
      channelType: 'rpc',
      channelId: targetHostRef,
      hostRef: targetHostRef,
      sender: this.me?.id,
      threadId: typeof request.threadId === 'string' ? request.threadId : undefined,
      attachments: Array.isArray(request.attachments) ? request.attachments : undefined,
      // Forward the optional piggybacked per-session model (R2 "Option A"). This
      // build is a field allow-list, so an unlisted field would be dropped —
      // thread `model` through explicitly. NOTE: rpc-proxy ALSO rebuilds the body
      // as its own allow-list (routes/rpc.ts `forwardedBody`), so `model` must be
      // forwarded there too — it does not pass the body through unchanged.
      ...(typeof request.model === 'string' && request.model ? { model: request.model } : {}),
      ...(request.modelSelectionRevision === undefined
        ? {}
        : { modelSelectionRevision: request.modelSelectionRevision }),
      ...(heldApprovalMode ? { approvalMode: heldApprovalMode } : {}),
      // Structured references (#666): parsed at the IPC boundary; rpc-proxy
      // forwards them and mcp-host resolves each one.
      ...(request.fileReferences === undefined ? {} : { fileReferences: request.fileReferences }),
      ...(request.locationReferences === undefined
        ? {}
        : { locationReferences: request.locationReferences }),
    }
    // One Idempotency-Key per send, shared by the first POST and the refresh
    // retry below: rpc-proxy uses it as the Host messageId, so a retry of a
    // message the Host already admitted replays instead of running the turn
    // twice.
    const sendOptions = { ...options, idempotencyKey: randomUUID() }
    try {
      return await this.rpcClient.invokeHostMessage(
        rpc.token,
        targetHostRef,
        contextualRequest,
        sendOptions
      )
    } catch (error) {
      const availabilityError = AppService.toHostAvailabilityError(targetHostRef, error)
      if (availabilityError) throw availabilityError
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(messageScopes, effectiveHostRefs)
        try {
          return await this.rpcClient.invokeHostMessage(
            retried.token,
            targetHostRef,
            contextualRequest,
            sendOptions
          )
        } catch (retryError) {
          const retryAvailabilityError = AppService.toHostAvailabilityError(
            targetHostRef,
            retryError
          )
          if (retryAvailabilityError) throw retryAvailabilityError
          throw retryError
        }
      }
      throw error
    }
  }

  async getTaskResult(
    hostRef: string,
    taskId: string,
    hostRefs?: string[]
  ): Promise<HostMessageResponse> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const targetTaskId = String(taskId || '').trim()
    if (!targetTaskId) {
      throw new Error('taskId is required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(
      HOST_WAKEABLE_OPERATION_SCOPES,
      effectiveHostRefs
    )
    try {
      return await this.rpcClient.getTaskResult(rpc.token, targetHostRef, targetTaskId)
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(
          HOST_WAKEABLE_OPERATION_SCOPES,
          effectiveHostRefs
        )
        return this.rpcClient.getTaskResult(retried.token, targetHostRef, targetTaskId)
      }
      throw error
    }
  }

  /**
   * `timeoutMs` bounds the whole read, token issuance and refresh included, not
   * only the HTTP request: the wake-free probes use it to keep their deadline.
   */
  async getHostStatus(
    hostRef: string,
    hostRefs?: string[],
    options: { timeoutMs?: number } = {}
  ): Promise<HostRuntimeStatus> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    // The renderer may shorten a probe's deadline, never extend it past the app default.
    const timeoutMs =
      options.timeoutMs === undefined
        ? undefined
        : Math.min(options.timeoutMs, config.requestTimeoutMs)
    const read = async (signal?: AbortSignal): Promise<HostRuntimeStatus> => {
      const rpc = await this.issueRpcTokenForHostRefs(HOST_STATUS_SCOPES, effectiveHostRefs)
      try {
        return await this.rpcClient.getHostStatus(rpc.token, targetHostRef, { timeoutMs, signal })
      } catch (error) {
        if (AppService.shouldRefreshRpcToken(error)) {
          this.rpcTokenManager.clear()
          const retried = await this.issueRpcTokenForHostRefs(HOST_STATUS_SCOPES, effectiveHostRefs)
          return this.rpcClient.getHostStatus(retried.token, targetHostRef, { timeoutMs, signal })
        }
        throw error
      }
    }
    if (timeoutMs === undefined) return read()
    return raceWithDeadline(read, timeoutMs, () => {
      throw new Error(`Host status timeout after ${timeoutMs}ms for host=${targetHostRef}`)
    })
  }

  /**
   * Wakes a (possibly suspended) stateless host, at most once per host per
   * window. Concurrent callers share one request; a cached answer or failure
   * of the same auth epoch is returned without HTTP for WAKE_CACHE_TTL_MS
   * (a rate-limited answer for at least its Retry-After). `fresh` skips the
   * cache and shares only a request issued after the host's last
   * {@link invalidateWake}, so a hold is never released by an answer from
   * before it. 401/403 are thrown (and cached as a failure); every other
   * failure is an `unavailable` result.
   *
   * MUST NOT be called from the host status stream lifecycle: its ~300s
   * token-TTL reconnects would resurrect a suspended host forever.
   */
  async wakeHost(
    hostRef: string,
    options: { fresh?: boolean; hostRefs?: string[] } = {}
  ): Promise<WakeHostResult> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    if (this.wakeAuthTransitionCount > 0) {
      return { status: 'unavailable', reason: 'auth-transition', ageMs: 0 }
    }
    const authEpoch = this.wakeAuthEpoch
    const fresh = options.fresh === true
    const invalidatedAt = this.wakeInvalidatedAtByHostRef.get(targetHostRef)

    const inFlight = this.wakeInFlightByHostRef.get(targetHostRef)
    if (
      inFlight &&
      inFlight.authEpoch === authEpoch &&
      (!fresh || invalidatedAt === undefined || inFlight.issuedAt > invalidatedAt)
    ) {
      return this.settleWakeOutcome(await inFlight.promise, inFlight.issuedAt)
    }

    // A cached entry is never older than the host's last invalidation: the
    // invalidation deletes it and a pre-invalidation answer is never written.
    // A fresh caller only takes a recent answer from the host; a cached failure
    // is what Retry and the hold re-verify are asking past, so it is re-asked.
    const cached = this.wakeCacheByHostRef.get(targetHostRef)
    const now = this.wakeClock()
    if (
      cached &&
      cached.authEpoch === authEpoch &&
      now < cached.expiresAt &&
      (!fresh ||
        (isWakeAnswerFromHost(cached.outcome) &&
          now - cached.issuedAt < WAKE_FRESH_MIN_INTERVAL_MS))
    ) {
      return this.settleWakeOutcome(cached.outcome, cached.issuedAt)
    }

    const effectiveHostRefs =
      options.hostRefs && options.hostRefs.length > 0 ? options.hostRefs : [targetHostRef]
    const issuedAt = this.wakeClock()
    const promise = raceWithDeadline(
      signal => this.performWake(targetHostRef, effectiveHostRefs, authEpoch, signal),
      WAKE_REQUEST_TIMEOUT_MS,
      (): WakeOutcome => {
        console.warn(
          `[AppService] wakeHost timeout host=${targetHostRef} after ${WAKE_REQUEST_TIMEOUT_MS}ms`
        )
        return { kind: 'result', result: { status: 'unavailable', reason: 'timeout' } }
      }
    ).then(outcome => {
      this.recordWakeOutcome(targetHostRef, authEpoch, issuedAt, outcome)
      return outcome
    })
    const record: WakeInFlight = { authEpoch, issuedAt, promise }
    this.wakeInFlightByHostRef.set(targetHostRef, record)
    try {
      return this.settleWakeOutcome(await promise, issuedAt)
    } finally {
      if (this.wakeInFlightByHostRef.get(targetHostRef) === record) {
        this.wakeInFlightByHostRef.delete(targetHostRef)
      }
    }
  }

  /**
   * Drops the host's cached wake answer and marks the instant, so the next
   * `fresh` wake neither reads it nor joins a request issued before it. Called
   * when the renderer puts the host on hold.
   */
  invalidateWake(hostRef: string): void {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) return
    this.wakeCacheByHostRef.delete(targetHostRef)
    this.wakeInvalidatedAtByHostRef.delete(targetHostRef)
    // Accepted: past 256 held hosts the oldest mark is lost, and a fresh wake of
    // that host may then join a request issued before its hold.
    if (this.wakeInvalidatedAtByHostRef.size >= WAKE_CACHE_MAX_HOSTS) {
      const oldestHostRef = this.wakeInvalidatedAtByHostRef.keys().next().value
      if (oldestHostRef !== undefined) this.wakeInvalidatedAtByHostRef.delete(oldestHostRef)
    }
    this.wakeInvalidatedAtByHostRef.set(targetHostRef, this.wakeClock())
  }

  private settleWakeOutcome(outcome: WakeOutcome, issuedAt: number): WakeHostResult {
    if (outcome.kind === 'access-error') throw outcome.error
    return { ...outcome.result, ageMs: Math.max(0, this.wakeClock() - issuedAt) } as WakeHostResult
  }

  private recordWakeOutcome(
    hostRef: string,
    authEpoch: number,
    issuedAt: number,
    outcome: WakeOutcome
  ): void {
    // Also excludes every `auth-transition` result: one is only produced after
    // the epoch moved.
    if (authEpoch !== this.wakeAuthEpoch || this.wakeAuthTransitionCount > 0) return
    // An answer to a request issued before the host's hold must not outlive it.
    const invalidatedAt = this.wakeInvalidatedAtByHostRef.get(hostRef)
    if (invalidatedAt !== undefined && issuedAt <= invalidatedAt) return
    const ttlMs =
      outcome.kind === 'result' && outcome.result.status === 'rate-limited'
        ? Math.max(outcome.result.retryAfterMs ?? 0, WAKE_CACHE_TTL_MS)
        : WAKE_CACHE_TTL_MS
    this.wakeCacheByHostRef.delete(hostRef)
    if (this.wakeCacheByHostRef.size >= WAKE_CACHE_MAX_HOSTS) {
      const oldestHostRef = this.wakeCacheByHostRef.keys().next().value
      if (oldestHostRef !== undefined) this.wakeCacheByHostRef.delete(oldestHostRef)
    }
    this.wakeCacheByHostRef.set(hostRef, {
      authEpoch,
      issuedAt,
      // From the emission, so a cached answer is never served older than its TTL.
      expiresAt: issuedAt + ttlMs,
      outcome,
    })
  }

  private async performWake(
    hostRef: string,
    hostRefs: string[],
    authEpoch: number,
    signal: AbortSignal
  ): Promise<WakeOutcome> {
    const issueToken = async (): Promise<string | WakeOutcome> => {
      try {
        const rpc = await this.issueRpcTokenForHostRefs(HOST_WAKEABLE_OPERATION_SCOPES, hostRefs)
        return rpc.token
      } catch (error) {
        const reason: WakeUnavailableReason =
          error instanceof ApiError && error.status === 429 ? 'token-rate-limited' : 'token-failed'
        console.warn(`[AppService] wakeHost token failed host=${hostRef}: ${errorText(error)}`)
        return { kind: 'result', result: { status: 'unavailable', reason } }
      }
    }
    const authChanged = (): boolean =>
      this.wakeAuthEpoch !== authEpoch || this.wakeAuthTransitionCount > 0
    const transition: WakeOutcome = {
      kind: 'result',
      result: { status: 'unavailable', reason: 'auth-transition' },
    }
    const timedOut: WakeOutcome = {
      kind: 'result',
      result: { status: 'unavailable', reason: 'timeout' },
    }

    const token = await issueToken()
    if (typeof token !== 'string') return token
    if (authChanged()) return transition
    try {
      return { kind: 'result', result: await this.rpcClient.wakeHost(token, hostRef, { signal }) }
    } catch (error) {
      // Aborted by the deadline, whose own outcome (and warning) already won.
      if (signal.aborted) return timedOut
      if (!AppService.shouldRefreshRpcToken(error)) return classifyWakeFailure(hostRef, error)
    }
    this.rpcTokenManager.clear()
    const retriedToken = await issueToken()
    if (typeof retriedToken !== 'string') return retriedToken
    if (authChanged()) return transition
    try {
      return {
        kind: 'result',
        result: await this.rpcClient.wakeHost(retriedToken, hostRef, { signal }),
      }
    } catch (error) {
      if (signal.aborted) return timedOut
      return classifyWakeFailure(hostRef, error)
    }
  }

  async getHostActivity(
    hostRef: string,
    options?: { limit?: number; sinceEventId?: string; hostRefs?: string[] }
  ): Promise<HostActivitySnapshot> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const effectiveHostRefs =
      options?.hostRefs && options.hostRefs.length > 0 ? options.hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_ACTIVITY_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.getHostActivity(rpc.token, targetHostRef, {
        limit: options?.limit,
        sinceEventId: options?.sinceEventId,
      })
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(HOST_ACTIVITY_SCOPES, effectiveHostRefs)
        return this.rpcClient.getHostActivity(retried.token, targetHostRef, {
          limit: options?.limit,
          sinceEventId: options?.sinceEventId,
        })
      }
      throw error
    }
  }

  startHostStatusStream(
    streamId: string,
    ownerId: number,
    hostRef: string,
    hostRefs: string[] | undefined,
    onEvent: (event: HostStatusStreamEvent) => void
  ): void {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    this.assertSession()

    let closed = false
    let abortController: AbortController | null = null
    let retryTimer: NodeJS.Timeout | null = null
    let backoffMs = 1000

    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
    }

    const stop = (opts?: { silent?: boolean }) => {
      if (closed) return
      closed = true
      clearRetry()
      if (abortController) {
        abortController.abort()
      }
      this.hostStatusStreams.delete(streamId)
      // `silent`: bulk teardown skips the final `closed` (see `stopAllStreams`).
      if (!opts?.silent) onEvent({ type: 'closed' })
    }

    const connect = async () => {
      if (closed) return
      abortController = new AbortController()
      let serverRetryAfterMs = 0
      try {
        const rpc = await this.issueRpcTokenForHostRefs(HOST_STATUS_SCOPES, effectiveHostRefs)
        await this.rpcClient.openHostStatusStream(
          rpc.token,
          targetHostRef,
          ({ event, data }) => {
            if (closed) return
            if (event === 'open') {
              // No backoff reset here: rpc-proxy writes `open` before its first
              // Host poll, so `open` proves only that the stream was accepted.
              // The reset waits for a `status` event, the proof the Host answers.
              const payload = data as { hostRef?: string; observedAt?: string }
              onEvent({
                type: 'open',
                hostRef: String(payload?.hostRef || targetHostRef),
                observedAt: String(payload?.observedAt || new Date().toISOString()),
              })
              return
            }
            if (event === 'status') {
              backoffMs = 1000
              const payload = data as HostRuntimeStatus
              onEvent({ type: 'status', status: payload })
              return
            }
            if (event === 'auth-expired') {
              // rpc-proxy ends the stream before the held edge assertion
              // (bounded by the RPC token, TTL 300s) expires, or after the
              // Host refused three polls in a row. Drop the cached token so
              // the upcoming retry calls authClient.issueRpcToken with the
              // long-lived session and gets a fresh one — no relogin needed.
              this.rpcTokenManager.clear()
              const payload = data as { message?: string }
              onEvent({
                type: 'error',
                message: String(payload?.message || 'RPC token expired; reconnecting'),
              })
              return
            }
            const payload = data as { message?: string }
            onEvent({
              type: 'error',
              message: String(payload?.message || 'Status stream event error'),
            })
          },
          abortController.signal
        )
        if (!closed) {
          onEvent({ type: 'error', message: 'Status stream disconnected' })
        }
      } catch (error) {
        if (closed) return
        serverRetryAfterMs = retryAfterDelayMs(error)
        if (error instanceof ApiError && error.status === 401) {
          this.rpcTokenManager.clear()
        }
        onEvent({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        if (closed) return
        clearRetry()
        retryTimer = setTimeout(
          () => {
            backoffMs = Math.min(backoffMs * 2, 15000)
            void connect()
          },
          Math.max(backoffMs, serverRetryAfterMs)
        )
      }
    }

    this.hostStatusStreams.set(streamId, { ownerId, stop })
    void connect()
  }

  stopHostStatusStream(streamId: string, requesterOwnerId?: number): boolean {
    const entry = this.hostStatusStreams.get(streamId)
    if (!entry) return true
    if (requesterOwnerId !== undefined && entry.ownerId !== requesterOwnerId) {
      return false
    }
    entry.stop()
    return true
  }

  startHostActivityStream(
    streamId: string,
    ownerId: number,
    hostRef: string,
    hostRefs: string[] | undefined,
    onEvent: (event: HostActivityStreamEvent) => void
  ): void {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    this.assertSession()

    let closed = false
    let abortController: AbortController | null = null
    let retryTimer: NodeJS.Timeout | null = null
    let backoffMs = 1000

    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
    }

    const stop = (opts?: { silent?: boolean }) => {
      if (closed) return
      closed = true
      clearRetry()
      if (abortController) abortController.abort()
      this.hostActivityStreams.delete(streamId)
      // `silent`: bulk teardown skips the final `closed` (see `stopAllStreams`).
      if (!opts?.silent) onEvent({ type: 'closed' })
    }

    const connect = async () => {
      if (closed) return
      abortController = new AbortController()
      let serverRetryAfterMs = 0
      try {
        const rpc = await this.issueRpcTokenForHostRefs(HOST_ACTIVITY_SCOPES, effectiveHostRefs)
        await this.rpcClient.openHostActivityStream(
          rpc.token,
          targetHostRef,
          ({ event, data }) => {
            if (closed) return
            if (event === 'open') {
              backoffMs = 1000
              const payload = data as { hostRef?: string; observedAt?: string }
              onEvent({
                type: 'open',
                hostRef: String(payload?.hostRef || targetHostRef),
                observedAt: String(payload?.observedAt || new Date().toISOString()),
              })
              return
            }
            if (event === 'activity') {
              backoffMs = 1000
              onEvent({ type: 'activity', activity: data as HostActivitySnapshot['items'][number] })
              return
            }
            if (event === 'auth-expired') {
              // §4.5-5 / GAP-D2: parity with the status stream (:1374). Upstream
              // rejected the captured RPC token (TTL 300s) as an SSE event rather
              // than a transport 401 — clear the cached token so the retry re-mints
              // a fresh one, then surface an error to drive the reconnect. Without
              // this the retry re-used the still-"valid" (client-side) dead token.
              // The token is never forwarded to the renderer.
              this.rpcTokenManager.clear()
              const payload = data as { message?: string }
              onEvent({
                type: 'error',
                message: String(payload?.message || 'RPC token expired; reconnecting'),
              })
              return
            }
            const payload = data as { message?: string }
            onEvent({
              type: 'error',
              message: String(payload?.message || 'Activity stream event error'),
            })
          },
          abortController.signal
        )
        if (!closed) onEvent({ type: 'error', message: 'Activity stream disconnected' })
      } catch (error) {
        if (closed) return
        serverRetryAfterMs = retryAfterDelayMs(error)
        if (error instanceof ApiError && error.status === 401) {
          this.rpcTokenManager.clear()
        }
        onEvent({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        if (closed) return
        clearRetry()
        retryTimer = setTimeout(
          () => {
            backoffMs = Math.min(backoffMs * 2, 15000)
            void connect()
          },
          Math.max(backoffMs, serverRetryAfterMs)
        )
      }
    }

    this.hostActivityStreams.set(streamId, { ownerId, stop })
    void connect()
  }

  stopHostActivityStream(streamId: string, requesterOwnerId?: number): boolean {
    const entry = this.hostActivityStreams.get(streamId)
    if (!entry) return true
    if (requesterOwnerId !== undefined && entry.ownerId !== requesterOwnerId) {
      return false
    }
    entry.stop()
    return true
  }

  startTaskProgressStream(
    streamId: string,
    ownerId: number,
    hostRef: string,
    taskId: string,
    hostRefs: string[] | undefined,
    onEvent: (event: TaskProgressStreamEvent) => void
  ): void {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const targetTaskId = String(taskId || '').trim()
    if (!targetTaskId) {
      throw new Error('taskId is required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    this.assertSession()

    let closed = false
    // Reassigned per reconnect attempt; `stop()` aborts whichever attempt is live.
    let abortController = new AbortController()
    let streamOpened = false
    // De-collapse (§4.5-1): `waiting` and `open` are now distinct renderer events.
    // Each is emitted at most once per subscription (dedup across bridge-internal
    // reconnects — the tracker is already following this streamId).
    let waitingEmitted = false

    const stop = (opts?: { silent?: boolean }) => {
      if (closed) return
      closed = true
      abortController.abort()
      this.progressStreams.delete(streamId)
      // `silent`: bulk teardown on logout/team-switch aborts the socket WITHOUT a
      // fabricated `closed`, which would otherwise fire a spurious stream-loss
      // terminal against a live tracker before the renderer's own release runs
      // (R-F13). The abort alone stops any reconnect/token re-mint. See
      // `stopAllStreams`.
      if (!opts?.silent) onEvent({ type: 'closed' })
    }

    this.progressStreams.set(streamId, { ownerId, stop })

    void (async () => {
      // stream-recovery (A): a dropped transport is not a task failure — the task
      // is durable server-side. Reconnect a bounded number of times before
      // surfacing an error; mcp-host replays the buffered terminal to a late
      // subscriber, so a blip recovers transparently. Only after exhausting the
      // attempts do we emit `error` (→ the renderer reconciles, B).
      let attempt = 0
      let giveUp = false // non-retryable: task_not_found_or_expired, 401, or a
      let forwardedError = false // structured task error already sent to the renderer.
      // §4.5-2: the reason surfaced to the renderer as a structured `gone` event
      // when the bridge gives up without a clean terminal.
      let goneReason = 'reconnect_exhausted'
      let attemptTimer: ReturnType<typeof setTimeout> | null = null
      let waitingForOpenTimer: ReturnType<typeof setTimeout> | null = null
      const clearAttemptTimeout = () => {
        if (attemptTimer) {
          clearTimeout(attemptTimer)
          attemptTimer = null
        }
      }
      const clearWaitingForOpenTimeout = () => {
        if (waitingForOpenTimer) {
          clearTimeout(waitingForOpenTimer)
          waitingForOpenTimer = null
        }
      }
      const clearTimers = () => {
        clearAttemptTimeout()
        clearWaitingForOpenTimeout()
      }

      const handleEvent = ({ event, data }: { event: string; data: unknown }) => {
        if (closed) return
        // F3: `waiting` proves the HTTP connection is ESTABLISHED — we received
        // bytes from the server. It does NOT prove the task is streaming: mcp-host
        // sends `waiting`, then blocks in waitFor(reporter, 180s) before `open`,
        // with no keepalive in between. So on `waiting` we clear the 8s
        // establishment bound and arm a longer "waiting-for-open" bound matching the
        // server's reporter-wait budget (+ margin); a >8s pre-`open` stall no longer
        // aborts a live task. §4.5-1: forward `waiting` as its OWN renderer event
        // (no longer collapsed to `open`) so the renderer distinguishes a queued
        // task from a live reporter and does NOT reset its re-rejoin budget on it.
        // `waiting` deliberately does NOT reset the bridge's reconnect budget either.
        if (event === 'waiting') {
          clearAttemptTimeout()
          if (!waitingForOpenTimer) {
            waitingForOpenTimer = setTimeout(
              () => abortController.abort(),
              RECONNECT_WAITING_FOR_OPEN_TIMEOUT_MS
            )
          }
          if (!waitingEmitted) {
            waitingEmitted = true
            const payload = data as { taskId?: string; hostRef?: string } | undefined
            onEvent({
              type: 'waiting',
              taskId: String(payload?.taskId || targetTaskId),
              hostRef: String(payload?.hostRef || targetHostRef),
            })
          }
          return
        }
        // Any non-`waiting` event: the connection is producing genuine traffic —
        // clear BOTH timers.
        clearTimers()
        // §4.5-5 / GAP-D2: upstream rejected the captured RPC token mid-stream (TTL
        // is 300s — normal on long-lived sessions). Drop the cached token so the
        // next reconnect attempt re-mints a fresh one, then let the current attempt
        // end and reconnect. Parity with the status stream (:1374); without this the
        // reconnect re-used the still-"valid" (client-side) dead token and looped
        // until the budget exhausted. The token never crosses to the renderer.
        if (event === 'auth-expired') {
          this.rpcTokenManager.clear()
          return
        }
        // §4.5-1: a real reporter-live `open` (the mcp-host waiting→open handshake
        // completed). Emitted distinctly from `waiting`; `streamOpened` dedups it
        // across bridge-internal reconnects. Does NOT reset the reconnect budget (a
        // flapping open must still exhaust MAX_RECONNECT_ATTEMPTS).
        if (event === 'open') {
          if (streamOpened) return
          streamOpened = true
          const payload = data as { taskId?: string; hostRef?: string } | undefined
          onEvent({
            type: 'open',
            taskId: String(payload?.taskId || targetTaskId),
            hostRef: String(payload?.hostRef || targetHostRef),
          })
          return
        }
        // F4: genuine POST-open traffic (a heartbeat or task progress) proves this
        // connection is alive and streaming, so reset the reconnect budget. A
        // long-lived stream that already absorbed a couple of transient drops then
        // gets a full retry allowance for a later blip; `attempt` is otherwise only
        // ever incremented.
        attempt = 0
        if (event === 'done') {
          const payload = data as { taskId?: string } | undefined
          onEvent({
            type: 'terminal',
            data: { taskId: String(payload?.taskId || targetTaskId), status: 'completed' },
          })
          this.stopTaskProgressStream(streamId)
          return
        }
        if (event === 'terminal') {
          // Phase D unified terminal event — forward and close the stream
          // (BUG-14: was silently dropped by KNOWN_PROGRESS_EVENTS allowlist)
          onEvent({ type: 'terminal', data } as TaskProgressStreamEvent)
          this.stopTaskProgressStream(streamId)
          return
        }
        if (event === 'error' || event === 'closed') {
          const payload = data as
            | {
                taskId?: string
                code?: string
                message?: string
                retryable?: boolean
                provider?: string
              }
            | undefined
          // Structured task error (has `code`) — a real failure, not a transport
          // blip. Forward it as-is and stop retrying.
          if (
            event === 'error' &&
            payload &&
            typeof payload.code === 'string' &&
            typeof payload.message === 'string'
          ) {
            onEvent({
              type: 'error',
              message: payload.message,
              data: {
                taskId: String(payload.taskId || targetTaskId),
                code: payload.code,
                message: payload.message,
                retryable: Boolean(payload.retryable),
                provider: String(payload.provider || 'unknown'),
              },
            })
            forwardedError = true
            giveUp = true
            return
          }
          // task_not_found_or_expired → the reporter+result are gone; reconnect
          // can't help. Give up so the renderer reconciles against /messages (B).
          if (String(payload?.message || '').includes('task_not_found_or_expired')) {
            giveUp = true
            goneReason = 'task_not_found_or_expired'
            return
          }
          // Other transport-level error/closed: do NOT forward mid-retry — let the
          // attempt end so the loop reconnects.
          return
        }
        // Forward only known progress event types (incl. heartbeat keepalives)
        if (KNOWN_PROGRESS_EVENTS.has(event)) {
          onEvent({ type: event, data } as TaskProgressStreamEvent)
        }
        // Silently ignore unrecognized event types
      }

      try {
        while (!closed && !giveUp) {
          abortController = new AbortController()
          let serverRetryAfterMs = 0
          // F3: this 8s bound guards CONNECTION ESTABLISHMENT only (open request →
          // first server bytes). It's cleared on `waiting` (connection established),
          // which then arms the longer waiting-for-open bound. A server that never
          // sends `waiting` within 8s still aborts and retries as before.
          attemptTimer = setTimeout(() => abortController.abort(), RECONNECT_ATTEMPT_TIMEOUT_MS)
          try {
            const rpc = await this.issueRpcTokenForHostRefs(HOST_ACTIVITY_SCOPES, effectiveHostRefs)
            await this.rpcClient.openTaskProgressStream(
              rpc.token,
              targetHostRef,
              targetTaskId,
              handleEvent,
              abortController.signal
            )
          } catch (error) {
            serverRetryAfterMs = retryAfterDelayMs(error)
            // rpc-proxy refused the RPC token, so the next attempt asks for a new one.
            // A refusal of the session token, on issuing it, is not a 401 here while the
            // session goes on. Either way one refusal must not end a live stream: only
            // MAX_RECONNECT_ATTEMPTS failures in a row do.
            if (error instanceof ApiError && error.status === 401) {
              this.rpcTokenManager.clear()
            }
            // Otherwise transient (network/abort) — fall through to retry.
          } finally {
            clearTimers()
          }
          if (closed || giveUp) break
          attempt += 1
          if (attempt >= MAX_RECONNECT_ATTEMPTS) break
          const delayMs = Math.min(
            RECONNECT_BASE_DELAY_MS * 2 ** (attempt - 1),
            RECONNECT_MAX_DELAY_MS
          )
          await new Promise(resolve => setTimeout(resolve, Math.max(delayMs, serverRetryAfterMs)))
        }
        // Exhausted/gave up without a clean terminal → surface the loss as a
        // structured `gone` (§4.5-2), NOT the generic `error`. The renderer's
        // tracker turns this into a definitive stream-loss terminal and reconciles
        // against the server (re-attach if non-idle, else settle) rather than
        // re-attaching blindly.
        if (!closed && !forwardedError) {
          onEvent({ type: 'gone', reason: goneReason })
        }
      } finally {
        if (!closed) stop()
      }
    })()
  }

  stopTaskProgressStream(streamId: string, requesterOwnerId?: number): boolean {
    const entry = this.progressStreams.get(streamId)
    if (!entry) return true
    if (requesterOwnerId !== undefined && entry.ownerId !== requesterOwnerId) {
      return false
    }
    entry.stop()
    return true
  }

  async approveToolCall(
    hostRef: string,
    taskId: string,
    toolCallId: string,
    hostRefs?: string[],
    options: { teamId?: string | null; alwaysApprove?: boolean; shellAction?: ShellAction } = {}
  ): Promise<ApprovalDecisionResult> {
    const targetHostRef = String(hostRef || '').trim()
    const targetTaskId = String(taskId || '').trim()
    const targetToolCallId = String(toolCallId || '').trim()
    if (!targetHostRef || !targetTaskId || !targetToolCallId) {
      throw new Error('hostRef, taskId, and toolCallId are required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(
      HOST_APPROVAL_SCOPES,
      effectiveHostRefs,
      options
    )
    try {
      return await this.rpcClient.approveToolCall(
        rpc.token,
        targetHostRef,
        targetTaskId,
        targetToolCallId,
        options.alwaysApprove === true,
        options.shellAction
      )
    } catch (error) {
      // §4.5-7: align with invoke/getTaskResult — a 401/expired-scope means the
      // 300s RPC token lapsed; clear the cache, re-mint (same `options`/team so a
      // cross-team decision still acquires the right team's token) and retry once.
      // Retry-safety (verified): `shouldRefreshRpcToken` fires ONLY on 401 or
      // 403-"missing scope". With one exception, every 401/403 reachable on this
      // route is emitted BEFORE the approval mutation runs — by rpc-proxy ahead
      // of its first forward
      // (`requireRpcAuth` and `requireHostRpcPreflightScope` in
      // rpc-proxy/src/middleware/auth.ts, then the Host resolution in the approve
      // and deny handlers of rpc-proxy/src/routes/rpc.ts) AND by mcp-host's
      // pre-dispatch checks (`runtimeEdgeGuard` in
      // mcp-host/src/server/edgeRuntimeAuth.ts + the guards in
      // `handleApprovalRoute` of mcp-host/src/server/routes.ts, all before it
      // calls `approvalHandler`). After the mutation the Host answers 200 or
      // 500, and rpc-proxy can answer 502, 503 or 504 when that reply is lost:
      // none of them triggers a refresh-retry. The exception is the authority
      // re-check of rpc-proxy/src/services/wakeAndHold.ts, which runs after the
      // connection to the Host failed. If the Host had already applied the
      // decision, it answers the retry `approval_not_pending`, so the approval is
      // never double-applied.
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(
          HOST_APPROVAL_SCOPES,
          effectiveHostRefs,
          options
        )
        return this.rpcClient.approveToolCall(
          retried.token,
          targetHostRef,
          targetTaskId,
          targetToolCallId,
          options.alwaysApprove === true,
          options.shellAction
        )
      }
      throw error
    }
  }

  async cancelTask(hostRef: string, taskId: string): Promise<void> {
    const targetHostRef = String(hostRef || '').trim()
    const targetTaskId = String(taskId || '').trim()
    if (!targetHostRef) throw new Error('hostRef is required')
    if (!targetTaskId) throw new Error('taskId is required')
    const rpc = await this.issueRpcTokenForHostRefs(HOST_WAKEABLE_OPERATION_SCOPES, [targetHostRef])
    try {
      await this.rpcClient.cancelTask(rpc.token, targetHostRef, targetTaskId)
    } catch (error) {
      // §4.5-7: retry once after a token refresh (previously a 401 here failed
      // outright, unlike invoke/getTaskResult).
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(HOST_WAKEABLE_OPERATION_SCOPES, [
          targetHostRef,
        ])
        await this.rpcClient.cancelTask(retried.token, targetHostRef, targetTaskId)
        return
      }
      throw error
    }
  }

  async denyToolCall(
    hostRef: string,
    taskId: string,
    toolCallId: string,
    reason: string,
    hostRefs?: string[],
    options: { teamId?: string | null } = {}
  ): Promise<ApprovalDecisionResult> {
    const targetHostRef = String(hostRef || '').trim()
    const targetTaskId = String(taskId || '').trim()
    const targetToolCallId = String(toolCallId || '').trim()
    if (!targetHostRef || !targetTaskId || !targetToolCallId) {
      throw new Error('hostRef, taskId, and toolCallId are required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(
      HOST_APPROVAL_SCOPES,
      effectiveHostRefs,
      options
    )
    try {
      return await this.rpcClient.denyToolCall(
        rpc.token,
        targetHostRef,
        targetTaskId,
        targetToolCallId,
        reason
      )
    } catch (error) {
      // §4.5-7: retry once after a token refresh, preserving `options`/team.
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(
          HOST_APPROVAL_SCOPES,
          effectiveHostRefs,
          options
        )
        return this.rpcClient.denyToolCall(
          retried.token,
          targetHostRef,
          targetTaskId,
          targetToolCallId,
          reason
        )
      }
      throw error
    }
  }

  async listArtifacts(
    hostRef: string,
    hostRefs?: string[]
  ): Promise<{
    artifacts: Array<{ name: string; format: string; sizeBytes: number; createdAt: string }>
  }> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) throw new Error('hostRef is required')
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_ARTIFACT_SCOPES, effectiveHostRefs)
    return this.rpcClient.listArtifacts(rpc.token, targetHostRef)
  }

  async downloadArtifact(hostRef: string, filename: string, hostRefs?: string[]): Promise<Buffer> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef || !filename) throw new Error('hostRef and filename are required')
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_ARTIFACT_SCOPES, effectiveHostRefs)
    return this.rpcClient.downloadArtifact(rpc.token, targetHostRef, filename)
  }

  async listSessions(
    hostRef: string,
    hostRefs?: string[],
    query: SessionsListQuery = {}
  ): Promise<SessionsListResult> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef) throw new Error('hostRef is required')
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_SESSION_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.listSessions(rpc.token, targetHostRef, query)
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(HOST_SESSION_SCOPES, effectiveHostRefs)
        return this.rpcClient.listSessions(retried.token, targetHostRef, query)
      }
      throw error
    }
  }

  async loadSessionMessages(
    hostRef: string,
    agent: string,
    chatId: string,
    hostRefs?: string[],
    query: SessionMessagesQuery = {}
  ): Promise<SessionMessagesResult> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef || !agent || !chatId) {
      throw new Error('hostRef, agent, and chatId are required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_SESSION_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.loadSessionMessages(
        rpc.token,
        targetHostRef,
        agent,
        chatId,
        query
      )
    } catch (error) {
      // rpc-proxy's 503 after the wake hold says the host is still waking: the
      // renderer's reconcile keys its wake handling off this projection.
      const availabilityError = AppService.toHostAvailabilityError(targetHostRef, error)
      if (availabilityError) throw availabilityError
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(HOST_SESSION_SCOPES, effectiveHostRefs)
        try {
          return await this.rpcClient.loadSessionMessages(
            retried.token,
            targetHostRef,
            agent,
            chatId,
            query
          )
        } catch (retryError) {
          throw AppService.toHostAvailabilityError(targetHostRef, retryError) ?? retryError
        }
      }
      throw error
    }
  }

  /**
   * On-demand context-window breakdown for the active conversation. Mirrors
   * `loadSessionMessages` (same `host:session:read` scope, same token issuance
   * by hostRefs). Returns `{ breakdown: null }` when there is no snapshot — the
   * UI hides the chip in that case rather than treating it as an error.
   */
  async getContextBreakdown(
    hostRef: string,
    agent: string,
    chatId: string,
    hostRefs?: string[]
  ): Promise<ContextBreakdownResult> {
    const targetHostRef = String(hostRef || '').trim()
    if (!targetHostRef || !agent || !chatId) {
      throw new Error('hostRef, agent, and chatId are required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_SESSION_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.getContextBreakdown(rpc.token, targetHostRef, agent, chatId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('401') && message.toLowerCase().includes('missing token')) {
        console.warn(
          '[AppService] Context breakdown unavailable because the runtime rejected the session token.'
        )
        return { breakdown: null }
      }
      throw error
    }
  }

  /**
   * Lists the models selectable for a host's active provider plus the current
   * per-session selection (R2). With a chat it uses the same wake-capable
   * session scope as {@link getContextBreakdown}; without one it only reads, so
   * a suspended host stays down. Returns `null` when the host
   * predates the endpoint (404/501) so the UI hides the selector (R2.6 compat).
   */
  async getHostModels(
    hostRef: string,
    chatId: string,
    hostRefs?: string[]
  ): Promise<HostModelsResult | null> {
    const targetHostRef = String(hostRef || '').trim()
    // `chatId` is OPTIONAL here: the model list is host-level (allowlist), and a
    // brand-new chat has no id yet. When absent, the server returns the list with
    // `sessionModel: null` (R2 new-chat composer selector). Only the host is
    // required to resolve the token/route.
    const targetChatId = String(chatId || '').trim()
    if (!targetHostRef) {
      throw new Error('hostRef is required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const scopes = targetChatId ? HOST_SESSION_SCOPES : HOST_OBSERVABILITY_SCOPES.models
    const rpc = await this.issueRpcTokenForHostRefs(scopes, effectiveHostRefs)
    try {
      return await this.rpcClient.getHostModels(rpc.token, targetHostRef, targetChatId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('401') && message.toLowerCase().includes('missing token')) {
        console.warn(
          '[AppService] Host models unavailable because the runtime rejected the session token.'
        )
        return null
      }
      throw error
    }
  }

  /**
   * Sets the per-session model for a host (R2.3). Applies to the next task only.
   * Issues a token carrying the dedicated `host:model:write` scope. A model
   * outside the allowlist throws with the `model_not_allowed` token in the
   * message, which the renderer detects to show a targeted error.
   */
  async setHostModel(
    hostRef: string,
    chatId: string,
    model: string,
    hostRefs?: string[],
    expectedRevision?: number
  ): Promise<SetHostModelResult> {
    const targetHostRef = String(hostRef || '').trim()
    const targetModel = String(model || '').trim()
    if (!targetHostRef || !chatId || !targetModel) {
      throw new Error('hostRef, chatId, and model are required')
    }
    const effectiveHostRefs = hostRefs && hostRefs.length > 0 ? hostRefs : [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_MODEL_SCOPES, effectiveHostRefs)
    return this.rpcClient.setHostModel(
      rpc.token,
      targetHostRef,
      chatId,
      targetModel,
      expectedRevision
    )
  }

  /**
   * Spec 15 Fase B — propagates an explicit user rename to the server. Mints a
   * token carrying the dedicated, NON-wake `host:session:write` scope (see
   * {@link HOST_SESSION_TITLE_SCOPES}). The raw title is never logged. Errors
   * (404 missing/foreign/channel, 400 invalid, 403 access) throw so the renderer
   * can drive the pending-rename queue (§2.5); a bounded refresh-retry mirrors
   * {@link getHostStatus} for the 401/403-missing-scope token-lapse case.
   */
  async renameSession(
    hostRef: string,
    agent: string,
    chatId: string,
    title: string
  ): Promise<{ title: string }> {
    const targetHostRef = String(hostRef || '').trim()
    const targetAgent = String(agent || '').trim()
    const targetChatId = String(chatId || '').trim()
    if (!targetHostRef || !targetAgent || !targetChatId) {
      throw new Error('hostRef, agent, and chatId are required')
    }
    // A rename always targets exactly one host, so the write-scope token is minted
    // for that single hostRef only — never a caller-supplied fleet list, which would
    // widen an intentionally narrow token. (Unlike setHostModel, which is multi-host.)
    const effectiveHostRefs = [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_SESSION_TITLE_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.renameSession(
        rpc.token,
        targetHostRef,
        targetAgent,
        targetChatId,
        title
      )
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(
          HOST_SESSION_TITLE_SCOPES,
          effectiveHostRefs
        )
        return this.rpcClient.renameSession(
          retried.token,
          targetHostRef,
          targetAgent,
          targetChatId,
          title
        )
      }
      throw error
    }
  }

  /**
   * Stores the session approval mode. The token is scoped to this one host and
   * carries approve's scopes, approval-write plus wake, because the route
   * wakes like approve. A 400, 401 or 404 leaves the stored mode unchanged.
   * The renderer keeps the old label, except that a 404 for a chat whose
   * session row it has not seen holds the pick for the first send. Any other
   * failure is reconciled from the next session read.
   */
  async setApprovalMode(
    hostRef: string,
    agent: string,
    chatId: string,
    mode: ApprovalMode
  ): Promise<ApprovalModeResult> {
    const targetHostRef = String(hostRef || '').trim()
    const targetAgent = String(agent || '').trim()
    const targetChatId = String(chatId || '').trim()
    if (!targetHostRef || !targetAgent || !targetChatId) {
      throw new Error('hostRef, agent, and chatId are required')
    }
    if (mode !== 'manual' && mode !== 'auto' && mode !== 'allow_all') {
      throw new Error('mode must be manual, auto, or allow_all')
    }
    const effectiveHostRefs = [targetHostRef]
    const rpc = await this.issueRpcTokenForHostRefs(HOST_APPROVAL_MODE_SCOPES, effectiveHostRefs)
    try {
      return await this.rpcClient.setApprovalMode(
        rpc.token,
        targetHostRef,
        targetAgent,
        targetChatId,
        mode
      )
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(
          HOST_APPROVAL_MODE_SCOPES,
          effectiveHostRefs
        )
        return this.rpcClient.setApprovalMode(
          retried.token,
          targetHostRef,
          targetAgent,
          targetChatId,
          mode
        )
      }
      throw error
    }
  }

  getTokenMetadata(): TokenMetadata {
    const meta = this.rpcTokenManager.getMetadata()
    return {
      hasSession: Boolean(this.sessionToken),
      rpcTokenExpiresAtMs: meta.expiresAtMs,
      rpcScopes: meta.scopes,
      rpcHostRefs: meta.hostRefs,
    }
  }

  // ─── Sandbox UI ───────────────────────────────────────────────────

  /** Issues sandbox-ui RPC tokens in the session of this instant, the re-issue after a 401 included. */
  private sandboxUiRpcTokenIssuer() {
    const send = this.sessionSender()
    return () =>
      send(token =>
        this.rpcTokenManager.getOrIssue(token, SANDBOX_UI_VIEW_SCOPES, [
          SANDBOX_UI_HOST_REF_SENTINEL,
        ])
      )
  }

  /** Picker payload for the renderer's sandbox-ui app list. */
  async listSandboxUiApps(): Promise<{ apps: import('./rpcProxyClient.js').SandboxUiApp[] }> {
    const issueRpc = this.sandboxUiRpcTokenIssuer()
    const rpc = await issueRpc()
    try {
      return await this.rpcClient.listSandboxUiApps(rpc.token)
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await issueRpc()
        return this.rpcClient.listSandboxUiApps(retried.token)
      }
      throw error
    }
  }

  /**
   * Mint a per-recipe UI session cookie. Returns the raw Set-Cookie value
   * so the WebContentsView driver can install it into the per-recipe
   * Electron partition.
   */
  async mintSandboxUiSession(recipeNs: string, recipeName: string): Promise<{ setCookie: string }> {
    const ns = String(recipeNs || '').trim()
    const name = String(recipeName || '').trim()
    if (!ns || !name) throw new Error('recipeNs and recipeName are required')
    const issueRpc = this.sandboxUiRpcTokenIssuer()
    const rpc = await issueRpc()
    try {
      return await this.rpcClient.mintSandboxUiSession(rpc.token, ns, name)
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await issueRpc()
        return this.rpcClient.mintSandboxUiSession(retried.token, ns, name)
      }
      throw error
    }
  }

  /**
   * Embed clicked `clerum://oauth?clientId=…`. Fetch the provider authorize
   * URL via rpc-proxy and `shell.openExternal` it. The rest of the flow
   * runs in the OS browser; control-api's callback stores the grant and
   * bounces back to `clerum://oauth-completed`, which `main.ts` routes to
   * the active embed via `dispatchSandboxUiOauthCompleted`.
   *
   * When `background` is true (deep-link had `background=1`), a host-rendered
   * Electron confirm dialog is shown before opening the browser. If the user
   * cancels, the authorize flow is aborted.
   */
  async requestSandboxUiOauthAuthorize(
    recipeNs: string,
    recipeName: string,
    oauthClientId: string,
    background = false
  ): Promise<void> {
    const ns = String(recipeNs || '').trim()
    const name = String(recipeName || '').trim()
    const clientId = String(oauthClientId || '').trim()
    if (!ns || !name) throw new Error('recipeNs and recipeName are required')
    if (!clientId) throw new Error('oauthClientId is required')
    const sessionEpoch = this.sandboxUiSessionEpoch
    const issueRpc = this.sandboxUiRpcTokenIssuer()
    let rpc = await issueRpc()
    let result: { authorizeUrl: string }
    try {
      result = await this.rpcClient.requestSandboxUiOauthAuthorizeUrl(
        rpc.token,
        ns,
        name,
        clientId,
        background
      )
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        rpc = await issueRpc()
        result = await this.rpcClient.requestSandboxUiOauthAuthorizeUrl(
          rpc.token,
          ns,
          name,
          clientId,
          background
        )
      } else {
        throw error
      }
    }
    // The authorize URL binds the grant to the session that fetched it; never
    // hand it to the browser once that session is gone.
    this.assertSandboxUiSessionEpoch(sessionEpoch)
    if (background) {
      const { dialog, BrowserWindow } = await import('electron')
      const win = BrowserWindow.getFocusedWindow() ?? undefined
      const opts = {
        type: 'question' as const,
        buttons: ['Cancel', 'Allow background access'],
        defaultId: 1,
        cancelId: 0,
        message: `Allow "${name}" to use your account in the background?`,
        detail:
          'The plugin will be able to act on your behalf even when you are not using it, until you disconnect it from Connected accounts.',
      }
      const result = win
        ? await dialog.showMessageBox(win, opts)
        : await dialog.showMessageBox(opts)
      if (result.response !== 1) return
      this.assertSandboxUiSessionEpoch(sessionEpoch)
    }
    await openExternalDataUrl(result.authorizeUrl, { requireHttps: true })
  }

  /**
   * U5 (mcp-oauth reactive consent) — the renderer's "Connect <server>" button.
   * A tool-call against an OAuth mcp-server suspended the task with
   * `connect_required`; this fetches a fresh provider authorize URL via rpc-proxy
   * and `shell.openExternal`s it. The rest of the flow runs in the OS browser;
   * control-api's callback stores the grant and bounces back to
   * `clerum://oauth-completed?…&source=mcp`, which `main.ts` routes to the
   * renderer to resume the suspended task (NOT the sandbox-ui embed).
   *
   * Analogous to `requestSandboxUiOauthAuthorize`, but keyed by `mcpServerName`
   * (never a recipe) and host-bound to the suspended conversation's `hostRef`
   * (RPC tokens require ≥1 hostRef; the user has access to the host they are
   * chatting in). `userId` is derived by rpc-proxy from `auth.sub`, never sent.
   */
  async requestMcpOauthAuthorize(
    mcpServerName: string,
    hostRef: string,
    contextId?: string,
    // Proactive panel (spec 11 U3/D-4): when the connector is `oauth-context`
    // ("shared by the team"), authorizing affects the WHOLE Context, so the
    // panel asks main to show an explicit confirm dialog first. The reactive
    // U5 path never sets this, so its behavior is byte-identical.
    options?: { confirmShared?: boolean }
  ): Promise<void> {
    const server = String(mcpServerName || '').trim()
    const targetHostRef = String(hostRef || '').trim()
    if (!server) throw new Error('mcpServerName is required')
    if (!targetHostRef) throw new Error('hostRef is required')
    const sessionEpoch = this.sandboxUiSessionEpoch
    const ctx = contextId ? String(contextId).trim() || undefined : undefined
    if (options?.confirmShared) {
      const confirmed = await this.confirmSharedConnectorAction('connect', server)
      if (!confirmed) return
    }
    let rpc = await this.issueRpcTokenForHostRefs(MCP_SERVER_INVOKE_SCOPES, [targetHostRef])
    let result: { authorizeUrl: string }
    try {
      result = await this.rpcClient.requestMcpOauthAuthorizeUrl(rpc.token, server, ctx)
    } catch (error) {
      // §4.5-7: a 401/expired-scope means the 300s RPC token lapsed; clear the
      // cache, re-mint (same hostRef) and retry once. Every 401/403-missing-scope
      // on this route is emitted by rpc-proxy's auth middleware BEFORE any grant
      // mutation, so a retried error is always a pre-effect rejection — the
      // authorize-url mint is idempotent regardless.
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        rpc = await this.issueRpcTokenForHostRefs(MCP_SERVER_INVOKE_SCOPES, [targetHostRef])
        result = await this.rpcClient.requestMcpOauthAuthorizeUrl(rpc.token, server, ctx)
      } else {
        throw error
      }
    }
    // The authorize URL binds the grant to the session that fetched it.
    this.assertSandboxUiSessionEpoch(sessionEpoch)
    await openExternalDataUrl(result.authorizeUrl, { requireHttps: true })
  }

  /**
   * Proactive connectors read-model (spec 11 U2). Returns the user's agent fleet
   * with each connector classified tri-state (`authorized`/`requires_setup`/
   * `no_oauth`). Host refs come from the access catalog purely to mint the
   * `mcp:servers:list` RPC token (rpc-proxy derives the userId from `auth.sub`
   * and enumerates agents server-side). Retry-after-refresh mirrors
   * {@link listAccessibleMcpServers}.
   */
  async getConnectors(): Promise<RpcConnectorsResult> {
    const send = this.sessionSender()
    const catalog = await this.getAccessCatalog()
    const hostRefs = AppService.dedupe(
      (catalog.agentNames || []).map(name => String(name || '').trim()).filter(Boolean)
    )
    if (!hostRefs.length) {
      const me = this.me ?? (await send(token => this.authClient.getMe(token), { asksMe: true }))
      this.me = me
      return { userId: me.id, agents: [] }
    }
    const rpc = await this.issueRpcTokenForHostRefs(MCP_SERVERS_LIST_SCOPES, hostRefs)
    try {
      return await this.rpcClient.getConnectors(rpc.token)
    } catch (error) {
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        const retried = await this.issueRpcTokenForHostRefs(MCP_SERVERS_LIST_SCOPES, hostRefs)
        return this.rpcClient.getConnectors(retried.token)
      }
      throw error
    }
  }

  /**
   * Disconnect (revoke) an mcp-server's OAuth grant from the proactive panel
   * (spec 11 U4). Host-bound to the agent whose row triggered it (RPC tokens
   * require ≥1 hostRef; `mcp:server:invoke`, same as connect). Disconnect is
   * destructive, so it ALWAYS asks for explicit confirmation via a native
   * dialog (D-4); for an `oauth-context` connector the copy names the team-wide
   * blast radius. `userId` is derived by rpc-proxy from `auth.sub`, never sent.
   * Resolves `{ confirmed:false }` when the user cancels (nothing was revoked).
   */
  async disconnectMcpServer(
    mcpServerName: string,
    hostRef: string,
    contextId?: string,
    options?: { shared?: boolean }
  ): Promise<{ confirmed: boolean }> {
    const server = String(mcpServerName || '').trim()
    const targetHostRef = String(hostRef || '').trim()
    if (!server) throw new Error('mcpServerName is required')
    if (!targetHostRef) throw new Error('hostRef is required')
    const ctx = contextId ? String(contextId).trim() || undefined : undefined
    const confirmed = await this.confirmSharedConnectorAction(
      'disconnect',
      server,
      Boolean(options?.shared)
    )
    if (!confirmed) return { confirmed: false }
    let rpc = await this.issueRpcTokenForHostRefs(MCP_SERVER_INVOKE_SCOPES, [targetHostRef])
    try {
      await this.rpcClient.deleteMcpOauthGrant(rpc.token, server, ctx)
    } catch (error) {
      // The DELETE is idempotent and rpc-proxy emits every 401/403-missing-scope
      // from its auth middleware BEFORE the upstream call, so a retried error is
      // always a pre-effect rejection — safe to re-mint (same hostRef) and retry.
      if (AppService.shouldRefreshRpcToken(error)) {
        this.rpcTokenManager.clear()
        rpc = await this.issueRpcTokenForHostRefs(MCP_SERVER_INVOKE_SCOPES, [targetHostRef])
        await this.rpcClient.deleteMcpOauthGrant(rpc.token, server, ctx)
      } else {
        throw error
      }
    }
    return { confirmed: true }
  }

  /**
   * Native confirmation dialog for a connector action whose effect is either
   * destructive (any disconnect) or team-wide (`oauth-context`). Mirrors the
   * background-consent dialog of {@link requestSandboxUiOauthAuthorize}. The
   * `shared` copy names the Context blast radius; every disconnect carries the
   * revocation-latency note (D-5 — no immediate push; eviction is by idle
   * timeout). Returns true iff the user confirmed
   * and is still signed in, in the same environment.
   */
  private async confirmSharedConnectorAction(
    action: 'connect' | 'disconnect',
    server: string,
    shared = true
  ): Promise<boolean> {
    const { dialog, BrowserWindow } = await import('electron')
    const win = BrowserWindow.getFocusedWindow() ?? undefined
    const verb = action === 'connect' ? 'Connect' : 'Disconnect'
    // Revocation is NOT immediate and — critically — has no fixed upper bound for
    // the shared (oauth-context) flavor: SHARED partitions are exempt from the
    // 15-min idle eviction (mcp-host), so a live session ends only on the next
    // grant-revocation sweep, which is fail-open. Don't promise "a few minutes".
    const latencyNote =
      action === 'disconnect'
        ? ' It is not immediate — active sessions end on the next revocation sweep.'
        : ''
    const message = shared ? `${verb} "${server}" for the whole team?` : `${verb} "${server}"?`
    const detail = shared
      ? action === 'connect'
        ? `This connector is shared by the team. Authorizing it connects every agent in this context on your behalf.${latencyNote}`
        : `This connector is shared by the team. Disconnecting removes access for every agent in this context.${latencyNote}`
      : `This removes your authorization for this connector.${latencyNote}`
    const opts = {
      type: (action === 'disconnect' ? 'warning' : 'question') as 'warning' | 'question',
      buttons: ['Cancel', verb],
      // Disconnect is destructive: default to Cancel (0) so a stray Enter does
      // NOT revoke. Connect is additive, so its default stays on the action (1).
      defaultId: action === 'disconnect' ? 0 : 1,
      cancelId: 0,
      message,
      detail,
    }
    const askedBy = this.getCachedUserId()
    const askedIn = getActiveEnvKey()
    const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    // The dialog outlives a session, and what follows would go out as whoever is signed in by now.
    if (this.getCachedUserId() !== askedBy || getActiveEnvKey() !== askedIn) return false
    return result.response === 1
  }

  /**
   * Open the sandbox-ui WebContentsView. Mints a session cookie, installs it
   * into the per-recipe Electron partition, and mounts a single embedded
   * view at the bounds the renderer reserved.
   *
   * Only one sandbox-ui view exists at a time across the desktop app —
   * re-opening recipe B while A is up tears down A first, before B's session
   * is minted, so a failed open leaves no view at all. This keeps memory + GPU
   * usage bounded and avoids accidental cross-recipe focus / cookie-jar
   * mixups.
   */
  openSandboxUi(args: {
    /** Names the view this open mounts in every event about it. */
    launchId: string
    recipeNs: string
    recipeName: string
    title?: string
    defaultPath?: string
    routePath?: string
    bounds: import('./sandboxUiDriver.js').SandboxUiBounds
    parentWindow: import('electron').BrowserWindow
    /** Exactly once per view this open mounts, even if the open then rejects. */
    onReleased?: (event: import('./sandboxUiDriver.js').SandboxUiReleasedEvent) => void
    onRefreshError?: (message: string) => void
    /** A refresh succeeded after `onRefreshError` reported that it had given up. */
    onRefreshRecovered?: () => void
    onOauthError?: (message: string) => void
    onTitleChanged?: (title: string) => void
  }): Promise<void> {
    // Captured at request time, not when the queue reaches it: an open asked for
    // under one session must not run under the next one. Enqueued synchronously:
    // a close for this launch sent right after it must find it ahead in the queue.
    const sessionEpoch = this.sandboxUiSessionEpoch
    return this.enqueueSandboxUiLifecycle(() => this.openSandboxUiNow(args, sessionEpoch))
  }

  private async openSandboxUiNow(
    args: Parameters<AppService['openSandboxUi']>[0],
    sessionEpoch: number
  ): Promise<void> {
    const recipeNs = String(args.recipeNs || '').trim()
    const recipeName = String(args.recipeName || '').trim()
    if (!recipeNs || !recipeName) throw new Error('recipeNs and recipeName are required')
    this.sandboxUiGeneration += 1
    // An open replaces the current view whatever its outcome, so the outgoing
    // view goes BEFORE the network mint: a failed mint must not leave it
    // painted (with its refresh loop still minting) after the renderer has been
    // told the open failed. Failure is reported only by the rejection.
    await this.teardownSandboxUiView('replaced')
    try {
      await this.mintAndMountSandboxUiView(args, recipeNs, recipeName, sessionEpoch)
    } catch (error) {
      // Only this open's own view, never one another launch owns; its release
      // goes out before the rejection. `open_failed` tells the renderer that
      // rejection is on its way, so it reports the failure instead of an
      // abandoned launch; a session that ended meanwhile is the real cause.
      const reason = this.sandboxUiSessionEpoch === sessionEpoch ? 'open_failed' : 'session'
      await this.teardownSandboxUiView(reason, args.launchId)
      throw error
    }
  }

  private async mintAndMountSandboxUiView(
    args: Parameters<AppService['openSandboxUi']>[0],
    recipeNs: string,
    recipeName: string,
    sessionEpoch: number
  ): Promise<void> {
    // The close queued by a session clear only runs after this open settles, so
    // the open itself must refuse to install the cleared session's cookie or
    // attach a view for it.
    this.assertSandboxUiSessionEpoch(sessionEpoch)
    const mintedAt = Date.now()
    const { setCookie } = await this.mintSandboxUiSession(recipeNs, recipeName)
    this.assertSandboxUiSessionEpoch(sessionEpoch)
    const driver = await import('./sandboxUiDriver.js')
    const refreshModule = await import('./sandboxUiSessionRefresh.js')
    this.assertSandboxUiSessionEpoch(sessionEpoch)
    await driver.mountSandboxUiView({
      recipeNs,
      recipeName,
      setCookie,
      rpcProxyUrl: this.getEffectiveRpcProxyBaseUrl(),
      defaultPath: args.defaultPath,
      routePath: args.routePath,
      parentWindow: args.parentWindow,
      bounds: args.bounds,
      launchId: args.launchId,
      onReleased: args.onReleased,
      // A teardown main did not ask for (crash, parent window closed) skips
      // `teardownSandboxUiView`, so its cleanup runs here.
      onClosed: () => {
        // Cancel refresh first so the timer doesn't keep firing against a
        // partition we're about to evict on the next mount.
        refreshModule.cancelSandboxUiRefresh()
        // Unpin before anything else can observe a dead surface as pinned:
        // per-mount SDK state (session denials, prompt budget, rate budget)
        // dies with the mount.
        tryGetPluginSdkRuntime()?.unpinAllSandboxUiSurfaces()
      },
      onGfsOpen: uri => {
        const active = tryGetPluginSdkRuntime()
        const surface = driver.getActiveSandboxUi()
        if (!active || !surface) return
        void active.openGfsResourceFromNavigation(surface.webContentsId, uri)
      },
      onTitleChanged: args.onTitleChanged,
      onUnauthorizedNavigation: webContentsId => {
        refreshModule.handleSandboxUiUnauthorizedNavigation(webContentsId)
      },
      onOauthAuthorize: (oauthClientId, background) => {
        void this.requestSandboxUiOauthAuthorize(
          recipeNs,
          recipeName,
          oauthClientId,
          background
        ).catch(err => {
          const message = err instanceof Error ? err.message : String(err)
          console.warn('[SandboxUI] oauth authorize-url fetch failed:', message)
          args.onOauthError?.(message)
        })
      },
      isCurrent: () => this.sandboxUiSessionEpoch === sessionEpoch,
    })
    this.assertSandboxUiSessionEpoch(sessionEpoch)
    const activeView = driver.getActiveSandboxUi()
    if (!activeView || activeView.launchId !== args.launchId) {
      // The view died before the open finished (its renderer crashed, its
      // window closed). An open resolves only when it leaves its view mounted,
      // and its refresh loop must not attach to whatever is active now.
      throw new Error('The app view closed before it finished opening')
    }
    // Pin the surface so the SDK broker can derive this plugin's identity from
    // `webContents.id` — the plugin never asserts who it is.
    tryGetPluginSdkRuntime()?.pinSandboxUiSurface({
      pluginId: activeView.appRef,
      pluginTitle: String(args.title || '').trim() || recipeName,
      webContentsId: activeView.webContentsId,
      generation: this.sandboxUiGeneration,
    })
    refreshModule.startSandboxUiRefresh({
      recipeNs,
      recipeName,
      webContentsId: activeView.webContentsId,
      parentWindow: args.parentWindow,
      mintedAt,
      // A refresh minted before a session clear can land before the queued
      // close cancels this loop. Rejecting fails the attempt without writing
      // the cleared session's cookie, and any retry before the close runs is
      // refused before it reaches rpc-proxy, so the next session's token never
      // mints for this view. The user has nothing to act on, so it is not
      // reported.
      refresh: async (ns, name) => {
        this.assertSandboxUiSessionEpoch(sessionEpoch)
        return this.mintSandboxUiSession(ns, name)
      },
      installCookie: async setCookieValue => {
        this.assertSandboxUiSessionEpoch(sessionEpoch)
        await driver.installSandboxUiCookie(setCookieValue)
      },
      reload: () => {
        if (driver.getActiveSandboxUi()?.webContentsId !== activeView.webContentsId) return
        driver.reloadActiveSandboxUiView()
      },
      onError: err => {
        if (this.sandboxUiSessionEpoch !== sessionEpoch) return
        args.onRefreshError?.(err instanceof Error ? err.message : String(err))
      },
      onRecovered: () => {
        if (this.sandboxUiSessionEpoch !== sessionEpoch) return
        args.onRefreshRecovered?.()
      },
    })
  }

  /**
   * With a `launchId`, closes the view only if that launch still owns it: a
   * close that arrives after its view was replaced must not take down the
   * replacement. Without one, closes whatever is live; only main's own callers
   * (session change, renderer replaced) do that, the renderer must always name
   * its launch. Enqueued synchronously, like `openSandboxUi`.
   */
  closeSandboxUi(
    options: {
      launchId?: string
      reason?: import('./sandboxUiDriver.js').SandboxUiReleaseReason
    } = {}
  ): Promise<void> {
    return this.enqueueSandboxUiLifecycle(() =>
      this.teardownSandboxUiView(options.reason ?? 'closed', options.launchId)
    )
  }

  /**
   * Reloads the document of the view `launchId` owns, in place: same view, same
   * session cookie, same refresh loop, so nothing is minted. Enqueued
   * synchronously like `openSandboxUi`, so it acts on the view the queue holds
   * when it gets there; a launch that no longer owns the view reloads nothing.
   */
  reloadSandboxUi(options: { launchId: string }): Promise<void> {
    return this.enqueueSandboxUiLifecycle(async () => {
      const driver = await import('./sandboxUiDriver.js')
      if (driver.getActiveSandboxUi()?.launchId !== options.launchId) return
      driver.reloadActiveSandboxUiView()
    })
  }

  private async teardownSandboxUiView(
    reason: import('./sandboxUiDriver.js').SandboxUiReleaseReason,
    onlyLaunchId?: string
  ): Promise<void> {
    const driver = await import('./sandboxUiDriver.js')
    const refreshModule = await import('./sandboxUiSessionRefresh.js')
    if (onlyLaunchId !== undefined && driver.getActiveSandboxUi()?.launchId !== onlyLaunchId) {
      return
    }
    // Neither must keep the view from being unmounted and released.
    try {
      refreshModule.cancelSandboxUiRefresh()
    } catch (error) {
      console.error('[SandboxUI] Could not cancel the session refresh of a closing view:', error)
    }
    try {
      tryGetPluginSdkRuntime()?.unpinAllSandboxUiSurfaces()
    } catch (error) {
      console.error('[SandboxUI] Could not unpin the surfaces of a closing view:', error)
    }
    await driver.unmountSandboxUiView(reason)
  }

  async createSandboxUiDeepLink(teamId?: string): Promise<{ url: string }> {
    return this.withNativeAuthEnvironmentCommit(async () => {
      this.assertSession()
      if (!this.me) throw new Error('Not authenticated')
      const environmentBinding = this.captureAuthEnvironmentBinding()
      const driver = await import('./sandboxUiDriver.js')
      const { buildSandboxUiWebLink } = await import('./sandboxUiDeepLinks.js')
      const location = driver.getActiveSandboxUiLocation()
      if (!location) throw new Error('No app is currently open')
      const profileUiBaseUrl = getActiveDeploymentProfileUiBaseUrl(getDiscoveredProfileUiOrigin())
      this.assertAuthEnvironmentBinding(environmentBinding)
      return {
        url: buildSandboxUiWebLink(profileUiBaseUrl, {
          ...location,
          teamId: String(teamId || '').trim() || undefined,
        }),
      }
    })
  }

  async createGfsResourceDeepLink(uri: string): Promise<{ url: string }> {
    return this.withNativeAuthEnvironmentCommit(async () => {
      this.assertSession()
      if (!this.me) throw new Error('Not authenticated')
      const environmentBinding = this.captureAuthEnvironmentBinding()
      const { buildGfsResourceWebLink, normalizeGfsResourceUri } =
        await import('@clerum/desktop-app-links')
      const canonicalUri = normalizeGfsResourceUri(uri)
      if (!canonicalUri) throw new Error('Cannot create a deep link for this resource')
      const profileUiBaseUrl = getActiveDeploymentProfileUiBaseUrl(getDiscoveredProfileUiOrigin())
      this.assertAuthEnvironmentBinding(environmentBinding)
      return { url: buildGfsResourceWebLink(profileUiBaseUrl, canonicalUri) }
    })
  }

  async setSandboxUiBounds(bounds: import('./sandboxUiDriver.js').SandboxUiBounds): Promise<void> {
    const { setSandboxUiBounds } = await import('./sandboxUiDriver.js')
    setSandboxUiBounds(bounds)
  }

  async setSandboxUiVisible(visible: boolean): Promise<void> {
    const { setSandboxUiVisible } = await import('./sandboxUiDriver.js')
    setSandboxUiVisible(visible)
  }

  /** Hide only the sandbox view that still belongs to the requesting plugin mount. */
  async hideSandboxUiForPluginMount(mount: PinnedPluginSurface): Promise<boolean> {
    if (mount.surface !== 'sandbox-ui-embed') return false
    const { setSandboxUiVisibleForWebContents } = await import('./sandboxUiDriver.js')
    if (resolvePluginSurface(mount.webContentsId) !== mount) return false
    return setSandboxUiVisibleForWebContents(mount.webContentsId, false)
  }

  async captureSandboxUiPreview(): Promise<string | null> {
    const { captureSandboxUiPreview } = await import('./sandboxUiDriver.js')
    return captureSandboxUiPreview()
  }

  async findInActiveSandboxUi(
    query: string,
    operation: import('./sandboxUiDriver.js').SandboxUiFindOperation,
    clientRequestId: number,
    onResult: (result: import('./sandboxUiDriver.js').SandboxUiFindResult) => void
  ): Promise<import('./sandboxUiDriver.js').SandboxUiFindStartResult> {
    const { findInActiveSandboxUi } = await import('./sandboxUiDriver.js')
    return findInActiveSandboxUi(query, operation, clientRequestId, onResult)
  }

  async stopActiveSandboxUiFind(): Promise<void> {
    const { stopActiveSandboxUiFind } = await import('./sandboxUiDriver.js')
    stopActiveSandboxUiFind()
  }

  async focusActiveSandboxUi(): Promise<boolean> {
    const { focusActiveSandboxUi } = await import('./sandboxUiDriver.js')
    return focusActiveSandboxUi()
  }

  /**
   * Embed-side refresh request. The IPC layer hands us the sender's
   * `webContents.id`; we delegate to the refresh module which gates the
   * call by the pinning map and per-view rate-limit.
   */
  async requestSandboxUiRefresh(senderId: number): Promise<void> {
    const refreshModule = await import('./sandboxUiSessionRefresh.js')
    await refreshModule.handleEmbedRefreshRequest(senderId)
  }

  async listContextSharedFilesystems(
    contextId: string
  ): Promise<{ items: ContextSharedFilesystemSummary[] }> {
    if (!contextId.trim()) throw new Error('contextId is required')
    try {
      return await this.sendWithSession(token =>
        this.sharedFilesClient.listAttached(token, contextId.trim())
      )
    } catch (error) {
      if (AppService.isForbiddenSharedFilesListError(error)) {
        return { items: [] }
      }
      throw error
    }
  }

  async listSharedFilesystemDirectory(
    contextId: string,
    sfsName: string,
    relPath: string
  ): Promise<SharedFileListResult> {
    if (!contextId.trim()) throw new Error('contextId is required')
    if (!sfsName.trim()) throw new Error('sfsName is required')
    return this.sendWithSession(token =>
      this.sharedFilesClient.listDirectory(token, contextId.trim(), sfsName.trim(), relPath)
    )
  }

  async downloadSharedFile(
    contextId: string,
    sfsName: string,
    relPath: string
  ): Promise<{ bytes: Buffer; filename: string; contentType: string | null }> {
    if (!contextId.trim()) throw new Error('contextId is required')
    if (!sfsName.trim()) throw new Error('sfsName is required')
    if (!relPath.trim()) throw new Error('relPath is required')
    return this.sendWithSession(token =>
      this.sharedFilesClient.downloadFile(token, contextId.trim(), sfsName.trim(), relPath)
    )
  }
}
