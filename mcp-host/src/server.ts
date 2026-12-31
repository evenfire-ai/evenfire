/**
 * HTTP server for receiving messages from channel-reader.
 *
 * Routing and authz are split into dedicated modules under src/server/.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'
import { register } from 'prom-client'
import { HOST_EDGE_RPC_PROXY_ROUTE_SCOPES } from '@clerum/action-context-contracts'
import { readOpenedArtifactBuffer, redactArtifactForDelivery } from './artifacts/artifactBytes'
import type { ArtifactSecretEntry } from './artifacts/artifactRedaction'
import './internalTools/gfsDownloadMetrics'
import type { RuntimeLifecycleGate } from './lifecycle/statelessHeartbeat'
import { logger } from './logger'
import './mcp/catalogBootstrapMetrics'
import './mcp/statusHeartbeatMetrics'
import './observability/processMetrics'
import { requireScope } from './server/authMiddleware'
import {
  getRuntimeCallerContext,
  runtimeActionTargetMatches,
  runtimeEdgeGuard,
} from './server/edgeRuntimeAuth'
import { getAllowedOrigins, json } from './server/httpUtils'
import {
  handleActivityRoute,
  handleActivityStreamRoute,
  handleApprovalRoute,
  handleChannelAttachmentIngestRoute,
  handleCompactionRoute,
  handleContextBreakdownRoute,
  handleCronResultAckRoute,
  handleCronResultsRoute,
  handleMessageRoute,
  handleModelsListRoute,
  handleProgressStreamRoute,
  handleProviderMessageAuthorizationRoute,
  handleProviderWorkflowApprovalDecisionRoute,
  handleProviderWorkflowApprovalResolveRoute,
  handleProviderWorkflowResultRequestRoute,
  handleSessionMessagesRoute,
  handleSessionSearchRoute,
  handleSessionsListRoute,
  handleSetApprovalModeRoute,
  handleSetModelRoute,
  handleSetTitleRoute,
  handleSlackContextSendersRoute,
  handleStatusRoute,
  handleTaskResultRoute,
  handleTeamsContextSendersRoute,
  handleTelegramWorkflowApprovalVerificationRoute,
  handleWorkflowApprovalMediumEnrollmentRoute,
  handleWorkflowApprovalNotificationClaimRoute,
  handleWorkflowApprovalNotificationTerminalRoute,
  runtimeApiInfo,
} from './server/routes'
import { sessionSearchAuthority } from './server/sessionSearchAuth'
import type {
  ActivitySnapshotHandler,
  ActivityStreamCheckpointHandler,
  ActivityStreamHandler,
  ApprovalHandler,
  CancelHandler,
  ChannelAttachmentIngestHandler,
  CompactionHandler,
  ContextBreakdownHandler,
  CronResultAckHandler,
  CronResultsHandler,
  MessageHandler,
  ModelsListHandler,
  ProgressStreamHandler,
  ProviderMessageAuthorizationHandler,
  ProviderWorkflowApprovalDecisionHandler,
  ProviderWorkflowApprovalResolveHandler,
  ProviderWorkflowResultRequestHandler,
  SessionMessagesHandler,
  SessionSearchHandler,
  SessionsListHandler,
  SetApprovalModeHandler,
  SetModelHandler,
  SetTitleHandler,
  SlackContextSendersHandler,
  StatusHandler,
  TaskResultHandler,
  TeamsContextSendersHandler,
  TelegramWorkflowApprovalVerificationHandler,
  WorkflowApprovalMediumEnrollmentHandler,
  WorkflowApprovalNotificationClaimHandler,
  WorkflowApprovalNotificationTerminalHandler,
} from './server/types'
import {
  ArtifactPathError,
  type OpenedArtifactFile,
  openExistingArtifactFile,
  resolveExistingArtifactFile,
} from './workflow/artifactPaths'
import { isInternalWorkflowArtifactName } from './workflow/mcpHostJwtState'
import { runtimeAuthHealthSnapshot } from './workflow/runtimeAuthHealth'
import { createWorkflowRouter } from './workflow/workflowRouter'
import { WorkflowService } from './workflow/workflowService'
import type { CallerOutputLookup } from './workspace/callerOutputs'

export type {
  ActivitySnapshotVisibility,
  HostActivityEvent,
  HostActivitySnapshotResponse,
  IncomingMessage,
  MessageResponse,
  ProviderMessageAuthorization,
  ProviderMessageAuthorizationResult,
  StatusResponse,
  ProviderWorkflowApprovalDecision,
  ProviderWorkflowApprovalResolve,
  ProviderWorkflowResultRequest,
  TelegramWorkflowApprovalVerification,
  WorkflowApprovalNotificationClaim,
  WorkflowApprovalNotificationDelivery,
  WorkflowApprovalMediumEnrollment,
  WorkflowApprovalNotificationMedium,
  WorkflowApprovalNotificationTerminal,
  RuntimeCallerContext,
  MessageHandler,
  StatusHandler,
  ActivitySnapshotHandler,
  ActivityStreamCheckpointHandler,
  ActivityStreamHandler,
  ApprovalHandler,
  ChannelAttachmentIngestError,
  ChannelAttachmentIngestHandler,
  ChannelAttachmentIngestMetadataV1,
  ChannelAttachmentIngestResponse,
  ChannelAttachmentReceiptV1,
  ProviderMessageAuthorizationHandler,
  ProviderWorkflowApprovalDecisionHandler,
  ProviderWorkflowApprovalResolveHandler,
  TelegramWorkflowApprovalVerificationHandler,
  WorkflowApprovalNotificationClaimHandler,
  WorkflowApprovalNotificationTerminalHandler,
  TaskResultHandler,
  CronResultsHandler,
  CronResultAckHandler,
  ProgressStreamHandler,
  CancelHandler,
  CancelResult,
  SessionsListHandler,
  SessionMessagesHandler,
  ContextBreakdownHandler,
  SessionSearchHandler,
  SessionSearchRequest,
  SessionSearchResponse,
  SetModelResult,
  SetTitleResult,
} from './server/types'

/** A caller's generated files cannot be reached safely; no other folder is used instead. */
const ARTIFACT_STORE_UNAVAILABLE = {
  error: 'Generated files are unavailable right now',
  code: 'artifact_store_unavailable',
} as const

