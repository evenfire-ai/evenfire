import { logCaughtError } from '../safeLog'
import type { ChannelAdapter } from '../types'
import { fenceCloses, fenceOpens, markdownTokens } from './markdownFences'

/** Posted after the pieces of a text that could be sent, when a later one could not. */
export const REST_NOT_SENT_NOTICE = '⚠️ The rest of this message could not be sent.'

/** Where to cut `text` at `maxLength` or one before it, so that no surrogate pair is split. */
export function hardCutAt(text: string, maxLength: number): number {
  const before = text.charCodeAt(maxLength - 1)
  const after = text.charCodeAt(maxLength)
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  return splitsPair ? maxLength - 1 : maxLength
}

/**
 * The messages that carry `text` when one message takes at most `maxLength` (2 or
 * more) UTF-16 code units. A longer text is cut at the last line break that fits,
 * else at the last space, else at the limit; white space at a cut and at the start
 * is dropped. The list is never empty: a text of white space only is one piece, as
 * it came.
 */
export function splitMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  let remaining = text.trimStart()
  if (!remaining) return [text]
  const pieces: string[] = []

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf('\n', maxLength)
    if (splitAt <= 0) splitAt = remaining.lastIndexOf(' ', maxLength)
    if (splitAt <= 0) splitAt = hardCutAt(remaining, maxLength)

    pieces.push(remaining.substring(0, splitAt))
    remaining = remaining.substring(splitAt).trimStart()
  }
  if (remaining) pieces.push(remaining)

  return pieces
}

/**
 * `splitMessage` for a provider that renders Markdown. A fenced code block that
 * `markdownTokens` finds is not cut: one that does not fit with the text before it
 * starts the next message. A block longer than a message is cut between lines, and
 * each part is a block. The rest of the text is cut as `splitMessage` does.
 */
export function splitMarkdownMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  const pieces: string[] = []
  let current = ''
  for (const token of markdownTokens(text)) {
    if (token.code && current.length + token.text.length > maxLength) {
      if (current.trim()) pieces.push(current)
      current = ''
    }
    // A block in `current` ends with a line break, so a cut after it is outside it.
    const parts = token.code
      ? splitCodeBlock(token.text, maxLength)
      : splitMessage(current + token.text, maxLength)
    const last = parts.pop()!
    pieces.push(...parts)
    current = token.code ? current + last : last
  }
  if (current.trim()) pieces.push(current)

  return pieces.length > 0 ? pieces : [text]
}

/** A fenced block as blocks of at most `maxLength`, with the same opening line each. */
function splitCodeBlock(block: string, maxLength: number): string[] {
  if (block.length <= maxLength) return [block]

  const opening = block.slice(0, block.indexOf('\n') + 1)
  const fence = fenceOpens(opening.trimEnd())
  if (!fence) return splitMessage(block, maxLength)
  const closing = `\n${fence.char.repeat(fence.length)}`
  const end = block.endsWith('\n') ? '\n' : ''
  const room = maxLength - opening.length - closing.length - end.length
  // An opening line this long is not worth repeating.
  if (room < maxLength / 2) return splitMessage(block, maxLength)

  const lines = block.slice(opening.length, block.length - end.length).split('\n')
  if (fenceCloses(lines.at(-1)!, fence)) lines.pop()
  let code = lines.join('\n')
  const parts: string[] = []
  while (code.length > room) {
    const lineBreak = code.lastIndexOf('\n', room)
    const cut = lineBreak > 0 ? lineBreak : hardCutAt(code, room)
    parts.push(opening + code.slice(0, cut) + closing)
    code = code.slice(lineBreak > 0 ? cut + 1 : cut)
  }
  return [...parts, opening + code + closing + end]
}

/**
 * Post the pieces of one text in order, each after the provider took the one
 * before it, and return the id of the first. A failure before any of the text was
 * taken rejects, so the caller can try it again; a provider that took a piece but
 * answered too late then shows it twice. A later failure does not reject: another
 * try would repeat what is already shown, so REST_NOT_SENT_NOTICE follows it.
 *
 * `post` gets the position of the piece, and `pieces.length` for the notice.
 * `alreadySent` counts what the provider took of the same text before this call,
 * such as the caption of a photo.
 */
export async function sendPieces(params: {
  channelType: ChannelAdapter['channelType']
  pieces: readonly string[]
  post: (text: string, index: number) => Promise<string | undefined>
  alreadySent?: number
}): Promise<string | undefined> {
  const { channelType, pieces, post, alreadySent = 0 } = params
  let firstId: string | undefined
  for (const [index, piece] of pieces.entries()) {
    try {
      const id = await post(piece, index)
      if (index === 0) firstId = id
    } catch (err) {
      const piecesSent = alreadySent + index
      if (piecesSent === 0) throw err
      logCaughtError('error', 'message_incomplete', err, {
        channelType,
        piecesSent,
        piecesTotal: alreadySent + pieces.length,
      })
      try {
        await post(REST_NOT_SENT_NOTICE, pieces.length)
      } catch (noticeErr) {
        logCaughtError('error', 'message_incomplete_notice_failed', noticeErr, { channelType })
      }
      return firstId
    }
  }
  return firstId
}
