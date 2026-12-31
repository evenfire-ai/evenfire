import type { Request, Response } from 'express'
import {
  HOST_EDGE_RPC_PROXY_ROUTE_SCOPES,
  validateHostActivityLimit,
  validateHostApprovalRequestId,
  validateHostModelSelectionRequest,
} from '@clerum/action-context-contracts'
import { LOCATION_REFERENCE_MAX_COUNT } from '@clerum/gfs-interaction-policy'
import {
  parseIncomingFileReferences,
  parseIncomingLocationReferences,
} from '../agent/fileReferenceResolver'
import { config } from '../config'
import { approvalLogId } from '../core/approval/grantMemory'
import type { ShellAction } from '../core/approval/shellCard'
import { ConversationError, ConversationErrorCode } from '../core/errors'
import type { ApprovalDecision } from '../core/extensions/approvalTypes'
import { isTraceContextV1 } from '../core/types'
import type { RuntimeLifecycleGate } from '../lifecycle/statelessHeartbeat'
import { logger } from '../logger'
import {
  RuntimeActionAuthorityError,
  assertRuntimeActionCurrent,
  authorityBindingFromTrustedEdge,
} from '../runtime/actionAuthority'
import { serializeSessionKey } from '../session/types'
import { parseChannelAttachmentMetaHeader } from './channelAttachmentIngest'
import {
  CHANNEL_MENTIONS_MAX,
  CHANNEL_NAME_MAX_CODE_POINTS,
  isChannelMentions,
  isChannelName,
  validateChannelContext,
  validateTeamsChannelContext,
} from './channelContextValidation'
import { getRuntimeCallerContext, runtimeActionTargetMatches } from './edgeRuntimeAuth'
import { badRequest, json } from './httpUtils'
import { READER_CHANNEL_REQUIRED_ERROR, readerChannelRefused } from './readerChannel'
import type {
  ActivitySnapshotHandler,
  ActivityStreamCheckpointHandler,
  ActivityStreamHandler,
  ApprovalHandler,
  ChannelAttachmentIngestHandler,
  CompactionHandler,
  ContextBreakdownHandler,
  CronResultAckHandler,
  CronResultsHandler,
  HostActivityEvent,
  IncomingMessage,
  MessageHandler,
  ModelsListHandler,
  ProgressStreamHandler,
  ProviderMessageAuthorizationHandler,
  ProviderMessageCopy,
  ProviderWorkflowApprovalDecision,
  ProviderWorkflowApprovalDecisionHandler,
  ProviderWorkflowApprovalResolve,
  ProviderWorkflowApprovalResolveHandler,
  ProviderWorkflowResultRequest,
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
} from './types'
import type { RuntimeCallerContext } from './types'
import { decodeSessionsCursor, sessionsCursorScope } from './wireProjections'

const MAX_PENDING_ACTIVITY_STREAM_EVENTS = 64

export type RouteHandlers = {
  messageHandler: MessageHandler | null
  statusHandler: StatusHandler | null
  approvalHandler: ApprovalHandler | null
  providerWorkflowApprovalDecisionHandler: ProviderWorkflowApprovalDecisionHandler | null
  providerWorkflowApprovalResolveHandler: ProviderWorkflowApprovalResolveHandler | null
  providerWorkflowResultRequestHandler: ProviderWorkflowResultRequestHandler | null
  providerMessageAuthorizationHandler: ProviderMessageAuthorizationHandler | null
  slackContextSendersHandler: SlackContextSendersHandler | null
  teamsContextSendersHandler: TeamsContextSendersHandler | null
  channelAttachmentIngestHandler?: ChannelAttachmentIngestHandler | null
  workflowApprovalNotificationClaimHandler: WorkflowApprovalNotificationClaimHandler | null
  workflowApprovalNotificationTerminalHandler: WorkflowApprovalNotificationTerminalHandler | null
  workflowApprovalMediumEnrollmentHandler: WorkflowApprovalMediumEnrollmentHandler | null
  telegramWorkflowApprovalVerificationHandler: TelegramWorkflowApprovalVerificationHandler | null
  activitySnapshotHandler: ActivitySnapshotHandler | null
  activityStreamHandler: ActivityStreamHandler | null
  activityStreamCheckpointHandler?: ActivityStreamCheckpointHandler | null
  taskResultHandler: TaskResultHandler | null
  cronResultsHandler: CronResultsHandler | null
  cronResultAckHandler: CronResultAckHandler | null
  progressStreamHandler?: ProgressStreamHandler
  sessionsListHandler: SessionsListHandler | null
  sessionMessagesHandler: SessionMessagesHandler | null
  contextBreakdownHandler?: ContextBreakdownHandler | null
  sessionSearchHandler?: SessionSearchHandler | null
  compactionHandler?: CompactionHandler | null
  modelsListHandler?: ModelsListHandler | null
  setModelHandler?: SetModelHandler | null
  setTitleHandler?: SetTitleHandler | null
  setApprovalModeHandler?: SetApprovalModeHandler | null
}

function isSessionOwnershipError(error: unknown): boolean {
  return (
    error instanceof ConversationError && error.code === ConversationErrorCode.OwnershipMismatch
  )
}

function parseSessionsCursorParam(
  cursor: unknown,
  expectedScope: string
): string | undefined | null {
  if (cursor === undefined) return undefined
  if (typeof cursor !== 'string' || cursor.length > 2048) return null
  return decodeSessionsCursor(cursor, expectedScope) ? cursor : null
}

function parseUnsignedIntegerParam(value: unknown): number | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function hasBracketedQueryVariant(query: Request['query'], names: string[]): boolean {
  return Object.keys(query).some(key => names.some(name => key.startsWith(`${name}[`)))
}

// Server-side hard caps on client-supplied page sizes. The proxy applies its
// own caps at the edge; these are the host's independent enforcement (the two
// services share no package, so each names its own constants).
const SESSIONS_LIMIT_CAP = 100
const MESSAGES_LIMIT_CAP = 200

function isSafeRouteSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    value.length <= 500 &&
    !/[/\\\u0000-\u001f\u007f]/.test(value)
  )
}

function isSafeAgentRouteSegment(value: string): boolean {
  return isSafeRouteSegment(value) && value.length <= 200 && !value.includes(':')
}

function channelRuntimeSourceMismatch(
  caller: RuntimeCallerContext | undefined,
  source: { channelType?: string; channelId?: string; sender?: string }
): boolean {
  if (
    caller?.caller !== 'channel-reader' &&
    caller?.caller !== 'workflow-approval-request-reader'
  ) {
    return false
  }
  return (
    caller.channelType !== source.channelType ||
    caller.channelId !== source.channelId ||
    caller.sender !== source.sender
  )
}

function rejectV2TargetMismatch(
  req: Request,
  res: Response,
  expected: Record<string, string | undefined>
): boolean {
  if (runtimeActionTargetMatches(req, expected)) return false
  json(res, 403, { error: 'Runtime edge action mismatch' })
  return true
}

export function runtimeApiInfo() {
  return {
    name: 'MCP Host',
    description: 'AI agent service with message queue and state machine',
    version: '1.0.0',
    endpoints: {
      'GET /v1/runtime': 'Runtime API information page',
      'GET /v1/runtime/health': 'Health check endpoint',
      'GET /v1/runtime/live': 'Liveness check endpoint',
      'GET /metrics': 'Prometheus metrics endpoint',
      'GET /v1/runtime/status':
        'Get agent and queue status (includes the start time of each pending approval)',
      'GET /v1/runtime/activity': 'Get host activity timeline snapshot',
      'GET /v1/runtime/activity/stream': 'Read-only host activity stream (SSE)',
      'POST /v1/runtime/messages': 'Submit a message for processing',
      'POST /v1/runtime/channel-attachments/ingest':
        'Stream and retain a raw inbound channel attachment in Host PVC storage',
      'POST /v1/runtime/provider-messages/authorize':
        'Authorize a provider message against current identity and channel access',
      'POST /v1/runtime/provider-messages/context-senders':
        'Classify the senders of a Slack context read through control-api',
      'POST /v1/runtime/provider-messages/teams-context-senders':
        'Classify the senders of a Teams context read through control-api',
      'POST /v1/runtime/approvals/approve': 'Approve a pending tool execution',
      'POST /v1/runtime/approvals/deny': 'Deny a pending tool execution',
      'POST /v1/runtime/workflow-approvals/decide':
        'Submit a provider-originated workflow approval decision',
      'POST /v1/runtime/workflow-approvals/resolve':
        'Resolve a provider-originated pending workflow approval through the host',
      'POST /v1/runtime/workflow-results/latest':
        'Download the latest workflow result artifact for a verified provider conversation',
      'POST /v1/runtime/workflow-approval-notifications/claim':
        'Claim workflow approval notifications through the host',
      'POST /v1/runtime/workflow-approval-notifications/deliveries/:id/:action':
        'Ack or fail workflow approval notification delivery through the host',
      'POST /v1/runtime/workflow-approval-mediums/telegram/challenges/confirm-provider-event':
        'Confirm a Telegram workflow approval verification challenge through the host',
      'GET /v1/runtime/tasks/:taskId/progress/stream': 'Task-scoped progress event stream (SSE)',
      'GET /v1/runtime/tasks/:id/result': 'Poll for task result after approval',
      'GET /v1/runtime/cron/results': 'Get pending cron task results for delivery',
      'DELETE /v1/runtime/cron/results/:id': 'Acknowledge cron result delivery',
      'GET /v1/runtime/sessions': 'List active sessions for the authenticated user',
      'GET /v1/runtime/sessions/:agent/:chatId/messages': 'Get message history for a session',
      'PATCH /v1/runtime/sessions/:agent/:chatId/name':
        'Rename a session (server-authoritative title)',
      'PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode':
        'Set the stored approval mode for a session',
      'GET /v1/runtime/sessions/search':
        'Full-text search across past messages of the authenticated user',
      'GET /v1/runtime/models': 'List selectable models for the session (per-session selection)',
      'POST /v1/runtime/model': 'Set the per-session model (applies next task)',
      'POST /v1/runtime/compact':
        'Force compaction for a session with optional focus topic (operator-only)',
    },
    rpcCounterparts: {
      'GET /v1/runtime/status': 'onStatus(handler)',
      'GET /v1/runtime/activity': 'onActivitySnapshot(handler)',
      'GET /v1/runtime/activity/stream': 'onActivityStream(handler)',
      'POST /v1/runtime/messages': 'onMessage(handler)',
      'POST /v1/runtime/channel-attachments/ingest': 'onChannelAttachmentIngest(handler)',
      'POST /v1/runtime/provider-messages/authorize': 'onProviderMessageAuthorization(handler)',
      'POST /v1/runtime/provider-messages/context-senders': 'onSlackContextSenders(handler)',
      'POST /v1/runtime/provider-messages/teams-context-senders': 'onTeamsContextSenders(handler)',
      'POST /v1/runtime/approvals/approve': 'onApproval(handler)',
      'POST /v1/runtime/approvals/deny': 'onApproval(handler)',
      'POST /v1/runtime/workflow-approvals/decide': 'onProviderWorkflowApprovalDecision(handler)',
      'POST /v1/runtime/workflow-approvals/resolve': 'onProviderWorkflowApprovalResolve(handler)',
      'POST /v1/runtime/workflow-results/latest': 'onProviderWorkflowResultRequest(handler)',
      'POST /v1/runtime/workflow-approval-notifications/claim':
        'onWorkflowApprovalNotificationClaim(handler)',
      'POST /v1/runtime/workflow-approval-notifications/deliveries/:id/:action':
        'onWorkflowApprovalNotificationTerminal(handler)',
      'POST /v1/runtime/workflow-approval-mediums/telegram/challenges/confirm-provider-event':
        'onTelegramWorkflowApprovalVerification(handler)',
      'GET /v1/runtime/tasks/:taskId/progress/stream': 'onProgressStream(handler)',
      'GET /v1/runtime/tasks/:id/result': 'onTaskResult(handler)',
      'GET /v1/runtime/cron/results': 'onCronResults(handler)',
      'DELETE /v1/runtime/cron/results/:id': 'onCronResultAck(handler)',
      'GET /v1/runtime/sessions': 'onSessionsList(handler)',
      'GET /v1/runtime/sessions/:agent/:chatId/messages': 'onSessionMessages(handler)',
      'PATCH /v1/runtime/sessions/:agent/:chatId/name': 'onSetTitle(handler)',
      'PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode': 'onSetApprovalMode(handler)',
      'GET /v1/runtime/sessions/search': 'onSessionSearch(handler)',
      'GET /v1/runtime/models': 'onModelsList(handler)',
      'POST /v1/runtime/model': 'onSetModel(handler)',
      'POST /v1/runtime/compact': 'onCompaction(handler)',
    },
  }
}