/**
 * Body budgets for chat payloads carrying base64 attachments.
 *
 * Intentional mirror of `rpc-proxy/src/middleware/chatJsonBody.ts`: rpc-proxy
 * has no dependency on any @clerum package, so the two services cannot share
 * one source without a new package. Both copies must change together.
 *
 *   - MAX_CHAT_BODY_BYTES stays 24MiB so one exceptional 16MiB 2048 PNG
 *     (~21.3MiB base64) still fits with ~2.7MiB left for the rest of the body;
 *     that remainder also counts against the 6MiB non-image share. Every other
 *     route keeps the 10mb ordinary JSON cap (see the parsers below).
 *   - MAX_NON_IMAGE_BODY_BYTES bounds that same body MINUS credited image
 *     base64 (16MiB per image, at most 20 images / 16MiB total) and MINUS
 *     credited file base64. Usual product target remains 5 / 9 / 14 MiB at
 *     2048 px.
 *   - `kind:'file'` attachments have their own quota (issue #678): a file with
 *     the exact composer wire shape is credited up to 11MiB decoded each,
 *     20 files and 16MiB of base64 in total, and a qualifying file that breaks
 *     the count or the total rejects the request. The text, the JSON envelope
 *     and the non-base64 fields of each file entry stay in the 6MiB share, and
 *     a file without the wire shape is charged there in full. The 11MiB
 *     matches the CLERUM_ATTACHMENT_FILE_MAX_BYTES default, so admission can
 *     still answer FILE_ATTACHMENT_TOO_LARGE for a lowered override.
 */
const MAX_CHAT_BODY_BYTES = 24 * 1024 * 1024
const MAX_NON_IMAGE_BODY_BYTES = 6 * 1024 * 1024
const MAX_CHAT_IMAGES = 20
const MAX_IMAGE_DECODED_BYTES = 16 * 1024 * 1024
const MAX_IMAGE_DECODED_BYTES_TOTAL = 16 * 1024 * 1024
const MAX_CHAT_FILES = 20
const MAX_FILE_DECODED_BYTES = 11 * 1024 * 1024
const MAX_FILE_BASE64_BYTES_TOTAL = 16 * 1024 * 1024
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff])

/** Base64 alphabet value of one character, or null when it is not a base64 char. */
function base64SextetValue(char: string): number | null {
  const code = char.charCodeAt(0)
  if (code >= 0x41 && code <= 0x5a) return code - 0x41
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52
  if (code === 0x2b) return 62
  if (code === 0x2f) return 63
  return null
}

/**
 * Decoded byte length of a base64 payload, or null when it is not canonical.
 *
 * '=' padding makes the final group carry fewer bits than it encodes, so the
 * unused low bits of that group's last sextet must be zero (RFC 4648 §3.5). A
 * payload padding a non-zero tail still decodes in a permissive decoder, but it
 * is not the canonical encoding of its bytes: accepting it would let a caller
 * park arbitrary unused bytes inside the base64 length that the body budget is
 * asked to credit.
 */
function decodedBase64Bytes(dataBase64: string): number | null {
  if (dataBase64.length === 0 || dataBase64.length % 4 !== 0) return null
  if (!BASE64_RE.test(dataBase64)) return null
  const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0
  if (padding > 0) {
    const lastSextet = base64SextetValue(dataBase64[dataBase64.length - 1 - padding] ?? '')
    if (lastSextet === null) return null
    if (padding === 1 && (lastSextet & 0b11) !== 0) return null
    if (padding === 2 && (lastSextet & 0b1111) !== 0) return null
  }
  // A 4-char group decodes to 3 bytes, the pad chars each drop one byte.
  return (dataBase64.length / 4) * 3 - padding
}

/**
 * Byte length of the base64 that counts against the documented image budget.
 * Only attachments with the exact wire shape the composer produces qualify:
 * `kind: 'image'`, `encoding: 'base64'`, a PNG/JPEG MIME type, canonical
 * base64 whose leading bytes are that image's signature, and at most 16MiB
 * decoded each within a 20-image / 16MiB total budget. A 21st qualifying
 * image, and a qualifying image that would push the decoded total over 16MiB,
 * are fail-loud rather than charged as text. Anything else is charged to the
 * non-image budget, so a claim cannot be smuggled through by mislabelling a
 * payload.
 */
