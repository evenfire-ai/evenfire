import type { ReaderConfig } from './config.js'
import type {
  ReaderEnrollmentCommand,
  ReaderMessageCommand,
  ReaderTeamsFileConsentCommand,
} from './decisionHandler.js'
import { fetchAndReadWithTimeout, timeoutErrorName } from './httpTimeout.js'
import { readerLogger } from './logger.js'
import type { TeamsQuote } from './teamsNaming.js'

const log = readerLogger.child({ module: 'channel-reader-client' })
const AGENT_HOST_REF_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

export type SlackTargetHandoffContext = {
  targetId: string
  hostRef: string
  communicationChannelRef: string
  providerWorkspaceId: string
  replyInThreads: boolean
}

export type TeamsTargetHandoffContext = {
  targetId: string
  hostRef: string
  communicationChannelRef: string
  providerWorkspaceId: string
}

function splitCommunicationChannelRef(
  ref?: string | null
): { namespace: string; name: string } | null {
  const trimmed = ref?.trim()
  if (!trimmed) return null
  const [namespace, name, ...rest] = trimmed.split('/')
  if (rest.length > 0 || !namespace || !name) return null
  return { namespace, name }
}

function channelReaderUrl(cfg: ReaderConfig, hostRef: string): string | null {
  const normalized = hostRef.trim()
  if (!AGENT_HOST_REF_RE.test(normalized)) return null
  return cfg.channelReaderUrlTemplate.replace(/\{host\}/g, normalized).replace(/\/+$/, '')
}

/**
 * A failed handoff. `retryable` is true when a later delivery of the same event can
 * succeed: channel-reader was unreachable or did not answer within the wait, it answered
 * 503 or 500, or the wait was already spent. Every other failure is definitive.
 */
export type ChannelReaderHandoffFailure = {
  ok: false
  status?: number
  error: string
  retryable: boolean
}
export type ChannelReaderHandoffResult = { ok: true } | ChannelReaderHandoffFailure

/**
 * channel-reader's answers that a later delivery can change: 503 before it accepts the
 * event, and 500 when its handler threw. Repeating a Slack 500 is safe with the
 * channel-reader of this version: its Slack handlers throw only before they accept the
 * event, so the repeat is handled as the first delivery. The channel-reader of v0.13.0 and
 * earlier can answer an enrollment with 500 after it used the code
 * (docs/how-to/connect-slack.md). Its 501 is a missing handler, which a repeat meets again.
 */
const RETRYABLE_HANDOFF_STATUSES: ReadonlySet<number> = new Set([500, 503])

/**
 * `waitMs` bounds the whole exchange, the read of an error body included. A value of 0
 * or less sends no request.
 */
async function postHandoff(
  cfg: ReaderConfig,
  target: SlackTargetHandoffContext | TeamsTargetHandoffContext,
  path: '/internal/slack/handoff' | '/internal/teams/handoff',
  body: Record<string, unknown>,
  waitMs: number
): Promise<ChannelReaderHandoffResult> {
  if (!cfg.channelReaderHandoffToken) {
    return {
      ok: false,
      status: 503,
      error: 'channel_reader_handoff_not_configured',
      retryable: false,
    }
  }
  const baseUrl = channelReaderUrl(cfg, target.hostRef)
  if (!baseUrl) {
    return { ok: false, status: 400, error: 'invalid_channel_reader_host_ref', retryable: false }
  }
  if (waitMs <= 0) {
    return { ok: false, retryable: true, error: 'slack_ack_deadline' }
  }

  try {
    return await fetchAndReadWithTimeout<ChannelReaderHandoffResult>(
      `${baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.channelReaderHandoffToken}`,
        },
        body: JSON.stringify(body),
      },
      waitMs,
      async (response, signal) => {
        if (response.ok) return { ok: true }
        // An error body that is not JSON reads as empty, as before; an abort of the body
        // read is the timeout and reaches the catch below.
        const responseBody = (await response.json().catch(err => {
          if (signal.aborted) throw err
          return {}
        })) as { error?: string }
        return {
          ok: false,
          status: response.status,
          error: responseBody.error ?? `channel_reader_handoff_failed_${response.status}`,
          retryable: RETRYABLE_HANDOFF_STATUSES.has(response.status),
        }
      }
    )
  } catch (err) {
    log.warn('channel-reader handoff failed', {
      error: timeoutErrorName(err),
      hostRef: target.hostRef,
    })
    return { ok: false, status: 504, error: 'channel_reader_unavailable', retryable: true }
  }
}

