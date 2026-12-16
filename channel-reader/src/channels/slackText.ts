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
 * (`<!channel>`, `<@U…>`, `<url|label>`). The plain `text` is sent with those
 * three escaped. The Markdown sends them raw, because Slack shows an entity as
 * its code inside a code span or a fence. Link syntax outside code is rewritten
 * first (`normalizeSlackLinks`) as `label (url)` for readability, without
 * rewriting the label recursively. Every message piece is then made inert by
 * `inertLinks` and `inertMentions`: a word joiner after link syntax the rewrite
 * left, and after the `<` of each mention, so no live link or mention survives
 * whatever the rewrite missed and every URL stays visible as text. Each limit
 * applies to its own string as it is sent. A snippet is uploaded as a file and
 * keeps the normalized text unescaped.
 */
export const SLACK_MARKDOWN_TEXT_LIMIT = 12_000
export const SLACK_CHAT_UPDATE_TEXT_LIMIT = 4_000
export const SLACK_CHAT_POST_TEXT_LIMIT = 40_000
export const SLACK_SECTION_TEXT_LIMIT = 3_000
const SLACK_FOLLOWUP_MESSAGE_CAP = 8

/**
 * A `<` that starts a user, channel or group mention in Markdown: `<@U…>`,
 * `<#C…>`, `<!here>`. `<!doctype`, `<!-- -->` and `<# ` start none. Slack
 * reads the upper-case `<!HERE>` as plain text.
 */