function inspectChatImageBudget(body: unknown): {
  creditedBase64: number
  rejectImages: boolean
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { creditedBase64: 0, rejectImages: false }
  }
  const attachments = (body as { attachments?: unknown }).attachments
  if (!Array.isArray(attachments)) return { creditedBase64: 0, rejectImages: false }

  let credited = 0
  let decodedTotal = 0
  let counted = 0
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue
    const candidate = attachment as {
      kind?: unknown
      encoding?: unknown
      mimeType?: unknown
      dataBase64?: unknown
    }
    if (candidate.kind !== 'image' || candidate.encoding !== 'base64') continue
    const mimeType = typeof candidate.mimeType === 'string' ? candidate.mimeType : ''
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') continue
    const dataBase64 = typeof candidate.dataBase64 === 'string' ? candidate.dataBase64 : ''
    const decoded = decodedBase64Bytes(dataBase64)
    if (decoded === null || decoded <= 0 || decoded > MAX_IMAGE_DECODED_BYTES) continue
    const signature = Buffer.from(dataBase64.slice(0, 16), 'base64')
    const matchesSignature =
      mimeType === 'image/png'
        ? signature.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
        : signature.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)
    if (!matchesSignature) continue
    if (counted >= MAX_CHAT_IMAGES || decodedTotal + decoded > MAX_IMAGE_DECODED_BYTES_TOTAL) {
      return { creditedBase64: credited, rejectImages: true }
    }
    credited += dataBase64.length
    decodedTotal += decoded
    counted += 1
  }
  return { creditedBase64: credited, rejectImages: false }
}

/**
 * Byte length of the base64 that counts against the file quota. Only a
 * `kind:'file'` attachment with the exact wire shape the composer produces
 * qualifies: `encoding: 'base64'`, a non-empty file name, a sha256 digest of
 * 64 lowercase hex characters, canonical non-empty base64 of at most 11MiB
 * decoded, within a 20-file / 16MiB-of-base64 total. A qualifying file that
 * would break the count or the total is fail-loud rather than charged as text.
 * Anything else is charged to the non-image budget, so a claim cannot be
 * smuggled through by mislabelling a payload. Mirror of rpc-proxy
 * `inspectChatFileBudget`; size, digest and class are verified at admission.
 */
function inspectChatFileBudget(body: unknown): {
  creditedBase64: number
  rejectFiles: boolean
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { creditedBase64: 0, rejectFiles: false }
  }
  const attachments = (body as { attachments?: unknown }).attachments
  if (!Array.isArray(attachments)) return { creditedBase64: 0, rejectFiles: false }

  let credited = 0
  let counted = 0
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue
    const candidate = attachment as {
      kind?: unknown
      encoding?: unknown
      filename?: unknown
      digest?: unknown
      dataBase64?: unknown
    }
    if (candidate.kind !== 'file' || candidate.encoding !== 'base64') continue
    if (typeof candidate.filename !== 'string' || candidate.filename.length === 0) continue
    const digest = candidate.digest as { algorithm?: unknown; hex?: unknown } | null | undefined
    if (
      !digest ||
      typeof digest !== 'object' ||
      digest.algorithm !== 'sha256' ||
      typeof digest.hex !== 'string' ||
      !SHA256_HEX_RE.test(digest.hex)
    ) {
      continue
    }
    const dataBase64 = typeof candidate.dataBase64 === 'string' ? candidate.dataBase64 : ''
    const decoded = decodedBase64Bytes(dataBase64)
    if (decoded === null || decoded <= 0 || decoded > MAX_FILE_DECODED_BYTES) continue
    if (counted >= MAX_CHAT_FILES || credited + dataBase64.length > MAX_FILE_BASE64_BYTES_TOTAL) {
      return { creditedBase64: credited, rejectFiles: true }
    }
    credited += dataBase64.length
    counted += 1
  }
  return { creditedBase64: credited, rejectFiles: false }
}

function chatBodyExceedsNonImageBudget(rawBodyBytes: number, body: unknown): boolean {
  const images = inspectChatImageBudget(body)
  if (images.rejectImages) return true
  const files = inspectChatFileBudget(body)
  if (files.rejectFiles) return true
  return rawBodyBytes - images.creditedBase64 - files.creditedBase64 > MAX_NON_IMAGE_BODY_BYTES
}

