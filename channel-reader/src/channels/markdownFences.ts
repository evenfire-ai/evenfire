/** The marker that opens a fenced code block. */
export interface Fence {
  char: string
  length: number
}

/**
 * `text` cut into its fenced code blocks and what is between them. Each block has
 * its two marker lines and the line break after them; an open one runs to the end.
 * Joining the tokens with '' restores `text`.
 */
export function markdownTokens(text: string): Array<{ code: boolean; text: string }> {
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
  let open: (Fence & { start: number }) | null = null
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

export function fenceOpens(line: string): Fence | null {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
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