/**
 * `mentionedTargetBot` is true when the Slack event text contains the target's own
 * mention in any position. channel-reader acts on a mentioned text approval command,
 * and on a bare one in a 1:1 DM; it answers a bare one elsewhere with a notice.
 * For an edit the text is the edited text, `providerEventId` carries the edit identity
 * and `providerMessageEditTs` the edit's `edited.ts`; the key is absent for every other
 * message.
 */
export async function handoffSlackMessageToChannelReader(
  cfg: ReaderConfig,
  target: SlackTargetHandoffContext,
  command: ReaderMessageCommand,
  mentionedTargetBot: boolean,
  waitMs: number
): Promise<ChannelReaderHandoffResult> {
  const channelRef = splitCommunicationChannelRef(target.communicationChannelRef)
  if (!channelRef) {
    return { ok: false, status: 400, error: 'invalid_communication_channel_ref', retryable: false }
  }
  const responseThreadTs = target.replyInThreads
    ? command.threadTs || command.providerMessageTs
    : null
  const hasAttachments = Array.isArray(command.attachments) && command.attachments.length > 0
  const body = {
    kind: hasAttachments ? 'slack.attachment-message.v1' : 'slack.message',
    content: command.content,
    ...(command.workflowRunId ? { workflowRunId: command.workflowRunId } : {}),
    providerUserId: command.providerUserId,
    providerWorkspaceId: command.providerWorkspaceId,
    providerChannelId: command.providerChannelId,
    providerEventId: command.providerEventId,
    providerMessageTs: command.providerMessageTs,
    ...(command.providerMessageEditTs
      ? { providerMessageEditTs: command.providerMessageEditTs }
      : {}),
    threadTs: command.threadTs ?? null,
    responseThreadTs,
    ...(command.slackEventKind ? { slackEventKind: command.slackEventKind } : {}),
    ...(hasAttachments ? { attachments: command.attachments } : {}),
    mentionedTargetBot,
    providerTarget: {
      hostRef: target.hostRef,
      communicationChannelNamespace: channelRef.namespace,
      communicationChannelName: channelRef.name,
    },
  }
  return postHandoff(cfg, target, '/internal/slack/handoff', body, waitMs)
}

export async function handoffSlackEnrollmentToChannelReader(
  cfg: ReaderConfig,
  target: SlackTargetHandoffContext,
  enrollment: ReaderEnrollmentCommand,
  providerMessageTs: string | null | undefined,
  threadTs: string | null | undefined,
  waitMs: number
): Promise<ChannelReaderHandoffResult> {
  const channelRef = splitCommunicationChannelRef(target.communicationChannelRef)
  if (!channelRef) {
    return { ok: false, status: 400, error: 'invalid_communication_channel_ref', retryable: false }
  }
  // A code typed inside a thread is answered there; a top-level one is answered under
  // itself only when the channel replies in threads.
  const responseThreadTs = threadTs || (target.replyInThreads ? providerMessageTs || null : null)
  const body = {
    kind: 'slack.enrollment',
    nonce: enrollment.nonce,
    providerUserId: enrollment.providerUserId,
    providerWorkspaceId: enrollment.providerWorkspaceId,
    providerChannelId: enrollment.providerChannelId,
    providerChannelType: enrollment.providerChannelType ?? null,
    providerChannelTitle: enrollment.providerChannelTitle ?? null,
    providerEventId: enrollment.providerEventId ?? null,
    providerMessageTs: providerMessageTs ?? null,
    responseThreadTs,
    providerTarget: {
      hostRef: target.hostRef,
      communicationChannelNamespace: channelRef.namespace,
      communicationChannelName: channelRef.name,
    },
  }
  return postHandoff(cfg, target, '/internal/slack/handoff', body, waitMs)
}

/**
 * `mentionedTargetBot` is true when the activity names the bot: its own mention, or in a
 * group chat a quote of one of its messages. In a shared conversation channel-reader acts
 * on a typed command or action only when it is true.
 */