export class RPCServer {
  private server: http.Server | null = null
  private app = express()
  private readonly port: number
  private messageHandler: MessageHandler | null = null
  private statusHandler: StatusHandler | null = null
  private approvalHandler: ApprovalHandler | null = null
  private providerWorkflowApprovalDecisionHandler: ProviderWorkflowApprovalDecisionHandler | null =
    null
  private providerWorkflowApprovalResolveHandler: ProviderWorkflowApprovalResolveHandler | null =
    null
  private providerWorkflowResultRequestHandler: ProviderWorkflowResultRequestHandler | null = null
  private providerMessageAuthorizationHandler: ProviderMessageAuthorizationHandler | null = null
  private slackContextSendersHandler: SlackContextSendersHandler | null = null
  private teamsContextSendersHandler: TeamsContextSendersHandler | null = null
  private channelAttachmentIngestHandler: ChannelAttachmentIngestHandler | null = null
  private workflowApprovalNotificationClaimHandler: WorkflowApprovalNotificationClaimHandler | null =
    null
  private workflowApprovalNotificationTerminalHandler: WorkflowApprovalNotificationTerminalHandler | null =
    null
  private workflowApprovalMediumEnrollmentHandler: WorkflowApprovalMediumEnrollmentHandler | null =
    null
  private telegramWorkflowApprovalVerificationHandler: TelegramWorkflowApprovalVerificationHandler | null =
    null
  private activitySnapshotHandler: ActivitySnapshotHandler | null = null
  private activityStreamHandler: ActivityStreamHandler | null = null
  private activityStreamCheckpointHandler: ActivityStreamCheckpointHandler | null = null
  private taskResultHandler: TaskResultHandler | null = null
  private cronResultsHandler: CronResultsHandler | null = null
  private cronResultAckHandler: CronResultAckHandler | null = null
  private progressStreamHandler: ProgressStreamHandler | null = null
  private cancelHandler: CancelHandler | null = null
  private sessionsListHandler: SessionsListHandler | null = null
  private sessionMessagesHandler: SessionMessagesHandler | null = null
  private contextBreakdownHandler: ContextBreakdownHandler | null = null
  private sessionSearchHandler: SessionSearchHandler | null = null
  private compactionHandler: CompactionHandler | null = null
  private modelsListHandler: ModelsListHandler | null = null
  private setModelHandler: SetModelHandler | null = null
  private setTitleHandler: SetTitleHandler | null = null
  private setApprovalModeHandler: SetApprovalModeHandler | null = null
  private workflowRouter: ReturnType<typeof createWorkflowRouter> | null = null
  private artifactSecretEntriesProvider: (() => ArtifactSecretEntry[]) | null = null
  private chatArtifactDirResolver: ((userId: string) => CallerOutputLookup) | null = null
  private lifecycleGate: RuntimeLifecycleGate | null = null

  constructor(port: number = 8080) {
    this.port = port
    this.configureExpress()
  }

  private configureExpress(): void {
    this.app.use((req, res, next) => {
      const origin = req.headers.origin
      if (origin && getAllowedOrigins().has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
        res.setHeader('Vary', 'Origin')
      }
      if (req.method === 'OPTIONS') {
        res.status(204).end()
        return
      }
      next()
    })

    // Image and file attachments are sent as base64 in /v1/runtime/messages.
    // That route alone gets the 24 MiB ceiling; within it, only qualifying
    // images and files are credited, and every other field is charged to the
    // 6 MiB non-image budget. Every other Host route uses
    // the same 10mb ordinary JSON cap as rpc-proxy `jsonBody`, so a future
    // non-chat control body cannot 413 here and pass the proxy.
    const jsonParser = express.json({ limit: '10mb' })
    const chatJsonParser = express.json({
      limit: MAX_CHAT_BODY_BYTES,
      verify: (req, _res, buffer) => {
        ;(req as Request & { rawBodyBytes?: number }).rawBodyBytes = buffer.length
      },
    })
    this.app.use((req, res, next) => {
      if (req.method === 'POST' && req.path === '/v1/runtime/channel-attachments/ingest') {
        next()
        return
      }
      const isChatMessagePost = req.method === 'POST' && req.path === '/v1/runtime/messages'
      const parser = isChatMessagePost ? chatJsonParser : jsonParser
      parser(req, res, error => {
        if (error || !isChatMessagePost) {
          next(error)
          return
        }
        const rawBodyBytes = (req as Request & { rawBodyBytes?: number }).rawBodyBytes
        if (rawBodyBytes !== undefined && chatBodyExceedsNonImageBudget(rawBodyBytes, req.body)) {
          json(res, 413, { error: 'Payload Too Large' })
          return
        }
        next()
      })
    })
    this.registerRoutes()
  }

