import { randomBytes } from 'node:crypto'
import http from 'node:http'
import {
  type AdapterPlan,
  type PlannedAdapter,
  adapterPlansEqual,
  channelsByAdapterMedium,
  hasTeamsChannelConfig,
  planAdapters,
  providerTargetFromChannel,
  telegramChatsToDrop,
} from './adapterPlan'
import {
  APPROVAL_BUTTONS_ONLY_SENTENCE,
  type ToolApprovalDecision,
  parseApprovalTextCommand,
  telegramGroupApprovalCommandNotice,
  telegramGroupApprovalCommands,
  telegramGroupPromptForReceivingBot,
  telegramGroupToolApprovalSentence,
} from './approvalTextCommand'
import { validateCommunicationChannelConfig } from './channelConfigValidation'
import { EmailAdapter, SlackAdapter, TeamsAdapter, TelegramAdapter } from './channels'
import {
  type SlackAnswerDelivery,
  deliverSlackAnswer,
  deliverSlackAnswerOutcome,
} from './channels/slackDelivery'
import { statusTextForSteps } from './channels/slackStatusText'
import { escapeSlackText, runErrorText } from './channels/slackText'
import {
  TeamsActivityError,
  rootTeamsConversationId,
  teamsActivityErrorLogFields,
} from './channels/teams'
import { config } from './config'
import {
  CredentialsResolver,
  DevCredentialsResolver,
  ResolvedCredentials,
  SecretAccessDeniedError,
} from './credentials'
import {
  type SlackEnrollmentHandoff,
  type SlackHandoffRequest,
  type SlackHandoffResponse,
  type SlackMessageHandoff,
  type TeamsEnrollmentHandoff,
  type TeamsFileConsentHandoff,
  type TeamsHandoffRequest,
  type TeamsMessageHandoff,
  createChannelReaderHandoffServer,
} from './handoffServer'
import { createNativeRunStatus } from './nativeRunStatus'
import type { NotificationDeliveryClient } from './notificationDeliveryClient'
import { createProgressStream } from './progressClient'
import { formatFinalMessage, formatProgressUpdate } from './progressFormatter'
import {
  type ChannelReaderRuntimeSource,
  type CronResultOrigin,
  type MessageResponse,
  RPCClient,
  type ShellAction,
  type ShellCardDescriptor,
  TaskResultHttpError,
} from './rpcClient'
import { logCaughtError } from './safeLog'
import { TASK_NO_LONGER_AVAILABLE_TEXT } from './sendErrorText'
import {
  readSlackContext,
  slackContextFailureReplyText,
  slackContextReadKind,
} from './slackContextRead'
import {
  type SlackDeliveryNames,
  type SlackNameLookup,
  nameSlackDelivery,
  newSlackUserLookupBudget,
} from './slackNames'
import {
  type TeamsContextReadResult,
  readTeamsContext,
  teamsContextFailureReplyText,
  teamsPersonalContext,
} from './teamsContextRead'
import { TeamsContextReadError } from './teamsContextTypes'
import { teamsQuestionScope, teamsQuotesFromHandoff, teamsReadTarget } from './teamsQuestion'
import { type TraceContextV1, mintChannelTraceContext } from './traceContext'
import {
  Attachment,
  ChannelAdapter,
  type ChannelAttachmentIngestError,
  type ChannelAttachmentIngestMetadataV1,
  type ChannelAttachmentReceiptV1,
  CommunicationChannelCRD,
  Message,
  ProgressStep,
  type ProviderAttachmentDescriptorV1,
  type ProviderMessageCopy,
  ProviderTargetIdentity,
  SendMessageOptions,
  TelegramProviderChatType,
  type UnresolvedNoticeReason,
  normalizeSessionChannelId,
} from './types'
import { WorkflowApprovalCoordinator } from './workflowApprovalCoordinator'
import {
  contentWithoutAddressedBotMention,
  parseWorkflowApprovalDecisionCallback,
  parseWorkflowApprovalDecisionCommand,
} from './workflowApprovalDecision'
import {
  type NotificationPollTarget,
  buildNotificationPollTargets,
  hasSlackChannelConfig,
} from './workflowApprovalProviderChannels'

// Only import k8s client in production mode
let CommunicationChannelWatcher: typeof import('./k8sClient').CommunicationChannelWatcher

/**
 * Read the pod's own namespace from the Kubernetes downward-API ServiceAccount
 * file. Returns 'channels' as a safe default when the file is absent (dev/test).
 */
async function readPodNamespace(): Promise<string> {
  try {
    const { readFile } = await import('fs/promises')
    const nsPath = '/var/run/secrets/kubernetes.io/serviceaccount/namespace'
    const ns = await readFile(nsPath, 'utf8')
    return ns.trim() || 'channels'
  } catch {
    return 'channels'
  }
}

/**
 * Namespace where channel-reader resolves CC.spec.credentialsSecretRef Secrets.
 * Uses the reader's OWN namespace (CLERUM_NAMESPACE); falls back first to the
 * pod's self-derived namespace (downward-API SA file) and then to 'channels'
 * for single-tenant Clerum where CLERUM_NAMESPACE is empty and the reader runs
 * in 'channels'. In multi-tenant (MCC) deployments CLERUM_NAMESPACE is the
 * slug-scoped 'channels-<slug>' namespace where the credentials Secret lives —
 * a hardcoded 'channels' there 403s.
 */
export async function resolveCredentialsNamespace(clerumNamespace: string): Promise<string> {
  if (clerumNamespace) return clerumNamespace
  return readPodNamespace() // env empty → self-derive from downward API file
}

/**
 * Tracks a pending approval for a user/channel so channel-reader can
 * intercept /approve and /deny commands and poll for the final result.
 */
interface PendingApprovalState {
  taskId: string
  requestId: string
  userId: string
  channelType: 'telegram' | 'email' | 'slack' | 'teams'
  channelId: string
  originalMessage: Message
  createdAt: Date
  actionToken: string
  /**
   * False when the Host card cannot store a lasting grant. Absent means the
   * card may. Matches the wire: the field is sent only when it is false.
   */
  alwaysApproveAllowed?: false
  /**
   * The provider message id of the prompt: the edited status message on the
   * progress stream, the id the adapter returned for a prompt sent as a new
   * message. A typed command sent as a reply to it decides this entry. Absent
   * when the adapter returned no id, and on email.
   */
  promptMessageId?: string
  /**
   * The tool's display name from mcp-host's `suspended` event, named in the
   * decision confirmation. Absent when mcp-host answered the send itself with
   * `waiting_approval`, which carries no tool name.
   */
  toolDisplayName?: string
  startResultPollingFallback?: () => void
  updateStatusAfterDecision?: (content: string) => Promise<void>
}

/**
 * The reply to a typed approval command that cannot be tied to one prompt
 * while the conversation holds more than one waiting approval for the sender.
 * Telegram can tie a command sent as a reply to the prompt; the other channels
 * cannot, so their copy names only the buttons.
 */
const AMBIGUOUS_APPROVAL_COMMAND_NOTICE_TELEGRAM =
  'More than one approval is waiting here. Use the buttons on the approval message you mean, ' +
  'or reply to that message with the command.'
const AMBIGUOUS_APPROVAL_COMMAND_NOTICE =
  'More than one approval is waiting here. Use the buttons on the approval message you mean.'
/**
 * The reply to a Telegram typed approval command sent as a reply to a message
 * of the receiving bot that is not the prompt of a waiting approval of this
 * sender, while at least one approval of this sender waits in this chat.
 */
const NOT_WAITING_PROMPT_COMMAND_NOTICE_TELEGRAM =
  'The message you replied to has no approval waiting. Use the buttons on a current ' +
  'approval message, or reply to that message with the command.'
const NO_PENDING_APPROVAL_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'

interface ProcessedProviderEvent {
  seenAt: number
}

/**
 * What handleApprovalCommand replies when the approve or deny call threw and
 * its outcome is unknown: the neutral copy, or the failure text.
 */
type ToolApprovalUnknownOutcomeCopy = 'neutral' | 'failure'

/** Stale approval entries are cleaned up after this interval. */
const PENDING_APPROVAL_TTL_MS = 10 * 60 * 1000 // 10 minutes
/**
 * The code mcp-host sends with a refused decision for a request that can no
 * longer be decided: unknown, no longer waiting, or expired.
 */
const APPROVAL_NOT_PENDING_CODE = 'approval_not_pending'
/**
 * The code mcp-host sends when a denied call was cancelled and its request is
 * used up, but the denial could not be stored.
 */
const DENIAL_NOT_SAVED_CODE = 'denial_not_saved'

/** The reply to a tool decision that failed. The cause is logged, never shown. */
function toolDecisionFailureText(code: string | undefined): string {
  if (code === APPROVAL_NOT_PENDING_CODE) return 'This approval request is no longer pending.'
  if (code === DENIAL_NOT_SAVED_CODE) {
    return "The tool will not be executed, but I couldn't save your denial."
  }
  return "I couldn't record your decision. Please try again. If it keeps happening, contact your admin."
}

function logApprovalDecisionRefused(
  result: { error?: string; code?: string },
  requestId: string
): void {
  logCaughtError('warn', 'approval_decision_refused', result.error ?? 'no error message', {
    requestId,
    errorCode: result.code ?? null,
  })
}

/** Log the error of an mcp-host answer. Its message reaches no chat. */
function logHostRefusal(
  level: 'error' | 'warn',
  event: string,
  error: { code?: string; message?: string; retryable?: boolean } | undefined,
  fields: Record<string, string>
): void {
  logCaughtError(level, event, error?.message || 'no error message', {
    ...fields,
    errorCode: error?.code ?? null,
    retryable: error?.retryable ?? null,
  })
}

const WORKFLOW_RESULT_DOWNLOAD_FAILED_TEXT = 'Workflow result could not be downloaded.'

/** mcp-host may have created the task: the answer was lost or asks for a retry. */
const CREATE_UNCONFIRMED_TEXT =
  "I couldn't confirm that this request started. Please wait a few minutes before sending it again."
const CREATE_REFUSED_TEXT =
  "I couldn't process this message. If it keeps happening, contact your admin."
const STILL_SYNCING_TEXT = 'Final response is still syncing.'
const ANSWER_BELOW_TEXT = 'The answer is in the following message.'
// Sent after a failed attachment send, which may have delivered some of them
// already (Telegram sends each photo and document on its own), and may carry
// photos as well as documents.
const ATTACHMENTS_FAILED_TEXT = 'One or more attachments could not be delivered.'
/** Shortest time between two delivery attempts of one scheduled result. */
const CRON_RESULT_RETRY_MS = 60 * 1000
/** How long mcp-host keeps a scheduled result that nobody acknowledged. */
const CRON_RESULT_ATTEMPT_TTL_MS = 30 * 60 * 1000
/**
 * How long a scheduled Slack result that posted nothing is retried without
 * telling the channel. Well under the 30 minutes mcp-host keeps an
 * unacknowledged result (CRON_RESULT_ATTEMPT_TTL_MS).
 */
const CRON_RESULT_SILENT_RETRY_MS = 10 * 60 * 1000
/** The last delivery attempt of a scheduled result. */
interface CronResultAttempt {
  at: number
  /**
   * The delivery returned without throwing: what it posts is in the
   * conversation (an email result posts nothing). Only the acknowledge is
   * missing.
   */
  posted: boolean
}
const RESULT_POLL_FALLBACK_INTERVAL_MS = 2 * 1000
const RESULT_POLL_FALLBACK_TIMEOUT_MS = 30 * 60 * 1000
/**
 * Telegram and Slack can redeliver the same provider event while poll offsets
 * settle. Also the life of a Slack accept mark (`accepted:` keys): Slack's last
 * retry of an event comes about 6 minutes after the first delivery.
 */
const PROVIDER_EVENT_DEDUPE_TTL_MS = 10 * 60 * 1000 // 10 minutes
/**
 * One unresolved-sender notice per day for each cause, app, user and
 * conversation, when the message does not address the bot, and one public Teams
 * text per day for each app and conversation (see sendUnresolvedSenderNotice).
 */
const UNRESOLVED_NOTICE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
/** How long a notice that could not be sent holds back the next attempt. */
const UNRESOLVED_NOTICE_RETRY_MS = 60 * 1000
/**
 * Messages that address the bot get up to ADDRESSED_NOTICE_LIMIT unresolved-sender
 * notices in any ADDRESSED_NOTICE_WINDOW_MS for each app, user and conversation,
 * whatever the cause.
 */
const ADDRESSED_NOTICE_WINDOW_MS = 60 * 60 * 1000 // 1 hour
const ADDRESSED_NOTICE_LIMIT = 5
/**
 * Sent on Slack and Teams when mcp-host answers `missing_channel_grant`, which it
 * does for every `communication_channel_access_denied` of control-api: a known
 * person without access to this conversation, one an administrator excluded, or
 * a Host or channel that does not serve it. Telegram sends UNRESOLVED_NOTICE_COPY_PUBLIC instead: there
 * control-api can deny access after it found a linked account, so this text
 * could tell a group that the sender's account is linked.
 */
const MISSING_CHANNEL_GRANT_NOTICE_COPY =
  "You don't have access to me in this conversation. Ask your admin for access."
// Slack: one notice for every sender without a linked account here (no matching
// email, not linked, or unlinked by the person); it names no email address. Teams
// recognizes a linked organization account automatically first, and then names the
// profile button that links one.
const UNRESOLVED_NOTICE_COPY =
  "I can't accept messages from this Slack account. Contact your organization's admin. " +
  'If you have an Evenfire account, link this Slack account from your Evenfire ' +
  'profile: Social channels > Slack.'
const UNRESOLVED_NOTICE_COPY_TEAMS =
  "I can't accept messages from this Teams account. Teams can recognize an already linked " +
  'organization account automatically; if it is not linked, open the profile UI, go to ' +
  'Social channels > Teams and choose Connect Teams. ' +
  'If you think you should already have access, contact your admin.'
/**
 * Reply to a Teams code confirm that control-api refused with 409
 * `teams_directory_id_missing`: without the sender's object id the code cannot
 * link the account.
 */
const TEAMS_DIRECTORY_ID_MISSING_TEXT =
  'Teams did not send a directory ID for your account, so this code cannot link it. ' +
  'Sign in to Teams with your organization account and send the code again.'
/**
 * Reply to a Slack tool-approval click whose approve or deny call threw:
 * mcp-host may have applied the choice, so the reply states neither.
 */
const TOOL_APPROVAL_UNCONFIRMED_COPY =
  'I could not confirm whether your choice was applied. If this task continues or ' +
  'finishes here, it was applied. If it is still waiting for approval, choose again.'
/**
 * Reply to a Slack enrollment whose confirm has no known outcome: the call
 * threw, or the answer is not one of the chain's refusals. The nonce may
 * already be consumed, so the reply states neither success nor failure.
 */
const SLACK_ENROLLMENT_UNCONFIRMED_COPY =
  'I could not confirm whether this Slack account was linked. On the profile UI, open ' +
  'Social channels > Slack to check. If it is not linked there, request a new code and ' +
  'send it again.'
/** The same reply to a Teams enrollment, for the same reason. */
const TEAMS_ENROLLMENT_UNCONFIRMED_COPY =
  'I could not confirm whether this Teams account was linked. On the profile UI, open ' +
  'Social channels > Teams to check. If it is not linked there, request a new code and ' +
  'send it again.'

/**
 * Profile UI tab that owns the Connect button for a provider.
 *
 * Social channels > <provider> owns the Connect action. These are real App
 * Router segments (profile-ui/app/channels/[network]), so they are safe to
 * link directly. Legacy /settings/social provider URLs remain redirects.
 *
 * The copy above still names the path in words. A deep link can be defeated by
 * a sign-in redirect that drops the user at the root, and someone reading this
 * from a phone needs to be able to find the screen without the link.
 */
const PROFILE_SOCIAL_CHANNEL_PATH: Partial<Record<ChannelType, string>> = {
  slack: '/channels/slack',
  teams: '/channels/teams',
}

/**
 * Profile UI link for the tab where `channelType` is linked. Falls back to the
 * configured base URL for a provider with no such tab, so a new channel type
 * degrades to today's behaviour rather than emitting a 404 path.
 */
export function profileSocialChannelUrl(baseUrl: string, channelType: ChannelType): string {
  const trimmed = baseUrl.trim()
  // Trailing slashes are walked off by index rather than matched with /\/+$/.
  // An end-anchored `+` over a run of the same character backtracks
  // polynomially (CodeQL js/polynomial-redos), and profileUiUrl is deployment
  // config that arrives here unvalidated. The walk is linear and needs no
  // reasoning about the regex engine to stay that way.
  let end = trimmed.length
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47 /* '/' */) end--
  return `${trimmed.slice(0, end)}${PROFILE_SOCIAL_CHANNEL_PATH[channelType] ?? ''}`
}
// Telegram deliberately gets no Profile UI link and no product name: unlike Teams
// and Slack, anyone who discovers the bot handle can message it, so a reply must
// not confirm what the bot belongs to. A Teams shared conversation gets the same
// text when Teams refuses the private notice: everybody there reads it, so it
// names no link and no reason.
const UNRESOLVED_NOTICE_COPY_PUBLIC =
  "I can't accept messages from this account. If you think that is wrong, contact your administrator."
/**
 * Ceiling on live daily notice records, public Teams texts included, so a
 * misconfiguration cannot turn the bot into a flooder. Exported so tests assert
 * against the real value.
 */
export const UNRESOLVED_NOTICE_GLOBAL_CAP = 50
/**
 * The same ceiling for the live hourly records of messages that address the bot.
 * Neither kind of record counts towards the other's ceiling. Exported so tests
 * assert against the real value.
 */
export const ADDRESSED_NOTICE_GLOBAL_CAP = 200
/**
 * Limiter key scope for a provider identity with no workspace/tenant scope.
 * Only Telegram ever reaches this: Slack and Teams identities always carry a
 * real workspaceId (senderNoticeTarget returns null otherwise), so this literal
 * can never collide with an actual workspace or tenant id.
 */
const UNRESOLVED_NOTICE_NO_WORKSPACE_KEY = 'no-workspace'
/** One authorization-unavailable notice per key per minute (see the key in sendAuthorizationUnavailableNotice). */
const AUTHORIZATION_UNAVAILABLE_NOTICE_TTL_MS = 60 * 1000
/** Ceiling on live notice records. Exported so tests assert against the real value. */
export const AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP = 50
/**
 * Sent on Slack, Teams and Telegram alike. It names no product, no link and no
 * account state: the authorization was not decided, so it must not say that the
 * sender is unlinked or lacks access.
 */
export const AUTHORIZATION_UNAVAILABLE_NOTICE =
  'Messages and button clicks sent here are not reaching the assistant right now. ' +
  'Wait a minute, then try again. If this keeps happening, contact your administrator.'
const SLACK_VERIFICATION_SCAN_INTERVAL_MS = 60 * 1000
const TOOL_APPROVAL_ACTION_RE = /^tool:([alcsd]):([A-Za-z0-9_-]{16})$/
const UNKNOWN_TOOL_APPROVAL_RE = /^tool:[A-Za-z]+:[A-Za-z0-9_-]{16}$/
const MESSAGE_COPY_MAX_ID_LENGTH = 256
const MESSAGE_COPY_MAX_TEXT_LENGTH = 300
const SHELL_CARD_ONCE_NOTICE = '/approve allows this command once.'
const APPROVAL_COMMAND_MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'
/**
 * Slack gives a 1:1 direct message a conversation id that starts with `D`; the
 * approval reader tells DMs apart the same way (`slackCanUseEvent` in
 * `workflow-approval-request-reader/src/server.ts`). A 1:1 DM holds one of our
 * bots only, so a bare approval command there cannot be acted on by another bot
 * and needs no mention.
 */
function isSlackDirectMessageChannel(channelId: string): boolean {
  return channelId.startsWith('D')
}
/**
 * A Teams channel, group chat or meeting chat, which several people and bots can
 * read. Only a hand-off that says `personal` is a 1:1 chat; a missing type is not.
 */
function isTeamsSharedConversation(msg: Message): boolean {
  return msg.channelType === 'teams' && msg.providerIdentity?.providerChannelType !== 'personal'
}
/**
 * What happened to a notice to the sender of a message.
 * - `attempted`: the call returned, which does not prove that the provider took
 *   the notice: Telegram returns without sending when it has no bot.
 * - `send_failed`: the notice was not sent; a later message may try again.
 * - `refused`: Teams refused to post the private notice.
 * - `unknown`: Teams may have posted the private notice.
 */
type SenderNoticeOutcome =
  | 'attempted'
  | 'no_adapter'
  | 'unsupported'
  | 'send_failed'
  | 'refused'
  | 'unknown'
/** The outcome of a private Teams notice whose send threw `error`. */
function privateTeamsNoticeOutcome(error: unknown): 'send_failed' | 'refused' | 'unknown' {
  // Raised before the request to post it: no token, or no service URL.
  if (!(error instanceof TeamsActivityError)) return 'send_failed'
  const { status } = error
  // 401 is about the bot's own token, not about this person or conversation.
  if (status === 429 || status === 401) return 'send_failed'
  if (status !== null && status >= 400 && status < 500 && status !== 408) return 'refused'
  return 'unknown'
}
/**
 * Text typed in a Teams shared conversation that does not name the receiving bot.
 * A typed message is its own source; a press has the pressed card as source, or
 * none when it names no card.
 */
function isUnnamedTeamsTypedText(msg: Message): boolean {
  return (
    isTeamsSharedConversation(msg) &&
    msg.mentionedTargetBot !== true &&
    msg.sourceMessageId !== undefined &&
    msg.sourceMessageId === msg.messageId.trim()
  )
}
/**
 * Whether `msg` was meant for this bot: it names the bot, it is a press on one of
 * its cards, or it was written in a one-to-one chat. A Telegram group message is
 * not, even when it names the bot: everybody in the group reads the notice.
 */
function senderAddressedBot(msg: Message): boolean {
  switch (msg.channelType) {
    case 'slack':
      return (
        msg.mentionedTargetBot === true ||
        isSlackDirectMessageChannel(msg.channelId) ||
        msg.slackEventKind === 'block_actions'
      )
    case 'teams':
      return !isUnnamedTeamsTypedText(msg)
    case 'telegram':
      return msg.providerIdentity?.providerChannelType === 'private'
    default:
      return false
  }
}
/**
 * The root ts of the Slack thread `msg` was written in, or null for a top-level
 * message, also when it has replies and carries its own ts as the thread's.
 */
function slackNoticeThreadTs(msg: Message): string | null {
  const threadTs = msg.slackInboundThreadTs
  return threadTs && threadTs !== msg.slackMessageTs ? threadTs : null
}
/**
 * The unresolved-sender notices of the messages with which one person addresses
 * one app in one conversation: when each was claimed, oldest first, and until when
 * a failed send holds back the next one.
 */
interface AddressedNoticeRecord {
  sentAt: number[]
  heldUntil: number
}
/** A record that is not live holds nothing back and does not count towards the cap. */
function isLiveAddressedNoticeRecord(record: AddressedNoticeRecord, now: number): boolean {
  return (
    record.heldUntil > now ||
    record.sentAt.some(sentAt => now - sentAt < ADDRESSED_NOTICE_WINDOW_MS)
  )
}
/**
 * Periodic CommunicationChannel resync interval (production mode only).
 * Even when no watch event fires, a re-list every 60 s self-heals missed
 * events from earlier reconnect gaps.
 */
export const CHANNEL_RESYNC_INTERVAL_MS = 60_000 // 60 seconds
/** Queue drain bound for restart and stop (10 s, below the pod's 30 s grace period). */
export const RESTART_QUEUE_DRAIN_TIMEOUT_MS = 10_000 // 10 seconds
/**
 * The one reply sent when a conversation queue refuses a message or a button
 * click (per-conversation depth or total bound). It is conditional because the
 * refused copy can be a copy of a post that is accepted anyway: a Slack copy
 * refused before its twin was accepted (a refused enqueue writes no accept
 * mark), a Slack copy that reaches another channel-reader pod during a rollout,
 * or a Teams or Telegram redelivery, whose provider-event dedupe runs inside the
 * queued job, after the enqueue. The queue key has no message `ts`. A Slack copy
 * of a Key this process already accepted is answered ok by the accept mark in
 * `handleSlackHandoff`, before the queue, and gets no notice.
 */
export const CONVERSATION_QUEUE_FULL_NOTICE =
  'Too many messages are waiting in this chat. If you get no reply to this message once the current replies arrive, resend it or click the button again.'
/**
 * Attachment transfers (download + ingest) allowed at once across every
 * conversation (R1-M5). A transfer holds up to about twice the file in memory,
 * so 2 slots at the 20 MiB maximum stay near 80 MiB under the 256 Mi pod limit.
 */
export const CHANNEL_ATTACHMENT_CONCURRENT_TRANSFERS = 2

/** FIFO counting semaphore: `release()` hands the slot to the oldest waiter. */
class TransferSlots {
  private available: number
  private readonly waiters: Array<() => void> = []

  constructor(capacity: number) {
    this.available = capacity
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1
      return
    }
    await new Promise<void>(resolve => {
      this.waiters.push(resolve)
    })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next) {
      next()
      return
    }
    this.available += 1
  }
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Whether an optional provider directory object id from a hand-off is absent
 * or a GUID. Absent stays absent; any other value is refused at the hop.
 */
function isValidOptionalProviderDirectoryUserId(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && GUID_RE.test(value))
}

/** The provider identity field of a present object id, omitted when absent. */
function optionalProviderDirectoryUserId(
  value: string | null | undefined
): { providerDirectoryUserId: string } | Record<string, never> {
  return typeof value === 'string' ? { providerDirectoryUserId: value } : {}
}

/** The thread root a Teams channel conversation id names in its `;messageid=` suffix. */
function teamsConversationRootId(conversationId: string): string | undefined {
  const match = /[;?&]messageid=([^;?&]+)/i.exec(conversationId)
  const rawId = match?.[1]?.trim()
  if (!rawId) return undefined
  try {
    return decodeURIComponent(rawId).trim() || undefined
  } catch {
    // Not percent-encoded: the id is used as it was sent.
    return rawId
  }
}

/**
 * Whether a handoff attachment is a complete descriptor for `provider` (R1-L7).
 * The adapters read `downloadRef.provider` without a check, so an entry that
 * fails here would otherwise throw and lose the whole message.
 */
function isProviderAttachmentDescriptorV1(
  value: unknown,
  provider: 'slack' | 'teams'
): value is ProviderAttachmentDescriptorV1 {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  const isStringOrNull = (field: unknown): boolean => field === null || typeof field === 'string'
  const size = entry.reportedSizeBytes
  const downloadRef = entry.downloadRef
  return (
    typeof entry.providerAttachmentId === 'string' &&
    entry.providerAttachmentId.length > 0 &&
    isStringOrNull(entry.filename) &&
    isStringOrNull(entry.declaredMediaType) &&
    (size === null || (typeof size === 'number' && Number.isFinite(size) && size >= 0)) &&
    typeof downloadRef === 'object' &&
    downloadRef !== null &&
    (downloadRef as { provider?: unknown }).provider === provider
  )
}