export async function handoffTeamsMessageToChannelReader(
  cfg: ReaderConfig,
  target: TeamsTargetHandoffContext,
  command: ReaderMessageCommand & {
    serviceUrl?: string | null
    providerChannelType?: string | null
    /** The Microsoft 365 group id of the team the message was sent in; a GUID. */
    providerTeamGroupId?: string | null
    /** The messages it quotes. `content` never holds their text. */
    providerQuotes?: TeamsQuote[]
  },
  mentionedTargetBot: boolean
): Promise<{ ok: true } | { ok: false; status?: number; error: string }> {
  const channelRef = splitCommunicationChannelRef(target.communicationChannelRef)
  if (!channelRef) return { ok: false, status: 400, error: 'invalid_communication_channel_ref' }
  const hasAttachments = Array.isArray(command.attachments) && command.attachments.length > 0
  const hasAttachmentErrors =
    Array.isArray(command.attachmentErrors) && command.attachmentErrors.length > 0
  return postHandoff(cfg, target, '/internal/teams/handoff', {
    kind: hasAttachments || hasAttachmentErrors ? 'teams.attachment-message.v1' : 'teams.message',
    content: command.content,
    ...(command.workflowRunId ? { workflowRunId: command.workflowRunId } : {}),
    providerUserId: command.providerUserId,
    ...(command.providerDirectoryUserId
      ? { providerDirectoryUserId: command.providerDirectoryUserId }
      : {}),
    providerWorkspaceId: command.providerWorkspaceId,
    providerChannelId: command.providerChannelId,
    providerConversationId: command.providerConversationId,
    providerThreadRootId: command.providerThreadRootId ?? null,
    providerReplyToMessageId: command.providerReplyToMessageId ?? command.providerMessageTs,
    ...(command.providerSourceMessageId
      ? { providerSourceMessageId: command.providerSourceMessageId }
      : {}),
    ...(command.providerTeamGroupId ? { providerTeamGroupId: command.providerTeamGroupId } : {}),
    ...(command.providerQuotes?.length ? { providerQuotes: command.providerQuotes } : {}),
    providerChannelType: command.providerChannelType ?? null,
    providerEventId: command.providerEventId,
    providerMessageId: command.providerMessageTs,
    serviceUrl: command.serviceUrl ?? '',
    ...(hasAttachments ? { attachments: command.attachments } : {}),
    ...(hasAttachmentErrors ? { attachmentIngestErrors: command.attachmentErrors } : {}),
    mentionedTargetBot,
    providerTarget: {
      hostRef: target.hostRef,
      communicationChannelNamespace: channelRef.namespace,
      communicationChannelName: channelRef.name,
    },
  }, cfg.channelReaderHandoffTimeoutMs)
}

export async function handoffTeamsFileConsentToChannelReader(
  cfg: ReaderConfig,
  target: TeamsTargetHandoffContext,
  command: ReaderTeamsFileConsentCommand
): Promise<{ ok: true } | { ok: false; status?: number; error: string }> {
  const channelRef = splitCommunicationChannelRef(target.communicationChannelRef)
  if (!channelRef) return { ok: false, status: 400, error: 'invalid_communication_channel_ref' }
  return postHandoff(cfg, target, '/internal/teams/handoff', {
    kind: 'teams.file-consent',
    ...command,
    providerTarget: {
      hostRef: target.hostRef,
      communicationChannelNamespace: channelRef.namespace,
      communicationChannelName: channelRef.name,
    },
  }, cfg.channelReaderHandoffTimeoutMs)
}

export async function handoffTeamsEnrollmentToChannelReader(
  cfg: ReaderConfig,
  target: TeamsTargetHandoffContext,
  enrollment: ReaderEnrollmentCommand & {
    serviceUrl?: string | null
    providerChannelType?: string | null
    providerChannelTitle?: string | null
    providerTeamId?: string | null
    providerTeamsChannelId?: string | null
  },
  providerMessageId?: string | null
): Promise<{ ok: true } | { ok: false; status?: number; error: string }> {
  const channelRef = splitCommunicationChannelRef(target.communicationChannelRef)
  if (!channelRef) return { ok: false, status: 400, error: 'invalid_communication_channel_ref' }
  return postHandoff(cfg, target, '/internal/teams/handoff', {
    kind: 'teams.enrollment',
    nonce: enrollment.nonce,
    providerUserId: enrollment.providerUserId,
    ...(enrollment.providerDirectoryUserId
      ? { providerDirectoryUserId: enrollment.providerDirectoryUserId }
      : {}),
    providerWorkspaceId: enrollment.providerWorkspaceId,
    providerChannelId: enrollment.providerChannelId,
    providerConversationId: enrollment.providerConversationId,
    providerReplyToMessageId: enrollment.providerReplyToMessageId ?? providerMessageId ?? null,
    providerChannelType: enrollment.providerChannelType ?? null,
    providerChannelTitle: enrollment.providerChannelTitle ?? null,
    providerTeamId: enrollment.providerTeamId ?? null,
    providerTeamsChannelId: enrollment.providerTeamsChannelId ?? null,
    providerEventId: enrollment.providerEventId ?? null,
    providerMessageId: providerMessageId ?? null,
    serviceUrl: enrollment.serviceUrl ?? '',
    providerTarget: {
      hostRef: target.hostRef,
      communicationChannelNamespace: channelRef.namespace,
      communicationChannelName: channelRef.name,
    },
  }, cfg.channelReaderHandoffTimeoutMs)
}
