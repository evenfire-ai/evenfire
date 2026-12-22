import type { ChannelContext, ChannelContextAuthor, ChannelContextNoticeKind } from './types'

/**
 * N_max (1000 read messages, channel-reader `MAX_SLACK_CONTEXT_MAX_MESSAGES`)
 * plus the thread root.
 */
export const CHANNEL_CONTEXT_MAX_MESSAGES = 1_001
/** Upper bound on the UTF-8 bytes of all message texts of one context. */
export const CHANNEL_CONTEXT_MAX_TEXT_BYTES = 1_100_000

// AUTHORS and NOTICE_KINDS are closed sets that mirror channel-reader's
// `SlackContextAuthor` and `SLACK_NOTICE_KINDS` (channel-reader/src/slackContextRead.ts).
// A value outside them fails validateChannelContext, and handleMessageRoute (routes.ts)
// answers 400 for the whole message, so the turn does not run. A release that adds an
// author or notice kind deploys mcp-host first, then channel-reader.
const AUTHORS: ReadonlySet<ChannelContextAuthor> = new Set<ChannelContextAuthor>([
  'member',
  'workspace_member',
  'this_bot',
  'evenfire_bot',
  'evenfire_notice',
  'external_bot',
])

const NOTICE_KINDS: ReadonlySet<ChannelContextNoticeKind> = new Set<ChannelContextNoticeKind>([
  'approval_requested',
  'workflow_event',
  'approval_decision',
  'workflow_run_completed',
  'plugin_notification',
])

/** Code points of a name channel-reader sends (`senderName`, `authorName`). */
export const CHANNEL_NAME_MAX_CODE_POINTS = 80

/** Characters that end a line of the rendered block (X8 renders one line per message). */
export const CHANNEL_CONTEXT_LINE_BREAK = /[\r\n\u0085\u2028\u2029]/

/** A Slack message `ts` (`1765000000.000100`): channel-reader copies it from Slack. */
const SLACK_MESSAGE_TS = /^\d+\.\d+$/
/** A Slack user id (`U0MEMBER001`): channel-reader copies it from the message's `user`. */
const SLACK_USER_ID = /^[A-Z0-9]+$/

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
 * Checks the shape of `IncomingMessage.channelContext` (the `slack.context.v1`
 * body channel-reader builds): kind, scope, author enum, field types, each
 * `ts` and `authorId` in Slack's id form (so neither can forge a line of the
 * rendered block), the length of each `authorName`, at most one `root` and only on thread scope (the renderer
 * shows one root), at most {@link CHANNEL_CONTEXT_MAX_MESSAGES} messages and
 * {@link CHANNEL_CONTEXT_MAX_TEXT_BYTES} UTF-8 bytes of text. Pure: it imports
 * no configuration and no logger, so it can run on any built body.
 */
export function validateChannelContext(value: unknown): ChannelContextValidation {
  if (!isRecord(value)) return { ok: false, reason: 'channelContext must be an object' }
  if (value.kind !== 'slack.context.v1') {
    return { ok: false, reason: "channelContext.kind must be 'slack.context.v1'" }
  }
  if (value.scope !== 'thread' && value.scope !== 'channel') {
    return { ok: false, reason: "channelContext.scope must be 'thread' or 'channel'" }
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
  let textBytes = 0
  let roots = 0
  for (const entry of value.messages) {
    if (!isRecord(entry)) {
      return { ok: false, reason: 'channelContext.messages entries must be objects' }
    }
    if (
      typeof entry.ts !== 'string' ||
      typeof entry.authorId !== 'string' ||
      typeof entry.text !== 'string'
    ) {
      return {
        ok: false,
        reason: 'channelContext message ts, authorId and text must be strings',
      }
    }
    if (
      CHANNEL_CONTEXT_LINE_BREAK.test(entry.ts) ||
      CHANNEL_CONTEXT_LINE_BREAK.test(entry.authorId)
    ) {
      return {
        ok: false,
        reason: 'channelContext message ts and authorId must not contain line breaks',
      }
    }
    if (!SLACK_MESSAGE_TS.test(entry.ts) || !SLACK_USER_ID.test(entry.authorId)) {
      return { ok: false, reason: 'channelContext message ts and authorId must be Slack ids' }
    }
    if (entry.authorName !== undefined && !isChannelName(entry.authorName)) {
      return {
        ok: false,
        reason: `channelContext message authorName must have 1 to ${CHANNEL_NAME_MAX_CODE_POINTS} characters`,
      }
    }
    if (!AUTHORS.has(entry.author as ChannelContextAuthor)) {
      return { ok: false, reason: 'channelContext message author is not a known author' }
    }
    if (entry.noticeKind !== undefined && !isChannelContextNoticeKind(entry.noticeKind)) {
      return { ok: false, reason: 'channelContext message noticeKind is not a known notice kind' }
    }
    if (entry.root !== undefined && entry.root !== true) {
      return { ok: false, reason: 'channelContext message root must be true when present' }
    }
    if (entry.root === true) {
      roots += 1
      if (roots > 1) {
        return { ok: false, reason: 'channelContext must hold at most one root message' }
      }
      if (value.scope === 'channel') {
        return { ok: false, reason: 'channelContext root is only valid on thread scope' }
      }
    }
    textBytes += Buffer.byteLength(entry.text, 'utf8')
    if (textBytes > CHANNEL_CONTEXT_MAX_TEXT_BYTES) {
      return {
        ok: false,
        reason: `channelContext text must not exceed ${CHANNEL_CONTEXT_MAX_TEXT_BYTES} UTF-8 bytes`,
      }
    }
  }
  return { ok: true, value: value as unknown as ChannelContext }
}
