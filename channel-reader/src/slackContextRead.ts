/**
 * Slack context read (PR11 X1): what one message reads from its own thread or
 * channel before it is handed to mcp-host, and the body it sends.
 *
 * This module does no I/O of its own. The Slack pages, the `users.info`
 * account flags and the names come from the adapter (`SlackAdapter.readThread` /
 * `readHistory` / `readUserAccounts` / `lookUpNames`) and the sender classification from
 * mcp-host (`RPCClient.contextSenders`), all passed in by the caller.
 *
 * Only the text of an included sender (a linked member, a full member of the
 * receiving workspace who is not linked, this bot, another Evenfire bot, an
 * allowlisted external bot on a post that carries `bot_id`) enters the body.
 * Every other message is counted in `omittedOutside` and its text dropped
 * here, so it never reaches the Host. An unlinked full member is included only
 * when `users.info` answered about it on this read or its answer is cached:
 * one read asks about at most 50 uncached unclassified senders, the thread
 * root's sender first and then the newest (C-UI1), and stops asking at a call
 * Slack did not answer, so on a cold read of a busy conversation an older full
 * member is counted in `omittedOutside` until a later read, with the earlier
 * answers cached, asks about it.
 */
import { slackErrorCode } from './channels/slackDelivery'
import {
  SLACK_READABLE_TEXT_MAX_CHARS,
  SLACK_SLACKBOT_USER_ID,
  type SlackDeliveryNames,
  type SlackMention,
  type SlackNameLookup,
  type SlackUserLookupBudget,
  nameSlackDelivery,
  newSlackUserLookupBudget,
} from './slackNames'
import type { ProviderTargetIdentity } from './types'

export const SLACK_CONTEXT_KIND = 'slack.context.v1' as const

/** Included text a body may carry, in UTF-16 code units (`String.length`). */
export const SLACK_CONTEXT_MAX_TEXT_CHARS = SLACK_READABLE_TEXT_MAX_CHARS

/** Highest N (`CLERUM_SLACK_CONTEXT_MAX_MESSAGES`); config refuses a larger value at startup. */
export const MAX_SLACK_CONTEXT_MAX_MESSAGES = 1000

/**
 * Most distinct senders one classification call may carry: N at its highest
 * plus the thread root, which a thread read keeps outside N. control-api
 * (`SLACK_CONTEXT_SENDER_IDS_MAX`) accepts the same number.
 */
export const SLACK_CONTEXT_MAX_SENDER_IDS = MAX_SLACK_CONTEXT_MAX_MESSAGES + 1

/**
 * Page size of a channel read (`conversations.history`), the largest Slack
 * takes. Every page asks for it, whatever N is and however many messages are
 * still missing: Slack may leave messages out of a page while its cursor moves
 * past them, so smaller pages could use up `SLACK_CONTEXT_HISTORY_MAX_PAGES` on
 * a short stretch of the channel. When Slack fills the pages, N = 10 takes one
 * call and N = 1000 two.
 */
export const SLACK_CONTEXT_HISTORY_PAGE_LIMIT = 999

/**
 * Most `conversations.history` pages one channel read requests. Slack may
 * return fewer messages than asked, or none, with a cursor. A read that still
 * needs messages and has a cursor after the last of them fails as
 * `slack_unavailable`.
 */
export const SLACK_CONTEXT_HISTORY_MAX_PAGES = 20

/** Page size of a thread read (`conversations.replies`). */
export const SLACK_CONTEXT_REPLIES_PAGE_LIMIT = 1000

/**
 * Most `conversations.replies` pages one thread read requests. A thread that
 * still has a cursor after the last of them fails the read as
 * `thread_too_long`: replies come oldest first, so a partial read would hold
 * the oldest replies, not the ones near the message.
 */
export const SLACK_CONTEXT_THREAD_MAX_PAGES = 10

export const SLACK_CONTEXT_READ_FAILURE_REASONS = [
  'rate_limited',
  'missing_scope',
  'not_in_channel',
  'channel_not_found',
  'slack_unavailable',
  'sender_check_unavailable',
  'host_upgrading',
  'thread_too_long',
] as const
export type SlackContextReadFailureReason = (typeof SLACK_CONTEXT_READ_FAILURE_REASONS)[number]

