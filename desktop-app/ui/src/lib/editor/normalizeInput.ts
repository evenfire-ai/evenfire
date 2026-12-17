export type EditorSelection = Readonly<{ start: number; end: number }>

/** Map each UTF-16 selection offset by its normalized prefix, including inside CRLF. */
export function normalizeEditorInput(
  text: string,
  selection: EditorSelection
): {
  text: string
  selection: EditorSelection
} {
  const { start, end } = selection
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start > end ||
    end > text.length
  )
    throw new RangeError('invalid editor selection')
  if (!text.includes('\r')) return { text, selection: { start, end } }
  let removedBeforeStart = 0
  let removedBeforeEnd = 0
  const pairs = /\r\n/g
  for (let match = pairs.exec(text); match && match.index < end; match = pairs.exec(text)) {
    const pairEnd = match.index + 2
    if (pairEnd <= start) removedBeforeStart += 1
    if (pairEnd <= end) removedBeforeEnd += 1
  }
  return {
    text: text.replace(/\r\n?/g, '\n'),
    selection: { start: start - removedBeforeStart, end: end - removedBeforeEnd },
  }
}