/**
 * T1.1 — POST /v1/runtime/compact. Force compaction for a single session.
 * Wraps the injected handler and translates the discriminated `CompactionResult`
 * into HTTP status codes. Authz via `requireScope('host:compaction:invoke')`
 * is applied at the server layer.
 */
export async function handleCompactionRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.compactionHandler) {
      json(res, 501, { error: 'Compaction handler not configured' })
      return
    }
    const body = (req.body as Record<string, unknown>) || {}
    const queryFocus = typeof req.query.focus === 'string' ? req.query.focus : undefined
    const bodyFocus = typeof body.focus === 'string' ? body.focus : undefined
    const sessionKey = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : ''
    const useMainLlm = typeof body.useMainLlm === 'boolean' ? body.useMainLlm : undefined

    if (!sessionKey) {
      badRequest(res, 'sessionKey required')
      return
    }

    const focus = (queryFocus || bodyFocus)?.trim() || undefined
    const result = await handlers.compactionHandler({ sessionKey, focus, useMainLlm })

    switch (result.kind) {
      case 'ok':
        json(res, 200, {
          ok: true,
          before: result.before,
          after: result.after,
          focus: result.focus,
        })
        return
      case 'not_found':
        json(res, 404, { error: 'session not found' })
        return
      case 'pending_approval':
        json(res, 409, { error: 'cannot compact while approval pending' })
        return
      case 'session_busy':
        json(res, 409, { error: 'session is currently busy — retry once idle' })
        return
      case 'error':
        json(res, 500, { error: result.message })
        return
      default: {
        const _exhaustive: never = result
        void _exhaustive
        json(res, 500, { error: 'unknown compaction result' })
      }
    }
  } catch (error) {
    logger.error({ err: error }, '[Server] Error during compaction')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

export async function handleStatusRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.statusHandler) {
      json(res, 200, { status: 'ok', message: 'Status handler not configured' })
      return
    }

    const status = await handlers.statusHandler()
    json(res, 200, status)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error getting status')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

export async function handleChannelAttachmentIngestRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers,
  lifecycleGate?: RuntimeLifecycleGate | null
): Promise<void> {
  try {
    if (lifecycleGate?.isIntakeFenced()) {
      lifecycleGate.noteFencedIntake()
      json(res, 503, {
        ok: false,
        error: {
          code: 'host_draining',
          message: 'Host is draining',
          retryable: true,
        },
      })
      return
    }

    const rawContentType = req.headers['content-type']
    const essence =
      typeof rawContentType === 'string'
        ? rawContentType.split(';', 1)[0]?.trim().toLowerCase()
        : ''
    if (essence !== 'application/octet-stream') {
      logger.warn(
        { event: 'channel_attachment_ingest_rejected', reason: 'invalid_content_type' },
        '[Server] Rejected channel attachment ingest'
      )
      json(res, 400, {
        ok: false,
        error: {
          code: 'invalid_content_type',
          message: 'Content-Type must be application/octet-stream',
          retryable: false,
        },
      })
      return
    }

    const parsedMeta = parseChannelAttachmentMetaHeader(req.headers['x-clerum-attachment-meta'])
    if (!parsedMeta.ok) {
      logger.warn(
        { event: 'channel_attachment_ingest_rejected', reason: 'invalid_metadata' },
        '[Server] Rejected channel attachment ingest'
      )
      json(res, 400, {
        ok: false,
        error: {
          code: 'invalid_attachment_metadata',
          message: parsedMeta.message,
          retryable: false,
        },
      })
      return
    }

    const caller = getRuntimeCallerContext(req)
    const metadata = parsedMeta.metadata
    if (
      caller?.caller !== 'channel-reader' ||
      channelRuntimeSourceMismatch(caller, {
        channelType: metadata.channelType,
        channelId: metadata.channelId,
        sender: metadata.sender,
      })
    ) {
      logger.warn(
        { event: 'channel_attachment_ingest_rejected', reason: 'source_mismatch' },
        '[Server] Rejected channel attachment ingest'
      )
      json(res, 403, {
        ok: false,
        error: {
          code: 'runtime_edge_source_mismatch',
          message: 'Runtime edge source mismatch',
          retryable: false,
        },
      })
      return
    }

    let contentLength: number | undefined
    const rawContentLength = req.headers['content-length']
    if (rawContentLength !== undefined) {
      if (typeof rawContentLength !== 'string' || !/^\d+$/.test(rawContentLength.trim())) {
        json(res, 400, {
          ok: false,
          error: {
            code: 'invalid_content_length',
            message: 'Content-Length must be a non-negative integer',
            retryable: false,
          },
        })
        return
      }
      const parsedLength = Number(rawContentLength.trim())
      if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) {
        json(res, 400, {
          ok: false,
          error: {
            code: 'invalid_content_length',
            message: 'Content-Length must be a valid non-negative integer',
            retryable: false,
          },
        })
        return
      }
      contentLength = parsedLength
    }

    if (!handlers.channelAttachmentIngestHandler) {
      json(res, 503, {
        ok: false,
        error: {
          code: 'channel_attachment_store_unavailable',
          message: 'Channel attachment ingest handler is not configured',
          retryable: false,
        },
      })
      return
    }

    const result = await handlers.channelAttachmentIngestHandler({
      metadata,
      stream: req,
      ...(contentLength !== undefined ? { contentLength } : {}),
      caller,
    })
    json(res, result.status, result.body)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error ingesting channel attachment')
    json(res, 500, {
      ok: false,
      error: {
        code: 'internal_error',
        message: 'Failed to ingest channel attachment',
        retryable: true,
      },
    })
  }
}