/**
 * The notice kinds a context message may carry. mcp-host keeps closed copies
 * of this list and of SlackContextAuthor (`NOTICE_KINDS` and `AUTHORS` in
 * mcp-host/src/server/channelContextValidation.ts) and refuses the whole
 * message when a context entry names a value it does not know. A release that
 * adds a notice kind or an author deploys mcp-host first.
 */
export const SLACK_NOTICE_KINDS = [
  'approval_requested',
  'workflow_event',
  'approval_decision',
  'sender_notice',
  'workflow_run_completed',
  'plugin_notification',
] as const
export type SlackNoticeKind = (typeof SLACK_NOTICE_KINDS)[number]

/** The `block_id` prefix Evenfire notices carry (D1). */
export const SLACK_NOTICE_BLOCK_ID_PREFIX = 'evenfire_notice:'

/**
 * `member` is a sender linked to an active Evenfire user; `workspace_member` a
 * full member of the receiving Slack workspace who is not linked;
 * `external_bot` an allowlisted bot user id on a post that carries a `bot_id`.
 * mcp-host refuses an author it does not know (`AUTHORS`); see
 * SLACK_NOTICE_KINDS for the deploy order a new author needs.
 */
export type SlackContextAuthor =
  | 'member'
  | 'workspace_member'
  | 'this_bot'
  | 'evenfire_bot'
  | 'evenfire_notice'
  | 'external_bot'

export interface SlackChannelContextMessageV1 {
  ts: string
  author: SlackContextAuthor
  authorId: string
  /** The author's label (SlackDeliveryNames.labelOf). */
  authorName: string
  text: string
  noticeKind?: SlackNoticeKind
  root?: true
}

/**
 * The `channelContext` field of the message body. `messages` holds the thread
 * root first when it is kept (`root: true`), then the kept messages oldest
 * first.
 */
export interface SlackChannelContextV1 {
  kind: typeof SLACK_CONTEXT_KIND
  scope: 'thread' | 'channel'
  messages: SlackChannelContextMessageV1[]
  /** Messages from excluded senders in the window; their text was dropped. */
  omittedOutside: number
  /** Included messages left out by the character stop, and thread replies older than the window. */
  omittedEarlier: number
  /**
   * What the mentions in the texts of `messages` are: the root's first, then
   * from the newest message to the oldest. Absent when none is shown by name.
   */
  mentions?: SlackMention[]
  /**
   * The message does not mention this app. Absent means that it does. Set by
   * `handleMessages`: the read itself does not know it.
   */
  unmentioned?: true
}

/**
 * One message of a `conversations.history` or `conversations.replies` page.
 * The adapter has checked that `ts` is a string; every other field is as
 * Slack sent it.
 */
export interface SlackContextRawMessage {
  ts: string
  [field: string]: unknown
}

export type SlackContextReadKind = 'none' | 'thread' | 'channel'

/**
 * What a hand-off can read: nothing in a 1:1 DM (a `D…` channel, decided
 * first, whatever the thread ts); its thread when the inbound thread ts is set
 * and is not the message's own ts; otherwise the channel, which the caller
 * reads only for a mention.
 */
export function slackContextReadKind(input: {
  channelId: string
  inboundThreadTs: string | null | undefined
  messageTs: string
}): SlackContextReadKind {
  if (input.channelId.startsWith('D')) return 'none'
  if (input.inboundThreadTs && input.inboundThreadTs !== input.messageTs) return 'thread'
  return 'channel'
}

/** A failed read with its reason from the closed list. */
export class SlackContextReadError extends Error {
  constructor(
    readonly reason: SlackContextReadFailureReason,
    message: string = reason,
    readonly detail: string | null = null
  ) {
    super(message)
    this.name = 'SlackContextReadError'
  }
}

/**
 * The reason a Slack read failed. Slack's own error codes for a missing scope,
 * a bot not in the channel and an unknown channel keep their names; a
 * rate-limited call (rejected at once by the read client) is `rate_limited`;
 * every other error and a timeout is `slack_unavailable`.
 */
export function slackContextReadFailureReason(err: unknown): SlackContextReadFailureReason {
  if (err instanceof SlackContextReadError) return err.reason
  const code = slackErrorCode(err)
  switch (code) {
    case 'missing_scope':
    case 'not_in_channel':
    case 'channel_not_found':
      return code
    case 'slack_webapi_rate_limited_error':
    case 'ratelimited':
    case 'rate_limited':
      return 'rate_limited'
    default:
      return 'slack_unavailable'
  }
}

