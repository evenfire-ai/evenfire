/**
 * Shared types for the channel reader.
 */
import type {
  SlackChannelContextV1,
  SlackContextRawMessage,
  SlackContextUserAccount,
} from './slackContextRead'
import type {
  SlackMention,
  SlackNameFacts,
  SlackNameRequest,
  SlackUserLookupBudget,
} from './slackNames'
import type {
  TeamsChannelContextV1,
  TeamsConversationReadRequest,
  TeamsConversationReader,
  TeamsQuestionQuote,
} from './teamsContextTypes'

/**
 * Telegram channel configuration.
 */
export interface TelegramConfig {
  channelId: string
  /**
   * Explicit Telegram chat type for this operational channel. Missing legacy
   * values are not inferred from numeric IDs and are skipped by channel-reader.
   */
  chatType?: TelegramProviderChatType
  userIds?: string[]
  /** User id of the member who verified this Telegram conversation for approvals. */
  confirmedByUserId?: string
  confirmedAt?: string
  title?: string
  handle?: string
  /** When true, groups require @mention or reply-to-bot; private chats unchanged. */
  replyOnlyWhenMentioned?: boolean
}

export type TelegramProviderChatType = 'private' | 'group' | 'supergroup' | 'channel'

/**
 * Email channel configuration.
 */
export interface EmailConfig {
  channelId: string
  emails: string[]
}

/**
 * Slack channel configuration.
 */
export interface SlackConfig {
  channelId: string
  /**
   * Stable Slack user IDs allowed for this channel group.
   * Use Slack IDs such as U0123456789, not display names.
   */
  userIds?: string[]
  /**
   * Legacy display-name allowlist kept for non-workflow chat compatibility.
   * Workflow approval decisions require userIds plus workspaceId.
   */
  userNames?: string[]
  /** Stable Slack workspace/team ID, for example T0123456789. */
  workspaceId?: string
  /** Slack conversation type captured at setup, such as channel, private_channel, im, or mpim. */
  conversationType?: string
  /** Slack conversation display name captured at setup. */
  title?: string
  /** User id of the member who verified this Slack conversation for approvals. */
  confirmedByUserId?: string
  confirmedAt?: string
  /** When true, require Slack app mention <@BOT_USER_ID> in the message text. */
  replyOnlyWhenMentioned?: boolean
}

/**
 * Microsoft Teams conversation configuration.
 */
export interface TeamsConfig {
  channelId: string
  tenantId?: string
  serviceUrl?: string
  conversationType?: string
  teamId?: string
  teamsChannelId?: string
  userIds?: string[]
  confirmedByUserId?: string
  confirmedAt?: string
  title?: string
  replyOnlyWhenMentioned?: boolean
  /** Defaults to true. False answers a top-level post at the conversation root; a message in a thread stays in it. */
  replyInThreads?: boolean
}

/**
 * Communication channel configuration (matches CRD spec).
 * Each channel type is an array of groups, where each group
 * has its own channelId and allowed users.
 */
export interface CommunicationChannelSpec {
  hostRef: string
  credentialsSecretRef?: { name: string }
  telegramSettings?: {
    replyOnlyWhenMentioned?: boolean
  }
  telegram?: TelegramConfig[]
  email?: EmailConfig[]
  slackSettings?: {
    /** Stable Slack workspace/team ID used while conversations are being confirmed. */
    workspaceId?: string
    /** Slack App name shown to users during Profile UI setup. */
    botHandle?: string
    replyOnlyWhenMentioned?: boolean
    replyInThreads?: boolean
  }
  slack?: SlackConfig[]
  teamsSettings?: {
    appName?: string
    appId?: string
    tenantId?: string
    replyOnlyWhenMentioned?: boolean
  }
  teams?: TeamsConfig[]
}

/**
 * Represents a CommunicationChannel CRD.
 */
export interface CommunicationChannelCRD {
  name: string
  namespace: string
  spec: CommunicationChannelSpec
}

/** Optional flags for polling / draining messages from an adapter. */
export interface FetchMessagesOptions {
  replyOnlyWhenMentioned?: boolean
  telegramChatType?: TelegramProviderChatType
  allowUnlistedSender?: boolean
  providerTarget?: ProviderTargetIdentity
}

export interface ProviderTargetIdentity {
  hostRef: string
  communicationChannelNamespace: string
  communicationChannelName: string
  providerBotId?: string | null
  providerBotUsername?: string | null
}

