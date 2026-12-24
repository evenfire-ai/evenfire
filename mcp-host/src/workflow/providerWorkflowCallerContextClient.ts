import { createHash } from 'node:crypto'
import type { ChannelProfile } from '../core/orchestration/turnContext'
import { WorkflowBrokerClient } from '../core/tools/workflowBrokerClient'
import {
  type EnvGetter,
  type WorkflowCallerContext,
  defaultEnv,
} from '../core/tools/workflowShared'
import { createWorkflowControlTokenProvider } from '../core/tools/workflowTokenProvider'
import type { TraceContextV1 } from '../core/types'
import type { IncomingMessage } from '../server'
import type { ProviderMessageCopy } from '../server/types'

export interface ProviderCallerOptions {
  /** Asks control-api for the channel profile as well; it answers one for Slack and Teams. */
  channelProfile: boolean
}

export interface ProviderCallerResolution {
  /** `null` when the message names no linked person. */
  callerContext: WorkflowCallerContext | null
  /** Present when it was asked for and the answer holds at least one valid field. */
  channelProfile?: ChannelProfile
}

const CONVERSATION_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/

function conversationIdForMessage(message: IncomingMessage): string {
  if (message.channelType === 'teams' && message.channelId.trim()) {
    return message.channelId.trim()
  }

  const raw =
    typeof message.threadId === 'string' && message.threadId.trim()
      ? message.threadId.trim()
      : `${message.channelType}:${message.channelId}:${message.sender}`
  if (CONVERSATION_ID_RE.test(raw)) return raw
  return `provider-${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`
}

function providerIdentityPayload(message: IncomingMessage): Record<string, unknown> | null {
  const identity = message.providerIdentity
  if (!identity) return null
  if (
    identity.medium !== 'telegram' &&
    identity.medium !== 'slack' &&
    identity.medium !== 'teams'
  ) {
    return null
  }
  if (!identity.providerUserId?.trim()) return null
  if (!identity.providerChannelId?.trim()) return null
  if (
    (identity.medium === 'slack' || identity.medium === 'teams') &&
    !identity.providerWorkspaceId?.trim()
  ) {
    return null
  }
  const providerDirectoryUserId =
    typeof identity.providerDirectoryUserId === 'string' && identity.providerDirectoryUserId.trim()
      ? identity.providerDirectoryUserId
      : undefined
  const serviceUrl =
    typeof identity.serviceUrl === 'string' && identity.serviceUrl.trim()
      ? identity.serviceUrl
      : undefined
  return {
    medium: identity.medium,
    providerUserId: identity.providerUserId,
    ...(providerDirectoryUserId ? { providerDirectoryUserId } : {}),
    ...(identity.providerWorkspaceId ? { providerWorkspaceId: identity.providerWorkspaceId } : {}),
    providerChannelId: identity.providerChannelId,
    ...(identity.providerChannelType ? { providerChannelType: identity.providerChannelType } : {}),
    ...(serviceUrl ? { serviceUrl } : {}),
    ...(identity.providerTarget ? { providerTarget: identity.providerTarget } : {}),
  }
}

/**
 * `<namespace>/<name>` of the CommunicationChannel in the message's
 * `providerTarget`, or undefined when either part is missing or blank.
 */
function communicationChannelRefOf(message: IncomingMessage): string | undefined {
  const target = message.providerIdentity?.providerTarget
  const namespace = target?.communicationChannelNamespace?.trim()
  const name = target?.communicationChannelName?.trim()
  if (!namespace || !name) return undefined
  return `${namespace}/${name}`
}

/**
 * The `channelProfile` of a resolve answer. It only describes the turn, so a
 * field that is not valid is left out and never fails the sender check.
 */
function channelProfileOf(value: unknown): ChannelProfile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { personName, appName, audience } = value as Record<string, unknown>
  const profile: ChannelProfile = {
    ...(typeof personName === 'string' && personName.trim() ? { personName } : {}),
    ...(typeof appName === 'string' && appName.trim() ? { appName } : {}),
    ...(audience === 'organization' || audience === 'selected' ? { audience } : {}),
  }
  return Object.keys(profile).length > 0 ? profile : undefined
}

/**
 * Asks control-api for the Evenfire user behind a channel message. Only the
 * authorization of a message passes `messageCopy`, which goes to control-api for the
 * operator to see if the sender is refused. Every other caller leaves it out.
 */
export async function resolveProviderWorkflowCallerContext(
  message: IncomingMessage | undefined,
  options: ProviderCallerOptions,
  getEnv: EnvGetter = defaultEnv,
  traceContext?: TraceContextV1 | null,
  messageCopy?: ProviderMessageCopy
): Promise<ProviderCallerResolution> {
  if (
    !message ||
    (message.channelType !== 'telegram' &&
      message.channelType !== 'slack' &&
      message.channelType !== 'teams')
  ) {
    return { callerContext: null }
  }

  const providerIdentity = providerIdentityPayload(message)
  if (!providerIdentity) return { callerContext: null }

  const client = new WorkflowBrokerClient(getEnv, createWorkflowControlTokenProvider(getEnv))
  const traceBinding =
    traceContext?.origin === 'channel_event' && traceContext.sessionId
      ? {
          runId: traceContext.runId,
          sessionId: traceContext.sessionId,
          origin: traceContext.origin,
        }
      : undefined
  const result = await client.request('/api/v1/workflow-approval-mediums/resolve', {
    method: 'POST',
    body: JSON.stringify({
      providerIdentity,
      ...(messageCopy ? { message: messageCopy } : {}),
      ...(traceBinding ? { traceBinding } : {}),
      ...(options.channelProfile ? { includeChannelProfile: true } : {}),
    }),
  })
  const record =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {}
  const userId = typeof record.userId === 'string' ? record.userId.trim() : ''
  if (!userId) return { callerContext: null }

  // #1640 R1-M3: the reply thread is `replyThreadId` when channel-reader sends
  // the key (`null` = top-level); an older channel-reader sends only `threadId`.
  const replyThread = message.replyThreadId !== undefined ? message.replyThreadId : message.threadId
  const sourceThreadId = replyThread?.trim()
  const communicationChannelRef = communicationChannelRefOf(message)
  const serviceUrl =
    typeof message.providerIdentity?.serviceUrl === 'string' &&
    message.providerIdentity.serviceUrl.trim()
      ? message.providerIdentity.serviceUrl
      : undefined

  const callerContext: WorkflowCallerContext = {
    targetUserId: userId,
    conversationId: conversationIdForMessage(message),
    originChannelType: message.channelType,
    providerUserId: message.providerIdentity?.providerUserId,
    providerWorkspaceId: message.providerIdentity?.providerWorkspaceId ?? null,
    providerChannelId: message.providerIdentity?.providerChannelId,
    ...(serviceUrl ? { serviceUrl } : {}),
    ...(communicationChannelRef ? { communicationChannelRef } : {}),
    providerEventId: message.providerIdentity?.providerEventId,
    ...(sourceThreadId ? { sourceThreadId } : {}),
    sourceMessageId: message.messageId,
    sourceMessageContent: message.content,
  }
  const channelProfile = options.channelProfile
    ? channelProfileOf(record.channelProfile)
    : undefined
  return { callerContext, ...(channelProfile ? { channelProfile } : {}) }
}