/**
 * The M-11 reply: fixed English (D3), sent once per failed read. A thread
 * over the page cap gets its own text: a new attempt would fail the same way.
 * Otherwise the text asks for what the person did: a mention, or only a message.
 */
export function slackContextFailureReplyText(
  reason: SlackContextReadFailureReason,
  mentioned: boolean
): string {
  if (reason === 'thread_too_long') {
    return 'This thread is too long for me to read. Mention me in a new thread or in the channel.'
  }
  if (!mentioned) return `I could not read this conversation (${reason}). Send your message again.`
  return `I could not read this conversation (${reason}). Mention me again.`
}

/** The messages a read holds once paging ended, before classification. */
export interface SlackContextWindow {
  /** The thread root (thread reads only), whatever its sender. */
  root: SlackContextRawMessage | null
  /** The newest N messages of the read conversation, oldest first, the triggering message removed. */
  messages: SlackContextRawMessage[]
  /** Thread replies older than the window: never classified. */
  omittedEarlier: number
}

/**
 * The rolling window of a thread read. `conversations.replies` is paged to its
 * end (at most `SLACK_CONTEXT_THREAD_MAX_PAGES` pages), oldest first; the
 * window keeps the root (the message whose `ts` is the inbound thread ts)
 * once, outside the count, and the newest `maxMessages` other replies. The
 * triggering message is skipped, and a message whose `ts` the read already
 * returned is dropped on whichever page it comes back (R72), also after it
 * rolled off the window. The set of seen ts is bounded by the page cap: at
 * most `SLACK_CONTEXT_REPLIES_PAGE_LIMIT * SLACK_CONTEXT_THREAD_MAX_PAGES`
 * entries plus the root.
 */
export class SlackThreadWindow {
  private root: SlackContextRawMessage | null = null
  private readonly replies: SlackContextRawMessage[] = []
  private readonly held = new Set<string>()
  private rolledOff = 0

  constructor(
    private readonly rootTs: string,
    private readonly triggerTs: string,
    private readonly maxMessages: number
  ) {}

  addPage(messages: readonly SlackContextRawMessage[]): void {
    for (const message of messages) {
      if (message.ts === this.triggerTs || this.held.has(message.ts)) continue
      this.held.add(message.ts)
      if (message.ts === this.rootTs) {
        this.root = message
        continue
      }
      this.replies.push(message)
      if (this.replies.length > this.maxMessages) {
        this.replies.shift()
        this.rolledOff += 1
      }
    }
  }

  result(): SlackContextWindow {
    return { root: this.root, messages: [...this.replies], omittedEarlier: this.rolledOff }
  }
}

/**
 * The window of a channel read from `conversations.history` pages (newest
 * first): the triggering message removed by its ts, a ts that an earlier
 * (newer) entry already carried removed, then the newest `maxMessages`. What
 * the last page returned beyond them, and a repeated ts, are dropped
 * uncounted.
 */
export function slackChannelWindow(
  messagesNewestFirst: readonly SlackContextRawMessage[],
  triggerTs: string,
  maxMessages: number
): SlackContextWindow {
  const seen = new Set<string>()
  const kept = messagesNewestFirst
    .filter(message => {
      if (message.ts === triggerTs || seen.has(message.ts)) return false
      seen.add(message.ts)
      return true
    })
    .slice(0, maxMessages)
    .reverse()
  return { root: null, messages: kept, omittedEarlier: 0 }
}

/** The sender user id of a message, or null when it has none (a webhook post with `bot_id` only). */
function senderOf(message: SlackContextRawMessage): string | null {
  return typeof message.user === 'string' && message.user.length > 0 ? message.user : null
}

/** A message whose `text` is absent or not a string is read with empty text (R71). */
function textOf(message: SlackContextRawMessage): string {
  return typeof message.text === 'string' ? message.text : ''
}

/** The distinct sender ids of the window and its root: the candidates of the classification call. */
export function slackContextCandidates(window: SlackContextWindow): string[] {
  const ids = new Set<string>()
  for (const message of window.root ? [window.root, ...window.messages] : window.messages) {
    const sender = senderOf(message)
    if (sender) ids.add(sender)
  }
  return [...ids]
}