/**
 * Why mcp-host refused an unresolved sender: no account is linked to this
 * provider identity, or control-api denied access to this conversation: the
 * person has no grant for it, or the Host or channel does not serve it.
 */
export type UnresolvedNoticeReason = 'no_match' | 'missing_channel_grant'

/**
 * The start of a message, sent with its authorization request so that an operator
 * can see what a refused message was about. mcp-host answers 400 to an `id` that is
 * not 1 to 256 UTF-16 units long, or a `text` of more than 300. `text` can be empty.
 */
export interface ProviderMessageCopy {
  id: string
  text: string
}

export interface ProviderIdentity {
  medium: 'telegram' | 'slack' | 'teams'
  providerUserId: string
  providerWorkspaceId?: string | null
  /**
   * Microsoft Entra object id of a Teams sender (`from.aadObjectId` of the
   * verified activity). Optional on every hop: absent on media without one and
   * on events from a previous reader image. When present it is a GUID.
   */
  providerDirectoryUserId?: string | null
  providerChannelId: string
  providerChannelType?: string | null
  providerEventId: string
  /**
   * Teams `serviceUrl` of the delivery. Optional on every hop. The Host
   * forwards it to control-api on resolve, code-confirm and workflow approval
   * decision calls and keeps it for result delivery: in a workflow trigger's
   * `providerBinding.serviceUrl`, stored by control-api with the approval
   * request, and in a cron job's in-memory `origin.serviceUrl`. The identity
   * the Host keeps on approvals, tasks and pending results leaves it out.
   */
  serviceUrl?: string | null
  providerTarget?: ProviderTargetIdentity
}

export type ProviderAttachmentDownloadRef =
  | {
      provider: 'telegram'
      fileId: string
      kindHint:
        | 'photo'
        | 'document'
        | 'audio'
        | 'video'
        | 'voice'
        | 'animation'
        | 'video_note'
        | 'sticker'
    }
  | {
      provider: 'slack'
      fileId: string
      urlPrivateDownload?: string | null
      urlPrivate?: string | null
      fileAccess?: string | null
      isExternal?: boolean
    }
  | {
      provider: 'teams'
      mode: 'file_download_info'
      downloadUrl: string
      uniqueId?: string | null
    }
  | {
      provider: 'teams'
      mode: 'inline_content'
      contentUrl: string
      serviceUrl: string
    }

export interface ProviderAttachmentDescriptorV1 {
  providerAttachmentId: string
  filename: string | null
  declaredMediaType: string | null
  reportedSizeBytes: number | null
  downloadRef: ProviderAttachmentDownloadRef
}

export interface ChannelAttachmentIngestError {
  filename: string | null
  code: string
  message: string
}

export interface ChannelAttachmentIngestMetadataV1 {
  channelType: 'telegram' | 'slack' | 'teams'
  channelId: string
  sender: string
  sessionThreadId?: string
  messageId: string
  providerIdentity: ProviderIdentity
  providerAttachmentId: string
  filename: string | null
  declaredMediaType: string | null
}

export type ChannelAttachmentReceiptV1 =
  | {
      ok: true
      attachmentId: string
      fileReference: Record<string, unknown>
      expiresAt: string
      width?: number
      height?: number
      visualValid?: boolean
      documentReadOverLimit?: boolean
      deduplicated?: boolean
    }
  | {
      ok: false
      error: {
        code: string
        message: string
        retryable: boolean
      }
    }

/**
 * Normalize channelId for per-conversation FIFO & session key derivation
 * (mirrors mcp-host `normalizeSessionChannelId`). Raw `msg.channelId` remains
 * intact for runtime ownership checks and provider reply delivery.
 */
export function normalizeSessionChannelId(
  channelType: string | undefined,
  channelId: string | undefined
): string {
  const raw = (channelId || '').trim()
  if (!raw) return 'default'
  if (channelType === 'teams') {
    const stripped = raw.replace(/[;?&]messageid=[^;?&]+.*/i, '').trim()
    return stripped || 'default'
  }
  return raw
}

export interface DownloadedChannelAttachment {
  ok: true
  bytes: Buffer
  filename: string | null
  declaredMediaType: string | null
}

export interface FailedChannelAttachmentDownload {
  ok: false
  code: string
  message: string
  retryable?: boolean
}

export type ChannelAttachmentDownloadResult =
  | DownloadedChannelAttachment
  | FailedChannelAttachmentDownload

export interface DownloadAttachmentOptions {
  maxBytes?: number
}

/**
 * Represents a message from any channel.
 */
