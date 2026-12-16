import type { Message, SendMessageOptions } from './types'

const ASK_ACTION = /^ask:(\d+):([A-Za-z0-9_-]{16})$/
// Keep this aligned with mcp-host askUserPolicy SECRET and DISCLOSED_INTERNAL_ID.
const SECRET =
  /\b(?:bearer\s+\S+|sk-[a-z0-9]|ghp_[a-z0-9]|xox[baprs]-[a-z0-9])|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|pwd)\s*[:=]\s*\S{8,}/i
const DISCLOSED_INTERNAL_ID =
  /\b(?:namespace|run[\s_-]?id|target[\s_-]?id|approval[\s_-]?id)\s*(?::\s*|\s+(?:is|are|equals)\s+|\s+)[A-Za-z0-9][\w./:-]*[.!?]?\s*$/i

export const QUESTION_SHARED_LINE = 'A choice is needed'
export const QUESTION_ANSWERED_LINE = 'Answered.'
export const QUESTION_NOT_ANSWERED_LINE = 'Not answered.'
export const QUESTION_TIMED_OUT_LINE = 'Timed out.'
export const QUESTION_NOT_APPLIED_LINE = 'That choice was not applied.'
export const QUESTION_AMBIGUOUS_LINE =
  'More than one choice is waiting. Use the buttons on the one you mean.'
export const QUESTION_WAITING_STATUS = 'Waiting for you'

export type QuestionReply =
  | { status: 'answered'; selection: string }
  | { status: 'answered'; text: string }
  | { status: 'skipped' }

export function parseAskUserAction(text: string): { index: number; token: string } | null {
  const match = ASK_ACTION.exec(text.trim())
  if (!match) return null
  return { index: Number(match[1]), token: match[2] }
}

/** The first question may edit the status message. Every later question is a new message. */
export function questionDelivery(ordinal: number): 'edit-status' | 'new-message' {
  return ordinal <= 1 ? 'edit-status' : 'new-message'
}

export function questionActionValue(index: number, token: string): string {
  return `ask:${index}:${token}`
}

/** Teams conversation ids append `;messageid=` on a press. The session key does not. */
export function normalizeQuestionChannelId(channelId: string): string {
  const marker = ';messageid='
  const at = channelId.indexOf(marker)
  return at === -1 ? channelId : channelId.slice(0, at)
}

/**
 * Shared rooms hide the question sentence. A Teams group chat and a missing
 * channel type are shared: only a known 1:1 shows the sentence.
 */
/** Shared Slack and Telegram rooms ignore a typed reply that does not name this bot. */
export function typedReplyNeedsMention(msg: {
  channelType: string
  channelId: string
  providerIdentity?: { providerChannelType?: string | null } | null
}): boolean {
  if (msg.channelType === 'slack') return !msg.channelId.startsWith('D')
  if (msg.channelType === 'telegram') {
    const kind = msg.providerIdentity?.providerChannelType
    return kind === 'group' || kind === 'supergroup'
  }
  return false
}

export function isSharedQuestionSurface(msg: {
  channelType: string
  channelId: string
  providerIdentity?: { providerChannelType?: string | null } | null
}): boolean {
  if (msg.channelType === 'email') return true
  if (msg.channelType === 'slack') return !msg.channelId.startsWith('D')
  const kind = msg.providerIdentity?.providerChannelType
  if (msg.channelType === 'telegram') return kind !== 'private'
  if (msg.channelType === 'teams') return kind !== 'personal'
  return true
}

export function questionPromptText(input: {
  question: string
  options?: readonly string[]
  shared: boolean
  numbered: boolean
}): string {
  const head = input.shared ? QUESTION_SHARED_LINE : input.question
  const options = input.options ?? []
  if (!input.numbered || options.length === 0) return head
  return [head, ...options.map((label, index) => `${index + 1}. ${label}`)].join('\n')
}

/** Index is 1-based, matching a typed `2` and `ask:2:<token>`. */
export function selectionForAskIndex(index: number, options: readonly string[]): string | null {
  if (!Number.isInteger(index) || index < 1 || index > options.length) return null
  return options[index - 1] ?? null
}

export function questionTextRejected(value: string): boolean {
  return SECRET.test(value) || DISCLOSED_INTERNAL_ID.test(value)
}

/** A credential-shaped reply is skipped and the raw value is not returned. */
export function questionTypedAnswer(
  text: string,
  options: readonly string[]
): QuestionReply | null {
  const trimmed = text.trim()
  if (questionTextRejected(trimmed)) return { status: 'skipped' }
  if (/^\d+$/.test(trimmed)) {
    const selection = selectionForAskIndex(Number(trimmed), options)
    if (selection) return { status: 'answered', selection }
    // A numbered card has no such choice. Free text with no choices keeps the digits.
    if (options.length > 0) return null
  }
  const exact = options.find(option => option === trimmed)
  if (exact) return { status: 'answered', selection: exact }
  return { status: 'answered', text: trimmed }
}

export function questionMessageOptions(
  channelType: Message['channelType'],
  notification: string,
  options: readonly string[],
  actionToken: string
): SendMessageOptions | undefined {
  if (options.length === 0 || channelType === 'email') return undefined
  if (channelType === 'telegram') {
    return {
      telegramInlineKeyboard: [
        options.map((label, index) => ({
          text: label,
          callbackData: questionActionValue(index + 1, actionToken),
        })),
      ],
    }
  }
  if (channelType === 'slack') {
    return {
      slackBlocks: [
        { type: 'section', text: { type: 'plain_text', text: notification, emoji: false } },
        {
          type: 'actions',
          block_id: `ask_user_${actionToken}`,
          elements: options.map((label, index) => ({
            type: 'button' as const,
            action_id: `ask_user_${index + 1}`,
            text: { type: 'plain_text' as const, text: label },
            value: questionActionValue(index + 1, actionToken),
          })),
        },
      ],
    }
  }
  if (channelType === 'teams') {
    return {
      teamsActions: options.map((label, index) => ({
        title: label,
        value: questionActionValue(index + 1, actionToken),
      })),
    }
  }
  return undefined
}
