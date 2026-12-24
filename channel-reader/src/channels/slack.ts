/**
 * Slack channel adapter using @slack/web-api.
 */
import { WebClient } from '@slack/web-api'
import { config } from '../config'
import { caughtErrorSummary, logCaughtError } from '../safeLog'
import {
  SLACK_CONTEXT_HISTORY_MAX_PAGES,
  SLACK_CONTEXT_HISTORY_PAGE_LIMIT,
  SLACK_CONTEXT_REPLIES_PAGE_LIMIT,
  SLACK_CONTEXT_THREAD_MAX_PAGES,
  type SlackContextRawMessage,
  SlackContextReadError,
  type SlackContextUserAccount,
  slackContextReadFailureReason,
} from '../slackContextRead'
import {
  type SlackChannelNameFact,
  type SlackNameFacts,
  type SlackNameRequest,
  type SlackUserKind,
  type SlackUserLookupBudget,
  normalizeSlackName,
  slackPersonName,
  slackUserKind,
} from '../slackNames'
import {
  AdapterCredentials,
  Attachment,
  ChannelAdapter,
  ChannelAttachmentDownloadResult,
  DownloadAttachmentOptions,
  FetchMessagesOptions,
  Message,
  ProviderAttachmentDescriptorV1,
  RunStatus,
  SendMessageOptions,
} from '../types'
import { readBoundedResponseBytes } from './downloadStream'
import { slackErrorCode } from './slackDelivery'

const SLACK_CONVERSATION_LIST_MAX_PAGES = 50
const SLACK_CHANNEL_NAME_CACHE_MAX = 1000
const SLACK_USER_CACHE_MAX = 5000
const SLACK_DOWNLOAD_TIMEOUT_MS = 30_000
const SLACK_MAX_REDIRECTS = 3
const SLACK_FILE_INFO_TIMEOUT_MS = 15_000
/**
 * Options every Slack client of this adapter is built with. A request error
 * (`slack_webapi_request_error`) then carries no `original`, the HTTP client's
 * error object with the full request config.
 */
export const SLACK_WEB_CLIENT_OPTIONS = { attachOriginalToWebAPIRequestError: false } as const
/**
 * Options of the client that runs `files.info` during an attachment download.
 * The shared client keeps the SDK's timeout, retry and rate-limit defaults (no
 * timeout, ten retries, waits out HTTP 429), which can hold a transfer slot for
 * minutes; this one gives up after 15 s, never retries and rejects a
 * rate-limited call at once (R2-L1).
 */
export const SLACK_FILE_INFO_CLIENT_OPTIONS = {
  ...SLACK_WEB_CLIENT_OPTIONS,
  timeout: SLACK_FILE_INFO_TIMEOUT_MS,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
}

/** Most calls of one method (`users.info`, `conversations.info`) one delivery keeps in flight. */
export const SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY = 8
/** Most `conversations.info` calls one delivery makes for channel names. */
const SLACK_CHANNEL_LOOKUP_MAX_PER_DELIVERY = 10
/** The longest one delivery waits for names. */
const SLACK_NAME_LOOKUP_DEADLINE_MS = 3_000
/**
 * Options of the client that asks for names. A message can go on without them,
 * so a call is tried once, gives up after 3 s and is not held by a rate limit.
 */
const SLACK_NAME_CLIENT_OPTIONS = {
  ...SLACK_WEB_CLIENT_OPTIONS,
  timeout: SLACK_NAME_LOOKUP_DEADLINE_MS,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
}
/** Most names kept per connection, people and channels together. */
const SLACK_NAME_CACHE_MAX = 5000
/** How long a name is kept: the longest time a renamed person or channel shows the old one. */
const SLACK_NAME_TTL_MS = 24 * 60 * 60_000
/** How long an answer without a name is kept. */
const SLACK_NO_NAME_TTL_MS = 10 * 60_000
/**
 * How long a `users.info` answer of a context read is kept: the longest time a
 * demoted or deactivated member stays included, or a promoted guest stays
 * excluded. Same lifetime as control-api's bot identity cache.
 */
export const SLACK_CONTEXT_USER_ACCOUNT_TTL_MS = 10 * 60_000
/** `users.info` errors that are Slack's answer about the user, not a failed call. */
const SLACK_USER_NOT_SHOWN_ERRORS = new Set(['user_not_found', 'user_not_visible'])

/**
 * Whether a failed `users.info` call of a context read got no answer from
 * Slack (owner decision D-R2-1): a rate limit (`slack_webapi_rate_limited_error`,
 * `ratelimited`, `rate_limited`, the codes a page read also reports as
 * `rate_limited`), a request timeout or network error
 * (`slack_webapi_request_error`), or an HTTP 5xx (`slack_webapi_http_error`
 * with a `statusCode` from 500 to 599). Such a sender is not checked on this
 * read. Every other failure (a missing scope, an auth error, a 429 without a
 * valid `Retry-After`, any other status or Slack error code, a
 * SlackContextReadError) fails the read.
 */
function isUsersInfoUnanswered(error: unknown): boolean {
  if (error instanceof SlackContextReadError) return false
  if (slackContextReadFailureReason(error) === 'rate_limited') return true
  const code = slackErrorCode(error)
  if (code === 'slack_webapi_request_error') return true
  if (code !== 'slack_webapi_http_error') return false
  const statusCode = (error as { statusCode?: unknown }).statusCode
  return (
    typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 500 &&
    statusCode <= 599
  )
}

/** One `users.info` call of a context read: Slack's answer, or the error of a call it did not answer. */
type ContextUserLookup =
  | { answered: true; account: SlackContextUserAccount | null }
  | { answered: false; error: unknown }

const SLACK_STATUS_TIMEOUT_MS = 5_000
/**
 * Options of the client that sets the status of a thread. A status is only
 * worth showing now, and the text that ends a run can wait for the call in
 * flight, so the call is tried once and gives up after 5 s.
 */
const SLACK_STATUS_CLIENT_OPTIONS = {
  ...SLACK_WEB_CLIENT_OPTIONS,
  timeout: SLACK_STATUS_TIMEOUT_MS,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
}
const SLACK_THINKING_STATUS = 'is thinking…'
const SLACK_THINKING_PHRASES = ['Thinking…', 'Working on it…', 'Still working on it…']

/**
 * The fields of `assistant.threads.setStatus` for a status. Slack shows only
 * `loading_messages`, and a generic text without them, so a step sends its text
 * in both. An empty `status` clears it.
 */
function statusFields(status: RunStatus): { status: string; loading_messages?: string[] } {
  switch (status.kind) {
    case 'thinking':
      return { status: SLACK_THINKING_STATUS, loading_messages: SLACK_THINKING_PHRASES }
    case 'step':
      return { status: status.text, loading_messages: [status.text] }
    case 'clear':
      return { status: '' }
  }
}

function markdownBlocks(markdown: string): Array<{ type: 'markdown'; text: string }> {
  return [{ type: 'markdown', text: markdown }]
}

export function isAllowedSlackDownloadHost(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const hostname = url.hostname.toLowerCase()
  return hostname === 'slack.com' || hostname.endsWith('.slack.com')
}