export interface Message {
  channelType: 'telegram' | 'email' | 'slack' | 'teams'
  channelId: string
  sender: string
  content: string
  timestamp: Date
  messageId: string
  /** Canonical session thread id sent to mcp-host (distinct from delivery reply target). */
  threadId?: string
  /**
   * Explicit provider delivery reply target (e.g. Slack `responseThreadTs`,
   * Teams `providerReplyToMessageId`). `null` explicitly means top-level reply;
   * `undefined` falls back to legacy `threadId`/`messageId` behavior. For Slack,
   * `RPCClient` sends it to mcp-host as `replyThreadId` (`undefined` as `null`).
   */
  replyToMessageId?: string | null
  /**
   * Teams only: the message this one acts on, which is the pressed card for a
   * press and the message itself for typed text. Compared with `threadId` to tell
   * a message inside a thread from a top-level one. Absent means `messageId`.
   * channel-reader-local, never sent to mcp-host.
   */
  sourceMessageId?: string
  /** Slack handoff origin (`event_callback` vs `block_actions`). */
  slackEventKind?: 'event_callback' | 'block_actions'
  attachments?: ProviderAttachmentDescriptorV1[]
  channelAttachmentIds?: string[]
  attachmentIngestErrors?: ChannelAttachmentIngestError[]
  providerIdentity?: ProviderIdentity
  rawData?: Record<string, unknown>
  /**
   * Whether the message addresses the bot of the receiving CommunicationChannel.
   * Slack and Teams: as reported by the approval reader's hand-off; absent when
   * a Teams hand-off has no boolean for it. Telegram groups and
   * supergroups: set by `buildTelegramOperationalMessage` for approval commands.
   * Kept off providerIdentity, which is forwarded verbatim to mcp-host.
   */
  mentionedTargetBot?: boolean
  /**
   * Slack hand-offs only: the hand-off's `threadTs` as Slack sent it, before
   * `threadId` is derived; null when it had none. Decides the read kind of a
   * Slack context read. channel-reader-local, never sent to mcp-host.
   */
  slackInboundThreadTs?: string | null
  /**
   * Slack hand-offs only: the hand-off message ts (`providerMessageTs`); for an
   * edit, the original message's ts, while `messageId` is the edit identity.
   * channel-reader-local, never sent to mcp-host.
   */
  slackMessageTs?: string
  /**
   * Teams channel hand-offs only: the Microsoft 365 group id of the team, for a
   * read of the channel. channel-reader-local, never sent to mcp-host.
   */
  teamsTeamGroupId?: string
  /**
   * Teams hand-offs only: the messages this one quotes. channel-reader-local;
   * mcp-host gets those that are shown in `teamsContext`.
   */
  teamsQuotes?: TeamsQuestionQuote[]
  /** The Slack context read's body, sent to mcp-host as `channelContext`. */
  channelContext?: SlackChannelContextV1
  /** The Teams context read's body, sent to mcp-host as `channelContext` too. */
  teamsContext?: TeamsChannelContextV1
  /**
   * The sender's label, sent to mcp-host beside `sender`, which stays as the
   * platform sent it. On Teams only beside `teamsContext`.
   */
  senderName?: string
  /**
   * Slack only: when it differs from `content`, that text with its mentions
   * replaced by names; and what each mention shown by name is, when there is
   * one. Sent to mcp-host beside `content`, which stays as Slack sent it.
   */
  readableContent?: string
  mentions?: SlackMention[]
  /**
   * Telegram only: the forum topic the message was sent in, which is its
   * `message_thread_id` when `is_topic_message` is true. Absent for every
   * other message, including replies that carry a reply-chain
   * `message_thread_id`. `threadId` keeps the raw `message_thread_id`, which
   * mcp-host keys its session on. Set by `buildTelegramOperationalMessage`;
   * channel-reader-local, never sent to mcp-host.
   */
  telegramForumTopicId?: string
  /**
   * Telegram only: the `message_id` of the message this one replies to
   * (`reply_to_message`; in a forum topic, a message that replies to nothing
   * carries the topic's root). A typed approval command sent as a reply to a
   * prompt uses it to decide that prompt. Set by
   * `buildTelegramOperationalMessage`; channel-reader-local, never sent to
   * mcp-host.
   */
  telegramReplyToMessageId?: string
  /**
   * Telegram only: true when this message replies to a message the receiving
   * bot sent (`reply_to_message.from` is the bot: its id, or its username when
   * the id is not known), other than the root of the message's forum topic.
   * A typed approval command sent as such a reply decides only the entry whose
   * prompt it replies to. Set by `buildTelegramOperationalMessage`;
   * channel-reader-local, never sent to mcp-host.
   */
  telegramReplyToOwnBot?: true
}

