/** The marker that opens a fenced code block. */
export interface Fence {
  char: string
  length: number
}

/** White space, quote markers and list markers that can stand before a fence. */
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*/

/**
 * A fence at column 0 or 1. The content of a list item starts at column 2 or later
 * and a quoted line starts with `>`, so this fence is in neither.
 */
const MARGIN_FENCE = /^ ?[`~]/

/**
 * `text` cut into its fenced code blocks and what is between them. Each block has
 * its two marker lines and the line break after them; an open one runs to the end.
 * Joining the tokens with '' restores `text`.
 *
 * A fence is a line that starts with it after 0 to 3 spaces. One that is written
 * after a list or quote marker, or further in, is not seen, and then the fence that
 * closes its block looks like an opening. So the text is read a second time with
 * what stands before each fence set aside, and a block counts only when both
 * readings find it. A block that only the first one finds is left as text. When the
 * second one is still inside a block, the blocks after it can be left as text too.
 */
export function markdownTokens(text: string): Array<{ code: boolean; text: string }> {
  const agreed = new Set(fenceSpans(text, true).map(span => `${span.start}:${span.end}`))
  const tokens: Array<{ code: boolean; text: string }> = []
  let cursor = 0
  for (const span of fenceSpans(text, false)) {
    if (!agreed.has(`${span.start}:${span.end}`)) continue
    if (span.start > cursor) tokens.push({ code: false, text: text.slice(cursor, span.start) })
    tokens.push({ code: true, text: text.slice(span.start, span.end) })
    cursor = span.end
  }
  if (cursor < text.length) tokens.push({ code: false, text: text.slice(cursor) })
  return tokens
}

/**
 * The fenced blocks of `text`. `anyDepth` sets aside what stands before each fence,
 * except inside a block that opens at the margin: only a fence that is seen as
 * written can close that one.
 */
function fenceSpans(text: string, anyDepth: boolean): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  let offset = 0
  let open: (Fence & { start: number; atMargin: boolean }) | null = null
  while (offset <= text.length) {
    const nextBreak = text.indexOf('\n', offset)
    const lineEnd = nextBreak === -1 ? text.length : nextBreak
    const written = text.slice(offset, lineEnd)
    const line = anyDepth ? written.replace(CONTAINER_PREFIX, '') : written
    if (open && fenceCloses(open.atMargin ? written : line, open)) {
      spans.push({ start: open.start, end: nextBreak === -1 ? lineEnd : nextBreak + 1 })
      open = null
    } else if (!open) {
      const marker = fenceOpens(line)
      if (marker) open = { ...marker, start: offset, atMargin: MARGIN_FENCE.test(written) }
    }
    if (nextBreak === -1) break
    offset = nextBreak + 1
  }
  if (open) spans.push({ start: open.start, end: text.length })
  return spans
}

export function fenceOpens(line: string): Fence | null {
  // The lookaheads take the whole run at once. Without them a long run that ends in
  // a character `.` does not match (CR) is tried again at every shorter length.
  const match = /^( {0,3})(`{3,}(?!`)|~{3,}(?!~))(.*)$/.exec(line)
  if (!match) return null
  const token = match[2]!
  const info = match[3] ?? ''
  if (token.startsWith('`') && info.includes('`')) return null
  return { char: token[0]!, length: token.length }
}

export function fenceCloses(line: string, open: Fence): boolean {
  const match = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (!match) return false
  const token = match[2]!
  return token.startsWith(open.char) && token.length >= open.length
}
