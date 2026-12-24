import type {
  ChannelContext,
  ChannelContextAuthor,
  ChannelContextNoticeKind,
  ChannelMention,
  ChannelMentionKind,
  TeamsChannelContext,
} from './types'

/**
 * N_max (1000 read messages, channel-reader `MAX_SLACK_CONTEXT_MAX_MESSAGES`)
 * plus the thread root.
 */
export const CHANNEL_CONTEXT_MAX_MESSAGES = 1_001
/** Upper bound on the UTF-8 bytes of all message texts of one context. */
export const CHANNEL_CONTEXT_MAX_TEXT_BYTES = 1_100_000

// AUTHORS, NOTICE_KINDS and MENTION_KINDS are closed sets that mirror channel-reader's
// `SlackContextAuthor` and `SLACK_NOTICE_KINDS` (channel-reader/src/slackContextRead.ts)
// and `SlackMentionKind` (channel-reader/src/slackNames.ts); TEAMS_AUTHORS mirrors
// `TeamsContextAuthor` (channel-reader/src/teamsContextTypes.ts), whose
// `TeamsMentionKind` has the values of MENTION_KINDS. For a value outside them
// handleMessageRoute (routes.ts) answers 400 for the whole message, so the turn does not
// run. A release that adds an author, notice or mention kind deploys mcp-host first, then
// channel-reader.
const AUTHORS: ReadonlySet<ChannelContextAuthor> = new Set<ChannelContextAuthor>([
  'member',
  'workspace_member',
  'this_bot',
  'evenfire_bot',
  'evenfire_notice',
  'external_bot',
])

const TEAMS_AUTHORS: ReadonlySet<ChannelContextAuthor> = new Set<ChannelContextAuthor>([
  'member',
  'workspace_member',
  'this_bot',
  'evenfire_bot',
  'evenfire_notice',
])

const NOTICE_KINDS: ReadonlySet<ChannelContextNoticeKind> = new Set<ChannelContextNoticeKind>([
  'approval_requested',
  'workflow_event',
  'approval_decision',
  'sender_notice',
  'workflow_run_completed',
  'plugin_notification',
])

const MENTION_KINDS: ReadonlySet<ChannelMentionKind> = new Set<ChannelMentionKind>([
  'person',
  'bot',
  'self',
  'channel',
  'user_group',
  'unknown',
])

/** Most quoted messages of one Teams context (channel-reader `TEAMS_CONTEXT_MAX_QUOTED`). */
export const CHANNEL_CONTEXT_MAX_QUOTED = 50

/** Most entries of one `mentions` list; channel-reader cuts its lists here. */
export const CHANNEL_MENTIONS_MAX = 50

/**
 * Code points of a name channel-reader sends (`senderName`, `authorName`, and
 * the `text` of a mention after its `@` or `#`).
 */
export const CHANNEL_NAME_MAX_CODE_POINTS = 80

/** Characters that end a line of the rendered block (X8 renders one line per message). */
export const CHANNEL_CONTEXT_LINE_BREAK = /[\r\n\u0085\u2028\u2029]/

/** A Slack message `ts` (`1765000000.000100`): channel-reader copies it from Slack. */
const SLACK_MESSAGE_TS = /^\d+\.\d+$/
/** A Slack user id (`U0MEMBER001`): channel-reader copies it from the message's `user`. */
const SLACK_USER_ID = /^[A-Z0-9]+$/
/** The Microsoft Graph id of a Teams message (`1765000000100`). */
const TEAMS_MESSAGE_ID = /^\d+$/
/** The Entra object id of a person, or the id of an app; channel-reader sends lower case. */
const TEAMS_AUTHOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isChannelContextNoticeKind(value: unknown): value is ChannelContextNoticeKind {
  return NOTICE_KINDS.has(value as ChannelContextNoticeKind)
}

export type ChannelContextValidation =
  | { ok: true; value: ChannelContext }
  | { ok: false; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * A name of 1 to {@link CHANNEL_NAME_MAX_CODE_POINTS} code points. Its characters
 * are not checked: every place that shows a name quotes it.
 */
export function isChannelName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    // A code point has at most two units, so a longer string needs no count.
    value.length <= 2 * CHANNEL_NAME_MAX_CODE_POINTS &&
    [...value].length <= CHANNEL_NAME_MAX_CODE_POINTS
  )
}

/**
 * A `mentions` list: at most {@link CHANNEL_MENTIONS_MAX} entries of a known
 * kind, whose `text` is one character (`@` or `#`) and a name. Which character
 * stands first is not checked: the text is shown quoted.
 */