export async function handleMessageRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const message = req.body as IncomingMessage

    if (typeof message?.content !== 'string') {
      badRequest(res, 'content must be a string')
      return
    }

    if (message?.traceContext != null && !isTraceContextV1(message.traceContext)) {
      badRequest(res, 'Invalid traceContext')
      return
    }

    if (
      message.replyThreadId !== undefined &&
      message.replyThreadId !== null &&
      typeof message.replyThreadId !== 'string'
    ) {
      badRequest(res, 'replyThreadId must be a string or null')
      return
    }

    // Server-owned identity binding — never trust client-supplied value. The
    // persisted-row spelling `linkedUserId` (`ResumeSourceMessage`) is not a
    // request field either: only admission (`admittedLinkedUserId`) and the
    // boot rehydration of a persisted approval bind a turn's identity.
    delete message.admittedLinkedUserId
    delete (message as IncomingMessage & { linkedUserId?: unknown }).linkedUserId
    // Server-owned: set only by `MessageQueue.createTaskFromCron` on a cron turn;
    // a client value never reaches `cron_manage` or a session key.
    delete message.providerTarget

    // Identity invariant for the desktop / rpc channel: the sender MUST be the
    // trusted rpc-proxy edge user, regardless of what the body claims.
    // rpc-proxy already does this; re-enforcing here is defense-in-depth for
    // the direct rpc-proxy -> mcp-host hop after removing forwarded JWT.
    //
    if (message?.channelType === 'rpc') {
      if (
        message.channelAttachmentIds !== undefined ||
        message.attachmentIngestErrors !== undefined
      ) {
        delete message.channelAttachmentIds
        delete message.attachmentIngestErrors
        badRequest(
          res,
          'channelAttachmentIds and attachmentIngestErrors are not allowed on rpc channel'
        )
        return
      }
      if (message.channelContext !== undefined) {
        badRequest(res, 'channelContext is not allowed on rpc channel')
        return
      }
      if (message.senderName !== undefined || message.readableContent !== undefined) {
        badRequest(res, 'senderName and readableContent are not allowed on rpc channel')
        return
      }
      if (message.mentions !== undefined) {
        badRequest(res, 'mentions is not allowed on rpc channel')
        return
      }
      const caller = getRuntimeCallerContext(req)
      if (caller?.caller === 'rpc-proxy' && caller.userId) {
        const metadata =
          message.metadata && typeof message.metadata === 'object'
            ? (message.metadata as Record<string, unknown>)
            : undefined
        const declaresV2Authority =
          Object.prototype.hasOwnProperty.call(message, 'authorityV2') ||
          Boolean(
            metadata &&
            ['authorityV2', 'accessPathId', 'authorizationRevision'].some(key =>
              Object.prototype.hasOwnProperty.call(metadata, key)
            )
          )
        if (!caller.actionContextV2 && declaresV2Authority) {
          badRequest(res, 'V2 authority requires authenticated V2 runtime context')
          return
        }
        // A body that carries its own approval mode also needs the approval-mode scope, as
        // rpc-proxy requires before forwarding it. The check is on the key, not on its value; a
        // caller context without verified assertion scopes is refused.
        if (
          Object.prototype.hasOwnProperty.call(message, 'approvalMode') &&
          !caller.edgeAssertionScopes?.includes(
            HOST_EDGE_RPC_PROXY_ROUTE_SCOPES[
              'PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode'
            ]
          )
        ) {
          json(res, 403, { error: 'Forbidden: missing scope' })
          return
        }
        message.sender = caller.userId
        if (caller.actionContextV2) {
          const target = caller.actionContextV2.target
          if (
            caller.actionContextV2.operationId !== 'chat.message.invoke' ||
            !target ||
            target.messageId !== message.messageId ||
            target.channelType !== message.channelType ||
            target.channelId !== message.channelId
          ) {
            json(res, 403, { error: 'Runtime edge action mismatch' })
            return
          }
          // Authority is server-owned. Metadata stays presentation-only and a
          // chat-message delegation never authorizes piggyback model changes.
          message.authorityV2 = authorityBindingFromTrustedEdge(caller.actionContextV2)
          delete message.model
          if (message.metadata) {
            const sanitized = { ...message.metadata }
            for (const key of [
              'teamId',
              'budget',
              'credentialPolicy',
              'approvalPolicy',
              'filesystemScope',
              'runtime',
              'provider',
              'model',
              'auditOwner',
              'authorityV2',
            ]) {
              delete sanitized[key]
            }
            message.metadata = sanitized
          }
        } else {
          // V1: the verified caller is the only source of access scope. Body
          // metadata is discarded and rebuilt as rpc-proxy sends it.
          message.metadata =
            typeof caller.teamId === 'string'
              ? { accessScope: 'team', teamId: caller.teamId }
              : { accessScope: 'user' }
        }
      } else {
        json(res, 401, { error: 'Missing rpc edge caller context' })
        return
      }
    } else {
      const caller = getRuntimeCallerContext(req)
      if (
        caller?.caller !== 'channel-reader' &&
        caller?.caller !== 'workflow-approval-request-reader'
      ) {
        json(res, 403, { error: 'Runtime edge source mismatch' })
        return
      }
      if (
        channelRuntimeSourceMismatch(caller, {
          channelType: message.channelType,
          channelId: message.channelId,
          sender: message.sender,
        })
      ) {
        json(res, 403, { error: 'Runtime edge source mismatch' })
        return
      }
      if (message.channelAttachmentIds !== undefined) {
        if (
          !Array.isArray(message.channelAttachmentIds) ||
          message.channelAttachmentIds.length > config.fileReferenceMaxCount ||
          message.channelAttachmentIds.some(
            id => typeof id !== 'string' || id.trim().length === 0 || id.length > 128
          )
        ) {
          json(res, 200, {
            success: false,
            error: {
              code: 'FILE_REFERENCE_INVALID',
              message: `channelAttachmentIds must contain at most ${config.fileReferenceMaxCount} non-empty attachment IDs`,
              retryable: false,
              provider: 'unknown',
            },
          })
          return
        }
      }
      if (message.attachmentIngestErrors !== undefined) {
        if (
          !Array.isArray(message.attachmentIngestErrors) ||
          message.attachmentIngestErrors.length > config.fileReferenceMaxCount ||
          message.attachmentIngestErrors.some(
            entry =>
              !entry ||
              typeof entry !== 'object' ||
              (entry.filename !== null && typeof entry.filename !== 'string') ||
              typeof entry.code !== 'string' ||
              typeof entry.message !== 'string'
          )
        ) {
          badRequest(res, 'Invalid attachmentIngestErrors payload')
          return
        }
      }
      const fromReader = caller.caller === 'channel-reader' && Boolean(message.providerIdentity)
      const fromSlackReader = fromReader && message.channelType === 'slack'
      const fromTeamsReader = fromReader && message.channelType === 'teams'
      if (message.channelContext !== undefined) {
        if (!fromSlackReader && !fromTeamsReader) {
          const medium = message.channelType === 'teams' ? 'Teams' : 'Slack'
          badRequest(
            res,
            `channelContext is accepted only from channel-reader on a ${medium} message with providerIdentity`
          )
          return
        }
        const channelContext = fromTeamsReader
          ? validateTeamsChannelContext(message.channelContext)
          : validateChannelContext(message.channelContext)
        if (!channelContext.ok) {
          badRequest(res, channelContext.reason)
          return
        }
      }
      if (message.senderName !== undefined || message.readableContent !== undefined) {
        const namesTeamsSender =
          fromTeamsReader &&
          message.channelContext !== undefined &&
          message.readableContent === undefined
        if (!fromSlackReader && !namesTeamsSender) {
          badRequest(
            res,
            message.channelType === 'teams'
              ? 'on a Teams message, senderName is accepted only from channel-reader with providerIdentity and channelContext, and readableContent is not accepted'
              : 'senderName and readableContent are accepted only from channel-reader on a Slack message with providerIdentity'
          )
          return
        }
        if (message.senderName !== undefined && !isChannelName(message.senderName)) {
          badRequest(res, `senderName must have 1 to ${CHANNEL_NAME_MAX_CODE_POINTS} characters`)
          return
        }
        if (
          message.readableContent !== undefined &&
          (typeof message.readableContent !== 'string' ||
            !message.readableContent.trim() ||
            !message.content.trim())
        ) {
          badRequest(res, 'readableContent must be a non-blank string beside a non-blank content')
          return
        }
      }
      if (message.mentions !== undefined) {
        if (!fromSlackReader) {
          badRequest(
            res,
            'mentions is accepted only from channel-reader on a Slack message with providerIdentity'
          )
          return
        }
        if (!isChannelMentions(message.mentions)) {
          badRequest(
            res,
            `mentions must be at most ${CHANNEL_MENTIONS_MAX} mentions of a known kind`
          )
          return
        }
      }
    }

    // Issue #666 — after the caller checks, so an unauthenticated request learns
    // nothing about the reference limit. A malformed reference or an unknown schema version refuses
    // the whole message: the turn must not run without the file it names. The
    // refusal is a 200 `MessageResponse`, like every other admission refusal,
    // so rpc-proxy relays its code instead of reporting a failed upstream.
    const fileReferences = parseIncomingFileReferences(
      message.fileReferences,
      config.fileReferenceMaxCount
    )
    if (!fileReferences.ok) {
      json(res, 200, {
        success: false,
        error: {
          code: fileReferences.code,
          message: fileReferences.message,
          retryable: false,
          provider: 'unknown',
        },
      })
      return
    }
    message.fileReferences = fileReferences.references.length
      ? fileReferences.references
      : undefined

    // A folder reference is refused the same way: a request to create or save
    // in that folder must not run without it.
    const locationReferences = parseIncomingLocationReferences(
      message.locationReferences,
      LOCATION_REFERENCE_MAX_COUNT
    )
    if (!locationReferences.ok) {
      json(res, 200, {
        success: false,
        error: {
          code: locationReferences.code,
          message: locationReferences.message,
          retryable: false,
          provider: 'unknown',
        },
      })
      return
    }
    message.locationReferences = locationReferences.references.length
      ? locationReferences.references
      : undefined

    logger.info(
      { channelType: message.channelType, sender: message.sender },
      '[Server] Received message'
    )

    if (!handlers.messageHandler) {
      json(res, 500, { success: false, error: 'No message handler configured' })
      return
    }

    const isAsync = req.query.async === 'true'
    // Await BOTH branches. `executeAsync()` returns its ack (`{ taskId, ... }`)
    // synchronously, so awaiting it is a no-op and the background task still
    // runs fire-and-forget. But the piggybacked-model path wraps the handler in
    // an async IIFE (it must persist `message.model` before enqueue), so the
    // async branch can return a Promise; without this await `json()` would
    // `JSON.stringify` a Promise to `{}` and drop `taskId`.
    const response = await handlers.messageHandler(message, isAsync ? { async: true } : undefined)
    const statusCode =
      !response.success && response.error?.code === 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE' ? 503 : 200
    json(res, statusCode, response)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error processing message')
    if (isSessionOwnershipError(error)) {
      json(res, 403, { success: false, error: 'session access denied' })
      return
    }
    json(res, 500, {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

export async function handleActivityRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    const visibility =
      caller?.actionContextV2?.operationId === 'host.activity.read_all' ? 'host_all' : 'caller_path'
    if (req.query.visibility === 'host_all' && visibility !== 'host_all') {
      json(res, 403, { error: 'Host-wide activity requires explicit current path authority' })
      return
    }
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller?.actionContextV2?.target?.hostRef,
        visibility,
      })
    ) {
      return
    }
    if (!handlers.activitySnapshotHandler) {
      json(res, 501, { hostRef: 'unknown', version: '1.0', items: [], nextCursor: null })
      return
    }
    const parsedLimit = validateHostActivityLimit(req.query.limit)
    if (!parsedLimit.ok) {
      badRequest(res, parsedLimit.error)
      return
    }
    const limit = parsedLimit.limit
    const sinceEventId =
      typeof req.query.sinceEventId === 'string' ? req.query.sinceEventId : undefined
    const snapshot = await handlers.activitySnapshotHandler(
      limit,
      sinceEventId,
      caller?.actionContextV2?.operationId === 'host.activity.read'
        ? {
            userId: caller.actionContextV2.userId,
            accessPathId: caller.actionContextV2.accessPathId,
          }
        : undefined
    )
    json(res, 200, {
      ...snapshot,
      items: snapshot.items.map(publicActivityEvent),
    })
  } catch (error) {
    logger.error({ err: error }, '[Server] Error getting activity snapshot')
    json(res, 500, { error: 'Activity unavailable' })
  }
}

