/**
 * Slack writes a user mention as `<@ID>` or, with a label, as `<@ID|label>`. These
 * helpers read mentions in both forms. They compare strings and build no RegExp from an
 * id. The label runs to the first `>`.
 *
 * `scanSlackMentions` has the same body as control-api's copy
 * (`control-api/src/services/slackMentionParser.ts`); the two packages share no code.
 * The shared table `tests/contracts/slack-mention-cases.json` runs against both copies.
 *
 * A function that reads mentions at more than one index builds the `<@ID` opening once
 * per call and takes every label close from one close cursor, so a text sent before
 * authentication (`slackOpensThread` in `server.ts`) is read in time linear in its length.
 */

/** The first `>` at or after `from`, or -1 when there is none. */
type LabelCloseAt = (from: number) => number

/**
 * A close cursor over `text`: it remembers its last answer and the position it searched
 * from. In a left-to-right scan `from` never decreases, so a remembered `>` at or after
 * `from`, or a remembered "none", is the answer without a new search, and each character
 * is passed by `indexOf` at most once per scan. Any other `from` is searched again, so the
 * answer is right for every call order.
 */
function labelCloseCursor(text: string): LabelCloseAt {
  let searchedFrom = -1
  let found = -1
  return from => {
    if (searchedFrom !== -1 && from >= searchedFrom && (found === -1 || from <= found)) {
      return found
    }
    searchedFrom = from
    found = text.indexOf('>', from)
    return found
  }
}

/**
 * The length of the mention whose opening (`<@` and the id) starts at `index`:
 * `<@ID>` or `<@ID|label>`. Zero when the opening is not there, or when it is followed by
 * anything but `>` or a `|` with a later `>` (a longer id that begins with the id is
 * another user).
 */
function ownMentionLengthWith(
  text: string,
  index: number,
  opening: string,
  closeAt: LabelCloseAt
): number {
  if (!text.startsWith(opening, index)) return 0
  const after = index + opening.length
  const next = text.charAt(after)
  if (next === '>') return after + 1 - index
  if (next !== '|') return 0
  const close = closeAt(after + 1)
  return close === -1 ? 0 : close + 1 - index
}

/**
 * The length of the mention of `botUserId` that starts at `index` in `text`: `<@ID>` or
 * `<@ID|label>`. Zero when no mention of that id starts there; a longer id that begins
 * with `botUserId` is another user.
 */
export function ownMentionLengthAt(text: string, index: number, botUserId: string): number {
  return ownMentionLengthWith(text, index, `<@${botUserId}`, labelCloseCursor(text))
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
  const opening = `<@${botUserId}`
  const closeAt = labelCloseCursor(text)
  let result = ''
  let index = 0
  while (index < text.length) {
    const length = ownMentionLengthWith(text, index, opening, closeAt)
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
  const closeAt = labelCloseCursor(text)
  for (let index = text.indexOf(opening); index !== -1; index = text.indexOf(opening, index + 1)) {
    if (ownMentionLengthWith(text, index, opening, closeAt) > 0) return true
  }
  return false
}

/** A RegExp source that matches a mention of any user, with or without a label. */
export const SLACK_ANY_MENTION_SOURCE = '<@[A-Z0-9]+(?:\\|[^>]*)?>'

function isIdCharacter(code: number): boolean {
  // A-Z or 0-9: the characters of a Slack user id.
  return (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
}

/**
 * The user id of the mention that starts at `index`, or null when none starts there:
 * `<@`, the longest run of `A-Z0-9` (at least one character), then `>`, or `|` and a
 * later `>`.
 */
function mentionIdAt(text: string, index: number, closeAt: LabelCloseAt): string | null {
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
 * The user mentions of `text`, read at every `<@` (overlapping reads included).
 * `otherIds`: the distinct mentioned ids other than `ownId`, in order of first
 * appearance, at most `otherIdLimit`. `ownMentioned`: whether `ownId` is mentioned
 * anywhere; false for a null `ownId`. The scan stops early only when `otherIds` holds
 * `otherIdLimit` ids and `ownMentioned` can no longer change. `<!here>`, `<!channel>` and
 * user-group mentions (`<!subteam^…>`) are not user mentions.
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