/**
 * Splits a handoff's attachments into valid descriptors and one per-file
 * `invalid_attachment_descriptor` error for each invalid entry, so the text and
 * the valid files still go through (R1-L7).
 */
function partitionHandoffAttachments(
  attachments: unknown,
  provider: 'slack' | 'teams'
): { descriptors: ProviderAttachmentDescriptorV1[]; errors: ChannelAttachmentIngestError[] } {
  const descriptors: ProviderAttachmentDescriptorV1[] = []
  const errors: ChannelAttachmentIngestError[] = []
  if (!Array.isArray(attachments)) return { descriptors, errors }
  for (const entry of attachments as unknown[]) {
    if (isProviderAttachmentDescriptorV1(entry, provider)) {
      descriptors.push(entry)
      continue
    }
    const filename =
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { filename?: unknown }).filename === 'string'
        ? (entry as { filename: string }).filename
        : null
    console.warn(`[Main] Dropping an invalid ${provider} handoff attachment descriptor`)
    errors.push({
      filename,
      code: 'invalid_attachment_descriptor',
      message: 'The attachment could not be read from the provider event.',
    })
  }
  return { descriptors, errors }
}

type ParsedToolApproval =
  | { rejected: true }
  | {
      command: ToolApprovalDecision
      actionToken: string
      shellAction?: ShellAction
    }

function newToolApprovalActionToken(): string {
  return randomBytes(12).toString('base64url')
}

function toolApprovalActionValue(code: 'a' | 'l' | 'c' | 's' | 'd', actionToken: string): string {
  return `tool:${code}:${actionToken}`
}

function parseToolApprovalAction(content: string): ParsedToolApproval | null {
  const trimmed = content.trim()
  const match = TOOL_APPROVAL_ACTION_RE.exec(trimmed)
  if (!match) return UNKNOWN_TOOL_APPROVAL_RE.test(trimmed) ? { rejected: true } : null
  const actionToken = match[2]
  switch (match[1]) {
    case 'a':
      return { command: '/approve', actionToken, shellAction: 'once' }
    case 'l':
      return { command: '/approve always', actionToken }
    case 'c':
      return { command: '/approve', actionToken, shellAction: 'command' }
    case 's':
      return { command: '/approve', actionToken, shellAction: 'shell' }
    case 'd':
      return { command: '/deny', actionToken }
    default:
      return { rejected: true }
  }
}

/**
 * Whether the message is a button press on Slack, Teams or Telegram. Its content is
 * then an action value, which can hold an approval token, and not something the
 * person wrote.
 */
function isButtonPress(msg: Message): boolean {
  return (
    msg.slackEventKind === 'block_actions' ||
    parseToolApprovalAction(msg.content) !== null ||
    msg.rawData?.callback_query_id !== undefined
  )
}

/**
 * The copy of a message sent with its authorization request, or `null` when it has
 * none: a button press, or a message whose id is empty or too long. Lengths are in
 * UTF-16 units. A longer text is cut and ends in "…", which counts in the maximum.
 */
function messageCopyForAuthorization(msg: Message): ProviderMessageCopy | null {
  if (isButtonPress(msg)) return null
  if (msg.messageId.length === 0 || msg.messageId.length > MESSAGE_COPY_MAX_ID_LENGTH) return null
  const text =
    msg.content.length > MESSAGE_COPY_MAX_TEXT_LENGTH
      ? `${msg.content.slice(0, MESSAGE_COPY_MAX_TEXT_LENGTH - 1)}…`
      : msg.content
  return { id: msg.messageId, text }
}

function readShellCard(value: unknown): ShellCardDescriptor | undefined {
  if (!value || typeof value !== 'object') return undefined
  const card = value as { channelCommandOffered?: unknown; desktopCommandOffered?: unknown }
  if (
    typeof card.channelCommandOffered !== 'boolean' ||
    typeof card.desktopCommandOffered !== 'boolean'
  ) {
    return undefined
  }
  return {
    channelCommandOffered: card.channelCommandOffered,
    desktopCommandOffered: card.desktopCommandOffered,
  }
}

/**
 * How the approval commands are named in a prompt sent in reply to a message.
 * In a Telegram group or supergroup several of our bots can share the chat and
 * a typed command decides only when it names the receiving bot, so a prompt
 * there teaches `/approve@<username>`; when the bot's username is not known it
 * teaches the buttons only. A Teams channel, group chat or meeting chat, and a
 * Slack conversation other than a 1:1 direct message, also teach the buttons
 * only. Everywhere else prompts keep their bare commands.
 * mcp-host writes one prompt per task for the bot that started it, so a prompt
 * another bot of the same group posts is rewritten for the receiving bot
 * (approvalPromptText).
 */
type PromptCommandAddressing =
  | { kind: 'bare-commands' }
  | { kind: 'buttons-only' }
  | { kind: 'telegram-group'; username: string; commands: { approve: string; deny: string } }
  | { kind: 'telegram-group-without-username' }

function promptCommandAddressing(msg: Message): PromptCommandAddressing {
  // Without an identity the message comes from no chat, for example a scheduled task.
  if (msg.providerIdentity && isTeamsSharedConversation(msg)) return { kind: 'buttons-only' }
  if (msg.channelType === 'slack' && !isSlackDirectMessageChannel(msg.channelId)) {
    return { kind: 'buttons-only' }
  }
  const chatType = msg.providerIdentity?.providerChannelType
  if (msg.channelType !== 'telegram' || (chatType !== 'group' && chatType !== 'supergroup')) {
    return { kind: 'bare-commands' }
  }
  const username = msg.providerIdentity?.providerTarget?.providerBotUsername?.trim()
  return username
    ? { kind: 'telegram-group', username, commands: telegramGroupApprovalCommands(username) }
    : { kind: 'telegram-group-without-username' }
}

/**
 * The prompt text of a shell card: the notification with the sentence that
 * teaches the one-time command appended once. In a Telegram group the sentence
 * names the receiving bot (`/approve@<u> allows this command once.`); when the
 * bot's username is not known, or in a Teams or Slack conversation where only
 * the buttons are taught, nothing is appended and the buttons remain. `msg` is the message the prompt answers.
 */
function withShellCardNotice(
  notification: string,
  shellCard: ShellCardDescriptor | undefined,
  msg: Message
): string {
  if (!shellCard) return notification
  const addressing = promptCommandAddressing(msg)
  if (addressing.kind === 'telegram-group-without-username' || addressing.kind === 'buttons-only') {
    return notification
  }
  const sentence =
    addressing.kind === 'telegram-group'
      ? `${addressing.commands.approve} allows this command once.`
      : SHELL_CARD_ONCE_NOTICE
  if (notification.includes(sentence)) return notification
  const trimmed = notification.trimEnd()
  return trimmed ? `${trimmed} ${sentence}` : sentence
}

/**
 * The text of an approval prompt posted in reply to `msg`. In a Telegram group
 * the group sentence mcp-host wrote for another bot is first replaced with the
 * sentence for the receiving bot (telegramGroupPromptForReceivingBot); then the
 * shell card sentence is appended (withShellCardNotice).
 */
function approvalPromptText(
  notification: string,
  shellCard: ShellCardDescriptor | undefined,
  msg: Message
): string {
  const addressing = promptCommandAddressing(msg)
  const addressed =
    addressing.kind === 'bare-commands' || addressing.kind === 'buttons-only'
      ? notification
      : telegramGroupPromptForReceivingBot(
          notification,
          addressing.kind === 'telegram-group' ? addressing.username : null
        )
  return withShellCardNotice(addressed, shellCard, msg)
}

/** Absent on the wire means the card may store a grant. Only explicit false hides it. */
function lastingGrantAllowed(approval: { alwaysApproveAllowed?: false } | undefined): boolean {
  return approval?.alwaysApproveAllowed !== false
}

function lastingGrantState(approval: { alwaysApproveAllowed?: false } | undefined): {
  alwaysApproveAllowed?: false
} {
  return approval?.alwaysApproveAllowed === false ? { alwaysApproveAllowed: false } : {}
}

function shellCardMessageOptions(
  channelType: Message['channelType'],
  notification: string,
  actionToken: string,
  offerCommand: boolean
): SendMessageOptions | undefined {
  const once = toolApprovalActionValue('a', actionToken)
  const command = toolApprovalActionValue('c', actionToken)
  const shell = toolApprovalActionValue('s', actionToken)
  const deny = toolApprovalActionValue('d', actionToken)
  if (channelType === 'telegram') {
    const rows = [
      [
        { text: 'Allow once', callbackData: once },
        { text: 'Deny', callbackData: deny },
      ],
    ]
    if (offerCommand) rows.push([{ text: 'Allow this command', callbackData: command }])
    rows.push([{ text: 'Always allow shell', callbackData: shell }])
    return { telegramInlineKeyboard: rows }
  }
  if (channelType === 'slack') {
    return {
      slackBlocks: [
        { type: 'section', text: { type: 'plain_text', text: notification, emoji: false } },
        {
          type: 'actions',
          block_id: `tool_approval_${actionToken}`,
          elements: [
            {
              type: 'button',
              action_id: 'tool_approval_approve',
              text: { type: 'plain_text', text: 'Allow once' },
              value: once,
              style: 'primary',
            },
            ...(offerCommand
              ? [
                  {
                    type: 'button' as const,
                    action_id: 'tool_approval_command',
                    text: { type: 'plain_text' as const, text: 'Allow this command' },
                    value: command,
                  },
                ]
              : []),
            {
              type: 'button',
              action_id: 'tool_approval_shell',
              text: { type: 'plain_text', text: 'Always allow shell' },
              value: shell,
            },
            {
              type: 'button',
              action_id: 'tool_approval_deny',
              text: { type: 'plain_text', text: 'Deny' },
              value: deny,
              style: 'danger',
            },
          ],
        },
      ],
    }
  }
  if (channelType === 'teams') {
    return {
      teamsActions: [
        { title: 'Allow once', value: once, style: 'positive' },
        ...(offerCommand ? [{ title: 'Allow this command', value: command }] : []),
        { title: 'Always allow shell', value: shell },
        { title: 'Deny', value: deny, style: 'destructive' },
      ],
    }
  }
  return undefined
}

function toolApprovalMessageOptions(
  channelType: Message['channelType'],
  notification: string,
  actionToken: string,
  lastingGrant: boolean,
  shellCard?: ShellCardDescriptor,
  notificationRendered = false
): SendMessageOptions | undefined {
  if (shellCard) {
    return shellCardMessageOptions(
      channelType,
      notification,
      actionToken,
      shellCard.channelCommandOffered && notificationRendered
    )
  }
  const approve = toolApprovalActionValue('a', actionToken)
  const approveAlways = toolApprovalActionValue('l', actionToken)
  const deny = toolApprovalActionValue('d', actionToken)
  if (channelType === 'telegram') {
    const rows = [
      [
        { text: 'Approve', callbackData: approve },
        { text: 'Deny', callbackData: deny },
      ],
    ]
    if (lastingGrant) rows.push([{ text: 'Always approve', callbackData: approveAlways }])
    return { telegramInlineKeyboard: rows }
  }
  if (channelType === 'slack') {
    return {
      slackBlocks: [
        { type: 'section', text: { type: 'plain_text', text: notification, emoji: false } },
        {
          type: 'actions',
          block_id: `tool_approval_${actionToken}`,
          elements: [
            {
              type: 'button',
              action_id: 'tool_approval_approve',
              text: { type: 'plain_text', text: 'Approve' },
              value: approve,
              style: 'primary',
            },
            ...(lastingGrant
              ? [
                  {
                    type: 'button' as const,
                    action_id: 'tool_approval_always',
                    text: { type: 'plain_text' as const, text: 'Always approve' },
                    value: approveAlways,
                  },
                ]
              : []),
            {
              type: 'button',
              action_id: 'tool_approval_deny',
              text: { type: 'plain_text', text: 'Deny' },
              value: deny,
              style: 'danger',
            },
          ],
        },
      ],
    }
  }
  if (channelType === 'teams') {
    return {
      teamsActions: [
        { title: 'Approve', value: approve, style: 'positive' },
        ...(lastingGrant ? [{ title: 'Always approve', value: approveAlways }] : []),
        { title: 'Deny', value: deny, style: 'destructive' },
      ],
    }
  }
  return undefined
}

/**
 * The CommunicationChannel part of a message's mcp-host session: `ns/name` of
 * its `providerIdentity.providerTarget` on Slack, Teams and Telegram when the
 * target's hostRef, namespace and name are all non-blank; '' otherwise.
 */
function mcpHostSessionChannelRefOf(msg: Message): string {
  if (
    msg.channelType !== 'slack' &&
    msg.channelType !== 'teams' &&
    msg.channelType !== 'telegram'
  ) {
    return ''
  }
  const target = msg.providerIdentity?.providerTarget
  const hostRef = target?.hostRef?.trim()
  const namespace = target?.communicationChannelNamespace?.trim()
  const name = target?.communicationChannelName?.trim()
  if (!hostRef || !namespace || !name) return ''
  return `${namespace}/${name}`
}

/**
 * The mcp-host session a message belongs to, grouped by five fields: sender,
 * channel type, channel id (without a Teams `;messageid=` suffix, as mcp-host
 * strips it), thread id, and the CommunicationChannel ref of its
 * `providerTarget`. This follows the mcp-host session key: the four
 * fields rpcClient sends, with `|cc=<namespace>/<name>` added to the session
 * channel id on Slack, Teams and Telegram when the message's `providerTarget`
 * has a non-blank hostRef, namespace and name. Two bots (two
 * CommunicationChannels) in one conversation are then two sessions for one
 * sender. Only the grouping matters here, not the string;
 * tests/contracts/mcp-host-session-key-vectors.json pins pairs both sides must
 * group alike.
 */
function mcpHostSessionOf(msg: Message): string {
  return JSON.stringify([
    msg.sender,
    msg.channelType,
    normalizeSessionChannelId(msg.channelType, msg.channelId),
    msg.threadId ?? '',
    mcpHostSessionChannelRefOf(msg),
  ])
}

/** The prompt for a send answered with a waiting approval; `msg` is the message it answers. */
function renderedApprovalPrompt(
  msg: Message,
  approval: {
    notification: string
    alwaysApproveAllowed?: false
    shellCard?: ShellCardDescriptor
  },
  actionToken: string
): { notification: string; options?: SendMessageOptions } {
  const shellCard = readShellCard(approval.shellCard)
  const notification = approvalPromptText(approval.notification, shellCard, msg)
  return {
    // Slack reads mention markup in plain text; its blocks keep the notification as it is.
    notification: msg.channelType === 'slack' ? escapeSlackText(notification) : notification,
    options: toolApprovalMessageOptions(
      msg.channelType,
      notification,
      actionToken,
      lastingGrantAllowed(approval),
      shellCard,
      Boolean(approval.notification)
    ),
  }
}

function supportedTelegramOperationalChatType(value: unknown): TelegramProviderChatType | null {
  return value === 'private' || value === 'group' || value === 'supergroup' ? value : null
}

type ChannelReaderRpcClient = Pick<
  RPCClient,
  | 'healthCheck'
  | 'sendMessage'
  | 'getBaseUrl'
  | 'getTaskResult'
  | 'sendApproval'
  | 'sendDenial'
  | 'sendWorkflowApprovalDecision'
  | 'resolveWorkflowApproval'
  | 'fetchDeliveries'
  | 'acknowledge'
  | 'fail'
  | 'confirmTelegramChallenge'
  | 'getCronResults'
  | 'acknowledgeCronResult'
> & {
  authorizeProviderMessage?: RPCClient['authorizeProviderMessage']
  ingestChannelAttachment?: RPCClient['ingestChannelAttachment']
  contextSenders?: RPCClient['contextSenders']
  teamsContextSenders?: RPCClient['teamsContextSenders']
  downloadWorkflowResultByRun?: RPCClient['downloadWorkflowResultByRun']
  confirmSlackLinkSession?: RPCClient['confirmSlackLinkSession']
  confirmTeamsLinkSession?: RPCClient['confirmTeamsLinkSession']
}

type ChannelType = ChannelAdapter['channelType']
type CommunicationChannelRef = {
  namespace: string
  name: string
}

export interface ChannelReaderOptions {
  rpcClient?: ChannelReaderRpcClient
  notificationDeliveryClient?: NotificationDeliveryClient | null
  adapters?: Map<string, ChannelAdapter>
  channels?: CommunicationChannelCRD[]
  sleep?: (ms: number) => Promise<void>
  credentialsResolver?: { resolve(cc: CommunicationChannelCRD): Promise<ResolvedCredentials> }
}

/**
 * A channel left out of the reader's set because it names a Secret that is not
 * its own, or because the API answered 403 to the read. Only a 403 is
 * `retryable`: a foreign name changes only with the channel, whose event
 * schedules a pass of its own.
 */
type DeniedChannel = { channel: CommunicationChannelCRD; secretName: string; retryable: boolean }

function hasRetryableDenial(denied: DeniedChannel[]): boolean {
  return denied.some(entry => entry.retryable)
}

/** Credentials prepared for a candidate channel set, before any adapter is touched. */
interface PreparedCredentials {
  /** The candidate set without the denied channels: the only set the reader may run. */
  effective: CommunicationChannelCRD[]
  /** Resolved credentials by CommunicationChannel name. */
  resolved: Map<string, ResolvedCredentials>
  denied: DeniedChannel[]
  /** Denied channels exist and every channel with a credentials Secret is one of them. */
  nothingResolvable: boolean
}

/**
 * Every channel of the candidate set that names a credentials Secret was
 * denied, so no credentialed channel can be served.
 */
export class NoReadableChannelCredentialsError extends Error {
  readonly retryable: boolean
  constructor(denied: DeniedChannel[]) {
    super(
      'No CommunicationChannel credentials Secret can be read: ' +
        denied
          .map(
            ({ channel, secretName }) =>
              `${channel.namespace}/${channel.name} (Secret ${secretName})`
          )
          .join(', ')
    )
    this.name = 'NoReadableChannelCredentialsError'
    this.retryable = hasRetryableDenial(denied)
  }
}

function communicationChannelSetKey(channel: CommunicationChannelCRD): string {
  return `${channel.namespace}/${channel.name}`
}

/**
 * A channel set compared as the watcher compares its cache: keys and whole
 * channel objects, sorted by key. Credential content is not part of it.
 */
function channelSetFingerprint(channels: CommunicationChannelCRD[]): string {
  return JSON.stringify(
    channels
      .map(channel => [communicationChannelSetKey(channel), channel] as const)
      .sort(([a], [b]) => a.localeCompare(b))
  )
}

type CronResult = Awaited<ReturnType<RPCClient['getCronResults']>>[number]

export class ChannelReader {
  private watcher?: InstanceType<typeof CommunicationChannelWatcher>
  private adapters: Map<string, ChannelAdapter> = new Map()
  private channels: CommunicationChannelCRD[] = []
  private running: boolean = false
  private needsRestart: boolean = false
  /** The polling loop does not run `restart` before this time (Date.now()). */
  private restartNotBefore: number = 0
  /**
   * Delay of the last retry scheduled for a 403 denial. Only a channel event
   * resets it to 0; a pass that schedules no retry keeps it.
   */
  private deniedRetryDelayMs: number = 0
  /**
   * True when the last adapter swap of `restart` completed. `restart` sets it
   * false immediately before tearing the adapters down and true once
   * `initializeAdapters` returns, so a swap that failed half way is retried even
   * though the channel set already equals the candidate.
   */
  private adapterSwapComplete: boolean = true
  /**
   * What the connected adapters were built from; null while a swap runs, after
   * one that failed and before the first one ends. Holds credentials: never log it.
   */
  private appliedAdapterPlan: AdapterPlan | null = null
  private rpcClient: ChannelReaderRpcClient
  private notificationDeliveryClient: NotificationDeliveryClient | null
  private sleepImpl: (ms: number) => Promise<void>
  private credentialsResolver: {
    resolve(cc: CommunicationChannelCRD): Promise<ResolvedCredentials>
  } | null
  /**
   * Pending approvals keyed by the receiving bot's scope and the task id
   * (pendingApprovalStoreKey).
   */
  private pendingApprovals: Map<string, PendingApprovalState> = new Map()
  /**
   * Recently processed provider events keyed by the stable provider event id
   * (scoped to the receiving CommunicationChannel when the message names one),
   * or by channel message identity (`provider:` and `message:` keys, written by
   * the job). Also the Slack accept marks (`accepted:` keys, written when a
   * Slack message or click hand-off is accepted) and the Slack enrollment marks
   * (`enrollment:` keys). The poll cycle's sweep removes every kind after
   * PROVIDER_EVENT_DEDUPE_TTL_MS.
   */
  private processedProviderEvents: Map<string, ProcessedProviderEvent> = new Map()
  /**
   * Provider events currently in flight (added synchronously before the first
   * `await authorizeProviderMessage` and removed in `finally`) to close the
   * concurrent webhook-retry TOCTOU window (R18).
   */
  private inFlightProviderEvents: Set<string> = new Set()
  /**
   * Set while `restart()` tears the adapters down and builds them again, and
   * resolved and cleared when that rebuild ends, on success and on a throw. A
   * queued job waits for it before it reads the adapters; a hand-off accepted
   * meanwhile is enqueued, not refused.
   */
  private adapterRebuild: Promise<void> | null = null
  /**
   * Bounded per-conversation FIFO queues keyed by
   * `(channelType, normalizeSessionChannelId(channelType, channelId), sender)`
   * so rapid follow-up text cannot overtake an in-flight attachment download+ingest (R19, R45, R55, R61).
   * Slack and Teams handoffs and polled Telegram messages (R1-M2) all run through them.
   * A key's entries are bounded by `perConversationQueueMaxDepth` and the sum over
   * every key by `conversationQueueMaxTotal`. `saturationNoticeSent` records that
   * this queue state already got the refusal notice; it dies with the state.
   */
  private conversationQueues: Map<
    string,
    {
      queue: Array<() => Promise<void>>
      running: boolean
      idleResolvers: Array<() => void>
      saturationNoticeSent: boolean
    }
  > = new Map()
  /**
   * Keys that got the refusal notice from the total bound in the current total
   * episode. Bounded by `conversationQueueMaxTotal`; cleared when the last queue
   * drains (the map becomes empty).
   */
  private totalSaturationNotifiedKeys: Set<string> = new Set()
  /**
   * Process-wide bound on attachment transfers (download + ingest) running at
   * once, across all conversations (R1-M5). Each transfer holds the file in
   * memory, so the number of transfers bounds the transient memory.
   */
  private readonly attachmentTransferSlots = new TransferSlots(
    CHANNEL_ATTACHMENT_CONCURRENT_TRANSFERS
  )
  /**
   * Attempts of unresolved-sender notices for messages that do not address the
   * bot, keyed by cause + sending app + workspace + user + conversation, and of
   * public Teams texts (see publicNoticeKey). An entry holds back the next one
   * until `expiresAt`; from then on it counts as absent, and
   * cleanupStaleApprovals removes it.
   */
  private unresolvedNoticesSent: Map<string, { expiresAt: number }> = new Map()
  /**
   * Whether the global-cap warning below has already logged for the current
   * capped episode. Reset to false once cleanupStaleApprovals' sweep drains
   * unresolvedNoticesSent back under UNRESOLVED_NOTICE_GLOBAL_CAP, so a later
   * trip into the cap logs again instead of staying silent forever.
   */
  private unresolvedNoticeCapLogged = false
  /**
   * Unresolved-sender notices of messages that address the bot, keyed by sending
   * app + workspace + user + conversation. cleanupStaleApprovals removes the
   * records that are no longer live.
   */
  private addressedNotices: Map<string, AddressedNoticeRecord> = new Map()
  /** As unresolvedNoticeCapLogged, for ADDRESSED_NOTICE_GLOBAL_CAP. */
  private addressedNoticeCapLogged = false
  /**
   * Authorization-unavailable notice attempts, by limiter key. Expired records
   * stay until cleanupStaleApprovals removes them. Kept apart from
   * unresolvedNoticesSent and addressedNotices, so that an outage notice does not
   * hold back a "not linked" one, nor the reverse.
   */
  private authorizationUnavailableNoticesSent: Map<string, { seenAt: number }> = new Map()
  /**
   * The last delivery attempt of each scheduled result, by result id: its time,
   * and whether the delivery returned, so that a result whose acknowledge failed
   * is acknowledged again and not posted again. A result missing from one poll
   * answer keeps its entry: only an acknowledge deletes it, and
   * cleanupStaleApprovals after CRON_RESULT_ATTEMPT_TTL_MS. A failed poll
   * returns before any entry is read.
   */
  private cronResultAttempts: Map<string, CronResultAttempt> = new Map()
  /** Adapter route key by provider + CommunicationChannel ref. */
  private adapterKeysByCommunicationChannel: Map<string, string> = new Map()
  /** Provider + CommunicationChannel pairs whose missing adapter is already logged for this adapter set. */
  private loggedMissingAdapters: Set<string> = new Set()
  /** Adapter route key by provider + runtime channel id. */
  private adapterKeysByRuntimeChannel: Map<string, string> = new Map()
  /** Default adapter route key by provider, read only by runtime-source (cron) delivery. */
  private defaultAdapterKeyByChannelType: Map<ChannelType, string> = new Map()
  /**
   * The workflow approval poll targets, built once per initializeAdapters run
   * from the adapters and bindings that run set up, and again by each
   * `applyServedPlan`, which changes the bindings of the same adapters.
   * shutdownAdapters replaces the array with an empty one before it disconnects
   * any adapter.
   */
  private notificationPollTargets: readonly NotificationPollTarget[] = []
  /**
   * Incremented by every shutdownAdapters call, before its first await. An
   * initializeAdapters run installs its poll targets only if no shutdown began
   * since the run started, so a run that a shutdown overtook (a stop during a
   * connect) leaves the list empty.
   *
   * Accepted window: when stop()'s shutdownAdapters begins while restart() is
   * still in its credential reads, its queue drain or its own shutdownAdapters,
   * before restart's initializeAdapters captures this value, that run is not overtaken. It can
   * install targets before stop's shutdown clears the adapter maps, and the
   * loop's pollCycle can claim through them until the process exits. A claim
   * sent then is retried by control-api 30 s later, at the cost of one attempt.
   */
  private notificationPollTargetsGeneration = 0
  /** Last full Slack conversation scan by CommunicationChannel target key. */
  private lastSlackVerificationScanAtByTarget: Map<string, number> = new Map()
  private handoffServer: http.Server | null = null
  private workflowApprovalCoordinator: WorkflowApprovalCoordinator
  /** Timestamp (Date.now()) of the last periodic CommunicationChannel resync. */
  private lastChannelResyncAt: number = 0

  constructor(options: ChannelReaderOptions = {}) {
    if (options.rpcClient) {
      this.rpcClient = options.rpcClient
    } else {
      this.rpcClient = new RPCClient(config.mcpHostUrl)
    }
    this.notificationDeliveryClient =
      options.notificationDeliveryClient === undefined
        ? this.rpcClient
        : options.notificationDeliveryClient
    this.adapters = options.adapters ?? new Map()
    this.channels = options.channels ?? []
    this.sleepImpl = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.credentialsResolver = options.credentialsResolver ?? null
    this.workflowApprovalCoordinator = new WorkflowApprovalCoordinator({
      rpcClient: this.rpcClient,
      notificationDeliveryClient: this.notificationDeliveryClient,
      getChannels: () => this.channels,
      getNotificationPollTargets: () => this.notificationPollTargets,
      sendReply: async (message, content) => {
        await this.sendReply(message, content)
      },
    })
  }

