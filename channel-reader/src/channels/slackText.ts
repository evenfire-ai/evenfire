/**
 * Slack text limits that decide how a reply is delivered.
 *
 * `chat.update` rejects text over 4,000 characters with `msg_too_long`.
 * `chat.postMessage` accepts up to 40,000 characters and may split anything
 * longer than about 4,000 on its own, including through the middle of a code
 * fence. A Block Kit section is capped at 3,000 characters. Replies stay on
 * the plain `text` field and are packed under the update limit so Slack never
 * has to split them. A fenced block that cannot fit is left whole and uploaded
 * as a snippet.
 *
 * Slack reads `&`, `<` and `>` in message text as control characters
 * (`<!channel>`, `<@U…>`, `<url|label>`), so message text is sent with those
 * three escaped, and the limit applies to the escaped length. A snippet is
 * uploaded as a file and keeps the raw text.
 */
export const SLACK_CHAT_UPDATE_TEXT_LIMIT = 4_000
export const SLACK_CHAT_POST_TEXT_LIMIT = 40_000
export const SLACK_SECTION_TEXT_LIMIT = 3_000
const SLACK_FOLLOWUP_MESSAGE_CAP = 8

const ANSWER_CONTINUES =
  'The answer is too long for one Slack edit. The rest is in the following message.'

/** A `message` text is escaped for Slack; a `snippet` text is the raw answer text. */
export type SlackFollowUp =
  | { kind: 'message'; text: string }
  | { kind: 'snippet'; filename: string; text: string }

export interface SlackReplyPlan {
  /** Escaped for Slack, and always short enough for `chat.update`. */
  acknowledgement: string
  /** True when `acknowledgement` is a stand-in and the real text starts in `followUps`. */
  acknowledgementIsPlaceholder: boolean
  followUps: SlackFollowUp[]
}

/**
 * The run error text. `reason` is cut to 180 characters, then escaped for
 * Slack. Slack callers pass any reason; the timeout text (`'timed out'`) also
 * goes to Teams and Telegram and has no escapable character.
 */
export function channelRunErrorText(reason: string): string {
  const clean = reason.replace(/\s+/g, ' ').trim().slice(0, 180) || 'unknown error'
  return `⚠️ Sorry, I couldn't finish this request (${escapeSlackText(clean)}). Try again or ask for a shorter answer.`
}

/**
 * Split raw `text` on paragraph, line, or word boundaries.
 * Every piece is measured by its sent length (`sentLength`), so a cut never
 * falls inside an escaped entity and no piece grows past `limit` once escaped.
 * A fenced code block is never cut. When the fence itself is longer than
 * `limit` as sent, it is returned as its own piece.
 * Joining the pieces with '' restores `text`.
 */
export function splitSlackText(text: string, limit: number): string[] {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('Slack text limit must be a positive integer')
  }
  if (sentLength(text) <= limit) return [text]

  const chunks: string[] = []
  let current = ''
  let currentSent = 0
  const append = (piece: string) => {
    current += piece
    currentSent += sentLength(piece)
  }
  const emit = () => {
    if (current.length === 0) return
    chunks.push(current)
    current = ''
    currentSent = 0
  }

  for (const token of tokenize(text)) {
    if (token.code) {
      const tokenSent = sentLength(token.text)
      if (tokenSent > limit) {
        emit()
        chunks.push(token.text)
        continue
      }
      if (current.length > 0 && currentSent + tokenSent > limit) emit()
      append(token.text)
      continue
    }

    let rest = token.text
    while (rest.length > 0) {
      const room = limit - currentSent
      if (room <= 0) {
        emit()
        continue
      }
      if (sentLength(rest) <= room) {
        append(rest)
        break
      }
      const splitAt = findBoundary(rest, sentPrefixEnd(rest, room))
      if (splitAt <= 0) {
        if (current.length > 0) {
          emit()
          continue
        }
        const cut = Math.max(1, codePointCut(rest, sentPrefixEnd(rest, limit)))
        chunks.push(rest.slice(0, cut))
        rest = rest.slice(cut)
        continue
      }
      append(rest.slice(0, splitAt))
      rest = rest.slice(splitAt)
      emit()
    }
  }
  emit()
  return absorbBlankPieces(chunks)
}

/**
 * Escape the three characters Slack reads as control characters in message
 * text. `&` goes first so the entities written for `<` and `>` stay intact.
 */
function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** The length of raw `text` once it is escaped for a Slack message. */
function sentLength(text: string): number {
  return escapeSlackText(text).length
}

/** The length of the longest prefix of raw `text` whose sent length is at most `budget`. */
function sentPrefixEnd(text: string, budget: number): number {
  let used = 0
  for (let index = 0; index < text.length; index += 1) {
    used += sentLength(text[index]!)
    if (used > budget) return index
  }
  return text.length
}

/**
 * A whitespace-only piece cannot be posted: Slack treats it as an empty
 * message, and the delivery then stops before the rest of the answer.
 * Fold that separator into a neighbour so join('') still restores `text`.
 */
