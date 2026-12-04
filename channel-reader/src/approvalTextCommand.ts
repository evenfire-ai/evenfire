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
 * The reply to a typed approval command in a Telegram group or supergroup that
 * names no bot. `botUsername` is the receiving bot's username without the @.
 */
export function telegramGroupApprovalCommandNotice(botUsername: string): string {
  const { approve, deny } = telegramGroupApprovalCommands(botUsername)
  return `In a group, approval commands must name this bot: send ${approve} or ${deny}, with no space before the @, or use the buttons on the approval message.`
}