function isSlackSignInPath(url: URL): boolean {
  const path = url.pathname.toLowerCase()
  return (
    path === '/signin' ||
    path.startsWith('/signin/') ||
    path === '/workspace-signin' ||
    path.startsWith('/workspace-signin/') ||
    path.startsWith('/ssb/redirect')
  )
}

function isSlackMissingScopeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as { message?: unknown; data?: { error?: unknown } }
  if (record.data?.error === 'missing_scope') return true
  if (typeof record.message === 'string' && /missing_scope/i.test(record.message)) return true
  return false
}

// Only the Slack error code and the SDK error code, never the raw error object: a
// file id or filename carried in an error's data is not written either.
function describeSlackLookupError(err: unknown): string {
  if (!err || typeof err !== 'object') return 'slack error: none, code: none'
  const record = err as { code?: unknown; data?: { error?: unknown } | null }
  const slackError = typeof record.data?.error === 'string' ? record.data.error : 'none'
  const code = typeof record.code === 'string' ? record.code : 'none'
  return `slack error: ${slackError}, code: ${code}`
}

// Only the error name and the network error code, never the raw error object: a
// message or cause can name the private file URL.
function describeSlackDownloadError(err: unknown): string {
  if (!(err instanceof Error)) return 'error: none, code: none'
  const cause = (err as { cause?: { code?: unknown } }).cause
  const causeCode = typeof cause?.code === 'string' ? cause.code : null
  const errCode = (err as { code?: unknown }).code
  const ownCode = typeof errCode === 'string' ? errCode : null
  return `error: ${err.name}, code: ${causeCode ?? ownCode ?? 'none'}`
}

function looksLikeSlackLoginHtml(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 4096).toString('utf8').toLowerCase()
  return (
    head.includes('sign in to your workspace') ||
    head.includes('slack_signin') ||
    head.includes('slack.com/signin') ||
    (head.includes('/signin') && head.includes('slack'))
  )
}