export interface TelegramInlineKeyboardButton {
  text: string
  callbackData: string
}

export type SlackTextObject =
  | {
      type: 'plain_text'
      text: string
      emoji?: boolean
    }
  | {
      type: 'mrkdwn'
      text: string
      verbatim?: boolean
    }

export interface SlackButtonElement {
  type: 'button'
  action_id: string
  text: {
    type: 'plain_text'
    text: string
    emoji?: boolean
  }
  value: string
  style?: 'primary' | 'danger'
}

export type SlackBlock =
  | {
      type: 'section'
      text: SlackTextObject
      block_id?: string
    }
  | {
      type: 'actions'
      block_id?: string
      elements: SlackButtonElement[]
    }

export interface Attachment {
  id: string
  kind: 'image' | 'file'
  mimeType: string
  encoding: 'base64'
  dataBase64: string
  filename?: string
  caption?: string
  width?: number
  height?: number
  sourceTool?: string
  lane?: 'workflow_result' | 'internal_generated_artifact' | 'tool_image'
  artifactFormat?: string
  artifactName?: string
  sizeBytes?: number
  redactionState?: 'applied' | 'scanned' | 'skipped:binary'
  producer?: string
}

export interface SendMessageOptions {
  parseMode?: 'telegram-html'
  telegramInlineKeyboard?: TelegramInlineKeyboardButton[][]
  slackBlocks?: SlackBlock[]
  /**
   * Slack only: the Markdown to show, exactly as it is sent (its mentions made
   * inert, within the block limit, see `planSlackReply`). It goes out as one `markdown`
   * block, and `content` is then the plain text Slack shows where it renders no
   * blocks, such as a notification. Never used together with `slackBlocks`.
   */
  slackMarkdown?: string
  /**
   * The id of the work that must not treat a send that did not happen as
   * delivered: a run's task id, a workflow notification delivery id, or a cron
   * result id. With it the Slack and Telegram adapters throw where they would
   * otherwise return quietly: a disconnected client, an unresolved Slack
   * channel, or a Slack post that returns no message timestamp. Telegram and
   * Slack still return without sending and without throwing when there is
   * nothing to send (empty text and no attachment; Telegram also when it
   * filters out every attachment). A failed document upload is still logged and
   * not thrown; a failed Telegram image send throws, as on `dev`; Teams does not
   * read it (its sends throw on every failure). The email adapter does not read
   * it: an email send with no transporter or no known recipient returns without
   * sending, as on `dev`. It is also stamped on Slack API error logs as
   * `taskId`, so for a delivery or a cron result that field carries that id.
   */
  runId?: string
  teamsActions?: Array<{
    title: string
    value: string
    style?: 'positive' | 'destructive'
  }>
  /**
   * Teams only. The content goes out as an Adaptive Card whose body is one
   * `RichTextBlock`/`TextRun`, which Teams shows as literal text: Markdown and
   * HTML do not render, so no link label can hide its destination. Set only
   * for Plugin Workload SDK notices, whose text a plugin author controls.
   * Other actionless Teams sends (model answers, cron results) omit it and
   * keep `Activity.text` Markdown; cards with `teamsActions` are already
   * TextRun cards and need no flag.
   */
  teamsPlainText?: true
}

/** What `ChannelAdapter.setRunStatus` shows: the start, the text of a step, or nothing. */
export type RunStatus = { kind: 'thinking' } | { kind: 'step'; text: string } | { kind: 'clear' }

/**
 * Channel adapter interface.
 */
export interface ChannelAdapter {
  readonly channelType: 'telegram' | 'email' | 'slack' | 'teams'

  connect(credentials?: AdapterCredentials): Promise<void>
  disconnect(): Promise<void>

  fetchMessages(
    channelId: string,
    allowedSenders: Set<string>,
    options?: FetchMessagesOptions
  ): Promise<Message[]>

  /**
   * Send a reply message to the channel.
   * @param channelId The channel to send to
   * @param content The message content
   * @param replyToMessageId Optional message ID to reply to
   */
  sendMessage(
    channelId: string,
    content: string,
    replyToMessageId?: string,
    attachments?: Attachment[],
    options?: SendMessageOptions
  ): Promise<string | undefined>