export interface SlackContextSendersRequest {
  providerTarget: ProviderTargetIdentity
  providerWorkspaceId: string
  senderIds: string[]
}

/** The classification answer, each id one of the ids sent. */
export interface SlackContextSendersAnswer {
  members: string[]
  thisBot: string | null
  evenfireBots: string[]
  readableExternalBots: string[]
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.every(item => typeof item === 'string') ? (value as string[]) : null
}

/**
 * Check the classification answer: every field present with its type, and
 * every id one of the ids sent. Anything else refuses the read as
 * `sender_check_unavailable` (R20).
 */
export function parseSlackContextSendersAnswer(
  body: unknown,
  senderIds: readonly string[]
): SlackContextSendersAnswer {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  const members = stringList(record?.members)
  const evenfireBots = stringList(record?.evenfireBots)
  const readableExternalBots = stringList(record?.readableExternalBots)
  const thisBot = record?.thisBot
  if (
    !record ||
    !members ||
    !evenfireBots ||
    !readableExternalBots ||
    !(thisBot === null || typeof thisBot === 'string')
  ) {
    throw new SlackContextReadError(
      'sender_check_unavailable',
      'classification answer has an invalid shape',
      'answer_shape_invalid'
    )
  }
  const sent = new Set(senderIds)
  const returned = [...members, ...evenfireBots, ...readableExternalBots]
  if (thisBot !== null) returned.push(thisBot)
  if (!returned.every(id => sent.has(id))) {
    throw new SlackContextReadError(
      'sender_check_unavailable',
      'classification answer holds an id that was not sent',
      'answer_id_not_sent'
    )
  }
  return { members, thisBot, evenfireBots, readableExternalBots }
}

/** What `users.info` says about one sender: only the fields the read uses. */
export interface SlackContextUserAccount {
  /** `user.team_id`, or null when Slack sent none. */
  teamId: string | null
  isBot: boolean
  /** `is_restricted` or `is_ultra_restricted`. */
  isGuest: boolean
  isDeleted: boolean
}

/**
 * A full member of `workspaceId`: that team, not a guest, not a bot, not
 * deleted. `null` (Slack does not show the user) is not one. control-api
 * decides who it may link by email with its own reading of `users.info`
 * (`lookupSlackSenderEmail`); on every row of
 * tests/contracts/slack-user-account-kinds.json both give the same verdict,
 * which slackUserAccountKinds.contract.test.ts and control-api's
 * slackUserAccountKinds.contract.realPostgres.integration.test.ts check.
 */
export function isFullWorkspaceMember(
  account: SlackContextUserAccount | null,
  workspaceId: string
): boolean {
  return (
    account !== null &&
    account.teamId === workspaceId &&
    !account.isGuest &&
    !account.isBot &&
    !account.isDeleted
  )
}

/**
 * The distinct senders of the window and its root that the classification
 * answer left unclassified: in none of `members`, `thisBot`, `evenfireBots`,
 * `readableExternalBots`, and not Slackbot (SLACK_SLACKBOT_USER_ID). These,
 * and only these, are looked up with `users.info`. Order: the thread root's
 * sender first, then the window's senders newest first, by the newest message
 * each has in the window; each id once. The lookup asks at most
 * SLACK_USER_LOOKUP_MAX_PER_DELIVERY uncached senders in this order
 * (C-UI1) and stops at a failure, so the senders the cap leaves out are the
 * oldest repliers, whose messages the character stop drops first, never the
 * root's sender, whose message a thread read keeps outside N. A call Slack does
 * not answer (D-R2-1) leaves out the sender it asked and every sender not yet
 * asked, so an unanswered first call leaves out the root's sender too.
 */
export function slackContextUnresolvedSenders(
  window: SlackContextWindow,
  answer: SlackContextSendersAnswer
): string[] {
  const classified = new Set([
    ...answer.members,
    ...answer.evenfireBots,
    ...answer.readableExternalBots,
    ...(answer.thisBot === null ? [] : [answer.thisBot]),
  ])
  const ordered = new Set<string>()
  const rootSender = window.root ? senderOf(window.root) : null
  if (rootSender) ordered.add(rootSender)
  for (let index = window.messages.length - 1; index >= 0; index -= 1) {
    const sender = senderOf(window.messages[index]!)
    if (sender) ordered.add(sender)
  }
  return [...ordered].filter(id => !classified.has(id) && id !== SLACK_SLACKBOT_USER_ID)
}

