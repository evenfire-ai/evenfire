/**
 * Slack user mentions in a message's own text, for the verify route's thread
 * participation. Slack writes a user mention as `<@ID>` or, with a label, as
 * `<@ID|label>`; the label runs to the first `>`. `<!here>`, `<!channel>`,
 * `<!everyone>` and `<!subteam^...>` are not user mentions.
 *
 * `scanSlackMentions` has the same body as the reader's copy in
 * `workflow-approval-request-reader/src/slackMention.ts` (the two packages share
 * no code). Both apply one rule: a mention is read at every `<@`, overlapping
 * ones included; its id is the longest run of `A-Z0-9` after `<@`, so a longer
 * id that begins with the bot's id is another user; `>` after the id closes it,
 * `|` opens a label that the first later `>` closes, and anything else is no
 * mention. One table of cases (`tests/contracts/slack-mention-cases.json`) runs
 * against both copies.
 */

function isIdCharacter(code: number): boolean {
  // A-Z or 0-9: the characters of a Slack user id.
  return (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
}

/**
 * The first `>` at or after `from` in `text`, or -1. It remembers its last
 * answer: in a left-to-right scan `from` never decreases, so a remembered
 * position at or after `from` is still the answer and a remembered -1 is
 * final. Each character is passed by `indexOf('>')` at most once per scan.
 */
function labelCloseCursor(text: string): (from: number) => number {
  let close = -2
  return from => {
    if (close === -1 || close >= from) return close
    close = text.indexOf('>', from)
    return close
  }
}

/** The user id of the mention that starts at `index`, or null when none starts there. */
function mentionIdAt(
  text: string,
  index: number,
  closeAt: (from: number) => number
): string | null {
  if (!text.startsWith('<@', index)) return null
  let end = index + 2
  while (end < text.length && isIdCharacter(text.charCodeAt(end))) end += 1
  if (end === index + 2) return null
  const next = text.charAt(end)
  if (next === '>') return text.slice(index + 2, end)
  if (next !== '|') return null
  return closeAt(end + 1) === -1 ? null : text.slice(index + 2, end)
}

/**
 * One left-to-right scan of the user mentions of `text`, linear in its length.
 * `otherIds`: the distinct mentioned ids other than `ownId`, in order of first
 * appearance, at most `otherIdLimit`. `ownMentioned`: whether `ownId` is
 * mentioned anywhere; false when `ownId` is null. The scan stops early only
 * when `otherIds` holds `otherIdLimit` ids and `ownMentioned` can no longer
 * change.
 */
export function scanSlackMentions(
  text: string,
  ownId: string | null,
  otherIdLimit: number
): { ownMentioned: boolean; otherIds: string[] } {
  const otherIds: string[] = []
  const seen = new Set<string>()
  let ownMentioned = false
  const closeAt = labelCloseCursor(text)
  for (let index = text.indexOf('<@'); index !== -1; index = text.indexOf('<@', index + 1)) {
    if (otherIds.length === otherIdLimit && (ownId === null || ownMentioned)) break
    const id = mentionIdAt(text, index, closeAt)
    if (id === null) continue
    if (id === ownId) {
      ownMentioned = true
    } else if (otherIds.length < otherIdLimit && !seen.has(id)) {
      seen.add(id)
      otherIds.push(id)
    }
  }
  return { ownMentioned, otherIds }
}

/** The distinct user ids mentioned in `text`, in order of first appearance. */
export function slackMentionedUserIds(text: string): string[] {
  const ids: string[] = []
  for (let index = text.indexOf('<@'); index !== -1; index = text.indexOf('<@', index + 1)) {
    const id = mentionIdAt(text, index, labelCloseCursor(text))
    if (id !== null && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** True when `text` mentions `botUserId`, in any position. */
export function slackTextMentionsUser(text: string, botUserId: string): boolean {
  return slackMentionedUserIds(text).includes(botUserId)
}