export function isChannelMentions(value: unknown): value is ChannelMention[] {
  return (
    Array.isArray(value) &&
    value.length <= CHANNEL_MENTIONS_MAX &&
    value.every(
      entry =>
        isRecord(entry) &&
        MENTION_KINDS.has(entry.kind as ChannelMentionKind) &&
        typeof entry.text === 'string' &&
        isChannelName(entry.text.slice(1))
    )
  )
}

/** What one provider's context may hold. */
interface ContextRules {
  kind: ChannelContext['kind']
  scopes: readonly ChannelContext['scope'][]
  scopesReason: string
  ts: RegExp
  authorId: RegExp
  idsReason: string
  authors: ReadonlySet<ChannelContextAuthor>
  /** Whether the context can hold the messages that the message quotes. */
  quotes: boolean
}

const SLACK_RULES: ContextRules = {
  kind: 'slack.context.v1',
  scopes: ['thread', 'channel'],
  scopesReason: "channelContext.scope must be 'thread' or 'channel'",
  ts: SLACK_MESSAGE_TS,
  authorId: SLACK_USER_ID,
  idsReason: 'channelContext message ts and authorId must be Slack ids',
  authors: AUTHORS,
  quotes: false,
}

const TEAMS_RULES: ContextRules = {
  kind: 'teams.context.v1',
  scopes: ['thread', 'channel', 'chat', 'personal'],
  scopesReason: "channelContext.scope must be 'thread', 'channel', 'chat' or 'personal'",
  ts: TEAMS_MESSAGE_ID,
  authorId: TEAMS_AUTHOR_ID,
  idsReason: 'channelContext message ts and authorId must be Teams ids',
  authors: TEAMS_AUTHORS,
  quotes: true,
}

/**
 * Checks the shape of `IncomingMessage.channelContext` on a Slack message (the
 * `slack.context.v1` body channel-reader builds): kind, scope, author enum,
 * field types, each `ts` and `authorId` in Slack's id form (so neither can forge
 * a line of the rendered block), the length of each `authorName`, at most one
 * `root` and only on thread scope (the renderer shows one root), at most
 * {@link CHANNEL_CONTEXT_MAX_MESSAGES} messages and
 * {@link CHANNEL_CONTEXT_MAX_TEXT_BYTES} UTF-8 bytes of text, the `mentions`
 * list ({@link isChannelMentions}) and the `unmentioned` flag. Pure: it imports
 * no configuration and no logger, so it can run on any built body.
 */
export function validateChannelContext(value: unknown): ChannelContextValidation {
  return validateContext(value, SLACK_RULES)
}

/**
 * Checks `IncomingMessage.channelContext` on a Teams message (the
 * `teams.context.v1` body): the rules of {@link validateChannelContext} with
 * Teams' ids, scopes and authors, and the quoted messages ({@link quotesReason}).
 * Every message, quoted or not, has a name and none has a notice kind.
 */
export function validateTeamsChannelContext(value: unknown): ChannelContextValidation {
  const checked = validateContext(value, TEAMS_RULES)
  if (!checked.ok) return checked
  const { messages, quoted = [] } = checked.value as TeamsChannelContext
  for (const entry of [...messages, ...quoted]) {
    if (entry.authorName === undefined) {
      return { ok: false, reason: 'channelContext message authorName is required' }
    }
    if ('noticeKind' in entry) {
      return { ok: false, reason: 'channelContext message noticeKind is not valid for Teams' }
    }
  }
  return checked
}

function validateContext(value: unknown, rules: ContextRules): ChannelContextValidation {
  if (!isRecord(value)) return { ok: false, reason: 'channelContext must be an object' }
  if (value.kind !== rules.kind) {
    return { ok: false, reason: `channelContext.kind must be '${rules.kind}'` }
  }
  if (!rules.scopes.includes(value.scope as ChannelContext['scope'])) {
    return { ok: false, reason: rules.scopesReason }
  }
  if (!isCount(value.omittedOutside) || !isCount(value.omittedEarlier)) {
    return {
      ok: false,
      reason: 'channelContext.omittedOutside and omittedEarlier must be non-negative integers',
    }
  }
  if (!Array.isArray(value.messages)) {
    return { ok: false, reason: 'channelContext.messages must be an array' }
  }
  if (value.messages.length > CHANNEL_CONTEXT_MAX_MESSAGES) {
    return {
      ok: false,
      reason: `channelContext.messages must hold at most ${CHANNEL_CONTEXT_MAX_MESSAGES} messages`,
    }
  }
  const messages = checkEntries(value.messages, rules, value.scope, 0)
  if ('reason' in messages) return { ok: false, reason: messages.reason }
  if (value.mentions !== undefined && !isChannelMentions(value.mentions)) {
    return {
      ok: false,
      reason: `channelContext.mentions must be at most ${CHANNEL_MENTIONS_MAX} mentions of a known kind`,
    }
  }
  if (value.unmentioned !== undefined && value.unmentioned !== true) {
    return { ok: false, reason: 'channelContext.unmentioned must be true when present' }
  }
  const reason = quotesReason(value, value.messages.length, rules, messages.textBytes)
  if (reason !== null) return { ok: false, reason }
  return { ok: true, value: value as unknown as ChannelContext }
}