  private registerRoutes(): void {
    this.app.get('/v1/runtime', (_req, res) => {
      json(res, 200, runtimeApiInfo())
    })

    // Liveness check — intentionally independent from runtime auth so a stale
    // credential family does not create kubelet restart loops.
    this.app.get('/v1/runtime/live', (_req, res) => {
      json(res, 200, { status: 'live' })
    })

    // Readiness/health check — no auth required (K8s probes don't send JWT).
    // Runtime auth degradation returns 503 readiness while liveness stays 200.
    this.app.get('/v1/runtime/health', (_req, res) => {
      const runtimeAuth = runtimeAuthHealthSnapshot()
      if (runtimeAuth.state === 'degraded') {
        json(res, 503, { status: 'degraded' })
        return
      }
      json(res, 200, { status: 'ok' })
    })

    this.app.get('/metrics', async (_req, res) => {
      res.setHeader('Content-Type', register.contentType)
      res.send(await register.metrics())
    })

    this.app.get(
      '/v1/runtime/status',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['host.status.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/status']
      ),
      async (req, res) => {
        await handleStatusRoute(req, res, this.routeDeps())
      }
    )
    this.app.get(
      '/v1/runtime/activity',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['host.activity.read', 'host.activity.read_all'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/activity']
      ),
      async (req, res) => {
        await handleActivityRoute(req, res, this.routeDeps())
      }
    )
    this.app.get(
      '/v1/runtime/activity/stream',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['host.activity.read', 'host.activity.read_all'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/activity/stream']
      ),
      async (req, res) => {
        await handleActivityStreamRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/messages',
      runtimeEdgeGuard(
        ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
        ['chat.message.invoke'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['POST /v1/runtime/messages']
      ),
      async (req, res) => {
        // Stage 3 (stateless-agents) — reversible DRAINING fence. While the
        // host is draining/drained, new intake is rejected with the exact
        // code rpc-proxy keys on; the in-flight turn keeps running. The
        // fence lifts immediately on drain-cancel (no restart). Body stays
        // minimal on purpose: no activity details leak to callers.
        if (this.lifecycleGate?.isIntakeFenced()) {
          // H2 self-heal: record that new work arrived while fenced so the next
          // heartbeat surfaces pendingIntake=true and HCC/control-api can cancel
          // the drain deterministically. The 503 still goes back to rpc-proxy,
          // which holds and redrives the message once the fence lifts.
          this.lifecycleGate.noteFencedIntake()
          json(res, 503, { code: 'host_draining' })
          return
        }
        this.lifecycleGate?.noteIntakeActivity()
        await handleMessageRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/channel-attachments/ingest',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleChannelAttachmentIngestRoute(req, res, this.routeDeps(), this.lifecycleGate)
      }
    )

    this.app.post(
      '/v1/runtime/approvals/approve',
      runtimeEdgeGuard(
        ['rpc-proxy', 'channel-reader'],
        ['task.manage'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['POST /v1/runtime/approvals/approve']
      ),
      async (req, res) => {
        await handleApprovalRoute(req, res, true, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/approvals/deny',
      runtimeEdgeGuard(
        ['rpc-proxy', 'channel-reader'],
        ['task.manage'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['POST /v1/runtime/approvals/deny']
      ),
      async (req, res) => {
        await handleApprovalRoute(req, res, false, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/provider-messages/authorize',
      runtimeEdgeGuard(['channel-reader', 'workflow-approval-request-reader']),
      async (req, res) => {
        await handleProviderMessageAuthorizationRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/provider-messages/context-senders',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleSlackContextSendersRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/provider-messages/teams-context-senders',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleTeamsContextSendersRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/workflow-approvals/decide',
      runtimeEdgeGuard(['channel-reader', 'workflow-approval-request-reader']),
      async (req, res) => {
        await handleProviderWorkflowApprovalDecisionRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/workflow-approval-mediums/link-sessions/confirm',
      runtimeEdgeGuard(['channel-reader', 'workflow-approval-request-reader']),
      async (req, res) => {
        await handleWorkflowApprovalMediumEnrollmentRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/workflow-approvals/resolve',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleProviderWorkflowApprovalResolveRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/workflow-results/latest',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleProviderWorkflowResultRequestRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/workflow-approval-notifications/claim',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleWorkflowApprovalNotificationClaimRoute(req, res, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/workflow-approval-notifications/deliveries/:id/:action',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        const action = String(req.params.action || '')
        if (action !== 'ack' && action !== 'fail') {
          res.status(404).json({ error: 'Unsupported notification delivery action' })
          return
        }
        await handleWorkflowApprovalNotificationTerminalRoute(
          req,
          res,
          String(req.params.id || ''),
          action,
          this.routeDeps()
        )
      }
    )

    this.app.post(
      '/v1/runtime/workflow-approval-mediums/telegram/challenges/confirm-provider-event',
      runtimeEdgeGuard(['channel-reader']),
      async (req, res) => {
        await handleTelegramWorkflowApprovalVerificationRoute(req, res, this.routeDeps())
      }
    )

    this.app.get(
      '/v1/runtime/sessions',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['session.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/sessions']
      ),
      async (req, res) => {
        await handleSessionsListRoute(req, res, this.routeDeps())
      }
    )

    // T3.1 — registered BEFORE `/sessions/:agent/:chatId/messages` so that
    // `search` is not eaten by the parameterized route (`agent=search` would
    // otherwise match and 404 at the second segment lookup).
    this.app.get('/v1/runtime/sessions/search', sessionSearchAuthority, async (req, res) => {
      await handleSessionSearchRoute(req, res, this.routeDeps())
    })

    this.app.get(
      '/v1/runtime/sessions/:agent/:chatId/messages',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['session.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/sessions/:agent/:chatId/messages']
      ),
      async (req, res) => {
        await handleSessionMessagesRoute(req, res, this.routeDeps())
      }
    )

    this.app.get(
      '/v1/runtime/sessions/:agent/:chatId/context-breakdown',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['session.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES[
          'GET /v1/runtime/sessions/:agent/:chatId/context-breakdown'
        ]
      ),
      async (req, res) => {
        await handleContextBreakdownRoute(req, res, this.routeDeps())
      }
    )

    this.app.get(
      '/v1/runtime/tasks/:taskId/result',
      runtimeEdgeGuard(
        ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
        ['task.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/tasks/:taskId/result']
      ),
      async (req, res) => {
        await handleTaskResultRoute(req, res, req.params.taskId as string, this.routeDeps())
      }
    )

    this.app.post(
      '/v1/runtime/tasks/:taskId/cancel',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['task.manage'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['POST /v1/runtime/tasks/:taskId/cancel']
      ),
      async (req, res) => {
        const taskId = String(req.params.taskId || '').trim()
        if (!taskId) {
          res.status(400).json({ error: 'taskId is required' })
          return
        }

        if (!this.cancelHandler) {
          res.status(501).json({ error: 'Cancel handler not configured' })
          return
        }

        const caller = getRuntimeCallerContext(req)
        if (
          !runtimeActionTargetMatches(req, {
            hostRef: caller?.actionContextV2?.target?.hostRef,
            taskId,
            action: 'cancel',
          })
        ) {
          res.status(403).json({ error: 'Runtime edge action mismatch' })
          return
        }
        const requesterUserId = caller?.caller === 'rpc-proxy' ? caller.userId : undefined

        const result = await this.cancelHandler(taskId, requesterUserId)

        if (result === 'cancelled' || result === 'already_terminal') {
          res.status(204).end()
          return
        }

        // result === "not_found" OR ownership_mismatch — both collapse to 404
        // (don't leak task existence to unauthorized requesters)
        res.status(404).json({ error: 'Task not found' })
      }
    )

    // T1.1 — operator-triggered compaction. New scope
    // `host:compaction:invoke` keeps the surface tight; default-deny in the
    // JWT middleware means tokens without it get a 403.
    this.app.post(
      '/v1/runtime/compact',
      requireScope('host:compaction:invoke'),
      async (req, res) => {
        await handleCompactionRoute(req, res, this.routeDeps())
      }
    )

    // R2 — per-session model selector. Read (list allowlist + selection) and
    // write (set-model). Both behind the edge guard: rpc-proxy has already
    // enforced host:session:read / host:model:write scopes, and it injects the
    // verified edge user + hostRef the handlers scope the session lookup to.
    this.app.get(
      '/v1/runtime/models',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['model.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/models']
      ),
      async (req, res) => {
        await handleModelsListRoute(req, res, this.routeDeps())
      }
    )
    this.app.post(
      '/v1/runtime/model',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['model.select'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['POST /v1/runtime/model']
      ),
      async (req, res) => {
        await handleSetModelRoute(req, res, this.routeDeps())
      }
    )
    // Spec 15 Fase B — per-session rename. Behind the same edge guard: rpc-proxy
    // has enforced host:session:write and injects the verified edge user + hostRef.
    this.app.patch(
      '/v1/runtime/sessions/:agent/:chatId/name',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        ['session.manage'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['PATCH /v1/runtime/sessions/:agent/:chatId/name']
      ),
      async (req, res) => {
        await handleSetTitleRoute(req, res, this.routeDeps())
      }
    )
    this.app.patch(
      '/v1/runtime/sessions/:agent/:chatId/approval-mode',
      runtimeEdgeGuard(
        ['rpc-proxy'],
        undefined,
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode']
      ),
      async (req, res) => {
        await handleSetApprovalModeRoute(req, res, this.routeDeps())
      }
    )

    this.app.get('/v1/runtime/cron/results', runtimeEdgeGuard(['channel-reader']), (req, res) => {
      handleCronResultsRoute(req, res, this.routeDeps())
    })

    this.app.delete(
      '/v1/runtime/cron/results/:taskId',
      runtimeEdgeGuard(['channel-reader']),
      (req, res) => {
        handleCronResultAckRoute(req, res, req.params.taskId as string, this.routeDeps())
      }
    )

    this.app.get(
      '/v1/runtime/tasks/:taskId/progress/stream',
      runtimeEdgeGuard(
        ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
        ['task.read'],
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/tasks/:taskId/progress/stream']
      ),
      async (req, res) => {
        await handleProgressStreamRoute(req, res, req.params.taskId as string, this.routeDeps())
      }
    )

    // ─── Runtime artifact endpoints (chat mode only) ─────────────────────
    const workflowMode = process.env.CLERUM_WORKFLOW_ENABLED === 'true'
    const rejectWorkflowRuntimeArtifacts = (
      _req: Request,
      res: Response,
      next: NextFunction
    ): void => {
      if (workflowMode) {
        json(res, 404, { error: 'Not found' })
        return
      }
      next()
    }
    // A listing reads and stats the caller's folder and a download reads and
    // redacts a file, so each caller gets a bucket of their own: every call
    // comes through the same rpc-proxy address, where one bucket would let a
    // single caller hold the Host's disk and starve the rest.
    const limitArtifactCalls = rateLimit({
      windowMs: 60_000,
      limit: 600,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      keyGenerator: req => {
        const userId = getRuntimeCallerContext(req)?.userId
        return userId ? `caller:${userId}` : ipKeyGenerator(req.ip ?? '')
      },
      message: { error: 'Too Many Requests', retryable: true },
    })

    this.app.get(
      '/v1/runtime/artifacts',
      rejectWorkflowRuntimeArtifacts,
      runtimeEdgeGuard(
        ['rpc-proxy'],
        undefined,
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/artifacts']
      ),
      limitArtifactCalls,
      (req, res) => {
        try {
          // Only the caller's own folder, re-verified per request; none yet
          // means nothing generated.
          const lookup = this.callerArtifactDir(req)
          if ('missing' in lookup) {
            json(res, 200, { artifacts: [] })
            return
          }
          if (!('dir' in lookup)) {
            json(res, 503, ARTIFACT_STORE_UNAVAILABLE)
            return
          }
          const artifactDir = lookup.dir
          const files = []
          for (const entry of fs.readdirSync(artifactDir, { withFileTypes: true })) {
            if (!entry.isFile() || isInternalWorkflowArtifactName(entry.name)) continue
            try {
              const artifact = resolveExistingArtifactFile(artifactDir, entry.name)
              const ext = path.extname(entry.name).replace('.', '').toLowerCase()
              files.push({
                name: entry.name,
                format: ext,
                sizeBytes: artifact.stat.size,
                createdAt: artifact.stat.mtime.toISOString(),
              })
            } catch (err) {
              if (err instanceof ArtifactPathError && err.status !== 500) continue
              throw err
            }
          }
          json(res, 200, { artifacts: files })
        } catch {
          json(res, 500, { error: 'Failed to list artifacts' })
        }
      }
    )

    this.app.get(
      '/v1/runtime/artifacts/:filename/download',
      rejectWorkflowRuntimeArtifacts,
      runtimeEdgeGuard(
        ['rpc-proxy'],
        undefined,
        HOST_EDGE_RPC_PROXY_ROUTE_SCOPES['GET /v1/runtime/artifacts/:filename/download']
      ),
      limitArtifactCalls,
      (req, res) => {
        const filename = req.params.filename as string
        if (isInternalWorkflowArtifactName(filename)) {
          json(res, 404, { error: 'Artifact not found' })
          return
        }
        // Another user's file is not found here, whatever its name.
        const lookup = this.callerArtifactDir(req)
        if ('missing' in lookup) {
          json(res, 404, { error: 'Artifact not found' })
          return
        }
        if (!('dir' in lookup)) {
          json(res, 503, ARTIFACT_STORE_UNAVAILABLE)
          return
        }
        const artifactDir = lookup.dir
        let artifact: OpenedArtifactFile
        try {
          artifact = openExistingArtifactFile(artifactDir, filename)
        } catch (err) {
          if (err instanceof ArtifactPathError) {
            json(res, err.status, { error: err.message })
            return
          }
          json(res, 500, { error: 'Failed to read artifact' })
          return
        }
        const ext = path.extname(filename).toLowerCase()
        const contentTypes: Record<string, string> = {
          '.pdf': 'application/pdf',
          '.md': 'text/markdown',
          '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          '.png': 'image/png',
          '.html': 'text/html',
          '.txt': 'text/plain',
        }
        res.setHeader('Content-Type', contentTypes[ext] || 'application/octet-stream')
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`
        )
        let fileBuffer: Buffer
        try {
          fileBuffer = readOpenedArtifactBuffer(artifact)
        } catch (err) {
          if (err instanceof ArtifactPathError) {
            json(res, err.status, { error: err.message })
            return
          }
          json(res, 500, { error: 'Failed to read artifact' })
          return
        } finally {
          try {
            fs.closeSync(artifact.fd)
          } catch {
            /* ignore close failure after the read outcome is known */
          }
        }
        const extName = ext.replace('.', '').toLowerCase()
        const { buffer: redactedBuffer, redactionState } = redactArtifactForDelivery(
          extName,
          fileBuffer,
          this.artifactSecretEntriesProvider?.() ?? []
        )
        res.setHeader('X-Clerum-Redaction', redactionState)
        res.setHeader('Content-Length', String(redactedBuffer.length))
        res.send(redactedBuffer)
      }
    )

    // The workflow service is attached after server construction in workflow mode.
    this.app.use('/api/v1/workflow', (req, res, next) => {
      if (!this.workflowRouter) {
        json(res, 503, { error: 'Not in workflow mode' })
        return
      }
      this.workflowRouter(req, res, next)
    })

    this.app.use((_req, res) => {
      json(res, 404, { error: 'Not found' })
    })
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandler = handler
  }

  onStatus(handler: StatusHandler): void {
    this.statusHandler = handler
  }

  onApproval(handler: ApprovalHandler): void {
    this.approvalHandler = handler
  }

  onProviderWorkflowApprovalDecision(handler: ProviderWorkflowApprovalDecisionHandler): void {
    this.providerWorkflowApprovalDecisionHandler = handler
  }

  onProviderWorkflowApprovalResolve(handler: ProviderWorkflowApprovalResolveHandler): void {
    this.providerWorkflowApprovalResolveHandler = handler
  }

  onProviderWorkflowResultRequest(handler: ProviderWorkflowResultRequestHandler): void {
    this.providerWorkflowResultRequestHandler = handler
  }

  onProviderMessageAuthorization(handler: ProviderMessageAuthorizationHandler): void {
    this.providerMessageAuthorizationHandler = handler
  }

  onSlackContextSenders(handler: SlackContextSendersHandler): void {
    this.slackContextSendersHandler = handler
  }

  onTeamsContextSenders(handler: TeamsContextSendersHandler): void {
    this.teamsContextSendersHandler = handler
  }

  onChannelAttachmentIngest(handler: ChannelAttachmentIngestHandler): void {
    this.channelAttachmentIngestHandler = handler
  }

  onWorkflowApprovalNotificationClaim(handler: WorkflowApprovalNotificationClaimHandler): void {
    this.workflowApprovalNotificationClaimHandler = handler
  }

  onWorkflowApprovalNotificationTerminal(
    handler: WorkflowApprovalNotificationTerminalHandler
  ): void {
    this.workflowApprovalNotificationTerminalHandler = handler
  }

  onWorkflowApprovalMediumEnrollment(handler: WorkflowApprovalMediumEnrollmentHandler): void {
    this.workflowApprovalMediumEnrollmentHandler = handler
  }

  onTelegramWorkflowApprovalVerification(
    handler: TelegramWorkflowApprovalVerificationHandler
  ): void {
    this.telegramWorkflowApprovalVerificationHandler = handler
  }

  onActivitySnapshot(handler: ActivitySnapshotHandler): void {
    this.activitySnapshotHandler = handler
  }

  onActivityStream(handler: ActivityStreamHandler): void {
    this.activityStreamHandler = handler
  }

  onActivityStreamCheckpoint(handler: ActivityStreamCheckpointHandler): void {
    this.activityStreamCheckpointHandler = handler
  }

  onTaskResult(handler: TaskResultHandler): void {
    this.taskResultHandler = handler
  }

  onCronResults(handler: CronResultsHandler): void {
    this.cronResultsHandler = handler
  }

  onCronResultAck(handler: CronResultAckHandler): void {
    this.cronResultAckHandler = handler
  }

  onProgressStream(handler: ProgressStreamHandler): void {
    this.progressStreamHandler = handler
  }

  onCancel(handler: CancelHandler): void {
    this.cancelHandler = handler
  }

  onSessionsList(handler: SessionsListHandler): void {
    this.sessionsListHandler = handler
  }

  onSessionMessages(handler: SessionMessagesHandler): void {
    this.sessionMessagesHandler = handler
  }

  onContextBreakdown(handler: ContextBreakdownHandler): void {
    this.contextBreakdownHandler = handler
  }

  onSessionSearch(handler: SessionSearchHandler): void {
    this.sessionSearchHandler = handler
  }

  onCompaction(handler: CompactionHandler): void {
    this.compactionHandler = handler
  }

  onModelsList(handler: ModelsListHandler): void {
    this.modelsListHandler = handler
  }

  onSetModel(handler: SetModelHandler): void {
    this.setModelHandler = handler
  }

  onSetTitle(handler: SetTitleHandler): void {
    this.setTitleHandler = handler
  }

  onSetApprovalMode(handler: SetApprovalModeHandler): void {
    this.setApprovalModeHandler = handler
  }

  /** Activate workflow mode — mounts /api/v1/workflow/* routes. */
  setWorkflowService(service: WorkflowService): void {
    this.workflowRouter = createWorkflowRouter(service)
  }

  setArtifactSecretEntriesProvider(provider: () => ArtifactSecretEntry[]): void {
    this.artifactSecretEntriesProvider = provider
  }

  /** Where a Desktop user's generated files are (callerOutputs.ts). */
  setChatArtifactDirResolver(resolver: (userId: string) => CallerOutputLookup): void {
    this.chatArtifactDirResolver = resolver
  }

  /** The requesting user's folder; unwired or without a user, unavailable, never a shared one. */
  private callerArtifactDir(req: Request): CallerOutputLookup {
    const userId = getRuntimeCallerContext(req)?.userId
    if (!this.chatArtifactDirResolver || !userId) return { failureCode: 'ENOENT' }
    return this.chatArtifactDirResolver(userId)
  }

  /** Stage 3 (stateless-agents) — wire the DRAINING fence + activity tracker
   *  consulted by the POST /v1/runtime/messages route. */
  setLifecycleGate(gate: RuntimeLifecycleGate): void {
    this.lifecycleGate = gate
  }

  private routeDeps() {
    return {
      messageHandler: this.messageHandler,
      statusHandler: this.statusHandler,
      approvalHandler: this.approvalHandler,
      providerWorkflowApprovalDecisionHandler: this.providerWorkflowApprovalDecisionHandler,
      providerWorkflowApprovalResolveHandler: this.providerWorkflowApprovalResolveHandler,
      providerWorkflowResultRequestHandler: this.providerWorkflowResultRequestHandler,
      providerMessageAuthorizationHandler: this.providerMessageAuthorizationHandler,
      slackContextSendersHandler: this.slackContextSendersHandler,
      teamsContextSendersHandler: this.teamsContextSendersHandler,
      channelAttachmentIngestHandler: this.channelAttachmentIngestHandler,
      workflowApprovalNotificationClaimHandler: this.workflowApprovalNotificationClaimHandler,
      workflowApprovalNotificationTerminalHandler: this.workflowApprovalNotificationTerminalHandler,
      workflowApprovalMediumEnrollmentHandler: this.workflowApprovalMediumEnrollmentHandler,
      telegramWorkflowApprovalVerificationHandler: this.telegramWorkflowApprovalVerificationHandler,
      activitySnapshotHandler: this.activitySnapshotHandler,
      activityStreamHandler: this.activityStreamHandler,
      activityStreamCheckpointHandler: this.activityStreamCheckpointHandler,
      taskResultHandler: this.taskResultHandler,
      cronResultsHandler: this.cronResultsHandler,
      cronResultAckHandler: this.cronResultAckHandler,
      progressStreamHandler: this.progressStreamHandler ?? undefined,
      sessionsListHandler: this.sessionsListHandler,
      sessionMessagesHandler: this.sessionMessagesHandler,
      contextBreakdownHandler: this.contextBreakdownHandler,
      sessionSearchHandler: this.sessionSearchHandler,
      compactionHandler: this.compactionHandler,
      modelsListHandler: this.modelsListHandler,
      setModelHandler: this.setModelHandler,
      setTitleHandler: this.setTitleHandler,
      setApprovalModeHandler: this.setApprovalModeHandler,
    }
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port)

      this.server.on('error', err => {
        logger.error({ component: 'Server', err }, 'RPC server error')
        reject(err)
      })

      this.server.on('listening', () => {
        logger.info({ component: 'Server', port: this.port }, 'RPC server listening')
        resolve()
      })
    })
  }

  stop(): Promise<void> {
    return new Promise(resolve => {
      if (!this.server) {
        resolve()
        return
      }
      this.server.close(() => {
        logger.info({ component: 'Server' }, 'RPC server stopped')
        resolve()
      })
    })
  }
}