const MENTION_START = /<(?=@|#[A-Z0-9]|!(?!doctype\b)[a-z])/g
const LINK_CLOSE_START = /\](?=[(\[:])/g
const LINK_ANGLE_SCHEME = /<(?=(?:https?:|mailto:))/gi
const TEAMS_HTML_TAG_START = /<(?=[A-Za-z/!])/g
const WORD_JOINER = '\u2060'

/**
 * One piece of an answer. `markdown` is the normalized piece with its mentions
 * and any remaining link syntax made inert, and `text` is the start of the
 * same piece, escaped. A `snippet` text is the normalized answer text,
 * unescaped.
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
 * Split raw `text` on paragraph, line, or word boundaries.
 * Every piece is measured as the Markdown that is sent (`markdownLength`), so
 * no piece grows past `limit` once its mentions and link syntax are made inert.
 * A fenced code block is never cut. When the fence itself is longer than
 * `limit` as sent, it is returned as its own piece.
 * Joining the pieces with '' restores `text`, except for a blank piece that
 * `absorbBlankPieces` had to drop.
 */
export function splitSlackText(text: string, limit: number): string[] {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('Slack text limit must be a positive integer')
  }
  if (markdownLength(text) <= limit) return [text]

  const chunks: string[] = []
  let current = ''
  let currentSent = 0
  // What is appended to a non-empty `current` starts a new token, so it follows
  // a line break: no mention spans the two, and their lengths add up.
  const append = (piece: string) => {
    current += piece
    currentSent += markdownLength(piece)
  }
  const emit = () => {
    if (current.length === 0) return
    chunks.push(current)
    current = ''
    currentSent = 0
  }

  for (const token of tokenize(text)) {
    if (token.code) {
      const tokenSent = markdownLength(token.text)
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
      if (markdownLength(rest) <= room) {
        append(rest)
        break
      }
      const splitAt = findBoundary(rest, longestPrefixEnd(rest, room, markdownLength))
      if (splitAt <= 0) {
        if (current.length > 0) {
          emit()
          continue
        }
        const cut = Math.max(1, codePointCut(rest, longestPrefixEnd(rest, limit, markdownLength)))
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
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Put a word joiner after the `<` of every mention, so Slack shows it and
 * notifies nobody. It applies in code too, which needs no Markdown parser.
 */
function inertMentions(text: string): string {
  return text.replace(MENTION_START, `<${WORD_JOINER}`)
}

/**
 * Put a word joiner after link syntax that could still open a live link when
 * a client parses the Markdown: after `](`, `][` and `]:`, and after the `<`
 * of `http:`, `https:` and `mailto:` URLs (with or without `//`, any case).
 * No live link can survive whatever the readability rewrite
 * (`normalizeSlackLinks`) missed, and the URL stays visible as text. It parses
 * nothing and applies in code too, like `inertMentions`.
 */
export function inertLinks(text: string): string {
  return text
    .replace(LINK_CLOSE_START, `]${WORD_JOINER}`)
    .replace(LINK_ANGLE_SCHEME, `<${WORD_JOINER}`)
}

/**
 * Make Slack link syntax inert and also break every HTML tag start (`<` before
 * an ASCII letter, `/` or `!`) with a word joiner, for Teams, which renders
 * HTML such as `<a href="…">`. It parses nothing and applies in code too.
 */
export function inertTeamsMarkup(text: string): string {
  return inertLinks(text).replace(TEAMS_HTML_TAG_START, `<${WORD_JOINER}`)
}

/** The length of raw `text` as the Markdown of a message. */
function markdownLength(text: string): number {
  return inertMentions(inertLinks(text)).length
}

/** The length of raw `text` as the plain `text` of a message. */
function plainTextLength(text: string): number {
  return escapeSlackText(text).length
}

/**
 * The length of the longest prefix of raw `text` that `measure` puts at
 * `budget` or less. The prefix itself is measured, because a cut can end a
 * mention (`<` without its `@`) or make one (`<!doc` out of `<!doctype`).
 * Neither measure is ever shorter than the raw text, and neither goes down as
 * the prefix grows.
 */
function longestPrefixEnd(
  text: string,
  budget: number,
  measure: (prefix: string) => number
): number {
  let fits = 0
  let tooLong = Math.min(text.length, budget) + 1
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2)
    if (measure(text.slice(0, middle)) <= budget) fits = middle
    else tooLong = middle
  }
  return fits
}

/**
 * A whitespace-only piece cannot be posted: Slack treats it as an empty
 * message, and the delivery then stops before the rest of the answer.
 * Fold it into the piece before it, or else into the one after it, so join('')
 * still restores `text`. Where it would take that neighbour's Markdown over
 * `limit` as sent it is dropped: only blank space is lost. An oversize fence
 * takes any blank piece, because it is uploaded as a file.
 */
function absorbBlankPieces(chunks: string[], limit: number): string[] {
  const takes = (piece: string, blank: string): boolean =>
    markdownLength(piece) > limit || markdownLength(piece) + blank.length <= limit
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

const SLACK_LINK_SCHEMES = ['http://', 'https://', 'mailto:'] as const
/** A longer label is left as written and made inert by `inertLinks`. */
const MAX_SLACK_LINK_LABEL_LENGTH = 1_000
/** A longer destination is left as written and made inert by `inertLinks`. */
const MAX_SLACK_LINK_DEST_LENGTH = 2_048

/**
 * Rewrite Slack link syntax as `label (url)` for readability: `<dest|label>`
 * and `[label](dest)` become `label (dest)`, or `dest` when the label is empty
 * or equals the whole destination. Labels are used as written, trimmed, and are
 * no longer rewritten recursively; every message piece is then made inert by
 * `inertLinks`. Code fenced blocks and inline code spans are left alone, as are
 * autolinks, bare URLs and reference-style links. Destinations are copied
 * verbatim.
 */
export function normalizeSlackLinks(text: string): string {
  const spans = fenceSpans(text)
  if (spans.length === 0) return normalizeLinksSegment(text)
  let out = ''
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor) out += normalizeLinksSegment(text.slice(cursor, span.start))
    out += text.slice(span.start, span.end)
    cursor = span.end
  }
  if (cursor < text.length) out += normalizeLinksSegment(text.slice(cursor))
  return out
}

function normalizeLinksSegment(text: string): string {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    const char = text[i]!
    if (char === '`') {
      const runLength = backtickRunLength(text, i)
      const close = findClosingBacktickRun(text, i + runLength, runLength)
      if (close === -1) {
        out.push(text.slice(i, i + runLength))
        i += runLength
      } else {
        const end = close + runLength
        out.push(text.slice(i, end))
        i = end
      }
      continue
    }
    if (char === '<') {
      const form2 = parseSlackForm2(text, i)
      if (form2) {
        out.push(renderSlackLink(form2.dest, form2.label))
        i = form2.end
        continue
      }
    } else if (char === '[' && !isBackslashEscaped(text, i)) {
      const form1 = parseSlackForm1(text, i)
      if (form1) {
        out.push(renderSlackLink(form1.dest, form1.label))
        i = form1.end
        continue
      }
    } else if (char === '!' && !isBackslashEscaped(text, i) && text[i + 1] === '[') {
      const form1 = parseSlackForm1(text, i + 1)
      if (form1) {
        out.push(renderSlackLink(form1.dest, form1.label))
        i = form1.end
        continue
      }
    }
    out.push(char)
    i += 1
  }
  return out.join('')
}

function renderSlackLink(dest: string, label: string): string {
  const trimmed = label.trim()
  if (trimmed.length === 0 || trimmed === dest) return dest
  return `${trimmed} (${dest})`
}

function hasSlackScheme(text: string, start: number): boolean {
  return SLACK_LINK_SCHEMES.some(scheme => text.startsWith(scheme, start))
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char)
}

function isBackslashEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) backslashes += 1
  return backslashes % 2 === 1
}

function backtickRunLength(text: string, start: number): number {
  let end = start
  while (text[end] === '`') end += 1
  return end - start
}

function findClosingBacktickRun(text: string, start: number, length: number): number {
  let i = start
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1
      continue
    }
    const runStart = i
    i += backtickRunLength(text, i)
    if (i - runStart === length) return runStart
  }
  return -1
}

function parseSlackForm2(
  text: string,
  start: number
): { dest: string; label: string; end: number } | null {
  const destStart = start + 1
  if (!hasSlackScheme(text, destStart)) return null
  let i = destStart
  while (i < text.length) {
    const char = text[i]!
    if (char === '|') break
    if (char === '>' || isWhitespace(char)) return null
    i += 1
  }
  if (text[i] !== '|') return null
  const dest = text.slice(destStart, i)
  i += 1
  const labelStart = i
  while (i < text.length) {
    const char = text[i]!
    if (char === '>') return { dest, label: text.slice(labelStart, i), end: i + 1 }
    if (char === '<' || char === '\n' || char === '\r') return null
    i += 1
  }
  return null
}

function parseSlackForm1(
  text: string,
  open: number
): { dest: string; label: string; end: number } | null {
  let i = open + 1
  let depth = 1
  while (i < text.length) {
    if (i - open - 1 > MAX_SLACK_LINK_LABEL_LENGTH) return null
    const char = text[i]!
    if (char === '\n' || char === '\r') return null
    if (char === '\\') {
      const next = text[i + 1]
      if (next === undefined || next === '\n' || next === '\r') return null
      i += 2
      continue
    }
    if (char === '[') {
      depth += 1
    } else if (char === ']') {
      depth -= 1
      if (depth === 0) {
        if (text[i + 1] !== '(') return null
        const parsed = parseSlackForm1Dest(text, i + 2)
        if (!parsed) return null
        return { dest: parsed.dest, label: text.slice(open + 1, i), end: parsed.end }
      }
    }
    i += 1
  }
  return null
}