  async initialize(): Promise<void> {
    if (!config.devMode) {
      // Dynamically import k8s client only in production mode
      const k8sModule = await import('./k8sClient')
      CommunicationChannelWatcher = k8sModule.CommunicationChannelWatcher

      this.watcher = new CommunicationChannelWatcher(config.hostRef, config.namespace)

      // Set up change handler
      this.watcher.onChange(channels => {
        console.log(`[Main] CommunicationChannel CRDs changed, scheduling restart...`)
        this.needsRestart = true
        this.restartNotBefore = 0
        this.deniedRetryDelayMs = 0
      })
    }

    if (!this.credentialsResolver) {
      if (config.devMode) {
        this.credentialsResolver = new DevCredentialsResolver()
      } else {
        const k8s = await import('@kubernetes/client-node')
        const kc = new k8s.KubeConfig()
        kc.loadFromCluster()
        const coreApi = kc.makeApiClient(k8s.CoreV1Api)
        const credentialsNamespace = await resolveCredentialsNamespace(config.namespace)
        this.credentialsResolver = new CredentialsResolver(coreApi, credentialsNamespace)
      }
    }

    // Check if mcp-host is reachable
    console.log(`[Main] Checking mcp-host connectivity at ${config.mcpHostUrl}...`)
    const healthy = await this.rpcClient.healthCheck()
    if (healthy) {
      console.log('[Main] mcp-host is reachable')
    } else {
      console.warn(
        '[Main] mcp-host is not reachable - messages will be queued until it becomes available'
      )
    }
  }

  validateChannelConfig(channelCRD: CommunicationChannelCRD): void {
    validateCommunicationChannelConfig(channelCRD)
  }

  private shouldRunSlackVerificationScan(scanKey: string): boolean {
    const now = Date.now()
    const lastRun = this.lastSlackVerificationScanAtByTarget.get(scanKey)
    if (lastRun === undefined) {
      this.lastSlackVerificationScanAtByTarget.set(scanKey, now)
      return true
    }
    if (now - lastRun < SLACK_VERIFICATION_SCAN_INTERVAL_MS) return false
    this.lastSlackVerificationScanAtByTarget.set(scanKey, now)
    return true
  }

  /**
   * Resolve the credentials of a candidate channel set before any adapter is
   * touched. A channel that names a Secret that is not its own, or whose Secret
   * read answers 403, is logged and left out of `effective`; every other
   * resolver error propagates. No Secret is read when the set has no Telegram,
   * email, Slack or Teams channel.
   */
  private async prepareCredentials(view: CommunicationChannelCRD[]): Promise<PreparedCredentials> {
    const resolved = new Map<string, ResolvedCredentials>()
    const denied: DeniedChannel[] = []
    const byMedium = channelsByAdapterMedium(view)
    const needsAdapters =
      byMedium.telegram.length > 0 ||
      byMedium.email.length > 0 ||
      byMedium.slack.length > 0 ||
      byMedium.teams.length > 0
    if (!this.credentialsResolver || !needsAdapters) {
      return { effective: view, resolved, denied, nothingResolvable: false }
    }

    for (const cc of view) {
      try {
        resolved.set(cc.name, await this.credentialsResolver.resolve(cc))
      } catch (err) {
        if (!(err instanceof SecretAccessDeniedError)) throw err
        logCaughtError('error', 'channel_credentials_denied', err, {
          communicationChannel: communicationChannelSetKey(cc),
          secret: err.secretName,
        })
        denied.push({
          channel: cc,
          secretName: err.secretName,
          retryable: err.denial === 'forbidden',
        })
      }
    }

    const deniedChannels = new Set(denied.map(entry => entry.channel))
    const credentialed = view.filter(cc => Boolean(cc.spec.credentialsSecretRef?.name))
    return {
      effective: view.filter(cc => !deniedChannels.has(cc)),
      resolved,
      denied,
      nothingResolvable: denied.length > 0 && credentialed.every(cc => deniedChannels.has(cc)),
    }
  }

  /** Whether a channel of the running set is absent from the view or has another spec there. */
  private runningChannelLeftOrChanged(view: CommunicationChannelCRD[]): boolean {
    const viewByKey = new Map(view.map(cc => [communicationChannelSetKey(cc), cc]))
    return this.channels.some(running => {
      const current = viewByKey.get(communicationChannelSetKey(running))
      return !current || JSON.stringify(current) !== JSON.stringify(running)
    })
  }

  /**
   * Initialize channel adapters for the current channel set from credentials
   * that `prepareCredentials` resolved. If no channels are loaded yet (zero
   * CRDs match the hostRef filter), logs a warning and returns. The CRD
   * watcher will trigger a restart when channels appear. Returns the plan the
   * adapters were built from; it holds credentials.
   */
  async initializeAdapters(resolved: Map<string, ResolvedCredentials>): Promise<AdapterPlan> {
    const generation = this.notificationPollTargetsGeneration
    console.log('[Main] Initializing channel adapters...')
    this.notificationPollTargets = []
    this.clearAdapterRoutes()

    // The poll targets are built in `finally`, so the early returns below and a
    // connect that throws part-way still build them from the channels bound so
    // far. A run overtaken by shutdownAdapters installs nothing.
    try {
      for (const channel of this.channels) {
        this.validateChannelConfig(channel)
      }

      const plan = planAdapters(this.channels, resolved)
      const { channelCounts } = plan
      console.log(`[Main] needsTelegram: ${channelCounts.telegram > 0}`)
      console.log(`[Main] needsEmail: ${channelCounts.email > 0}`)
      console.log(`[Main] needsSlack: ${channelCounts.slack > 0}`)
      console.log(`[Main] needsTeams: ${channelCounts.teams > 0}`)
      this.logAdapterPlanProblems(plan)

      if (Object.values(channelCounts).every(count => count === 0)) {
        console.warn(
          '[Main] No channel adapters to initialize yet. Waiting for CommunicationChannel CRDs to be created.'
        )
        return plan
      }

      for (const [channelType, label] of [
        ['telegram', 'Telegram'],
        ['slack', 'Slack'],
        ['teams', 'Teams'],
      ] as const) {
        const count = plan.adapters.filter(planned => planned.channelType === channelType).length
        if (count > 1) {
          console.log(
            `[Main] Initializing ${count} ${label} adapters from CommunicationChannel credentials`
          )
        }
      }

      for (const planned of plan.adapters) {
        // The email channels get their route once the mailbox is connected, the
        // other media before the connect.
        if (planned.channelType !== 'email') this.routeToPlannedAdapter(plan, planned)
        const adapter = this.adapters.get(planned.key) ?? this.newAdapter(planned.channelType)
        await adapter.connect(planned.connect)
        this.adapters.set(planned.key, adapter)
        if (planned.channelType === 'email') this.routeToPlannedAdapter(plan, planned)
      }

      if (this.adapters.size === 0) {
        console.warn(
          '[Main] No channel adapters connected — credentials may be missing. Set them via Control UI on the relevant CommunicationChannel.'
        )
        return plan
      }

      console.log(`[Main] Initialized ${this.adapters.size} channel adapter(s)`)
      return plan
    } finally {
      if (this.notificationPollTargetsGeneration === generation) this.installPollTargets()
    }
  }

  /** Builds the workflow approval poll targets of the running channels and their adapters. */
  private installPollTargets(): void {
    this.notificationPollTargets = buildNotificationPollTargets(
      this.channels,
      (medium, channelRef) => this.adapterForCommunicationChannelRef(medium, channelRef)
    )
  }

  /** Empties the route maps of the adapter set and its record of missing adapters. */
  private clearAdapterRoutes(): void {
    this.adapterKeysByCommunicationChannel.clear()
    this.adapterKeysByRuntimeChannel.clear()
    this.defaultAdapterKeyByChannelType.clear()
    this.loggedMissingAdapters.clear()
  }

