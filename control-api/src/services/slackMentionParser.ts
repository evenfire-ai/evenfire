/**
 * Slack user mentions in a message's own text, for the verify route's thread
 * participation. Slack writes a user mention as `<@ID>` or, with a label, as
 * `<@ID|label>`; the label runs to the first `>`. `<!here>`, `<!channel>`,
 * `<!everyone>` and `<!subteam^...>` are not user mentions.
 *
 * The rules match the reader's `workflow-approval-request-reader/src/slackMention.ts`
 * (`ownMentionLengthAt`, `mentionsOwnBot`): a mention is read at every `<@`,
 * overlapping ones included, and a longer id that begins with the bot's id is
 * another user. One table of cases runs against both.
 */

function isIdCharacter(code: number): boolean {
  // A-Z or 0-9: the characters of a Slack user id.
  return (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
}

/** The user id of the mention that starts at `index`, or null when none starts there. */
function mentionIdAt(text: string, index: number): string | null {
  if (!text.startsWith('<@', index)) return null
  let end = index + 2
  while (end < text.length && isIdCharacter(text.charCodeAt(end))) end += 1
  if (end === index + 2) return null
  const next = text.charAt(end)
  if (next === '>') return text.slice(index + 2, end)
  if (next !== '|') return null
  return text.indexOf('>', end + 1) === -1 ? null : text.slice(index + 2, end)
}

/** The distinct user ids mentioned in `text`, in order of first appearance. */
export function slackMentionedUserIds(text: string): string[] {
  const ids: string[] = []
  for (let index = text.indexOf('<@'); index !== -1; index = text.indexOf('<@', index + 1)) {
    const id = mentionIdAt(text, index)
    if (id !== null && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** True when `text` mentions `botUserId`, in any position. */
export function slackTextMentionsUser(text: string, botUserId: string): boolean {
  return slackMentionedUserIds(text).includes(botUserId)
}
