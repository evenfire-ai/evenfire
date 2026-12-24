import { isWorkflowApprovalDecisionCommand } from './channels/base'

export type ToolApprovalDecision = '/approve' | '/approve always' | '/deny'

/** Text commands that decide the pending tool approval, compared trimmed and lower-cased. */
export const TOOL_APPROVAL_TEXT_COMMANDS: ReadonlySet<string> = new Set([
  '/approve',
  '/approve always',
  '/deny',
  '\\approve',
  '\\approve always',
  '\\deny',
])

/**
 * A typed approval command. `addressedUsername` is the lower-cased `@username`
 * suffix on the command word (`/approve@bot`), or null when there is none.
 * `leadingOwnMention` is true when the text started with a mention of the
 * receiving bot (`@bot /approve`).
 */
export type ApprovalTextCommand = {
  kind: 'tool' | 'workflow'
  toolDecision: ToolApprovalDecision | null
  addressedUsername: string | null
  leadingOwnMention: boolean
}

const LEADING_MENTION_RE = /^@([a-z0-9_]{3,64})\s+/i
const APPROVAL_COMMAND_RE = /^([\\/](?:approve|deny))(?:@([a-z0-9_]{3,64}))?((?:\s[\s\S]*)?)$/i

/**
 * Classify a typed approval command. A leading mention of `ownBotUsername` is
 * removed first (the rule of contentWithoutAddressedBotMention), then an
 * `@username` suffix on the command word is set aside; what remains must be a
 * tool command (`/approve`, `/approve always`, `/deny`, or with a backslash)
 * or a workflow decision (`/approve <recipe>`, `/deny <recipe>`). Returns null
 * for every other text. `ownBotUsername` is null when the receiving bot's
 * username is unknown.
 */
export function parseApprovalTextCommand(
  content: string,
  ownBotUsername: string | null
): ApprovalTextCommand | null {
  let text = content.trim()
  let leadingOwnMention = false
  const own = ownBotUsername?.trim().replace(/^@/, '').toLowerCase() ?? ''
  if (own) {
    const mention = LEADING_MENTION_RE.exec(text)
    if (mention?.[1]?.toLowerCase() === own) {
      text = text.slice(mention[0].length).trim()
      leadingOwnMention = true
    }
  }

  const match = APPROVAL_COMMAND_RE.exec(text)
  if (!match) return null
  const canonical = `${match[1]}${match[3] ?? ''}`
  const addressedUsername = match[2] ? match[2].toLowerCase() : null
  const normalized = canonical.trim().toLowerCase()
  if (TOOL_APPROVAL_TEXT_COMMANDS.has(normalized)) {
    return {
      kind: 'tool',
      toolDecision: normalized.replace(/^\\/, '/') as ToolApprovalDecision,
      addressedUsername,
      leadingOwnMention,
    }
  }
  if (isWorkflowApprovalDecisionCommand(canonical)) {
    return { kind: 'workflow', toolDecision: null, addressedUsername, leadingOwnMention }
  }
  return null
}

/**
 * The approve and deny commands that name one bot in a Telegram group or
 * supergroup: the command word with the bot's `@username` suffix and no space
 * before the @. `botUsername` is the bot's username without the @. Every group
 * sentence that teaches a command is built from these two strings.
 */
export function telegramGroupApprovalCommands(botUsername: string): {
  approve: string
  deny: string
} {
  return { approve: `/approve@${botUsername}`, deny: `/deny@${botUsername}` }
}

/**
 * The sentences a Telegram group or supergroup approval prompt ends with.
 * mcp-host writes the same text (telegramGroupToolSentence,
 * telegramGroupWorkflowSentence and APPROVAL_BUTTONS_ONLY_SENTENCE in
 * mcp-host/src/agent/stateMachine.ts); tests/contracts/telegram-group-approval-sentences.json
 * pins it for both packages.
 */
export function telegramGroupToolApprovalSentence(botUsername: string): string {
  const { approve, deny } = telegramGroupApprovalCommands(botUsername)
  return `Send ${approve} or ${deny}, or use the buttons.`
}

export function telegramGroupWorkflowApprovalSentence(botUsername: string): string {
  const { approve, deny } = telegramGroupApprovalCommands(botUsername)
  return `Send ${approve} to continue or ${deny} to cancel, or use the buttons.`
}

/**
 * For a Telegram group whose bot username is unknown, a Teams shared conversation and a
 * Slack conversation other than a 1:1 direct message.
 */
export const APPROVAL_BUTTONS_ONLY_SENTENCE = 'Use the approval buttons to continue or cancel.'

/** The username in the last `/deny@<username>` of a text, when no @ follows it. */
const TRAILING_GROUP_DENY_USERNAME_RE = /\/deny@([a-z0-9_]{3,64})(?![a-z0-9_])[^@]*$/i

/**
 * An approval prompt for the bot that posts it. mcp-host builds one prompt per
 * task, for the bot that received the message that started the task, and sends
 * the same text to every bot of the same Telegram group that attaches to that
 * task. When `notification` ends with the tool or the workflow group sentence
 * for another bot, that sentence is replaced with the same sentence for
 * `receivingBotUsername`, or with the buttons-only sentence when the receiving
 * bot's username is not known (null). Only that trailing sentence changes, and
 * only when it is the whole tail of the text and starts the text or follows
 * whitespace; any other text, a sentence for the receiving bot included, is
 * returned unchanged.
 */
export function telegramGroupPromptForReceivingBot(
  notification: string,
  receivingBotUsername: string | null
): string {
  const named = TRAILING_GROUP_DENY_USERNAME_RE.exec(notification)?.[1]
  if (!named) return notification
  const own = receivingBotUsername?.trim().replace(/^@/, '') ?? ''
  if (own && own.toLowerCase() === named.toLowerCase()) return notification
  const forms = [
    [telegramGroupToolApprovalSentence(named), telegramGroupToolApprovalSentence],
    [telegramGroupWorkflowApprovalSentence(named), telegramGroupWorkflowApprovalSentence],
  ] as const
  for (const [sentence, build] of forms) {
    if (!notification.endsWith(sentence)) continue
    const head = notification.slice(0, notification.length - sentence.length)
    if (head !== '' && !/\s$/.test(head)) continue
    return `${head}${own ? build(own) : APPROVAL_BUTTONS_ONLY_SENTENCE}`
  }
  return notification
}

/**
 * The reply to a typed approval command in a Telegram group or supergroup that
 * names no bot. `botUsername` is the receiving bot's username without the @.
 */
export function telegramGroupApprovalCommandNotice(botUsername: string): string {
  const { approve, deny } = telegramGroupApprovalCommands(botUsername)
  return `In a group, approval commands must name this bot: send ${approve} or ${deny}, with no space before the @, or use the buttons on the approval message.`
}
