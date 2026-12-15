/**
 * Slack writes a user mention as `<@ID>` or, with a label, as `<@ID|label>`. These
 * helpers match the mention of one bot user id in both forms. They compare strings and
 * build no RegExp from the id. The label runs to the first `>`.
 */

/**
 * The length of the mention of `botUserId` that starts at `index` in `text`: `<@ID>` or
 * `<@ID|label>`. Zero when no mention of that id starts there; a longer id that begins
 * with `botUserId` is another user.
 */
export function ownMentionLengthAt(text: string, index: number, botUserId: string): number {
  const opening = `<@${botUserId}`
  if (!text.startsWith(opening, index)) return 0
  const after = index + opening.length
  const next = text.charAt(after)
  if (next === '>') return after + 1 - index
  if (next !== '|') return 0
  const close = text.indexOf('>', after + 1)
  return close === -1 ? 0 : close + 1 - index
}

/** True when `text` starts with the bot's mention, followed by whitespace or the end. */
export function startsWithOwnMention(text: string, botUserId: string): boolean {
  const length = ownMentionLengthAt(text, 0, botUserId)
  if (length === 0) return false
  return text.length === length || /\s/.test(text.charAt(length))
}

/** `text` without a leading mention of the bot, untrimmed; `text` itself when it has none. */
export function withoutLeadingOwnMention(text: string, botUserId: string): string {
  const length = ownMentionLengthAt(text, 0, botUserId)
  return length === 0 ? text : text.slice(length)
}

/** `text` with every mention of the bot replaced by one space. Other mentions stay. */
export function withoutOwnMentions(text: string, botUserId: string): string {
  let result = ''
  let index = 0
  while (index < text.length) {
    const length = ownMentionLengthAt(text, index, botUserId)
    if (length > 0) {
      result += ' '
      index += length
    } else {
      result += text.charAt(index)
      index += 1
    }
  }
  return result
}

/** True when `text` contains a mention of the bot, in any position. */
export function mentionsOwnBot(text: string, botUserId: string): boolean {
  const opening = `<@${botUserId}`
  for (let index = text.indexOf(opening); index !== -1; index = text.indexOf(opening, index + 1)) {
    if (ownMentionLengthAt(text, index, botUserId) > 0) return true
  }
  return false
}

/** A RegExp source that matches a mention of any user, with or without a label. */
export const SLACK_ANY_MENTION_SOURCE = '<@[A-Z0-9]+(?:\\|[^>]*)?>'

/**
 * The distinct user ids `text` mentions (`<@ID>` or `<@ID|label>`), in order of first
 * appearance. `<!here>`, `<!channel>` and user-group mentions (`<!subteam^…>`) are not
 * user mentions and are not listed.
 */
export function mentionedUserIds(text: string): string[] {
  const ids: string[] = []
  for (const match of text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)) {
    const id = match[1]!
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}