function writeSseEvent(res: Response, eventName: string, data: unknown): void {
  res.write(`event: ${eventName}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function writeActivitySsePayload(
  res: Response,
  eventName: string,
  serializedData: string
): boolean {
  return res.write(`event: ${eventName}\ndata: ${serializedData}\n\n`)
}

function writeActivitySseEvent(res: Response, eventName: string, data: unknown): boolean {
  return writeActivitySsePayload(res, eventName, JSON.stringify(data))
}

function publicActivityEvent(event: HostActivityEvent): Omit<HostActivityEvent, 'authorityV2'> {
  const { authorityV2: _internalVisibilityBinding, ...publicEvent } = event
  return publicEvent
}

export async function handleActivityStreamRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  const caller = getRuntimeCallerContext(req)
  const actionContext = caller?.actionContextV2
  const operationId =
    actionContext?.operationId === 'host.activity.read' ||
    actionContext?.operationId === 'host.activity.read_all'
      ? actionContext.operationId
      : null
  if (actionContext && !operationId) {
    json(res, 403, { error: 'Activity stream requires an explicit activity operation' })
    return
  }
  const visibility = operationId === 'host.activity.read_all' ? 'host_all' : 'caller_path'
  if (req.query.visibility === 'host_all' && visibility !== 'host_all') {
    json(res, 403, { error: 'Host-wide activity requires explicit current path authority' })
    return
  }
  if (
    rejectV2TargetMismatch(req, res, {
      hostRef: actionContext?.target?.hostRef,
      visibility,
    })
  ) {
    return
  }
  if (!handlers.activityStreamHandler) {
    json(res, 501, { error: 'Activity stream unavailable' })
    return
  }

  const checkpoint = handlers.activityStreamCheckpointHandler
  if (operationId && !checkpoint) {
    json(res, 503, { error: 'Activity authority unavailable' })
    return
  }

  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  const pendingEvents: string[] = []
  const configuredEventLimit = config.activityMaxEventBytes
  const maximumEventBytes =
    Number.isSafeInteger(configuredEventLimit) && configuredEventLimit > 0
      ? configuredEventLimit
      : 2_048
  let unsubscribe: (() => void) | null = null
  let closed = false
  let draining = false
  let keepalive: ReturnType<typeof setInterval> | null = null
  let expiryTimer: ReturnType<typeof setTimeout> | null = null
  const cleanup = (reason?: string, endResponse = true, emitCloseEvent = true) => {
    if (closed) return
    closed = true
    pendingEvents.length = 0
    if (keepalive) {
      clearInterval(keepalive)
      keepalive = null
    }
    if (expiryTimer) {
      clearTimeout(expiryTimer)
      expiryTimer = null
    }
    if (unsubscribe) {
      const stop = unsubscribe
      unsubscribe = null
      try {
        stop()
      } catch {
        // A failed unsubscribe must not prevent transport cleanup.
      }
    }
    if (reason && emitCloseEvent && !res.writableEnded) {
      writeActivitySseEvent(res, 'closed', { reason })
    }
    if (endResponse && !res.writableEnded) {
      res.end()
    }
  }

  const closeForCheckpointError = (error: unknown) => {
    cleanup(
      error instanceof RuntimeActionAuthorityError && error.code === 'access_path_stale'
        ? 'authority_denied'
        : 'authority_unavailable'
    )
  }

  const drainPendingEvents = async (): Promise<void> => {
    if (draining || closed || !operationId || !actionContext || !checkpoint) return
    draining = true
    try {
      const binding = authorityBindingFromTrustedEdge(actionContext)
      while (!closed && pendingEvents.length > 0) {
        const serializedEvent = pendingEvents.shift()
        if (!serializedEvent) continue
        try {
          assertRuntimeActionCurrent(actionContext, operationId)
          const decision = await checkpoint(binding)
          if (closed) return
          assertRuntimeActionCurrent(actionContext, operationId)
          if (decision !== 'allowed') {
            cleanup(decision === 'denied' ? 'authority_denied' : 'authority_unavailable')
            return
          }
          if (!writeActivitySsePayload(res, 'activity', serializedEvent)) {
            cleanup('client_backpressure', true, false)
            return
          }
        } catch (error) {
          if (closed) return
          closeForCheckpointError(error)
          return
        }
      }
    } finally {
      draining = false
      if (!closed && pendingEvents.length > 0) void drainPendingEvents()
    }
  }

  const onActivity = (event: HostActivityEvent) => {
    if (closed) return
    if (
      operationId === 'host.activity.read' &&
      (event.authorityV2?.userId !== actionContext?.userId ||
        event.authorityV2?.accessPathId !== actionContext?.accessPathId)
    ) {
      return
    }
    let serializedEvent: string
    try {
      serializedEvent = JSON.stringify(publicActivityEvent(event))
    } catch {
      cleanup('stream_overloaded')
      return
    }
    if (Buffer.byteLength(serializedEvent, 'utf8') > maximumEventBytes) {
      cleanup('stream_overloaded')
      return
    }
    if (!operationId) {
      if (!writeActivitySsePayload(res, 'activity', serializedEvent)) {
        cleanup('client_backpressure', true, false)
      }
      return
    }
    if (pendingEvents.length >= MAX_PENDING_ACTIVITY_STREAM_EVENTS) {
      cleanup('stream_overloaded')
      return
    }
    pendingEvents.push(serializedEvent)
    void drainPendingEvents()
  }

  try {
    if (operationId && actionContext) {
      const expiresAt = Date.parse(actionContext.expiresAt)
      const expireStream = () => {
        if (closed) return
        const remainingMs = expiresAt - Date.now()
        if (remainingMs <= 0) {
          cleanup('authority_expired')
          return
        }
        expiryTimer = setTimeout(expireStream, Math.min(remainingMs, 2_147_483_647))
      }
      expireStream()
      if (closed) return
    }

    const registration = handlers.activityStreamHandler(onActivity)
    unsubscribe = registration.unsubscribe
    if (closed) {
      unsubscribe()
      unsubscribe = null
      return
    }
    if (
      !writeActivitySseEvent(res, 'open', {
        hostRef: registration.hostRef,
        ts: new Date().toISOString(),
      })
    ) {
      cleanup('client_backpressure', true, false)
      return
    }

    keepalive = setInterval(() => {
      if (operationId && actionContext && Date.parse(actionContext.expiresAt) <= Date.now()) {
        cleanup('authority_expired')
        return
      }
      if (!res.write(': keepalive\n\n')) cleanup('client_backpressure', true, false)
    }, 15000)

    res.on('close', () => cleanup(undefined, false))
  } catch {
    if (!writeActivitySseEvent(res, 'error', { message: 'Activity stream unavailable' })) {
      cleanup('client_backpressure', true, false)
      return
    }
    cleanup('upstream_unavailable')
  }
}

/**
 * IronClaw invariant #2 (P.3 §4.4): the resume after approve is fire-and-forget
 * inside `AgentStateMachine.handleApproval` (stateMachine.ts:346). If the
 * resume fails with `approval_expired` (spillover refs gone), this endpoint
 * still returns 200 OK with `{ success: true }`. The user-visible error
 * surfaces via the SSE `task:failed` event with `error.code = 'approval_expired'`
 * → ChannelDispatcher routes it back to Telegram/Slack/Email/Desktop.
 *
 * Returning 410 here would force callers to wait minutes for the resume
 * (re-execution of the remaining batch after the approved tool) before
 * acknowledging the click — not worth the latency.
 */
export async function handleApprovalRoute(
  req: Request,
  res: Response,
  approved: boolean,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.approvalHandler) {
      json(res, 501, { success: false, error: 'Approval handler not configured' })
      return
    }

    const parsed = req.body as Record<string, unknown>
    const caller = getRuntimeCallerContext(req)

    if (caller?.caller === 'rpc-proxy' && !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }

    const userId =
      caller?.caller === 'rpc-proxy' ? caller.userId : (parsed.userId as string | undefined)
    const requestId = parsed.requestId as string | undefined
    const requestIdValidation = validateHostApprovalRequestId(requestId)
    if (!userId || !requestIdValidation.ok) {
      badRequest(res, 'Missing userId or requestId')
      return
    }
    const validatedRequestId = requestIdValidation.requestId as string
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller?.actionContextV2?.target?.hostRef,
        taskId: typeof parsed.taskId === 'string' ? parsed.taskId.trim() : undefined,
        action: approved ? 'approve' : 'deny',
        approvalRequestId: validatedRequestId,
      })
    ) {
      return
    }

    let channelType = parsed.channelType as string | undefined
    let channelId = parsed.channelId as string | undefined
    if (caller?.caller === 'rpc-proxy') {
      channelType = 'rpc'
      channelId = caller.hostRef
    } else {
      if (
        channelRuntimeSourceMismatch(caller, {
          channelType,
          channelId,
          sender: userId,
        })
      ) {
        json(res, 403, { error: 'Runtime edge source mismatch' })
        return
      }
      // A reader caller decides only for its own channel. A Desktop card is
      // bound to channel type rpc, and its decision comes through rpc-proxy.
      if (readerChannelRefused(channelType)) {
        json(res, 403, { error: READER_CHANNEL_REQUIRED_ERROR })
        return
      }
    }

    // Persistent consent must be an explicit boolean: a truthy string such as
    // "false" must never turn into an exact-name allowlist entry. A denial
    // ignores the field, so it is never rejected over it.
    const alwaysApprove = approved ? (parsed.alwaysApprove ?? false) : false
    if (typeof alwaysApprove !== 'boolean') {
      badRequest(res, 'alwaysApprove must be a boolean')
      return
    }
    const shellAction = readShellAction(parsed.shellAction)
    if (shellAction === 'invalid') {
      badRequest(res, 'shellAction must be once, command, or shell')
      return
    }

    const decision: ApprovalDecision = {
      userId,
      requestId: validatedRequestId,
      approved,
      alwaysApprove: approved && alwaysApprove,
      channelType,
      channelId,
      ...(approved && shellAction ? { shellAction } : {}),
    }

    logger.info(
      { detail: approved ? 'Approval' : 'Denial', userId, requestId: validatedRequestId },
      '[Server] from for request'
    )
    const result = await handlers.approvalHandler(decision)
    json(res, 200, result)
  } catch (error) {
    logger.error(
      { detail: approved ? 'approval' : 'denial', err: error },
      '[Server] Error handling approval decision'
    )
    json(res, 500, {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

function readShellAction(value: unknown): ShellAction | undefined | 'invalid' {
  if (value === undefined) return undefined
  if (value === 'once' || value === 'command' || value === 'shell') return value
  return 'invalid'
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isOptionalProviderDirectoryUserId(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && UUID_RE.test(value))
}

function isProviderIdentity(
  value: unknown
): value is ProviderWorkflowApprovalDecision['providerIdentity'] {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const hasRequiredIdentity =
    (record.medium === 'telegram' || record.medium === 'slack' || record.medium === 'teams') &&
    typeof record.providerUserId === 'string' &&
    record.providerUserId.trim().length > 0 &&
    typeof record.providerChannelId === 'string' &&
    record.providerChannelId.trim().length > 0 &&
    typeof record.providerEventId === 'string' &&
    record.providerEventId.trim().length > 0
  if (!hasRequiredIdentity) return false
  if (
    record.providerChannelType !== undefined &&
    record.providerChannelType !== null &&
    (typeof record.providerChannelType !== 'string' ||
      record.providerChannelType.trim().length === 0)
  ) {
    return false
  }
  if (!isOptionalProviderDirectoryUserId(record.providerDirectoryUserId)) return false
  if (record.medium === 'slack' || record.medium === 'teams') {
    return (
      typeof record.providerWorkspaceId === 'string' && record.providerWorkspaceId.trim().length > 0
    )
  }
  return true
}

function isProviderResolveIdentity(
  value: unknown
): value is ProviderWorkflowApprovalResolve['providerIdentity'] {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const hasRequiredIdentity =
    (record.medium === 'telegram' || record.medium === 'slack' || record.medium === 'teams') &&
    typeof record.providerUserId === 'string' &&
    record.providerUserId.trim().length > 0 &&
    typeof record.providerChannelId === 'string' &&
    record.providerChannelId.trim().length > 0
  if (!hasRequiredIdentity) return false
  if (!isOptionalProviderDirectoryUserId(record.providerDirectoryUserId)) return false
  if (record.medium === 'slack' || record.medium === 'teams') {
    return (
      typeof record.providerWorkspaceId === 'string' && record.providerWorkspaceId.trim().length > 0
    )
  }
  return true
}

function isProviderMessageCopy(value: unknown): value is ProviderMessageCopy {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    record.id.length >= 1 &&
    record.id.length <= 256 &&
    typeof record.text === 'string' &&
    record.text.length <= 300
  )
}

export async function handleProviderMessageAuthorizationRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.providerMessageAuthorizationHandler) {
      json(res, 501, { authorized: false, error: 'Provider authorization is not configured' })
      return
    }
    const parsed = req.body as Record<string, unknown>
    if (!isProviderResolveIdentity(parsed.providerIdentity)) {
      badRequest(res, 'providerIdentity is required')
      return
    }
    const { message } = parsed
    if (message !== undefined && !isProviderMessageCopy(message)) {
      badRequest(res, 'message must have an id of 1 to 256 characters and a text of at most 300')
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: parsed.providerIdentity.medium,
        channelId: parsed.providerIdentity.providerChannelId,
        sender: parsed.providerIdentity.providerUserId,
      })
    ) {
      json(res, 403, { authorized: false, error: 'Runtime edge source mismatch' })
      return
    }
    const result = await handlers.providerMessageAuthorizationHandler({
      providerIdentity: parsed.providerIdentity,
      ...(message ? { message: { id: message.id, text: message.text } } : {}),
    })
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error authorizing provider message')
    json(res, 500, { authorized: false, error: 'Provider authorization unavailable' })
  }
}

/**
 * Slack context sender classification (channel-reader only). The body is
 * forwarded to control-api unchanged and its status and body are relayed;
 * this route never answers 404 itself, because channel-reader reads a Host
 * 404 as a Host without this route.
 */
export async function handleSlackContextSendersRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.slackContextSendersHandler) {
      json(res, 501, { error: 'Slack context sender classification is not configured' })
      return
    }
    const parsed = req.body as Record<string, unknown>
    const providerTarget = parsed?.providerTarget
    if (
      !providerTarget ||
      typeof providerTarget !== 'object' ||
      Array.isArray(providerTarget) ||
      typeof parsed.providerWorkspaceId !== 'string' ||
      parsed.providerWorkspaceId.trim().length === 0 ||
      !Array.isArray(parsed.senderIds) ||
      parsed.senderIds.some(id => typeof id !== 'string')
    ) {
      badRequest(res, 'providerTarget, providerWorkspaceId and senderIds are required')
      return
    }
    const result = await handlers.slackContextSendersHandler({
      providerTarget: providerTarget as Record<string, unknown>,
      providerWorkspaceId: parsed.providerWorkspaceId,
      senderIds: parsed.senderIds as string[],
    })
    json(res, result.status, result.body)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error classifying Slack context senders')
    json(res, 502, { error: 'Slack context sender classification unavailable' })
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

/**
 * Teams context sender classification (channel-reader only). As for Slack, the
 * body is forwarded unchanged, control-api's status and body are relayed, and
 * this route never answers 404 itself.
 */
export async function handleTeamsContextSendersRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.teamsContextSendersHandler) {
      json(res, 501, { error: 'Teams context sender classification is not configured' })
      return
    }
    const parsed = req.body as Record<string, unknown>
    const providerTarget = parsed?.providerTarget
    if (
      !providerTarget ||
      typeof providerTarget !== 'object' ||
      Array.isArray(providerTarget) ||
      typeof parsed.providerWorkspaceId !== 'string' ||
      parsed.providerWorkspaceId.trim().length === 0 ||
      !isStringArray(parsed.userIds) ||
      !isStringArray(parsed.applicationIds)
    ) {
      badRequest(
        res,
        'providerTarget, providerWorkspaceId, userIds and applicationIds are required'
      )
      return
    }
    const result = await handlers.teamsContextSendersHandler({
      providerTarget: providerTarget as Record<string, unknown>,
      providerWorkspaceId: parsed.providerWorkspaceId,
      userIds: parsed.userIds,
      applicationIds: parsed.applicationIds,
    })
    json(res, result.status, result.body)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error classifying Teams context senders')
    json(res, 502, { error: 'Teams context sender classification unavailable' })
  }
}

export async function handleProviderWorkflowApprovalDecisionRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.providerWorkflowApprovalDecisionHandler) {
      json(res, 501, { success: false, error: 'Provider decision handler not configured' })
      return
    }

    const parsed = req.body as Record<string, unknown>
    const approvalRequestId =
      typeof parsed.approvalRequestId === 'string' ? parsed.approvalRequestId.trim() : ''
    if (!UUID_RE.test(approvalRequestId)) {
      badRequest(res, 'Invalid approvalRequestId format')
      return
    }
    if (parsed.decision !== 'approve' && parsed.decision !== 'deny') {
      badRequest(res, "decision must be 'approve' or 'deny'")
      return
    }
    if (!isProviderIdentity(parsed.providerIdentity)) {
      badRequest(res, 'providerIdentity is required')
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: parsed.providerIdentity.medium,
        channelId: parsed.providerIdentity.providerChannelId,
        sender: parsed.providerIdentity.providerUserId,
      })
    ) {
      json(res, 403, { error: 'Runtime edge source mismatch' })
      return
    }
    const note = parsed.note === undefined || parsed.note === null ? null : String(parsed.note)
    if (note && note.length > 1000) {
      badRequest(res, 'note exceeds maximum length of 1000 characters')
      return
    }

    const result = await handlers.providerWorkflowApprovalDecisionHandler({
      approvalRequestId,
      decision: parsed.decision,
      providerIdentity: parsed.providerIdentity,
      note,
    })
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error handling provider workflow approval decision')
    json(res, 500, {
      success: false,
      error: 'Provider workflow approval decision unavailable',
    })
  }
}

export async function handleProviderWorkflowApprovalResolveRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.providerWorkflowApprovalResolveHandler) {
      json(res, 501, { error: 'Provider approval resolve handler not configured' })
      return
    }

    const parsed = req.body as Record<string, unknown>
    const recipeName = typeof parsed.recipeName === 'string' ? parsed.recipeName.trim() : ''
    if (!recipeName) {
      badRequest(res, 'recipeName is required')
      return
    }
    if (!isProviderResolveIdentity(parsed.providerIdentity)) {
      badRequest(res, 'providerIdentity is required')
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: parsed.providerIdentity.medium,
        channelId: parsed.providerIdentity.providerChannelId,
        sender: parsed.providerIdentity.providerUserId,
      })
    ) {
      json(res, 403, { error: 'Runtime edge source mismatch' })
      return
    }

    const result = await handlers.providerWorkflowApprovalResolveHandler({
      recipeName,
      providerIdentity: parsed.providerIdentity,
    })
    if (result.status === 'found') {
      json(res, 200, { approvalRequestId: result.approvalRequestId })
      return
    }
    if (result.status === 'not_found') {
      json(res, 404, { error: 'pending_workflow_approval_not_found' })
      return
    }
    if (result.status === 'ambiguous') {
      json(res, 409, { error: 'pending_workflow_approval_ambiguous' })
      return
    }
    json(res, 502, { error: result.error })
  } catch (error) {
    logger.error({ err: error }, '[Server] Error resolving provider workflow approval')
    json(res, 500, {
      error: 'Provider workflow approval resolve unavailable',
    })
  }
}

function isWorkflowResultSource(value: unknown): value is ProviderWorkflowResultRequest['source'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  return (
    (source.channelType === 'telegram' ||
      source.channelType === 'slack' ||
      source.channelType === 'teams') &&
    typeof source.channelId === 'string' &&
    source.channelId.trim().length > 0 &&
    typeof source.sender === 'string' &&
    source.sender.trim().length > 0 &&
    typeof source.messageId === 'string' &&
    source.messageId.trim().length > 0 &&
    typeof source.timestamp === 'string' &&
    source.timestamp.trim().length > 0 &&
    (source.threadId === undefined || typeof source.threadId === 'string')
  )
}

/** A Teams channel conversation id: the channel id, then one `;messageid=<root>` suffix. */
const TEAMS_CONVERSATION_MESSAGE_SUFFIX_RE = /^;messageid=[^;?&]+$/i
/** A `messageid=` parameter anywhere in an id: such an identity already names a thread. */
const TEAMS_MESSAGE_ID_PARAM_RE = /[;?&]messageid=/i

/**
 * True when the source conversation is the one the identity was resolved for.
 * Slack, Telegram and Teams chats use one id for both. A Teams channel identity
 * names the channel, and its source names a thread of that channel.
 */
function sourceIsIdentityConversation(
  identity: ProviderWorkflowResultRequest['providerIdentity'],
  source: ProviderWorkflowResultRequest['source']
): boolean {
  if (identity.providerChannelId === source.channelId) return true
  if (identity.medium !== 'teams') return false
  if (TEAMS_MESSAGE_ID_PARAM_RE.test(identity.providerChannelId)) return false
  if (!source.channelId.startsWith(identity.providerChannelId)) return false
  return TEAMS_CONVERSATION_MESSAGE_SUFFIX_RE.test(
    source.channelId.slice(identity.providerChannelId.length)
  )
}

export async function handleProviderWorkflowResultRequestRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.providerWorkflowResultRequestHandler) {
      json(res, 501, { success: false, error: 'Provider workflow result handler not configured' })
      return
    }

    const parsed = req.body as Record<string, unknown>
    const workflowName = typeof parsed.workflowName === 'string' ? parsed.workflowName.trim() : ''
    const workflowRunId =
      typeof parsed.workflowRunId === 'string' ? parsed.workflowRunId.trim() : ''
    const artifactName = typeof parsed.artifactName === 'string' ? parsed.artifactName.trim() : ''
    if (!workflowName && !workflowRunId) {
      badRequest(res, 'workflowName or workflowRunId is required')
      return
    }
    if (workflowName && workflowRunId) {
      badRequest(res, 'workflowName and workflowRunId are mutually exclusive')
      return
    }
    if (artifactName && !workflowRunId) {
      badRequest(res, 'artifactName requires workflowRunId')
      return
    }
    if (
      workflowRunId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workflowRunId)
    ) {
      badRequest(res, 'workflowRunId must be a UUID')
      return
    }
    if (!isProviderResolveIdentity(parsed.providerIdentity)) {
      badRequest(res, 'providerIdentity is required')
      return
    }
    if (!isWorkflowResultSource(parsed.source)) {
      badRequest(res, 'source is required')
      return
    }
    if (
      parsed.providerIdentity.medium !== parsed.source.channelType ||
      !sourceIsIdentityConversation(parsed.providerIdentity, parsed.source) ||
      parsed.providerIdentity.providerUserId !== parsed.source.sender
    ) {
      json(res, 403, { success: false, error: 'Provider identity/source mismatch' })
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: parsed.source.channelType,
        channelId: parsed.source.channelId,
        sender: parsed.source.sender,
      })
    ) {
      json(res, 403, { success: false, error: 'Runtime edge source mismatch' })
      return
    }

    const result = await handlers.providerWorkflowResultRequestHandler(
      {
        ...(workflowName ? { workflowName } : {}),
        ...(workflowRunId ? { workflowRunId } : {}),
        ...(artifactName ? { artifactName } : {}),
        providerIdentity: parsed.providerIdentity,
        source: parsed.source,
      },
      getRuntimeCallerContext(req)
    )
    json(res, result.success ? 200 : 403, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error handling provider workflow result request')
    json(res, 500, {
      success: false,
      error: 'Provider workflow result request unavailable',
    })
  }
}

function bodyRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : []
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** A `<namespace>/<name>` CommunicationChannel ref: two non-blank parts, no whitespace. */
function communicationChannelRefParam(value: unknown): string | null {
  const ref = nullableString(value)
  if (!ref || /\s/.test(ref)) return null
  const parts = ref.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  return ref
}

type TelegramRouteProviderTarget = {
  hostRef: string
  communicationChannelNamespace: string
  communicationChannelName: string
  providerBotId?: string
  providerBotUsername?: string
}

function normalizeTelegramRouteProviderTarget(value: unknown): TelegramRouteProviderTarget | null {
  const providerTarget = bodyRecord(value)
  const hostRef = nullableString(providerTarget.hostRef)
  const communicationChannelNamespace = nullableString(providerTarget.communicationChannelNamespace)
  const communicationChannelName = nullableString(providerTarget.communicationChannelName)
  if (!hostRef || !communicationChannelNamespace || !communicationChannelName) return null
  const providerBotId = nullableString(providerTarget.providerBotId)
  const providerBotUsername = nullableString(providerTarget.providerBotUsername)
  return {
    hostRef,
    communicationChannelNamespace,
    communicationChannelName,
    ...(providerBotId ? { providerBotId } : {}),
    ...(providerBotUsername ? { providerBotUsername } : {}),
  }
}

export async function handleWorkflowApprovalNotificationClaimRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.workflowApprovalNotificationClaimHandler) {
      json(res, 501, {
        deliveries: [],
        error: 'Workflow approval notification handler not configured',
      })
      return
    }
    const body = bodyRecord(req.body)
    const medium = nullableString(body.medium)
    if (medium !== 'telegram' && medium !== 'slack' && medium !== 'teams') {
      badRequest(res, 'medium is required')
      return
    }
    const providerWorkspaceId = nullableString(body.providerWorkspaceId)
    // A Slack or Teams group claims by its CommunicationChannel ref in one
    // workspace and lists no conversations; Telegram groups list conversations.
    let providerChannelIds: string[] = []
    let communicationChannelRef: string | null = null
    if (medium === 'slack' || medium === 'teams') {
      communicationChannelRef = communicationChannelRefParam(body.communicationChannelRef)
      if (!communicationChannelRef) {
        badRequest(res, 'communicationChannelRef is required')
        return
      }
      if (!providerWorkspaceId) {
        badRequest(res, 'providerWorkspaceId is required')
        return
      }
    } else {
      providerChannelIds = stringArray(body.providerChannelIds)
      if (providerChannelIds.length === 0) {
        badRequest(res, 'providerChannelIds are required')
        return
      }
    }
    const hostRef = nullableString(body.hostRef)
    if (!hostRef) {
      badRequest(res, 'hostRef is required')
      return
    }
    const limit = Number(body.limit ?? 10)
    const result = await handlers.workflowApprovalNotificationClaimHandler({
      medium,
      providerChannelIds,
      providerWorkspaceId,
      ...(communicationChannelRef ? { communicationChannelRef } : {}),
      hostRef,
      limit: Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 10,
    })
    if ('error' in result) {
      json(res, 502, { deliveries: [], error: result.error })
      return
    }
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error claiming workflow approval notifications')
    json(res, 500, { deliveries: [], error: 'Workflow approval notifications unavailable' })
  }
}

export async function handleWorkflowApprovalNotificationTerminalRoute(
  req: Request,
  res: Response,
  id: string,
  action: 'ack' | 'fail',
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.workflowApprovalNotificationTerminalHandler) {
      json(res, 501, { error: 'Workflow approval notification terminal handler not configured' })
      return
    }
    const body = bodyRecord(req.body)
    const medium = nullableString(body.medium)
    const providerUserId = nullableString(body.providerUserId)
    const providerChannelId = nullableString(body.providerChannelId)
    const hostRef = nullableString(body.hostRef)
    if (medium !== 'telegram' && medium !== 'slack' && medium !== 'teams') {
      badRequest(res, 'medium is required')
      return
    }
    if (!providerUserId || !providerChannelId || !hostRef) {
      badRequest(res, 'provider identity and hostRef are required')
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: medium,
        channelId: providerChannelId,
        sender: providerUserId,
      })
    ) {
      json(res, 403, { error: 'Runtime edge source mismatch' })
      return
    }
    const result = await handlers.workflowApprovalNotificationTerminalHandler(id, action, {
      medium,
      providerUserId,
      providerChannelId,
      providerWorkspaceId: nullableString(body.providerWorkspaceId),
      hostRef,
    })
    if (!result.ok) {
      json(res, 502, { error: result.error ?? 'notification delivery update failed' })
      return
    }
    res.status(204).end()
  } catch (error) {
    logger.error({ err: error }, '[Server] Error updating workflow approval notification')
    json(res, 500, { error: 'Workflow approval notification update unavailable' })
  }
}

export async function handleWorkflowApprovalMediumEnrollmentRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.workflowApprovalMediumEnrollmentHandler) {
      json(res, 501, {
        ok: false,
        error: 'Workflow approval medium enrollment handler not configured',
      })
      return
    }
    const body = bodyRecord(req.body)
    const nonce = nullableString(body.nonce)
    const medium = nullableString(body.medium)
    const providerUserId = nullableString(body.providerUserId)
    const providerChannelId = nullableString(body.providerChannelId)
    const communicationChannelRef = nullableString(body.communicationChannelRef)
    const providerDirectoryUserId = nullableString(body.providerDirectoryUserId)
    if (!nonce || (medium !== 'telegram' && medium !== 'slack' && medium !== 'teams')) {
      badRequest(res, 'nonce and medium are required')
      return
    }
    if (!providerUserId || !providerChannelId) {
      badRequest(res, 'provider identity is required')
      return
    }
    if (
      (body.providerDirectoryUserId !== undefined &&
        body.providerDirectoryUserId !== null &&
        providerDirectoryUserId === null) ||
      (providerDirectoryUserId !== null && !UUID_RE.test(providerDirectoryUserId))
    ) {
      badRequest(res, 'providerDirectoryUserId must be a GUID')
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: medium,
        channelId: providerChannelId,
        sender: providerUserId,
      })
    ) {
      json(res, 403, { error: 'Runtime edge source mismatch' })
      return
    }
    const result = await handlers.workflowApprovalMediumEnrollmentHandler({
      nonce,
      medium,
      providerUserId,
      ...(providerDirectoryUserId ? { providerDirectoryUserId } : {}),
      providerWorkspaceId: nullableString(body.providerWorkspaceId),
      providerChannelId,
      providerChannelType: nullableString(body.providerChannelType),
      providerChannelTitle: nullableString(body.providerChannelTitle),
      providerTeamId: nullableString(body.providerTeamId),
      providerTeamsChannelId: nullableString(body.providerTeamsChannelId),
      serviceUrl: nullableString(body.serviceUrl),
      communicationChannelRef,
    })
    json(res, result.ok ? 200 : 409, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error confirming workflow approval medium enrollment')
    json(res, 500, { ok: false, error: 'Workflow approval medium enrollment unavailable' })
  }
}

export async function handleTelegramWorkflowApprovalVerificationRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    if (!handlers.telegramWorkflowApprovalVerificationHandler) {
      json(res, 501, { ok: false, error: 'Telegram verification handler not configured' })
      return
    }
    const body = bodyRecord(req.body)
    const code = nullableString(body.code)
    const providerUserId = nullableString(body.providerUserId)
    const providerChannelId = nullableString(body.providerChannelId)
    const providerChannelType = nullableString(body.providerChannelType)
    const primaryProviderTarget = normalizeTelegramRouteProviderTarget(body.providerTarget)
    const providerTargets = [
      primaryProviderTarget,
      ...(Array.isArray(body.providerTargets)
        ? body.providerTargets.map(candidate => normalizeTelegramRouteProviderTarget(candidate))
        : []),
    ].filter((target): target is TelegramRouteProviderTarget => target !== null)
    if (!code || !providerUserId || !providerChannelId || !providerChannelType) {
      badRequest(res, 'telegram provider verification fields are required')
      return
    }
    if (!primaryProviderTarget) {
      badRequest(res, 'providerTarget is required')
      return
    }
    if (
      channelRuntimeSourceMismatch(getRuntimeCallerContext(req), {
        channelType: 'telegram',
        channelId: providerChannelId,
        sender: providerUserId,
      })
    ) {
      json(res, 403, { error: 'Runtime edge source mismatch' })
      return
    }
    const result = await handlers.telegramWorkflowApprovalVerificationHandler({
      code,
      providerUserId,
      providerChannelId,
      providerChannelType,
      providerTarget: primaryProviderTarget,
      providerTargets,
    })
    json(res, result.ok ? 200 : 409, result)
  } catch (error) {
    logger.error(
      { err: error },
      '[Server] Error confirming Telegram workflow approval verification'
    )
    json(res, 500, { ok: false, error: 'Telegram workflow approval verification unavailable' })
  }
}

export async function handleTaskResultRoute(
  req: Request,
  res: Response,
  taskId: string,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller?.actionContextV2?.target?.hostRef,
        taskId,
      })
    ) {
      return
    }
    if (!handlers.taskResultHandler) {
      json(res, 501, { success: false, error: 'Task result handler not configured' })
      return
    }

    const result = await handlers.taskResultHandler(taskId, getRuntimeCallerContext(req))
    if (result === null) {
      json(res, 404, { error: 'Task not found' })
      return
    }
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error getting task result')
    json(res, 500, {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

export function handleCronResultsRoute(req: Request, res: Response, handlers: RouteHandlers): void {
  if (!handlers.cronResultsHandler) {
    json(res, 501, { results: [] })
    return
  }

  const results = handlers.cronResultsHandler(getRuntimeCallerContext(req))
  json(res, 200, { results })
}

export function handleCronResultAckRoute(
  req: Request,
  res: Response,
  taskId: string,
  handlers: RouteHandlers
): void {
  if (!handlers.cronResultAckHandler) {
    json(res, 501, { success: false, error: 'Handler not configured' })
    return
  }

  const deleted = handlers.cronResultAckHandler(taskId, getRuntimeCallerContext(req))
  json(res, 200, { success: deleted })
}

export async function handleSessionsListRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    if (hasBracketedQueryVariant(req.query, ['agent', 'cursor', 'limit'])) {
      badRequest(res, 'Invalid session pagination query')
      return
    }
    if (req.query.agent !== undefined && typeof req.query.agent !== 'string') {
      badRequest(res, 'Invalid session agent')
      return
    }
    const agent = typeof req.query.agent === 'string' ? req.query.agent.trim() : undefined
    if (agent !== undefined && !isSafeAgentRouteSegment(agent)) {
      badRequest(res, 'Invalid session agent')
      return
    }
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller.actionContextV2?.target?.hostRef,
        agent,
      })
    ) {
      return
    }
    const cursor = parseSessionsCursorParam(
      req.query.cursor,
      sessionsCursorScope(caller.userId, agent)
    )
    if (cursor === null) {
      badRequest(res, 'Invalid sessions cursor')
      return
    }
    const rawLimit = parseUnsignedIntegerParam(req.query.limit)
    if (rawLimit === null || (rawLimit !== undefined && rawLimit < 1)) {
      badRequest(res, 'limit must be a positive integer')
      return
    }
    if (!handlers.sessionsListHandler) {
      json(res, 501, { error: 'Sessions handler not configured' })
      return
    }
    const limit =
      rawLimit === undefined ? (cursor ? 50 : undefined) : Math.min(rawLimit, SESSIONS_LIMIT_CAP)
    const result = await handlers.sessionsListHandler(caller.userId, { agent, limit, cursor })
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error listing sessions')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

/**
 * T3.1 — GET /v1/runtime/sessions/search. Authenticated full-text search over
 * the trusted-edge user's history. `userSub` comes from rpc-proxy's validated
 * action context; caller-supplied `?user=` is silently ignored.
 *
 * Status codes:
 *   - 200: results returned (possibly empty).
 *   - 400: missing `q`.
 *   - 401: missing/invalid auth.
 *   - 501: search handler not wired (memory mode / feature OFF).
 *   - 500: backend error (SQL failure, e.g. malformed FTS5 expression).
 */
export async function handleSessionSearchRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    if (!handlers.sessionSearchHandler) {
      json(res, 501, { error: 'Session search handler not configured' })
      return
    }
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller.actionContextV2?.target?.hostRef,
      })
    ) {
      return
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    if (!q) {
      badRequest(res, 'q is required')
      return
    }

    const scope =
      req.query.scope === 'all_channels' ? ('all_channels' as const) : ('this_channel' as const)
    const since = typeof req.query.since === 'string' ? req.query.since : undefined
    const channelType = typeof req.query.channel === 'string' ? req.query.channel : undefined

    const limitRaw = Number(req.query.limit ?? 20)
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 20, 1), 50)

    const result = await handlers.sessionSearchHandler({
      userSub: caller.userId,
      query: q,
      scope,
      channelType,
      since,
      limit,
    })
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error searching sessions')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

export async function handleSessionMessagesRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    const agent = String(req.params.agent || '').trim()
    const chatId = String(req.params.chatId || '').trim()
    if (!isSafeAgentRouteSegment(agent) || !isSafeRouteSegment(chatId)) {
      badRequest(res, 'Invalid agent or chatId')
      return
    }
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller.actionContextV2?.target?.hostRef,
        agent,
        chatId,
      })
    ) {
      return
    }
    const invalidQueryShape = ['limit', 'beforeTurn', 'afterTurn'].some(
      key => req.query[key] !== undefined && typeof req.query[key] !== 'string'
    )
    if (
      invalidQueryShape ||
      hasBracketedQueryVariant(req.query, ['limit', 'beforeTurn', 'afterTurn'])
    ) {
      badRequest(res, 'pagination parameters must be specified once')
      return
    }
    const rawLimit = parseUnsignedIntegerParam(req.query.limit)
    const rawBeforeTurn = parseUnsignedIntegerParam(req.query.beforeTurn)
    const rawAfterTurn = parseUnsignedIntegerParam(req.query.afterTurn)
    if (rawBeforeTurn === null || (rawBeforeTurn !== undefined && rawBeforeTurn < 1)) {
      badRequest(res, 'beforeTurn must be a positive integer')
      return
    }
    if (rawAfterTurn === null || (rawAfterTurn !== undefined && rawAfterTurn < 0)) {
      badRequest(res, 'afterTurn must be a non-negative integer')
      return
    }
    if (rawBeforeTurn !== undefined && rawAfterTurn !== undefined) {
      badRequest(res, 'beforeTurn and afterTurn are mutually exclusive')
      return
    }
    if (rawLimit === null || (rawLimit !== undefined && rawLimit < 1)) {
      badRequest(res, 'limit must be a positive integer')
      return
    }
    if (!handlers.sessionMessagesHandler) {
      json(res, 501, { error: 'Sessions handler not configured' })
      return
    }
    const limit =
      rawLimit === undefined
        ? rawBeforeTurn !== undefined || rawAfterTurn !== undefined
          ? 80
          : undefined
        : Math.min(rawLimit, MESSAGES_LIMIT_CAP)
    const beforeTurn = rawBeforeTurn
    const afterTurn = rawAfterTurn
    const result = await handlers.sessionMessagesHandler(caller.userId, agent, chatId, {
      limit,
      beforeTurn,
      afterTurn,
    })
    if (result === null) {
      // Same body regardless of "never existed" vs "belongs to someone else" — enumeration-defense.
      json(res, 404, { error: 'session not found' })
      return
    }
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error fetching session messages')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

export async function handleContextBreakdownRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    // AUTH INVARIANT (load-bearing): the userSub is derived from the verified
    // rpc-proxy edge caller, NEVER from a client param/query/body. The session
    // key is built server-side as `${userSub}:rpc:${agent}:${chatId}`, so a
    // caller cannot construct another user's key. See F1.5 of the plan.
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    const agent = String(req.params.agent || '').trim()
    const chatId = String(req.params.chatId || '').trim()
    if (!isSafeAgentRouteSegment(agent) || !isSafeRouteSegment(chatId)) {
      badRequest(res, 'Invalid agent or chatId')
      return
    }
    if (!handlers.contextBreakdownHandler) {
      json(res, 501, { error: 'Sessions handler not configured' })
      return
    }
    const result = await handlers.contextBreakdownHandler(caller.userId, agent, chatId)
    if (result === null) {
      // Same body regardless of "never existed" vs "belongs to someone else" — enumeration-defense.
      json(res, 404, { error: 'session not found' })
      return
    }
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error fetching context breakdown')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

/**
 * R2 — GET /v1/runtime/models. Read-only projection of the in-memory allowlist
 * for the Host's provider, plus the per-session selection when `?chatId=` is
 * passed. `runtimeEdgeGuard(['rpc-proxy'])` at the server layer guarantees a
 * verified edge user + hostRef; the session lookup is scoped server-side to
 * `${userId}:rpc:${hostRef}:${chatId}` (anti-enumeration, same as /messages).
 */
export async function handleModelsListRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId || !caller.hostRef) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    if (!handlers.modelsListHandler) {
      json(res, 501, { error: 'Models handler not configured' })
      return
    }
    const chatId = typeof req.query.chatId === 'string' ? req.query.chatId.trim() : ''
    const agent = typeof req.query.agent === 'string' ? req.query.agent.trim() : ''
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller.actionContextV2?.target?.hostRef,
        agent: agent || undefined,
        chatId: chatId || undefined,
      })
    ) {
      return
    }
    const result = await handlers.modelsListHandler(
      caller.userId,
      caller.hostRef,
      chatId || undefined
    )
    json(res, 200, result)
  } catch (error) {
    logger.error({ err: error }, '[Server] Error listing models')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

/**
 * R2 — POST /v1/runtime/model `{ chatId, model }`. `chatId` is MANDATORY (no
 * global model switch in v1). Validates `model ∈ allowlist` (403
 * `model_not_allowed`, degraded → only the Host default), persists the session
 * selection and responds `{ effective:'next-task', provider, model }`.
 */
export async function handleSetModelRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId || !caller.hostRef) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    if (!handlers.setModelHandler) {
      json(res, 501, { error: 'Set model handler not configured' })
      return
    }
    const body = (req.body as Record<string, unknown>) || {}
    const modelRequest = validateHostModelSelectionRequest(body)
    if (!modelRequest.ok) {
      badRequest(res, modelRequest.error)
      return
    }
    const { chatId, model, expectedRevision } = modelRequest
    const agent = typeof body.agent === 'string' ? body.agent.trim() : ''
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller.actionContextV2?.target?.hostRef,
        agent: agent || undefined,
        chatId,
        provider: provider || undefined,
        model,
      })
    ) {
      return
    }
    const result = await handlers.setModelHandler(
      caller.userId,
      caller.hostRef,
      chatId,
      model,
      expectedRevision
    )
    if (!result.ok) {
      json(res, result.reason === 'model_selection_conflict' ? 409 : 403, {
        error: result.reason,
        provider: result.provider,
        model: result.model,
        ...(result.modelSelectionRevision === undefined
          ? {}
          : { modelSelectionRevision: result.modelSelectionRevision }),
      })
      return
    }
    json(res, 200, {
      effective: 'next-task',
      provider: result.provider,
      model: result.model,
      ...(result.modelSelectionRevision === undefined
        ? {}
        : { modelSelectionRevision: result.modelSelectionRevision }),
    })
  } catch (error) {
    logger.error({ err: error }, '[Server] Error setting model')
    if (isSessionOwnershipError(error)) {
      json(res, 403, { error: 'session access denied' })
      return
    }
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

/**
 * Spec 15 Fase B — PATCH /v1/runtime/sessions/:agent/:chatId/name `{ title }`.
 * Overwrites the session title from an explicit user rename. `:agent`/`:chatId`
 * come from the path (same key derivation as the read routes); the title comes
 * from the body and is sanitized + validated by the shared core. Uniform 404 for
 * missing / foreign / channel sessions (anti-enumeration). The raw title is NEVER
 * logged — user content (§5).
 */
export async function handleSetTitleRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    const agent = String(req.params.agent || '').trim()
    const chatId = String(req.params.chatId || '').trim()
    if (!isSafeAgentRouteSegment(agent) || !isSafeRouteSegment(chatId)) {
      badRequest(res, 'Invalid agent or chatId')
      return
    }
    if (
      rejectV2TargetMismatch(req, res, {
        hostRef: caller.actionContextV2?.target?.hostRef,
        agent,
        chatId,
        action: 'rename',
      })
    ) {
      return
    }
    if (!handlers.setTitleHandler) {
      json(res, 501, { error: 'Set title handler not configured' })
      return
    }
    const body = (req.body as Record<string, unknown>) || {}
    // All title-validity logic (sanitize, non-empty, cap) lives in the core so
    // it stays single-sourced (D4); a non-string body.title becomes '' → invalid.
    const rawTitle = typeof body.title === 'string' ? body.title : ''
    const result = await handlers.setTitleHandler(caller.userId, agent, chatId, rawTitle)
    if (!result.ok) {
      if (result.reason === 'not_found') {
        json(res, 404, { error: 'session not found' })
        return
      }
      json(res, 400, { error: 'invalid title' })
      return
    }
    json(res, 200, { ok: true, title: result.title })
  } catch (error) {
    logger.error({ err: error }, '[Server] Error setting session title')
    json(res, 500, { error: error instanceof Error ? error.message : 'Unknown error' })
  }
}

/**
 * PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode `{ mode }`.
 * Same ownership as rename: a missing session and another user's session are
 * both 404, and no row is created. The body is validated again here. The
 * stored mode is the requested value; the response also carries the live
 * ceiling, channel cap, and effective mode. The raw body is not logged.
 */
export async function handleSetApprovalModeRoute(
  req: Request,
  res: Response,
  handlers: RouteHandlers
): Promise<void> {
  // Hash of the rpc session key, set once the target is validated. It is not
  // the `session` of the approval logs, which hash Conversation.id; the route
  // never sees that id.
  let sessionKeyLogId: string | undefined
  try {
    const caller = getRuntimeCallerContext(req)
    if (caller?.caller !== 'rpc-proxy' || !caller.userId) {
      json(res, 401, { error: 'Missing rpc edge caller context' })
      return
    }
    const agent = String(req.params.agent || '').trim()
    const chatId = String(req.params.chatId || '').trim()
    if (!isSafeAgentRouteSegment(agent) || !isSafeRouteSegment(chatId)) {
      badRequest(res, 'Invalid agent or chatId')
      return
    }
    if (!handlers.setApprovalModeHandler) {
      json(res, 501, { error: 'Set approval mode handler not configured' })
      return
    }
    sessionKeyLogId = approvalLogId(
      serializeSessionKey({
        userId: caller.userId,
        channelType: 'rpc',
        channelId: agent,
        threadId: chatId,
      })
    )
    const body = (req.body as Record<string, unknown>) || {}
    const rawMode = typeof body.mode === 'string' ? body.mode : ''
    const result = await handlers.setApprovalModeHandler(caller.userId, agent, chatId, rawMode)
    if (!result.ok) {
      if (result.reason === 'not_found') {
        json(res, 404, { error: 'session not found' })
        return
      }
      json(res, 400, { error: 'invalid mode' })
      return
    }
    json(res, 200, {
      approvalMode: result.approvalMode,
      modeCeiling: result.modeCeiling,
      channelCap: result.channelCap,
      effectiveApprovalMode: result.effectiveApprovalMode,
    })
  } catch (error) {
    // Not `err`: a store error's message can carry Conversation.id, which
    // embeds the user id. Only the class and the hashed session key are kept.
    logger.error(
      {
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
        ...(sessionKeyLogId ? { sessionKey: sessionKeyLogId } : {}),
      },
      '[Server] Error setting approval mode'
    )
    // A fixed body: the error message can carry Conversation.id.
    json(res, 500, { error: 'Set approval mode failed' })
  }
}

export async function handleProgressStreamRoute(
  req: Request,
  res: Response,
  taskId: string,
  handlers: RouteHandlers
): Promise<void> {
  const caller = getRuntimeCallerContext(req)
  if (
    rejectV2TargetMismatch(req, res, {
      hostRef: caller?.actionContextV2?.target?.hostRef,
      taskId,
    })
  ) {
    return
  }
  if (!handlers.progressStreamHandler) {
    json(res, 501, { error: 'Progress stream unavailable' })
    return
  }

  // SSE headers FIRST (before subscription to avoid race)
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  // Send a waiting event so the client knows the connection is alive while we
  // wait for the reporter to become available (the agent may not have dequeued
  // the task yet).
  writeSseEvent(res, 'waiting', { taskId, ts: new Date().toISOString() })

  // The handler may return a Promise (async wait for reporter) or synchronously
  const registrationOrPromise = handlers.progressStreamHandler(
    taskId,
    event => {
      writeSseEvent(res, event.type, event.data)
    },
    getRuntimeCallerContext(req)
  )
  const registration = await Promise.resolve(registrationOrPromise)

  if (!registration) {
    writeSseEvent(res, 'error', { message: 'task_not_found_or_expired' })
    res.end()
    return
  }

  writeSseEvent(res, 'open', { taskId, ts: new Date().toISOString() })

  const keepalive = setInterval(() => {
    res.write(': keepalive\n\n')
  }, 15_000)

  req.on('close', () => {
    clearInterval(keepalive)
    registration.unsubscribe()
  })
}