  /** What an operator has to fix in the channel set of `plan`, logged on every run. */
  private logAdapterPlanProblems(plan: AdapterPlan): void {
    const { slack, teams } = plan.channelCounts
    // The hand-off server serves only Slack and Teams hand-offs and does not start without
    // its token (startHandoffServer). The token is optional for a pod without those
    // channels, so a missing one is reported here, on every run, rather than at start.
    if ((slack > 0 || teams > 0) && !config.channelReaderHandoffToken) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'handoff_token_missing',
          slackChannels: slack,
          teamsChannels: teams,
        })
      )
    }
    if (plan.emailCredentialConflict) {
      const { used, ignored } = plan.emailCredentialConflict
      console.warn(
        `[Main] WARN: multiple CCs with different credentialsSecretRef for email; using ${used}'s token (losers: ${ignored.join(', ')}). PR2 will lift this.`
      )
    }
  }

  private newAdapter(channelType: ChannelType): ChannelAdapter {
    switch (channelType) {
      case 'telegram':
        return new TelegramAdapter(this.rpcClient)
      case 'email':
        return new EmailAdapter()
      case 'slack':
        return new SlackAdapter()
      case 'teams':
        return new TeamsAdapter()
    }
  }

  /** Writes the routes of one planned adapter: its channels, their chats and the medium's default. */
  private routeToPlannedAdapter(plan: AdapterPlan, planned: PlannedAdapter): void {
    for (const cc of planned.channels) {
      this.bindAdapterToCommunicationChannel(planned.channelType, cc, planned.key)
    }
    const defaultKey = plan.defaultKeys.get(planned.channelType)
    if (defaultKey) this.defaultAdapterKeyByChannelType.set(planned.channelType, defaultKey)
  }

  /**
   * Shutdown all channel adapters.
   */
  async shutdownAdapters(): Promise<void> {
    // One synchronous step before any await: an in-flight poll stops at its
    // next target, and an initializeAdapters run that started earlier installs
    // no targets.
    this.notificationPollTargetsGeneration += 1
    this.notificationPollTargets = []
    console.log('[Main] Shutting down channel adapters...')

    await Promise.all([...new Set(this.adapters.values())].map(adapter => adapter.disconnect()))

    this.adapters.clear()
    this.adapterKeysByCommunicationChannel.clear()
    this.adapterKeysByRuntimeChannel.clear()
    this.defaultAdapterKeyByChannelType.clear()
    console.log('[Main] Channel adapters shut down')
  }

  private communicationChannelKey(channel: CommunicationChannelRef): string {
    return `${channel.namespace}/${channel.name}`
  }

  private communicationChannelAdapterMapKey(
    channelType: ChannelType,
    channel: CommunicationChannelRef
  ): string {
    return `${channelType}:${this.communicationChannelKey(channel)}`
  }

  private runtimeChannelAdapterMapKey(channelType: ChannelType, channelId: string): string {
    return `${channelType}:${channelId}`
  }

  private runtimeChannelIdsForChannel(
    channelType: ChannelType,
    channel: CommunicationChannelCRD
  ): string[] {
    const groups =
      channelType === 'telegram'
        ? channel.spec.telegram
        : channelType === 'slack'
          ? channel.spec.slack
          : channelType === 'teams'
            ? channel.spec.teams
            : channel.spec.email
    return (groups ?? []).map(group => String(group.channelId || '').trim()).filter(Boolean)
  }

  private bindAdapterToCommunicationChannel(
    channelType: ChannelType,
    channel: CommunicationChannelCRD,
    adapterKey: string
  ): void {
    this.adapterKeysByCommunicationChannel.set(
      this.communicationChannelAdapterMapKey(channelType, channel),
      adapterKey
    )
    for (const channelId of this.runtimeChannelIdsForChannel(channelType, channel)) {
      this.adapterKeysByRuntimeChannel.set(
        this.runtimeChannelAdapterMapKey(channelType, channelId),
        adapterKey
      )
    }
  }

  /**
   * The initialized adapter bound to this CommunicationChannel, or undefined;
   * never the medium's default adapter, for every medium. The default adapter
   * belongs to another channel: it would send with another channel's bot, and a
   * Slack workflow approval claim, which takes its workspace from the adapter
   * that polls it, would claim with another channel's workspace. The first miss
   * of a pair is logged once per adapter set; callers skip, leave the channel
   * out of the poll targets, or refuse the handoff and log it
   * (`refuseHandoffWithoutAdapter`).
   */
  private adapterForCommunicationChannelRef(
    channelType: ChannelType,
    channel: CommunicationChannelRef
  ): ChannelAdapter | undefined {
    const mapKey = this.communicationChannelAdapterMapKey(channelType, channel)
    const adapterKey = this.adapterKeysByCommunicationChannel.get(mapKey)
    const adapter = adapterKey ? this.adapters.get(adapterKey) : undefined
    if (adapter) return adapter
    if (!this.loggedMissingAdapters.has(mapKey)) {
      this.loggedMissingAdapters.add(mapKey)
      logCaughtError(
        'warn',
        'channel_adapter_missing',
        new Error(
          "The channel's polls, replies and workflow notifications for this medium are skipped until it has an adapter"
        ),
        {
          channelType,
          communicationChannel: this.communicationChannelKey(channel),
          adapterKeyBound: Boolean(adapterKey),
        }
      )
    }
    return undefined
  }

  private adapterForChannel(
    channelType: ChannelType,
    channel: CommunicationChannelCRD
  ): ChannelAdapter | undefined {
    return this.adapterForCommunicationChannelRef(channelType, channel)
  }

  /** The medium's first initialized adapter; read only by runtime-source (cron) delivery. */
  private adapterForChannelType(channelType: ChannelType): ChannelAdapter | undefined {
    const defaultKey = this.defaultAdapterKeyByChannelType.get(channelType)
    if (defaultKey) return this.adapters.get(defaultKey)
    return this.adapters.get(channelType)
  }

  /**
   * A message that names its CommunicationChannel gets only that channel's
   * adapter. A message without a channel ref (email, whose one adapter serves
   * every email channel) gets the adapter stored under its medium key.
   */
  private adapterForMessage(message: Message): ChannelAdapter | undefined {
    const target = message.providerIdentity?.providerTarget
    if (target?.communicationChannelNamespace && target.communicationChannelName) {
      return this.adapterForCommunicationChannelRef(message.channelType, {
        namespace: target.communicationChannelNamespace,
        name: target.communicationChannelName,
      })
    }
    return this.adapters.get(message.channelType)
  }

  /** The key under which `adapters` holds the adapter that adapterForMessage returns. */
  private adapterKeyForMessage(message: Message): string | undefined {
    const target = message.providerIdentity?.providerTarget
    if (target?.communicationChannelNamespace && target.communicationChannelName) {
      return this.adapterKeysByCommunicationChannel.get(
        this.communicationChannelAdapterMapKey(message.channelType, {
          namespace: target.communicationChannelNamespace,
          name: target.communicationChannelName,
        })
      )
    }
    return message.channelType
  }

  private adapterForRuntimeSource(source: ChannelReaderRuntimeSource): ChannelAdapter | undefined {
    const adapterKey = this.adapterKeysByRuntimeChannel.get(
      this.runtimeChannelAdapterMapKey(source.channelType, source.channelId)
    )
    if (adapterKey) {
      const adapter = this.adapters.get(adapterKey)
      if (adapter) return adapter
      console.warn(
        `[Main] Adapter key ${adapterKey} for ${source.channelType} runtime channel ` +
          `${source.channelId} is not initialized; using default adapter`
      )
    } else {
      console.warn(
        `[Main] No ${source.channelType} adapter key for runtime channel ` +
          `${source.channelId}; using default adapter`
      )
    }
    return this.adapterForChannelType(source.channelType)
  }

  /**
   * The adapter that delivers a cron result: the origin's CommunicationChannel
   * adapter when the origin names one (no default, as adapterForMessage), else
   * the runtime-channel lookup.
   */
  private adapterForCronOrigin(origin: CronResultOrigin): ChannelAdapter | undefined {
    const target = origin.providerTarget
    if (target?.communicationChannelNamespace && target.communicationChannelName) {
      return this.adapterForCommunicationChannelRef(origin.channelType, {
        namespace: target.communicationChannelNamespace,
        name: target.communicationChannelName,
      })
    }
    return this.adapterForRuntimeSource(origin)
  }

  private slackReplyInThreads(
    providerTarget: ProviderTargetIdentity,
    responseThreadTs: string | null
  ): boolean {
    const channel = this.channels.find(
      item =>
        item.namespace === providerTarget.communicationChannelNamespace &&
        item.name === providerTarget.communicationChannelName
    )
    if (channel?.spec.slackSettings?.replyInThreads !== undefined) {
      return channel.spec.slackSettings.replyInThreads
    }
    return Boolean(responseThreadTs)
  }

  private slackMessageFromHandoff(handoff: SlackMessageHandoff): Message | null {
    const providerTarget = handoff.providerTarget
    const { descriptors: attachments, errors: invalidDescriptorErrors } =
      partitionHandoffAttachments(handoff.attachments, 'slack')
    const handoffErrors = invalidDescriptorErrors
    const slackEventKind: 'event_callback' | 'block_actions' =
      handoff.slackEventKind ??
      (parseToolApprovalAction(handoff.content || '') || handoff.workflowRunId
        ? 'block_actions'
        : 'event_callback')
    const hasContentOrAttachments =
      Boolean(handoff.content?.trim()) || attachments.length > 0 || handoffErrors.length > 0
    if (
      !hasContentOrAttachments ||
      !handoff.providerUserId?.trim() ||
      !handoff.providerWorkspaceId?.trim() ||
      !handoff.providerChannelId?.trim() ||
      !handoff.providerEventId?.trim() ||
      !handoff.providerMessageTs?.trim() ||
      !providerTarget?.hostRef ||
      !providerTarget.communicationChannelNamespace ||
      !providerTarget.communicationChannelName
    ) {
      return null
    }

    const channelId = handoff.providerChannelId.trim()
    const messageTs = handoff.providerMessageTs.trim()
    const inboundThreadTs = handoff.threadTs?.trim() || null
    const responseThreadTs = handoff.responseThreadTs?.trim() || null
    const isDm = channelId.startsWith('D')
    const replyInThreads = this.slackReplyInThreads(providerTarget, responseThreadTs)

    // Canonical sessionThreadId per C0:
    // - Slack DM (`D...`): ALWAYS undefined (single 1:1 session even with replyInThreads: true)
    // - Slack channel (`C...`/`G...`) with replyInThreads: false: inbound threadTs || undefined
    // - Slack channel (`C...`/`G...`) with replyInThreads: true: inbound threadTs || responseThreadTs || messageTs
    // Replies: `responseThreadTs` when the producer sent one; otherwise, with
    // replyInThreads: false, the inbound thread, so a message sent in a thread is answered
    // in that thread, in a DM only when that thread is not the message's own ts (a press
    // on a root card that has replies); otherwise top level.
    const sessionThreadId = isDm
      ? undefined
      : replyInThreads
        ? inboundThreadTs || responseThreadTs || messageTs
        : inboundThreadTs || undefined

    // An edit runs as a new message: its Host `messageId` is the edit identity,
    // so the Host does not answer it from the original's run. The thread and
    // the reply anchor above keep the original ts (Slack replies never anchor
    // on `messageId`, see replyTargetMessageId). The body is not validated, so
    // only a non-empty string counts as an edit.
    const editTs =
      typeof handoff.providerMessageEditTs === 'string' ? handoff.providerMessageEditTs.trim() : ''
    const messageId = editTs ? `${messageTs}:edited:${editTs}` : messageTs

    const timestampMs = Number.parseFloat(messageTs) * 1000
    return {
      channelType: 'slack',
      channelId,
      sender: handoff.providerUserId,
      content: handoff.content ?? '',
      timestamp: Number.isFinite(timestampMs) ? new Date(timestampMs) : new Date(),
      messageId,
      ...(sessionThreadId ? { threadId: sessionThreadId } : {}),
      replyToMessageId:
        responseThreadTs ??
        (replyInThreads ? null : isDm && inboundThreadTs === messageTs ? null : inboundThreadTs),
      slackEventKind,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(handoffErrors.length > 0 ? { attachmentIngestErrors: handoffErrors } : {}),
      providerIdentity: {
        medium: 'slack',
        providerUserId: handoff.providerUserId,
        providerWorkspaceId: handoff.providerWorkspaceId,
        providerChannelId: channelId,
        providerEventId: handoff.providerEventId,
        providerTarget,
      },
      rawData: handoff.rawData ?? {},
      // The hand-off body is not validated, so a reader that predates the field
      // omits it; anything but an explicit true counts as not mentioned.
      mentionedTargetBot: handoff.mentionedTargetBot === true,
      // The Slack context read decides its kind and removes the triggering
      // message with these two, never with `messageId` (an edit identity) or
      // `threadId` (derived, may be the message's own ts).
      slackInboundThreadTs: inboundThreadTs,
      slackMessageTs: messageTs,
    }
  }

  private teamsMessageFromHandoff(handoff: TeamsMessageHandoff): Message | null {
    const providerTarget = handoff.providerTarget
    const { descriptors: attachments, errors: invalidDescriptorErrors } =
      partitionHandoffAttachments(handoff.attachments, 'teams')
    const handoffErrors = [
      ...(Array.isArray(handoff.attachmentIngestErrors) ? handoff.attachmentIngestErrors : []),
      ...invalidDescriptorErrors,
    ]
    const hasContentOrAttachments =
      Boolean(handoff.content?.trim()) || attachments.length > 0 || handoffErrors.length > 0
    if (
      !hasContentOrAttachments ||
      !handoff.providerUserId?.trim() ||
      !isValidOptionalProviderDirectoryUserId(handoff.providerDirectoryUserId) ||
      !handoff.providerWorkspaceId?.trim() ||
      !handoff.providerChannelId?.trim() ||
      !handoff.providerConversationId?.trim() ||
      !handoff.providerEventId?.trim() ||
      !handoff.providerMessageId?.trim() ||
      !handoff.serviceUrl?.trim() ||
      !providerTarget?.hostRef ||
      !providerTarget.communicationChannelNamespace ||
      !providerTarget.communicationChannelName
    ) {
      return null
    }

    // Canonical sessionThreadId per C0 / X8:
    // - channel: providerThreadRootId (or legacy `;messageid=` from conversationId, falling back to root-post providerMessageId), NEVER providerReplyToMessageId
    // - personal / groupChat: ALWAYS undefined
    const sessionThreadId =
      handoff.providerChannelType === 'channel'
        ? handoff.providerThreadRootId !== undefined
          ? handoff.providerThreadRootId?.trim() || undefined
          : teamsConversationRootId(handoff.providerConversationId) ||
            handoff.providerMessageId.trim() ||
            undefined
        : undefined
    const replyToMessageId =
      handoff.providerReplyToMessageId?.trim() || handoff.providerMessageId.trim() || null
    // The hand-off body is parsed JSON, so the declared type is not checked.
    const sourceMessageId =
      typeof handoff.providerSourceMessageId === 'string'
        ? handoff.providerSourceMessageId.trim()
        : ''
    // Any other value leaves the team unknown, and a channel without it is not read.
    const teamsTeamGroupId =
      typeof handoff.providerTeamGroupId === 'string' && GUID_RE.test(handoff.providerTeamGroupId)
        ? handoff.providerTeamGroupId
        : null
    const teamsQuotes = teamsQuotesFromHandoff(handoff.providerQuotes)

    return {
      channelType: 'teams',
      channelId: handoff.providerConversationId,
      sender: handoff.providerUserId,
      content: handoff.content ?? '',
      timestamp: new Date(),
      messageId: handoff.providerMessageId,
      ...(sessionThreadId ? { threadId: sessionThreadId } : {}),
      replyToMessageId,
      ...(sourceMessageId ? { sourceMessageId } : {}),
      // Not validated either: without a boolean the message counts as not naming the bot.
      ...(typeof handoff.mentionedTargetBot === 'boolean'
        ? { mentionedTargetBot: handoff.mentionedTargetBot }
        : {}),
      ...(teamsTeamGroupId ? { teamsTeamGroupId } : {}),
      ...(teamsQuotes.length > 0 ? { teamsQuotes } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(handoffErrors.length > 0 ? { attachmentIngestErrors: handoffErrors } : {}),
      providerIdentity: {
        medium: 'teams',
        providerUserId: handoff.providerUserId,
        providerWorkspaceId: handoff.providerWorkspaceId,
        ...optionalProviderDirectoryUserId(handoff.providerDirectoryUserId),
        providerChannelId: handoff.providerChannelId,
        providerChannelType: handoff.providerChannelType ?? null,
        providerEventId: handoff.providerEventId,
        serviceUrl: handoff.serviceUrl,
        providerTarget,
      },
      rawData: {
        ...(handoff.rawData ?? {}),
        serviceUrl: handoff.serviceUrl,
      },
    }
  }

  private rememberTeamsConversation(
    providerTarget: ProviderTargetIdentity,
    channelId: string,
    serviceUrl: string
  ): void {
    const adapter = this.adapterForCommunicationChannelRef('teams', {
      namespace: providerTarget.communicationChannelNamespace,
      name: providerTarget.communicationChannelName,
    })
    if (adapter instanceof TeamsAdapter) {
      adapter.rememberConversation(channelId, serviceUrl)
    }
  }

  /**
   * What the model is shown of the conversation of a Teams question; null when the
   * question goes without it.
   *
   * Outside a 1:1 chat, a question that names the bot reads its thread, channel or
   * chat, and so does a reply without a mention inside a thread: the approval reader
   * hands one off only where the bot follows the thread. A hand-off that does not say
   * whether the bot is named comes from an older reader and is not read. A 1:1 chat is
   * never read; the messages its question quotes go with it.
   */
  private async teamsQuestionContext(
    msg: Message,
    adapter: ChannelAdapter
  ): Promise<TeamsContextReadResult | null> {
    const identity = msg.providerIdentity
    // Every Teams hand-off carries both; only a hand-built message can lack them.
    if (!identity?.providerTarget || typeof identity.providerWorkspaceId !== 'string') return null
    const quotes = msg.teamsQuotes ?? []
    const senderDirectoryId = identity.providerDirectoryUserId ?? null

    if (!isTeamsSharedConversation(msg)) {
      const context = teamsPersonalContext({
        quotes,
        appId: adapter.ownAppId?.() ?? null,
        senderDirectoryId,
      })
      return context ? { ok: true, ...context } : null
    }

    const unmentioned = msg.mentionedTargetBot === false && teamsQuestionScope(msg) === 'thread'
    if (msg.mentionedTargetBot !== true && !unmentioned) return null

    const target = teamsReadTarget(msg)
    if (!target) {
      const error = new TeamsContextReadError(
        'team_unknown',
        'the hand-off does not say the team of the channel'
      )
      return { ok: false, reason: error.reason, error, detail: null }
    }
    // The Teams adapter and the client always have both: without them the message
    // fails here, before any turn runs without its conversation.
    if (!adapter.beginConversationRead || !this.rpcClient.teamsContextSenders) {
      throw new Error('this channel-reader cannot read a Teams conversation')
    }
    const reader = adapter.beginConversationRead({
      conversationKey: target.scope === 'chat' ? target.chatId : target.channelId,
      serviceUrl: identity.serviceUrl ?? null,
    })
    return readTeamsContext(
      {
        target,
        messageId: msg.messageId,
        maxMessages: config.teamsContextMaxMessages,
        providerTarget: identity.providerTarget,
        providerWorkspaceId: identity.providerWorkspaceId,
        unmentioned,
        quotes,
        senderDirectoryId,
      },
      reader,
      this.rpcClient.teamsContextSenders.bind(this.rpcClient)
    )
  }

  /**
   * Post the text that tells a person why their Teams question was not answered. The
   * failure can be the reconnection itself, so it waits for an adapter rebuild in
   * progress, and it gives the adapter that serves the channel now the service URL of
   * the question: that adapter only knows the conversations stored in the channel.
   */
  private async sendTeamsReadRefusal(msg: Message, text: string): Promise<void> {
    if (this.adapterRebuild) await this.adapterRebuild
    const { providerTarget, serviceUrl } = msg.providerIdentity ?? {}
    if (providerTarget && serviceUrl) {
      // The adapter looks a thread up under its channel too, so this one entry serves
      // an answer in the thread and one at the top level.
      this.rememberTeamsConversation(
        providerTarget,
        rootTeamsConversationId(msg.channelId),
        serviceUrl
      )
    }
    await this.sendReply(msg, text)
  }

  private async deliverProviderWorkflowResult(
    message: Message,
    workflowRunId: string
  ): Promise<void> {
    const adapter = this.adapterForMessage(message)
    if (!adapter) return
    const replyChannelId = this.replyChannelId(message)
    const replyTarget = this.replyTargetMessageId(message)
    if (!this.rpcClient.downloadWorkflowResultByRun) {
      await adapter.sendMessage(
        replyChannelId,
        'Workflow result download is not available from this channel.',
        replyTarget
      )
      return
    }
    const result = await this.rpcClient.downloadWorkflowResultByRun(message, workflowRunId)
    if (!result.success) {
      logHostRefusal('warn', 'workflow_result_download_failed', result.error, {
        channelType: message.channelType,
        workflowRunId,
      })
      await adapter.sendMessage(replyChannelId, WORKFLOW_RESULT_DOWNLOAD_FAILED_TEXT, replyTarget)
      return
    }

    const attachments = result.attachments ?? []
    if (adapter instanceof TeamsAdapter && attachments.length > 0) {
      const attachment = attachments[0]!
      if (message.providerIdentity?.providerChannelType === 'personal') {
        await adapter.sendFileConsent(
          replyChannelId,
          attachment,
          {
            workflowRunId,
            artifactName: attachment.artifactName || attachment.filename || attachment.id,
          },
          replyTarget
        )
        return
      }
      if (attachment.mimeType.split(';', 1)[0]?.toLowerCase() !== 'text/plain') {
        await adapter.sendMessage(
          replyChannelId,
          'Open a direct chat with this bot to download the workflow result file.',
          replyTarget
        )
        return
      }
    }

    const text =
      attachments.length > 0 ? '' : result.response || 'No workflow result file is available.'
    await adapter.sendMessage(
      replyChannelId,
      // Slack reads mention markup in plain text: a result must not notify anyone.
      message.channelType === 'slack' ? escapeSlackText(text) : text,
      replyTarget,
      attachments
    )
  }

  private conversationQueueKey(msg: Message): string {
    return `${msg.channelType}:${normalizeSessionChannelId(msg.channelType, msg.channelId)}:${msg.sender}`
  }

  /**
   * Whether a Slack or Teams message hand-off may be enqueued. While
   * restart() rebuilds the adapters it may: its job waits for the rebuild.
   * Otherwise the adapter that resolves for the message must be able to
   * deliver; with none, or one that cannot, the hand-off is refused before
   * anything is queued. An adapter without `canDeliver` counts as unable.
   */
  private canEnqueueHandoff(msg: Message): boolean {
    if (this.adapterRebuild) return true
    return this.adapterForMessage(msg)?.canDeliver?.() === true
  }

  private enqueueConversationMessage(msg: Message): SlackHandoffResponse {
    const key = this.conversationQueueKey(msg)
    const maxDepth = config.perConversationQueueMaxDepth
    let state = this.conversationQueues.get(key)
    const currentDepth = state ? state.queue.length + (state.running ? 1 : 0) : 0
    if (state && currentDepth >= maxDepth) {
      console.warn(
        `[Main] Per-conversation FIFO queue saturated for ${key} (${currentDepth}/${maxDepth})`
      )
      // One notice per per-key episode: the flag dies with the queue state.
      if (!state.saturationNoticeSent) {
        state.saturationNoticeSent = true
        void this.sendReply(msg, CONVERSATION_QUEUE_FULL_NOTICE)
      }
      return { ok: false, status: 429, error: 'conversation_queue_saturated' }
    }
    const maxTotal = config.conversationQueueMaxTotal
    let total = 0
    for (const entry of this.conversationQueues.values()) {
      total += entry.queue.length + (entry.running ? 1 : 0)
    }
    if (total >= maxTotal) {
      console.warn(`[Main] Conversation FIFO queues saturated in total (${total}/${maxTotal})`)
      // One notice per key per total episode, at most maxTotal keys; a key whose
      // current queue state was already told gets no second notice.
      if (!(state?.saturationNoticeSent || this.totalSaturationNotifiedKeys.has(key))) {
        if (this.totalSaturationNotifiedKeys.size < maxTotal) {
          this.totalSaturationNotifiedKeys.add(key)
          if (state) state.saturationNoticeSent = true
          void this.sendReply(msg, CONVERSATION_QUEUE_FULL_NOTICE)
        } else {
          console.warn(
            `[Main] Conversation FIFO saturation notices exhausted for this episode (${maxTotal})`
          )
        }
      }
      return { ok: false, status: 429, error: 'conversation_queue_saturated' }
    }
    if (!state) {
      state = { queue: [], running: false, idleResolvers: [], saturationNoticeSent: false }
      this.conversationQueues.set(key, state)
    }
    state.queue.push(async () => {
      // A job dequeued while restart() rebuilds the adapters waits for the
      // rebuild, so it reads the rebuilt adapters instead of an empty map.
      if (this.adapterRebuild) await this.adapterRebuild
      await this.handleMessages([msg])
    })
    if (!state.running) {
      void this.drainConversationQueue(key)
    }
    return { ok: true }
  }

  private async drainConversationQueue(key: string): Promise<void> {
    const state = this.conversationQueues.get(key)
    if (!state || state.running) return
    state.running = true
    try {
      while (state.queue.length > 0) {
        const job = state.queue.shift()!
        try {
          await job()
        } catch (err) {
          logCaughtError('error', 'conversation_worker_failed', err, { conversationKey: key })
        }
      }
    } finally {
      state.running = false
      const resolvers = state.idleResolvers.splice(0, state.idleResolvers.length)
      if (state.queue.length === 0) {
        this.conversationQueues.delete(key)
        // The total episode ends when every queue has drained.
        if (this.conversationQueues.size === 0) {
          this.totalSaturationNotifiedKeys.clear()
        }
      }
      for (const resolve of resolvers) {
        resolve()
      }
      if (state.queue.length > 0 && !this.conversationQueues.has(key)) {
        this.conversationQueues.set(key, state)
        void this.drainConversationQueue(key)
      }
    }
  }

  /**
   * Wait until all queued per-conversation FIFO workers have drained.
   */
  async flushConversationQueues(): Promise<void> {
    while (this.conversationQueues.size > 0) {
      const waits: Promise<void>[] = []
      for (const state of this.conversationQueues.values()) {
        if (state.running || state.queue.length > 0) {
          waits.push(
            new Promise<void>(resolve => {
              state.idleResolvers.push(resolve)
            })
          )
        }
      }
      if (waits.length === 0) break
      await Promise.all(waits)
    }
  }

  /**
   * Wait for the per-conversation FIFO queues to drain, for at most `timeoutMs`.
   * On timeout it warns with the number of queues still busy and returns, so the
   * caller can tear down the adapters anyway (R1-M4).
   */
  private async drainConversationQueuesWithTimeout(
    timeoutMs: number
  ): Promise<'drained' | 'timed_out'> {
    let drainTimeoutId: ReturnType<typeof setTimeout> | undefined
    let outcome: 'drained' | 'timed_out'
    try {
      outcome = await Promise.race([
        this.flushConversationQueues().then(() => 'drained' as const),
        new Promise<'timed_out'>(resolve => {
          drainTimeoutId = setTimeout(() => resolve('timed_out'), timeoutMs)
        }),
      ])
    } finally {
      if (drainTimeoutId !== undefined) clearTimeout(drainTimeoutId)
    }
    if (outcome === 'timed_out') {
      let busyQueues = 0
      for (const state of this.conversationQueues.values()) {
        if (state.running || state.queue.length > 0) busyQueues += 1
      }
      console.warn(
        `[Main] Conversation queue drain timed_out after ${timeoutMs}ms with ${busyQueues} queue(s) still busy`
      )
    }
    return outcome
  }

  /**
   * The 503 for a handoff whose channel has no adapter of its own, or one that
   * cannot deliver (its last connect failed). Each one is a
   * provider event the user gets no answer to, so each one is logged, by
   * provider event and channel only, never the message. The event id of a button
   * press is Slack's trigger id, or its action timestamp. For a payload with
   * neither, the approval reader builds it from the sender and the button value.
   */
  private refuseHandoffWithoutAdapter(
    channelType: 'slack' | 'teams',
    handoff: SlackHandoffRequest | TeamsHandoffRequest
  ): SlackHandoffResponse {
    const target = handoff.providerTarget
    const bound = this.adapterForCommunicationChannelRef(channelType, {
      namespace: target.communicationChannelNamespace,
      name: target.communicationChannelName,
    })
    logCaughtError(
      'warn',
      'provider_handoff_refused_no_adapter',
      new Error(
        bound
          ? "CommunicationChannel's own adapter cannot deliver"
          : 'CommunicationChannel has no adapter of its own'
      ),
      {
        channelType,
        handoffKind: handoff.kind,
        providerEventId: handoff.providerEventId || null,
        communicationChannel: `${target.communicationChannelNamespace}/${target.communicationChannelName}`,
      }
    )
    return { ok: false, status: 503, error: `${channelType}_adapter_unavailable` }
  }

  async handleSlackHandoff(request: SlackHandoffRequest): Promise<SlackHandoffResponse> {
    if (request.kind === 'slack.message' || request.kind === 'slack.attachment-message.v1') {
      const message = this.slackMessageFromHandoff(request)
      if (!message) return { ok: false, status: 400, error: 'invalid_slack_message_handoff' }
      // The reader keeps no Slack dedupe state: it hands off every delivery of
      // an event (twins, retries after a lost answer, a click sent twice).
      // channel-reader accepts a Key once per mark life. The check runs before
      // the adapter checks, so a repeat of an accepted Key is answered ok even
      // while the adapter is down, and is never reported as dropped.
      const acceptKey = this.slackAcceptKey(request)
      if (this.processedProviderEvents.has(acceptKey)) {
        console.warn(`[Main] Duplicate provider message ignored: ${acceptKey}`)
        return { ok: true }
      }
      if (request.workflowRunId) {
        // Without the channel's own adapter the result could not be posted:
        // refuse the hand-off as retryable instead of answering ok for a
        // delivery that would do nothing.
        if (!this.adapterForMessage(message)) {
          return this.refuseHandoffWithoutAdapter('slack', request)
        }
        // The delivery posts its own failure text to the user, so the hand-off
        // is answered at once and the delivery runs detached. The click is
        // accepted here, so the mark is set before the delivery starts and is
        // kept whatever the delivery's outcome.
        this.processedProviderEvents.set(acceptKey, { seenAt: Date.now() })
        void this.deliverProviderWorkflowResult(message, request.workflowRunId).catch(err =>
          logCaughtError('error', 'slack_workflow_result_delivery_failed', err)
        )
        return { ok: true }
      }
      // Refused before any work: without the channel's own adapter nothing can
      // send the reply, so the agent must not run.
      if (!this.canEnqueueHandoff(message)) {
        return this.refuseHandoffWithoutAdapter('slack', request)
      }
      // The enqueue is synchronous, so nothing runs between the check above and
      // the mark. A refused enqueue (429) writes no mark: a later hand-off of
      // the Key can still be accepted.
      const response = this.enqueueConversationMessage(message)
      if (response.ok) {
        this.processedProviderEvents.set(acceptKey, { seenAt: Date.now() })
      }
      return response
    }

    if (request.kind === 'slack.enrollment') {
      return this.handleSlackEnrollmentHandoff(request)
    }

    return { ok: false, status: 400, error: 'unsupported_handoff_kind' }
  }

  async handleTeamsHandoff(request: TeamsHandoffRequest): Promise<SlackHandoffResponse> {
    if (request.kind === 'teams.message' || request.kind === 'teams.attachment-message.v1') {
      const message = this.teamsMessageFromHandoff(request)
      if (!message) return { ok: false, status: 400, error: 'invalid_teams_message_handoff' }
      // Refused before any work, as for Slack, and before the conversation is
      // remembered, so a refused handoff leaves no conversation entry behind.
      // Only a message can wait for an adapter rebuild; a result is sent now.
      const accepted = request.workflowRunId
        ? this.adapterForMessage(message) !== undefined
        : this.canEnqueueHandoff(message)
      if (!accepted) {
        return this.refuseHandoffWithoutAdapter('teams', request)
      }
      this.rememberTeamsConversation(
        request.providerTarget,
        request.providerConversationId,
        request.serviceUrl
      )
      // An answer at the top level goes to the id without `;messageid=`, and the
      // adapter does not find its service URL under the id with it.
      const replyChannelId = this.replyChannelId(message)
      if (replyChannelId !== request.providerConversationId) {
        this.rememberTeamsConversation(request.providerTarget, replyChannelId, request.serviceUrl)
      }
      if (request.workflowRunId) {
        await this.deliverProviderWorkflowResult(message, request.workflowRunId)
        return { ok: true }
      }
      return this.enqueueConversationMessage(message)
    }

    if (request.kind === 'teams.file-consent') {
      return this.handleTeamsFileConsentHandoff(request)
    }

    if (request.kind === 'teams.enrollment') {
      return this.handleTeamsEnrollmentHandoff(request)
    }

    return { ok: false, status: 400, error: 'unsupported_handoff_kind' }
  }

  private async handleTeamsFileConsentHandoff(
    handoff: TeamsFileConsentHandoff
  ): Promise<SlackHandoffResponse> {
    const providerTarget = handoff.providerTarget
    if (
      !handoff.workflowRunId?.trim() ||
      !handoff.artifactName?.trim() ||
      !handoff.providerUserId?.trim() ||
      !isValidOptionalProviderDirectoryUserId(handoff.providerDirectoryUserId) ||
      !handoff.providerWorkspaceId?.trim() ||
      !handoff.providerChannelId?.trim() ||
      !handoff.providerConversationId?.trim() ||
      !handoff.providerEventId?.trim() ||
      !handoff.providerMessageId?.trim() ||
      !handoff.serviceUrl?.trim() ||
      !providerTarget?.hostRef ||
      !providerTarget.communicationChannelNamespace ||
      !providerTarget.communicationChannelName
    ) {
      return { ok: false, status: 400, error: 'invalid_teams_file_consent_handoff' }
    }

    const adapter = this.adapterForCommunicationChannelRef('teams', {
      namespace: providerTarget.communicationChannelNamespace,
      name: providerTarget.communicationChannelName,
    })
    if (!(adapter instanceof TeamsAdapter)) {
      return this.refuseHandoffWithoutAdapter('teams', handoff)
    }
    adapter.rememberConversation(handoff.providerConversationId, handoff.serviceUrl)
    if (handoff.action === 'decline') {
      await adapter.sendMessage(
        handoff.providerConversationId,
        'Workflow result download canceled.',
        handoff.providerReplyToMessageId || undefined
      )
      return { ok: true }
    }
    if (!handoff.uploadInfo) {
      return { ok: false, status: 400, error: 'teams_file_upload_info_missing' }
    }

    const message: Message = {
      channelType: 'teams',
      channelId: handoff.providerConversationId,
      sender: handoff.providerUserId,
      content: 'Download the completed workflow result',
      timestamp: new Date(),
      messageId: handoff.providerMessageId,
      threadId: handoff.providerReplyToMessageId,
      providerIdentity: {
        medium: 'teams',
        providerUserId: handoff.providerUserId,
        providerWorkspaceId: handoff.providerWorkspaceId,
        ...optionalProviderDirectoryUserId(handoff.providerDirectoryUserId),
        providerChannelId: handoff.providerChannelId,
        providerChannelType: handoff.providerChannelType ?? null,
        providerEventId: handoff.providerEventId,
        serviceUrl: handoff.serviceUrl,
        providerTarget,
      },
      rawData: { serviceUrl: handoff.serviceUrl },
    }
    if (!this.rpcClient.downloadWorkflowResultByRun) {
      return { ok: false, status: 503, error: 'workflow_result_download_unavailable' }
    }
    const result = await this.rpcClient.downloadWorkflowResultByRun(
      message,
      handoff.workflowRunId,
      handoff.artifactName
    )
    const attachment = result.attachments?.[0]
    if (!result.success || !attachment) {
      logHostRefusal('warn', 'workflow_result_download_failed', result.error, {
        channelType: message.channelType,
        workflowRunId: handoff.workflowRunId,
      })
      await adapter.sendMessage(
        handoff.providerConversationId,
        WORKFLOW_RESULT_DOWNLOAD_FAILED_TEXT,
        handoff.providerReplyToMessageId || undefined
      )
      return { ok: true }
    }

    try {
      await adapter.uploadConsentedFile(
        handoff.providerConversationId,
        attachment,
        handoff.uploadInfo,
        handoff.providerReplyToMessageId || undefined
      )
    } catch (error) {
      logCaughtError('error', 'teams_workflow_result_upload_failed', error)
      await adapter.sendMessage(
        handoff.providerConversationId,
        'Teams could not upload the workflow result file. Try the download again.',
        handoff.providerReplyToMessageId || undefined
      )
    }
    return { ok: true }
  }

  private async handleSlackEnrollmentHandoff(
    handoff: SlackEnrollmentHandoff
  ): Promise<SlackHandoffResponse> {
    const providerTarget = handoff.providerTarget
    if (
      !handoff.nonce?.trim() ||
      !handoff.providerUserId?.trim() ||
      !handoff.providerWorkspaceId?.trim() ||
      !handoff.providerChannelId?.trim() ||
      !providerTarget?.hostRef ||
      !providerTarget.communicationChannelNamespace ||
      !providerTarget.communicationChannelName
    ) {
      return { ok: false, status: 400, error: 'invalid_slack_enrollment_handoff' }
    }

    if (!this.rpcClient.confirmSlackLinkSession) {
      return { ok: false, status: 503, error: 'slack_verification_unavailable' }
    }

    const adapter = this.adapterForCommunicationChannelRef('slack', {
      namespace: providerTarget.communicationChannelNamespace,
      name: providerTarget.communicationChannelName,
    })
    if (!adapter) {
      return this.refuseHandoffWithoutAdapter('slack', handoff)
    }
    const confirmSlackLinkSession = this.rpcClient.confirmSlackLinkSession.bind(this.rpcClient)

    // One mark per provider event and receiving CommunicationChannel: "a confirm
    // call was started for this event". The reader hands an event off again
    // after a late answer, and a second confirm of the same nonce would be
    // refused as consumed while the account is linked. A hand-off without an
    // event id has no mark and confirms every time.
    const providerEventId = handoff.providerEventId?.trim()
    const enrollmentKey = providerEventId
      ? `enrollment:${providerTarget.communicationChannelNamespace}/${providerTarget.communicationChannelName}:${providerEventId}`
      : null
    if (enrollmentKey && this.processedProviderEvents.has(enrollmentKey)) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          msg: 'slack_enrollment_duplicate_ignored',
          communicationChannelNamespace: providerTarget.communicationChannelNamespace,
          communicationChannelName: providerTarget.communicationChannelName,
        })
      )
      return { ok: true }
    }

    // The hand-off is accepted once it is valid and has an adapter. The confirm
    // and the reply run detached: the reply reports the confirm's result to the
    // user, so answering after the confirm only risks a Slack retry of a nonce
    // the confirm already consumed.
    void (async () => {
      const conversationMetadata =
        adapter instanceof SlackAdapter
          ? await adapter.getConversationMetadata(handoff.providerChannelId, handoff.providerUserId)
          : {}

      // Checked and written with no await before the confirm call: a hand-off
      // of the same event accepted while this one read the metadata ends here.
      // A block that fails before this point leaves no mark, so a later
      // hand-off of the event runs.
      if (enrollmentKey) {
        if (this.processedProviderEvents.has(enrollmentKey)) return
        this.processedProviderEvents.set(enrollmentKey, { seenAt: Date.now() })
      }
      const profileUrl = config.profileUiUrl?.trim()
      const unconfirmedCopy = profileUrl
        ? `${SLACK_ENROLLMENT_UNCONFIRMED_COPY} ${profileSocialChannelUrl(profileUrl, 'slack')}`
        : SLACK_ENROLLMENT_UNCONFIRMED_COPY
      let result: Awaited<ReturnType<typeof confirmSlackLinkSession>>
      try {
        result = await confirmSlackLinkSession({
          nonce: handoff.nonce,
          providerUserId: handoff.providerUserId,
          providerWorkspaceId: handoff.providerWorkspaceId,
          providerChannelId: handoff.providerChannelId,
          providerChannelType:
            handoff.providerChannelType ?? conversationMetadata.providerChannelType ?? null,
          providerChannelTitle:
            handoff.providerChannelTitle ?? conversationMetadata.providerChannelTitle ?? null,
          providerTarget,
        })
      } catch (err) {
        // The call threw or timed out, possibly after control-api consumed the
        // nonce: the outcome is unknown, so the reply says so.
        logCaughtError('error', 'slack_enrollment_confirm_unanswered', err)
        await adapter.sendMessage(
          handoff.providerChannelId,
          unconfirmedCopy,
          handoff.responseThreadTs || undefined
        )
        return
      }
      await adapter.sendMessage(
        handoff.providerChannelId,
        result.ok
          ? 'Slack identity confirmed.'
          : result.refused
            ? 'Slack verification failed. Check that the code is active and try again.'
            : unconfirmedCopy,
        handoff.responseThreadTs || undefined
      )
    })().catch(err => logCaughtError('error', 'slack_enrollment_handoff_failed', err))
    return { ok: true }
  }

  private async handleTeamsEnrollmentHandoff(
    handoff: TeamsEnrollmentHandoff
  ): Promise<SlackHandoffResponse> {
    const providerTarget = handoff.providerTarget
    if (
      !handoff.nonce?.trim() ||
      !handoff.providerUserId?.trim() ||
      !isValidOptionalProviderDirectoryUserId(handoff.providerDirectoryUserId) ||
      !handoff.providerWorkspaceId?.trim() ||
      !handoff.providerChannelId?.trim() ||
      !handoff.providerConversationId?.trim() ||
      !handoff.providerReplyToMessageId?.trim() ||
      !handoff.serviceUrl?.trim() ||
      !providerTarget?.hostRef ||
      !providerTarget.communicationChannelNamespace ||
      !providerTarget.communicationChannelName
    ) {
      return { ok: false, status: 400, error: 'invalid_teams_enrollment_handoff' }
    }

    if (!this.rpcClient.confirmTeamsLinkSession) {
      return { ok: false, status: 503, error: 'teams_verification_unavailable' }
    }

    const adapter = this.adapterForCommunicationChannelRef('teams', {
      namespace: providerTarget.communicationChannelNamespace,
      name: providerTarget.communicationChannelName,
    })
    if (!adapter) {
      return this.refuseHandoffWithoutAdapter('teams', handoff)
    }
    this.rememberTeamsConversation(
      providerTarget,
      handoff.providerConversationId,
      handoff.serviceUrl
    )
    if (adapter instanceof TeamsAdapter) {
      await adapter.verifyCredentials()
    }

    let result: Awaited<ReturnType<RPCClient['confirmTeamsLinkSession']>> | null = null
    try {
      result = await this.rpcClient.confirmTeamsLinkSession({
        nonce: handoff.nonce,
        providerUserId: handoff.providerUserId,
        providerDirectoryUserId: handoff.providerDirectoryUserId ?? undefined,
        providerWorkspaceId: handoff.providerWorkspaceId,
        providerChannelId: handoff.providerChannelId,
        providerChannelType: handoff.providerChannelType ?? null,
        providerChannelTitle: handoff.providerChannelTitle ?? null,
        providerTeamId: handoff.providerTeamId ?? null,
        providerTeamsChannelId: handoff.providerTeamsChannelId ?? null,
        serviceUrl: handoff.serviceUrl,
        providerTarget,
      })
    } catch (err) {
      // The call threw or timed out, possibly after control-api consumed the
      // nonce: the outcome is unknown, so the reply says so.
      logCaughtError('error', 'teams_enrollment_confirm_unanswered', err)
    }
    const profileUrl = config.profileUiUrl?.trim()
    const content = result?.ok
      ? 'Teams identity confirmed.'
      : !result?.refused
        ? profileUrl
          ? `${TEAMS_ENROLLMENT_UNCONFIRMED_COPY} ${profileSocialChannelUrl(profileUrl, 'teams')}`
          : TEAMS_ENROLLMENT_UNCONFIRMED_COPY
        : result.error === 'teams_directory_id_missing'
          ? TEAMS_DIRECTORY_ID_MISSING_TEXT
          : 'Teams verification failed. Check that the code is active and try again.'
    // The confirm may have linked the account, so from here on the hand-off is
    // accepted: a refusal would make the approval reader say that its result is
    // unknown.
    try {
      await this.sendTeamsEnrollmentReply(handoff, adapter, content)
    } catch (err) {
      logCaughtError(
        'error',
        'teams_enrollment_reply_failed',
        err,
        teamsActivityErrorLogFields(err)
      )
    }
    return { ok: true }
  }

  /** Answer a Teams code in its thread, or at the top level of a channel that replies there. */
  private async sendTeamsEnrollmentReply(
    handoff: TeamsEnrollmentHandoff,
    adapter: ChannelAdapter,
    content: string
  ): Promise<void> {
    const providerTarget = handoff.providerTarget
    const replyAdapter =
      this.adapterForCommunicationChannelRef('teams', {
        namespace: providerTarget.communicationChannelNamespace,
        name: providerTarget.communicationChannelName,
      }) ?? adapter
    // A code is always typed, so the message itself is compared with the root.
    const threadRootId = teamsConversationRootId(handoff.providerConversationId)
    const insideThread =
      threadRootId !== undefined && threadRootId !== handoff.providerMessageId?.trim()
    const inChannel = handoff.providerChannelType === 'channel'
    // The confirm answer carries no reply setting: a linked conversation keeps
    // its stored one, and one that is not stored replies in threads.
    const repliesInThreads =
      !inChannel ||
      this.teamsGroupRepliesInThreads(
        providerTarget,
        handoff.providerWorkspaceId,
        handoff.providerChannelId
      )
    // Only a channel has threads: any other chat is answered in its conversation.
    const replyChannelId =
      inChannel && !repliesInThreads && !insideThread
        ? handoff.providerChannelId
        : handoff.providerConversationId
    if (replyAdapter instanceof TeamsAdapter) {
      replyAdapter.rememberConversation(handoff.providerConversationId, handoff.serviceUrl)
      if (replyChannelId !== handoff.providerConversationId) {
        replyAdapter.rememberConversation(replyChannelId, handoff.serviceUrl)
      }
    }
    await replyAdapter.sendMessage(
      replyChannelId,
      content,
      repliesInThreads || (inChannel && insideThread)
        ? handoff.providerReplyToMessageId || handoff.providerMessageId || undefined
        : undefined
    )
  }

  /**
   * Load channels from dev config.
   * @throws Error if no channel config is provided in dev mode
   */
  loadDevChannels(): CommunicationChannelCRD[] {
    if (!config.devChannelConfig) {
      throw new Error(
        'No CLERUM_CHANNEL environment variable provided. In dev mode, you must set CLERUM_CHANNEL with a JSON channel configuration.'
      )
    }

    const crd: CommunicationChannelCRD = {
      name: 'dev-channel',
      namespace: 'dev',
      spec: config.devChannelConfig,
    }

    return [crd]
  }

  /**
   * Run a single poll cycle across all channels.
   */
  async pollCycle(): Promise<Message[]> {
    const allMessages: Message[] = []

    for (const channelCRD of this.channels) {
      const { spec } = channelCRD

      // Process Telegram private chats, groups, and supergroups. Personal identity is verified separately.
      //
      // Two separate hazards are guarded here, and both used to cost the channel
      // every provider declared after telegram.
      //
      // 1. Guard on length, not presence. Channels created before this release
      //    carry `telegram: []` even when they are Teams or Slack channels, and
      //    an empty array is truthy. An empty array means "no telegram groups to
      //    poll", not "this is a telegram channel".
      // 2. The exits below leave the LABELLED BLOCK, not the channel loop. A
      //    `continue` here aborted the whole channel, so a channel with real
      //    telegram groups but no telegram adapter (credentials absent) silently
      //    stopped polling its email and everything else too.
      //    charts/clerum-crds/examples/channels.yaml ships exactly that shape:
      //    one CommunicationChannel carrying telegram + email + slack.
      telegramGroups: if (spec.telegram?.length) {
        const adapter = this.adapterForChannel('telegram', channelCRD)
        if (!adapter) break telegramGroups
        const providerTarget = providerTargetFromChannel(channelCRD)
        if (!providerTarget) {
          console.warn(
            '[Main] Skipping Telegram channels for ' +
              channelCRD.namespace +
              '/' +
              channelCRD.name +
              ': provider target is incomplete'
          )
          break telegramGroups
        }
        const telegramPollGroups = new Map<
          string,
          {
            channelId: string
            chatType: TelegramProviderChatType
            userIds: Set<string>
            allowUnlistedSender: boolean
            replyOnlyWhenMentioned: boolean
          }
        >()
        for (const group of spec.telegram) {
          const channelId = String(group.channelId || '').trim()
          const chatType = supportedTelegramOperationalChatType(group.chatType)
          if (!channelId) {
            console.warn(
              '[Main] Skipping Telegram channel for ' +
                channelCRD.namespace +
                '/' +
                channelCRD.name +
                ': missing channelId'
            )
            continue
          }
          if (!chatType) {
            console.warn(
              '[Main] Skipping Telegram channel ' +
                channelId +
                ': unsupported or missing chatType ' +
                String(group.chatType ?? '')
            )
            continue
          }
          const configuredUserIds = (group.userIds ?? [])
            .map(id => String(id).trim())
            .filter(Boolean)
          const key = `${channelId}\0${chatType}`
          const current = telegramPollGroups.get(key) ?? {
            channelId,
            chatType,
            userIds: new Set<string>(),
            allowUnlistedSender: false,
            replyOnlyWhenMentioned: false,
          }
          for (const userId of configuredUserIds) {
            current.userIds.add(userId)
          }
          // OR wins here by design: a confirmed-user approval row has no userIds,
          // so channel-reader forwards the group message and backend auth decides
          // whether the Telegram sender has current member/channel access.
          current.allowUnlistedSender =
            current.allowUnlistedSender || configuredUserIds.length === 0
          current.replyOnlyWhenMentioned =
            current.replyOnlyWhenMentioned || !!group.replyOnlyWhenMentioned
          telegramPollGroups.set(key, current)
        }
        for (const group of telegramPollGroups.values()) {
          const messages = await adapter.fetchMessages(group.channelId, group.userIds, {
            replyOnlyWhenMentioned:
              spec.telegramSettings?.replyOnlyWhenMentioned ?? group.replyOnlyWhenMentioned,
            telegramChatType: group.chatType,
            allowUnlistedSender: group.allowUnlistedSender,
            providerTarget,
          })
          allMessages.push(...messages)
        }
      }

      // Process Email groups. Same two hazards as the telegram guard above: an
      // empty array is not an email channel, and a missing adapter must not cost
      // the channel its remaining providers.
      emailGroups: if (spec.email?.length) {
        const adapter = this.adapterForChannel('email', channelCRD)
        if (!adapter) {
          console.warn(
            '[Main] Skipping Email groups for ' +
              channelCRD.namespace +
              '/' +
              channelCRD.name +
              ': no email adapter; other providers on this channel still poll'
          )
          break emailGroups
        }
        for (const group of spec.email) {
          const allowedSenders = new Set(group.emails)
          const messages = await adapter.fetchMessages(group.channelId, allowedSenders)
          allMessages.push(...messages)
        }
      }

      // Process Slack groups
      if (hasSlackChannelConfig(spec)) {
        console.log(
          `[Main] Skipping Slack polling for CommunicationChannel ${this.communicationChannelKey(
            channelCRD
          )}; Slack app messages are handled by workflow-approval-request-reader webhooks`
        )
      }

      if (hasTeamsChannelConfig(spec)) {
        console.log(
          `[Main] Skipping Teams polling for CommunicationChannel ${this.communicationChannelKey(
            channelCRD
          )}; Teams app messages are handled by workflow-approval-request-reader webhooks`
        )
      }
    }

    if (allMessages.length > 0) {
      console.log(`[Main] Received ${allMessages.length} message(s)`)
      // Telegram messages go through the per-conversation FIFO queues, like Slack
      // and Teams handoffs, so a slow attachment download or ingest cannot hold the
      // other chats, cron delivery or approval notifications of this cycle (R1-M2).
      // A message a full queue refuses is logged by enqueueConversationMessage,
      // which also sends the refusal notice once per saturation episode; this
      // loop sends no reply of its own.
      // Email stays inline: it has no attachment path.
      const inlineMessages: Message[] = []
      for (const msg of allMessages) {
        if (msg.channelType === 'telegram') {
          this.enqueueConversationMessage(msg)
        } else {
          inlineMessages.push(msg)
        }
      }
      if (inlineMessages.length > 0) {
        await this.handleMessages(inlineMessages)
      }
    }

    // Deliver any pending cron task results
    await this.pollCronResults()

    // Deliver workflow approval notifications via mcp-host, which is the
    // authenticated control-plane caller for the control-api hop.
    await this.workflowApprovalCoordinator.pollNotifications()

    // Clean up stale pending approvals and provider event dedupe keys.
    this.cleanupStaleApprovals()

    return allMessages
  }

  /**
   * Handle received messages by forwarding them to mcp-host and replying with LLM response.
   * Intercepts /approve and /deny commands when an approval is pending. On Slack
   * outside a 1:1 DM, on Teams outside a personal chat, and on Telegram in groups
   * and supergroups, a text approval command that does not address the receiving
   * bot gets a notice and decides nothing.
   */
  async handleMessages(messages: Message[]): Promise<void> {
    for (const msg of messages) {
      console.log('\n' + '-'.repeat(50))
      console.log(`[Main] New message from ${msg.channelType}`)
      console.log(`[Main]   Channel: ${msg.channelType} (${msg.channelId})`)
      if (msg.providerIdentity?.providerEventId) {
        console.log(`[Main]   Provider Event: ${msg.providerIdentity.providerEventId}`)
      }
      console.log(`[Main]   Time: ${msg.timestamp.toISOString()}`)
      console.log('-'.repeat(50))

      const providerEventKey = this.providerEventDedupeKey(msg)
      const priorProviderEvent = providerEventKey
        ? this.processedProviderEvents.get(providerEventKey)
        : undefined
      if (
        providerEventKey &&
        (this.inFlightProviderEvents.has(providerEventKey) || priorProviderEvent !== undefined)
      ) {
        // A `message:` key holds the sender and the message id; log its medium and channel only.
        const loggedKey = providerEventKey.startsWith('message:')
          ? `message:${msg.channelType}:${msg.channelId}`
          : providerEventKey
        console.warn(`[Main] Duplicate provider message ignored: ${loggedKey}`)
        continue
      }
      if (providerEventKey) {
        this.inFlightProviderEvents.add(providerEventKey)
      }

      try {
        if (msg.providerIdentity && this.rpcClient.authorizeProviderMessage) {
          const authorization = await this.rpcClient.authorizeProviderMessage(
            msg.providerIdentity,
            messageCopyForAuthorization(msg)
          )
          if (!authorization.authorized) {
            if (authorization.reason === 'unresolved') {
              if (providerEventKey) {
                this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
              }
              await this.sendUnresolvedSenderNotice(msg, authorization.noticeReason ?? 'no_match')
              console.warn(
                `[Main] Ignoring unauthorized ${msg.channelType} message from ${msg.sender} in ${msg.channelId}`
              )
              continue
            }
            // The authorization could not be decided: mcp-host unreachable, a non-ok
            // answer, an unusable body, or mcp-host's own 'error' reason. The message is
            // not processed, and channel-reader tries to tell the sender, at most once a
            // minute per key. No `provider:` mark is written, so a repeat of the event is
            // authorized again. Slack sends no repeat: the hand-off was accepted before
            // this job ran.
            const notice = await this.sendAuthorizationUnavailableNotice(msg)
            console.warn(
              JSON.stringify({
                level: 'warn',
                msg: 'provider_authorization_undecided',
                channelType: msg.channelType,
                channelId: msg.channelId,
                sender: msg.sender,
                notice,
              })
            )
            continue
          }
        }

        const traceContext = mintChannelTraceContext(msg)

        // Check if this is an approval/denial command
        const runtimeContent = contentWithoutAddressedBotMention(msg)
        let runtimeMsg: Message =
          runtimeContent === msg.content ? msg : { ...msg, content: runtimeContent }
        // A button's value typed in a Teams shared conversation without naming the
        // bot is ordinary text: only a press, or a named message, decides with it.
        const toolApprovalAction = isUnnamedTeamsTypedText(msg)
          ? null
          : parseToolApprovalAction(runtimeContent)
        if (toolApprovalAction && 'rejected' in toolApprovalAction) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          await this.sendReply(msg, 'That approval choice is not supported.')
          continue
        }
        if (toolApprovalAction) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          // A Slack action value comes only from the Slack hand-off; when its
          // approve or deny call threw, the reply says the outcome is unknown.
          await this.handleApprovalCommand(
            msg,
            toolApprovalAction.command,
            msg.channelType === 'slack' ? 'neutral' : 'failure',
            toolApprovalAction.actionToken,
            toolApprovalAction.shellAction
          )
          continue
        }
        const workflowApprovalCallback = parseWorkflowApprovalDecisionCallback(msg)
        if (workflowApprovalCallback) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          await this.workflowApprovalCoordinator.handleDecisionCallback(
            msg,
            workflowApprovalCallback
          )
          continue
        }
        const workflowApprovalDecision = parseWorkflowApprovalDecisionCommand(msg)
        // A tool command decides only for the bot it names: `/approve@otherbot`
        // stays chat for this bot.
        const ownBotUsername = msg.providerIdentity?.providerTarget?.providerBotUsername ?? null
        const approvalTextCommand = parseApprovalTextCommand(msg.content, ownBotUsername)
        const toolDecision =
          approvalTextCommand?.kind === 'tool' &&
          (approvalTextCommand.addressedUsername === null ||
            approvalTextCommand.addressedUsername === ownBotUsername?.toLowerCase())
            ? approvalTextCommand.toolDecision
            : null
        const isToolApprovalTextCommand = toolDecision !== null
        const providerChannelType = msg.providerIdentity?.providerChannelType
        // Where several of our bots can share one conversation (Slack outside a
        // 1:1 DM, Teams outside a personal chat, Telegram groups and
        // supergroups), a text approval command decides only when it addresses
        // the bot of the receiving channel; otherwise each bot would act on it.
        // The command is answered with a notice instead of being dropped
        // silently. A 1:1 DM, a personal chat or a private chat holds one of our
        // bots only, so a bare command decides.
        const sharedConversation =
          (msg.channelType === 'slack' && !isSlackDirectMessageChannel(msg.channelId)) ||
          isTeamsSharedConversation(msg) ||
          (msg.channelType === 'telegram' &&
            (providerChannelType === 'group' || providerChannelType === 'supergroup'))
        if (
          (workflowApprovalDecision || isToolApprovalTextCommand) &&
          msg.mentionedTargetBot !== true &&
          sharedConversation
        ) {
          // An answered command is processed: a redelivery of the event gets no
          // second notice.
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          let notice = APPROVAL_COMMAND_MENTION_NOTICE
          if (msg.channelType === 'telegram') {
            // The Telegram notice shows the form that names this bot, so it needs
            // the bot's own username, which the adapter sets when it connects. A
            // copy without it decides nothing and gets no reply; the error log
            // records it.
            if (!ownBotUsername) {
              console.error(
                `[Main] telegram approval command from ${msg.sender} in ${msg.channelId} does not address this bot, and this bot's username is not known; no notice sent`
              )
              continue
            }
            notice = telegramGroupApprovalCommandNotice(ownBotUsername)
          }
          console.warn(
            `[Main] ${msg.channelType} approval command from ${msg.sender} in ${msg.channelId} does not address this bot; replying with the mention notice`
          )
          await this.sendReply(msg, notice)
          continue
        }
        if (workflowApprovalDecision) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          await this.workflowApprovalCoordinator.handleDecisionCommand(
            msg,
            workflowApprovalDecision
          )
          continue
        }
        if (toolDecision) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          await this.handleApprovalCommand(msg, toolDecision, 'failure')
          continue
        }

        const adapter = this.adapterForMessage(msg)
        if (!adapter) {
          // The channel lost its adapter after the handoff check or the poll that
          // fetched this message: nothing could send the reply, so the agent does
          // not run.
          const target = msg.providerIdentity?.providerTarget
          logCaughtError(
            'warn',
            'provider_event_skipped_no_adapter',
            new Error('CommunicationChannel has no adapter of its own'),
            {
              channelType: msg.channelType,
              providerEventId: msg.providerIdentity?.providerEventId || msg.messageId || null,
              communicationChannel: target
                ? `${target.communicationChannelNamespace}/${target.communicationChannelName}`
                : null,
            }
          )
          continue
        }

        // Download & stream inbound provider attachments ONLY AFTER authorization succeeds (R17).
        const descriptors = runtimeMsg.attachments ?? []
        const attachmentIngestErrors: ChannelAttachmentIngestError[] = [
          ...(runtimeMsg.attachmentIngestErrors ?? []),
        ]
        const channelAttachmentIds: string[] = [...(runtimeMsg.channelAttachmentIds ?? [])]

        const maxCount = Math.min(
          10,
          Math.max(1, Math.trunc(config.channelAttachmentMaxCount ?? 10))
        )
        const totalAttachmentCount = descriptors.length + attachmentIngestErrors.length
        if (totalAttachmentCount > maxCount) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          await this.sendReply(
            msg,
            `Too many attachments (${totalAttachmentCount}). At most ${maxCount} files can be attached per message (too_many_attachments).`
          )
          continue
        }

        let abortedDueToUpgradeOrDrain = false
        if (descriptors.length > 0) {
          if (
            msg.channelType === 'email' ||
            !adapter?.downloadAttachment ||
            !this.rpcClient.ingestChannelAttachment ||
            !msg.providerIdentity
          ) {
            for (const descriptor of descriptors) {
              attachmentIngestErrors.push({
                filename: descriptor.filename,
                code: 'channel_attachment_ingest_unavailable',
                message: 'Inbound attachment ingest is not available for this channel.',
              })
            }
          } else {
            for (const descriptor of descriptors) {
              // One transfer slot covers the download and the ingest (with its drain
              // retries), and is released before any reply below (R1-M5).
              await this.attachmentTransferSlots.acquire()
              let receipt: ChannelAttachmentReceiptV1
              try {
                const downloaded = await adapter.downloadAttachment(descriptor, {
                  maxBytes: config.channelAttachmentMaxBytes,
                })
                if (!downloaded.ok) {
                  attachmentIngestErrors.push({
                    filename: descriptor.filename,
                    code: downloaded.code,
                    message: downloaded.message,
                  })
                  continue
                }

                const ingestMeta: ChannelAttachmentIngestMetadataV1 = {
                  channelType: msg.channelType,
                  channelId: msg.channelId,
                  sender: msg.sender,
                  ...(msg.threadId ? { sessionThreadId: msg.threadId } : {}),
                  messageId: msg.messageId,
                  providerIdentity: msg.providerIdentity,
                  providerAttachmentId: descriptor.providerAttachmentId,
                  filename: downloaded.filename ?? descriptor.filename,
                  declaredMediaType: downloaded.declaredMediaType ?? descriptor.declaredMediaType,
                }
                receipt = await this.rpcClient.ingestChannelAttachment(ingestMeta, downloaded.bytes)
              } finally {
                this.attachmentTransferSlots.release()
              }
              if (receipt.ok) {
                channelAttachmentIds.push(receipt.attachmentId)
                continue
              }

              // Rolling upgrade fail-closed: NEVER dispatch caption without attachments (R69).
              if (receipt.error.code === 'host_attachment_ingest_unsupported') {
                await this.sendReply(
                  msg,
                  'Attachment upload is temporarily unavailable while the assistant host is upgrading (host_attachment_ingest_unsupported). Please resend your message with attachments shortly.'
                )
                abortedDueToUpgradeOrDrain = true
                break
              }

              // Exhausted 503 host_draining retries: surface retryable notice & do NOT cache dedupe (R21/R65).
              if (receipt.error.code === 'host_draining') {
                await this.sendReply(
                  msg,
                  'The assistant host is restarting and could not accept your attachment right now. Please try again in a moment.'
                )
                abortedDueToUpgradeOrDrain = true
                break
              }

              attachmentIngestErrors.push({
                filename: descriptor.filename,
                code: receipt.error.code,
                message: receipt.error.message,
              })
            }
          }
        }

        if (abortedDueToUpgradeOrDrain) {
          continue
        }

        const boundedAttachmentIngestErrors =
          attachmentIngestErrors.length > maxCount
            ? attachmentIngestErrors.slice(0, maxCount)
            : attachmentIngestErrors
        if (channelAttachmentIds.length > 0 || boundedAttachmentIngestErrors.length > 0) {
          runtimeMsg = {
            ...runtimeMsg,
            ...(channelAttachmentIds.length > 0 ? { channelAttachmentIds } : {}),
            ...(boundedAttachmentIngestErrors.length > 0
              ? { attachmentIngestErrors: boundedAttachmentIngestErrors }
              : {}),
          }
        }

        // Reject completely empty non-attachment messages after mention stripping.
        if (
          !runtimeMsg.content.trim() &&
          descriptors.length === 0 &&
          channelAttachmentIds.length === 0 &&
          boundedAttachmentIngestErrors.length === 0
        ) {
          if (providerEventKey) {
            this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
          }
          continue
        }

        // Called for Slack messages only. The Slack adapter always has the method:
        // without it the message fails here, before any turn runs without names.
        const lookUpSlackNames: SlackNameLookup = async (request, budget) => {
          if (!adapter.lookUpNames) throw new Error('the Slack adapter cannot look up names')
          return adapter.lookUpNames(request, budget)
        }
        let slackNames: SlackDeliveryNames | null = null

        // Slack context read (PR11): outside a 1:1 DM, a message in a thread reads
        // that thread before the hand-off, and a mention outside a thread reads the
        // channel. A failed read ends the message here: no turn runs without its
        // context. The Slack hand-off builder (`slackMessageFromHandoff`) refuses a
        // body without the target, the workspace id or the message ts, so every
        // Slack message it returns carries all three; only a hand-built message can
        // lack them.
        const mentioned = msg.mentionedTargetBot === true
        if (
          msg.channelType === 'slack' &&
          msg.providerIdentity?.providerTarget &&
          typeof msg.providerIdentity.providerWorkspaceId === 'string' &&
          msg.slackMessageTs
        ) {
          const readKind = slackContextReadKind({
            channelId: msg.channelId,
            inboundThreadTs: msg.slackInboundThreadTs,
            messageTs: msg.slackMessageTs,
          })
          if (readKind === 'thread' || (readKind === 'channel' && mentioned)) {
            const read = await readSlackContext(
              {
                kind: readKind,
                channelId: msg.channelId,
                inboundThreadTs: msg.slackInboundThreadTs ?? null,
                messageTs: msg.slackMessageTs,
                maxMessages: config.slackContextMaxMessages,
                providerTarget: msg.providerIdentity.providerTarget,
                providerWorkspaceId: msg.providerIdentity.providerWorkspaceId,
                senderId: msg.sender,
                text: runtimeMsg.content,
              },
              {
                readThread: adapter?.readThread?.bind(adapter),
                readHistory: adapter?.readHistory?.bind(adapter),
                contextSenders: this.rpcClient.contextSenders?.bind(this.rpcClient),
                userAccounts: adapter?.readUserAccounts?.bind(adapter),
              },
              lookUpSlackNames
            )
            if (!read.ok) {
              if (providerEventKey) {
                this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
              }
              // Ids and the reason only: never message text.
              logCaughtError('warn', 'slack_context_read_failed', read.error, {
                reason: read.reason,
                channelId: msg.channelId,
                providerEventKey,
                detail: read.detail,
              })
              await this.sendReply(msg, slackContextFailureReplyText(read.reason, mentioned))
              continue
            }
            runtimeMsg = {
              ...runtimeMsg,
              channelContext: mentioned
                ? read.channelContext
                : { ...read.channelContext, unmentioned: true },
            }
            slackNames = read.names
          }
        }

        // A failed read ends the message here: no turn runs without its context.
        if (msg.channelType === 'teams') {
          const read = await this.teamsQuestionContext(msg, adapter)
          if (read && !read.ok) {
            if (providerEventKey) {
              this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
            }
            // Ids and the reason only: never message text.
            logCaughtError('warn', 'teams_context_read_failed', read.error, {
              reason: read.reason,
              channelId: msg.channelId,
              providerEventKey,
              detail: read.detail,
            })
            await this.sendTeamsReadRefusal(
              msg,
              teamsContextFailureReplyText(read.reason, {
                scope: teamsQuestionScope(msg),
                unmentioned: msg.mentionedTargetBot !== true,
              })
            )
            continue
          }
          if (read) {
            runtimeMsg = {
              ...runtimeMsg,
              teamsContext: read.channelContext,
              ...(read.senderName === null ? {} : { senderName: read.senderName }),
            }
          }
        }

        // Every other Slack message is named here, right before the forward.
        // mcp-host takes the names and what each mention is only beside a provider
        // identity, which every hand-off carries; only a hand-built message can
        // lack it.
        if (msg.channelType === 'slack' && msg.providerIdentity) {
          slackNames ??= await nameSlackDelivery(
            {
              senderId: msg.sender,
              authorIds: [],
              texts: [runtimeMsg.content],
              readChannelId: null,
            },
            lookUpSlackNames,
            newSlackUserLookupBudget()
          )
          const readableContent = slackNames.replaceMentions(runtimeMsg.content)
          const mentions = slackNames.mentionsIn([runtimeMsg.content])
          runtimeMsg = {
            ...runtimeMsg,
            senderName: slackNames.labelOf(msg.sender),
            ...(readableContent !== runtimeMsg.content ? { readableContent } : {}),
            ...(mentions.length > 0 ? { mentions } : {}),
          }
        }

        // Forward to mcp-host
        console.log('[Main] Forwarding message to mcp-host...')

        let suppressPermanentDedupe = false
        if (adapter && msg.channelType !== 'email') {
          // Telegram, Slack, and Teams: use async progress flow with edit-in-place
          try {
            const outcome = await this.handleMessageWithProgress(runtimeMsg, adapter, traceContext)
            if (outcome === 'retryable_error') {
              suppressPermanentDedupe = true
            }
          } catch (err) {
            // mcp-host may already run this message, so it is not sent again: a
            // second submit is answered as a duplicate or starts a second run.
            logCaughtError('error', 'progress_flow_failed', err)
          }
        } else {
          // Email (or adapterless unit test): synchronous flow
          const response = await this.rpcClient.sendMessage(runtimeMsg, { traceContext })

          if (response.success && response.status === 'waiting_approval' && response.approval) {
            const { taskId, requestId, userId } = response.approval
            console.log(`[Main] Tool approval needed (task: ${taskId}, request: ${requestId})`)
            const actionToken = newToolApprovalActionToken()
            this.storePendingApproval(msg, {
              taskId,
              requestId,
              userId,
              channelType: msg.channelType,
              channelId: msg.channelId,
              originalMessage: msg,
              createdAt: new Date(),
              actionToken,
              ...lastingGrantState(response.approval),
            })
            const prompt = renderedApprovalPrompt(msg, response.approval, actionToken)
            await this.sendReply(msg, prompt.notification, undefined, prompt.options)
          } else if (response.success && response.response) {
            console.log('[Main] mcp-host response:')
            console.log(`[Main]   Model: ${response.model}`)
            // The answer's length only: its text is the person's content.
            console.log(
              JSON.stringify({
                level: 'info',
                msg: 'sync_answer_received',
                responseLength: response.response.length,
              })
            )
            if (response.usage) {
              console.log(`[Main]   Tokens: ${response.usage.totalTokens}`)
            }
            await this.sendReply(msg, response.response, response.attachments)
          } else {
            logHostRefusal('error', 'create_refused', response.error, {
              channelType: msg.channelType,
            })
            if (response.error?.retryable) {
              suppressPermanentDedupe = true
            }
          }
        }

        if (providerEventKey && !suppressPermanentDedupe) {
          this.processedProviderEvents.set(providerEventKey, { seenAt: Date.now() })
        }
      } finally {
        if (providerEventKey) {
          this.inFlightProviderEvents.delete(providerEventKey)
        }
      }
    }
  }

  /**
   * The accept mark of one Slack message or click hand-off: the receiving
   * CommunicationChannel and the provider event id, as in the job's
   * `provider:` key, under its own prefix (the job drops a Key whose
   * `provider:` entry exists). Called only after `slackMessageFromHandoff`
   * accepted the body, which guarantees all three values are non-empty.
   */
  private slackAcceptKey(handoff: SlackMessageHandoff): string {
    const target = handoff.providerTarget
    return `accepted:${target.communicationChannelNamespace}/${target.communicationChannelName}:${handoff.providerEventId.trim()}`
  }

  private providerEventDedupeKey(msg: Message): string | null {
    const providerEventId = msg.providerIdentity?.providerEventId?.trim()
    if (providerEventId) {
      // Two CommunicationChannels on one Host can receive the same provider
      // event (two bots in one Slack channel or Telegram group). Scope the key
      // to the receiving channel so one delivery never suppresses the other.
      const providerTarget = msg.providerIdentity?.providerTarget
      if (providerTarget) {
        return `provider:${providerTarget.communicationChannelNamespace}/${providerTarget.communicationChannelName}:${providerEventId}`
      }
      return `provider:${providerEventId}`
    }

    const messageId = msg.messageId?.trim()
    if (!messageId) {
      return null
    }

    return ['message', msg.channelType, msg.channelId, msg.sender, messageId].join(':')
  }

  /**
   * Who a sender notice goes to and what scopes its limiter key, or null when
   * the message cannot get one: another medium, no user or channel id, or a
   * Slack or Teams identity without its workspace or tenant id.
   */
  private senderNoticeTarget(
    msg: Message
  ): { scope: string; userId: string; channelId: string; conversationId: string } | null {
    if (
      msg.channelType !== 'slack' &&
      msg.channelType !== 'teams' &&
      msg.channelType !== 'telegram'
    )
      return null
    const identity = msg.providerIdentity
    const userId = identity?.providerUserId?.trim()
    const workspaceId = identity?.providerWorkspaceId?.trim()
    const channelId = msg.channelId?.trim()
    if (!userId || !channelId) return null
    // Slack and Teams identities are scoped to a workspace/tenant an admin
    // controls, and the limiter keys rely on that scope. Telegram has no
    // such concept: every real Telegram message carries providerWorkspaceId: null,
    // so requiring one here would silently drop the notice for every Telegram
    // sender.
    if (msg.channelType !== 'telegram' && !workspaceId) return null

    // The SEND targets msg.channelId, which is what replyChannelId hands every
    // other outbound Slack call (teamsNoticeConversationId adds the thread in a
    // Teams channel); only the limiter identity is provider-scoped.
    const conversationId = identity?.providerChannelId?.trim() || channelId
    return {
      scope: workspaceId ?? UNRESOLVED_NOTICE_NO_WORKSPACE_KEY,
      userId,
      channelId,
      conversationId,
    }
  }

  /**
   * Where a notice in a Teams shared conversation is posted: the thread of `msg`
   * in a channel, or the chat itself.
   */
  private teamsNoticeConversationId(msg: Message): string {
    return msg.providerIdentity?.providerChannelType === 'channel' && msg.threadId
      ? `${rootTeamsConversationId(msg.channelId)};messageid=${msg.threadId}`
      : msg.channelId
  }

  /**
   * Make one attempt to send a notice to the sender of `msg`, and contain its
   * failure. Slack and Teams shared conversations show it to the sender alone, in
   * the thread of `msg` when it has one. A send that throws is `send_failed`, as
   * the Slack one does when Slack refuses the notice or there is no client; for a
   * private Teams notice see privateTeamsNoticeOutcome.
   */
  private async deliverSenderNotice(
    msg: Message,
    target: { userId: string; channelId: string },
    content: string,
    noticeName: string
  ): Promise<SenderNoticeOutcome> {
    const { userId, channelId } = target
    const adapter = this.adapterForMessage(msg)
    if (!adapter) return 'no_adapter'
    const teamsShared = isTeamsSharedConversation(msg)
    try {
      if (teamsShared) {
        if (!adapter.sendEphemeral) return 'unsupported'
        await adapter.sendEphemeral(this.teamsNoticeConversationId(msg), userId, content, null)
      } else if (msg.channelType === 'teams') {
        await adapter.sendMessage(
          channelId,
          content,
          msg.replyToMessageId || msg.threadId || msg.messageId
        )
      } else if (msg.channelType === 'telegram') {
        // No reply id: the spec fixes this as sendMessage(channelId, content) for
        // Telegram, with no threading. Group and supergroup chats do have a
        // channel-wide audience (see telegramOperationalMessage.ts), so this is
        // not a threading-is-pointless argument; the copy itself is deliberately
        // terse so a top-level post leaks nothing meaningful, and threading here
        // is a possible follow-up.
        await adapter.sendMessage(channelId, content)
      } else {
        if (!adapter.sendEphemeral) return 'unsupported'
        await adapter.sendEphemeral(channelId, userId, content, slackNoticeThreadTs(msg))
      }
      return 'attempted'
    } catch (error) {
      // Contain the failure HERE: this runs inside the per-message loop in
      // handleMessages, so an adapter that throws would abort the rest of the
      // batch over a notice that is best-effort by design.
      logCaughtError('warn', 'sender_notice_failed', error, {
        noticeName,
        userId,
        channelId,
        ...teamsActivityErrorLogFields(error),
      })
      return teamsShared ? privateTeamsNoticeOutcome(error) : 'send_failed'
    }
  }

  /**
   * The limiter key of the public text a Teams shared conversation gets when Teams
   * refuses a private notice: one per app, tenant and channel or chat.
   */
  private publicNoticeKey(msg: Message, target: { scope: string; conversationId: string }): string {
    return ['public', this.adapterKeyForMessage(msg), target.scope, target.conversationId].join(':')
  }

  /**
   * Post `content` where everybody in the Teams shared conversation of `msg` reads
   * it, after Teams refused the private notice. The caller has already recorded
   * the attempt, which stays recorded when the post fails.
   */
  private async postPublicTeamsNotice(
    msg: Message,
    content: string,
    noticeName: string
  ): Promise<void> {
    const conversationId = this.teamsNoticeConversationId(msg)
    try {
      const adapter = this.adapterForMessage(msg)
      if (!adapter) throw new Error('CommunicationChannel has no adapter of its own')
      await adapter.sendMessage(conversationId, content)
    } catch (error) {
      // Contained for the same reason as in deliverSenderNotice.
      logCaughtError('warn', 'public_sender_notice_failed', error, {
        noticeName,
        conversationId,
        ...teamsActivityErrorLogFields(error),
      })
    }
  }

  /**
   * Record an attempt of a daily unresolved-sender notice, or of a public Teams
   * text, under `key`, unless a live record holds it back or
   * UNRESOLVED_NOTICE_GLOBAL_CAP live records exist. Returns whether the caller may
   * send.
   */
  private claimUnresolvedNotice(key: string): boolean {
    const now = Date.now()
    const prior = this.unresolvedNoticesSent.get(key)
    if (prior && prior.expiresAt > now) return false
    let liveNotices = 0
    for (const notice of this.unresolvedNoticesSent.values()) {
      if (notice.expiresAt > now) liveNotices += 1
    }
    if (liveNotices >= UNRESOLVED_NOTICE_GLOBAL_CAP) {
      // Log only on the transition into the capped state, not on every blocked
      // send: at the cap, every unresolved sender's message that does not address
      // the bot, across every provider, would otherwise emit its own warning, which
      // is loudest in exactly the misconfiguration this cap exists to contain.
      // unresolvedNoticeCapLogged resets once cleanupStaleApprovals' sweep
      // drains the map back under the cap, so a later trip logs again.
      if (!this.unresolvedNoticeCapLogged) {
        this.unresolvedNoticeCapLogged = true
        console.warn(
          `[Main] Unresolved-sender notice cap (${UNRESOLVED_NOTICE_GLOBAL_CAP}) reached; ` +
            `suppressing further notices until a record expires.`
        )
      }
      return false
    }
    this.unresolvedNoticesSent.set(key, { expiresAt: now + UNRESOLVED_NOTICE_TTL_MS })
    return true
  }

  /**
   * Record an unresolved-sender notice of a message that addresses the bot, and
   * return its record when the caller may send. Null when a failed send still holds
   * `key` back, when `key` got ADDRESSED_NOTICE_LIMIT notices in the last
   * ADDRESSED_NOTICE_WINDOW_MS, or when it has no live record and
   * ADDRESSED_NOTICE_GLOBAL_CAP live records exist. The messages of one sender in
   * one conversation are handled one at a time, so until the caller's send ends the
   * last time in the record is its own.
   */
  private claimAddressedNotice(key: string): AddressedNoticeRecord | null {
    const now = Date.now()
    const record = this.addressedNotices.get(key) ?? { sentAt: [], heldUntil: 0 }
    record.sentAt = record.sentAt.filter(sentAt => now - sentAt < ADDRESSED_NOTICE_WINDOW_MS)
    if (record.heldUntil > now || record.sentAt.length >= ADDRESSED_NOTICE_LIMIT) return null
    if (record.sentAt.length === 0) {
      let liveRecords = 0
      for (const other of this.addressedNotices.values()) {
        if (isLiveAddressedNoticeRecord(other, now)) liveRecords += 1
      }
      if (liveRecords >= ADDRESSED_NOTICE_GLOBAL_CAP) {
        // Logged once per episode, for the reason given in claimUnresolvedNotice.
        if (!this.addressedNoticeCapLogged) {
          this.addressedNoticeCapLogged = true
          logCaughtError(
            'warn',
            'addressed_sender_notice_cap_reached',
            new Error('No notice to further senders until a record expires'),
            { cap: ADDRESSED_NOTICE_GLOBAL_CAP }
          )
        }
        return null
      }
    }
    record.sentAt.push(now)
    this.addressedNotices.set(key, record)
    return record
  }

  /**
   * Tell an unresolved Slack, Teams, or Telegram sender why the agent is ignoring
   * them. A message that addresses the bot (senderAddressedBot) gets the notice
   * within the hourly limit of claimAddressedNotice. Any other message gets it at
   * most once per UNRESOLVED_NOTICE_TTL_MS for each cause, app, user and
   * conversation, and never past UNRESOLVED_NOTICE_GLOBAL_CAP live daily records in
   * total. Neither limit holds back the other. A notice that could not be sent is
   * tried again on the sender's next message once UNRESOLVED_NOTICE_RETRY_MS have
   * passed. When Teams refuses the private notice, the conversation gets one
   * neutral public text instead, at most once per UNRESOLVED_NOTICE_TTL_MS and
   * counted towards the cap of the daily records.
   */
  private async sendUnresolvedSenderNotice(
    msg: Message,
    cause: UnresolvedNoticeReason
  ): Promise<void> {
    const target = this.senderNoticeTarget(msg)
    if (!target) return

    const adapter = this.adapterForMessage(msg)
    const adapterKey = this.adapterKeyForMessage(msg)
    if (!adapter || !adapterKey) {
      const target = msg.providerIdentity?.providerTarget
      logCaughtError(
        'warn',
        'unresolved_sender_notice_skipped_no_adapter',
        new Error('CommunicationChannel has no adapter of its own'),
        {
          channelType: msg.channelType,
          communicationChannel: target
            ? `${target.communicationChannelNamespace}/${target.communicationChannelName}`
            : null,
        }
      )
      return
    }

    // The adapter key is in both keys because each app in a conversation has its
    // own grants and answers for itself. The cause is in the daily one because on
    // Slack and Teams the two causes ask for different steps: a sender who links
    // the account and still lacks the grant is told so. Telegram sends one text for
    // both causes.
    const addressedKey = [adapterKey, target.scope, target.userId, target.conversationId].join(':')
    const dailyKey = `${cause}:${addressedKey}`
    // Recorded before the send, so a message handled while the notice is being sent
    // counts it. A turn with no adapter is not an attempt: it returned above
    // without a record, and the notice goes out once the CommunicationChannel has
    // its adapter again.
    let addressedRecord: AddressedNoticeRecord | null = null
    if (senderAddressedBot(msg)) {
      addressedRecord = this.claimAddressedNotice(addressedKey)
      if (!addressedRecord) return
    } else if (!this.claimUnresolvedNotice(dailyKey)) {
      return
    }

    let content: string
    if (msg.channelType === 'telegram') {
      // Both causes: on Telegram control-api can report a missing grant after it
      // found a linked account, and a group reads the notice.
      content = UNRESOLVED_NOTICE_COPY_PUBLIC
    } else if (cause === 'missing_channel_grant') {
      content = MISSING_CHANNEL_GRANT_NOTICE_COPY
    } else {
      const profileUrl = config.profileUiUrl?.trim()
      const baseCopy =
        msg.channelType === 'teams' ? UNRESOLVED_NOTICE_COPY_TEAMS : UNRESOLVED_NOTICE_COPY
      content = profileUrl
        ? `${baseCopy} ${profileSocialChannelUrl(profileUrl, msg.channelType)}`
        : baseCopy
    }
    const outcome = await this.deliverSenderNotice(msg, target, content, 'unresolved-sender')
    if (outcome === 'send_failed') {
      // A failed notice does not count towards either limit. It holds back the next
      // one for a minute: a conversation the provider keeps rejecting must not
      // produce one outbound call per inbound message.
      const heldUntil = Date.now() + UNRESOLVED_NOTICE_RETRY_MS
      if (addressedRecord) {
        // Changed on the record this send claimed, not through the map: the sweep
        // may have removed it during a long send, and it must not come back.
        addressedRecord.sentAt.pop()
        addressedRecord.heldUntil = heldUntil
      } else {
        this.unresolvedNoticesSent.set(dailyKey, { expiresAt: heldUntil })
      }
    } else if (
      outcome === 'refused' &&
      this.claimUnresolvedNotice(this.publicNoticeKey(msg, target))
    ) {
      await this.postPublicTeamsNotice(msg, UNRESOLVED_NOTICE_COPY_PUBLIC, 'unresolved-sender')
    }
  }

  /**
   * Record an authorization-unavailable notice attempt under `key`, or say why the
   * caller must not send. Recorded whatever the send returns: a conversation the
   * provider keeps rejecting must not get one outbound call per inbound message.
   */
  private claimAuthorizationUnavailableNotice(
    key: string
  ): 'claimed' | 'suppressed_recent' | 'suppressed_cap' {
    const now = Date.now()
    const prior = this.authorizationUnavailableNoticesSent.get(key)
    if (prior && now - prior.seenAt <= AUTHORIZATION_UNAVAILABLE_NOTICE_TTL_MS) {
      return 'suppressed_recent'
    }
    if (
      !prior &&
      this.authorizationUnavailableNoticesSent.size >= AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP
    ) {
      return 'suppressed_cap'
    }
    this.authorizationUnavailableNoticesSent.set(key, { seenAt: now })
    return 'claimed'
  }

  /**
   * Try to tell a Slack, Teams or Telegram sender that their message was not
   * processed because its authorization could not be decided: at most one notice
   * per key per AUTHORIZATION_UNAVAILABLE_NOTICE_TTL_MS, and never past
   * AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP live records. When Teams refuses
   * the private notice, the conversation gets the same text in public under a key
   * of its own. Returns what happened to the sender's notice, for the caller's log
   * line.
   */
  private async sendAuthorizationUnavailableNotice(
    msg: Message
  ): Promise<SenderNoticeOutcome | 'suppressed_recent' | 'suppressed_cap'> {
    const target = this.senderNoticeTarget(msg)
    if (!target) return 'unsupported'
    // Slack and Teams shared conversations show the notice to the sender alone, so
    // it is limited per sender. A Teams personal chat holds one sender, and Telegram
    // posts the notice where others can read it, so those are limited per chat. All
    // topics of a Telegram forum share that limit, and the notice is posted outside
    // the sender's topic.
    const key =
      msg.channelType === 'slack' || isTeamsSharedConversation(msg)
        ? `${target.scope}:${target.userId}:${target.conversationId}`
        : `${target.scope}:${target.conversationId}`
    const claim = this.claimAuthorizationUnavailableNotice(key)
    if (claim !== 'claimed') return claim
    const outcome = await this.deliverSenderNotice(
      msg,
      target,
      AUTHORIZATION_UNAVAILABLE_NOTICE,
      'authorization-unavailable'
    )
    if (
      outcome === 'refused' &&
      this.claimAuthorizationUnavailableNotice(this.publicNoticeKey(msg, target)) === 'claimed'
    ) {
      await this.postPublicTeamsNotice(
        msg,
        AUTHORIZATION_UNAVAILABLE_NOTICE,
        'authorization-unavailable'
      )
    }
    return outcome
  }

  private pendingApprovalChannelScope(msg: Message): string {
    const conversationScope = `${msg.channelType}:${msg.providerIdentity?.providerChannelId || msg.channelId}`
    // One channel-reader serves every CommunicationChannel of its Host, so two
    // bots in one Slack conversation or Telegram group each raise their own
    // pending approval for the same user. Scope the entry to the receiving bot:
    // on Telegram its bot id, because channels that share a bot token are one
    // bot; elsewhere the receiving channel.
    const providerTarget = msg.providerIdentity?.providerTarget
    if (msg.channelType === 'telegram' && providerTarget?.providerBotId) {
      return `${conversationScope}:bot:${providerTarget.providerBotId}`
    }
    if (providerTarget) {
      return `${conversationScope}:${providerTarget.communicationChannelNamespace}/${providerTarget.communicationChannelName}`
    }
    return conversationScope
  }

  private pendingApprovalKey(msg: Message): string {
    let threadId = ''
    if (msg.channelType === 'telegram') {
      // The forum topic only: a reply-chain `message_thread_id` is set on some
      // messages of a conversation and not on others, so a command sent as a
      // new message and its prompt would land in different slots.
      threadId = msg.telegramForumTopicId || ''
    } else if (msg.channelType === 'slack') {
      threadId = msg.threadId || ''
    } else if (
      msg.channelType === 'teams' &&
      msg.providerIdentity?.providerChannelType === 'channel'
    ) {
      threadId = msg.threadId || ''
    }
    return [this.pendingApprovalChannelScope(msg), threadId, msg.sender].join(':')
  }

  /**
   * The entry a typed command decides. A typed command carries no token, and
   * one slot can hold the entries of several mcp-host sessions (mcp-host keys
   * a session on the raw thread id, reply chain included; the Telegram slot is
   * the forum topic only, and a Teams chat slot has no thread), so recency
   * cannot say which prompt the user means:
   * - a Telegram command sent as a reply to the prompt of a live entry of this
   *   sender and bot decides that entry;
   * - a Telegram command sent as a reply to any other message of this bot (an
   *   approval message already decided, a status or an answer) decides
   *   nothing while an entry of this sender and bot waits: the user meant that
   *   message, not another approval;
   * - any other command, a reply to a user's message or the forum topic root
   *   included, decides the slot's entry when the slot holds exactly one, and
   *   nothing when it holds more than one.
   */
  private pendingApprovalForTypedCommand(
    msg: Message
  ):
    | { kind: 'entry'; key: string; pending: PendingApprovalState }
    | { kind: 'none' }
    | { kind: 'ambiguous' }
    | { kind: 'not-waiting-prompt' } {
    const repliedTo = msg.channelType === 'telegram' ? msg.telegramReplyToMessageId : undefined
    if (repliedTo) {
      const channelScope = this.pendingApprovalChannelScope(msg)
      let waitingForSender = false
      for (const [key, pending] of this.pendingApprovals) {
        if (
          pending.originalMessage.sender !== msg.sender ||
          this.pendingApprovalChannelScope(pending.originalMessage) !== channelScope
        ) {
          continue
        }
        if (pending.promptMessageId === repliedTo) return { kind: 'entry', key, pending }
        waitingForSender = true
      }
      if (msg.telegramReplyToOwnBot && waitingForSender) return { kind: 'not-waiting-prompt' }
    }
    const slot = this.pendingApprovalKey(msg)
    const inSlot: Array<[string, PendingApprovalState]> = []
    for (const [key, pending] of this.pendingApprovals) {
      if (this.pendingApprovalKey(pending.originalMessage) === slot) inSlot.push([key, pending])
    }
    if (inSlot.length === 0) return { kind: 'none' }
    if (inSlot.length > 1) return { kind: 'ambiguous' }
    return { kind: 'entry', key: inSlot[0][0], pending: inSlot[0][1] }
  }

  private pendingApprovalByActionToken(
    msg: Message,
    actionToken: string
  ): [string, PendingApprovalState] | null {
    const channelScope = this.pendingApprovalChannelScope(msg)
    for (const [key, pending] of this.pendingApprovals) {
      if (
        pending.actionToken === actionToken &&
        pending.originalMessage.sender === msg.sender &&
        this.pendingApprovalChannelScope(pending.originalMessage) === channelScope
      ) {
        return [key, pending]
      }
    }
    return null
  }

  /**
   * The store key of an entry: the receiving bot's scope and the task id. When
   * two of our bots forward one chat message, mcp-host admits each bot's
   * delivery as its own task (its delivery key names the receiving channel,
   * mcp-host/src/queue/messageQueue.ts:223-233), so each bot keeps its own
   * entry under its own task id.
   */
  private pendingApprovalStoreKey(msg: Message, taskId: string): string {
    return JSON.stringify([this.pendingApprovalChannelScope(msg), taskId])
  }

  /**
   * Store the entry of a prompt sent in reply to `msg`, after deleting the
   * entries of other tasks that it retires:
   * - those of the same mcp-host session, under every bot scope. While the
   *   Host runs, mcp-host runs one foreground task per session and locks the
   *   session while its request waits, so a new prompt in the session proves
   *   the earlier foreground requests of that session are resolved. After an
   *   mcp-host restart, a request it reloads does not lock its session; a new
   *   message of that session then fails when mcp-host starts its turn, so no
   *   second prompt appears. A `/bg` task runs under its own session key and
   *   that lock does not hold it: when a `/bg` task and another task of the
   *   same sender, chat and thread both wait, the later prompt deletes the
   *   earlier entry while its request still waits, and the earlier prompt's
   *   button gets the "No pending approval found" reply (the same result as
   *   when a slot held one entry and the later prompt overwrote it).
   *   An entry of the same task under another bot scope is the other copy of
   *   a duplicate delivery and stays.
   * - on email, whose prompts have no buttons, those of the same slot, so a
   *   slot holds one entry there.
   */
  private storePendingApproval(msg: Message, entry: PendingApprovalState): void {
    const session = mcpHostSessionOf(msg)
    const slot = this.pendingApprovalKey(msg)
    for (const [key, pending] of this.pendingApprovals) {
      if (pending.taskId === entry.taskId) continue
      const other = pending.originalMessage
      if (mcpHostSessionOf(other) === session) this.pendingApprovals.delete(key)
      else if (msg.channelType === 'email' && this.pendingApprovalKey(other) === slot) {
        this.pendingApprovals.delete(key)
      }
    }
    this.pendingApprovals.set(this.pendingApprovalStoreKey(msg, entry.taskId), entry)
  }

  /** Delete the entry of `taskId` stored for the bot that received `msg`. */
  private clearPendingApprovalForTask(msg: Message, taskId: string): void {
    this.pendingApprovals.delete(this.pendingApprovalStoreKey(msg, taskId))
  }

  private replyTargetMessageId(msg: Message): string | undefined {
    if (msg.channelType === 'slack') {
      return msg.replyToMessageId !== undefined ? msg.replyToMessageId || undefined : msg.threadId
    }
    if (msg.channelType === 'teams') {
      if (!this.teamsReplyInThreads(msg)) return undefined
      return msg.replyToMessageId || msg.threadId || msg.messageId
    }
    return msg.messageId
  }

  /**
   * Whether the replies to a Teams message go under a message. A channel message
   * or press inside a thread is always answered in that thread; the setting of
   * the channel decides for a top-level one.
   */
  private teamsReplyInThreads(msg: Message): boolean {
    if (msg.channelType !== 'teams') return false
    const sourceMessageId = msg.sourceMessageId || msg.messageId.trim()
    if (msg.threadId && msg.threadId !== sourceMessageId) return true
    return this.teamsGroupRepliesInThreads(
      msg.providerIdentity?.providerTarget,
      msg.providerIdentity?.providerWorkspaceId,
      msg.providerIdentity?.providerChannelId
    )
  }

  /** The stored `replyInThreads` of a Teams conversation. One that is not stored replies in threads. */
  private teamsGroupRepliesInThreads(
    target: ProviderTargetIdentity | null | undefined,
    workspaceId: string | null | undefined,
    providerChannelId: string | null | undefined
  ): boolean {
    const channel = this.channels.find(
      item =>
        item.namespace === target?.communicationChannelNamespace &&
        item.name === target?.communicationChannelName
    )
    const group = channel?.spec.teams?.find(
      item => item.channelId === providerChannelId && item.tenantId === workspaceId
    )
    return group?.replyInThreads !== false
  }

  private replyChannelId(msg: Message): string {
    if (msg.channelType === 'teams' && !this.teamsReplyInThreads(msg)) {
      return msg.providerIdentity?.providerChannelId || msg.channelId
    }
    return msg.channelId
  }

  /**
   * Handle a message using the async progress flow.
   * Sends the message with async=true and opens an SSE progress stream that
   * stays open for the entire task lifecycle. Progress shows in one of three
   * ways, chosen once per run:
   * - native: a Slack run answered in a thread sets Slack's own status in that
   *   thread. It has no status message: the approval prompt and the final text
   *   are posts of their own.
   * - bubble: every other run posts a status message and edits it in place; the
   *   approval prompt and the final text are edits of that message.
   * - no status message: a bubble run whose status post throws or returns no id
   *   logs `run_start_failed` and goes on without one. Its notes and progress
   *   are not shown, its approval prompt is a post of its own and its final text
   *   is a new message.
   *
   * Architecture:
   * - The wrapping Promise resolves on the FIRST state-signal event
   *   (suspended OR terminal OR error). This unblocks handleMessages's for
   *   loop quickly so the poll cycle can move on.
   * - The SSE stream's IIFE in progressClient.ts keeps reading via its own
   *   abortController/fetch reader; JavaScript closures keep msg, adapter,
   *   editStatus, and `this` (ChannelReader instance) alive for the callbacks
   *   to use after this function returns.
   * - On `suspended`: register pending approval and show the notification as
   *   the prompt (fetched once from getTaskResult; falls back to a generic
   *   message if the cache hasn't been written yet — the sub-millisecond
   *   micro-race in mcp-host's taskExecutor.ts:472-485).
   * - On `tool_start`/`tool_complete` after approval: keeps showing progress,
   *   except in a run without a status message.
   * - On `terminal`: fetch final response via getTaskResult and deliver it.
   * - Every Slack, Teams and Telegram run also reads the task result every
   *   2 s, in case the stream closes or misses the terminal event, until the
   *   30-minute poll deadline.
   * - No waitForTaskResult. No drainApprovalCommands.
   */
  private async handleMessageWithProgress(
    msg: Message,
    adapter: ChannelAdapter,
    traceContext: TraceContextV1
  ): Promise<'ok' | 'retryable_error'> {
    // 1. Send message with async=true
    const response = await this.rpcClient.sendMessage(msg, { async: true, traceContext })

    if (!response.taskId) {
      console.log('[Main] No taskId returned from async send, using its answer')
      if (response.success && response.status === 'waiting_approval' && response.approval) {
        const { taskId, requestId, userId } = response.approval
        console.log(`[Main] Tool approval needed (task: ${taskId}, request: ${requestId})`)
        const actionToken = newToolApprovalActionToken()
        const entry: PendingApprovalState = {
          taskId,
          requestId,
          userId,
          channelType: msg.channelType,
          channelId: msg.channelId,
          originalMessage: msg,
          createdAt: new Date(),
          actionToken,
          ...lastingGrantState(response.approval),
        }
        this.storePendingApproval(msg, entry)
        const prompt = renderedApprovalPrompt(msg, response.approval, actionToken)
        const promptMessageId = await this.sendReply(
          msg,
          prompt.notification,
          undefined,
          prompt.options
        )
        if (promptMessageId) entry.promptMessageId = promptMessageId
      } else if (response.success && response.response) {
        if (msg.channelType === 'slack') {
          await this.sendSlackAnswerReply(msg, adapter, response.response, response.attachments)
        } else {
          await this.sendReply(msg, response.response, response.attachments)
        }
      } else if (response.error) {
        logHostRefusal('error', 'create_refused', response.error, {
          channelType: msg.channelType,
        })
        await this.sendReply(
          msg,
          response.error.retryable ? CREATE_UNCONFIRMED_TEXT : CREATE_REFUSED_TEXT
        )
        if (response.error.retryable) {
          return 'retryable_error'
        }
      }
      return 'ok'
    }

    const taskId = response.taskId
    console.log(`[Main] Async task created: ${taskId}`)
    const responseChannelId = this.replyChannelId(msg)
    const replyTarget = this.replyTargetMessageId(msg)

    // The mode is chosen once per run. A Slack run answered in a thread shows
    // Slack's own status there and posts no status message; a refused status
    // call does not change the mode.
    const nativeThreadTs =
      msg.channelType === 'slack' && adapter.setRunStatus ? replyTarget : undefined

    // 2. Every other run posts a status message and keeps its id for editing.
    // When that post throws or returns no id, the run goes on without a status
    // message: its status edits do nothing, its terminal text is a new message
    // and its approval prompt is a message of its own.
    let statusMessageId: string | undefined
    if (nativeThreadTs === undefined) {
      try {
        statusMessageId = await adapter.sendMessage(
          responseChannelId,
          '\u23f3 Processing your request...',
          replyTarget,
          undefined,
          { runId: taskId }
        )
        // An empty id is the same mode as a missing one.
        if (!statusMessageId) {
          statusMessageId = undefined
          logCaughtError(
            'error',
            'run_start_failed',
            new Error('the status message was posted without a message id'),
            { taskId, channelType: msg.channelType }
          )
        }
      } catch (err) {
        logCaughtError('error', 'run_start_failed', err, { taskId, channelType: msg.channelType })
      }
    }

    // 3. Open SSE stream and wire callbacks. The stream stays open until terminal.
    //
    // Fire-and-detach: we create the wrapping Promise so the callback lambdas
    // capture a shared `resolveOnce()` (used by every state-signal handler to
    // mark the "first state event" boundary cleanly), but we do NOT await it.
    // Awaiting would serialise channel-reader's `for (msg of messages)` loop
    // on a slow task; instead, JavaScript closures keep `msg`, `adapter`,
    // `editStatus`, the stream handle, and `this` alive for the SSE callbacks
    // to use after this function returns. The SSE IIFE in progressClient.ts
    // owns its own abortController + reader and runs independently.
    void new Promise<void>(resolve => {
      let resolved = false
      const resolveOnce = () => {
        if (!resolved) {
          resolved = true
          resolve()
        }
      }

      let statusEditQueue: Promise<void> = Promise.resolve()
      let acceptProgressUpdates = true

      // 'final' writes a terminal text: always queued, a failure is rethrown.
      // 'status' is any other write: refused once the run's terminal text is
      // being written or was delivered, checked here at the call; a failure is
      // logged and swallowed. A run without a status message has nothing to
      // edit: its 'status' writes do nothing and log nothing.
      const editStatus = (
        content: string,
        kind: 'status' | 'final',
        options?: SendMessageOptions
      ): Promise<void> => {
        if (kind === 'status' && (finalDelivered || terminalDeliveryStarted)) {
          return Promise.resolve()
        }
        if (kind === 'status' && statusMessageId === undefined) return Promise.resolve()
        const operation = statusEditQueue.then(async () => {
          try {
            if (statusMessageId === undefined) throw new Error('run_without_status_message')
            await adapter.editMessage(responseChannelId, statusMessageId, content, {
              ...options,
              runId: taskId,
            })
          } catch (err) {
            logCaughtError('error', 'status_edit_failed', err, { taskId })
            if (kind === 'final') throw err
          }
        })
        statusEditQueue = operation.catch(() => undefined)
        return operation
      }

      // Every send of the run carries its runId: Slack and Telegram throw when they cannot send the text.
      const sendForRun = (
        content: string,
        attachments?: Attachment[]
      ): Promise<string | undefined> =>
        adapter.sendMessage(responseChannelId, content, replyTarget, attachments, { runId: taskId })

      // Native mode only; a run without a status message has none either. It
      // sends nothing once a terminal text is being written.
      const nativeStatus =
        nativeThreadTs === undefined
          ? null
          : createNativeRunStatus({
              send: async status =>
                adapter.setRunStatus?.(responseChannelId, nativeThreadTs, status),
              isTerminal: () => finalDelivered || terminalDeliveryStarted,
              onFailure: err => logCaughtError('error', 'run_status_failed', err, { taskId }),
            })
      // The prompt post in flight, in native mode or in a run without a status
      // message, where the prompt is a message of its own. Never rejects.
      let promptPost: Promise<void> = Promise.resolve()

      // A terminal text of a native run, or of a run without a status message,
      // lands below a prompt that is being posted. A native run's text also
      // waits for the status call in flight, which would show over it.
      const nativeThreadSettled = async (): Promise<void> => {
        await nativeStatus?.settled()
        await promptPost
      }

      // A note about the run that is not its answer.
      const showNote = (note: string, bubbleText: string = note): Promise<void> => {
        if (!nativeStatus) return editStatus(bubbleText, 'status')
        nativeStatus.show({ kind: 'step', text: note })
        return Promise.resolve()
      }

      // A terminal text goes to the status message, or as a new message when
      // that edit fails; on Teams and Telegram the status message then points to
      // it. A native run and a run without a status message have no status
      // message: the text is posted as a new message (in the thread, for a
      // native run), below a prompt still being posted. A failed send rejects;
      // Telegram may already have sent some chunks.
      const writeTerminalText = async (text: string): Promise<void> => {
        if (nativeStatus || statusMessageId === undefined) {
          await nativeThreadSettled()
          await sendForRun(text)
          return
        }
        try {
          await editStatus(text, 'final')
        } catch {
          // editStatus already logged status_edit_failed; post the text instead.
          await sendForRun(text)
          if (msg.channelType === 'slack') return
          try {
            await editStatus(ANSWER_BELOW_TEXT, 'final')
          } catch {
            // Logged by editStatus as status_edit_failed. The text was posted,
            // so the run still ends as delivered.
          }
        }
      }

      // The attachments of a delivered answer. Never rejects: the answer stays
      // delivered, and the user is told once that the attachments are missing.
      const deliverAttachments = async (attachments: Attachment[]): Promise<void> => {
        try {
          await sendForRun('', attachments)
        } catch (err) {
          logCaughtError('error', 'attachment_delivery_failed', err, { taskId })
          try {
            await sendForRun(ATTACHMENTS_FAILED_TEXT)
          } catch (noticeErr) {
            logCaughtError('error', 'attachment_failure_notice_failed', noticeErr, { taskId })
          }
        }
      }

      let finalDelivered = false
      let terminalDeliveryStarted = false
      let finalDeliveryInFlight: Promise<boolean> | null = null
      // True while a result poll loop runs. The loop clears it when it exits.
      let pollLoopActive = false
      let approvalPromptDelivered = false
      // Native mode and a run without a status message: the approval requests
      // this run prompted. Each is posted once.
      const promptedRequestIds = new Set<string>()
      let stream: { close: () => void; steps: ProgressStep[] } | undefined
      const closeStream = () => stream?.close()
      const streamSteps = () => stream?.steps ?? []
      // The reader never ends a run: the Host owns its end. Progress events and
      // an approval decision move the poll deadline; past it the reader stops
      // reading and the stream stays open for a later terminal event.
      let pollDeadline = Date.now() + RESULT_POLL_FALLBACK_TIMEOUT_MS
      const resetPollDeadline = () => {
        pollDeadline = Date.now() + RESULT_POLL_FALLBACK_TIMEOUT_MS
      }
      const noteRunActivity = (): boolean => {
        if (!acceptProgressUpdates) return false
        resetPollDeadline()
        return true
      }

      // The run is over: its text was delivered, or there is none to deliver.
      const endRun = (): void => {
        finalDelivered = true
        this.clearPendingApprovalForTask(msg, taskId)
        nativeStatus?.clear()
      }

      const deliverApprovalPrompt = async (params: {
        requestId: string
        userId: string
        notification: string
        alwaysApproveAllowed?: false
        shellCard?: ShellCardDescriptor
        notificationRendered: boolean
        /** The `suspended` event's displayName; absent when the prompt comes from a task result. */
        toolDisplayName?: string
      }): Promise<void> => {
        if (finalDelivered || terminalDeliveryStarted) return
        const existing = this.pendingApprovals.get(this.pendingApprovalStoreKey(msg, taskId))
        if (statusMessageId === undefined) {
          // A late read can report a request that was already decided.
          if (promptedRequestIds.has(params.requestId)) return
          promptedRequestIds.add(params.requestId)
        } else if (approvalPromptDelivered && existing?.requestId === params.requestId) {
          return
        }

        approvalPromptDelivered = true
        acceptProgressUpdates = false
        const actionToken =
          existing?.requestId === params.requestId
            ? existing.actionToken
            : newToolApprovalActionToken()

        console.log(`[Main] Tool approval needed (task: ${taskId}, request: ${params.requestId})`)
        const entry: PendingApprovalState = {
          taskId,
          requestId: params.requestId,
          userId: params.userId,
          channelType: msg.channelType,
          channelId: msg.channelId,
          originalMessage: msg,
          createdAt: new Date(),
          actionToken,
          ...lastingGrantState(params),
          // With a status message, the prompt is an edit of it, so a reply to
          // the prompt is a reply to that message. A native run and a run
          // without a status message have the id of their prompt only once it
          // is posted.
          ...(statusMessageId ? { promptMessageId: statusMessageId } : {}),
          ...(params.toolDisplayName ? { toolDisplayName: params.toolDisplayName } : {}),
          startResultPollingFallback,
          updateStatusAfterDecision: content => {
            resetPollDeadline()
            acceptProgressUpdates = true
            // In native mode the posted confirmation is what the user sees; the
            // status returns with the next step or heartbeat. A run without a
            // status message has nothing to edit: editStatus does nothing.
            return nativeStatus ? Promise.resolve() : editStatus(content, 'status')
          },
        }
        this.storePendingApproval(msg, entry)
        const notification = approvalPromptText(params.notification, params.shellCard, msg)
        const promptOptions = toolApprovalMessageOptions(
          msg.channelType,
          notification,
          actionToken,
          lastingGrantAllowed(params),
          params.shellCard,
          params.notificationRendered
        )
        // Slack reads mention markup in plain text, posted or edited; its blocks
        // keep the notification as it is.
        const promptText =
          msg.channelType === 'slack' ? escapeSlackText(notification) : notification
        if (statusMessageId !== undefined) {
          await editStatus(promptText, 'status', promptOptions)
          return
        }
        promptPost = (async () => {
          try {
            const promptMessageId = await adapter.sendMessage(
              responseChannelId,
              promptText,
              replyTarget,
              undefined,
              { ...promptOptions, runId: taskId }
            )
            if (!promptMessageId) throw new Error('the prompt was posted without a message id')
            entry.promptMessageId = promptMessageId
            nativeStatus?.clear()
          } catch (err) {
            logCaughtError('error', 'approval_prompt_failed', err, { taskId })
            // The next result read posts it again.
            promptedRequestIds.delete(params.requestId)
            approvalPromptDelivered = false
          }
        })()
        await promptPost
      }

      // `preRead` is a result already read by the caller (the approval prompt's
      // read); without it the flight reads the result itself.
      const deliverFinalResult = async (preRead?: MessageResponse): Promise<boolean> => {
        if (finalDeliveryInFlight) return finalDeliveryInFlight
        if (finalDelivered) return true

        finalDeliveryInFlight = (async () => {
          const result = preRead ?? (await this.rpcClient.getTaskResult(taskId, msg))
          if (finalDelivered) return true
          // This flight sets the latch only below, so a set latch here means
          // onTerminal is writing an event text.
          if (terminalDeliveryStarted) return false
          if (!result) return false
          // A read with no status is an answer only when it is a refusal.
          if (typeof result.status !== 'string' && result.success !== false) return false
          if (result.status === 'waiting_approval' && result.approval) {
            await deliverApprovalPrompt({
              requestId: result.approval.requestId,
              userId: result.approval.userId,
              notification: result.approval.notification,
              notificationRendered: Boolean(result.approval.notification),
              shellCard: readShellCard(result.approval.shellCard),
              ...lastingGrantState(result.approval),
            })
            return false
          }
          if (result.status === 'pending' || result.status === 'waiting_approval') {
            return false
          }
          if (result.status === 'cancelled') {
            terminalDeliveryStarted = true
            acceptProgressUpdates = false
            // The stream closes before the text, so no later event edits over it.
            closeStream()
            try {
              await writeTerminalText('Request cancelled.')
            } catch (err) {
              terminalDeliveryStarted = false
              acceptProgressUpdates = true
              throw err
            }
            endRun()
            return true
          }
          // A refused read with no error to show (for example an approval whose
          // identity was revoked) ends the run without a text.
          if (result.success === false && !result.error) {
            terminalDeliveryStarted = true
            acceptProgressUpdates = false
            endRun()
            return true
          }
          // Commit before any channel edit so no status write can replace the
          // terminal text. A text that reached no channel write throws and the next poll
          // retries; a Slack answer refused with a permanent error code ends the run.
          terminalDeliveryStarted = true
          acceptProgressUpdates = false

          try {
            if (result.success && result.response) {
              const finalText = formatFinalMessage(msg.channelType, streamSteps(), result.response)
              if (msg.channelType === 'slack') {
                await nativeThreadSettled()
                const outcome = await deliverSlackAnswer(
                  {
                    ...this.slackAnswerPosts({
                      adapter,
                      channelId: responseChannelId,
                      replyToMessageId: replyTarget,
                      runId: taskId,
                      logFields: { taskId },
                    }),
                    taskId,
                    retryWhenNothingPosted: false,
                    ...(statusMessageId === undefined
                      ? {}
                      : {
                          edit: (content: string, fallbackText?: string) =>
                            fallbackText === undefined
                              ? editStatus(content, 'final')
                              : editStatus(fallbackText, 'final', { slackMarkdown: content }),
                        }),
                  },
                  finalText
                )
                if (outcome === 'unposted') throw new Error('slack_answer_unposted')
                if (outcome === 'error') {
                  endRun()
                  console.error(
                    JSON.stringify({
                      level: 'error',
                      msg: 'slack_answer_incomplete',
                      taskId,
                    })
                  )
                  return true
                }
              } else {
                await writeTerminalText(finalText)
              }
              endRun()
              console.log(`[Main] Final result delivered for task ${taskId} via ${msg.channelType}`)
              if (result.attachments && result.attachments.length > 0) {
                await deliverAttachments(result.attachments)
              }
            } else if (result.error) {
              logHostRefusal('error', 'run_failed', result.error, { taskId })
              await writeTerminalText(runErrorText(result.error.retryable))
              endRun()
              console.log(`[Main] Final error delivered for task ${taskId} via ${msg.channelType}`)
            } else {
              const finalText = formatFinalMessage(msg.channelType, streamSteps(), 'Done.')
              await writeTerminalText(finalText)
              endRun()
              console.log(`[Main] Final result delivered for task ${taskId} via ${msg.channelType}`)
            }
            return true
          } catch (err) {
            terminalDeliveryStarted = false
            acceptProgressUpdates = true
            throw err
          }
        })()

        try {
          return await finalDeliveryInFlight
        } finally {
          finalDeliveryInFlight = null
        }
      }

      const isRevokedOrMissingTaskError = (err: unknown): boolean =>
        err instanceof TaskResultHttpError && (err.status === 403 || err.status === 404)

      // HTTP 403/404 on a result read: the task is gone or no longer readable by
      // this caller. The run gets a final text that names no cause,
      // unless a terminal text was already written or is being written. Nothing
      // is left to retry, so the run ends even when that text fails.
      const abortRevokedTask = async (): Promise<void> => {
        if (finalDelivered || terminalDeliveryStarted) {
          closeStream()
          resolveOnce()
          return
        }
        terminalDeliveryStarted = true
        acceptProgressUpdates = false
        closeStream()
        try {
          await writeTerminalText(TASK_NO_LONGER_AVAILABLE_TEXT)
        } catch (err) {
          logCaughtError('error', 'terminal_status_failed', err, { taskId })
        }
        endRun()
        resolveOnce()
      }

      const startResultPollingFallback = () => {
        if (pollLoopActive) return
        pollLoopActive = true
        resetPollDeadline()
        nativeStatus?.reopen()
        nativeStatus?.show({ kind: 'thinking' })

        void (async () => {
          try {
            await pollResults()
          } finally {
            pollLoopActive = false
          }
        })()
      }

      const pollResults = async (): Promise<void> => {
        while (!finalDelivered) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, RESULT_POLL_FALLBACK_INTERVAL_MS)
            timer.unref?.()
          })
          if (finalDelivered) return
          try {
            const delivered = await deliverFinalResult()
            if (delivered) {
              closeStream()
              resolveOnce()
              return
            }
          } catch (err) {
            if (isRevokedOrMissingTaskError(err)) {
              await abortRevokedTask()
              return
            }
            logCaughtError('error', 'result_poll_failed', err, { taskId })
          }
          if (finalDelivered) return
          if (Date.now() >= pollDeadline) {
            // No cancel and no message: the Host ends the run, and the open
            // stream still delivers a later terminal event.
            nativeStatus?.close()
            console.warn(
              JSON.stringify({ level: 'warn', msg: 'result_poll_deadline_reached', taskId })
            )
            return
          }
        }
      }

      stream = createProgressStream({
        mcpHostUrl: this.rpcClient.getBaseUrl(),
        taskId,
        source: msg,
        onProgress: (steps: ProgressStep[]) => {
          // Tool progress is activity: it moves the poll deadline.
          if (!noteRunActivity()) return
          if (!nativeStatus) {
            void editStatus(formatProgressUpdate(steps), 'status')
            return
          }
          const text = statusTextForSteps(
            steps,
            responseChannelId.startsWith('D') ? 'private' : 'shared'
          )
          nativeStatus.show(text === null ? { kind: 'thinking' } : { kind: 'step', text })
        },
        onActivity: () => {
          // A heartbeat keeps the native status from expiring in a long step.
          if (noteRunActivity()) nativeStatus?.refresh()
        },
        onSuspended: async suspended => {
          // A run whose final outcome is written or being written shows no prompt.
          if (finalDelivered || terminalDeliveryStarted) {
            closeStream()
            resolveOnce()
            return
          }
          // Approval needed. Fetch the server-formatted notification (which
          // includes tool parameters) once. If the cache hasn't been written
          // yet (sub-ms micro-race), fall back to a generic notification.
          // In a Telegram group it uses the group sentences for the receiving
          // bot, the same text mcp-host writes.
          const addressing = promptCommandAddressing(msg)
          let notification =
            `Tool \`${suspended.displayName}\` requires approval. ` +
            (addressing.kind === 'telegram-group'
              ? telegramGroupToolApprovalSentence(addressing.username)
              : addressing.kind === 'telegram-group-without-username' ||
                  addressing.kind === 'buttons-only'
                ? APPROVAL_BUTTONS_ONLY_SENTENCE
                : msg.channelType === 'slack'
                  ? `Reply \\approve or \\deny to this message.`
                  : `Reply /approve or /deny to this message.`)
          let notificationRendered = false
          // The event itself says when the card must not offer a lasting grant,
          // so a failed task-result read below does not offer one.
          let grantState = lastingGrantState(suspended)
          let shellCard = readShellCard(suspended.shellCard)
          // A final answer read here is shown below instead of the prompt.
          let heldOutcome: MessageResponse | null = null
          try {
            const result = await this.rpcClient.getTaskResult(taskId, msg)
            if (
              result.success &&
              result.status === 'waiting_approval' &&
              result.approval?.notification
            ) {
              notification = result.approval.notification
              notificationRendered = true
              grantState = lastingGrantState(result.approval)
              shellCard = readShellCard(result.approval.shellCard)
            } else if (
              result.success === false ||
              result.status === 'completed' ||
              result.status === 'failed' ||
              result.status === 'cancelled'
            ) {
              heldOutcome = result
            }
          } catch (err) {
            if (isRevokedOrMissingTaskError(err)) {
              await abortRevokedTask()
              return
            }
            logCaughtError('error', 'approval_notification_fetch_failed', err, { taskId })
          }
          if (finalDelivered || terminalDeliveryStarted) {
            closeStream()
            resolveOnce()
            return
          }
          if (heldOutcome) {
            // Close before the render so no stream event writes over it.
            closeStream()
            try {
              if (await deliverFinalResult(heldOutcome)) {
                resolveOnce()
                return
              }
            } catch (err) {
              logCaughtError('error', 'held_outcome_delivery_failed', err, { taskId })
            }
            // Not shown: the result loop reads it again.
            startResultPollingFallback()
            resolveOnce()
            return
          }
          await deliverApprovalPrompt({
            requestId: suspended.requestId,
            userId: msg.sender,
            notification,
            notificationRendered,
            shellCard,
            ...grantState,
            ...(typeof suspended.displayName === 'string' && suspended.displayName.trim()
              ? { toolDisplayName: suspended.displayName.trim() }
              : {}),
          })
          // Release handleMessages's for loop. The stream stays open; the next
          // tool_start/tool_complete/suspended/terminal events keep firing.
          resolveOnce()
        },
        onTerminal: async terminal => {
          // A terminal result already being posted must not be replaced by a
          // later cancelled or timeout event.
          if (finalDelivered || terminalDeliveryStarted) {
            closeStream()
            resolveOnce()
            return
          }
          if (terminal.status === 'cancelled' || terminal.status === 'timeout') {
            acceptProgressUpdates = false
            terminalDeliveryStarted = true
            try {
              // A run that ran out of time can work on another try.
              await writeTerminalText(
                terminal.status === 'timeout' ? runErrorText(true) : 'Request cancelled.'
              )
              endRun()
            } catch (err) {
              terminalDeliveryStarted = false
              logCaughtError('error', 'terminal_status_failed', err, { taskId })
            }
          } else if (terminal.status === 'failed' && terminal.error) {
            acceptProgressUpdates = false
            terminalDeliveryStarted = true
            logHostRefusal('error', 'run_failed', terminal.error, { taskId })
            try {
              await writeTerminalText(runErrorText(terminal.error.retryable))
              endRun()
            } catch (err) {
              terminalDeliveryStarted = false
              logCaughtError('error', 'terminal_status_failed', err, { taskId })
            }
          } else {
            // The host already said this run completed: fetch the answer.
            try {
              const delivered = await deliverFinalResult()
              if (!delivered) {
                startResultPollingFallback()
                await showNote(
                  STILL_SYNCING_TEXT,
                  formatFinalMessage(msg.channelType, streamSteps(), STILL_SYNCING_TEXT)
                )
              }
            } catch (err) {
              if (isRevokedOrMissingTaskError(err)) {
                await abortRevokedTask()
                return
              }
              logCaughtError('error', 'terminal_result_fetch_failed', err, { taskId })
              startResultPollingFallback()
              await showNote(
                STILL_SYNCING_TEXT,
                formatFinalMessage(msg.channelType, streamSteps(), STILL_SYNCING_TEXT)
              )
            }
          }
          // Belt-and-braces close: the SSE IIFE closes itself on terminal
          // (progressClient.ts), but the test mock returns a static handle
          // that doesn't auto-close — and an explicit close here is harmless
          // (close() is idempotent) and matches the spec's "closes the stream"
          // language for onTerminal.
          closeStream()
          resolveOnce()
        },
        onError: async (error: string) => {
          logCaughtError('error', 'progress_stream_failed', error, { taskId })
          // `task_not_found_or_expired` is NOT a transport failure: mcp-host is
          // healthy. It means the reporter was never registered within the 180s
          // wait (queue saturation \u2014 task may still be processing) or was evicted
          // by TTL >5min after completion (the result already exists). Mirror the
          // Desktop App (appService.ts) \u2014 reconcile against the stored result
          // instead of crying "Lost connection". (issue #581)
          if (error.includes('task_not_found_or_expired')) {
            try {
              // Path B: the answer is already computed + stored \u2192 deliver it.
              const delivered = await deliverFinalResult()
              if (delivered) {
                closeStream()
                resolveOnce()
                return
              }
              if (approvalPromptDelivered) {
                resolveOnce()
                return
              }
            } catch (err) {
              if (isRevokedOrMissingTaskError(err)) {
                await abortRevokedTask()
                return
              }
              logCaughtError('error', 'task_reconcile_failed', err, { taskId })
            }
            // Path A: still queued/processing \u2192 keep polling for the result,
            // don't mislabel it as a connection loss.
            await showNote('Still processing \u2014 taking longer than usual\u2026')
            startResultPollingFallback()
            resolveOnce()
            return
          }
          // Genuine transport/network failure.
          await showNote('\u26a0\ufe0f Lost connection to processing stream.')
          resolveOnce()
        },
      })
      // A stream can lose the terminal event while still delivering tool
      // progress, so every Slack, Teams and Telegram run is backed by result reads.
      if (
        msg.channelType === 'slack' ||
        msg.channelType === 'teams' ||
        msg.channelType === 'telegram'
      ) {
        startResultPollingFallback()
      }
    })
    return 'ok'
  }

  /**
   * Handle /approve, /approve always, or /deny commands from the user.
   *
   * Since the SSE stream opened by handleMessageWithProgress is still running
   * (it stays open until the task's terminal event), this function only needs
   * to (a) submit the decision to mcp-host and (b) send a user-facing
   * acknowledgment. The SSE stream will surface subsequent state transitions
   * (multi-approval, completion) on its own.
   *
   * For cron tasks: results continue to arrive via pollCronResults on the next
   * poll cycle (cron has no message-thread SSE).
   */
  private async handleApprovalCommand(
    msg: Message,
    command: ToolApprovalDecision,
    unknownOutcomeCopy: ToolApprovalUnknownOutcomeCopy,
    actionToken?: string,
    shellAction?: ShellAction
  ): Promise<void> {
    const contextualKey = this.pendingApprovalKey(msg)
    let matched: [string, PendingApprovalState] | null
    if (actionToken) {
      matched = this.pendingApprovalByActionToken(msg, actionToken)
    } else {
      const typed = this.pendingApprovalForTypedCommand(msg)
      if (typed.kind === 'ambiguous') {
        console.log(
          `[Main] Typed approval command for ${contextualKey} matches more than one pending approval; deciding none`
        )
        await this.sendReply(
          msg,
          msg.channelType === 'telegram'
            ? AMBIGUOUS_APPROVAL_COMMAND_NOTICE_TELEGRAM
            : AMBIGUOUS_APPROVAL_COMMAND_NOTICE
        )
        return
      }
      if (typed.kind === 'not-waiting-prompt') {
        console.log(
          `[Main] Typed approval command for ${contextualKey} replies to a message that is not a waiting prompt; deciding none`
        )
        await this.sendReply(msg, NOT_WAITING_PROMPT_COMMAND_NOTICE_TELEGRAM)
        return
      }
      matched = typed.kind === 'entry' ? [typed.key, typed.pending] : null
    }
    const approvalKey = matched?.[0] ?? contextualKey
    const pending = matched?.[1]

    if (!pending) {
      console.log(`[Main] No pending approval for ${approvalKey}`)
      await this.sendReply(msg, NO_PENDING_APPROVAL_REPLY)
      return
    }

    const { requestId, userId } = pending
    // A typed command is not tied to a prompt by a token, so its confirmation
    // names the tool it decided, when mcp-host gave the tool's display name. A
    // button belongs to its prompt and keeps the short confirmation.
    const toolLabel =
      !actionToken && pending.toolDisplayName ? ` \`${pending.toolDisplayName}\`` : ''

    if (command === '/deny') {
      console.log(`[Main] User denied approval (request: ${requestId})`)
      const result = await this.rpcClient.sendDenial(
        userId,
        requestId,
        pending.channelType,
        pending.channelId
      )
      if (result.success) {
        this.deletePendingApprovalIfHolds(approvalKey, requestId)
        const denial = `Denied${toolLabel}. The tool will not be executed.`
        await pending.updateStatusAfterDecision?.(denial)
        await this.sendReply(msg, denial)
      } else {
        logApprovalDecisionRefused(result, requestId)
        if (result.code === APPROVAL_NOT_PENDING_CODE) {
          this.deletePendingApprovalIfHolds(approvalKey, requestId)
          await this.sendReply(msg, toolDecisionFailureText(result.code))
        } else if (result.outcomeUnknown && unknownOutcomeCopy === 'neutral') {
          // The pending approval stays stored, so the user can choose again.
          await this.sendReply(msg, TOOL_APPROVAL_UNCONFIRMED_COPY)
        } else {
          await this.sendReply(msg, toolDecisionFailureText(result.code))
        }
      }
      return
    }

    // /approve or /approve always
    const alwaysApprove = command === '/approve always'
    console.log(`[Main] User approved (request: ${requestId}, always: ${alwaysApprove})`)

    const result = shellAction
      ? await this.rpcClient.sendApproval(
          userId,
          requestId,
          alwaysApprove,
          pending.channelType,
          pending.channelId,
          { shellAction }
        )
      : await this.rpcClient.sendApproval(
          userId,
          requestId,
          alwaysApprove,
          pending.channelType,
          pending.channelId
        )
    if (!result.success) {
      logApprovalDecisionRefused(result, requestId)
      // mcp-host will never decide this request: forget it, so the next
      // command reaches the live request of the slot.
      if (result.code === APPROVAL_NOT_PENDING_CODE) {
        this.deletePendingApprovalIfHolds(approvalKey, requestId)
        await this.sendReply(msg, toolDecisionFailureText(result.code))
        return
      }
      // A call that threw keeps the pending approval stored, so the user can
      // choose again.
      await this.sendReply(
        msg,
        result.outcomeUnknown && unknownOutcomeCopy === 'neutral'
          ? TOOL_APPROVAL_UNCONFIRMED_COPY
          : toolDecisionFailureText(result.code)
      )
      return
    }

    this.deletePendingApprovalIfHolds(approvalKey, requestId)
    // The Host ignores a lasting grant on an exact-invocation card. Do not tell
    // the user one was stored when this card was marked unable to store it.
    const acknowledgement =
      alwaysApprove && pending.alwaysApproveAllowed !== false
        ? `Approved${toolLabel} (always for this tool). Processing...`
        : `Approved${toolLabel}. Processing...`
    await pending.updateStatusAfterDecision?.(acknowledgement)
    await this.sendReply(msg, acknowledgement)

    // A progress run on Slack, Teams or Telegram starts the result loop when it
    // starts. A loop that stopped at its deadline restarts here; a running loop
    // keeps reading. An entry from a send answered without a task id has no loop.
    pending.startResultPollingFallback?.()
  }

  /**
   * Delete the entry under `approvalKey` only while it still holds `requestId`.
   * The decision RPC is awaited, and during that wait the same task can store
   * its next request under the same key; that newer entry must stay. Used
   * after a decision succeeds and after mcp-host refuses one as not pending.
   */
  private deletePendingApprovalIfHolds(approvalKey: string, requestId: string): void {
    if (this.pendingApprovals.get(approvalKey)?.requestId === requestId) {
      this.pendingApprovals.delete(approvalKey)
    }
  }

  /**
   * Poll mcp-host for pending cron task results and deliver them to channels.
   * Cron tasks bypass the approval gate, so mcp-host only emits completed
   * results. A result whose origin names its CommunicationChannel goes out only
   * through that channel's adapter; any other result through the adapter of its
   * runtime channel or the medium's default. One that fails is logged and tried
   * again by a later poll; the results behind it are delivered in this one. A
   * Slack result of which nothing could be posted, with a failure a later
   * attempt can clear, is tried again without a word for
   * CRON_RESULT_SILENT_RETRY_MS after mcp-host stored it, and then told with
   * the error text. A result whose delivery returned and whose
   * acknowledge failed is acknowledged again a minute later, and not posted
   * again.
   */
  private async pollCronResults(): Promise<void> {
    let results: CronResult[]
    try {
      results = await this.rpcClient.getCronResults()
    } catch (err) {
      // The next poll asks again.
      logCaughtError('error', 'cron_poll_failed', err)
      return
    }
    for (const result of results) {
      try {
        if (!(await this.deliverCronResult(result))) continue
      } catch (err) {
        // The result stays unacknowledged, so mcp-host offers it again.
        logCaughtError('error', 'cron_result_deliver_failed', err, {
          cronResultId: result.id,
          channelType: result.origin.channelType,
        })
        continue
      }
      try {
        await this.rpcClient.acknowledgeCronResult(result.id, result.origin)
      } catch (err) {
        // The delivery returned: a later poll acknowledges it again and posts nothing.
        logCaughtError('error', 'cron_result_ack_failed', err, { cronResultId: result.id })
        continue
      }
      this.cronResultAttempts.delete(result.id)
      console.log(`[Main] Cron result delivered and acknowledged: ${result.id}`)
    }
  }

  /**
   * Deliver one scheduled result. Returns whether to acknowledge it: false when
   * this poll makes no attempt, and true without posting when an earlier
   * attempt's delivery returned and only its acknowledge failed. Throws when
   * nothing was posted; the result is then tried again, CRON_RESULT_RETRY_MS
   * later at the earliest. On Slack, after a failure a later attempt can
   * clear, nothing posted includes no error text for
   * CRON_RESULT_SILENT_RETRY_MS after mcp-host stored the result.
   */
  private async deliverCronResult(result: CronResult): Promise<boolean> {
    const now = Date.now()
    const lastAttempt = this.cronResultAttempts.get(result.id)
    if (lastAttempt !== undefined && now - lastAttempt.at < CRON_RESULT_RETRY_MS) return false
    // An earlier attempt's delivery returned and its acknowledge failed:
    // acknowledge again and post nothing. This needs no adapter.
    if (lastAttempt?.posted) {
      this.cronResultAttempts.set(result.id, { at: now, posted: true })
      return true
    }

    const adapter = this.adapterForCronOrigin(result.origin)
    if (!adapter) {
      console.warn(
        `[Main] No adapter for ${result.origin.channelType}, cannot deliver cron result ${result.id}`
      )
      return false
    }

    this.cronResultAttempts.set(result.id, { at: now, posted: false })
    if (
      result.origin.channelType === 'teams' &&
      adapter instanceof TeamsAdapter &&
      result.origin.serviceUrl?.trim()
    ) {
      adapter.rememberConversation(result.origin.channelId, result.origin.serviceUrl)
    }
    console.log(
      `[Main] Delivering cron result: ${result.cronJobId} → ${result.origin.channelType}:${result.origin.channelId}`
    )
    switch (result.origin.channelType) {
      case 'slack':
        await this.postSlackCronResult(adapter, result, now)
        break
      case 'teams':
      case 'telegram':
        await this.postCronResultTextFirst(adapter, result)
        break
      case 'email':
        // A scheduled result answers no mail, so the adapter finds no recipient
        // and sends nothing. It is acknowledged all the same: a later attempt
        // would find none either.
        await adapter.sendMessage(
          result.origin.channelId,
          result.response,
          undefined,
          result.attachments
        )
        break
    }
    this.cronResultAttempts.set(result.id, { at: now, posted: true })
    return true
  }

  /**
   * Post a scheduled result on Slack: its pieces, then the attachments in one
   * send. Throws when neither a piece nor the error text reached the channel.
   * A result younger than CRON_RESULT_SILENT_RETRY_MS (from the time mcp-host
   * stored it) of which no piece was posted, after a failure a later attempt
   * can clear, gets no error text and throws, so it is tried again.
   */
  private async postSlackCronResult(
    adapter: ChannelAdapter,
    result: CronResult,
    now: number
  ): Promise<void> {
    const { channelId } = result.origin
    const logFields = { cronResultId: result.id }
    // `timestamp` is the time mcp-host stored the result. One that does not
    // parse is told at once.
    const retry = now - Date.parse(result.timestamp) < CRON_RESULT_SILENT_RETRY_MS
    const outcome = await deliverSlackAnswerOutcome(
      {
        ...this.slackAnswerPosts({ adapter, channelId, logFields }),
        taskId: result.id,
        retryWhenNothingPosted: retry,
      },
      result.response
    )
    // 'delivered' with nothing posted is an answer with no text: nothing is missing.
    if (outcome.result !== 'delivered' && !outcome.posted) {
      throw new Error('slack_cron_result_unposted')
    }
    if (!result.attachments?.length) return
    try {
      await adapter.sendMessage(channelId, '', undefined, result.attachments, {
        runId: result.id,
      })
    } catch (err) {
      if (!outcome.posted) throw err
      // The text is in the channel: another attempt would post it a second time.
      logCaughtError('error', 'attachment_delivery_failed', err, logFields)
    }
  }

  /**
   * Post a scheduled result on Teams or Telegram: the text as a message of its
   * own, then the attachments. On Teams a result with no text posts no text
   * message. Throws when the send of the text fails, and, on Teams with no
   * text, when neither the attachments nor their failure notice were posted.
   * A failed attachment is told once in the conversation.
   */
  private async postCronResultTextFirst(
    adapter: ChannelAdapter,
    result: CronResult
  ): Promise<void> {
    const { channelId, channelType } = result.origin
    const logFields = { cronResultId: result.id }
    // With a run id the Telegram adapter throws when it has no bot, instead of
    // returning as if the text had been sent.
    const send = async (text: string, attachments?: Attachment[]): Promise<void> => {
      if (channelType === 'telegram') {
        await adapter.sendMessage(channelId, text, undefined, attachments, { runId: result.id })
      } else {
        await adapter.sendMessage(channelId, text, undefined, attachments)
      }
    }

    // Teams posts a blank message for an empty text; Telegram posts nothing for
    // one and still throws when it has no bot.
    const textSent = channelType !== 'teams' || result.response.trim().length > 0
    if (textSent) await send(result.response)
    if (!result.attachments?.length) return
    try {
      await send('', result.attachments)
    } catch (err) {
      logCaughtError('error', 'attachment_delivery_failed', err, logFields)
      try {
        await send(ATTACHMENTS_FAILED_TEXT)
      } catch (noticeErr) {
        logCaughtError('error', 'attachment_failure_notice_failed', noticeErr, logFields)
        // No text of the result was posted, and the failure notice could not be
        // posted either: the result is tried again.
        if (!textSent) throw noticeErr
      }
    }
  }

  /**
   * Remove stale pending approvals, dedupe marks, notice records and the
   * attempt records of scheduled results mcp-host no longer keeps.
   */
  private cleanupStaleApprovals(): void {
    const now = Date.now()
    for (const [key, state] of this.pendingApprovals) {
      if (now - state.createdAt.getTime() > PENDING_APPROVAL_TTL_MS) {
        console.log(`[Main] Cleaning up stale approval: ${key}`)
        this.pendingApprovals.delete(key)
      }
    }
    for (const [key, processed] of this.processedProviderEvents) {
      if (now - processed.seenAt > PROVIDER_EVENT_DEDUPE_TTL_MS) {
        this.processedProviderEvents.delete(key)
      }
    }
    for (const [key, notice] of this.unresolvedNoticesSent) {
      if (notice.expiresAt <= now) {
        this.unresolvedNoticesSent.delete(key)
      }
    }
    for (const [key, record] of this.addressedNotices) {
      if (!isLiveAddressedNoticeRecord(record, now)) {
        this.addressedNotices.delete(key)
      }
    }
    for (const [key, notice] of this.authorizationUnavailableNoticesSent) {
      if (now - notice.seenAt > AUTHORIZATION_UNAVAILABLE_NOTICE_TTL_MS) {
        this.authorizationUnavailableNoticesSent.delete(key)
      }
    }
    for (const [id, attempt] of this.cronResultAttempts) {
      if (now - attempt.at > CRON_RESULT_ATTEMPT_TTL_MS) {
        this.cronResultAttempts.delete(id)
      }
    }
    // A later trip into a cap must warn again, so once eviction above drains
    // its map back under it, allow the next crossing to log.
    if (this.unresolvedNoticesSent.size < UNRESOLVED_NOTICE_GLOBAL_CAP) {
      this.unresolvedNoticeCapLogged = false
    }
    if (this.addressedNotices.size < ADDRESSED_NOTICE_GLOBAL_CAP) {
      this.addressedNoticeCapLogged = false
    }
  }

  /**
   * Send a reply back to the original channel. Returns the provider message id
   * the adapter reports for the sent message, or undefined when it reports
   * none or the send failed (the failure is logged here).
   */
  async sendReply(
    originalMessage: Message,
    replyContent: string,
    attachments?: Attachment[],
    options?: SendMessageOptions
  ): Promise<string | undefined> {
    const adapter = this.adapterForMessage(originalMessage)
    if (!adapter) {
      console.warn(`[Main] No adapter found for ${originalMessage.channelType}, cannot send reply`)
      return undefined
    }

    try {
      console.log(`[Main] Sending reply to ${originalMessage.channelType}...`)
      const sentMessageId = await adapter.sendMessage(
        this.replyChannelId(originalMessage),
        replyContent,
        this.replyTargetMessageId(originalMessage),
        attachments,
        options
      )
      console.log(`[Main] Reply sent successfully`)
      return sentMessageId
    } catch (err) {
      logCaughtError('error', 'reply_send_failed', err)
      return undefined
    }
  }

  /**
   * The Slack calls that write an answer as messages and snippet files. A post
   * that returns no message id rejects: Slack did not take it.
   */
  private slackAnswerPosts(target: {
    adapter: ChannelAdapter
    channelId: string
    replyToMessageId?: string
    runId?: string
    /** Names the answer in the log line of a failed call. */
    logFields: Record<string, string>
  }): Pick<SlackAnswerDelivery, 'post' | 'uploadSnippet' | 'onApiError'> {
    const { adapter, channelId, replyToMessageId, runId, logFields } = target
    return {
      post: async (content, fallbackText) => {
        const messageTs = await adapter.sendMessage(
          channelId,
          fallbackText ?? content,
          replyToMessageId,
          undefined,
          {
            ...(runId ? { runId } : {}),
            ...(fallbackText === undefined ? {} : { slackMarkdown: content }),
          }
        )
        if (!messageTs) throw new Error('slack_post_failed')
      },
      uploadSnippet: async (filename, text) => {
        if (!(adapter instanceof SlackAdapter)) throw new Error('slack_adapter_required')
        await adapter.uploadTextSnippet(channelId, text, filename, replyToMessageId, runId)
      },
      onApiError: (err, op) => {
        logCaughtError('error', 'slack_api_error', err, { ...logFields, op })
      },
    }
  }

  /**
   * Reply on Slack with an answer that has no status message to write over:
   * every piece is posted or uploaded in order, then the attachments go in one
   * send. Each failure is logged, and an incomplete answer gets no attachments.
   */
  private async sendSlackAnswerReply(
    msg: Message,
    adapter: ChannelAdapter,
    answer: string,
    attachments?: Attachment[]
  ): Promise<void> {
    const result = await deliverSlackAnswer(
      {
        ...this.slackAnswerPosts({
          adapter,
          channelId: this.replyChannelId(msg),
          replyToMessageId: this.replyTargetMessageId(msg),
          logFields: { messageId: msg.messageId },
        }),
        taskId: msg.messageId,
        retryWhenNothingPosted: false,
      },
      answer
    )
    if (result === 'delivered' && attachments?.length) {
      await this.sendReply(msg, '', attachments)
    }
  }

  /**
   * Schedule the next pass while the API answers 403 for a channel's own
   * Secret. HCC may grant the Secret after the channel event reached the
   * reader, and no further event follows. A channel that names another Secret
   * is not retried: only a change of the channel lifts that refusal, and the
   * change schedules a pass.
   * The delay doubles from one poll interval up to CHANNEL_RESYNC_INTERVAL_MS;
   * a channel event starts it over.
   */
  private scheduleDeniedRetry(): void {
    this.needsRestart = true
    this.deniedRetryDelayMs = Math.min(
      Math.max(2 * this.deniedRetryDelayMs, config.pollIntervalSeconds * 1000),
      CHANNEL_RESYNC_INTERVAL_MS
    )
    this.restartNotBefore = Date.now() + this.deniedRetryDelayMs
  }

  /**
   * The adapter plan of `channels` when the connected adapters already serve it:
   * the same connections as the applied plan, every one of them able to send.
   * Null when the adapters have to be swapped.
   */
  private planServedByAdapters(
    channels: CommunicationChannelCRD[],
    resolved: Map<string, ResolvedCredentials>
  ): AdapterPlan | null {
    if (!this.adapterSwapComplete || !this.appliedAdapterPlan) return null
    try {
      for (const channel of channels) this.validateChannelConfig(channel)
    } catch {
      // Not lost: the swap that follows validates the same set, and `restart`
      // fails with this error there.
      return null
    }
    const plan = planAdapters(channels, resolved)
    if (!adapterPlansEqual(this.appliedAdapterPlan, plan)) return null
    const usable = plan.adapters.every(({ key }) => this.adapters.get(key)?.canDeliver?.() === true)
    return usable ? plan : null
  }

  /**
   * Runs `channels` on the connected adapters, which `planServedByAdapters` found
   * to serve them. Synchronous: no hand-off, job or run sees the new channels with
   * the old routes.
   */
  private applyServedPlan(plan: AdapterPlan, channels: CommunicationChannelCRD[]): void {
    const droppedChats = this.appliedAdapterPlan
      ? telegramChatsToDrop(this.appliedAdapterPlan, plan)
      : new Map<string, string[]>()
    this.channels = channels
    this.clearAdapterRoutes()
    for (const planned of plan.adapters) this.routeToPlannedAdapter(plan, planned)
    this.installPollTargets()
    for (const [key, chatIds] of droppedChats) {
      const adapter = this.adapters.get(key)
      if (adapter instanceof TelegramAdapter) adapter.dropChats(chatIds)
    }
    this.appliedAdapterPlan = plan
    this.logAdapterPlanProblems(plan)
    console.log(
      JSON.stringify({
        level: 'info',
        msg: 'adapter_set_unchanged',
        communicationChannels: channels.length,
        adapters: plan.adapters.length,
      })
    )
  }

  /**
   * Restart the reader with new channel configurations (production mode only).
   *
   * Credentials are prepared before any adapter is touched. A channel whose
   * credentials are denied is left out of the set. The adapters are swapped only
   * when the last swap did not complete, or when the effective set differs from
   * the running one and the connected adapters do not serve it
   * (`planServedByAdapters`). A changed set they do serve is applied without a
   * drain, a connect or a disconnect. When no credentialed channel can be read,
   * the running set is kept unless a running channel left the view or changed
   * its spec. A pass that leaves a channel denied with a 403 is retried by
   * `scheduleDeniedRetry`; a channel that names another Secret waits for a
   * channel event. Any other failure keeps `needsRestart` set so the next cycle
   * retries.
   */
  async restart(): Promise<void> {
    if (config.devMode) return

    console.log('[Main] Restarting with new channel configurations...')

    // Cleared before the view is read, so a CommunicationChannel event that
    // lands during the awaits below schedules one more pass.
    this.needsRestart = false
    try {
      const view = this.watcher!.getChannels()
      const prepared = await this.prepareCredentials(view)
      if (prepared.nothingResolvable && !this.runningChannelLeftOrChanged(view)) {
        throw new NoReadableChannelCredentialsError(prepared.denied)
      }

      const setChanged =
        !this.adapterSwapComplete ||
        channelSetFingerprint(prepared.effective) !== channelSetFingerprint(this.channels)
      const servedPlan = setChanged
        ? this.planServedByAdapters(prepared.effective, prepared.resolved)
        : null
      if (servedPlan) {
        this.applyServedPlan(servedPlan, prepared.effective)
      } else if (setChanged) {
        // Drain active per-conversation FIFO queues before tearing down adapters (BR-26 / V3),
        // bounded so a stuck job cannot block the restart (R1-M4).
        await this.drainConversationQueuesWithTimeout(RESTART_QUEUE_DRAIN_TIMEOUT_MS)

        // The rebuild promise is set after the drain: set before it, queued jobs
        // would wait on it while the drain waits on them. It is set with no await
        // before the teardown starts, and its finally resolves and clears it on
        // success and on a throw, so a waiting job never waits past the rebuild.
        let endAdapterRebuild!: () => void
        this.adapterRebuild = new Promise<void>(resolve => {
          endAdapterRebuild = resolve
        })
        try {
          this.adapterSwapComplete = false
          this.appliedAdapterPlan = null
          await this.shutdownAdapters()

          this.channels = prepared.effective
          if (this.channels.length === 0) {
            console.warn(`[Main] No CommunicationChannels found for hostRef "${config.hostRef}"`)
          } else {
            console.log(`[Main] Loaded ${this.channels.length} CommunicationChannel(s)`)
          }

          this.appliedAdapterPlan = await this.initializeAdapters(prepared.resolved)
          this.adapterSwapComplete = true
        } finally {
          this.adapterRebuild = null
          endAdapterRebuild()
        }
      }

      if (hasRetryableDenial(prepared.denied)) this.scheduleDeniedRetry()
      console.log('[Main] Restart complete')
    } catch (err) {
      if (err instanceof NoReadableChannelCredentialsError) {
        if (err.retryable) this.scheduleDeniedRetry()
      } else this.needsRestart = true
      throw err
    }
  }

  private async startHandoffServer(): Promise<void> {
    if (this.handoffServer || !config.channelReaderHandoffToken) return

    this.handoffServer = createChannelReaderHandoffServer(this, config.channelReaderHandoffToken)
    await new Promise<void>((resolve, reject) => {
      this.handoffServer!.once('error', reject)
      this.handoffServer!.listen(config.channelReaderHandoffPort, '0.0.0.0', () => {
        this.handoffServer!.off('error', reject)
        console.log(
          `[Main] Channel-reader handoff server listening on ${config.channelReaderHandoffPort}`
        )
        resolve()
      })
    })
  }

  private async stopHandoffServer(): Promise<void> {
    const server = this.handoffServer
    if (!server) return
    this.handoffServer = null
    await new Promise<void>(resolve => server.close(() => resolve()))
  }

  /**
   * Start the reader. If no CommunicationChannels match the hostRef filter,
   * warns and continues — the CRD watcher will trigger a restart when
   * channels appear.
   */
  async start(): Promise<void> {
    console.log('[Main] Starting Clerum Channel Reader...')
    console.log(`[Main] Mode: ${config.devMode ? 'DEV' : 'PRODUCTION'}`)
    console.log(`[Main] Host ref: "${config.hostRef}"`)
    console.log(`[Main] Poll interval: ${config.pollIntervalSeconds}s`)

    await this.initialize()

    let view: CommunicationChannelCRD[]
    if (config.devMode) {
      // Dev mode: load from env var (throws if not configured)
      console.log('[Main] Dev mode: reading channel config from CLERUM_CHANNEL env var')
      view = this.loadDevChannels()
    } else {
      // Production mode: watch Kubernetes CRDs
      console.log(`[Main] Production mode: watching K8s namespace "${config.namespace || 'all'}"`)
      view = await this.watcher!.listChannels()

      if (view.length === 0) {
        console.warn(
          `[Main] No CommunicationChannel CRDs found for hostRef "${config.hostRef}" in namespace "${config.namespace || 'all'}". ` +
            `Channel-reader will idle and pick up channels as they appear via the CRD watcher.`
        )
      } else {
        console.log(`[Main] Found ${view.length} CommunicationChannel(s)`)
      }

      // Start watching for changes
      await this.watcher!.startWatch()
    }

    // Initialize adapters (idles if no channels configured yet)
    this.running = true
    this.lastChannelResyncAt = Date.now()

    // A channel whose credentials are denied is left out; a 403 is retried later.
    // When no credentialed channel can be read, or a Secret read fails for
    // another reason, start fails and the process exits.
    const prepared = await this.prepareCredentials(view)
    if (prepared.nothingResolvable) {
      throw new NoReadableChannelCredentialsError(prepared.denied)
    }
    this.channels = prepared.effective
    this.appliedAdapterPlan = await this.initializeAdapters(prepared.resolved)
    if (hasRetryableDenial(prepared.denied)) this.scheduleDeniedRetry()
    await this.startHandoffServer()

    // Polling loop
    while (this.running) {
      // Check if we need to restart due to CRD changes or a due retry (production mode only)
      if (!config.devMode && this.needsRestart && Date.now() >= this.restartNotBefore) {
        try {
          await this.restart()
        } catch (err) {
          logCaughtError('error', 'reader_restart_failed', err)
        }
      }

      // Periodic CommunicationChannel resync (production mode only).
      // Re-lists channels so a missed watch event self-heals within one
      // CHANNEL_RESYNC_INTERVAL_MS window, independent of onChange.
      if (
        !config.devMode &&
        this.watcher &&
        Date.now() - this.lastChannelResyncAt >= CHANNEL_RESYNC_INTERVAL_MS
      ) {
        console.log('[Main] Periodic CommunicationChannel resync...')
        await this.watcher.resyncChannels()
        this.lastChannelResyncAt = Date.now()
      }

      // Run poll cycle if we have channels
      if (this.channels.length > 0) {
        await this.pollCycle()
      }

      await this.sleep(config.pollIntervalSeconds * 1000)
    }
  }

  /**
   * Stop the reader.
   */
  async stop(): Promise<void> {
    console.log('[Main] Stopping...')
    this.running = false
    if (this.watcher) {
      this.watcher.stopWatch()
    }
    await this.stopHandoffServer()
    // Bounded like restart() so a stuck job cannot hold shutdown until SIGKILL (R1-M4).
    await this.drainConversationQueuesWithTimeout(RESTART_QUEUE_DRAIN_TIMEOUT_MS)
    await this.shutdownAdapters()
    console.log('[Main] Stopped')
  }

  private sleep(ms: number): Promise<void> {
    return this.sleepImpl(ms)
  }
}

// Main entry point
async function main(): Promise<void> {
  const reader = new ChannelReader()

  // Handle shutdown signals
  process.on('SIGINT', async () => {
    await reader.stop()
    process.exit(0)
  })

  process.on('SIGTERM', async () => {
    await reader.stop()
    process.exit(0)
  })

  await reader.start()
}

if (require.main === module) {
  main().catch(error => {
    logCaughtError('error', 'fatal', error)
    process.exit(1)
  })
}