/**
 * Why the quoted messages of a context are refused, or null: they follow the
 * rules of `messages`, none is a `root`, and their texts count in the same
 * limit, of which the messages used `textBytes`. Scope `personal` holds only
 * quotes, shown or counted.
 */
function quotesReason(
  context: Record<string, unknown>,
  messageCount: number,
  rules: ContextRules,
  textBytes: number
): string | null {
  const { quoted, omittedQuotes } = context
  if (quoted === undefined && omittedQuotes === undefined) {
    return context.scope === 'personal'
      ? 'channelContext on personal scope must have a quoted message'
      : null
  }
  if (!rules.quotes) return 'channelContext.quoted and omittedQuotes are only valid for Teams'
  if (omittedQuotes !== undefined && (!isCount(omittedQuotes) || omittedQuotes === 0)) {
    return 'channelContext.omittedQuotes must be a positive integer when present'
  }
  if (
    quoted !== undefined &&
    (!Array.isArray(quoted) || quoted.length > CHANNEL_CONTEXT_MAX_QUOTED)
  ) {
    return `channelContext.quoted must be an array of at most ${CHANNEL_CONTEXT_MAX_QUOTED} messages`
  }
  const entries: unknown[] = quoted ?? []
  if (entries.some(entry => isRecord(entry) && entry.root !== undefined)) {
    return 'channelContext quoted message must not be a root'
  }
  if (context.scope === 'personal') {
    if (messageCount > 0) return 'channelContext on personal scope must hold no messages'
    if (context.unmentioned !== undefined) {
      return 'channelContext.unmentioned is not valid on personal scope'
    }
    if (entries.length === 0 && omittedQuotes === undefined) {
      return 'channelContext on personal scope must have a quoted message'
    }
  }
  const checked = checkEntries(entries, rules, context.scope, textBytes)
  return 'reason' in checked ? checked.reason : null
}

/**
 * Checks each entry of a list of messages. Returns why the list is refused, or
 * `textBytes` plus the UTF-8 bytes of its texts.
 */
function checkEntries(
  entries: readonly unknown[],
  rules: ContextRules,
  scope: unknown,
  textBytes: number
): { reason: string } | { textBytes: number } {
  let total = textBytes
  let roots = 0
  for (const entry of entries) {
    if (!isRecord(entry)) {
      return { reason: 'channelContext.messages entries must be objects' }
    }
    if (
      typeof entry.ts !== 'string' ||
      typeof entry.authorId !== 'string' ||
      typeof entry.text !== 'string'
    ) {
      return {
        reason: 'channelContext message ts, authorId and text must be strings',
      }
    }
    if (
      CHANNEL_CONTEXT_LINE_BREAK.test(entry.ts) ||
      CHANNEL_CONTEXT_LINE_BREAK.test(entry.authorId)
    ) {
      return {
        reason: 'channelContext message ts and authorId must not contain line breaks',
      }
    }
    if (!rules.ts.test(entry.ts) || !rules.authorId.test(entry.authorId)) {
      return { reason: rules.idsReason }
    }
    if (entry.authorName !== undefined && !isChannelName(entry.authorName)) {
      return {
        reason: `channelContext message authorName must have 1 to ${CHANNEL_NAME_MAX_CODE_POINTS} characters`,
      }
    }
    if (!rules.authors.has(entry.author as ChannelContextAuthor)) {
      return { reason: 'channelContext message author is not a known author' }
    }
    if (entry.noticeKind !== undefined && !isChannelContextNoticeKind(entry.noticeKind)) {
      return { reason: 'channelContext message noticeKind is not a known notice kind' }
    }
    if (entry.root !== undefined && entry.root !== true) {
      return { reason: 'channelContext message root must be true when present' }
    }
    if (entry.root === true) {
      roots += 1
      if (roots > 1) {
        return { reason: 'channelContext must hold at most one root message' }
      }
      if (scope !== 'thread') {
        return { reason: 'channelContext root is only valid on thread scope' }
      }
    }
    total += Buffer.byteLength(entry.text, 'utf8')
    if (total > CHANNEL_CONTEXT_MAX_TEXT_BYTES) {
      return {
        reason: `channelContext text must not exceed ${CHANNEL_CONTEXT_MAX_TEXT_BYTES} UTF-8 bytes`,
      }
    }
  }
  return { textBytes: total }
}
