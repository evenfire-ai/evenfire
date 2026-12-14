/**
 * Slack text limits that decide how a reply is delivered.
 *
 * An answer is sent as Markdown in one `markdown` block per message. Slack
 * caps the Markdown of a message at 12,000 characters, so an answer is cut
 * into pieces of at most that length. Each message also carries a plain `text`,
 * which Slack shows where it renders no blocks; `chat.update` rejects one over
 * 4,000 characters with `msg_too_long`, so it is cut there. A fenced block that
 * cannot fit in a piece is left whole and uploaded as a snippet.
 *
 * Slack reads `&`, `<` and `>` in message text as control characters
 * (`<!channel>`, `<@U…>`, `<url|label>`), so both strings are sent with those
 * three escaped, and the limits apply to the escaped length. A snippet is
 * uploaded as a file and keeps the raw text.
 */
export const SLACK_MARKDOWN_TEXT_LIMIT = 12_000
export const SLACK_CHAT_UPDATE_TEXT_LIMIT = 4_000
export const SLACK_CHAT_POST_TEXT_LIMIT = 40_000
export const SLACK_SECTION_TEXT_LIMIT = 3_000
const SLACK_FOLLOWUP_MESSAGE_CAP = 8

/**
 * One piece of an answer. `markdown` and `text` are escaped for Slack, and
 * `text` is the start of the same piece. A `snippet` text is the raw answer text.
 */
export type SlackReplyPiece =
  | { kind: 'message'; markdown: string; text: string }
  | { kind: 'snippet'; filename: string; text: string }

/**
 * The text a run ends with when it has no answer, on every channel.
 * `retryable` says whether the same request can work later; an absent value (an
 * older Host) counts as false. The cause is never in the text: log it.
 */
export function runErrorText(retryable: boolean | undefined): string {
  return retryable
    ? "⚠️ Sorry, I couldn't finish this request because of a temporary problem. Please try again."
    : "⚠️ Sorry, I couldn't finish this request. If it keeps happening, contact your admin."
}

/**
 * The run error text with a reason. `reason` is cut to 180 characters, then
 * escaped for Slack. Slack callers pass any reason; the timeout text (`'timed out'`) also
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
 * Joining the pieces with '' restores `text`, except for a blank piece that
 * `absorbBlankPieces` had to drop.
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
  return absorbBlankPieces(chunks, limit)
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
 * Fold it into the piece before it, or else into the one after it, so join('')
 * still restores `text`. Where it would take that neighbour over `limit` as
 * sent it is dropped: only blank space is lost. An oversize fence takes any
 * blank piece, because it is uploaded as a file.
 */
function absorbBlankPieces(chunks: string[], limit: number): string[] {
  const takes = (piece: string, blank: string): boolean =>
    sentLength(piece) > limit || sentLength(piece) + sentLength(blank) <= limit
  const out: string[] = []
  let blank = ''
  for (const chunk of chunks) {
    if (chunk.trim().length === 0) {
      const previous = out.at(-1)
      if (blank === '' && previous !== undefined && takes(previous, chunk)) {
        out[out.length - 1] = previous + chunk
      } else {
        blank += chunk
      }
      continue
    }
    out.push(takes(chunk, blank) ? blank + chunk : chunk)
    blank = ''
  }
  return out
}

/**
 * Plan the delivery of raw answer `text`: the pieces to send, in order. The
 * split, the message-or-snippet decision and the follow-up cap all work on the
 * raw pieces; the messages are escaped last, and snippet texts stay raw. The
 * first message is not a follow-up, so it does not count towards the cap.
 */
export function planSlackReply(text: string): SlackReplyPiece[] {
  const pieces = splitSlackText(text, SLACK_MARKDOWN_TEXT_LIMIT)
    .filter(piece => piece.length > 0)
    .map(
      (piece, index): RawPiece =>
        sentLength(piece) <= SLACK_MARKDOWN_TEXT_LIMIT
          ? { kind: 'message', text: piece }
          : { kind: 'snippet', filename: `reply-part-${index + 1}.txt`, text: piece }
    )
  const opening = pieces[0]?.kind === 'message' ? 1 : 0
  return [...pieces.slice(0, opening), ...capFollowUps(pieces.slice(opening))].map(piece =>
    piece.kind === 'snippet'
      ? piece
      : {
          kind: 'message',
          markdown: escapeSlackText(piece.text),
          text: escapeSlackText(
            piece.text.slice(
              0,
              codePointCut(piece.text, sentPrefixEnd(piece.text, SLACK_CHAT_UPDATE_TEXT_LIMIT))
            )
          ),
        }
  )
}

type RawPiece =
  | { kind: 'message'; text: string }
  | { kind: 'snippet'; filename: string; text: string }

function capFollowUps(followUps: RawPiece[]): RawPiece[] {
  const kept: RawPiece[] = []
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