function absorbBlankPieces(chunks: string[]): string[] {
  const out: string[] = []
  let leading = ''
  for (const chunk of chunks) {
    if (chunk.length === 0) continue
    if (chunk.trim().length === 0) {
      if (out.length === 0) leading += chunk
      else out[out.length - 1] += chunk
      continue
    }
    out.push(leading + chunk)
    leading = ''
  }
  if (leading.length > 0) {
    if (out.length === 0) out.push(leading)
    else out[out.length - 1] += leading
  }
  return out
}

/**
 * Plan the delivery of raw answer `text`. The split, the message-or-snippet
 * decision and the follow-up cap all work on the raw pieces; the
 * acknowledgement and the message texts are escaped last, and snippet texts
 * stay raw.
 */
export function planSlackReply(text: string): SlackReplyPlan {
  const pieces = splitSlackText(text, SLACK_CHAT_UPDATE_TEXT_LIMIT).filter(
    piece => piece.length > 0
  )
  if (pieces.length === 0) {
    return { acknowledgement: '', acknowledgementIsPlaceholder: false, followUps: [] }
  }

  const asFollowUp = (piece: string, index: number): SlackFollowUp =>
    sentLength(piece) <= SLACK_CHAT_UPDATE_TEXT_LIMIT
      ? { kind: 'message', text: piece }
      : { kind: 'snippet', filename: `reply-part-${index + 1}.txt`, text: piece }

  const first = pieces[0]!
  if (sentLength(first) <= SLACK_CHAT_UPDATE_TEXT_LIMIT) {
    return {
      acknowledgement: escapeSlackText(first),
      acknowledgementIsPlaceholder: false,
      followUps: escapeMessages(
        capFollowUps(pieces.slice(1).map((piece, index) => asFollowUp(piece, index + 1)))
      ),
    }
  }
  return {
    acknowledgement: ANSWER_CONTINUES,
    acknowledgementIsPlaceholder: true,
    followUps: escapeMessages(capFollowUps(pieces.map((piece, index) => asFollowUp(piece, index)))),
  }
}

function escapeMessages(followUps: SlackFollowUp[]): SlackFollowUp[] {
  return followUps.map(part =>
    part.kind === 'message' ? { kind: 'message', text: escapeSlackText(part.text) } : part
  )
}

function capFollowUps(followUps: SlackFollowUp[]): SlackFollowUp[] {
  const kept: SlackFollowUp[] = []
  const rest: string[] = []
  let messages = 0
  for (const part of followUps) {
    if (rest.length > 0 || (part.kind === 'message' && messages >= SLACK_FOLLOWUP_MESSAGE_CAP)) {
      rest.push(part.text)
      continue
    }
    if (part.kind === 'message') messages += 1
    kept.push(part)
  }
  if (rest.length > 0) {
    kept.push({ kind: 'snippet', filename: 'reply-rest.txt', text: rest.join('') })
  }
  return kept
}

function codePointCut(text: string, index: number): number {
  if (index <= 0) return Math.min(1, text.length)
  if (index >= text.length) return text.length
  const previous = text.charCodeAt(index - 1)
  const next = text.charCodeAt(index)
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return index - 1
  }
  return index
}

function findBoundary(text: string, windowEnd: number): number {
  const window = text.slice(0, windowEnd)
  const paragraph = window.lastIndexOf('\n\n')
  if (paragraph > 0) return paragraph
  const line = window.lastIndexOf('\n')
  if (line > 0) return line
  const word = window.lastIndexOf(' ')
  if (word > 0) return word
  return -1
}

function tokenize(text: string): Array<{ code: boolean; text: string }> {
  const tokens: Array<{ code: boolean; text: string }> = []
  let cursor = 0
  for (const span of fenceSpans(text)) {
    if (span.start > cursor) tokens.push({ code: false, text: text.slice(cursor, span.start) })
    tokens.push({ code: true, text: text.slice(span.start, span.end) })
    cursor = span.end
  }
  if (cursor < text.length) tokens.push({ code: false, text: text.slice(cursor) })
  return tokens
}

function fenceSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  let offset = 0
  let open: { char: string; length: number; start: number } | null = null
  while (offset <= text.length) {
    const nextBreak = text.indexOf('\n', offset)
    const lineEnd = nextBreak === -1 ? text.length : nextBreak
    const line = text.slice(offset, lineEnd)
    if (open && fenceCloses(line, open)) {
      spans.push({ start: open.start, end: nextBreak === -1 ? lineEnd : nextBreak + 1 })
      open = null
    } else if (!open) {
      const marker = fenceOpens(line)
      if (marker) open = { ...marker, start: offset }
    }
    if (nextBreak === -1) break
    offset = nextBreak + 1
  }
  if (open) spans.push({ start: open.start, end: text.length })
  return spans
}

function fenceOpens(line: string): { char: string; length: number } | null {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return null
  const token = match[2]!
  const info = match[3] ?? ''
  if (token.startsWith('`') && info.includes('`')) return null
  return { char: token[0]!, length: token.length }
}

function fenceCloses(line: string, open: { char: string; length: number }): boolean {
  const match = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (!match) return false
  const token = match[2]!
  return token.startsWith(open.char) && token.length >= open.length
}