type IncludedAuthor = Exclude<SlackContextAuthor, 'evenfire_notice'>

function classifier(
  answer: SlackContextSendersAnswer | null,
  workspaceMembers: ReadonlySet<string>
): (message: SlackContextRawMessage, sender: string | null) => IncludedAuthor | null {
  if (!answer) return () => null
  const members = new Set(answer.members)
  const evenfireBots = new Set(answer.evenfireBots)
  const external = new Set(answer.readableExternalBots)
  return (message, sender) => {
    if (!sender) return null
    if (members.has(sender)) return 'member'
    if (answer.thisBot === sender) return 'this_bot'
    if (evenfireBots.has(sender)) return 'evenfire_bot'
    // An allowlisted id is read as a bot only on a bot post: a message
    // without `bot_id` from that id is counted, not kept (X-L1 a).
    if (external.has(sender)) return isBotPost(message) ? 'external_bot' : null
    if (workspaceMembers.has(sender)) return 'workspace_member'
    return null
  }
}

/** True when Slack marks the message as a bot post: a non-empty string `bot_id`. */
function isBotPost(message: SlackContextRawMessage): boolean {
  return typeof message.bot_id === 'string' && message.bot_id.length > 0
}

/** The notice kind of a message's `evenfire_notice:<kind>` block, or null. */
function noticeKindOf(message: SlackContextRawMessage): SlackNoticeKind | null {
  if (!Array.isArray(message.blocks)) return null
  for (const block of message.blocks) {
    const blockId =
      block && typeof block === 'object' ? (block as { block_id?: unknown }).block_id : undefined
    if (typeof blockId !== 'string' || !blockId.startsWith(SLACK_NOTICE_BLOCK_ID_PREFIX)) continue
    const kind = blockId.slice(SLACK_NOTICE_BLOCK_ID_PREFIX.length)
    if ((SLACK_NOTICE_KINDS as readonly string[]).includes(kind)) return kind as SlackNoticeKind
  }
  return null
}

/** One message of the window whose sender is included. */
interface IncludedMessage {
  message: SlackContextRawMessage
  author: IncludedAuthor
  sender: string
}

/** The included messages of a window, newest first, and how many messages are left out. */
export interface SlackContextIncluded {
  root: IncludedMessage | null
  newestFirst: IncludedMessage[]
  omittedOutside: number
  /** `omittedEarlier` of the window. */
  omittedEarlier: number
}

/**
 * Who is included, decided once and before any name is looked up. With `answer`
 * null (no candidate) every message is excluded. `workspaceMembers` holds the
 * unclassified senders `users.info` showed to be full members of the receiving
 * workspace (`workspace_member`).
 */
export function slackContextIncluded(
  window: SlackContextWindow,
  answer: SlackContextSendersAnswer | null,
  workspaceMembers: ReadonlySet<string>
): SlackContextIncluded {
  const classify = classifier(answer, workspaceMembers)
  let omittedOutside = 0
  const included = (message: SlackContextRawMessage): IncludedMessage | null => {
    const sender = senderOf(message)
    const author = classify(message, sender)
    if (author && sender) return { message, author, sender }
    omittedOutside += 1
    return null
  }
  const root = window.root ? included(window.root) : null
  const newestFirst: IncludedMessage[] = []
  for (let index = window.messages.length - 1; index >= 0; index -= 1) {
    const entry = included(window.messages[index]!)
    if (entry) newestFirst.push(entry)
  }
  return { root, newestFirst, omittedOutside, omittedEarlier: window.omittedEarlier }
}

function bodyMessage(
  { message, author, sender }: IncludedMessage,
  text: string,
  names: SlackDeliveryNames,
  root: boolean
): SlackChannelContextMessageV1 {
  // The marker is read only on an Evenfire bot's post, so a member or an
  // external bot cannot relabel its own text (S-f).
  const noticeKind =
    author === 'this_bot' || author === 'evenfire_bot' ? noticeKindOf(message) : null
  return {
    ts: message.ts,
    author: noticeKind ? 'evenfire_notice' : author,
    authorId: sender,
    authorName: names.labelOf(sender),
    text,
    ...(noticeKind ? { noticeKind } : {}),
    ...(root ? { root: true as const } : {}),
  }
}