  editMessage(
    channelId: string,
    messageId: string,
    content: string,
    options?: SendMessageOptions
  ): Promise<void>

  /**
   * Slack and Teams: post a message visible solely to `userId`. Rejects when it was not posted.
   * `threadTs` is the ts of the Slack thread's root, or null for the channel itself. Teams gets
   * null: its `channelId` already names the thread.
   */
  sendEphemeral?(
    channelId: string,
    userId: string,
    content: string,
    threadTs: string | null
  ): Promise<void>

  /**
   * Slack only: set the status Slack shows in a thread while a run works.
   * Tried once; rejects when Slack refused it or did not answer in time.
   */
  setRunStatus?(channelId: string, threadTs: string, status: RunStatus): Promise<void>

  /**
   * Slack only: the workspace (`team_id`) the bot token's `auth.test` returned
   * at connect, or null when the adapter is not connected or `auth.test`
   * failed. A Slack workflow approval claim polls this workspace.
   */
  connectedTeamId?(): string | null

  /**
   * Download raw bytes for a single inbound provider attachment descriptor
   * using snapshotted credentials safe across CRD adapter restarts.
   */
  downloadAttachment?(
    descriptor: ProviderAttachmentDescriptorV1,
    options?: DownloadAttachmentOptions
  ): Promise<ChannelAttachmentDownloadResult>

  /**
   * Slack only: page `conversations.replies` of one thread to its end, at most
   * `SLACK_CONTEXT_THREAD_MAX_PAGES` pages, for a context read, handing every
   * page to `onPage`. Rejects when a page fails or the thread is longer
   * (`thread_too_long`).
   */
  readThread?(
    channelId: string,
    threadTs: string,
    onPage: (messages: readonly SlackContextRawMessage[]) => void
  ): Promise<void>

  /**
   * Slack only: page `conversations.history` until at least `maxMessages + 1`
   * messages are held or no cursor is left, at most
   * `SLACK_CONTEXT_HISTORY_MAX_PAGES` pages, for a context read. Rejects when a
   * page fails or the read still needs messages after the last page.
   */
  readHistory?(channelId: string, maxMessages: number): Promise<SlackContextRawMessage[]>

  /**
   * Slack only: `users.info` for the senders a context read left
   * unclassified. Cached answers are given for every id; at most
   * `budget.remaining` other ids, the first in the order given, are asked, and
   * an id past that has no key (C-UI1). Each call takes one from the budget, and
   * a failed or unanswered one sets `budget.stopped`. An answer is
   * `null` when Slack does not show the user. An id whose call Slack did not
   * answer (a rate limit, a timeout or network error, an HTTP 5xx), or that was
   * not asked after a failed call, has no key either. Rejects when a lookup
   * fails in any other way.
   */
  readUserAccounts?(
    userIds: readonly string[],
    budget: SlackUserLookupBudget
  ): Promise<Map<string, SlackContextUserAccount | null>>

  /**
   * Slack only: the names of people and channels, for one delivery, what each
   * account is, and the adapter's own user id. Never rejects and returns within
   * its deadline; an id without an answer has no key.
   */
  lookUpNames?(request: SlackNameRequest, budget: SlackUserLookupBudget): Promise<SlackNameFacts>

  /**
   * Teams only: starts one read of a conversation, with its time limit and its
   * place in the turn of that conversation.
   */
  beginConversationRead?(request: TeamsConversationReadRequest): TeamsConversationReader

  /** Teams only: the adapter's own app id in lower case, or null without credentials. */
  ownAppId?(): string | null

  /**
   * Whether the adapter can send: a synchronous read of its own connection
   * state, with no network call. Read by the Slack and Teams message
   * hand-offs before they enqueue, and by `restart` for every medium before it
   * keeps the connected adapters; an adapter without it counts as unable to
   * deliver.
   */
  canDeliver?(): boolean
}

export interface AdapterCredentials {
  telegramBotToken?: string
  slackBotToken?: string
  teamsAppId?: string
  teamsAppPassword?: string
  teamsTenantId?: string
  teamsServiceUrlsByConversationId?: Map<string, string>
  emailUsername?: string
  emailPassword?: string
  providerTarget?: ProviderTargetIdentity
  providerTargets?: ProviderTargetIdentity[]
}

export interface ProgressStep {
  toolCallId: string
  toolName: string
  displayName: string
  intentSummary: string
  iteration: number
  stepIndex: number
  totalSteps: number
  state: 'running' | 'completed' | 'error'
  durationMs?: number
  errorSummary?: string
}