const WORKFLOW_DOCUMENT_MIME_BY_EXT = new Map([
  ['json', 'application/json'],
  ['txt', 'text/plain'],
  ['md', 'text/markdown'],
  ['csv', 'text/csv'],
  ['pdf', 'application/pdf'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
])
const INTERNAL_GENERATED_ARTIFACT_DOCUMENTS = [
  ['clerum__generate_markdown', 'md', 'text/markdown'],
  ['clerum__generate_pdf', 'pdf', 'application/pdf'],
  [
    'clerum__generate_docx',
    'docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  [
    'clerum__generate_xlsx',
    'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ],
  [
    'clerum__generate_pptx',
    'pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
  ['clerum__generate_chart', 'png', 'image/png'],
] as const
const INTERNAL_GENERATED_ARTIFACT_MIME_BY_EXT = new Map<string, string>(
  INTERNAL_GENERATED_ARTIFACT_DOCUMENTS.map(([, format, mimeType]) => [format, mimeType])
)
const INTERNAL_GENERATED_ARTIFACT_FORMAT_BY_TOOL = new Map<string, string>(
  INTERNAL_GENERATED_ARTIFACT_DOCUMENTS.map(([tool, format]) => [tool, format])
)
const INTERNAL_GENERATED_ARTIFACT_PRODUCER = 'mcp-host-internal-tool'

function approxDecodedBytes(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((len * 3) / 4) - padding
}

function attachmentExtension(filename: string | undefined): string {
  if (!filename) return ''
  const idx = filename.lastIndexOf('.')
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : ''
}

function safeDocumentFilename(filename: string | undefined, fallback: string): string {
  const raw = (filename || fallback).replace(/\\/g, '/').split('/').pop() || fallback
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160)
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

function isAllowedWorkflowDocument(attachment: Attachment): boolean {
  if (attachment.kind !== 'file') return false
  if (attachment.sourceTool !== 'workflow_result') return false
  const expected = WORKFLOW_DOCUMENT_MIME_BY_EXT.get(attachmentExtension(attachment.filename))
  if (!expected) return false
  return attachment.mimeType.split(';', 1)[0]?.toLowerCase() === expected
}

function isAllowedInternalGeneratedDocument(attachment: Attachment): boolean {
  if (attachment.kind !== 'file') return false
  if (attachment.lane !== 'internal_generated_artifact') return false
  if (attachment.producer !== INTERNAL_GENERATED_ARTIFACT_PRODUCER) return false
  const expectedFormat = attachment.sourceTool
    ? INTERNAL_GENERATED_ARTIFACT_FORMAT_BY_TOOL.get(attachment.sourceTool)
    : undefined
  if (!expectedFormat) return false
  if (attachment.artifactFormat !== expectedFormat) return false
  if (attachmentExtension(attachment.filename) !== expectedFormat) return false
  const expectedMime = INTERNAL_GENERATED_ARTIFACT_MIME_BY_EXT.get(expectedFormat)
  if (!expectedMime) return false
  return attachment.mimeType.split(';', 1)[0]?.toLowerCase() === expectedMime
}

function slackDocumentAttachments(attachments?: Attachment[]): Attachment[] {
  return (attachments || [])
    .filter(
      attachment =>
        isAllowedWorkflowDocument(attachment) ||
        (config.enableResponseAttachments && isAllowedInternalGeneratedDocument(attachment))
    )
    .slice(0, config.attachmentMaxCount)
}

function unsupportedAttachmentNote(count: number): string {
  const label = count === 1 ? 'attachment was' : 'attachments were'
  return `${count} ${label} generated but could not be delivered to Slack.`
}

type SlackConversationMetadata = {
  providerChannelType?: string | null
  providerChannelTitle?: string | null
}

function recordBoolean(record: Record<string, unknown>, key: string): boolean {
  return record[key] === true
}

function slackConversationType(channel: Record<string, unknown>): string | null {
  if (recordBoolean(channel, 'is_im')) return 'im'
  if (recordBoolean(channel, 'is_mpim')) return 'mpim'
  if (recordBoolean(channel, 'is_private') || recordBoolean(channel, 'is_group')) {
    return 'private_channel'
  }
  if (recordBoolean(channel, 'is_channel')) return 'channel'
  return null
}

/**
 * The messages of one context read page. A page with `ok: true` and no
 * `messages` array, or a message without a string `ts`, refuses the read as
 * `slack_unavailable` (R71); a message without `text` is kept as Slack sent it.
 */
function slackContextPageMessages(response: { messages?: unknown }): SlackContextRawMessage[] {
  if (!Array.isArray(response.messages)) {
    throw new SlackContextReadError('slack_unavailable', 'slack_page_without_messages')
  }
  return response.messages.map(message => {
    if (
      !message ||
      typeof message !== 'object' ||
      typeof (message as { ts?: unknown }).ts !== 'string'
    ) {
      throw new SlackContextReadError('slack_unavailable', 'slack_message_without_ts')
    }
    return message as SlackContextRawMessage
  })
}

/**
 * One account flag of a `users.info` `user` object: `false` when Slack left
 * it out, its value when it is a boolean. Any other value (`null`, a string, a
 * number, an object) refuses the read, so a malformed answer never reads as
 * "not a guest" or "not a bot".
 */
function slackContextUserFlag(record: Record<string, unknown>, key: string): boolean {
  const value = record[key]
  if (value === undefined) return false
  if (typeof value === 'boolean') return value
  throw new SlackContextReadError(
    'slack_unavailable',
    `users.info answer has a non-boolean ${key}`,
    'users_info_shape_invalid'
  )
}

/**
 * The account flags of a `users.info` `user` object. An answer whose `user` is
 * not a non-array object, or that has a present flag that is not a boolean,
 * refuses the read, as a page without `messages` does; nothing of it is kept.
 */
function slackContextUserAccount(user: unknown): SlackContextUserAccount {
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    throw new SlackContextReadError(
      'slack_unavailable',
      'users.info answer has no user object',
      'users_info_shape_invalid'
    )
  }
  const record = user as Record<string, unknown>
  const isBot = slackContextUserFlag(record, 'is_bot')
  const isRestricted = slackContextUserFlag(record, 'is_restricted')
  const isUltraRestricted = slackContextUserFlag(record, 'is_ultra_restricted')
  const isDeleted = slackContextUserFlag(record, 'deleted')
  return {
    teamId: typeof record.team_id === 'string' && record.team_id ? record.team_id : null,
    isBot,
    isGuest: isRestricted || isUltraRestricted,
    isDeleted,
  }
}

/** What a `users.info` answer says about an account; null is what it does not say. */
interface SlackUserFact {
  name: string | null
  kind: SlackUserKind | null
}

/**
 * One `users.info` call for a name: the account's name and kind, both null when
 * Slack does not show the account. Every other failure is thrown.
 */
async function askPersonName(client: WebClient, userId: string): Promise<SlackUserFact> {
  let user: unknown
  try {
    user = (await client.users.info({ user: userId })).user
  } catch (error) {
    if (SLACK_USER_NOT_SHOWN_ERRORS.has(slackErrorCode(error))) return { name: null, kind: null }
    throw error
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    throw Object.assign(new Error('users.info answer has no user object'), {
      code: 'users_info_shape_invalid',
    })
  }
  return { name: slackPersonName(user), kind: slackUserKind(user) }
}

/**
 * One `conversations.info` call for a name. A channel counts as public only when
 * Slack says so: `is_private` is `false`, and `is_group`, `is_im` and `is_mpim`
 * are absent or `false`. A channel Slack does not find is a private one without
 * a name. Every other failure is thrown.
 */
async function askChannelName(client: WebClient, channelId: string): Promise<SlackChannelNameFact> {
  let channel: unknown
  try {
    channel = (await client.conversations.info({ channel: channelId })).channel
  } catch (error) {
    if (slackErrorCode(error) === 'channel_not_found') {
      return { name: null, isPrivate: true, isGroupDirect: false }
    }
    throw error
  }
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
    throw Object.assign(new Error('conversations.info answer has no channel object'), {
      code: 'conversations_info_shape_invalid',
    })
  }
  const record = channel as Record<string, unknown>
  const isPublic =
    record.is_private === false &&
    ['is_group', 'is_im', 'is_mpim'].every(
      flag => record[flag] === undefined || record[flag] === false
    )
  return {
    name: typeof record.name === 'string' ? normalizeSlackName(record.name) : null,
    isPrivate: !isPublic,
    isGroupDirect: record.is_mpim === true,
  }
}

function slackConversationName(channel: Record<string, unknown>): string | null {
  const name = typeof channel.name === 'string' ? channel.name.trim() : ''
  return name || null
}

export class SlackAdapter implements ChannelAdapter {
  readonly channelType = 'slack' as const

  private client: WebClient | null = null
  /** Bounded client for `files.info` only (R2-L1); set and cleared with `client`. */
  private fileInfoClient: WebClient | null = null
  /** Bounded client for `assistant.threads.setStatus` only; set and cleared with `client`. */
  private statusClient: WebClient | null = null
  /**
   * Bounded client for the context reads (`conversations.history`,
   * `conversations.replies` and their `users.info` lookups) only; set and
   * cleared with `client`. Built with
   * SLACK_FILE_INFO_CLIENT_OPTIONS, so a rate-limited page is rejected at once
   * and a stalled one gives up, instead of holding the conversation queue.
   */
  private readClient: WebClient | null = null
  /** Bounded client for names (lookUpNames) only; set and cleared with `client`. */
  private nameClient: WebClient | null = null
  private botToken: string | null = null
  private teamId: string | null = null
  /** The user id this connection posts as, from its `auth.test`; null when not known. */
  private selfUserId: string | null = null
  private userCache: Map<string, string> = new Map()
  /** `users.info` answers of context reads, `null` = not shown; per connection (X-M12). */
  private contextUserAccounts: Map<
    string,
    { account: SlackContextUserAccount | null; expiresAt: number }
  > = new Map()
  /**
   * Names of people and channels by id, `null` = Slack gave none; per connection.
   * `isPrivate` and `isGroupDirect` have a meaning for channels only, and `kind` for accounts only:
   * `null` = Slack did not say it.
   */
  private names: Map<
    string,
    SlackChannelNameFact & { kind: SlackUserKind | null; expiresAt: number }
  > = new Map()
  /**
   * No `users.info` call for a name starts before this time (ms, 0 = no pause):
   * Slack refused a `users.info` call, for a name or for an account check of a
   * context read, and said how long to wait. Slack counts both against one limit,
   * and a sender whose check gets no answer is left out of the read, so names
   * wait and checks do not.
   */
  private userNamesPausedUntil = 0
  private channelIdByNameCache: Map<string, string> = new Map()

  private resetConnectionState(): void {
    this.client = null
    this.fileInfoClient = null
    this.statusClient = null
    this.readClient = null
    this.nameClient = null
    this.botToken = null
    this.teamId = null
    this.selfUserId = null
    this.userCache.clear()
    this.contextUserAccounts.clear()
    this.clearNames()
    this.channelIdByNameCache.clear()
  }

  private cacheContextUserAccount(userId: string, account: SlackContextUserAccount | null): void {
    if (this.contextUserAccounts.has(userId)) {
      this.contextUserAccounts.delete(userId)
    } else if (this.contextUserAccounts.size >= SLACK_USER_CACHE_MAX) {
      const firstKey = this.contextUserAccounts.keys().next().value
      if (firstKey) this.contextUserAccounts.delete(firstKey)
    }
    this.contextUserAccounts.set(userId, {
      account,
      expiresAt: Date.now() + SLACK_CONTEXT_USER_ACCOUNT_TTL_MS,
    })
  }

  private clearNames(): void {
    this.names.clear()
    this.userNamesPausedUntil = 0
  }

  /**
   * After a `users.info` call Slack refused for its rate limit, stop asking for
   * names for the time Slack gave. The longest wait stands: calls in flight can
   * be refused with different ones. The caller checks that the client of the
   * call is still the current one.
   */
  private pauseUserNames(error: unknown): void {
    if (slackContextReadFailureReason(error) !== 'rate_limited') return
    const { retryAfter } = error as { retryAfter?: unknown }
    if (typeof retryAfter !== 'number' || !Number.isFinite(retryAfter) || retryAfter <= 0) return
    this.userNamesPausedUntil = Math.max(this.userNamesPausedUntil, Date.now() + retryAfter * 1000)
  }

  private keptName(id: string): (SlackChannelNameFact & { kind: SlackUserKind | null }) | null {
    const kept = this.names.get(id)
    return kept && kept.expiresAt > Date.now() ? kept : null
  }

  /**
   * Keep the name of a person or channel, and the kind of an account (`null` for
   * a channel); the oldest entry leaves a full cache.
   */
  private keepName(id: string, fact: SlackChannelNameFact, kind: SlackUserKind | null): void {
    if (this.names.has(id)) {
      this.names.delete(id)
    } else if (this.names.size >= SLACK_NAME_CACHE_MAX) {
      const firstKey = this.names.keys().next().value
      if (firstKey) this.names.delete(firstKey)
    }
    const ttl = fact.name === null ? SLACK_NO_NAME_TTL_MS : SLACK_NAME_TTL_MS
    this.names.set(id, { ...fact, kind, expiresAt: Date.now() + ttl })
  }

  private cacheChannelName(name: string | undefined, id: string | undefined): void {
    const normalized = name?.trim().replace(/^#/, '')
    if (!normalized || !id) return
    if (this.channelIdByNameCache.has(normalized)) {
      this.channelIdByNameCache.delete(normalized)
    } else if (this.channelIdByNameCache.size >= SLACK_CHANNEL_NAME_CACHE_MAX) {
      const firstKey = this.channelIdByNameCache.keys().next().value
      if (firstKey) this.channelIdByNameCache.delete(firstKey)
    }
    this.channelIdByNameCache.set(normalized, id)
  }

  private cacheUsername(userId: string, username: string): void {
    if (!userId || !username) return
    if (this.userCache.has(userId)) {
      this.userCache.delete(userId)
    } else if (this.userCache.size >= SLACK_USER_CACHE_MAX) {
      const firstKey = this.userCache.keys().next().value
      if (firstKey) this.userCache.delete(firstKey)
    }
    this.userCache.set(userId, username)
  }

  async connect(credentials?: AdapterCredentials): Promise<void> {
    this.resetConnectionState()
    const token = credentials?.slackBotToken?.trim()
    if (!token) {
      console.warn('[Slack] Bot token not configured, skipping')
      return
    }

    this.client = new WebClient(token, SLACK_WEB_CLIENT_OPTIONS)
    this.fileInfoClient = new WebClient(token, SLACK_FILE_INFO_CLIENT_OPTIONS)
    this.statusClient = new WebClient(token, SLACK_STATUS_CLIENT_OPTIONS)
    this.readClient = new WebClient(token, SLACK_FILE_INFO_CLIENT_OPTIONS)
    this.nameClient = new WebClient(token, SLACK_NAME_CLIENT_OPTIONS)
    this.botToken = token

    try {
      const response = await this.client.auth.test()
      this.teamId = typeof response.team_id === 'string' ? response.team_id : null
      this.selfUserId =
        typeof response.user_id === 'string' && response.user_id ? response.user_id : null
      console.log(`[Slack] Connected as @${response.user}`)
    } catch (error) {
      logCaughtError('error', 'slack_connect_failed', error)
      this.client = null
      this.fileInfoClient = null
      this.statusClient = null
      this.readClient = null
      this.nameClient = null
      this.clearNames()
      this.botToken = null
      this.teamId = null
    }
  }

  async disconnect(): Promise<void> {
    this.resetConnectionState()
  }

  /**
   * The workspace (`team_id`) the bot token's `auth.test` returned at connect,
   * or null when the adapter is not connected or `auth.test` failed. The
   * workflow approval claim polls this workspace for the adapter's
   * CommunicationChannel.
   */
  connectedTeamId(): string | null {
    return this.teamId
  }

  /**
   * True once `connect` has a client that passed `auth.test`: a failed or
   * skipped connect and `disconnect` leave `client` null, and every send
   * needs it. A token revoked after a successful connect is not seen here.
   */
  canDeliver(): boolean {
    return this.client !== null
  }

  // Slack messages reach the reader through the webhook hand-off
  // (handleSlackHandoff); the adapter does not poll Slack.
  async fetchMessages(
    _channelId: string,
    _allowedSenders: Set<string>,
    _options?: FetchMessagesOptions
  ): Promise<Message[]> {
    return []
  }

  /**
   * The read client for the next page. It is looked up before every page and
   * checked again after it: a read whose adapter was disconnected or rebuilt
   * while it ran is refused (R51), so no page of a dropped connection is used.
   */
  private currentReadClient(): WebClient {
    if (!this.readClient) {
      throw new SlackContextReadError('slack_unavailable', 'slack_not_connected')
    }
    return this.readClient
  }

  private assertReadClientCurrent(client: WebClient): void {
    if (this.readClient !== client) {
      throw new SlackContextReadError('slack_unavailable', 'slack_connection_replaced')
    }
  }

  /**
   * Read `conversations.history` of `channelId`, newest first, following
   * `response_metadata.next_cursor`, until it holds at least `maxMessages + 1`
   * messages or Slack returns no cursor. Every page asks for
   * SLACK_CONTEXT_HISTORY_PAGE_LIMIT messages, so the result can hold more than
   * `maxMessages + 1`; the caller keeps the newest. Paging never stops on a
   * short page, on text length or on who sent a message. A read that still needs
   * messages after SLACK_CONTEXT_HISTORY_MAX_PAGES pages fails as
   * `slack_unavailable` before the next page is requested. A failed page fails
   * the whole read.
   */
  async readHistory(channelId: string, maxMessages: number): Promise<SlackContextRawMessage[]> {
    const held: SlackContextRawMessage[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      if (pages === SLACK_CONTEXT_HISTORY_MAX_PAGES) {
        throw new SlackContextReadError('slack_unavailable', 'history_page_cap')
      }
      const client = this.currentReadClient()
      const response = await client.conversations.history({
        channel: channelId,
        limit: SLACK_CONTEXT_HISTORY_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      })
      this.assertReadClientCurrent(client)
      pages += 1
      held.push(...slackContextPageMessages(response))
      cursor = response.response_metadata?.next_cursor || undefined
    } while (cursor && held.length < maxMessages + 1)
    return held
  }

  /**
   * Read `conversations.replies` of the thread `threadTs` to its end, following
   * `response_metadata.next_cursor` until Slack returns none, at most
   * `SLACK_CONTEXT_THREAD_MAX_PAGES` pages of `SLACK_CONTEXT_REPLIES_PAGE_LIMIT`,
   * and hand every page to `onPage`, which keeps the rolling window. A thread
   * that still has a cursor after the last page fails as `thread_too_long`
   * before the next page is requested. A failed page fails the whole read.
   */
  async readThread(
    channelId: string,
    threadTs: string,
    onPage: (messages: readonly SlackContextRawMessage[]) => void
  ): Promise<void> {
    let cursor: string | undefined
    let pages = 0
    do {
      if (pages === SLACK_CONTEXT_THREAD_MAX_PAGES) {
        throw new SlackContextReadError('thread_too_long', 'thread_page_cap')
      }
      const client = this.currentReadClient()
      const response = await client.conversations.replies({
        channel: channelId,
        ts: threadTs,
        limit: SLACK_CONTEXT_REPLIES_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      })
      this.assertReadClientCurrent(client)
      pages += 1
      onPage(slackContextPageMessages(response))
      cursor = response.response_metadata?.next_cursor || undefined
    } while (cursor)
  }

  /**
   * `users.info` for the senders a context read left unclassified, on the
   * bounded read client, at most SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY calls
   * in flight. Every id with a kept answer gets it; of the others, only the
   * first `budget.remaining`, in the order given, are asked (C-UI1), each call
   * takes one from the budget, and an id past it gets no key in the answer. An
   * asked id gets the account flags, or `null` when Slack answers
   * `user_not_found` / `user_not_visible`. A call Slack did not answer
   * (isUsersInfoUnanswered, D-R2-1) gives its id no key, as the budget does.
   * Any failure, answered or not, sets `budget.stopped`, which stops new calls
   * (the ids not asked get no key), and waits for the calls in flight. After
   * all of them end: when a call failed in any other way, the read rejects with
   * the first such failure to settle, whatever unanswered calls settled before
   * it; otherwise it resolves. A read with at least one unanswered call logs one
   * warn line, `slack_context_user_lookup_unanswered`, with the counts, the
   * error codes, and the first unanswered error's name, code, message (secrets
   * redacted, cut to 300 characters) and cause code (logCaughtError). Answers
   * (`null` included) are kept for this connection for
   * SLACK_CONTEXT_USER_ACCOUNT_TTL_MS, and the account's name and kind for
   * lookUpNames; a failed or unanswered call is never kept.
   */
  async readUserAccounts(
    userIds: readonly string[],
    budget: SlackUserLookupBudget
  ): Promise<Map<string, SlackContextUserAccount | null>> {
    const accounts = new Map<string, SlackContextUserAccount | null>()
    const now = Date.now()
    const uncached: string[] = []
    for (const userId of new Set(userIds)) {
      const kept = this.contextUserAccounts.get(userId)
      if (kept && kept.expiresAt > now) accounts.set(userId, kept.account)
      else uncached.push(userId)
    }
    const misses = uncached.slice(0, budget.remaining)
    // Failures in the order they settle: the read rejects with the first
    // read-failing one, also when an unanswered one settled before it.
    const state: {
      next: number
      unanswered: unknown[]
      readFailing: unknown[]
    } = { next: 0, unanswered: [], readFailing: [] }
    const worker = async (): Promise<void> => {
      while (!budget.stopped && state.next < misses.length) {
        const userId = misses[state.next]!
        state.next += 1
        budget.remaining -= 1
        try {
          const lookup = await this.lookUpContextUser(userId)
          if (lookup.answered) {
            accounts.set(userId, lookup.account)
          } else {
            budget.stopped = true
            state.unanswered.push(lookup.error)
          }
        } catch (error) {
          budget.stopped = true
          state.readFailing.push(error)
        }
      }
    }
    const workers = Math.min(SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY, misses.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    if (state.unanswered.length > 0) {
      logCaughtError('warn', 'slack_context_user_lookup_unanswered', state.unanswered[0], {
        asked: state.next,
        unanswered: state.unanswered.length,
        notAsked: uncached.length - state.next,
        errorCodes: [...new Set(state.unanswered.map(slackErrorCode))].sort().join(','),
      })
    }
    if (state.readFailing.length > 0) throw state.readFailing[0]
    return accounts
  }

  /**
   * One `users.info` call of a context read. An answer (`null` when Slack does
   * not show the user) is kept only if the connection is unchanged; a call
   * Slack did not answer is returned as unanswered, also only if the
   * connection is unchanged. A replaced connection throws
   * `slack_connection_replaced`; every other failure is thrown as it came.
   */
  private async lookUpContextUser(userId: string): Promise<ContextUserLookup> {
    const client = this.currentReadClient()
    let user: unknown
    try {
      user = (await client.users.info({ user: userId })).user
    } catch (error) {
      if (SLACK_USER_NOT_SHOWN_ERRORS.has(slackErrorCode(error))) {
        // Slack's verdict on the user, not a failed call: the sender is excluded.
        this.assertReadClientCurrent(client)
        this.cacheContextUserAccount(userId, null)
        this.keepName(userId, { name: null, isPrivate: false, isGroupDirect: false }, null)
        return { answered: true, account: null }
      }
      if (!isUsersInfoUnanswered(error)) throw error
      // No answer on this read: not kept, and never reported for a dropped connection.
      this.assertReadClientCurrent(client)
      this.pauseUserNames(error)
      return { answered: false, error }
    }
    this.assertReadClientCurrent(client)
    const account = slackContextUserAccount(user)
    this.cacheContextUserAccount(userId, account)
    this.keepName(
      userId,
      { name: slackPersonName(user), isPrivate: false, isGroupDirect: false },
      slackUserKind(user)
    )
    return { answered: true, account }
  }

  /**
   * The names of people and channels, for one delivery, with what the same
   * answers say each account is and the user id this connection posts as. It
   * never rejects: an id without an answer has no key. Kept names are served
   * first; then the other ids are asked in the order given, `users.info` while
   * the budget lasts and at most SLACK_CHANNEL_LOOKUP_MAX_PER_DELIVERY
   * `conversations.info`, at most SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY calls in
   * flight per method. A failure that is not Slack's answer about the id stops
   * new calls of its method. While pauseUserNames holds, no person is asked for
   * and the budget is left as it is, for the account checks.
   *
   * SLACK_NAME_LOOKUP_DEADLINE_MS after the start it returns what it has and
   * starts no more calls. A call still in flight may end later: its answer is
   * kept for the next delivery, never added to the facts already returned.
   * Every answer is used and kept only while the client that made the call is
   * the current one. A lookup that leaves an id without an answer logs one warn
   * line, `slack_name_lookup_incomplete`, with counts and error codes only;
   * `usersPaused` says that the pause kept a person from being asked for.
   */
  async lookUpNames(
    request: SlackNameRequest,
    budget: SlackUserLookupBudget
  ): Promise<SlackNameFacts> {
    const users = new Map<string, string | null>()
    const userKinds = new Map<string, SlackUserKind>()
    const channels = new Map<string, SlackChannelNameFact>()
    const client = this.nameClient
    const selfUserId = this.selfUserId
    const uncachedUsers: string[] = []
    const uncachedChannels: string[] = []
    const learn = (userId: string, { name, kind }: SlackUserFact): void => {
      users.set(userId, name)
      if (kind) userKinds.set(userId, kind)
    }
    for (const userId of new Set(request.userIds)) {
      const kept = client && this.keptName(userId)
      if (kept) learn(userId, kept)
      else uncachedUsers.push(userId)
    }
    for (const channelId of new Set(request.channelIds)) {
      const kept = client && this.keptName(channelId)
      if (kept) {
        const { name, isPrivate, isGroupDirect } = kept
        channels.set(channelId, { name, isPrivate, isGroupDirect })
      } else uncachedChannels.push(channelId)
    }

    const counts = { asked: 0, answered: 0 }
    const errorCodes = new Set<string>()
    let closed = false
    let channelCallsLeft = SLACK_CHANNEL_LOOKUP_MAX_PER_DELIVERY
    let channelsStopped = false
    const mayCall = (): boolean => !closed && client !== null && this.nameClient === client

    let usersPaused = false
    const askUsers = async (): Promise<void> => {
      while (mayCall() && !budget.stopped && budget.remaining > 0 && uncachedUsers.length > 0) {
        if (Date.now() < this.userNamesPausedUntil) {
          usersPaused = true
          return
        }
        const userId = uncachedUsers.shift()!
        budget.remaining -= 1
        counts.asked += 1
        try {
          const fact = await askPersonName(client!, userId)
          if (this.nameClient !== client) continue
          this.keepName(
            userId,
            { name: fact.name, isPrivate: false, isGroupDirect: false },
            fact.kind
          )
          if (closed) continue
          counts.answered += 1
          learn(userId, fact)
        } catch (error) {
          if (this.nameClient === client) this.pauseUserNames(error)
          budget.stopped = true
          errorCodes.add(caughtErrorSummary(error).code)
        }
      }
    }
    const askChannels = async (): Promise<void> => {
      while (mayCall() && !channelsStopped && channelCallsLeft > 0 && uncachedChannels.length > 0) {
        const channelId = uncachedChannels.shift()!
        channelCallsLeft -= 1
        counts.asked += 1
        try {
          const fact = await askChannelName(client!, channelId)
          if (this.nameClient !== client) continue
          this.keepName(channelId, fact, null)
          if (closed) continue
          counts.answered += 1
          channels.set(channelId, fact)
        } catch (error) {
          channelsStopped = true
          errorCodes.add(caughtErrorSummary(error).code)
        }
      }
    }

    // The workers handle every failure themselves, so one that outlives the
    // deadline leaves no unhandled rejection.
    const workers = Array.from({ length: SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY }, () => [
      askUsers(),
      askChannels(),
    ]).flat()
    let timer: NodeJS.Timeout | undefined
    let deadline = false
    await Promise.race([
      Promise.all(workers),
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          deadline = true
          closed = true
          resolve()
        }, SLACK_NAME_LOOKUP_DEADLINE_MS)
      }),
    ])
    clearTimeout(timer)
    closed = true

    const unanswered = counts.asked - counts.answered
    const notAsked = uncachedUsers.length + uncachedChannels.length
    if (unanswered > 0 || notAsked > 0) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          msg: 'slack_name_lookup_incomplete',
          asked: counts.asked,
          unanswered,
          notAsked,
          deadline,
          usersPaused,
          errorCodes: [...errorCodes].sort().join(','),
        })
      )
    }
    return { users, userKinds, channels, selfUserId }
  }

  private async resolveChannelId(channelId: string): Promise<string | null> {
    // If it looks like an ID (starts with C, D, or G), return as-is
    if (channelId && /^[CDG]/.test(channelId)) {
      return channelId
    }

    const normalizedName = channelId.replace(/^#/, '')
    const cached = this.channelIdByNameCache.get(normalizedName)
    if (cached) return cached

    console.warn(
      `[Slack] Resolving channel "${channelId}" by name. Configure a stable Slack channel ID to avoid lookup delays and rate-limit pressure.`
    )

    // Otherwise, try to find by name.
    try {
      let cursor: string | undefined
      let pages = 0
      do {
        pages += 1
        const response = await this.client!.conversations.list({
          types: 'public_channel,private_channel,im,mpim',
          limit: 200,
          ...(cursor ? { cursor } : {}),
        })

        for (const channel of response.channels || []) {
          this.cacheChannelName(
            typeof channel.name === 'string' ? channel.name : undefined,
            channel.id
          )
          if (channel.name === normalizedName) {
            return channel.id || null
          }
        }

        cursor = response.response_metadata?.next_cursor || undefined
        if (cursor && pages >= SLACK_CONVERSATION_LIST_MAX_PAGES) {
          console.warn(
            `[Slack] Stopping channel name lookup after ${SLACK_CONVERSATION_LIST_MAX_PAGES} pages; Slack returned more pages than expected`
          )
          break
        }
      } while (cursor)
    } catch (error) {
      logCaughtError('warn', 'slack_channel_resolve_failed', error, { channelId })
    }

    return null
  }

  // A users.info failure propagates; the caller decides what a missing name means.
  private async getUsername(userId: string): Promise<string> {
    // Check cache
    const cached = this.userCache.get(userId)
    if (cached) {
      return cached
    }

    const response = await this.client!.users.info({ user: userId })
    const username = response.user?.name || userId
    this.cacheUsername(userId, username)
    return username
  }

  async getConversationMetadata(
    channelId: string,
    providerUserId?: string | null
  ): Promise<SlackConversationMetadata> {
    if (!this.client) return {}
    const resolvedChannelId = await this.resolveChannelId(channelId)
    if (!resolvedChannelId) return {}

    try {
      const response = await this.client.conversations.info({ channel: resolvedChannelId })
      const channel =
        response.channel && typeof response.channel === 'object'
          ? (response.channel as Record<string, unknown>)
          : {}
      const providerChannelType = slackConversationType(channel)
      let title: string | null = null

      if (providerChannelType === 'im') {
        const slackUserId =
          (typeof channel.user === 'string' ? channel.user.trim() : '') ||
          providerUserId?.trim() ||
          ''
        let username = ''
        if (slackUserId) {
          try {
            username = await this.getUsername(slackUserId)
          } catch (err) {
            // The conversation type is known; only the title is lost.
            logCaughtError('warn', 'slack_username_lookup_failed', err)
          }
        }
        title = username ? `@${username.replace(/^@/, '')}` : null
      } else {
        const name = slackConversationName(channel)
        title = name && providerChannelType !== 'mpim' ? `#${name.replace(/^#/, '')}` : name
      }

      return {
        ...(providerChannelType ? { providerChannelType } : {}),
        ...(title ? { providerChannelTitle: title } : {}),
      }
    } catch (err) {
      logCaughtError('warn', 'slack_conversation_metadata_failed', err, { channelId })
      return {}
    }
  }

  async sendMessage(
    channelId: string,
    content: string,
    replyToMessageId?: string,
    attachments?: Attachment[],
    options?: SendMessageOptions
  ): Promise<string | undefined> {
    if (!this.client) {
      console.warn('[Slack] Not connected, cannot send message')
      if (options?.runId) throw new Error('slack_not_connected')
      return undefined
    }

    try {
      const resolvedChannelId = await this.resolveChannelId(channelId)
      if (!resolvedChannelId) {
        console.error(`[Slack] Could not resolve channel ${channelId}`)
        if (options?.runId) throw new Error('slack_channel_unresolved')
        return undefined
      }

      const documentAttachments = slackDocumentAttachments(attachments)
      const unsupportedAttachmentCount = Math.max(
        0,
        (attachments?.length || 0) - documentAttachments.length
      )
      const contentWithUnsupportedAttachmentNote =
        unsupportedAttachmentCount > 0
          ? `${content.trim()}\n\n[Note: ${unsupportedAttachmentNote(unsupportedAttachmentCount)}]`
          : content
      const hasText = !!content.trim()
      const slackMarkdown = options?.slackMarkdown
      const hasBlocks = !!slackMarkdown || !!options?.slackBlocks?.length
      const slackBlocks =
        options?.slackBlocks?.length && unsupportedAttachmentCount > 0
          ? [
              ...options.slackBlocks,
              {
                type: 'section' as const,
                text: {
                  type: 'mrkdwn' as const,
                  text: `_Note: ${unsupportedAttachmentNote(unsupportedAttachmentCount)}_`,
                },
              },
            ]
          : options?.slackBlocks
      const fallbackText =
        unsupportedAttachmentCount > 0
          ? unsupportedAttachmentNote(unsupportedAttachmentCount)
          : 'Generated document attachments could not be delivered.'
      let messageTs: string | undefined

      if (!hasText && !hasBlocks && (!attachments || attachments.length === 0)) {
        return undefined
      }

      if (
        hasText ||
        hasBlocks ||
        documentAttachments.length === 0 ||
        unsupportedAttachmentCount > 0
      ) {
        const result = await this.callSlack(
          'chat.postMessage',
          options?.runId,
          replyToMessageId,
          () =>
            this.client!.chat.postMessage({
              channel: resolvedChannelId,
              text: hasText ? contentWithUnsupportedAttachmentNote : fallbackText,
              thread_ts: replyToMessageId,
              ...(hasBlocks
                ? { blocks: (slackMarkdown ? markdownBlocks(slackMarkdown) : slackBlocks) as never }
                : {}),
            })
        )
        messageTs = result.ts
        if (options?.runId && !messageTs) throw new Error('slack_post_failed')
      }

      if (documentAttachments.length > 0) {
        const fileUploads: Array<{ file: Buffer; filename: string; title: string }> = []
        for (const attachment of documentAttachments) {
          const estimatedBytes = approxDecodedBytes(attachment.dataBase64)
          if (estimatedBytes > config.attachmentMaxBytes) {
            console.warn(
              `[Slack] Skipping oversized document attachment ${attachment.id} (${estimatedBytes} bytes)`
            )
            continue
          }

          try {
            const filename = safeDocumentFilename(attachment.filename, `${attachment.id}.dat`)
            fileUploads.push({
              file: Buffer.from(attachment.dataBase64, 'base64'),
              filename,
              title: filename,
            })
          } catch (err) {
            logCaughtError('warn', 'slack_attachment_decode_failed', err, {
              attachmentId: attachment.id,
            })
          }
        }

        if (fileUploads.length > 0) {
          try {
            await this.client.files.uploadV2({
              channel_id: resolvedChannelId,
              ...(replyToMessageId ? { thread_ts: replyToMessageId } : {}),
              file_uploads: fileUploads,
            })
            console.log(
              `[Slack] Sent reply to channel ${channelId} (${fileUploads.length} document attachment(s))`
            )
            return messageTs
          } catch (err) {
            logCaughtError('warn', 'slack_attachment_upload_failed', err)
          }
        }

        if (messageTs) {
          await this.callSlack('chat.postMessage', options?.runId, replyToMessageId, () =>
            this.client!.chat.postMessage({
              channel: resolvedChannelId,
              text: 'Generated document attachments could not be delivered.',
              thread_ts: replyToMessageId,
            })
          )
          return messageTs
        }
        const fallback = await this.callSlack(
          'chat.postMessage',
          options?.runId,
          replyToMessageId,
          () =>
            this.client!.chat.postMessage({
              channel: resolvedChannelId,
              text: 'Generated document attachments could not be delivered.',
              thread_ts: replyToMessageId,
            })
        )
        if (options?.runId && !fallback.ts) throw new Error('slack_post_failed')
        return fallback.ts
      }

      console.log(`[Slack] Sent reply to channel ${channelId}`)
      return messageTs
    } catch (err) {
      throw err
    }
  }

  /**
   * Upload a reply piece that must stay intact, such as a fenced code block
   * longer than a `markdown` block allows.
   */
  async uploadTextSnippet(
    channelId: string,
    content: string,
    filename: string,
    threadTs?: string,
    runId?: string
  ): Promise<void> {
    if (!this.client) throw new Error('slack_not_connected')
    const resolvedChannelId = await this.resolveChannelId(channelId)
    if (!resolvedChannelId) throw new Error('slack_channel_unresolved')
    await this.callSlack('files.upload', runId, threadTs, () =>
      this.client!.files.uploadV2({
        channel_id: resolvedChannelId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        file_uploads: [
          {
            file: Buffer.from(content, 'utf8'),
            filename,
            title: filename,
          },
        ],
      })
    )
  }

  async editMessage(
    channelId: string,
    messageId: string,
    content: string,
    options?: SendMessageOptions
  ): Promise<void> {
    if (!this.client) throw new Error('slack_not_connected')

    const resolvedChannelId = await this.resolveChannelId(channelId)
    if (!resolvedChannelId) throw new Error('slack_channel_unresolved')

    await this.callSlack('chat.update', options?.runId, messageId, () =>
      this.client!.chat.update({
        channel: resolvedChannelId,
        ts: messageId,
        text: content,
        // Without blocks of its own the edit sends an empty list, which clears
        // the buttons or the block the message had.
        blocks: (options?.slackMarkdown
          ? markdownBlocks(options.slackMarkdown)
          : (options?.slackBlocks ?? [])) as never,
      })
    )
  }

  private async callSlack<T>(
    op: 'chat.update' | 'chat.postMessage' | 'files.upload',
    runId: string | undefined,
    messageTs: string | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'slack_api_error',
          taskId: runId ?? null,
          op,
          messageTs: messageTs ?? null,
          code: slackErrorCode(err),
        })
      )
      throw err
    }
  }

  /** Rejects when Slack refuses the post or the adapter has no client, so the caller can tell. */
  async sendEphemeral(
    channelId: string,
    userId: string,
    content: string,
    threadTs: string | null
  ): Promise<void> {
    if (!this.client) throw new Error('slack_not_connected')
    await this.client.chat.postEphemeral({
      channel: channelId,
      user: userId,
      text: content,
      ...(threadTs !== null ? { thread_ts: threadTs } : {}),
    })
  }

  /** A refusal, a rate limit or a timeout rejects with the SDK's error, which carries the code. */
  async setRunStatus(channelId: string, threadTs: string, status: RunStatus): Promise<void> {
    if (!this.statusClient) throw new Error('slack_not_connected')
    await this.statusClient.assistant.threads.setStatus({
      channel_id: channelId,
      thread_ts: threadTs,
      ...statusFields(status),
    })
  }

  /**
   * Download raw bytes for a Slack attachment descriptor using snapshotted
   * credentials safe across CRD restarts (R10, R11, R12, R20).
   */
  async downloadAttachment(
    descriptor: ProviderAttachmentDescriptorV1,
    options?: DownloadAttachmentOptions
  ): Promise<ChannelAttachmentDownloadResult> {
    if (descriptor.downloadRef.provider !== 'slack') {
      return {
        ok: false,
        code: 'provider_download_rejected',
        message: 'Mismatched attachment descriptor provider for Slack adapter.',
        retryable: false,
      }
    }

    // Snapshot the files.info client and the token synchronously before any await (R20).
    const fileInfoClient = this.fileInfoClient
    const snapshotToken = this.botToken

    if (!snapshotToken) {
      return {
        ok: false,
        code: 'provider_not_connected',
        message: 'Slack adapter is not connected.',
        retryable: true,
      }
    }

    const maxBytes = options?.maxBytes ?? config.channelAttachmentMaxBytes ?? 11_534_336
    const ref = descriptor.downloadRef

    if (ref.isExternal === true) {
      return {
        ok: false,
        code: 'provider_remote_file_unsupported',
        message: 'External remote Slack files are not supported.',
        retryable: false,
      }
    }

    if (
      typeof descriptor.reportedSizeBytes === 'number' &&
      descriptor.reportedSizeBytes > maxBytes
    ) {
      return {
        ok: false,
        code: 'file_too_large',
        message: `Slack file exceeds the ${maxBytes} byte limit.`,
        retryable: false,
      }
    }

    let downloadUrl = ref.urlPrivateDownload?.trim() || ref.urlPrivate?.trim() || null
    let filename = descriptor.filename
    let declaredMediaType = descriptor.declaredMediaType

    if (ref.fileAccess === 'check_file_info' || (!downloadUrl && ref.fileId)) {
      if (!fileInfoClient?.files?.info) {
        return {
          ok: false,
          code: 'provider_file_unavailable',
          message: 'Slack files.info API is unavailable to resolve file access.',
          retryable: false,
        }
      }
      try {
        const info = (await fileInfoClient.files.info({ file: ref.fileId })) as {
          ok?: boolean
          error?: string
          file?: Record<string, unknown>
        }
        if (info.error === 'missing_scope') {
          return {
            ok: false,
            code: 'slack_files_read_scope_missing',
            message:
              'Slack app is missing the files:read scope. Ask your Slack workspace admin to add the files:read scope to this Slack app.',
            retryable: false,
          }
        }
        const file = info.file
        if (!file) {
          return {
            ok: false,
            code: 'provider_file_unavailable',
            message: 'Slack file metadata was unavailable.',
            retryable: false,
          }
        }
        if (file.is_external === true) {
          return {
            ok: false,
            code: 'provider_remote_file_unsupported',
            message: 'External remote Slack files are not supported.',
            retryable: false,
          }
        }
        if (typeof file.size === 'number' && file.size > maxBytes) {
          return {
            ok: false,
            code: 'file_too_large',
            message: `Slack file exceeds the ${maxBytes} byte limit.`,
            retryable: false,
          }
        }
        downloadUrl =
          (typeof file.url_private_download === 'string' && file.url_private_download.trim()) ||
          (typeof file.url_private === 'string' && file.url_private.trim()) ||
          null
        if (!filename && typeof file.name === 'string' && file.name.trim()) {
          filename = file.name.trim()
        }
        if (!declaredMediaType && typeof file.mimetype === 'string' && file.mimetype.trim()) {
          declaredMediaType = file.mimetype.trim()
        }
      } catch (err) {
        if (isSlackMissingScopeError(err)) {
          return {
            ok: false,
            code: 'slack_files_read_scope_missing',
            message:
              'Slack app is missing the files:read scope. Ask your Slack workspace admin to add the files:read scope to this Slack app.',
            retryable: false,
          }
        }
        console.warn(`[Slack] files.info lookup failed (${describeSlackLookupError(err)})`)
        return {
          ok: false,
          code: 'provider_file_unavailable',
          message: 'Slack files.info lookup failed for this attachment.',
          retryable: false,
        }
      }
    }

    if (!downloadUrl) {
      return {
        ok: false,
        code: 'provider_file_unavailable',
        message: 'Slack file has no downloadable private URL.',
        retryable: false,
      }
    }

    let currentUrl: URL
    try {
      currentUrl = new URL(downloadUrl)
    } catch {
      return {
        ok: false,
        code: 'provider_remote_file_unsupported',
        message: 'Slack file URL is malformed.',
        retryable: false,
      }
    }

    if (!isAllowedSlackDownloadHost(currentUrl)) {
      return {
        ok: false,
        code: 'provider_remote_file_unsupported',
        message: 'Slack file download URL points to a non-Slack host.',
        retryable: false,
      }
    }

    if (isSlackSignInPath(currentUrl)) {
      return {
        ok: false,
        code: 'slack_files_read_scope_missing',
        message: 'Slack file URL points to sign-in. Ensure the Slack app has the files:read scope.',
        retryable: false,
      }
    }

    try {
      let response: Response | null = null
      for (let hop = 0; hop <= SLACK_MAX_REDIRECTS; hop += 1) {
        if (!isAllowedSlackDownloadHost(currentUrl)) {
          return {
            ok: false,
            code: 'provider_remote_file_unsupported',
            message: 'Slack file redirected to a non-Slack host.',
            retryable: false,
          }
        }
        response = await fetch(currentUrl.toString(), {
          method: 'GET',
          headers: {
            authorization: `Bearer ${snapshotToken}`,
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(SLACK_DOWNLOAD_TIMEOUT_MS),
        })

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.get?.('location')
          if (!location) {
            return {
              ok: false,
              code: 'provider_download_failed',
              message: 'Slack file download returned a redirect without a Location header.',
              retryable: false,
            }
          }
          let nextUrl: URL
          try {
            nextUrl = new URL(location, currentUrl)
          } catch {
            return {
              ok: false,
              code: 'provider_remote_file_unsupported',
              message: 'Slack file redirected to an invalid URL.',
              retryable: false,
            }
          }
          if (isSlackSignInPath(nextUrl)) {
            return {
              ok: false,
              code: 'slack_files_read_scope_missing',
              message:
                'Slack redirected the file download to sign-in. Ensure the Slack app has the files:read scope.',
              retryable: false,
            }
          }
          if (!isAllowedSlackDownloadHost(nextUrl)) {
            return {
              ok: false,
              code: 'provider_remote_file_unsupported',
              message: 'Slack file redirected to an external non-Slack host.',
              retryable: false,
            }
          }
          currentUrl = nextUrl
          continue
        }
        break
      }

      if (!response || (response.status >= 300 && response.status < 400)) {
        return {
          ok: false,
          code: 'provider_download_failed',
          message: 'Slack file download exceeded maximum redirect hops.',
          retryable: false,
        }
      }

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          code: 'slack_files_read_scope_missing',
          message: `Slack denied file download (HTTP ${response.status}). Ensure the Slack app has the files:read scope.`,
          retryable: false,
        }
      }

      if (!response.ok) {
        return {
          ok: false,
          code: 'provider_download_failed',
          message: `Slack file download failed (HTTP ${response.status}).`,
          retryable: response.status >= 500,
        }
      }

      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase()
      const bounded = await readBoundedResponseBytes(response, maxBytes)
      if (!bounded.ok) {
        return bounded
      }

      const declaredLower = (declaredMediaType || '').split(';', 1)[0]?.trim().toLowerCase()
      if (
        contentType.includes('text/html') &&
        (declaredLower !== 'text/html' || looksLikeSlackLoginHtml(bounded.bytes))
      ) {
        return {
          ok: false,
          code: 'slack_files_read_scope_missing',
          message:
            'Slack returned an HTML login page instead of file bytes. Ensure the Slack app has the files:read scope.',
          retryable: false,
        }
      }

      return {
        ok: true,
        bytes: bounded.bytes,
        filename,
        declaredMediaType,
      }
    } catch (err) {
      console.warn(`[Slack] File download failed (${describeSlackDownloadError(err)})`)
      return {
        ok: false,
        code: 'provider_download_failed',
        message: 'Network error while downloading Slack file.',
        retryable: true,
      }
    }
  }
}