/**
 * The body of a read: names in place of Slack's codes, notices relabelled, then
 * the character stop, which counts the text as it is sent, with its mentions
 * replaced. The root, when included, is kept first and its text counted; then,
 * newest first, an included message is kept while the kept text stays within
 * SLACK_CONTEXT_MAX_TEXT_CHARS. The first included message that does not fit
 * and every older included message go to `omittedEarlier`. `mentions` says what
 * the mentions of the kept messages are.
 */
export function buildSlackChannelContext(
  scope: 'thread' | 'channel',
  included: SlackContextIncluded,
  names: SlackDeliveryNames
): SlackChannelContextV1 {
  const { root, newestFirst, omittedOutside } = included
  let omittedEarlier = included.omittedEarlier
  let keptChars = 0
  /** The kept texts as Slack sent them, in the order they are kept. */
  const originals: string[] = []
  let rootEntry: SlackChannelContextMessageV1 | null = null
  if (root) {
    const original = textOf(root.message)
    rootEntry = bodyMessage(root, names.replaceMentions(original), names, true)
    keptChars += rootEntry.text.length
    originals.push(original)
  }

  const keptNewestFirst: SlackChannelContextMessageV1[] = []
  for (const [index, entry] of newestFirst.entries()) {
    const original = textOf(entry.message)
    const text = names.replaceMentions(original)
    if (keptChars + text.length > SLACK_CONTEXT_MAX_TEXT_CHARS) {
      omittedEarlier += newestFirst.length - index
      break
    }
    keptChars += text.length
    originals.push(original)
    keptNewestFirst.push(bodyMessage(entry, text, names, false))
  }

  const mentions = names.mentionsIn(originals)
  return {
    kind: SLACK_CONTEXT_KIND,
    scope,
    messages: [...(rootEntry ? [rootEntry] : []), ...keptNewestFirst.reverse()],
    omittedOutside,
    omittedEarlier,
    ...(mentions.length > 0 ? { mentions } : {}),
  }
}

export type SlackContextSendersResult =
  | { ok: true; answer: unknown }
  | { ok: false; reason: 'host_upgrading' | 'sender_check_unavailable'; error: unknown }

export interface SlackContextReadInput {
  kind: 'thread' | 'channel'
  channelId: string
  /** The hand-off's thread ts as Slack sent it (`Message.slackInboundThreadTs`). */
  inboundThreadTs: string | null
  /** The hand-off message ts (`Message.slackMessageTs`); for an edit, the original ts. */
  messageTs: string
  /** N (`config.slackContextMaxMessages`). */
  maxMessages: number
  providerTarget: ProviderTargetIdentity
  providerWorkspaceId: string
  /** The sender of the hand-off and its forwarded text: their names are looked up with the read's. */
  senderId: string
  text: string
}

export interface SlackContextReadSources {
  /**
   * Pages `conversations.replies` to its end, at most
   * `SLACK_CONTEXT_THREAD_MAX_PAGES` pages, handing every page to `onPage`.
   */
  readThread?: (
    channelId: string,
    threadTs: string,
    onPage: (messages: readonly SlackContextRawMessage[]) => void
  ) => Promise<void>
  /**
   * Pages `conversations.history` until it holds at least `maxMessages + 1`
   * messages or no cursor is left, at most `SLACK_CONTEXT_HISTORY_MAX_PAGES`
   * pages.
   */
  readHistory?: (channelId: string, maxMessages: number) => Promise<SlackContextRawMessage[]>
  /** The sender classification call through mcp-host. */
  contextSenders?: (request: SlackContextSendersRequest) => Promise<SlackContextSendersResult>
  /**
   * `users.info` for the senders the classification left unclassified, given
   * in slackContextUnresolvedSenders order (the thread root's sender first,
   * then newest first): a key per id answered, `null` when Slack does not show the
   * user. An id with no key (past the delivery's budget, C-UI1, a call
   * Slack did not answer, or not asked after such a call) is not checked on
   * this read and is excluded. Rejects when a lookup fails in any other way.
   */
  userAccounts?: (
    userIds: readonly string[],
    budget: SlackUserLookupBudget
  ) => Promise<ReadonlyMap<string, SlackContextUserAccount | null>>
}

export type SlackContextReadResult =
  | { ok: true; channelContext: SlackChannelContextV1; names: SlackDeliveryNames }
  | {
      ok: false
      reason: SlackContextReadFailureReason
      error: unknown
      /** A log detail that names the failure inside its reason, or null. */
      detail: string | null
    }

