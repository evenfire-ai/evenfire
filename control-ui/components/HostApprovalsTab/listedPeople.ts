/**
 * The Modes and channels card's "Listed people" text area (spec section 6.2):
 * one ID per line, written to `channels.<type>.approvers`.
 */
import type { MessagingChannel } from '@lib/approvalEffective'
import { LISTED_ID_HINTS, LISTED_ID_REPEAT_ERROR, LISTED_ID_SPACES_ERROR } from './constants'

/**
 * Whitespace, or a Unicode format, separator, control or default-ignorable
 * character (spec section 6.2). U+2800 (braille blank, category So) is in
 * none of those and stays allowed.
 */
const SPACE_OR_INVISIBLE = /[\s\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u

function isAscii(entry: string): boolean {
  for (const char of entry) {
    if ((char.codePointAt(0) ?? 0) > 0x7f) return false
  }
  return true
}

/**
 * Whether an entry looks like the channel's ID form: digits for Telegram, a
 * `U` or `W` member ID for Slack, an address with `@` for email, and no
 * character outside ASCII for Teams (Telegram's and Slack's forms are ASCII).
 */
const LOOKS_LIKE_ID: Record<MessagingChannel, (entry: string) => boolean> = {
  telegram: entry => /^[0-9]+$/.test(entry),
  slack: entry => /^[UW][A-Z0-9]+$/.test(entry),
  teams: isAscii,
  email: entry => entry.includes('@'),
}

export type ListedPeople = {
  /** Every line that is not blank, as typed, in order; repeats included. */
  entries: string[]
  /** Block Save for a list the admin changed. `line` counts from 1 over every line, blank ones too. */
  errors: Array<{ line: number; message: string }>
  /** Do not block Save. */
  hints: Array<{ line: number; message: string }>
}

/**
 * Splits the text into entries. A blank line (empty, or whitespace only) is
 * dropped; every other line is an entry as typed, never trimmed. An entry with
 * whitespace or an invisible character, and each repeat of an earlier entry,
 * get an error; an entry that does not look like the channel's ID form gets
 * a hint. Whether an error blocks Save is the card's call: only a list the
 * admin changed is validated.
 */
export function parseListedPeople(text: string, channel: MessagingChannel): ListedPeople {
  const result: ListedPeople = { entries: [], errors: [], hints: [] }
  const seen = new Set<string>()
  text.split(/\r?\n/).forEach((entry, index) => {
    if (entry.trim() === '') return
    const line = index + 1
    result.entries.push(entry)
    if (SPACE_OR_INVISIBLE.test(entry)) {
      result.errors.push({ line, message: LISTED_ID_SPACES_ERROR })
    }
    if (seen.has(entry)) result.errors.push({ line, message: LISTED_ID_REPEAT_ERROR })
    seen.add(entry)
    if (!LOOKS_LIKE_ID[channel](entry))
      result.hints.push({ line, message: LISTED_ID_HINTS[channel] })
  })
  return result
}
