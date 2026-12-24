/**
 * The shapes shared by the parts of a Teams context read: the requests to
 * Microsoft (`channels/teamsConversationRead.ts`), the body it builds
 * (`teamsContextRead.ts`) and the message flow that starts it (`main.ts`).
 */
import type { ProviderTargetIdentity } from './types'

export const TEAMS_CONTEXT_KIND = 'teams.context.v1' as const

/** Highest N (`CLERUM_TEAMS_CONTEXT_MAX_MESSAGES`); config refuses a larger value at startup. */
export const MAX_TEAMS_CONTEXT_MAX_MESSAGES = 500
export const DEFAULT_TEAMS_CONTEXT_MAX_MESSAGES = 200

/**
 * Most ids of one sender check: the authors of a thread's first post and of N
 * messages, and as many quoted authors.
 */
export const TEAMS_CONTEXT_MAX_SENDER_IDS = 2 * (MAX_TEAMS_CONTEXT_MAX_MESSAGES + 1)

/** Most quotes of one question that are shown. */
export const TEAMS_CONTEXT_MAX_QUOTED = 50

export const TEAMS_CONTEXT_READ_FAILURE_REASONS = [
  'permission_missing',
  'rate_limited',
  'conversation_not_found',
  'team_unknown',
  'teams_unavailable',
  'sender_check_unavailable',
  'host_upgrading',
] as const

export type TeamsContextReadFailureReason = (typeof TEAMS_CONTEXT_READ_FAILURE_REASONS)[number]

/** A read that ends without a body. `detail` names the failure inside its reason, for the log. */
export class TeamsContextReadError extends Error {
  readonly reason: TeamsContextReadFailureReason
  readonly detail: string | null

  constructor(
    reason: TeamsContextReadFailureReason,
    message: string,
    detail: string | null = null,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'TeamsContextReadError'
    this.reason = reason
    this.detail = detail
  }
}

/** A conversation to read. `channelId` has no `;messageid=`. */
export type TeamsReadTarget =
  | { scope: 'thread'; teamGroupId: string; channelId: string; rootId: string }
  | { scope: 'channel'; teamGroupId: string; channelId: string }
  | { scope: 'chat'; chatId: string }

/**
 * One entry of a Graph answer. Its `id` is checked to be digits; nothing else
 * is, so every other field is read as unknown.
 */
export interface TeamsGraphMessage {
  id: string
  messageType?: unknown
  createdDateTime?: unknown
  deletedDateTime?: unknown
  from?: unknown
  /** The title of a channel post, in plain text. */
  subject?: unknown
  body?: unknown
  attachments?: unknown
  mentions?: unknown
}

/** What the requests of one read returned. */
export interface TeamsConversationEntries {
  /** The first post of the thread, deleted or not; null in the other scopes. */
  root: TeamsGraphMessage | null
  /** In the order Graph returned them, the question included when Graph lists it. */
  entries: TeamsGraphMessage[]
  /** True when a next link was left unrequested. */
  hasMore: boolean
}

/**
 * One read of one conversation, bound to the credentials the adapter had when
 * it began and to one time limit that includes the wait for its turn. Every
 * failure is a `TeamsContextReadError`.
 */
export interface TeamsConversationReader {
  /** The adapter's own app id, lower case. */
  readonly appId: string
  /**
   * Pages the conversation until `maxEntries` entries other than the question
   * are held or no next link is left. The question stays in the answer when
   * Graph lists it.
   */
  readEntries(
    target: TeamsReadTarget,
    maxEntries: number,
    questionId: string
  ): Promise<TeamsConversationEntries>
  /**
   * Which of `userIds` are full members of the organization and are in the
   * conversation. The ids are lower case, distinct and in the order to ask. A
   * person who could not be checked is not in the answer.
   */
  organizationMembers(userIds: readonly string[]): Promise<ReadonlySet<string>>
  /** What is left of the read's time, in milliseconds; 0 when it ended. */
  remainingMs(): number
  /** Throws when the adapter was connected or disconnected since the read began. */
  assertConnected(): void
}

export interface TeamsConversationReadRequest {
  /** The channel id without `;messageid=`, or the chat id: reads of one key run one by one. */
  conversationKey: string
  /** The service URL that came with the question, for the member checks. */
  serviceUrl: string | null
}

/** Who wrote a message that the question quotes, as the approval reader matched it. */
export type TeamsQuoteAuthor = 'this_bot' | 'sender' | 'other'

/** One message that the question quotes. `name` and `text` never come for `other`. */
export interface TeamsQuestionQuote {
  messageId: string
  author: TeamsQuoteAuthor
  name?: string
  text?: string
}

export interface TeamsContextSendersRequest {
  providerTarget: ProviderTargetIdentity
  providerWorkspaceId: string
  /** Lower-case ids, distinct in each list; the two lists hold 1 to TEAMS_CONTEXT_MAX_SENDER_IDS. */
  userIds: string[]
  applicationIds: string[]
}

export type TeamsContextSendersResult =
  | { ok: true; answer: unknown }
  | { ok: false; reason: 'host_upgrading' | 'sender_check_unavailable'; error: unknown }

/** `timeoutMs` is what the read has left, at most 15 s. */
export type TeamsContextSenders = (
  request: TeamsContextSendersRequest,
  timeoutMs: number
) => Promise<TeamsContextSendersResult>

export type TeamsContextScope = 'thread' | 'channel' | 'chat' | 'personal'

/**
 * Who wrote a message: a person with a linked account, a full member of the
 * organization without one, the adapter's own app, another Evenfire app of the
 * tenant, or a card that an Evenfire app posted.
 */
export type TeamsContextAuthor =
  | 'member'
  | 'workspace_member'
  | 'this_bot'
  | 'evenfire_bot'
  | 'evenfire_notice'

export type TeamsMentionKind = 'person' | 'bot' | 'self' | 'channel' | 'user_group' | 'unknown'

/** `text` is exactly what the mention is shown as, with its `@`. */
export interface TeamsMention {
  kind: TeamsMentionKind
  text: string
}

export interface TeamsChannelContextQuoteV1 {
  /** The Graph id of the message: digits. */
  ts: string
  author: TeamsContextAuthor
  /** Lower-case GUID of the person or app. */
  authorId: string
  authorName: string
  text: string
}

export interface TeamsChannelContextMessageV1 extends TeamsChannelContextQuoteV1 {
  /** The first post of the thread; scope `thread` only. */
  root?: true
}

/** The body of a Teams context read, sent to mcp-host as `channelContext`. */
export interface TeamsChannelContextV1 {
  kind: typeof TEAMS_CONTEXT_KIND
  scope: TeamsContextScope
  /** The first post, when it is kept, then the others oldest first. Empty in scope `personal`. */
  messages: TeamsChannelContextMessageV1[]
  /** Messages of the window whose author is not included. */
  omittedOutside: number
  /** At least how many earlier messages are missing. */
  omittedEarlier: number
  /** What the mentions in the texts of `messages` are. Absent when there is none. */
  mentions?: TeamsMention[]
  /** The question does not name the bot: a reply in a thread it follows. */
  unmentioned?: true
  /** Messages the question quotes, in its order. Absent when none is shown. */
  quoted?: TeamsChannelContextQuoteV1[]
  /** How many quotes of the question are not shown. Absent when none. */
  omittedQuotes?: number
}