async function readWindow(
  input: SlackContextReadInput,
  sources: SlackContextReadSources
): Promise<SlackContextWindow> {
  if (input.kind === 'thread') {
    if (!sources.readThread || !input.inboundThreadTs) {
      throw new SlackContextReadError('slack_unavailable', 'the adapter cannot read a thread')
    }
    const window = new SlackThreadWindow(input.inboundThreadTs, input.messageTs, input.maxMessages)
    await sources.readThread(input.channelId, input.inboundThreadTs, page => window.addPage(page))
    return window.result()
  }
  if (!sources.readHistory) {
    throw new SlackContextReadError('slack_unavailable', 'the adapter cannot read a channel')
  }
  const messages = await sources.readHistory(input.channelId, input.maxMessages)
  return slackChannelWindow(messages, input.messageTs, input.maxMessages)
}

/**
 * One read for one hand-off: the Slack pages, the window, at most one
 * classification call (none when the read has no candidate) and one user
 * lookup for the senders it left unclassified (none when it left none), the
 * classification, one name lookup for the included messages and the hand-off
 * itself, the character stop and the body. It stores nothing. A failure of any
 * step fails the whole read: no partial body. The name lookup does not fail
 * for a name it did not learn: that id is shown as unnamed. A sender whose
 * `users.info` call Slack did not answer is not a failure of the user lookup:
 * the adapter gives it no key, so it is excluded and counted in
 * omittedOutside.
 */
export async function readSlackContext(
  input: SlackContextReadInput,
  sources: SlackContextReadSources,
  lookUpNames: SlackNameLookup
): Promise<SlackContextReadResult> {
  const budget = newSlackUserLookupBudget()
  try {
    const window = await readWindow(input, sources)
    const senderIds = slackContextCandidates(window)
    let answer: SlackContextSendersAnswer | null = null
    let workspaceMembers = new Set<string>()
    if (senderIds.length > SLACK_CONTEXT_MAX_SENDER_IDS) {
      throw new SlackContextReadError(
        'sender_check_unavailable',
        'too many distinct senders for one classification call',
        'distinct_senders_over_bound'
      )
    }
    if (senderIds.length > 0) {
      if (!sources.contextSenders) {
        throw new SlackContextReadError(
          'sender_check_unavailable',
          'no classification client is configured'
        )
      }
      const classified = await sources.contextSenders({
        providerTarget: input.providerTarget,
        providerWorkspaceId: input.providerWorkspaceId,
        senderIds,
      })
      if (!classified.ok) {
        return { ok: false, reason: classified.reason, error: classified.error, detail: null }
      }
      answer = parseSlackContextSendersAnswer(classified.answer, senderIds)
      const unresolved = slackContextUnresolvedSenders(window, answer)
      if (unresolved.length > 0) {
        if (!sources.userAccounts) {
          throw new SlackContextReadError('slack_unavailable', 'the adapter cannot look up users')
        }
        // A rejection propagates to the catch below, which names its reason.
        const accounts = await sources.userAccounts(unresolved, budget)
        // A key missing from the answer reads as null: the sender is excluded.
        // That is a sender past the delivery's lookup budget (C-UI1), one whose
        // call Slack did not answer, or one not asked after such a call: it is
        // counted in omittedOutside on this read.
        workspaceMembers = new Set(
          unresolved.filter(id =>
            isFullWorkspaceMember(accounts.get(id) ?? null, input.providerWorkspaceId)
          )
        )
      }
    }
    const included = slackContextIncluded(window, answer, workspaceMembers)
    const shown = [...(included.root ? [included.root] : []), ...included.newestFirst]
    const names = await nameSlackDelivery(
      {
        senderId: input.senderId,
        authorIds: shown.map(entry => entry.sender),
        texts: [input.text, ...shown.map(entry => textOf(entry.message))],
        readChannelId: input.channelId,
      },
      lookUpNames,
      budget
    )
    return {
      ok: true,
      channelContext: buildSlackChannelContext(input.kind, included, names),
      names,
    }
  } catch (err) {
    return {
      ok: false,
      reason: slackContextReadFailureReason(err),
      error: err,
      detail: err instanceof SlackContextReadError ? err.detail : null,
    }
  }
}