function parseSlackForm1Dest(text: string, start: number): { dest: string; end: number } | null {
  const first = text[start]
  if (first === undefined) return null
  if (first === '<') return parseSlackAngleDest(text, start)
  if (isWhitespace(first)) return null
  let i = start
  let depth = 1
  let dest = ''
  while (i < text.length) {
    if (dest.length > MAX_SLACK_LINK_DEST_LENGTH) return null
    const char = text[i]!
    if (char === '\\') {
      const next = text[i + 1]
      if (next === undefined || isWhitespace(next)) return null
      dest += char + next
      i += 2
      continue
    }
    if (char === '(') {
      depth += 1
      dest += char
      i += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      if (depth === 0) {
        if (dest.length === 0) return null
        return { dest, end: i + 1 }
      }
      dest += char
      i += 1
      continue
    }
    if (isWhitespace(char)) return parseSlackDestTitle(text, dest, i)
    dest += char
    i += 1
  }
  return null
}

function parseSlackDestTitle(
  text: string,
  dest: string,
  whitespaceStart: number
): { dest: string; end: number } | null {
  if (dest.length === 0) return null
  let i = whitespaceStart
  while (text[i] === ' ' || text[i] === '\t') i += 1
  if (i === whitespaceStart || text[i] !== '"') return null
  i += 1
  while (i < text.length) {
    const char = text[i]!
    if (char === '\\') {
      if (i + 1 >= text.length) return null
      i += 2
      continue
    }
    if (char === '"') {
      if (text[i + 1] !== ')') return null
      return { dest, end: i + 2 }
    }
    i += 1
  }
  return null
}

function parseSlackAngleDest(text: string, start: number): { dest: string; end: number } | null {
  let i = start + 1
  let depth = 0
  let dest = ''
  while (i < text.length) {
    if (dest.length > MAX_SLACK_LINK_DEST_LENGTH) return null
    const char = text[i]!
    if (char === '\\') {
      const next = text[i + 1]
      if (next === undefined || isWhitespace(next)) return null
      dest += char + next
      i += 2
      continue
    }
    if (char === '>') {
      if (depth !== 0 || dest.length === 0) return null
      if (text[i + 1] !== ')') return null
      return { dest, end: i + 2 }
    }
    if (isWhitespace(char)) return null
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth < 0) return null
    }
    dest += char
    i += 1
  }
  return null
}

/**
 * Plan the delivery of answer `text`: `normalizeSlackLinks` rewrites links as
 * `label (url)` first (the label is no longer rewritten recursively), then the
 * pieces to send, in order. The split, the message-or-snippet decision and the
 * follow-up cap all work on the normalized pieces; the two strings of each
 * message are made last, and every message's Markdown is made inert by
 * `inertLinks` and `inertMentions` so no live link or mention survives. Snippet
 * texts stay unescaped and are not made inert. The first message is not a
 * follow-up, so it does not count towards the cap.
 */
export function planSlackReply(text: string): SlackReplyPiece[] {
  const normalized = normalizeSlackLinks(text)
  const pieces = splitSlackText(normalized, SLACK_MARKDOWN_TEXT_LIMIT)
    .filter(piece => piece.length > 0)
    .map(
      (piece, index): RawPiece =>
        markdownLength(piece) <= SLACK_MARKDOWN_TEXT_LIMIT
          ? { kind: 'message', text: piece }
          : { kind: 'snippet', filename: `reply-part-${index + 1}.txt`, text: piece }
    )
  const opening = pieces[0]?.kind === 'message' ? 1 : 0
  return [...pieces.slice(0, opening), ...capFollowUps(pieces.slice(opening))].map(piece =>
    piece.kind === 'snippet'
      ? piece
      : {
          kind: 'message',
          markdown: inertMentions(inertLinks(piece.text)),
          text: escapeSlackText(
            piece.text.slice(
              0,
              codePointCut(
                piece.text,
                longestPrefixEnd(piece.text, SLACK_CHAT_UPDATE_TEXT_LIMIT, plainTextLength)
              )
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

/** `index`, or one less where a cut at `index` would split a surrogate pair. */
export function codePointCut(text: string, index: number): number {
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
